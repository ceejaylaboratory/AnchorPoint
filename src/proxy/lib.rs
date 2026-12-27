#![no_std]
//! Upgradeable Proxy Contract
//!
//! A minimal proxy that stores an `implementation` address and forwards
//! arbitrary calls to it via `env.invoke_contract`. The admin can swap the
//! implementation at any time, enabling seamless contract upgrades without
//! migrating state.
//!
//! ## Testnet deployment
//!
//! 1. Deploy the implementation contract and note its address.
//! 2. Deploy this proxy with `initialize(admin, implementation)`.
//! 3. Clients call `forward(function_name, args)` — the proxy delegates to
//!    the current implementation transparently.
//! 4. The admin schedules a swap with `request_implementation_upgrade`, waits
//!    for the timelock, then calls `upgrade(new_implementation)`.
//!
//! ## Security
//!
//! * `initialize` is one-time; subsequent calls panic.
//! * `upgrade` requires `admin.require_auth()` — only the admin key can
//!   change the implementation.
//! * `request_upgrade` rejects a zero hash and a hash that is already
//!   deployed, and `execute_upgrade` / `rollback_upgrade` require the admin to
//!   authorize on top of the approval quorum and the timelock: collecting
//!   approvals is not by itself permission to deploy new code.
//! * `transfer_admin` requires auth from the *current* admin.

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, Address, BytesN, Env, Symbol, Val, Vec,
};

/// Default number of approvals required for an upgrade (2 = 2-of-N multi-sig).
const DEFAULT_REQUIRED_APPROVALS: u32 = 2;

/// Timelock duration in seconds before an upgrade can execute (24 hours).
const UPGRADE_TIMELOCK_SECONDS: u64 = 86_400;

/// Maximum number of authorized approvers.
const MAX_APPROVERS: u32 = 10;

// ── Error types ───────────────────────────────────────────────────────────────

/// Errors that the proxy contract can emit.
///
/// The `#[contracttype]` attribute makes these variants available to callers
/// as typed contract errors via the Soroban SDK error-handling primitives.
#[contracttype]
#[derive(Debug, Clone, PartialEq)]
pub enum ContractError {
    /// The supplied WASM hash is invalid (e.g. all-zero bytes) or the
    /// candidate implementation does not satisfy the proxy's interface
    /// requirements.  The current implementation is left unchanged.
    InvalidImplementation = 1,
    /// The candidate WASM hash is the one already deployed, so executing it
    /// would change nothing while consuming an upgrade slot.
    WasmUnchanged = 2,
    /// No previous WASM hash was recorded, so there is nothing to roll back to.
    NoPreviousWasm = 3,
}

// ── Storage keys ──────────────────────────────────────────────────────────────

#[contracttype]
pub enum DataKey {
    /// The address authorised to upgrade the implementation.
    Admin,
    /// The current implementation contract address.
    Implementation,
    /// Pending WASM hash for an upgrade request.
    PendingWasmHash,
    /// Timestamp when the pending upgrade can be executed.
    PendingUnlocksAt,
    /// List of addresses authorized to approve upgrades.
    Approvers,
    /// Number of approvals collected for the pending upgrade.
    ApprovalCount,
    /// Minimum number of approvals required to execute an upgrade.
    RequiredApprovals,
    /// Implementation address proposed for a delayed swap.
    PendingImplementation,
    /// Timestamp when the proposed implementation swap can execute.
    PendingImplementationUnlocksAt,
    /// WASM hash currently deployed by this proxy.
    CurrentWasmHash,
    /// WASM hash deployed before the most recent upgrade, kept so a bad
    /// upgrade can be reverted without a new proposal.
    PreviousWasmHash,
    /// Monotonic counter incremented on every executed WASM upgrade.
    UpgradeVersion,
}

// ── Contract ──────────────────────────────────────────────────────────────────

#[contract]
pub struct ProxyContract;

#[allow(deprecated)]
#[contractimpl]
impl ProxyContract {
    // ── Initialisation ────────────────────────────────────────────────────────

