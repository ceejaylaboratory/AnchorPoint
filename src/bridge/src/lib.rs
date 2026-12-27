#![no_std]

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, token, Address, BytesN, Env, IntoVal,
};

const DEFAULT_REPLAY_WINDOW_LEDGERS: u32 = 604_800;

/// Supported bridge operations.
#[contracttype]
#[derive(Clone)]
pub enum BridgeOp {
    Mint,
    Burn,
}

/// A cross-chain message submitted by a relayer.
#[contracttype]
#[derive(Clone)]
pub struct BridgeMessage {
    /// Originating chain identifier (e.g. EVM chain-id as u32).
    pub source_chain: u32,
    /// Recipient address on this chain.
    pub recipient: Address,
    /// Token contract address on this chain.
    pub token: Address,
    /// Amount to mint or burn.
    pub amount: i128,
    /// Operation: Mint (inbound) or Burn (outbound).
    pub op: BridgeOp,
    /// Keccak-256 / SHA-256 hash of the originating tx on the source chain.
    pub message_hash: BytesN<32>,
    /// ECDSA / ed25519 signature over `message_hash` by the trusted relayer.
    pub signature: BytesN<64>,
}

/// Storage keys.
#[contracttype]
pub enum DataKey {
    /// Trusted relayer public key (BytesN<32>).
    RelayerKey,
    /// Nonce tracking processed message hashes to prevent replay.
    Processed(BytesN<32>),
    /// Admin address for collateralization management.
    Admin,
    /// Minimum collateralization ratio (basis points: 10000 = 100%).
    MinCollateralRatio,
    /// Locked amount on source chain (source_chain, token_address) -> amount.
    SourceLocked(u32, Address),
    /// Minted amount on destination chain (source_chain, token_address) -> amount.
    DestinationMinted(u32, Address),
    /// Last collateralization update timestamp (source_chain, token_address) -> u64.
    CollateralUpdateTime(u32, Address),
    /// Last activity timestamp from the relayer (for emergency exit).
    LastRelayerActivity,
    /// Emergency mode flag.
    EmergencyMode,
    /// User locked balance for emergency withdrawal.
    LockedBalance(Address),
    /// Maximum ledger age for rejecting a previously processed message.
    ReplayWindowLedgers,
    /// Processing ledger for a hash; separate to preserve the legacy bool value.
    ProcessedAt(BytesN<32>),
    /// Paused flag for emergency circuit breaker.
    Paused,
    /// Reentrancy guard held across the untrusted token call in `process_message`.
    ProcessingLock,
}

#[contract]
pub struct Bridge;

#[allow(deprecated)]
#[contractimpl]
impl Bridge {
    // -----------------------------------------------------------------------
    // Admin
    // -----------------------------------------------------------------------

    /// Initialise the bridge with a trusted relayer public key.
    /// Must be called once by the deployer.
    pub fn initialize(
        env: Env,
        admin: Address,
        relayer_key: BytesN<32>,
        min_collateral_ratio: u32,
    ) {
        admin.require_auth();
        if env.storage().instance().has(&DataKey::RelayerKey) {
            panic!("already initialized");
        }
        env.storage()
            .instance()
            .set(&DataKey::RelayerKey, &relayer_key);
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::MinCollateralRatio, &min_collateral_ratio);
        env.storage()
            .instance()
            .set(&DataKey::ReplayWindowLedgers, &DEFAULT_REPLAY_WINDOW_LEDGERS);

        // Initialize last activity timestamp
        env.storage()
            .instance()
            .set(&DataKey::LastRelayerActivity, &env.ledger().timestamp());

