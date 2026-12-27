#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, symbol_short, Address, Env};

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    SuperAdmin,
    /// Address nominated via `propose_admin`, awaiting `accept_admin`.
    PendingAdmin,
    IsPaused,
    /// Pause status per individual registered contract
    ContractPaused(Address),
    /// Granular per-operation pause flags (see [`PauseState`]).
    PauseFlags,
}

/// Granular pause levels, letting the security team halt risky operations
/// (e.g. deposits) while keeping others (e.g. withdrawals) available.
///
/// These flags complement the global `is_paused` kill switch: when the global
/// pause is active every operation is reported as paused regardless of flags.
#[contracttype]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PauseState {
    pub deposits_paused: bool,
    pub withdrawals_paused: bool,
    pub swaps_paused: bool,
}

#[contract]
pub struct SecurityRegistry;

#[contractimpl]
impl SecurityRegistry {
    pub fn initialize(env: Env, admin: Address) {
        if env.storage().instance().has(&DataKey::SuperAdmin) {
            panic!("already initialized");
        }
        env.storage().instance().set(&DataKey::SuperAdmin, &admin);
        env.storage().instance().set(&DataKey::IsPaused, &false);
        env.events()
            .publish((symbol_short!("init"),), admin);

        anchorpoint_utils::storage::extend_instance_ttl(&env);
    }

    // -------------------------------------------------------------------------
    // Two-step admin transfer
    // -------------------------------------------------------------------------