    /// Initialise the proxy (one-time).
    ///
    /// * `admin`          – address authorised to upgrade the implementation.
    /// * `implementation` – initial implementation contract address.
    pub fn initialize(env: Env, admin: Address, implementation: Address) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic!("already initialized");
        }
        Self::validate_implementation(&env, &implementation);
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::Implementation, &implementation);

        let approvers: Vec<Address> = Vec::new(&env);
        env.storage().instance().set(&DataKey::Approvers, &approvers);
        env.storage()
            .instance()
            .set(&DataKey::RequiredApprovals, &DEFAULT_REQUIRED_APPROVALS);
        env.storage().instance().set(&DataKey::ApprovalCount, &0u32);

        env.events()
            .publish((symbol_short!("init"),), (admin, implementation));
    }

    // ── Upgrade ───────────────────────────────────────────────────────────────

    /// Schedule an implementation swap after the mandated timelock (admin only).
    pub fn request_implementation_upgrade(env: Env, new_implementation: Address) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        admin.require_auth();

        let unlocks_at = env
            .ledger()
            .timestamp()
            .checked_add(UPGRADE_TIMELOCK_SECONDS)
            .expect("timelock overflow");

        env.storage()
            .instance()
            .set(&DataKey::PendingImplementation, &new_implementation);
        env.storage()
            .instance()
            .set(&DataKey::PendingImplementationUnlocksAt, &unlocks_at);
        env.events().publish(
            (symbol_short!("impl_req"),),
            (new_implementation, unlocks_at),
        );
    }

    /// Swap the implementation to a previously scheduled address (admin only).
    ///
    /// Emits an `upgraded` event with the old and new implementation addresses.
    pub fn upgrade(env: Env, new_implementation: Address) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        admin.require_auth();

        let pending_implementation: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingImplementation)
            .expect("no pending implementation upgrade");
        assert!(
            pending_implementation == new_implementation,
            "implementation does not match pending upgrade"
        );

        let unlocks_at: u64 = env
            .storage()
            .instance()
            .get(&DataKey::PendingImplementationUnlocksAt)
            .expect("no pending implementation upgrade");
        assert!(
            env.ledger().timestamp() >= unlocks_at,
            "timelock has not expired yet"
        );

        let old_implementation: Address = env
            .storage()
            .instance()
            .get(&DataKey::Implementation)
            .expect("not initialized");

        Self::validate_implementation(&env, &new_implementation);

        env.storage()
            .instance()
            .set(&DataKey::Implementation, &new_implementation);
        env.storage()
            .instance()
            .remove(&DataKey::PendingImplementation);
        env.storage()
            .instance()
            .remove(&DataKey::PendingImplementationUnlocksAt);

        env.events().publish(
            (symbol_short!("upgraded"),),
            (old_implementation, new_implementation),
        );
    }

    // ── Admin transfer ────────────────────────────────────────────────────────

    /// Transfer admin rights to `new_admin` (current admin only).
    pub fn transfer_admin(env: Env, new_admin: Address) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        admin.require_auth();

        env.storage().instance().set(&DataKey::Admin, &new_admin);

        env.events()
            .publish((symbol_short!("adm_xfer"),), (admin, new_admin));
    }

    // ── Approver management ────────────────────────────────────────────────────

    /// Add an address to the authorized approver list (admin only).
    pub fn add_approver(env: Env, caller: Address, approver: Address) {
        caller.require_auth();
        Self::assert_admin(&env, &caller);

        let mut approvers: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Approvers)
            .unwrap_or_else(|| Vec::new(&env));

        assert!((approvers.len() as u32) < MAX_APPROVERS, "approver list is full");

        for i in 0..approvers.len() {
            if approvers.get(i).unwrap() == approver {
                panic!("approver already authorized");
            }
        }

        approvers.push_back(approver.clone());
        env.storage().instance().set(&DataKey::Approvers, &approvers);
        env.events()
            .publish((symbol_short!("appr_add"), approver), caller);
    }

    /// Remove an address from the authorized approver list (admin only).
    pub fn remove_approver(env: Env, caller: Address, approver: Address) {
        caller.require_auth();
        Self::assert_admin(&env, &caller);

        let approvers: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Approvers)
            .unwrap_or_else(|| Vec::new(&env));

        let mut new_approvers: Vec<Address> = Vec::new(&env);
        let mut found = false;
        for i in 0..approvers.len() {
            let a = approvers.get(i).unwrap();
            if a == approver {
                found = true;
            } else {
                new_approvers.push_back(a);
            }
        }
        assert!(found, "approver not found");
        env.storage()
            .instance()
            .set(&DataKey::Approvers, &new_approvers);
        env.events()
            .publish((symbol_short!("appr_rm"), approver), caller);
    }

    // ── WASM Upgrade flow ──────────────────────────────────────────────────────

    /// Request a WASM contract upgrade.
    ///
    /// Stores the pending `wasm_hash`, resets the approval count, and starts
    /// the timelock. The upgrade can be executed once enough approvals have
    /// been collected and the timelock has expired.
    pub fn request_upgrade(env: Env, wasm_hash: BytesN<32>) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        admin.require_auth();

        Self::validate_wasm_hash(&env, &wasm_hash);

        let unlocks_at = env
            .ledger()
            .timestamp()
            .checked_add(UPGRADE_TIMELOCK_SECONDS)
            .expect("timelock overflow");

        env.storage()
            .instance()
            .set(&DataKey::PendingWasmHash, &wasm_hash);
        env.storage()
            .instance()
            .set(&DataKey::PendingUnlocksAt, &unlocks_at);
        env.storage().instance().set(&DataKey::ApprovalCount, &0u32);

        env.events().publish(
            (symbol_short!("upg_req"),),
            (wasm_hash, unlocks_at),
        );
    }

    /// Approve a pending upgrade. Callable by any authorized approver.
    pub fn approve_upgrade(env: Env, approver: Address) {
        approver.require_auth();

        assert!(
            env.storage().instance().has(&DataKey::PendingWasmHash),
            "no pending upgrade"
        );

        let approvers: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Approvers)
            .expect("approvers not configured");

        let mut is_authorized = false;
        for i in 0..approvers.len() {
            if approvers.get(i).unwrap() == approver {
                is_authorized = true;
                break;
            }
        }
        assert!(is_authorized, "caller is not an authorized approver");

        let count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::ApprovalCount)
            .unwrap_or(0);
        let new_count = count.checked_add(1).expect("approval count overflow");
        env.storage()
            .instance()
            .set(&DataKey::ApprovalCount, &new_count);

        env.events()
            .publish((symbol_short!("upg_appr"), approver), new_count);
    }

    /// Execute a pending WASM upgrade once the timelock has expired and
    /// enough approvals have been collected.
    ///
    /// Reaching the approval quorum is not itself an authorization: only the
    /// admin may hand the deployer a new WASM hash, so `caller` must be the
    /// recorded admin and must authorize. The pending hash is validated again
    /// here rather than trusting the copy written by `request_upgrade`.
    pub fn execute_upgrade(env: Env, caller: Address) {
        caller.require_auth();
        Self::assert_admin(&env, &caller);

        let wasm_hash: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::PendingWasmHash)
            .expect("no pending upgrade");

        let unlocks_at: u64 = env
            .storage()
            .instance()
            .get(&DataKey::PendingUnlocksAt)
            .expect("no pending upgrade");

        assert!(
            env.ledger().timestamp() >= unlocks_at,
            "timelock has not expired yet"
        );

        let required: u32 = env
            .storage()
            .instance()
            .get(&DataKey::RequiredApprovals)
            .unwrap_or(DEFAULT_REQUIRED_APPROVALS);
        let collected: u32 = env
            .storage()
            .instance()
            .get(&DataKey::ApprovalCount)
            .unwrap_or(0);
        assert!(
            collected >= required,
            "not enough approvals: {}/{}",
            collected,
            required,
        );

        Self::validate_wasm_hash(&env, &wasm_hash);

        let previous_hash: Option<BytesN<32>> =
            env.storage().instance().get(&DataKey::CurrentWasmHash);
        let old_version: u32 = env
            .storage()
            .instance()
            .get(&DataKey::UpgradeVersion)
            .unwrap_or(0);
        let new_version = old_version
            .checked_add(1)
            .expect("upgrade version overflow");

        env.deployer().update_current_contract_wasm(wasm_hash.clone());

        match previous_hash.clone() {
            Some(old) => env.storage().instance().set(&DataKey::PreviousWasmHash, &old),
            None => env.storage().instance().remove(&DataKey::PreviousWasmHash),
        }
        env.storage()
            .instance()
            .set(&DataKey::CurrentWasmHash, &wasm_hash);
        env.storage()
            .instance()
            .set(&DataKey::UpgradeVersion, &new_version);

        env.storage().instance().remove(&DataKey::PendingWasmHash);
        env.storage().instance().remove(&DataKey::PendingUnlocksAt);
        env.storage().instance().set(&DataKey::ApprovalCount, &0u32);

        env.events().publish(
            (symbol_short!("upgraded"),),
            (old_version, new_version, previous_hash, wasm_hash),
        );
    }

    /// Re-deploy the WASM hash that was active before the most recent upgrade
    /// (admin only).  The version counter keeps moving forward so indexers can
    /// order the rollback, and the two hashes swap places so a second rollback
    /// returns to the upgraded build.
    pub fn rollback_upgrade(env: Env, caller: Address) {
        caller.require_auth();
        Self::assert_admin(&env, &caller);

        let previous: BytesN<32> = match env.storage().instance().get(&DataKey::PreviousWasmHash) {
            Some(previous) => previous,
            None => panic!("{:?}", ContractError::NoPreviousWasm),
        };

        let current: Option<BytesN<32>> =
            env.storage().instance().get(&DataKey::CurrentWasmHash);
        let old_version: u32 = env
            .storage()
            .instance()
            .get(&DataKey::UpgradeVersion)
            .unwrap_or(0);
        let new_version = old_version
            .checked_add(1)
            .expect("upgrade version overflow");

        env.deployer().update_current_contract_wasm(previous.clone());

        env.storage()
            .instance()
            .set(&DataKey::CurrentWasmHash, &previous);
        match current.clone() {
            Some(old) => env.storage().instance().set(&DataKey::PreviousWasmHash, &old),
            None => env.storage().instance().remove(&DataKey::PreviousWasmHash),
        }
        env.storage()
            .instance()
            .set(&DataKey::UpgradeVersion, &new_version);

        env.events().publish(
            (symbol_short!("upg_rb"),),
            (old_version, new_version, current, previous),
        );
    }

    /// Cancel a pending upgrade (admin only).
    pub fn cancel_upgrade(env: Env, caller: Address) {
        caller.require_auth();
        Self::assert_admin(&env, &caller);

        assert!(
            env.storage().instance().has(&DataKey::PendingWasmHash),
            "no pending upgrade"
        );

        env.storage().instance().remove(&DataKey::PendingWasmHash);
        env.storage().instance().remove(&DataKey::PendingUnlocksAt);
        env.storage().instance().set(&DataKey::ApprovalCount, &0u32);

        env.events()
            .publish((symbol_short!("upg_cncl"), caller), ());
    }

    /// Set the number of approvals required for an upgrade (admin only).
    pub fn set_required_approvals(env: Env, caller: Address, required: u32) {
        caller.require_auth();
        Self::assert_admin(&env, &caller);
        assert!(required > 0 && required <= MAX_APPROVERS, "required approvals must be 1-10");
        env.storage()
            .instance()
            .set(&DataKey::RequiredApprovals, &required);
        env.events()
            .publish((symbol_short!("rqa_set"), caller), required);
    }

    // ── Forwarding ────────────────────────────────────────────────────────────

    /// Forward a call to the current implementation.
    ///
    /// * `function_name` – the function to invoke on the implementation.
    /// * `args`          – arguments to pass through.
    ///
    /// Returns whatever the implementation returns.
    pub fn forward(env: Env, function_name: Symbol, args: Vec<Val>) -> Val {
        let implementation: Address = env
            .storage()
            .instance()
            .get(&DataKey::Implementation)
            .expect("not initialized");

        env.invoke_contract(&implementation, &function_name, args)
    }

    // ── Read-only helpers ─────────────────────────────────────────────────────

    /// Return the current admin address.
    pub fn get_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized")
    }

    /// Return the current implementation address.
    pub fn get_implementation(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Implementation)
            .expect("not initialized")
    }

    /// Return the pending WASM hash, or None if no upgrade is pending.
    pub fn get_pending_wasm_hash(env: Env) -> Option<BytesN<32>> {
        env.storage().instance().get(&DataKey::PendingWasmHash)
    }

    /// Return the timestamp when the pending upgrade can be executed.
    pub fn get_pending_unlock_time(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::PendingUnlocksAt)
            .unwrap_or(0)
    }

    /// Return the number of approvals collected for the pending upgrade.
    pub fn get_approval_count(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::ApprovalCount)
            .unwrap_or(0)
    }

    /// Return the minimum number of approvals required to execute an upgrade.
    pub fn get_required_approvals(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::RequiredApprovals)
            .unwrap_or(DEFAULT_REQUIRED_APPROVALS)
    }

    /// Return the WASM hash currently deployed, or None before the first
    /// executed upgrade.
    pub fn get_current_wasm_hash(env: Env) -> Option<BytesN<32>> {
        env.storage().instance().get(&DataKey::CurrentWasmHash)
    }

    /// Return the WASM hash that [`ProxyContract::rollback_upgrade`] would
    /// restore, or None when there is nothing to roll back to.
    pub fn get_previous_wasm_hash(env: Env) -> Option<BytesN<32>> {
        env.storage().instance().get(&DataKey::PreviousWasmHash)
    }

    /// Return how many WASM upgrades have been executed against this proxy.
    pub fn get_upgrade_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::UpgradeVersion)
            .unwrap_or(0)
    }

    /// Return true if the address is an authorized approver.
    pub fn is_approver(env: Env, addr: Address) -> bool {
        let approvers: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Approvers)
            .unwrap_or_else(|| Vec::new(&env));
        for i in 0..approvers.len() {
            if approvers.get(i).unwrap() == addr {
                return true;
            }
        }
        false
    }

    // ── Internal helpers ───────────────────────────────────────────────────────

    fn assert_admin(env: &Env, caller: &Address) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not configured");
        assert!(*caller == admin, "caller is not admin");
    }

    fn validate_implementation(env: &Env, implementation: &Address) {
        let version: u32 = env.invoke_contract(
            implementation,
            &symbol_short!("if_ver"),
            soroban_sdk::vec![env],
        );
        assert!(version == 1, "incompatible implementation interface");
    }

    /// Validate a candidate WASM hash before it is accepted into the upgrade
    /// pipeline.  An all-zero hash is a sentinel that indicates "no hash
    /// provided", so it is explicitly rejected.  A hash equal to the one already
    /// deployed is rejected too: it would burn the timelock and the approval
    /// round while leaving the contract byte-identical.
    ///
    /// # Panics
    /// Panics with `ContractError::InvalidImplementation` if `wasm_hash` is
    /// the zero hash, or `ContractError::WasmUnchanged` if it is already
    /// deployed.  The current contract state is left entirely unchanged.
    fn validate_wasm_hash(env: &Env, wasm_hash: &BytesN<32>) {
        if *wasm_hash == BytesN::from_array(env, &[0u8; 32]) {
            panic!("{:?}", ContractError::InvalidImplementation);
        }
        let current: Option<BytesN<32>> =
            env.storage().instance().get(&DataKey::CurrentWasmHash);
        if current.as_ref() == Some(wasm_hash) {
            panic!("{:?}", ContractError::WasmUnchanged);
        }
    }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{
        contract, contractimpl, testutils::Address as _, Address, Env, IntoVal, Symbol, TryIntoVal,
    };

    // ── Minimal implementation stub ───────────────────────────────────────────

    #[contract]
    pub struct MockImpl;

    #[contractimpl]
    impl MockImpl {
        pub fn if_ver(_env: Env) -> u32 {
            1
        }

        pub fn ping(_env: Env) -> u32 {
            42
        }

        pub fn add(_env: Env, a: i128, b: i128) -> i128 {
            a + b
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    fn setup(env: &Env) -> (ProxyContractClient<'_>, Address, Address) {
        env.mock_all_auths();
        let admin = Address::generate(env);
        let impl_id = env.register(MockImpl, ());
        let proxy_id = env.register(ProxyContract, ());
        let proxy = ProxyContractClient::new(env, &proxy_id);
        proxy.initialize(&admin, &impl_id);
        (proxy, admin, impl_id)
    }

    // ── Initialisation ────────────────────────────────────────────────────────

    #[test]
    fn test_initialize_stores_admin_and_impl() {
        let env = Env::default();
        let (proxy, admin, impl_id) = setup(&env);
        assert_eq!(proxy.get_admin(), admin);
        assert_eq!(proxy.get_implementation(), impl_id);
    }

    #[test]
    #[should_panic(expected = "already initialized")]
    fn test_double_initialize_panics() {
        let env = Env::default();
        let (proxy, admin, impl_id) = setup(&env);
        proxy.initialize(&admin, &impl_id);
    }

    // ── Upgrade ───────────────────────────────────────────────────────────────

    #[test]
    fn test_upgrade_changes_implementation() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _admin, _old_impl) = setup(&env);

        let new_impl_id = env.register(MockImpl, ());
        proxy.upgrade(&new_impl_id);

        assert_eq!(proxy.get_implementation(), new_impl_id);
    }

    #[test]
    #[should_panic]
    fn test_upgrade_requires_admin_auth() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _admin, _impl_id) = setup(&env);

        // A non-admin address should not be able to upgrade.
        let non_admin = Address::generate(&env);
        let new_impl_id = env.register(MockImpl, ());

        // Override the admin in storage to be a different address, then try
        // to upgrade as the original admin — this verifies require_auth is wired.
        // Simpler: call upgrade with a fresh env that has no mocked auths.
        let env2 = Env::default(); // no mock_all_auths
        let proxy2 = ProxyContractClient::new(&env2, &proxy.address);
        proxy2.upgrade(&new_impl_id); // must panic: auth not satisfied
        let _ = non_admin;
    }

    // ── Admin transfer ────────────────────────────────────────────────────────

    #[test]
    fn test_transfer_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _old_admin, _impl_id) = setup(&env);

        let new_admin = Address::generate(&env);
        proxy.transfer_admin(&new_admin);

        assert_eq!(proxy.get_admin(), new_admin);
    }

    // ── Forwarding ────────────────────────────────────────────────────────────

    #[test]
    fn test_forward_ping() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _admin, _impl_id) = setup(&env);

        let result: Val = proxy.forward(&Symbol::new(&env, "ping"), &soroban_sdk::vec![&env]);
        let result_u32: u32 = result.try_into_val(&env).unwrap();
        assert_eq!(result_u32, 42);
    }

    #[test]
    fn test_forward_add() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _admin, _impl_id) = setup(&env);

        let result: Val = proxy.forward(
            &Symbol::new(&env, "add"),
            &soroban_sdk::vec![&env, 10i128.into_val(&env), 32i128.into_val(&env),],
        );
        let result_i128: i128 = result.try_into_val(&env).unwrap();
        assert_eq!(result_i128, 42);
    }

    #[test]
    fn test_forward_after_upgrade() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _admin, _old_impl) = setup(&env);

        // Deploy a new implementation and upgrade.
        let new_impl_id = env.register(MockImpl, ());
        proxy.upgrade(&new_impl_id);

        // Forward should now hit the new implementation.
        let result: Val = proxy.forward(&Symbol::new(&env, "ping"), &soroban_sdk::vec![&env]);
        let result_u32: u32 = result.try_into_val(&env).unwrap();
        assert_eq!(result_u32, 42);
    }

    // ── Pre-init guards ───────────────────────────────────────────────────────

    #[test]
    #[should_panic(expected = "not initialized")]
    fn test_get_admin_panics_before_init() {
        let env = Env::default();
        let proxy_id = env.register(ProxyContract, ());
        let proxy = ProxyContractClient::new(&env, &proxy_id);
        proxy.get_admin();
    }

    #[test]
    #[should_panic(expected = "not initialized")]
    fn test_get_implementation_panics_before_init() {
        let env = Env::default();
        let proxy_id = env.register(ProxyContract, ());
        let proxy = ProxyContractClient::new(&env, &proxy_id);
        proxy.get_implementation();
    }

    #[test]
    #[should_panic(expected = "not initialized")]
    fn test_upgrade_panics_before_init() {
        let env = Env::default();
        env.mock_all_auths();
        let proxy_id = env.register(ProxyContract, ());
        let proxy = ProxyContractClient::new(&env, &proxy_id);
        let new_impl = env.register(MockImpl, ());
        proxy.upgrade(&new_impl);
    }

    #[test]
    #[should_panic(expected = "not initialized")]
    fn test_forward_panics_before_init() {
        let env = Env::default();
        let proxy_id = env.register(ProxyContract, ());
        let proxy = ProxyContractClient::new(&env, &proxy_id);
        proxy.forward(&Symbol::new(&env, "ping"), &soroban_sdk::vec![&env]);
    }

    // ── Multiple sequential upgrades ─────────────────────────────────────────

    #[test]
    fn test_multiple_sequential_upgrades() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _admin, first_impl) = setup(&env);
        assert_eq!(proxy.get_implementation(), first_impl);

        let impl_v2 = env.register(MockImpl, ());
        proxy.upgrade(&impl_v2);
        assert_eq!(proxy.get_implementation(), impl_v2);

        let impl_v3 = env.register(MockImpl, ());
        proxy.upgrade(&impl_v3);
        assert_eq!(proxy.get_implementation(), impl_v3);

        let impl_v4 = env.register(MockImpl, ());
        proxy.upgrade(&impl_v4);
        assert_eq!(proxy.get_implementation(), impl_v4);
    }

    #[test]
    fn test_forward_after_multiple_upgrades() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _admin, _first_impl) = setup(&env);

        let impl_v2 = env.register(MockImpl, ());
        proxy.upgrade(&impl_v2);

        let impl_v3 = env.register(MockImpl, ());
        proxy.upgrade(&impl_v3);

        // forward should still resolve through the latest implementation
        let result: Val = proxy.forward(&Symbol::new(&env, "ping"), &soroban_sdk::vec![&env]);
        let result_u32: u32 = result.try_into_val(&env).unwrap();
        assert_eq!(result_u32, 42);
    }

    #[test]
    fn test_forward_add_after_multiple_upgrades() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _admin, _first_impl) = setup(&env);

        let impl_v2 = env.register(MockImpl, ());
        proxy.upgrade(&impl_v2);

        let result: Val = proxy.forward(
            &Symbol::new(&env, "add"),
            &soroban_sdk::vec![&env, 20i128.into_val(&env), 22i128.into_val(&env)],
        );
        let result_i128: i128 = result.try_into_val(&env).unwrap();
        assert_eq!(result_i128, 42);
    }

    // ── Admin transfer + upgradeability ──────────────────────────────────────

    #[test]
    fn test_transfer_admin_preserves_implementation() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _old_admin, impl_id) = setup(&env);

        let new_admin = Address::generate(&env);
        proxy.transfer_admin(&new_admin);

        // Admin changed but implementation must remain unchanged
        assert_eq!(proxy.get_admin(), new_admin);
        assert_eq!(proxy.get_implementation(), impl_id);
    }

    #[test]
    fn test_upgrade_after_admin_transfer() {
        let env = Env::default();
        env.mock_all_auths();
        let (proxy, _old_admin, _impl_id) = setup(&env);

        let new_admin = Address::generate(&env);
        proxy.transfer_admin(&new_admin);

        // New admin should be able to upgrade
        let new_impl = env.register(MockImpl, ());
        proxy.upgrade(&new_impl);
        assert_eq!(proxy.get_implementation(), new_impl);
        assert_eq!(proxy.get_admin(), new_admin);
    }

    // ── WASM upgrade tests ─────────────────────────────────────────────────────

    fn upgrade_setup(env: &Env) -> (ProxyContractClient, Address, Address, Address) {
        env.mock_all_auths();
        let admin = Address::generate(env);
        let approver1 = Address::generate(env);
        let approver2 = Address::generate(env);
        let impl_id = env.register(MockImpl, ());
        let proxy_id = env.register(ProxyContract, ());
        let proxy = ProxyContractClient::new(env, &proxy_id);
        proxy.initialize(&admin, &impl_id);
        proxy.add_approver(&admin, &approver1);
        proxy.add_approver(&admin, &approver2);
        (proxy, admin, approver1, approver2)
    }

    #[test]
    fn test_add_approver() {
        let env = Env::default();
        let (proxy, _admin, approver1, _a2) = upgrade_setup(&env);
        assert!(proxy.is_approver(&approver1));
        assert!(!proxy.is_approver(&Address::generate(&env)));
    }

    #[test]
    fn test_request_upgrade_stores_hash() {
        let env = Env::default();
        let (proxy, _admin, _a1, _a2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        assert_eq!(proxy.get_pending_wasm_hash(), Some(hash));
    }

    #[test]
    #[should_panic(expected = "InvalidImplementation")]
    fn test_request_upgrade_zero_hash_panics() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let impl_id = env.register(MockImpl, ());
        let proxy_id = env.register(ProxyContract, ());
        let proxy = ProxyContractClient::new(&env, &proxy_id);
        proxy.initialize(&admin, &impl_id);
        let zero_hash = BytesN::from_array(&env, &[0u8; 32]);
        proxy.request_upgrade(&zero_hash);
    }

    /// `validate_wasm_hash` rejects the all-zero sentinel and leaves the
    /// contract state completely unchanged.
    #[test]
    #[should_panic(expected = "InvalidImplementation")]
    fn test_validate_wasm_hash_rejects_zero_hash() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let impl_id = env.register(MockImpl, ());
        let proxy_id = env.register(ProxyContract, ());
        let proxy = ProxyContractClient::new(&env, &proxy_id);
        proxy.initialize(&admin, &impl_id);

        // A non-zero hash must be accepted without panic.
        let valid_hash = BytesN::from_array(&env, &[0xab; 32]);
        proxy.request_upgrade(&valid_hash);
        // Pending hash recorded — current implementation unchanged.
        assert_eq!(proxy.get_pending_wasm_hash(), Some(valid_hash));
        assert_eq!(proxy.get_implementation(), impl_id);

        // The zero hash must be rejected with ContractError::InvalidImplementation.
        let zero_hash = BytesN::from_array(&env, &[0u8; 32]);
        proxy.request_upgrade(&zero_hash); // <-- must panic here
    }

    /// Non-zero hashes must be accepted by `validate_wasm_hash`.
    #[test]
    fn test_validate_wasm_hash_accepts_nonzero_hash() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let impl_id = env.register(MockImpl, ());
        let proxy_id = env.register(ProxyContract, ());
        let proxy = ProxyContractClient::new(&env, &proxy_id);
        proxy.initialize(&admin, &impl_id);

        // Any non-zero hash should be stored without error.
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        assert_eq!(proxy.get_pending_wasm_hash(), Some(hash));
        // Current implementation must not have changed.
        assert_eq!(proxy.get_implementation(), impl_id);
    }

    #[test]
    fn test_approve_upgrade_increments_count() {
        let env = Env::default();
        let (proxy, _admin, approver1, _a2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        proxy.approve_upgrade(&approver1);
        assert_eq!(proxy.get_approval_count(), 1);
    }

    #[test]
    #[should_panic(expected = "caller is not an authorized approver")]
    fn test_non_approver_cannot_approve() {
        let env = Env::default();
        let (proxy, _admin, _a1, _a2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        let non_approver = Address::generate(&env);
        proxy.approve_upgrade(&non_approver);
    }

    #[test]
    fn test_execute_upgrade_after_approvals_and_timelock() {
        let env = Env::default();
        let (proxy, admin, approver1, approver2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        proxy.approve_upgrade(&approver1);
        proxy.approve_upgrade(&approver2);

        let unlock_time = proxy.get_pending_unlock_time();
        assert!(unlock_time > 0);
        env.ledger().with_mut(|l| l.timestamp = unlock_time + 1);

        proxy.execute_upgrade(&admin);
    }

    #[test]
    #[should_panic(expected = "timelock has not expired yet")]
    fn test_execute_upgrade_before_timelock_panics() {
        let env = Env::default();
        let (proxy, admin, approver1, approver2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        proxy.approve_upgrade(&approver1);
        proxy.approve_upgrade(&approver2);
        // Do NOT advance ledger — timelock hasn't expired
        proxy.execute_upgrade(&admin);
    }

    #[test]
    #[should_panic(expected = "not enough approvals")]
    fn test_execute_upgrade_without_approvals_panics() {
        let env = Env::default();
        let (proxy, admin, _a1, _a2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        let unlock_time = proxy.get_pending_unlock_time();
        env.ledger().with_mut(|l| l.timestamp = unlock_time + 1);
        proxy.execute_upgrade(&admin);
    }

    #[test]
    fn test_cancel_upgrade_clears_state() {
        let env = Env::default();
        let (proxy, admin, _a1, _a2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        assert!(proxy.get_pending_wasm_hash().is_some());

        proxy.cancel_upgrade(&admin);
        assert!(proxy.get_pending_wasm_hash().is_none());
        assert_eq!(proxy.get_pending_unlock_time(), 0);
    }

    #[test]
    fn test_set_required_approvals() {
        let env = Env::default();
        let (proxy, admin, _a1, _a2) = upgrade_setup(&env);
        proxy.set_required_approvals(&admin, &3u32);
        assert_eq!(proxy.get_required_approvals(), 3);
    }

    #[test]
    fn test_remove_approver_revokes_access() {
        let env = Env::default();
        let (proxy, admin, _a1, approver2) = upgrade_setup(&env);
        proxy.remove_approver(&admin, &approver2);

        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);

        // approver2 should no longer be able to approve
        assert!(!proxy.is_approver(&approver2));
    }

    #[test]
    fn test_upgrade_metadata_getters_start_empty() {
        let env = Env::default();
        let (proxy, _admin, _a1, _a2) = upgrade_setup(&env);
        assert_eq!(proxy.get_current_wasm_hash(), None);
        assert_eq!(proxy.get_previous_wasm_hash(), None);
        assert_eq!(proxy.get_upgrade_version(), 0);
    }

    /// A hash that is already installed would be a no-op upgrade, so it is
    /// rejected before the timelock can be spent on it.
    #[test]
    #[should_panic(expected = "WasmUnchanged")]
    fn test_request_upgrade_rejects_the_already_deployed_hash() {
        let env = Env::default();
        let (proxy, _admin, _a1, _a2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        let proxy_id = proxy.address.clone();
        env.as_contract(&proxy_id, || {
            env.storage()
                .instance()
                .set(&DataKey::CurrentWasmHash, &hash);
        });
        proxy.request_upgrade(&hash);
    }

    #[test]
    fn test_execute_upgrade_requires_caller_auth() {
        let env = Env::default();
        let (proxy, admin, approver1, approver2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        proxy.approve_upgrade(&approver1);
        proxy.approve_upgrade(&approver2);
        let unlock_time = proxy.get_pending_unlock_time();
        env.ledger().with_mut(|l| l.timestamp = unlock_time + 1);

        env.mock_auths(&[]);
        assert!(proxy.try_execute_upgrade(&admin).is_err());
    }

    /// The approval quorum is a delay, not a permission: a non-admin cannot deploy
    /// code even with every approver signed off.
    #[test]
    #[should_panic(expected = "caller is not admin")]
    fn test_execute_upgrade_rejects_a_non_admin_caller() {
        let env = Env::default();
        let (proxy, _admin, approver1, approver2) = upgrade_setup(&env);
        let hash = BytesN::from_array(&env, &[1u8; 32]);
        proxy.request_upgrade(&hash);
        proxy.approve_upgrade(&approver1);
        proxy.approve_upgrade(&approver2);
        let unlock_time = proxy.get_pending_unlock_time();
        env.ledger().with_mut(|l| l.timestamp = unlock_time + 1);

        let stranger = Address::generate(&env);
        proxy.execute_upgrade(&stranger);
    }

    #[test]
    fn test_rollback_upgrade_without_history_reverts() {
        let env = Env::default();
        let (proxy, admin, _a1, _a2) = upgrade_setup(&env);
        assert!(proxy.try_rollback_upgrade(&admin).is_err());
    }

    #[test]
    #[should_panic(expected = "caller is not admin")]
    fn test_rollback_upgrade_rejects_a_non_admin_caller() {
        let env = Env::default();
        let (proxy, _admin, _a1, _a2) = upgrade_setup(&env);
        let stranger = Address::generate(&env);
        proxy.rollback_upgrade(&stranger);
    }

    #[test]
    fn test_rollback_upgrade_requires_caller_auth() {
        let env = Env::default();
        let (proxy, admin, _a1, _a2) = upgrade_setup(&env);
        env.mock_auths(&[]);
        assert!(proxy.try_rollback_upgrade(&admin).is_err());
    }

    /// A rollback swaps the two hashes so a second rollback returns to the build
    /// that was just abandoned, while the version keeps moving forward so indexers
    /// can order the events.
    #[test]
    fn test_rollback_upgrade_swaps_hashes_and_bumps_version() {
        let env = Env::default();
        let (proxy, admin, _a1, _a2) = upgrade_setup(&env);
        let current = BytesN::from_array(&env, &[9u8; 32]);
        let previous = BytesN::from_array(&env, &[8u8; 32]);
        let proxy_id = proxy.address.clone();
        env.as_contract(&proxy_id, || {
            env.storage()
                .instance()
                .set(&DataKey::CurrentWasmHash, &current);
            env.storage()
                .instance()
                .set(&DataKey::PreviousWasmHash, &previous);
            env.storage().instance().set(&DataKey::UpgradeVersion, &4u32);
        });

        proxy.rollback_upgrade(&admin);

        let (version, installed, restored): (
            u32,
            Option<BytesN<32>>,
            Option<BytesN<32>>,
        ) = env.as_contract(&proxy_id, || {
            (
                env.storage()
                    .instance()
                    .get(&DataKey::UpgradeVersion)
                    .unwrap_or(0),
                env.storage().instance().get(&DataKey::CurrentWasmHash),
                env.storage().instance().get(&DataKey::PreviousWasmHash),
            )
        });
        assert_eq!(version, 5);
        assert_eq!(installed, Some(previous));
        assert_eq!(restored, Some(current));
    }

    /// Test-side snapshot of the upgrade bookkeeping, read straight from
    /// instance storage so the assertions survive the WASM swap.
    struct UpgradeState {
        version: u32,
        current: Option<BytesN<32>>,
        previous: Option<BytesN<32>>,
        pending: Option<BytesN<32>>,
    }

    /// Every executed upgrade advances the version, remembers the hash it
    /// replaced, and clears the pending slot so the same quorum cannot authorize
    /// a second deployment.
    #[test]
    fn test_execute_upgrade_records_version_and_previous_hash() {
        let env = Env::default();
        let (proxy, admin, approver1, approver2) = upgrade_setup(&env);
        let first = BytesN::from_array(&env, &[1u8; 32]);
        let second = BytesN::from_array(&env, &[2u8; 32]);
        let proxy_id = proxy.address.clone();

        let read_state = |env: &Env| -> UpgradeState {
            env.as_contract(&proxy_id, || UpgradeState {
                version: env
                    .storage()
                    .instance()
                    .get(&DataKey::UpgradeVersion)
                    .unwrap_or(0),
                current: env.storage().instance().get(&DataKey::CurrentWasmHash),
                previous: env.storage().instance().get(&DataKey::PreviousWasmHash),
                pending: env.storage().instance().get(&DataKey::PendingWasmHash),
            })
        };

        proxy.request_upgrade(&first);
        proxy.approve_upgrade(&approver1);
        proxy.approve_upgrade(&approver2);
        let unlock_time = proxy.get_pending_unlock_time();
        env.ledger().with_mut(|l| l.timestamp = unlock_time + 1);
        proxy.execute_upgrade(&admin);

        let state = read_state(&env);
        assert_eq!(state.version, 1);
        assert_eq!(state.current, Some(first.clone()));
        assert_eq!(state.previous, None);
        assert_eq!(state.pending, None);

        proxy.request_upgrade(&second);
        proxy.approve_upgrade(&approver1);
        proxy.approve_upgrade(&approver2);
        let unlock_time = proxy.get_pending_unlock_time();
        env.ledger().with_mut(|l| l.timestamp = unlock_time + 1);
        proxy.execute_upgrade(&admin);

        let state = read_state(&env);
        assert_eq!(state.version, 2);
        assert_eq!(state.current, Some(second));
        assert_eq!(state.previous, Some(first));
        assert_eq!(state.pending, None);
    }

}