        // Initialize emergency mode as false
        env.storage()
            .instance()
            .set(&DataKey::EmergencyMode, &false);
        env.events().publish(
            (symbol_short!("br_init"),),
            (admin, relayer_key, min_collateral_ratio),
        );
    }

    /// Set the replay-protection window in ledgers (admin only).
    pub fn set_replay_window_ledgers(env: Env, admin: Address, ledgers: u32) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        assert!(admin == stored_admin, "unauthorized");
        assert!(ledgers > 0, "replay window must be positive");
        env.storage()
            .instance()
            .set(&DataKey::ReplayWindowLedgers, &ledgers);
    }

    /// Pause the bridge (admin only). Blocks all value-moving operations.
    pub fn pause(env: Env, admin: Address) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        assert!(admin == stored_admin, "unauthorized");
        env.storage().instance().set(&DataKey::Paused, &true);
        env.events()
            .publish((symbol_short!("paused"),), (admin, true));
    }

    /// Unpause the bridge (admin only).
    pub fn unpause(env: Env, admin: Address) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        assert!(admin == stored_admin, "unauthorized");
        env.storage().instance().set(&DataKey::Paused, &false);
        env.events()
            .publish((symbol_short!("paused"),), (admin, false));
    }

    /// Returns whether the bridge is currently paused.
    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Guard that reverts when the bridge is paused.
    fn require_not_paused(env: &Env) {
        let paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);
        assert!(!paused, "contract is paused");
    }

    // -----------------------------------------------------------------------
    // Core bridge logic
    // -----------------------------------------------------------------------

    /// Acquires the reentrancy guard used by [`Bridge::process_message`], trapping
    /// if the bridge is already inside an outbound token call. The wrapped token
    /// contract is untrusted and runs during the mint/burn below, so it cannot be
    /// allowed to drive a second message through the same execution.
    fn acquire_processing_lock(env: &Env) {
        if env.storage().instance().has(&DataKey::ProcessingLock) {
            panic!("Reentrancy detected: bridge message already in progress");
        }
        env.storage().instance().set(&DataKey::ProcessingLock, &true);
    }

    /// Releases the guard once the external token call and the supply accounting
    /// have both completed.
    fn release_processing_lock(env: &Env) {
        env.storage().instance().remove(&DataKey::ProcessingLock);
    }

    /// Process a verified cross-chain message.
    ///
    /// The relayer submits a `BridgeMessage` together with a signature over
    /// `message_hash`.  The contract:
    ///   1. Verifies the signature against the stored relayer key.
    ///   2. Guards against replay by checking the message hash has not been
    ///      processed before.
    ///   3. For burn operations, verifies adequate collateralization on source chain.
    ///   4. Executes mint (inbound) or burn (outbound) on the wrapped token.
    ///   5. Emits an event for off-chain indexers / relayers.
    ///   3. Executes mint (inbound) or burn (outbound) on the wrapped token.
    ///   4. Emits an event for off-chain indexers / relayers.
    ///   5. Updates the last relayer activity timestamp.
    pub fn process_message(env: Env, relayer: Address, msg: BridgeMessage) {
        relayer.require_auth();
        Self::require_not_paused(&env);
        assert!(msg.amount > 0, "amount must be positive");

        // 1. Verify signature
        let relayer_key: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::RelayerKey)
            .expect("not initialized");

        env.crypto().ed25519_verify(
            &relayer_key,
            &msg.message_hash.clone().into(),
            &msg.signature,
        );

        // 2. Replay protection
        let processed_key = DataKey::Processed(msg.message_hash.clone());
        let processed_at_key = DataKey::ProcessedAt(msg.message_hash.clone());
        let replay_window = Self::replay_window_ledgers(env.clone());
        let sequence = env.ledger().sequence();
        if env.storage().persistent().has(&processed_key) {
            let processed_at = env.storage().persistent().get::<_, u32>(&processed_at_key);
            assert!(
                processed_at
                    .map(|processed_at| sequence.saturating_sub(processed_at) >= replay_window)
                    .unwrap_or(false),
                "message already processed"
            );
        }
        env.storage().persistent().set(&processed_key, &true);
        env.storage()
            .persistent()
            .set(&processed_at_key, &sequence);
        anchorpoint_utils::storage::extend_persistent_ttl_with(&env, &processed_key, 1, replay_window);
        anchorpoint_utils::storage::extend_persistent_ttl_with(&env, &processed_at_key, 1, replay_window);

        // Update last relayer activity timestamp
        env.storage()
            .instance()
            .set(&DataKey::LastRelayerActivity, &env.ledger().timestamp());

        Self::acquire_processing_lock(&env);
        match msg.op {
            BridgeOp::Mint => {
                // Effects before interactions: the destination supply counter is
                // credited before the external token call. `msg.token` is untrusted —
                // a wrapped-token contract runs during `mint` and can call back into
                // this contract, and a counter still holding the pre-mint value would
                // feed stale supply into any collateralization check reached from
                // that callback. Replay protection blocks a full re-entry of the same
                // message, so this ordering is defense in depth for the accounting.
                let current_minted: i128 = env
                    .storage()
                    .instance()
                    .get(&DataKey::DestinationMinted(
                        msg.source_chain,
                        msg.token.clone(),
                    ))
                    .unwrap_or(0);
                env.storage().instance().set(
                    &DataKey::DestinationMinted(msg.source_chain, msg.token.clone()),
                    &(current_minted + msg.amount),
                );

                // Inbound: tokens locked on source chain → mint wrapped tokens here.
                env.invoke_contract::<()>(
                    &msg.token,
                    &symbol_short!("mint"),
                    soroban_sdk::vec![&env, msg.recipient.to_val(), msg.amount.into_val(&env)],
                );

                // Topic: op symbol only; all details in data. source_chain (u32) is small.
                env.events().publish(
                    (symbol_short!("bridge_mn"),),
                    (
                        msg.source_chain,
                        msg.recipient.clone(),
                        msg.token.clone(),
                        msg.amount,
                        msg.message_hash.clone(),
                    ),
                );
            }
            BridgeOp::Burn => {
                // Verify collateralization before processing burn
                Self::verify_collateralization(
                    &env,
                    msg.source_chain,
                    msg.token.clone(),
                    msg.amount,
                );

                // Same ordering as the mint arm: debit the destination supply
                // before handing control to the token contract.
                let current_minted: i128 = env
                    .storage()
                    .instance()
                    .get(&DataKey::DestinationMinted(
                        msg.source_chain,
                        msg.token.clone(),
                    ))
                    .unwrap_or(0);
                env.storage().instance().set(
                    &DataKey::DestinationMinted(msg.source_chain, msg.token.clone()),
                    &(current_minted - msg.amount),
                );

                // Outbound: burn wrapped tokens here → unlock on source chain.
                env.invoke_contract::<()>(
                    &msg.token,
                    &symbol_short!("burn"),
                    soroban_sdk::vec![&env, msg.recipient.to_val(), msg.amount.into_val(&env)],
                );

                // Topic: op symbol only; all details in data.
                env.events().publish(
                    (symbol_short!("bridge_bn"),),
                    (
                        msg.source_chain,
                        msg.recipient.clone(),
                        msg.token.clone(),
                        msg.amount,
                        msg.message_hash.clone(),
                    ),
                );
            }
        }
        Self::release_processing_lock(&env);
    }

    // -----------------------------------------------------------------------
    // Collateralization Management
    // -----------------------------------------------------------------------

    /// Update the locked amount on the source chain for a specific token.
    /// Called by relayer to sync collateralization state from source chain.
    pub fn update_source_locked(
        env: Env,
        admin: Address,
        source_chain: u32,
        token: Address,
        locked_amount: i128,
    ) {
        admin.require_auth();
        Self::require_not_paused(&env);
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        assert!(admin == stored_admin, "unauthorized");
        assert!(locked_amount >= 0, "locked amount must be non-negative");

        let timestamp = env.ledger().timestamp();
        env.storage().instance().set(
            &DataKey::SourceLocked(source_chain, token.clone()),
            &locked_amount,
        );
        env.storage().instance().set(
            &DataKey::CollateralUpdateTime(source_chain, token.clone()),
            &timestamp,
        );

        env.events().publish(
            (symbol_short!("collat_up"), source_chain, token),
            locked_amount,
        );
    }

    /// Set the minimum collateralization ratio (in basis points).
    /// 10000 = 100% (fully collateralized), 5000 = 50%, etc.
    pub fn set_min_collateral_ratio(env: Env, admin: Address, min_ratio: u32) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        assert!(admin == stored_admin, "unauthorized");
        assert!(min_ratio > 0 && min_ratio <= 10000, "invalid ratio");

        env.storage()
            .instance()
            .set(&DataKey::MinCollateralRatio, &min_ratio);

        env.events()
            .publish((symbol_short!("min_ratio"), admin), min_ratio);
    }

    /// Verify that there is adequate collateralization on the source chain
    /// before processing a burn operation.
    fn verify_collateralization(env: &Env, source_chain: u32, token: Address, burn_amount: i128) {
        let source_locked: i128 = env
            .storage()
            .instance()
            .get(&DataKey::SourceLocked(source_chain, token.clone()))
            .unwrap_or(0);

        let destination_minted: i128 = env
            .storage()
            .instance()
            .get(&DataKey::DestinationMinted(source_chain, token.clone()))
            .unwrap_or(0);

        let min_ratio: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MinCollateralRatio)
            .unwrap_or(10000); // Default to 100%

        // Calculate the minted amount after this burn
        let new_minted = destination_minted - burn_amount;

        // If new_minted is 0 or negative, collateralization is satisfied
        if new_minted <= 0 {
            return;
        }

        // Calculate current collateralization ratio
        // ratio = (source_locked / new_minted) * 10000
        let current_ratio = if new_minted > 0 {
            (source_locked * 10000) / new_minted
        } else {
            0
        };

        assert!(
            current_ratio >= min_ratio as i128,
            "insufficient collateralization: current={}%, required={}%",
            current_ratio / 100,
            min_ratio / 100
        );
    }

    // Emergency Exit Logic
    // -----------------------------------------------------------------------

    /// Activates emergency mode. Can be called by admin or automatically after 72h of inactivity.
    pub fn activate_emergency_mode(env: Env, caller: Address) {
        caller.require_auth();

        // Check if already in emergency mode
        let emergency_mode: bool = env
            .storage()
            .instance()
            .get(&DataKey::EmergencyMode)
            .unwrap_or(false);
        if emergency_mode {
            panic!("emergency mode already active");
        }

        // Check if 72 hours (259200 seconds) have passed since last relayer activity
        let last_activity: u64 = env
            .storage()
            .instance()
            .get(&DataKey::LastRelayerActivity)
            .unwrap_or(0);
        let current_time = env.ledger().timestamp();
        let elapsed = current_time.saturating_sub(last_activity);

        // 72 hours = 72 * 60 * 60 = 259200 seconds
        if elapsed < 259200 {
            // Only admin can manually activate before 72h
            let admin: Address = env
                .storage()
                .instance()
                .get(&DataKey::RelayerKey)
                .expect("not initialized");
            if caller != admin {
                panic!("only admin can activate emergency mode before 72h");
            }
        }

        // Activate emergency mode
        env.storage().instance().set(&DataKey::EmergencyMode, &true);

        env.events().publish(
            (symbol_short!("emergency"), symbol_short!("activated")),
            (caller, elapsed),
        );
    }

    /// Allows users to withdraw their locked assets when emergency mode is active.
    pub fn emergency_withdraw(env: Env, user: Address, token: Address, amount: i128) {
        user.require_auth();
        assert!(amount > 0, "amount must be positive");

        // Check if emergency mode is active
        let emergency_mode: bool = env
            .storage()
            .instance()
            .get(&DataKey::EmergencyMode)
            .unwrap_or(false);
        if !emergency_mode {
            panic!("emergency mode not active");
        }

        // Transfer tokens to user
        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&env.current_contract_address(), &user, &amount);

        env.events().publish(
            (symbol_short!("emergency"), symbol_short!("withdraw")),
            (user, token, amount),
        );
    }

    /// Deactivates emergency mode. Only admin can call this.
    pub fn deactivate_emergency_mode(env: Env, admin: Address) {
        admin.require_auth();

        // Verify caller is admin (relayer key holder)
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::RelayerKey)
            .expect("not initialized");
        if admin != stored_admin {
            panic!("caller is not admin");
        }

        env.storage()
            .instance()
            .set(&DataKey::EmergencyMode, &false);

        // Reset activity timestamp to current time
        env.storage()
            .instance()
            .set(&DataKey::LastRelayerActivity, &env.ledger().timestamp());

        env.events().publish(
            (symbol_short!("emergency"), symbol_short!("deactivtd")),
            admin,
        );
    }

    // -----------------------------------------------------------------------
    // View helpers
    // -----------------------------------------------------------------------

    /// Returns `true` if the given message hash has already been processed.
    pub fn is_processed(env: Env, message_hash: BytesN<32>) -> bool {
        let processed_key = DataKey::Processed(message_hash.clone());
        if !env.storage().persistent().has(&processed_key) {
            return false;
        }
        env.storage()
            .persistent()
            .get::<_, u32>(&DataKey::ProcessedAt(message_hash))
            .map(|sequence| {
                env.ledger()
                    .sequence()
                    .saturating_sub(sequence)
                    < Self::replay_window_ledgers(env.clone())
            })
            .unwrap_or(true)
    }

    /// Returns the configured replay window in ledgers.
    pub fn replay_window_ledgers(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::ReplayWindowLedgers)
            .unwrap_or(DEFAULT_REPLAY_WINDOW_LEDGERS)
    }

    /// Returns the stored relayer public key.
    pub fn relayer_key(env: Env) -> BytesN<32> {
        env.storage()
            .instance()
            .get(&DataKey::RelayerKey)
            .expect("not initialized")
    }

    /// Returns the locked amount on the source chain for a specific token.
    pub fn get_source_locked(env: Env, source_chain: u32, token: Address) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::SourceLocked(source_chain, token))
            .unwrap_or(0)
    }

    /// Returns the minted amount on the destination chain for a specific token.
    pub fn get_destination_minted(env: Env, source_chain: u32, token: Address) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::DestinationMinted(source_chain, token))
            .unwrap_or(0)
    }

    /// Returns the current collateralization ratio (in basis points) for a token.
    pub fn get_collateralization_ratio(env: Env, source_chain: u32, token: Address) -> u32 {
        let source_locked = Self::get_source_locked(env.clone(), source_chain, token.clone());
        let destination_minted =
            Self::get_destination_minted(env.clone(), source_chain, token.clone());

        if destination_minted <= 0 {
            return 10000; // Fully collateralized if nothing minted
        }

        ((source_locked * 10000) / destination_minted) as u32
    }

    /// Returns the minimum required collateralization ratio (in basis points).
    pub fn get_min_collateral_ratio(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MinCollateralRatio)
            .unwrap_or(10000)
    }

    /// Returns whether a burn operation would be allowed based on collateralization.
    pub fn is_burn_allowed(env: Env, source_chain: u32, token: Address, burn_amount: i128) -> bool {
        let source_locked = Self::get_source_locked(env.clone(), source_chain, token.clone());
        let destination_minted =
            Self::get_destination_minted(env.clone(), source_chain, token.clone());
        let min_ratio = Self::get_min_collateral_ratio(env.clone()) as i128;

        let new_minted = destination_minted - burn_amount;

        if new_minted <= 0 {
            return true;
        }

        let current_ratio = (source_locked * 10000) / new_minted;
        current_ratio >= min_ratio
    }

    /// Returns the last collateralization update timestamp for a token.
    pub fn get_collateral_update_time(env: Env, source_chain: u32, token: Address) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::CollateralUpdateTime(source_chain, token))
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    extern crate ed25519_dalek;
    extern crate std;
    use super::*;
    use soroban_sdk::{testutils::Address as _, testutils::Ledger as _, token::StellarAssetClient};

    fn setup() -> (Env, BridgeClient<'static>, Address, Address, BytesN<32>) {
        let (env, client, admin, relayer, relayer_key, _) = setup_with_secret();
        (env, client, admin, relayer, relayer_key)
    }

    fn setup_with_secret() -> (
        Env,
        BridgeClient<'static>,
        Address,
        Address,
        BytesN<32>,
        [u8; 32],
    ) {
        let env = Env::default();
        env.mock_all_auths_allowing_non_root_auth();

        let admin = Address::generate(&env);
        let relayer = Address::generate(&env);

        let secret = [1u8; 32];
        let signing_key = ed25519_dalek::SigningKey::from_bytes(&secret);
        let pub_key = signing_key.verifying_key();
        let relayer_key = BytesN::from_array(&env, pub_key.as_bytes());

        let contract_id = env.register(Bridge, ());
        let client = BridgeClient::new(&env, &contract_id);

        client.initialize(&admin, &relayer_key, &10000); // 100% collateralization

        (env, client, admin, relayer, relayer_key, secret)
    }

    fn sign_message(env: &Env, secret: &[u8; 32], msg: &[u8]) -> BytesN<64> {
        use ed25519_dalek::Signer;
        let signing_key = ed25519_dalek::SigningKey::from_bytes(secret);
        let signature = signing_key.sign(msg);
        BytesN::from_array(env, &signature.to_bytes())
    }

    fn create_bridge_message(
        env: &Env,
        source_chain: u32,
        recipient: Address,
        token: Address,
        amount: i128,
        op: BridgeOp,
    ) -> BridgeMessage {
        let message_hash = BytesN::from_array(env, &[0u8; 32]);
        let signature = BytesN::from_array(env, &[0u8; 64]);

        BridgeMessage {
            source_chain,
            recipient,
            token,
            amount,
            op,
            message_hash,
            signature,
        }
    }

    #[test]
    fn test_initialize_with_collateralization() {
        let (_env, client, _admin, _, _) = setup();

        assert_eq!(client.get_min_collateral_ratio(), 10000);
    }

    #[test]
    fn test_update_source_locked() {
        let (env, client, admin, _, _) = setup();
        let source_chain = 1u32;
        let token = Address::generate(&env);

        client.update_source_locked(&admin, &source_chain, &token, &1000);

        assert_eq!(client.get_source_locked(&source_chain, &token), 1000);
    }

    #[test]
    fn test_set_min_collateral_ratio() {
        let (_env, client, admin, _, _) = setup();

        client.set_min_collateral_ratio(&admin, &8000); // 80%

        assert_eq!(client.get_min_collateral_ratio(), 8000);
    }

    #[test]
    #[should_panic(expected = "invalid ratio")]
    fn test_set_invalid_collateral_ratio() {
        let (_env, client, admin, _, _) = setup();

        client.set_min_collateral_ratio(&admin, &15000); // Invalid: > 100%
    }

    #[test]
    fn test_mint_tracks_destination_minted() {
        let (env, client, admin, relayer, _, secret) = setup_with_secret();
        client.set_replay_window_ledgers(&admin, &5);
        let source_chain = 1u32;
        let _token = Address::generate(&env);
        let recipient = Address::generate(&env);

        // Register a token contract for testing
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let token_client = StellarAssetClient::new(&env, &token_id.address());
        token_client.mint(&admin, &10000);

        let mut msg = create_bridge_message(
            &env,
            source_chain,
            recipient.clone(),
            token_id.address(),
            1000,
            BridgeOp::Mint,
        );

        // Sign the message
        let signature = sign_message(&env, &secret, &msg.message_hash.to_array());
        msg.signature = signature;

        client.process_message(&relayer, &msg);

        assert_eq!(
            client.get_destination_minted(&source_chain, &token_id.address()),
            1000
        );

        let duplicate = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.process_message(&relayer, &msg);
        }));
        assert!(duplicate.is_err());

        env.ledger()
            .set_sequence_number(env.ledger().sequence() + 6);
        client.process_message(&relayer, &msg);
        assert_eq!(
            client.get_destination_minted(&source_chain, &token_id.address()),
            2000
        );
    }

    #[test]
    fn test_burn_decreases_destination_minted() {
        let (env, client, admin, relayer, _, secret) = setup_with_secret();
        let source_chain = 1u32;
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let token_client = StellarAssetClient::new(&env, &token_id.address());
        let recipient = Address::generate(&env);

        token_client.mint(&admin, &10000);
        token_client.mint(&recipient, &5000);

        // Set up source locked collateral
        client.update_source_locked(&admin, &source_chain, &token_id.address(), &5000);

        // Mint first
        let mut msg = create_bridge_message(
            &env,
            source_chain,
            recipient.clone(),
            token_id.address(),
            1000,
            BridgeOp::Mint,
        );
        let signature = sign_message(&env, &secret, &msg.message_hash.to_array());
        msg.signature = signature;
        client.process_message(&relayer, &msg);

        assert_eq!(
            client.get_destination_minted(&source_chain, &token_id.address()),
            1000
        );

        // Now burn
        let mut burn_msg = create_bridge_message(
            &env,
            source_chain,
            recipient.clone(),
            token_id.address(),
            500,
            BridgeOp::Burn,
        );
        burn_msg.message_hash = BytesN::from_array(&env, &[1u8; 32]);
        let burn_signature = sign_message(&env, &secret, &burn_msg.message_hash.to_array());
        burn_msg.signature = burn_signature;
        client.process_message(&relayer, &burn_msg);

        assert_eq!(
            client.get_destination_minted(&source_chain, &token_id.address()),
            500
        );
    }

    #[test]
    fn test_process_message_releases_the_reentrancy_guard() {
        let (env, client, admin, relayer, _, secret) = setup_with_secret();
        let source_chain = 1u32;
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let recipient = Address::generate(&env);

        let mut msg = create_bridge_message(
            &env,
            source_chain,
            recipient.clone(),
            token_id.address(),
            1000,
            BridgeOp::Mint,
        );
        msg.message_hash = BytesN::from_array(&env, &[7u8; 32]);
        msg.signature = sign_message(&env, &secret, &msg.message_hash.to_array());
        client.process_message(&relayer, &msg);

        // The guard exists only to cover the untrusted token call, so it must not
        // outlive it: a stuck flag would halt every later relay.
        let still_locked = env.as_contract(&client.address, || {
            env.storage()
                .instance()
                .has(&DataKey::ProcessingLock)
        });
        assert!(!still_locked, "process_message must clear its guard");

        let mut second = create_bridge_message(
            &env,
            source_chain,
            recipient,
            token_id.address(),
            500,
            BridgeOp::Mint,
        );
        second.message_hash = BytesN::from_array(&env, &[8u8; 32]);
        second.signature = sign_message(&env, &secret, &second.message_hash.to_array());
        client.process_message(&relayer, &second);

        assert_eq!(
            client.get_destination_minted(&source_chain, &token_id.address()),
            1500
        );
    }

    #[test]
    fn test_collateralization_ratio_calculation() {
        let (env, client, admin, _, _) = setup();
        let source_chain = 1u32;
        let token = Address::generate(&env);

        client.update_source_locked(&admin, &source_chain, &token, &10000);

        // Simulate minting via internal tracking
        env.as_contract(&client.address, || {
            env.storage().instance().set(
                &DataKey::DestinationMinted(source_chain, token.clone()),
                &8000i128,
            )
        });

        assert_eq!(
            client.get_collateralization_ratio(&source_chain, &token),
            12500
        ); // 125%
    }

    #[test]
    fn test_is_burn_allowed_with_sufficient_collateral() {
        let (env, client, admin, _, _) = setup();
        let source_chain = 1u32;
        let token = Address::generate(&env);

        client.update_source_locked(&admin, &source_chain, &token, &10000);
        env.as_contract(&client.address, || {
            env.storage().instance().set(
                &DataKey::DestinationMinted(source_chain, token.clone()),
                &8000i128,
            )
        });

        // Burning 1000 would leave 7000 minted, ratio = 10000/7000 = 143% > 100% (allowed)
        assert!(client.is_burn_allowed(&source_chain, &token, &1000));
    }

    #[test]
    fn test_is_burn_denied_with_insufficient_collateral() {
        let (env, client, admin, _, _) = setup();
        let source_chain = 1u32;
        let token = Address::generate(&env);

        client.update_source_locked(&admin, &source_chain, &token, &5000);
        env.as_contract(&client.address, || {
            env.storage().instance().set(
                &DataKey::DestinationMinted(source_chain, token.clone()),
                &8000i128,
            )
        });

        // Burning 1000 would leave 7000 minted, ratio = 5000/7000 = 71% < 100% (denied)
        assert!(!client.is_burn_allowed(&source_chain, &token, &1000));
    }

    #[test]
    fn test_burn_fails_with_insufficient_collateral() {
        let (env, client, admin, relayer, _, secret) = setup_with_secret();
        let source_chain = 1u32;
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let token_client = StellarAssetClient::new(&env, &token_id.address());
        let recipient = Address::generate(&env);

        token_client.mint(&admin, &10000);
        token_client.mint(&recipient, &5000);

        // Set insufficient collateral
        client.update_source_locked(&admin, &source_chain, &token_id.address(), &5000);

        // Simulate previous mints
        env.as_contract(&client.address, || {
            env.storage().instance().set(
                &DataKey::DestinationMinted(source_chain, token_id.address()),
                &8000i128,
            )
        });

        let mut burn_msg = create_bridge_message(
            &env,
            source_chain,
            recipient,
            token_id.address(),
            1000,
            BridgeOp::Burn,
        );
        let burn_signature = sign_message(&env, &secret, &burn_msg.message_hash.to_array());
        burn_msg.signature = burn_signature;

        // Should fail due to insufficient collateralization
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.process_message(&relayer, &burn_msg);
        }));
        assert!(result.is_err());
    }

    #[test]
    fn test_burn_succeeds_with_sufficient_collateral() {
        let (env, client, admin, relayer, _, secret) = setup_with_secret();
        let source_chain = 1u32;
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let token_client = StellarAssetClient::new(&env, &token_id.address());
        let recipient = Address::generate(&env);

        token_client.mint(&admin, &10000);
        token_client.mint(&recipient, &5000);

        // Set sufficient collateral
        client.update_source_locked(&admin, &source_chain, &token_id.address(), &10000);

        // Simulate previous mints
        env.as_contract(&client.address, || {
            env.storage().instance().set(
                &DataKey::DestinationMinted(source_chain, token_id.address()),
                &5000i128,
            )
        });

        let mut burn_msg = create_bridge_message(
            &env,
            source_chain,
            recipient.clone(),
            token_id.address(),
            1000,
            BridgeOp::Burn,
        );
        let burn_signature = sign_message(&env, &secret, &burn_msg.message_hash.to_array());
        burn_msg.signature = burn_signature;

        // Should succeed
        client.process_message(&relayer, &burn_msg);

        assert_eq!(
            client.get_destination_minted(&source_chain, &token_id.address()),
            4000
        );
    }

    #[test]
    fn test_collateral_update_time_tracked() {
        let (env, client, admin, _, _) = setup();
        let source_chain = 1u32;
        let token = Address::generate(&env);

        env.ledger().set_timestamp(100);

        assert_eq!(client.get_collateral_update_time(&source_chain, &token), 0);

        client.update_source_locked(&admin, &source_chain, &token, &1000);

        let update_time = client.get_collateral_update_time(&source_chain, &token);
        assert!(update_time > 0);
    }

    #[test]
    fn test_adjustable_collateralization_ratio() {
        let (env, client, admin, _, _) = setup();
        let source_chain = 1u32;
        let token = Address::generate(&env);

        client.update_source_locked(&admin, &source_chain, &token, &8000);
        env.as_contract(&client.address, || {
            env.storage().instance().set(
                &DataKey::DestinationMinted(source_chain, token.clone()),
                &10000i128,
            )
        });

        // With 100% requirement, burn is denied
        assert!(!client.is_burn_allowed(&source_chain, &token, &1000));

        // Lower requirement to 70%
        client.set_min_collateral_ratio(&admin, &7000);

        // Now burn should be allowed
        assert!(client.is_burn_allowed(&source_chain, &token, &1000));
    }

    #[test]
    fn test_burn_allowed_when_minted_becomes_zero() {
        let (env, client, admin, _, _) = setup();
        let source_chain = 1u32;
        let token = Address::generate(&env);

        client.update_source_locked(&admin, &source_chain, &token, &1000);
        env.as_contract(&client.address, || {
            env.storage().instance().set(
                &DataKey::DestinationMinted(source_chain, token.clone()),
                &1000i128,
            )
        });

        // Burning all minted tokens should be allowed even with low collateral
        assert!(client.is_burn_allowed(&source_chain, &token, &1000));
    }

    #[test]
    fn test_multiple_chains_tracked_separately() {
        let (env, client, admin, _, _) = setup();
        let chain1 = 1u32;
        let chain2 = 2u32;
        let token = Address::generate(&env);

        client.update_source_locked(&admin, &chain1, &token, &1000);
        client.update_source_locked(&admin, &chain2, &token, &2000);

        assert_eq!(client.get_source_locked(&chain1, &token), 1000);
        assert_eq!(client.get_source_locked(&chain2, &token), 2000);

        env.as_contract(&client.address, || {
            env.storage()
                .instance()
                .set(&DataKey::DestinationMinted(chain1, token.clone()), &500i128)
        });
        env.as_contract(&client.address, || {
            env.storage().instance().set(
                &DataKey::DestinationMinted(chain2, token.clone()),
                &1000i128,
            )
        });

        assert_eq!(client.get_collateralization_ratio(&chain1, &token), 20000); // 200%
        assert_eq!(client.get_collateralization_ratio(&chain2, &token), 20000); // 200%
    }

    #[test]
    fn test_pause_blocks_process_message() {
        let (env, client, admin, relayer, _, secret) = setup_with_secret();
        let source_chain = 1u32;
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let recipient = Address::generate(&env);

        client.pause(&admin);
        assert!(client.is_paused());

        let mut msg = create_bridge_message(
            &env,
            source_chain,
            recipient,
            token_id.address(),
            1000,
            BridgeOp::Mint,
        );
        msg.signature = sign_message(&env, &secret, &msg.message_hash.to_array());

        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.process_message(&relayer, &msg);
        }));
        assert!(result.is_err());

        client.unpause(&admin);
        assert!(!client.is_paused());
        client.process_message(&relayer, &msg);
    }

    #[test]
    fn test_pause_blocks_update_source_locked() {
        let (env, client, admin, _, _) = setup();
        let token = Address::generate(&env);

        client.pause(&admin);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.update_source_locked(&admin, &1u32, &token, &1000);
        }));
        assert!(result.is_err());
    }

    #[test]
    fn test_only_admin_can_pause_and_unpause() {
        let (env, client, _admin, _relayer, _) = setup();
        let attacker = Address::generate(&env);

        let pause_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.pause(&attacker);
        }));
        assert!(pause_result.is_err());

        let unpause_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.unpause(&attacker);
        }));
        assert!(unpause_result.is_err());
    }

    #[test]
    fn test_zero_amount_rejected() {
        let (env, client, admin, relayer, _, secret) = setup_with_secret();
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let recipient = Address::generate(&env);

        let mut msg = create_bridge_message(
            &env,
            1u32,
            recipient,
            token_id.address(),
            0,
            BridgeOp::Mint,
        );
        msg.signature = sign_message(&env, &secret, &msg.message_hash.to_array());

        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.process_message(&relayer, &msg);
        }));
        assert!(result.is_err());
    }
}
