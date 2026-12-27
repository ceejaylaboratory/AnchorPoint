#![no_std]

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, token, xdr::ToXdr, Address, Bytes, BytesN,
    Env, IntoVal, Vec,
};

#[contracttype]
pub enum DataKey {
    Admin,
    BridgeToken,
    Relayer,
    /// Ed25519 public key of the trusted relayer (BytesN<32>).
    RelayerKey,
    /// Processed message hashes for replay protection (BytesN<32> -> bool).
    Processed(BytesN<32>),
    /// Emergency pause flag (bool).
    Paused,
    /// Chain ID of the chain this bridge is deployed on (u32).
    ChainId,
    /// Used nonces per source chain for replay protection ((u32, u64) -> bool).
    Nonce(u32, u64),
}

/// Client for cross-contract invocation of the Bridge Stub contract.
///
/// Other contracts can instantiate this client and call `burn` or `mint`
/// without needing to use `invoke_contract` directly.
pub struct BridgeContractClient<'a> {
    env: &'a Env,
    contract_id: &'a Address,
}

impl BridgeContractClient<'_> {
    pub fn new(env: &Env, contract_id: &Address) -> Self {
        Self { env, contract_id }
    }

    pub fn burn(
        &self,
        user: &Address,
        amount: &i128,
        dest_chain: &u32,
        dest_recipient: &BytesN<32>,
    ) {
        self.env.invoke_contract::<()>(
            self.contract_id,
            &symbol_short!("burn"),
            (user.clone(), *amount, *dest_chain, dest_recipient.clone()).into_val(self.env),
        );
    }

    pub fn mint(
        &self,
        relayer: &Address,
        recipient: &Address,
        amount: &i128,
        source_chain: &u32,
        nonce: &u64,
        expires_at: &u64,
        message_hash: &BytesN<32>,
        signature: &BytesN<64>,
    ) {
        self.env.invoke_contract::<()>(
            self.contract_id,
            &symbol_short!("mint"),
            (
                relayer.clone(),
                recipient.clone(),
                *amount,
                *source_chain,
                *nonce,
                *expires_at,
                message_hash.clone(),
                signature.clone(),
            )
                .into_val(self.env),
        );
    }
}

#[contract]
pub struct BridgeStub;

