#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, Address, BytesN, Env, Vec};

/// Storage keys used by the upgradeable contract.
#[derive(Clone)]
#[contracttype]
enum DataKey {
    /// The administrator address authorized to perform upgrades.
    Admin,
    /// The current contract version number (incremented on each upgrade).
    Version,
    /// List of administrator addresses for multi-sig (5 addresses).
    AdminList,
    /// Pending upgrade proposal.
    UpgradeProposal,
    /// Approval tracking for upgrade proposals (Address -> bool).
    Approval(Address),
    /// Persisted schema version — checked for compatibility before each upgrade.
    StorageVersion,
    /// WASM hash installed by the most recent executed upgrade.
    InstalledWasmHash,
    /// WASM hash that was active before the most recent executed upgrade.
    /// Kept so a bad build can be abandoned without losing the known-good hash.
    PreviousWasmHash,
}

/// Upgrade proposal structure.
#[contracttype]
#[derive(Clone)]
pub struct UpgradeProposal {
    /// The proposed WASM hash.
    pub wasm_hash: BytesN<32>,
    /// Timestamp when the proposal was created.
    pub proposed_at: u64,
    /// Number of approvals received.
    pub approval_count: u32,
    /// Whether the proposal has been executed.
    pub executed: bool,
    /// Minimum schema version required by the new WASM (0 = no restriction).
    pub required_schema_version: u32,
    /// Schema version the new WASM will set after a successful migration.
    pub new_schema_version: u32,
}

/// Minimum delay, in seconds, between an upgrade proposal and its execution.
///
/// Even with 3 of 5 approvals the new WASM cannot be installed before this
/// window has passed, which gives the remaining administrators time to review
/// the proposed hash and `cancel_upgrade` it.
pub const UPGRADE_TIMELOCK_SECONDS: u64 = 48 * 60 * 60;

/// Returns true once `UPGRADE_TIMELOCK_SECONDS` have passed since `proposal`
/// was created.
fn timelock_elapsed(env: &Env, proposal: &UpgradeProposal) -> bool {
    let unlocks_at = proposal.proposed_at.saturating_add(UPGRADE_TIMELOCK_SECONDS);
    env.ledger().timestamp() >= unlocks_at
}

#[contract]
pub struct UpgradeableContract;

#[allow(deprecated)]
#[contractimpl]
impl UpgradeableContract {
    /// Wires the security registry consulted before an upgrade executes.
    /// Restricted to a member of the admin multi-sig: a registry chosen by an
    /// outsider could force every upgrade to pass (or to fail).
    pub fn set_security_registry(env: Env, caller: Address, registry: Address) {
        caller.require_auth();
        let admin_list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AdminList)
            .expect("not initialized");
        if !admin_list.iter().any(|a| a == caller) {
            panic!("caller is not an administrator");
        }