    /// Nominate a new super admin (current super admin only).
    ///
    /// Ownership does not move until `proposed_admin` calls `accept_admin`,
    /// so a typo or unreachable address cannot brick the registry. Proposing
    /// again replaces any outstanding nomination.
    pub fn propose_admin(env: Env, current_admin: Address, proposed_admin: Address) {
        current_admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::SuperAdmin)
            .expect("not initialized");
        if current_admin != stored_admin {
            panic!("not super admin");
        }
        if proposed_admin == stored_admin {
            panic!("proposed admin is already super admin");
        }
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &proposed_admin);
        env.events()
            .publish((symbol_short!("adm_prop"), current_admin), proposed_admin);

        anchorpoint_utils::storage::extend_instance_ttl(&env);
    }

    /// Accept a pending nomination, completing the admin transfer.
    ///
    /// Must be authorized by the nominated address itself.
    pub fn accept_admin(env: Env, proposed_admin: Address) {
        proposed_admin.require_auth();
        let pending: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .expect("no pending admin");
        if proposed_admin != pending {
            panic!("not pending admin");
        }
        let old_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::SuperAdmin)
            .expect("not initialized");
        env.storage()
            .instance()
            .set(&DataKey::SuperAdmin, &proposed_admin);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        env.events()
            .publish((symbol_short!("adm_xfer"),), (old_admin, proposed_admin));

        anchorpoint_utils::storage::extend_instance_ttl(&env);
    }

    /// Withdraw an outstanding nomination (current super admin only).
    pub fn cancel_admin_proposal(env: Env, current_admin: Address) {
        current_admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::SuperAdmin)
            .expect("not initialized");
        if current_admin != stored_admin {
            panic!("not super admin");
        }
        if !env.storage().instance().has(&DataKey::PendingAdmin) {
            panic!("no pending admin");
        }
        env.storage().instance().remove(&DataKey::PendingAdmin);
        env.events()
            .publish((symbol_short!("adm_cxl"),), current_admin);

        anchorpoint_utils::storage::extend_instance_ttl(&env);
    }

    /// Returns the current super admin.
    pub fn get_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::SuperAdmin)
            .expect("not initialized")
    }

    /// Returns the nominated admin awaiting acceptance, if any.
    pub fn get_pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    pub fn pause(env: Env, admin: Address) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::SuperAdmin)
            .expect("not initialized");
        if admin != stored_admin {
            panic!("not super admin");
        }
        env.storage().instance().set(&DataKey::IsPaused, &true);
        env.events()
            .publish((symbol_short!("pause"), admin), true);

        anchorpoint_utils::storage::extend_instance_ttl(&env);
    }

    pub fn unpause(env: Env, admin: Address) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::SuperAdmin)
            .expect("not initialized");
        if admin != stored_admin {
            panic!("not super admin");
        }
        env.storage().instance().set(&DataKey::IsPaused, &false);
        env.events()
            .publish((symbol_short!("unpause"), admin), false);

        anchorpoint_utils::storage::extend_instance_ttl(&env);
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::IsPaused)
            .unwrap_or(false)
    }

    // -------------------------------------------------------------------------
    // Granular pause levels
    // -------------------------------------------------------------------------

    /// Replace the granular pause flags (super admin only).
    pub fn set_pause_flags(env: Env, admin: Address, flags: PauseState) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::SuperAdmin)
            .expect("not initialized");
        if admin != stored_admin {
            panic!("not super admin");
        }
        env.storage().instance().set(&DataKey::PauseFlags, &flags);
        env.events()
            .publish((symbol_short!("p_flags"), admin), flags);

        anchorpoint_utils::storage::extend_instance_ttl(&env);
    }

    /// Returns the granular pause flags as configured by the admin.
    ///
    /// This does not reflect the global pause; use the `is_*_paused` helpers
    /// for the effective state of an operation.
    pub fn get_pause_flags(env: Env) -> PauseState {
        env.storage()
            .instance()
            .get(&DataKey::PauseFlags)
            .unwrap_or_default()
    }

    /// Returns true if deposits are halted, either globally or granularly.
    pub fn is_deposit_paused(env: Env) -> bool {
        Self::is_paused(env.clone()) || Self::get_pause_flags(env).deposits_paused
    }

    /// Returns true if withdrawals are halted, either globally or granularly.
    pub fn is_withdraw_paused(env: Env) -> bool {
        Self::is_paused(env.clone()) || Self::get_pause_flags(env).withdrawals_paused
    }

    /// Returns true if swaps are halted, either globally or granularly.
    pub fn is_swap_paused(env: Env) -> bool {
        Self::is_paused(env.clone()) || Self::get_pause_flags(env).swaps_paused
    }

    // -------------------------------------------------------------------------
    // Per-contract pause registry
    // -------------------------------------------------------------------------

    /// Pause a specific registered contract.
    ///
    /// The flag lives in persistent storage; its TTL (and the instance TTL)
    /// is extended under the shared policy in `anchorpoint_utils::storage`.
    pub fn pause_contract(env: Env, admin: Address, contract_id: Address) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::SuperAdmin)
            .expect("not initialized");
        if admin != stored_admin {
            panic!("not super admin");
        }
        env.storage()
            .persistent()
            .set(&DataKey::ContractPaused(contract_id.clone()), &true);
        anchorpoint_utils::storage::extend_persistent_ttl(
            &env,
            &DataKey::ContractPaused(contract_id.clone()),
        );
        env.events()
            .publish((symbol_short!("c_pause"),), (admin, contract_id));

        anchorpoint_utils::storage::extend_instance_ttl(&env);
    }

    /// Unpause a specific registered contract.
    ///
    /// Extends the flag's persistent TTL and the instance TTL like
    /// `pause_contract`.
    pub fn unpause_contract(env: Env, admin: Address, contract_id: Address) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::SuperAdmin)
            .expect("not initialized");
        if admin != stored_admin {
            panic!("not super admin");
        }
        env.storage()
            .persistent()
            .set(&DataKey::ContractPaused(contract_id.clone()), &false);
        anchorpoint_utils::storage::extend_persistent_ttl(
            &env,
            &DataKey::ContractPaused(contract_id.clone()),
        );
        env.events()
            .publish((symbol_short!("c_unpause"),), (admin, contract_id));

        anchorpoint_utils::storage::extend_instance_ttl(&env);
    }

    /// Read-only query returning whether a specific contract is paused.
    pub fn is_contract_paused(env: Env, contract_id: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::ContractPaused(contract_id))
            .unwrap_or(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{
        testutils::{
            storage::{Instance as _, Persistent as _},
            Address as _, Events, Ledger as _,
        },
        vec as svec, IntoVal,
    };

    // -------------------------------------------------------------------------
    // Two-step admin transfer
    // -------------------------------------------------------------------------

    fn setup_admin_transfer(env: &Env) -> (Address, SecurityRegistryClient<'_>) {
        env.mock_all_auths();
        let admin = Address::generate(env);
        let registry_id = env.register(SecurityRegistry, ());
        let client = SecurityRegistryClient::new(env, &registry_id);
        client.initialize(&admin);
        (admin, client)
    }

    #[test]
    fn test_two_step_admin_transfer() {
        let env = Env::default();
        let (admin, client) = setup_admin_transfer(&env);
        let new_admin = Address::generate(&env);

        client.propose_admin(&admin, &new_admin);
        assert_eq!(env.auths()[0].0, admin);
        assert_eq!(client.get_pending_admin(), Some(new_admin.clone()));
        // Admin storage is untouched until the nominee accepts.
        assert_eq!(client.get_admin(), admin);

        client.accept_admin(&new_admin);
        assert_eq!(env.auths()[0].0, new_admin);
        assert_eq!(client.get_admin(), new_admin);
        assert_eq!(client.get_pending_admin(), None);

        // The new admin holds privileges; the old admin no longer does.
        client.pause(&new_admin);
        assert!(client.is_paused());
    }

    #[test]
    #[should_panic(expected = "not super admin")]
    fn test_old_admin_loses_privileges_after_transfer() {
        let env = Env::default();
        let (admin, client) = setup_admin_transfer(&env);
        let new_admin = Address::generate(&env);

        client.propose_admin(&admin, &new_admin);
        client.accept_admin(&new_admin);
        client.pause(&admin);
    }

    #[test]
    fn test_pause_emits_event() {
        let env = Env::default();
        let (admin, client) = setup_admin_transfer(&env);

        client.pause(&admin);

        let events = env.events().all();
        assert_eq!(events.len(), 2);
        assert_eq!(
            events.get(1).unwrap(),
            (
                client.address.clone(),
                svec![
                    &env,
                    soroban_sdk::symbol_short!("pause").into_val(&env),
                    admin.into_val(&env),
                ],
                true.into_val(&env),
            )
        );
    }

    #[test]
    #[should_panic(expected = "not super admin")]
    fn test_propose_admin_by_non_admin_panics() {
        let env = Env::default();
        let (_, client) = setup_admin_transfer(&env);
        let attacker = Address::generate(&env);

        client.propose_admin(&attacker, &attacker);
    }

    #[test]
    #[should_panic(expected = "proposed admin is already super admin")]
    fn test_propose_current_admin_panics() {
        let env = Env::default();
        let (admin, client) = setup_admin_transfer(&env);

        client.propose_admin(&admin, &admin);
    }

    #[test]
    #[should_panic(expected = "not pending admin")]
    fn test_accept_admin_by_wrong_address_panics() {
        let env = Env::default();
        let (admin, client) = setup_admin_transfer(&env);

        client.propose_admin(&admin, &Address::generate(&env));
        client.accept_admin(&Address::generate(&env));
    }

    #[test]
    #[should_panic(expected = "no pending admin")]
    fn test_accept_admin_without_proposal_panics() {
        let env = Env::default();
        let (_, client) = setup_admin_transfer(&env);

        client.accept_admin(&Address::generate(&env));
    }

    #[test]
    fn test_new_proposal_replaces_previous_nominee() {
        let env = Env::default();
        let (admin, client) = setup_admin_transfer(&env);
        let wrong = Address::generate(&env);
        let right = Address::generate(&env);

        client.propose_admin(&admin, &wrong);
        client.propose_admin(&admin, &right);
        assert_eq!(client.get_pending_admin(), Some(right.clone()));

        client.accept_admin(&right);
        assert_eq!(client.get_admin(), right);
    }

    #[test]
    #[should_panic(expected = "not pending admin")]
    fn test_replaced_nominee_cannot_accept() {
        let env = Env::default();
        let (admin, client) = setup_admin_transfer(&env);
        let wrong = Address::generate(&env);

        client.propose_admin(&admin, &wrong);
        client.propose_admin(&admin, &Address::generate(&env));
        client.accept_admin(&wrong);
    }

    #[test]
    fn test_cancel_admin_proposal() {
        let env = Env::default();
        let (admin, client) = setup_admin_transfer(&env);
        let nominee = Address::generate(&env);

        client.propose_admin(&admin, &nominee);
        client.cancel_admin_proposal(&admin);

        assert_eq!(client.get_pending_admin(), None);
        assert_eq!(client.get_admin(), admin);
        assert!(client.try_accept_admin(&nominee).is_err());
    }

    #[test]
    #[should_panic(expected = "no pending admin")]
    fn test_cancel_without_proposal_panics() {
        let env = Env::default();
        let (admin, client) = setup_admin_transfer(&env);

        client.cancel_admin_proposal(&admin);
    }

    #[test]
    fn test_pause_unpause() {
        let env = Env::default();
        let admin = Address::generate(&env);
        let contract_id = env.register(SecurityRegistry, ());
        let client = SecurityRegistryClient::new(&env, &contract_id);

        client.initialize(&admin);
        assert!(!client.is_paused());

        let initial_ttl = env.as_contract(&contract_id, || env.storage().instance().get_ttl());
        assert!(initial_ttl >= anchorpoint_utils::storage::TTL_EXTENSION);

        env.mock_all_auths();
        client.pause(&admin);
        assert!(client.is_paused());

        client.unpause(&admin);
        assert!(!client.is_paused());

        let pause_ttl = env.as_contract(&contract_id, || env.storage().instance().get_ttl());
        assert!(pause_ttl >= anchorpoint_utils::storage::TTL_EXTENSION);

        client.unpause(&admin);
        assert!(!client.is_paused());

        let unpause_ttl = env.as_contract(&contract_id, || env.storage().instance().get_ttl());
        assert!(unpause_ttl >= anchorpoint_utils::storage::TTL_EXTENSION);
    }

    #[test]
    fn test_is_contract_paused_default_false() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let registry_id = env.register(SecurityRegistry, ());
        let client = SecurityRegistryClient::new(&env, &registry_id);
        client.initialize(&admin);

        let some_contract = Address::generate(&env);
        assert!(!client.is_contract_paused(&some_contract));
    }

    #[test]
    fn test_pause_and_query_specific_contract() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let registry_id = env.register(SecurityRegistry, ());
        let client = SecurityRegistryClient::new(&env, &registry_id);
        client.initialize(&admin);

        let target = Address::generate(&env);
        let other = Address::generate(&env);

        assert!(!client.is_contract_paused(&target));

        client.pause_contract(&admin, &target);
        assert!(client.is_contract_paused(&target));
        // Other contract must remain unaffected
        assert!(!client.is_contract_paused(&other));

        client.unpause_contract(&admin, &target);
        assert!(!client.is_contract_paused(&target));
    }

    fn contract_pause_ttl(env: &Env, registry_id: &Address, target: &Address) -> u32 {
        env.as_contract(registry_id, || {
            env.storage()
                .persistent()
                .get_ttl(&DataKey::ContractPaused(target.clone()))
        })
    }

    #[test]
    fn test_contract_pause_flag_ttl_is_extended_on_write() {
        use anchorpoint_utils::storage::{TTL_EXTENSION, TTL_THRESHOLD};

        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let registry_id = env.register(SecurityRegistry, ());
        let client = SecurityRegistryClient::new(&env, &registry_id);
        client.initialize(&admin);
        let target = Address::generate(&env);

        client.pause_contract(&admin, &target);
        assert_eq!(contract_pause_ttl(&env, &registry_id, &target), TTL_EXTENSION);

        // Let the flag age until it is just below the extension threshold.
        // It must still be live and readable.
        env.ledger()
            .with_mut(|l| l.sequence_number += TTL_EXTENSION - TTL_THRESHOLD + 1);
        assert_eq!(
            contract_pause_ttl(&env, &registry_id, &target),
            TTL_THRESHOLD - 1
        );
        assert!(client.is_contract_paused(&target));

        // The next write extends the flag and the instance back to the full
        // policy.
        client.unpause_contract(&admin, &target);
        assert_eq!(contract_pause_ttl(&env, &registry_id, &target), TTL_EXTENSION);
        let instance_ttl = env.as_contract(&registry_id, || env.storage().instance().get_ttl());
        assert_eq!(instance_ttl, TTL_EXTENSION);
        assert!(!client.is_contract_paused(&target));
    }

    #[test]
    fn test_contract_pause_write_above_threshold_does_not_extend() {
        use anchorpoint_utils::storage::TTL_EXTENSION;

        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let registry_id = env.register(SecurityRegistry, ());
        let client = SecurityRegistryClient::new(&env, &registry_id);
        client.initialize(&admin);
        let target = Address::generate(&env);

        client.pause_contract(&admin, &target);
        env.ledger().with_mut(|l| l.sequence_number += 1_000);

        // Still above the threshold, so no rent is paid for an extension.
        client.unpause_contract(&admin, &target);
        assert_eq!(
            contract_pause_ttl(&env, &registry_id, &target),
            TTL_EXTENSION - 1_000
        );
    }

    // -------------------------------------------------------------------------
    // Granular pause levels
    // -------------------------------------------------------------------------

    fn setup_registry(env: &Env) -> (Address, SecurityRegistryClient<'_>) {
        env.mock_all_auths();
        let admin = Address::generate(env);
        let registry_id = env.register(SecurityRegistry, ());
        let client = SecurityRegistryClient::new(env, &registry_id);
        client.initialize(&admin);
        (admin, client)
    }

    #[test]
    fn test_pause_flags_default_to_unpaused() {
        let env = Env::default();
        let (_, client) = setup_registry(&env);

        assert_eq!(client.get_pause_flags(), PauseState::default());
        assert!(!client.is_deposit_paused());
        assert!(!client.is_withdraw_paused());
        assert!(!client.is_swap_paused());
    }

    #[test]
    fn test_deposit_only_pause_keeps_withdrawals_open() {
        let env = Env::default();
        let (admin, client) = setup_registry(&env);

        let flags = PauseState {
            deposits_paused: true,
            withdrawals_paused: false,
            swaps_paused: false,
        };
        client.set_pause_flags(&admin, &flags);

        assert_eq!(client.get_pause_flags(), flags);
        assert!(client.is_deposit_paused());
        assert!(!client.is_withdraw_paused());
        assert!(!client.is_swap_paused());
        // Granular flags do not engage the global kill switch.
        assert!(!client.is_paused());
    }

    #[test]
    fn test_withdraw_only_pause_keeps_deposits_open() {
        let env = Env::default();
        let (admin, client) = setup_registry(&env);

        client.set_pause_flags(
            &admin,
            &PauseState {
                deposits_paused: false,
                withdrawals_paused: true,
                swaps_paused: false,
            },
        );

        assert!(!client.is_deposit_paused());
        assert!(client.is_withdraw_paused());
        assert!(!client.is_swap_paused());
    }

    #[test]
    fn test_swap_only_pause() {
        let env = Env::default();
        let (admin, client) = setup_registry(&env);

        client.set_pause_flags(
            &admin,
            &PauseState {
                deposits_paused: false,
                withdrawals_paused: false,
                swaps_paused: true,
            },
        );

        assert!(!client.is_deposit_paused());
        assert!(!client.is_withdraw_paused());
        assert!(client.is_swap_paused());
    }

    #[test]
    fn test_clearing_pause_flags_resumes_operations() {
        let env = Env::default();
        let (admin, client) = setup_registry(&env);

        client.set_pause_flags(
            &admin,
            &PauseState {
                deposits_paused: true,
                withdrawals_paused: true,
                swaps_paused: true,
            },
        );
        client.set_pause_flags(&admin, &PauseState::default());

        assert!(!client.is_deposit_paused());
        assert!(!client.is_withdraw_paused());
        assert!(!client.is_swap_paused());
    }

    #[test]
    fn test_global_pause_overrides_granular_flags() {
        let env = Env::default();
        let (admin, client) = setup_registry(&env);

        client.pause(&admin);
        assert_eq!(client.get_pause_flags(), PauseState::default());
        assert!(client.is_deposit_paused());
        assert!(client.is_withdraw_paused());
        assert!(client.is_swap_paused());

        client.unpause(&admin);
        assert!(!client.is_deposit_paused());
        assert!(!client.is_withdraw_paused());
        assert!(!client.is_swap_paused());
    }

    #[test]
    fn test_set_pause_flags_requires_admin_auth_and_extends_ttl() {
        let env = Env::default();
        let (admin, client) = setup_registry(&env);

        client.set_pause_flags(
            &admin,
            &PauseState {
                deposits_paused: true,
                withdrawals_paused: false,
                swaps_paused: false,
            },
        );

        let auths = env.auths();
        assert_eq!(auths.len(), 1);
        assert_eq!(auths[0].0, admin);

        let ttl = env.as_contract(&client.address, || env.storage().instance().get_ttl());
        assert!(ttl >= anchorpoint_utils::storage::TTL_EXTENSION);
    }

    #[test]
    #[should_panic(expected = "not super admin")]
    fn test_set_pause_flags_non_admin_panics() {
        let env = Env::default();
        let (_, client) = setup_registry(&env);

        let attacker = Address::generate(&env);
        client.set_pause_flags(
            &attacker,
            &PauseState {
                deposits_paused: true,
                withdrawals_paused: true,
                swaps_paused: true,
            },
        );
    }
}