#[contractimpl]
impl BridgeStub {
    /// Initialize the bridge with an admin, the token to bridge, the authorized relayer address,
    /// the relayer's Ed25519 public key used for signature verification, and the chain ID of
    /// the chain this bridge is deployed on.
    pub fn initialize(
        env: Env,
        admin: Address,
        bridge_token: Address,
        relayer: Address,
        relayer_key: BytesN<32>,
        chain_id: u32,
    ) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic!("already initialized");
        }
        env.storage().instance().set(&DataKey::ChainId, &chain_id);
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::BridgeToken, &bridge_token);
        env.storage().instance().set(&DataKey::Relayer, &relayer);
        env.storage()
            .instance()
            .set(&DataKey::RelayerKey, &relayer_key);
        env.events().publish(
            (symbol_short!("br_init"),),
            (admin, bridge_token, relayer, relayer_key),
        );
    }

    /// Burns tokens on this chain to be moved to another chain.
    /// Emits a 'burn' event for off-chain relayers.
    pub fn burn(
        env: Env,
        user: Address,
        amount: i128,
        dest_chain: u32,
        dest_recipient: BytesN<32>,
    ) {
        user.require_auth();
        Self::require_not_paused(&env);
        assert!(amount > 0, "amount must be positive");
        assert!(
            dest_chain != Self::chain_id(&env),
            "invalid destination chain"
        );

        let bridge_token: Address = env
            .storage()
            .instance()
            .get(&DataKey::BridgeToken)
            .unwrap();

        token::Client::new(&env, &bridge_token).transfer(
            &user,
            &env.current_contract_address(),
            &amount,
        );

        // Emit event following strict indexed schema
        env.events()
            .publish((symbol_short!("br_burn"), user, amount, dest_chain), dest_recipient);
    }

    /// Mints tokens on this chain based on a verified message from another chain.
    ///
    /// Security guarantees:
    ///   1. **Ed25519 signature verification** — the relayer must provide a valid
    ///      signature over `message_hash` using the registered relayer key.  Any
    ///      tampered or forged payload will be rejected.
    ///   2. **Payload binding** — `message_hash` must equal the hash this contract
    ///      computes from the payload (see [`BridgeStub::message_hash`]), so a valid
    ///      signature cannot be reused with a different recipient, amount, chain,
    ///      nonce or expiry.
    ///   3. **Chain IDs and expiry** — the source chain must not be this chain, the
    ///      destination chain is this chain (it is part of the hash), and the
    ///      message is rejected after `expires_at` (ledger timestamp, seconds).
    ///   4. **Replay protection** — `message_hash` and the `(source_chain, nonce)`
    ///      pair are recorded in persistent storage before any tokens move.
    ///      Subsequent submissions of the same hash or nonce are rejected,
    ///      preventing an attacker from replaying a previously valid message.
    pub fn mint(
        env: Env,
        relayer: Address,
        recipient: Address,
        amount: i128,
        source_chain: u32,
        nonce: u64,
        expires_at: u64,
        message_hash: BytesN<32>,
        signature: BytesN<64>,
    ) {
        relayer.require_auth();
        Self::require_not_paused(&env);
        assert!(amount > 0, "amount must be positive");
        let chain_id = Self::chain_id(&env);
        assert!(source_chain != chain_id, "invalid source chain");
        assert!(env.ledger().timestamp() <= expires_at, "message expired");

        // Verify the relayer address matches the registered one.
        let authorized_relayer: Address = env
            .storage()
            .instance()
            .get(&DataKey::Relayer)
            .unwrap();
        if relayer != authorized_relayer {
            panic!("not authorized relayer");
        }

        // The signed hash must commit to exactly this payload.
        let expected_hash = Self::hash_message(
            &env,
            source_chain,
            chain_id,
            nonce,
            &recipient,
            amount,
            expires_at,
        );
        if message_hash != expected_hash {
            panic!("message hash mismatch");
        }

        // ----------------------------------------------------------------
        // 1. Ed25519 signature verification
        // ----------------------------------------------------------------
        // The relayer must have signed `message_hash` with the key registered
        // at initialization time.  This ensures that only the holder of the
        // trusted private key can authorize a mint.
        let relayer_key: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::RelayerKey)
            .expect("relayer key not set");

        env.crypto().ed25519_verify(
            &relayer_key,
            &message_hash.clone().into(),
            &signature,
        );

        // ----------------------------------------------------------------
        // 2. Replay protection
        // ----------------------------------------------------------------
        // Record `message_hash` and the source-chain nonce in persistent
        // storage before the transfer, so the same message can never be
        // executed twice.
        let processed_key = DataKey::Processed(message_hash.clone());
        if env.storage().persistent().has(&processed_key) {
            panic!("message already processed");
        }
        let nonce_key = DataKey::Nonce(source_chain, nonce);
        if env.storage().persistent().has(&nonce_key) {
            panic!("nonce already used");
        }
        env.storage().persistent().set(&processed_key, &true);
        env.storage().persistent().set(&nonce_key, &true);

        // Mint/Transfer tokens
        let bridge_token: Address = env
            .storage()
            .instance()
            .get(&DataKey::BridgeToken)
            .unwrap();
        token::Client::new(&env, &bridge_token).transfer(
            &env.current_contract_address(),
            &recipient,
            &amount,
        );

        // Emit event
        env.events()
            .publish((symbol_short!("br_mint"), recipient, amount, source_chain), nonce);
    }

    /// Update relayer address and key (admin only).
    pub fn set_relayer(env: Env, admin: Address, new_relayer: Address, new_relayer_key: BytesN<32>) {
        admin.require_auth();
        let current_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap();
        assert_eq!(admin, current_admin, "not authorized");

        env.storage()
            .instance()
            .set(&DataKey::Relayer, &new_relayer);
        env.storage()
            .instance()
            .set(&DataKey::RelayerKey, &new_relayer_key);
        env.events().publish(
            (symbol_short!("br_relay"), admin),
            (new_relayer, new_relayer_key),
        );
    }

    /// Returns the hash a relayer must sign to mint `amount` to `recipient` on
    /// this chain for the message `nonce` from `source_chain`, valid until
    /// `expires_at`.
    pub fn message_hash(
        env: Env,
        source_chain: u32,
        nonce: u64,
        recipient: Address,
        amount: i128,
        expires_at: u64,
    ) -> BytesN<32> {
        let chain_id = Self::chain_id(&env);
        Self::hash_message(&env, source_chain, chain_id, nonce, &recipient, amount, expires_at)
    }

    /// Returns whether the given message hash has already been processed.
    pub fn is_processed(env: Env, message_hash: BytesN<32>) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::Processed(message_hash))
    }

    /// Returns whether the bridge is currently paused.
    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Emergency pause (admin only). Blocks burn and mint operations.
    pub fn pause(env: Env, admin: Address) {
        admin.require_auth();
        let current_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap();
        assert_eq!(admin, current_admin, "not authorized");

        env.storage().instance().set(&DataKey::Paused, &true);
        env.events().publish((symbol_short!("br_pause"), admin), ());
    }

    /// Unpause the bridge (admin only).
    pub fn unpause(env: Env, admin: Address) {
        admin.require_auth();
        let current_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap();
        assert_eq!(admin, current_admin, "not authorized");

        env.storage().instance().set(&DataKey::Paused, &false);
        env.events().publish((symbol_short!("br_unpaus"), admin), ());
    }

    fn chain_id(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::ChainId)
            .expect("chain id not set")
    }

    /// SHA-256 over this contract's address and every field of the message.
    fn hash_message(
        env: &Env,
        source_chain: u32,
        dest_chain: u32,
        nonce: u64,
        recipient: &Address,
        amount: i128,
        expires_at: u64,
    ) -> BytesN<32> {
        let mut payload = Bytes::new(env);
        payload.append(&env.current_contract_address().to_xdr(env));
        payload.append(&Bytes::from_array(env, &source_chain.to_be_bytes()));
        payload.append(&Bytes::from_array(env, &dest_chain.to_be_bytes()));
        payload.append(&Bytes::from_array(env, &nonce.to_be_bytes()));
        payload.append(&recipient.clone().to_xdr(env));
        payload.append(&Bytes::from_array(env, &amount.to_be_bytes()));
        payload.append(&Bytes::from_array(env, &expires_at.to_be_bytes()));
        env.crypto().sha256(&payload).into()
    }

    fn require_not_paused(env: &Env) {
        let paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);
        assert!(!paused, "bridge is paused");
    }
}