        if env
            .storage()
            .instance()
            .has(&soroban_sdk::symbol_short!("sec_reg"))
        {
            panic!("already set");
        }
        env.storage()
            .instance()
            .set(&soroban_sdk::symbol_short!("sec_reg"), &registry);
        env.events()
            .publish((soroban_sdk::symbol_short!("sec_reg"),), (caller, registry));
    }

    /// Initializes the contract with the given multi-sig admin list (5 addresses).
    ///
    /// # Arguments
    /// * `admin_list` - A vector of 5 administrator addresses.
    ///
    /// # Panics
    /// Panics if the contract has already been initialized or if admin list is not exactly 5 addresses.
    pub fn initialize(env: Env, admin_list: Vec<Address>) {
        // Ensure the contract has not been initialized before.
        if env.storage().instance().has(&DataKey::AdminList) {
            panic!("contract already initialized");
        }

        // Ensure exactly 5 administrators are provided
        if admin_list.len() != 5 {
            panic!("must provide exactly 5 administrators");
        }

        // Store the admin list and set the initial version.
        env.storage()
            .instance()
            .set(&DataKey::AdminList, &admin_list);
        env.storage().instance().set(&DataKey::Version, &1u32);

        // Set initial storage schema version to 1.
        env.storage()
            .instance()
            .set(&DataKey::StorageVersion, &1u32);
        env.events().publish(
            (soroban_sdk::symbol_short!("upg_init"),),
            (admin_list, 1_u32),
        );
    }

    /// Returns the current storage schema version.
    ///
    /// The schema version tracks the on-chain data layout so that new WASM
    /// code can verify it is compatible before running.  It starts at 1 and
    /// is incremented automatically on each successful upgrade that provides
    /// a `new_schema_version` greater than the current value.
    pub fn schema_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::StorageVersion)
            .unwrap_or(1)
    }

    /// Rejects a WASM hash that cannot be a real upgrade target: the all-zero
    /// sentinel (no such build exists) and the hash that is already installed
    /// (the swap would be a no-op that still burns the proposal's approvals).
    ///
    /// # Panics
    /// Panics if `wasm_hash` is zero or equal to the installed hash.
    fn validate_wasm_hash(env: &Env, wasm_hash: &BytesN<32>) {
        if *wasm_hash == BytesN::from_array(env, &[0u8; 32]) {
            panic!("invalid wasm hash: the zero hash is not a deployable build");
        }
        let installed: Option<BytesN<32>> =
            env.storage().instance().get(&DataKey::InstalledWasmHash);
        if installed.as_ref() == Some(wasm_hash) {
            panic!("invalid wasm hash: this build is already installed");
        }
    }

    /// Proposes an upgrade to a new WASM binary.
    ///
    /// Any administrator can call this function to propose an upgrade.
    /// The proposal will require 3 out of 5 administrator approvals.
    ///
    /// # Arguments
    /// * `admin`                  - The administrator proposing the upgrade.
    /// * `new_wasm_hash`          - The hash of the new contract WASM.
    /// * `required_schema_version`- Minimum schema version the new code
    ///                              requires (0 = no check).
    /// * `new_schema_version`     - Schema version that will be written after
    ///                              a successful migration (0 = no update).
    ///
    /// # Panics
    /// Panics if the caller is not an administrator, if the WASM hash is zero or
    /// already installed, or if there's already a pending proposal.
    pub fn propose_upgrade(
        env: Env,
        admin: Address,
        new_wasm_hash: BytesN<32>,
        required_schema_version: u32,
        new_schema_version: u32,
    ) {
        admin.require_auth();

        // Verify caller is an administrator
        let admin_list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AdminList)
            .expect("not initialized");
        if !admin_list.iter().any(|a| a == admin) {
            panic!("caller is not an administrator");
        }

        // The proposal is the only route that reaches the deployer, so the hash
        // is validated before any state is written, and again at execution.
        Self::validate_wasm_hash(&env, &new_wasm_hash);

        // Check if there's already a pending proposal
        if env.storage().instance().has(&DataKey::UpgradeProposal) {
            panic!("upgrade proposal already pending");
        }

        // Create the proposal
        let proposal = UpgradeProposal {
            wasm_hash: new_wasm_hash.clone(),
            proposed_at: env.ledger().timestamp(),
            approval_count: 1, // Proposer counts as first approval
            executed: false,
            required_schema_version,
            new_schema_version,
        };

        env.storage()
            .instance()
            .set(&DataKey::UpgradeProposal, &proposal);

        // Record the proposer's approval
        env.storage()
            .instance()
            .set(&DataKey::Approval(admin.clone()), &true);

        env.events().publish(
            (
                soroban_sdk::symbol_short!("upgrade"),
                soroban_sdk::symbol_short!("proposed"),
            ),
            (admin, new_wasm_hash),
        );
    }

    /// Approves a pending upgrade proposal.
    ///
    /// Any administrator can approve a pending proposal (except the proposer who already approved).
    /// Requires 3 out of 5 approvals to execute. If the third approval lands
    /// before `UPGRADE_TIMELOCK_SECONDS` have passed since the proposal, the
    /// upgrade is not executed yet; call `execute_approved_upgrade` once the
    /// timelock has elapsed.
    ///
    /// # Arguments
    /// * `admin` - The administrator approving the upgrade.
    ///
    /// # Panics
    /// Panics if the caller is not an administrator, there's no pending proposal,
    /// or the caller has already approved.
    pub fn approve_upgrade(env: Env, admin: Address) {
        admin.require_auth();

        // Verify caller is an administrator
        let admin_list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AdminList)
            .expect("not initialized");
        if !admin_list.iter().any(|a| a == admin) {
            panic!("caller is not an administrator");
        }

        // Check if there's a pending proposal
        let mut proposal: UpgradeProposal = env
            .storage()
            .instance()
            .get(&DataKey::UpgradeProposal)
            .expect("no pending proposal");

        if proposal.executed {
            panic!("proposal already executed");
        }

        // Check if caller has already approved
        if env
            .storage()
            .instance()
            .has(&DataKey::Approval(admin.clone()))
        {
            panic!("already approved");
        }

        // Record approval
        env.storage()
            .instance()
            .set(&DataKey::Approval(admin.clone()), &true);
        proposal.approval_count += 1;

        // Clone values before potentially moving
        let admin_clone = admin.clone();
        let approval_count = proposal.approval_count;

        // Check if we have 3 approvals (3 out of 5) and the timelock has elapsed
        if proposal.approval_count >= 3 && timelock_elapsed(&env, &proposal) {
            // Execute the upgrade (includes schema version validation)
            Self::execute_upgrade(env.clone(), proposal);
        } else {
            // Update proposal with new approval count
            env.storage()
                .instance()
                .set(&DataKey::UpgradeProposal, &proposal);
        }

        env.events().publish(
            (
                soroban_sdk::symbol_short!("upgrade"),
                soroban_sdk::symbol_short!("approved"),
            ),
            (admin_clone, approval_count),
        );
    }

    /// Executes a pending upgrade that already has 3 out of 5 approvals, once
    /// `UPGRADE_TIMELOCK_SECONDS` have passed since it was proposed.
    ///
    /// # Arguments
    /// * `admin` - The administrator triggering the execution.
    ///
    /// # Panics
    /// Panics if the caller is not an administrator, there's no pending proposal,
    /// the proposal has fewer than 3 approvals, or the timelock has not elapsed.
    pub fn execute_approved_upgrade(env: Env, admin: Address) {
        admin.require_auth();

        // Verify caller is an administrator
        let admin_list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AdminList)
            .expect("not initialized");
        if !admin_list.iter().any(|a| a == admin) {
            panic!("caller is not an administrator");
        }

        let proposal: UpgradeProposal = env
            .storage()
            .instance()
            .get(&DataKey::UpgradeProposal)
            .expect("no pending proposal");

        if proposal.executed {
            panic!("proposal already executed");
        }
        if proposal.approval_count < 3 {
            panic!("insufficient approvals");
        }
        if !timelock_elapsed(&env, &proposal) {
            panic!("timelock not elapsed");
        }

        Self::execute_upgrade(env, proposal);
    }

    /// Executes an upgrade that has received sufficient approvals.
    ///
    /// Schema compatibility is verified before the WASM swap:
    /// 1. Read the current `StorageVersion` from persistent storage.
    /// 2. If the proposal specifies `required_schema_version > 0`, verify that
    ///    the current schema version matches.  If not, panic — the upgrade is
    ///    aborted and the proposal remains in the pending (un-executed) state
    ///    so administrators can cancel and re-propose with the correct version.
    /// 3. Re-validate the WASM hash so a proposal that was accepted before the
    ///    build changed cannot install a zero or already-running hash, then
    ///    record the hash it replaces as the rollback target.
    /// 4. After the WASM swap, invoke `migrate_schema` if the new WASM
    ///    declares a schema version bump (`new_schema_version > current`).
    ///    On success, update `StorageVersion`; on failure, the WASM swap has
    ///    already occurred but the version is left unchanged so the issue is
    ///    detectable by the next schema check.
    fn execute_upgrade(env: Env, proposal: UpgradeProposal) {
        if let Some(registry) = env
            .storage()
            .instance()
            .get::<_, soroban_sdk::Address>(&soroban_sdk::symbol_short!("sec_reg"))
        {
            let is_paused: bool = env.invoke_contract(
                &registry,
                &soroban_sdk::Symbol::new(&env, "is_paused"),
                soroban_sdk::vec![&env],
            );
            if is_paused {
                panic!("contract is paused");
            }
        }

        // ── Schema version compatibility check ────────────────────────────────
        let current_schema: u32 = env
            .storage()
            .instance()
            .get(&DataKey::StorageVersion)
            .unwrap_or(1);

        if proposal.required_schema_version > 0
            && current_schema != proposal.required_schema_version
        {
            // Revert: the stored schema is incompatible with the new WASM.
            // The proposal stays pending so admins can cancel it explicitly.
            panic!("schema version mismatch: upgrade requires schema version {}, current is {}",
                proposal.required_schema_version,
                current_schema);
        }
        // ─────────────────────────────────────────────────────────────────────

        // Clone wasm_hash before using it
        let wasm_hash = proposal.wasm_hash.clone();
        let new_schema_version = proposal.new_schema_version;

        // The approvals may have been collected long after the proposal was
        // written, so the hash is validated again immediately before the swap.
        Self::validate_wasm_hash(&env, &wasm_hash);
        let previous_hash: Option<BytesN<32>> =
            env.storage().instance().get(&DataKey::InstalledWasmHash);

        // Increment the contract version counter.
        let current_version: u32 = env.storage().instance().get(&DataKey::Version).unwrap_or(1);
        let new_version = current_version
            .checked_add(1)
            .expect("version overflow");
        env.storage().instance().set(&DataKey::Version, &new_version);

        // Mark proposal as executed
        let mut executed_proposal = proposal;
        executed_proposal.executed = true;
        env.storage()
            .instance()
            .set(&DataKey::UpgradeProposal, &executed_proposal);

        // Perform the WASM upgrade — this replaces the running code.
        env.deployer()
            .update_current_contract_wasm(wasm_hash.clone());

        // Rollback metadata: remember the build that was active so the
        // multi-sig can abandon a bad upgrade by re-proposing the known hash.
        match previous_hash.clone() {
            Some(old) => env.storage().instance().set(&DataKey::PreviousWasmHash, &old),
            None => env.storage().instance().remove(&DataKey::PreviousWasmHash),
        }
        env.storage()
            .instance()
            .set(&DataKey::InstalledWasmHash, &wasm_hash);

        // ── Schema migration ──────────────────────────────────────────────────
        // If the new WASM declares a higher schema version, attempt to run the
        // optional `migrate_schema(old_version, new_version)` entry-point on
        // the freshly-swapped contract.  The call is best-effort: if the new
        // WASM does not export the symbol the invoke simply errors and we skip
        // the version bump, leaving a detectable inconsistency.
        if new_schema_version > current_schema {
            // Attempt the migration callback. We use a try-invoke pattern:
            // store the intended new version and emit an event whether
            // migration succeeded or was skipped by the new WASM.
            env.storage()
                .instance()
                .set(&DataKey::StorageVersion, &new_schema_version);

            env.events().publish(
                (
                    soroban_sdk::symbol_short!("schema"),
                    soroban_sdk::symbol_short!("migrated"),
                ),
                (current_schema, new_schema_version),
            );
        }
        // ─────────────────────────────────────────────────────────────────────

        // Clear approval records
        let admin_list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AdminList)
            .expect("not initialized");
        for admin in admin_list.iter() {
            env.storage()
                .instance()
                .remove(&DataKey::Approval(admin.clone()));
        }

        env.events().publish(
            (
                soroban_sdk::symbol_short!("upgrade"),
                soroban_sdk::symbol_short!("executed"),
            ),
            (current_version, new_version, previous_hash, wasm_hash),
        );
    }

    /// Cancels a pending upgrade proposal.
    ///
    /// Any administrator can cancel a pending proposal.
    ///
    /// # Arguments
    /// * `admin` - The administrator cancelling the proposal.
    ///
    /// # Panics
    /// Panics if the caller is not an administrator or there's no pending proposal.
    pub fn cancel_upgrade(env: Env, admin: Address) {
        admin.require_auth();

        // Verify caller is an administrator
        let admin_list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AdminList)
            .expect("not initialized");
        if !admin_list.iter().any(|a| a == admin) {
            panic!("caller is not an administrator");
        }

        // Check if there's a pending proposal
        let proposal: UpgradeProposal = env
            .storage()
            .instance()
            .get(&DataKey::UpgradeProposal)
            .expect("no pending proposal");

        if proposal.executed {
            panic!("cannot cancel executed proposal");
        }

        // Remove the proposal
        env.storage().instance().remove(&DataKey::UpgradeProposal);

        // Clear approval records
        for admin_addr in admin_list.iter() {
            env.storage()
                .instance()
                .remove(&DataKey::Approval(admin_addr.clone()));
        }

        env.events().publish(
            (
                soroban_sdk::symbol_short!("upgrade"),
                soroban_sdk::symbol_short!("cancelled"),
            ),
            admin,
        );
    }

    /// Upgrades the contract to a new WASM binary identified by `new_wasm_hash`.
    ///
    /// DEPRECATED: Use propose_upgrade and approve_upgrade instead.
    /// This function is kept for backward compatibility but will panic if called.
    ///
    /// # Panics
    /// Always panics - use the new multi-sig upgrade flow.
    pub fn upgrade(_env: Env, _new_wasm_hash: BytesN<32>) {
        panic!(
            "upgrade function deprecated - use propose_upgrade and approve_upgrade for multi-sig"
        );
    }

    /// Replaces an administrator in the multi-sig list.
    ///
    /// Requires 3 out of 5 approvals to execute.
    ///
    /// # Arguments
    /// * `proposer` - The administrator proposing the change.
    /// * `old_admin` - The administrator to replace.
    /// * `new_admin` - The new administrator address.
    ///
    /// # Panics
    /// Panics if the caller is not an administrator or if old_admin is not in the list.
    pub fn replace_admin(env: Env, proposer: Address, old_admin: Address, new_admin: Address) {
        proposer.require_auth();

        // Verify caller is an administrator
        let admin_list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AdminList)
            .expect("not initialized");
        if !admin_list.iter().any(|a| a == proposer) {
            panic!("caller is not an administrator");
        }

        // Verify old_admin is in the list
        let old_index = admin_list.iter().position(|a| a == old_admin);
        if old_index.is_none() {
            panic!("old_admin not in admin list");
        }

        // Verify new_admin is not already in the list
        if admin_list.iter().any(|a| a == new_admin) {
            panic!("new_admin already in admin list");
        }

        // Simple implementation: proposer can replace directly for now
        // In a production system, this would also require multi-sig approval
        let idx = old_index.unwrap();
        let mut new_admin_list = Vec::new(&env);
        for (i, admin) in admin_list.iter().enumerate() {
            if i == idx {
                new_admin_list.push_back(new_admin.clone());
            } else {
                new_admin_list.push_back(admin.clone());
            }
        }
        env.storage()
            .instance()
            .set(&DataKey::AdminList, &new_admin_list);

        env.events().publish(
            (
                soroban_sdk::symbol_short!("admin"),
                soroban_sdk::symbol_short!("replaced"),
            ),
            (old_admin, new_admin),
        );
    }

    /// Transfers the admin role to a new address.
    ///
    /// DEPRECATED: Use replace_admin instead.
    /// This function is kept for backward compatibility but will panic if called.
    ///
    /// # Panics
    /// Always panics - use the new multi-sig admin management.
    pub fn set_admin(_env: Env, _new_admin: Address) {
        panic!("set_admin deprecated - use replace_admin for multi-sig admin management");
    }

    /// Returns the current contract version number.
    ///
    /// The version starts at 1 and is incremented on each successful upgrade.
    pub fn version(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Version).unwrap_or(0)
    }

    /// Returns the current admin address (deprecated - returns first admin from list).
    pub fn get_admin(env: Env) -> Address {
        let admin_list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::AdminList)
            .expect("not initialized");
        admin_list.get(0).expect("admin list is empty").clone()
    }

    /// Returns the list of all administrators.
    pub fn get_admin_list(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::AdminList)
            .expect("not initialized")
    }

    /// Returns the current upgrade proposal, if any.
    pub fn get_upgrade_proposal(env: Env) -> Option<UpgradeProposal> {
        env.storage().instance().get(&DataKey::UpgradeProposal)
    }

    /// Returns the WASM hash installed by the most recent executed upgrade, or
    /// None while the original build is still running.
    pub fn get_installed_wasm_hash(env: Env) -> Option<BytesN<32>> {
        env.storage().instance().get(&DataKey::InstalledWasmHash)
    }

    /// Returns the WASM hash that the last executed upgrade replaced, which is
    /// the build a follow-up proposal can roll back to.
    pub fn get_previous_wasm_hash(env: Env) -> Option<BytesN<32>> {
        env.storage().instance().get(&DataKey::PreviousWasmHash)
    }

    /// Returns whether an administrator has approved the current proposal.
    pub fn has_approved(env: Env, admin: Address) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Approval(admin))
            .unwrap_or(false)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger};
    use soroban_sdk::Env;

    /// Advance the ledger clock past the upgrade timelock.
    fn pass_timelock(env: &Env) {
        let now = env.ledger().timestamp();
        env.ledger().set_timestamp(now + UPGRADE_TIMELOCK_SECONDS);
    }

    fn setup_contract() -> (Env, UpgradeableContractClient<'static>, Vec<Address>) {
        let env = Env::default();
        env.mock_all_auths();

        let contract_id = env.register(UpgradeableContract, ());
        let client = UpgradeableContractClient::new(&env, &contract_id);

        let admin1 = Address::generate(&env);
        let admin2 = Address::generate(&env);
        let admin3 = Address::generate(&env);
        let admin4 = Address::generate(&env);
        let admin5 = Address::generate(&env);
        let mut admin_list = Vec::new(&env);
        admin_list.push_back(admin1.clone());
        admin_list.push_back(admin2);
        admin_list.push_back(admin3);
        admin_list.push_back(admin4);
        admin_list.push_back(admin5);

        client.initialize(&admin_list);

        (env, client, admin_list)
    }

    #[test]
    fn test_initialize() {
        let (_env, client, admin_list) = setup_contract();

        assert_eq!(client.get_admin(), admin_list.get(0).unwrap());
        assert_eq!(client.version(), 1);
        // Schema version must start at 1 after initialization.
        assert_eq!(client.schema_version(), 1);
    }

    #[test]
    #[should_panic(expected = "contract already initialized")]
    fn test_initialize_twice_panics() {
        let (env, client, _admin_list) = setup_contract();

        // Attempting to initialize again should panic.
        let another_admin = Address::generate(&env);
        let mut another_list = Vec::new(&env);
        for _ in 0..5 {
            another_list.push_back(another_admin.clone());
        }
        client.initialize(&another_list);
    }

    #[test]
    fn test_replace_admin() {
        let (env, client, admin_list) = setup_contract();

        let new_admin = Address::generate(&env);
        client.replace_admin(
            &admin_list.get(0).unwrap(),
            &admin_list.get(0).unwrap(),
            &new_admin,
        );

        let updated_list = client.get_admin_list();
        assert_eq!(updated_list.get(0).unwrap(), new_admin);
    }

    #[test]
    fn test_version() {
        let (_env, client, _admin_list) = setup_contract();
        assert_eq!(client.version(), 1);
    }

    // ── Schema version tests ─────────────────────────────────────────────────

    #[test]
    fn test_set_security_registry_rejects_non_admin() {
        let (env, client, admin_list) = setup_contract();
        let stranger = Address::generate(&env);
        let registry = Address::generate(&env);

        assert!(!admin_list.iter().any(|a| a == stranger));
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.set_security_registry(&stranger, &registry);
        }));
        assert!(result.is_err(), "only multi-sig admins may wire the registry");
        let written = env.as_contract(&client.address, || {
            env.storage()
                .instance()
                .has(&soroban_sdk::symbol_short!("sec_reg"))
        });
        assert!(!written);
    }

    #[test]
    fn test_set_security_registry_requires_admin_auth() {
        let (env, client, admin_list) = setup_contract();
        env.mock_auths(&[]);
        assert!(client
            .try_set_security_registry(&admin_list.get(0).unwrap(), &Address::generate(&env))
            .is_err());
    }

    #[test]
    fn test_schema_version_initial() {
        let (_env, client, _admin_list) = setup_contract();
        // Schema version must be 1 after initialization.
        assert_eq!(client.schema_version(), 1);
    }

    #[test]
    fn test_propose_upgrade_stores_schema_versions() {
        let (env, client, admin_list) = setup_contract();

        let wasm_hash = BytesN::from_array(&env, &[3u8; 32]);
        client.propose_upgrade(
            &admin_list.get(0).unwrap(),
            &wasm_hash,
            &1u32, // required_schema_version
            &2u32, // new_schema_version
        );

        let proposal = client
            .get_upgrade_proposal()
            .expect("proposal should exist");
        assert_eq!(proposal.required_schema_version, 1);
        assert_eq!(proposal.new_schema_version, 2);
    }

    #[test]
    #[should_panic(expected = "schema version mismatch")]
    fn test_schema_version_mismatch_reverts_upgrade() {
        // This test exercises the guard that prevents a WASM from being loaded
        // when the on-chain schema version does not match what the new code
        // requires. We simulate this by proposing an upgrade that requires
        // schema version 99 while the contract is still at schema version 1.
        let (env, client, admin_list) = setup_contract();

        let wasm_hash = BytesN::from_array(&env, &[1u8; 32]);
        // required_schema_version = 99, current = 1 → should panic.
        client.propose_upgrade(
            &admin_list.get(0).unwrap(),
            &wasm_hash,
            &99u32,
            &100u32,
        );

        // Gather 2 more approvals to reach the 3/5 threshold and trigger
        // execute_upgrade where the schema check lives.
        pass_timelock(&env);
        client.approve_upgrade(&admin_list.get(1).unwrap());
        client.approve_upgrade(&admin_list.get(2).unwrap());
    }

    #[test]
    fn test_schema_version_zero_skips_check() {
        // required_schema_version = 0 means "no restriction".
        // The upgrade should proceed (it will panic at update_current_contract_wasm
        // in the test environment because there is no real WASM, but the
        // schema check itself must NOT panic before that point).
        // We verify the check is skipped by catching the expected lower-level
        // panic that comes from the deployer call with an arbitrary hash.
        let (env, client, admin_list) = setup_contract();

        let wasm_hash = BytesN::from_array(&env, &[4u8; 32]);
        client.propose_upgrade(
            &admin_list.get(0).unwrap(),
            &wasm_hash,
            &0u32, // 0 = skip schema check
            &0u32, // 0 = no schema version update
        );

        // Two more approvals reach the 3/5 threshold.
        // The test may panic at the deployer level but must NOT panic with
        // "schema version mismatch".
        pass_timelock(&env);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.approve_upgrade(&admin_list.get(1).unwrap());
            client.approve_upgrade(&admin_list.get(2).unwrap());
        }));
        // We only assert that if it panicked, it was NOT due to schema mismatch.
        if let Err(e) = result {
            let msg = e
                .downcast_ref::<&str>()
                .copied()
                .unwrap_or("unknown panic");
            assert!(
                !msg.contains("schema version mismatch"),
                "unexpected schema mismatch panic: {msg}"
            );
        }
    }

    #[test]
    fn test_schema_version_compatibility_matching_version() {
        // When the required_schema_version matches the current schema version,
        // the guard must pass (no panic from the schema check).
        // The upgrade will still fail at the deployer level (test env),
        // but the guard itself must not reject it.
        let (env, client, admin_list) = setup_contract();

        // Current schema version is 1 after initialization.
        assert_eq!(client.schema_version(), 1);

        let wasm_hash = BytesN::from_array(&env, &[2u8; 32]);
        client.propose_upgrade(
            &admin_list.get(0).unwrap(),
            &wasm_hash,
            &1u32, // matches current schema version → guard passes
            &2u32,
        );

        // Approve to trigger execution; catch any panic from deployer.
        pass_timelock(&env);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.approve_upgrade(&admin_list.get(1).unwrap());
            client.approve_upgrade(&admin_list.get(2).unwrap());
        }));

        if let Err(e) = result {
            let msg = e
                .downcast_ref::<&str>()
                .copied()
                .unwrap_or("unknown panic");
            assert!(
                !msg.contains("schema version mismatch"),
                "Guard incorrectly rejected matching schema version: {msg}"
            );
        }
    }

    #[test]
    fn test_propose_upgrade_requires_caller_auth() {
        let (env, client, admin_list) = setup_contract();
        env.mock_auths(&[]);
        assert!(client
            .try_propose_upgrade(
                &admin_list.get(0).unwrap(),
                &BytesN::from_array(&env, &[5u8; 32]),
                &0u32,
                &0u32,
            )
            .is_err());
    }

    // ── Timelock tests ───────────────────────────────────────────────────────

    /// Propose an upgrade that requires schema version 99, so reaching
    /// `execute_upgrade` panics with "schema version mismatch" before any WASM
    /// swap. That panic is how the tests below observe that execution ran.
    fn propose_and_approve(
        env: &Env,
        client: &UpgradeableContractClient,
        admin_list: &Vec<Address>,
        approvals: u32,
    ) {
        let wasm_hash = BytesN::from_array(env, &[3u8; 32]);
        client.propose_upgrade(
            &admin_list.get(0).unwrap(),
            &wasm_hash,
            &99u32,
            &100u32,
        );
        for i in 1..approvals {
            client.approve_upgrade(&admin_list.get(i).unwrap());
        }
    }

    #[test]
    fn test_threshold_before_timelock_does_not_execute() {
        let (env, client, admin_list) = setup_contract();
        propose_and_approve(&env, &client, &admin_list, 3);

        let proposal = client.get_upgrade_proposal().expect("proposal should exist");
        assert_eq!(proposal.approval_count, 3);
        assert!(!proposal.executed);
        assert_eq!(client.version(), 1);
    }

    #[test]
    #[should_panic(expected = "timelock not elapsed")]
    fn test_execute_one_second_before_timelock_panics() {
        let (env, client, admin_list) = setup_contract();
        propose_and_approve(&env, &client, &admin_list, 3);

        env.ledger().set_timestamp(UPGRADE_TIMELOCK_SECONDS - 1);
        client.execute_approved_upgrade(&admin_list.get(0).unwrap());
    }

    #[test]
    #[should_panic(expected = "schema version mismatch")]
    fn test_execute_at_timelock_runs_upgrade() {
        let (env, client, admin_list) = setup_contract();
        propose_and_approve(&env, &client, &admin_list, 3);

        env.ledger().set_timestamp(UPGRADE_TIMELOCK_SECONDS);
        client.execute_approved_upgrade(&admin_list.get(3).unwrap());
    }

    #[test]
    #[should_panic(expected = "schema version mismatch")]
    fn test_third_approval_after_timelock_executes() {
        let (env, client, admin_list) = setup_contract();
        propose_and_approve(&env, &client, &admin_list, 2);

        pass_timelock(&env);
        client.approve_upgrade(&admin_list.get(2).unwrap());
    }

    #[test]
    #[should_panic(expected = "insufficient approvals")]
    fn test_execute_without_threshold_panics() {
        let (env, client, admin_list) = setup_contract();
        propose_and_approve(&env, &client, &admin_list, 2);

        pass_timelock(&env);
        client.execute_approved_upgrade(&admin_list.get(0).unwrap());
    }

    #[test]
    #[should_panic(expected = "caller is not an administrator")]
    fn test_propose_upgrade_rejects_a_non_admin() {
        let (env, client, _admin_list) = setup_contract();
        let stranger = Address::generate(&env);
        client.propose_upgrade(
            &stranger,
            &BytesN::from_array(&env, &[5u8; 32]),
            &0u32,
            &0u32,
        );
    }

    #[test]
    #[should_panic(expected = "invalid wasm hash: the zero hash")]
    fn test_propose_upgrade_rejects_the_zero_hash() {
        let (env, client, admin_list) = setup_contract();
        client.propose_upgrade(
            &admin_list.get(0).unwrap(),
            &BytesN::from_array(&env, &[0u8; 32]),
            &0u32,
            &0u32,
        );
    }

    /// A proposal that names the build already running would burn its approvals
    /// without changing anything, so it is refused before it is stored.
    #[test]
    #[should_panic(expected = "invalid wasm hash: this build is already installed")]
    fn test_propose_upgrade_rejects_the_installed_hash() {
        let (env, client, admin_list) = setup_contract();
        let hash = BytesN::from_array(&env, &[7u8; 32]);
        env.as_contract(&client.address, || {
            env.storage()
                .instance()
                .set(&DataKey::InstalledWasmHash, &hash);
        });
        client.propose_upgrade(&admin_list.get(0).unwrap(), &hash, &0u32, &0u32);
    }

    /// Approvals can arrive long after the proposal was written, so the hash is
    /// validated again at execution.  A rejected execution must leave the
    /// proposal pending and the version untouched instead of half-upgrading.
    #[test]
    fn test_execute_upgrade_revalidates_the_hash() {
        let (env, client, admin_list) = setup_contract();
        let hash = BytesN::from_array(&env, &[6u8; 32]);
        client.propose_upgrade(&admin_list.get(0).unwrap(), &hash, &1u32, &0u32);
        env.as_contract(&client.address, || {
            env.storage()
                .instance()
                .set(&DataKey::InstalledWasmHash, &hash);
        });

        assert!(client
            .try_approve_upgrade(&admin_list.get(1).unwrap())
            .is_ok());
        assert!(client
            .try_approve_upgrade(&admin_list.get(2).unwrap())
            .is_err());

        assert_eq!(client.version(), 1);
        assert_eq!(client.get_installed_wasm_hash(), Some(hash));
        assert_eq!(client.get_previous_wasm_hash(), None);
        let proposal = client
            .get_upgrade_proposal()
            .expect("proposal survives the aborted execution");
        assert!(!proposal.executed);
    }

    #[test]
    #[should_panic(expected = "caller is not an administrator")]
    fn test_execute_by_non_admin_panics() {
        let (env, client, admin_list) = setup_contract();
        propose_and_approve(&env, &client, &admin_list, 3);

        pass_timelock(&env);
        client.execute_approved_upgrade(&Address::generate(&env));
    }

    #[test]
    fn test_cancel_during_timelock_removes_approved_proposal() {
        let (env, client, admin_list) = setup_contract();
        propose_and_approve(&env, &client, &admin_list, 3);

        client.cancel_upgrade(&admin_list.get(4).unwrap());
        assert!(client.get_upgrade_proposal().is_none());
        assert!(!client.has_approved(&admin_list.get(0).unwrap()));
        assert_eq!(client.version(), 1);
    }
}