#[cfg(test)]
mod tests {
    extern crate ed25519_dalek;
    extern crate std;

    use super::*;
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        token,
        Address, BytesN, Env,
    };

    /// Chain ID the test bridge is deployed on.
    const CHAIN_ID: u32 = 7;
    /// Source chain used by inbound test messages.
    const SOURCE_CHAIN: u32 = 1;
    /// Expiry far in the future for messages that should not expire.
    const NO_EXPIRY: u64 = u64::MAX;

    /// Generate a fresh Ed25519 key pair and return (secret_bytes, public_key_BytesN<32>).
    fn gen_keypair(env: &Env) -> ([u8; 32], BytesN<32>) {
        let secret = [1u8; 32];
        let signing_key = ed25519_dalek::SigningKey::from_bytes(&secret);
        let pub_key = signing_key.verifying_key();
        (secret, BytesN::from_array(env, pub_key.as_bytes()))
    }

    /// Sign `message` with `secret` and return a 64-byte `BytesN<64>`.
    fn sign(env: &Env, secret: &[u8; 32], message: &[u8]) -> BytesN<64> {
        use ed25519_dalek::Signer;
        let signing_key = ed25519_dalek::SigningKey::from_bytes(secret);
        let sig = signing_key.sign(message);
        BytesN::from_array(env, &sig.to_bytes())
    }

    /// Hash a message the way the bridge does and sign it with the relayer key.
    fn signed_message(
        env: &Env,
        bridge_client: &BridgeStubClient,
        secret: &[u8; 32],
        recipient: &Address,
        amount: i128,
        source_chain: u32,
        nonce: u64,
        expires_at: u64,
    ) -> (BytesN<32>, BytesN<64>) {
        let message_hash =
            bridge_client.message_hash(&source_chain, &nonce, recipient, &amount, &expires_at);
        let signature = sign(env, secret, &message_hash.to_array());
        (message_hash, signature)
    }

    fn setup_with_secret() -> (Env, BridgeStubClient<'static>, Address, Address, Address, [u8; 32]) {
        let env = Env::default();
        env.mock_all_auths_allowing_non_root_auth();

        let admin = Address::generate(&env);
        let relayer = Address::generate(&env);

        let (secret, relayer_key) = gen_keypair(&env);

        // Deploy token
        let token_admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(token_admin.clone());
        let token_sac = token::StellarAssetClient::new(&env, &token_id.address());
        let user = Address::generate(&env);
        token_sac.mint(&user, &1000);

        let bridge_id = env.register_contract(None, BridgeStub);
        let bridge_client = BridgeStubClient::new(&env, &bridge_id);
        bridge_client.initialize(&admin, &token_id.address(), &relayer, &relayer_key, &CHAIN_ID);

        // Give bridge contract some tokens for minting
        token_sac.mint(&bridge_id, &100_000);

        (env, bridge_client, admin, relayer, token_id.address(), secret)
    }

    // -----------------------------------------------------------------------
    // Existing behaviour tests
    // -----------------------------------------------------------------------

    #[test]
    fn test_burn_event() {
        let (env, bridge_client, _admin, _relayer, _token_addr, _secret) = setup_with_secret();
        let user = Address::generate(&env);
        // Give user tokens
        let token_admin = Address::generate(&env);
        let token_id2 = env.register_stellar_asset_contract_v2(token_admin.clone());
        let token_sac2 = token::StellarAssetClient::new(&env, &token_id2.address());
        token_sac2.mint(&user, &500);

        // Re-initialize a fresh bridge for this token
        let (secret2, relayer_key2) = gen_keypair(&env);
        let bridge2 = env.register_contract(None, BridgeStub);
        let relayer2 = Address::generate(&env);
        let client2 = BridgeStubClient::new(&env, &bridge2);
        client2.initialize(&_admin, &token_id2.address(), &relayer2, &relayer_key2, &CHAIN_ID);

        let dest_recipient = BytesN::from_array(&env, &[7u8; 32]);
        client2.burn(&user, &100, &2, &dest_recipient);
    }

    #[test]
    fn test_mint_with_valid_signature() {
        let (env, bridge_client, _admin, relayer, token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 42, NO_EXPIRY);

        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &42, &NO_EXPIRY, &message_hash, &signature);

        // Replay protection: hash is now marked as processed.
        assert!(bridge_client.is_processed(&message_hash));
        assert_eq!(token::Client::new(&env, &token_addr).balance(&recipient), 100);
    }

    // -----------------------------------------------------------------------
    // Ed25519 signature verification tests
    // -----------------------------------------------------------------------

    #[test]
    #[should_panic]
    fn test_mint_with_invalid_signature_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, _) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);
        // Use all-zero bytes as a completely invalid signature.
        let bad_signature = BytesN::from_array(&env, &[0u8; 64]);

        // Should panic because signature verification fails.
        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &bad_signature);
    }

    #[test]
    #[should_panic]
    fn test_mint_with_signature_for_different_message_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        // Sign a *different* message, then submit with the correct hash.
        let signed_message_bytes = [0xAAu8; 32];
        let (submitted_hash, _) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);
        let signature = sign(&env, &secret, &signed_message_bytes);

        // Signature is valid for signed_message_bytes but not for submitted_hash → reject.
        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &submitted_hash, &signature);
    }

    #[test]
    #[should_panic]
    fn test_mint_signed_by_other_key_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, _secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, _) =
            signed_message(&env, &bridge_client, &[2u8; 32], &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);
        // Signed with a key that is not the registered relayer key.
        let signature = sign(&env, &[2u8; 32], &message_hash.to_array());

        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    // -----------------------------------------------------------------------
    // Tampered payload tests
    // -----------------------------------------------------------------------

    #[test]
    #[should_panic(expected = "message hash mismatch")]
    fn test_tampered_amount_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);

        // Valid signature for 100, submitted with 10_000.
        bridge_client.mint(&relayer, &recipient, &10_000, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    #[test]
    #[should_panic(expected = "message hash mismatch")]
    fn test_tampered_recipient_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);
        let attacker = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);

        bridge_client.mint(&relayer, &attacker, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    #[test]
    #[should_panic(expected = "message hash mismatch")]
    fn test_tampered_nonce_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);

        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &2, &NO_EXPIRY, &message_hash, &signature);
    }

    #[test]
    #[should_panic(expected = "message hash mismatch")]
    fn test_tampered_expiry_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, 1_000);

        // Extending the expiry changes the payload.
        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    // -----------------------------------------------------------------------
    // Chain ID tests
    // -----------------------------------------------------------------------

    #[test]
    #[should_panic(expected = "message hash mismatch")]
    fn test_tampered_source_chain_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);

        bridge_client.mint(&relayer, &recipient, &100, &(SOURCE_CHAIN + 1), &1, &NO_EXPIRY, &message_hash, &signature);
    }

    #[test]
    #[should_panic(expected = "message hash mismatch")]
    fn test_message_for_other_destination_chain_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        // A valid message addressed to chain 99 instead of this bridge's chain.
        let message_hash = env.as_contract(&bridge_client.address, || {
            BridgeStub::hash_message(&env, SOURCE_CHAIN, 99, 1, &recipient, 100, NO_EXPIRY)
        });
        let signature = sign(&env, &secret, &message_hash.to_array());

        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    #[test]
    #[should_panic(expected = "invalid source chain")]
    fn test_source_chain_equal_to_own_chain_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, CHAIN_ID, 1, NO_EXPIRY);

        bridge_client.mint(&relayer, &recipient, &100, &CHAIN_ID, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    #[test]
    #[should_panic(expected = "invalid destination chain")]
    fn test_burn_to_own_chain_is_rejected() {
        let (env, bridge_client, _admin, _relayer, _token_addr, _secret) = setup_with_secret();
        let user = Address::generate(&env);
        let dest_recipient = BytesN::from_array(&env, &[7u8; 32]);
        bridge_client.burn(&user, &100, &CHAIN_ID, &dest_recipient);
    }

    // -----------------------------------------------------------------------
    // Expiry tests
    // -----------------------------------------------------------------------

    #[test]
    #[should_panic(expected = "message expired")]
    fn test_expired_message_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, 1_000);

        env.ledger().with_mut(|li| li.timestamp = 1_001);
        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &1_000, &message_hash, &signature);
    }

    #[test]
    fn test_message_accepted_at_expiry() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, 1_000);

        env.ledger().with_mut(|li| li.timestamp = 1_000);
        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &1_000, &message_hash, &signature);
        assert!(bridge_client.is_processed(&message_hash));
    }

    // -----------------------------------------------------------------------
    // Replay protection tests
    // -----------------------------------------------------------------------

    #[test]
    #[should_panic(expected = "message already processed")]
    fn test_replay_attack_is_prevented() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 50, SOURCE_CHAIN, 1, NO_EXPIRY);

        // First call — should succeed.
        bridge_client.mint(&relayer, &recipient, &50, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);

        // Second call with same hash — must be rejected as a replay.
        bridge_client.mint(&relayer, &recipient, &50, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    #[test]
    #[should_panic(expected = "nonce already used")]
    fn test_reused_nonce_with_new_payload_is_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (hash1, sig1) =
            signed_message(&env, &bridge_client, &secret, &recipient, 50, SOURCE_CHAIN, 1, NO_EXPIRY);
        bridge_client.mint(&relayer, &recipient, &50, &SOURCE_CHAIN, &1, &NO_EXPIRY, &hash1, &sig1);

        // Same source chain and nonce, different amount → different hash, same nonce.
        let (hash2, sig2) =
            signed_message(&env, &bridge_client, &secret, &recipient, 60, SOURCE_CHAIN, 1, NO_EXPIRY);
        bridge_client.mint(&relayer, &recipient, &60, &SOURCE_CHAIN, &1, &NO_EXPIRY, &hash2, &sig2);
    }

    #[test]
    fn test_same_nonce_from_different_source_chains_is_allowed() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (hash1, sig1) =
            signed_message(&env, &bridge_client, &secret, &recipient, 10, 1, 5, NO_EXPIRY);
        let (hash2, sig2) =
            signed_message(&env, &bridge_client, &secret, &recipient, 10, 2, 5, NO_EXPIRY);

        bridge_client.mint(&relayer, &recipient, &10, &1, &5, &NO_EXPIRY, &hash1, &sig1);
        bridge_client.mint(&relayer, &recipient, &10, &2, &5, &NO_EXPIRY, &hash2, &sig2);

        assert!(bridge_client.is_processed(&hash1));
        assert!(bridge_client.is_processed(&hash2));
    }

    #[test]
    fn test_different_message_hashes_are_each_processed_once() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (hash1, sig1) =
            signed_message(&env, &bridge_client, &secret, &recipient, 10, SOURCE_CHAIN, 1, NO_EXPIRY);
        let (hash2, sig2) =
            signed_message(&env, &bridge_client, &secret, &recipient, 10, SOURCE_CHAIN, 2, NO_EXPIRY);

        // Both should succeed (different hashes).
        bridge_client.mint(&relayer, &recipient, &10, &SOURCE_CHAIN, &1, &NO_EXPIRY, &hash1, &sig1);
        bridge_client.mint(&relayer, &recipient, &10, &SOURCE_CHAIN, &2, &NO_EXPIRY, &hash2, &sig2);

        assert!(bridge_client.is_processed(&hash1));
        assert!(bridge_client.is_processed(&hash2));
    }

    #[test]
    fn test_rejected_mint_does_not_mark_message_processed() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);

        // A tampered submission fails and leaves no state behind...
        let res = bridge_client.try_mint(&relayer, &recipient, &999, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
        assert!(res.is_err());
        assert!(!bridge_client.is_processed(&message_hash));

        // ...so the genuine message still goes through once.
        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
        assert!(bridge_client.is_processed(&message_hash));
    }

    // -----------------------------------------------------------------------
    // Unauthorized relayer test
    // -----------------------------------------------------------------------

    #[test]
    #[should_panic(expected = "not authorized relayer")]
    fn test_unauthorized_relayer_is_rejected() {
        let (env, bridge_client, _admin, _relayer, _token_addr, secret) = setup_with_secret();
        let rogue_relayer = Address::generate(&env);
        let recipient = Address::generate(&env);

        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);

        // rogue_relayer is not the registered relayer → must be rejected.
        bridge_client.mint(&rogue_relayer, &recipient, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    // -----------------------------------------------------------------------
    // Pause / unpause tests
    // -----------------------------------------------------------------------

    #[test]
    fn test_pause_and_unpause_by_admin() {
        let (env, bridge_client, admin, _relayer, _token_addr, _secret) = setup_with_secret();
        assert!(!bridge_client.is_paused());

        bridge_client.pause(&admin);
        assert!(bridge_client.is_paused());

        bridge_client.unpause(&admin);
        assert!(!bridge_client.is_paused());
    }

    #[test]
    fn test_set_relayer_emits_event() {
        use soroban_sdk::{testutils::Events, vec, IntoVal};

        let (env, bridge_client, admin, _relayer, _token_addr, _secret) = setup_with_secret();
        let new_relayer = Address::generate(&env);
        let new_key = BytesN::from_array(&env, &[9u8; 32]);

        bridge_client.set_relayer(&admin, &new_relayer, &new_key);

        let events = env.events().all();
        let last = events.get(events.len() - 1).unwrap();
        assert_eq!(
            vec![&env, last],
            vec![
                &env,
                (
                    bridge_client.address.clone(),
                    (symbol_short!("br_relay"), admin.clone()).into_val(&env),
                    (new_relayer.clone(), new_key.clone()).into_val(&env),
                ),
            ]
        );
    }

    #[test]
    #[should_panic(expected = "not authorized")]
    fn test_pause_by_non_admin_is_rejected() {
        let (env, bridge_client, _admin, _relayer, _token_addr, _secret) = setup_with_secret();
        let attacker = Address::generate(&env);
        bridge_client.pause(&attacker);
    }

    #[test]
    #[should_panic(expected = "not authorized")]
    fn test_unpause_by_non_admin_is_rejected() {
        let (env, bridge_client, admin, _relayer, _token_addr, _secret) = setup_with_secret();
        let attacker = Address::generate(&env);
        bridge_client.pause(&admin);
        bridge_client.unpause(&attacker);
    }

    #[test]
    #[should_panic(expected = "bridge is paused")]
    fn test_burn_blocked_when_paused() {
        let (env, bridge_client, admin, _relayer, _token_addr, _secret) = setup_with_secret();
        let user = Address::generate(&env);
        let dest_recipient = BytesN::from_array(&env, &[7u8; 32]);

        bridge_client.pause(&admin);
        bridge_client.burn(&user, &100, &2, &dest_recipient);
    }

    #[test]
    #[should_panic(expected = "bridge is paused")]
    fn test_mint_blocked_when_paused() {
        let (env, bridge_client, admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);
        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);

        bridge_client.pause(&admin);
        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    #[test]
    fn test_operations_resume_after_unpause() {
        let (env, bridge_client, admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);
        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 100, SOURCE_CHAIN, 1, NO_EXPIRY);

        bridge_client.pause(&admin);
        bridge_client.unpause(&admin);
        bridge_client.mint(&relayer, &recipient, &100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
        assert!(bridge_client.is_processed(&message_hash));
    }

    // -----------------------------------------------------------------------
    // Boundary / validation tests
    // -----------------------------------------------------------------------

    #[test]
    #[should_panic(expected = "amount must be positive")]
    fn test_burn_zero_amount_rejected() {
        let (env, bridge_client, _admin, _relayer, _token_addr, _secret) = setup_with_secret();
        let user = Address::generate(&env);
        let dest_recipient = BytesN::from_array(&env, &[7u8; 32]);
        bridge_client.burn(&user, &0, &2, &dest_recipient);
    }

    #[test]
    #[should_panic(expected = "amount must be positive")]
    fn test_burn_negative_amount_rejected() {
        let (env, bridge_client, _admin, _relayer, _token_addr, _secret) = setup_with_secret();
        let user = Address::generate(&env);
        let dest_recipient = BytesN::from_array(&env, &[7u8; 32]);
        bridge_client.burn(&user, &-1, &2, &dest_recipient);
    }

    #[test]
    #[should_panic(expected = "amount must be positive")]
    fn test_mint_zero_amount_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);
        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, 0, SOURCE_CHAIN, 1, NO_EXPIRY);
        bridge_client.mint(&relayer, &recipient, &0, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }

    #[test]
    #[should_panic(expected = "amount must be positive")]
    fn test_mint_negative_amount_rejected() {
        let (env, bridge_client, _admin, relayer, _token_addr, secret) = setup_with_secret();
        let recipient = Address::generate(&env);
        let (message_hash, signature) =
            signed_message(&env, &bridge_client, &secret, &recipient, -100, SOURCE_CHAIN, 1, NO_EXPIRY);
        bridge_client.mint(&relayer, &recipient, &-100, &SOURCE_CHAIN, &1, &NO_EXPIRY, &message_hash, &signature);
    }
}
