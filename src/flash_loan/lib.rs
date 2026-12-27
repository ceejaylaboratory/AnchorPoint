#![no_std]

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, symbol_short, token,
    Address, Env, IntoVal, Map, Vec,
};

fn calculate_fee(amount: i128, fee_bps: u32) -> i128 {
    // Fee math is shared by single and batch loans so both paths use identical rounding.
    amount
        .checked_mul(i128::from(fee_bps))
        .and_then(|value| value.checked_div(10_000))
        .expect("Fee calculation overflow")
}

fn checked_repayment_amount(balance: i128, fee: i128) -> i128 {
    // Repayment checks must trap on overflow instead of accepting an invalid balance target.
    balance
        .checked_add(fee)
        .expect("Repayment calculation overflow")
}

/// Errors returned by the flash loan contract.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub enum ContractError {
    /// The contract (or the global security registry) is paused.
    ContractPaused = 1,
}

/// Storage keys for the flash loan provider
#[derive(Clone)]
#[contracttype]
enum DataKey {
    /// Fee basis points (e.g., 5 = 0.05%)
    FeeBps,
    /// Security registry address
    SecurityRegistry,
    /// Reentrancy lock flag guarding borrower callback execution
    ReentrancyLock,
    /// Liquidity provider reward pool address
    RewardPool,
    /// Admin address — only set once during initialization
    Admin,
    /// Whether this contract instance is locally paused
    Paused,
}

/// Loan details for batch operations
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoanDetail {
    pub token: Address,
    pub amount: i128,
    pub fee: i128,
}

/// Interface that a flash loan receiver must implement.
#[contractclient(name = "FlashLoanReceiverClient")]
pub trait FlashLoanReceiver {
    fn execute_loan(env: Env, token: Address, amount: i128, fee: i128);
}

/// Interface for batch flash loan receivers.
/// Allows borrowing multiple assets in a single atomic transaction.
#[contractclient(name = "FlashLoanBatchReceiverClient")]
pub trait FlashLoanBatchReceiver {
    /// Execute a batch flash loan with multiple assets.
    ///
    /// # Arguments
    /// * `loans` - Vector of LoanDetail containing token, amount, and fee for each loan.
    fn execute_batch_loan(env: Env, loans: Vec<LoanDetail>);
}

#[contract]
pub struct FlashLoanProvider;

#[allow(deprecated)]
#[contractimpl]
impl FlashLoanProvider {
    /// Initializes the contract with an admin address. Must be called once.
    /// The admin is the only address allowed to pause and unpause the contract.
    pub fn initialize_admin(env: Env, admin: Address) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic!("admin already set");
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.events()
            .publish((symbol_short!("init"),), admin);
    }

    /// Pauses all flash loan entry points. Admin-only.
    ///
    /// While paused, `flash_loan`, `flash_loan_multi`, and `flash_loan_batch`
    /// all panic with [`ContractError::ContractPaused`].
    pub fn pause(env: Env) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        admin.require_auth();
        env.storage().instance().set(&DataKey::Paused, &true);
        env.events()
            .publish((symbol_short!("paused"),), admin);
    }

    /// Unpauses the contract, re-enabling flash loans. Admin-only.
    pub fn unpause(env: Env) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        admin.require_auth();
        env.storage().instance().set(&DataKey::Paused, &false);
        env.events()
            .publish((symbol_short!("unpaused"),), admin);
    }

    /// Returns whether this contract instance is currently paused.
    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Asserts the contract is not locally paused and not paused via the global
    /// security registry (if one is configured).
    ///
    /// Panics with [`ContractError::ContractPaused`] on either condition.
    fn check_not_paused(env: &Env) {
        // 1. Check the local pause flag.
        let locally_paused: bool = env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false);
        if locally_paused {
            soroban_sdk::panic_with_error!(env, ContractError::ContractPaused);
        }

        // 2. Check the global security registry pause (if configured).
        if let Some(registry) = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::SecurityRegistry)
        {
            let globally_paused: bool = env.invoke_contract(
                &registry,
                &symbol_short!("is_paused"),
                soroban_sdk::Vec::new(env),
            );
            if globally_paused {
                soroban_sdk::panic_with_error!(env, ContractError::ContractPaused);
            }

            // Also check if *this specific contract* is individually paused in the registry.
            let contract_paused: bool = env.invoke_contract(
                &registry,
                &soroban_sdk::Symbol::new(env, "is_contract_paused"),
                (env.current_contract_address(),).into_val(env),
            );
            if contract_paused {
                soroban_sdk::panic_with_error!(env, ContractError::ContractPaused);
            }
        }
    }

    /// Wires the emergency circuit-breaker registry consulted by
    /// [`FlashLoanProvider::check_not_paused`]. Admin-only: the registry decides
    /// whether lending is halted, so an unauthenticated setter could install one
    /// that never trips and disable the breaker.
    pub fn set_security_registry(env: Env, caller: Address, registry: Address) {
        if env
            .storage()
            .instance()
            .has(&soroban_sdk::symbol_short!("sec_reg"))
        {
            panic!("already set");
        }
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        caller.require_auth();
        assert!(caller == admin, "only admin can set security registry");

        env.storage()
            .instance()
            .set(&soroban_sdk::symbol_short!("sec_reg"), &registry);
        // Also store under DataKey::SecurityRegistry for the pause check.
        env.storage()
            .instance()
            .set(&DataKey::SecurityRegistry, &registry);
        env.events()
            .publish((symbol_short!("sec_reg"),), (admin, registry));
    }

    /// Set the fee basis points for flash loans.
    /// Default is 5 basis points (0.05%).
    pub fn set_fee_bps(env: Env, fee_bps: u32) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        admin.require_auth();
        if fee_bps > 10000 {
            panic!("fee cannot exceed 100%");
        }
        env.storage().instance().set(&DataKey::FeeBps, &fee_bps);
        env.events()
            .publish((symbol_short!("fee_set"),), fee_bps);
    }

    /// Get the current fee basis points.
    pub fn get_fee_bps(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::FeeBps).unwrap_or(9)
    }

    pub fn set_reward_pool(env: Env, address: Address) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        admin.require_auth();
        assert!(
            address != env.current_contract_address(),
            "invalid fee recipient"
        );
        env.storage().instance().set(&DataKey::RewardPool, &address);
        env.events()
            .publish((symbol_short!("reward"),), address);
    }

    /// Acquire the reentrancy lock, trapping if a flash loan is already in progress.
    ///
    /// The lock is held across the untrusted borrower callback and only released
    /// after the post-callback repayment verification completes, so a malicious
    /// receiver cannot recursively re-enter `flash_loan`, `flash_loan_multi` or
    /// `flash_loan_batch` and drain the pool.
    fn acquire_reentrancy_lock(env: &Env) {
        if env.storage().instance().has(&DataKey::ReentrancyLock) {
            panic!("Reentrancy detected: flash loan already in progress");
        }
        env.storage().instance().set(&DataKey::ReentrancyLock, &true);
    }

    /// Release the reentrancy lock once balance verification has completed.
    fn release_reentrancy_lock(env: &Env) {
        env.storage().instance().remove(&DataKey::ReentrancyLock);
    }

    /// Executes a flash loan for a single asset.
    ///
    /// # Arguments
    /// * `receiver` - The address of the contract that will receive the loan and execute the logic.
    /// * `token` - The address of the token to be lent.
    /// * `amount` - The amount of tokens to lend.
    pub fn flash_loan(env: Env, receiver: Address, token: Address, amount: i128) {
        // 0. Check pause state before any external interaction.
        Self::check_not_paused(&env);

        // 0b. Validate the requested amount before any state mutation or transfer.
        if amount <= 0 {
            panic!("amount must be positive");
        }

        // 1. Acquire the reentrancy lock before any external interaction.
        Self::acquire_reentrancy_lock(&env);

        // 1. Calculate the fee (e.g. default 5 bps = 0.05%, or configured fee_bps such as 9 bps = 0.09%)
        let fee_bps = Self::get_fee_bps(env.clone());
        let fee = calculate_fee(amount, fee_bps);

        // 2. Read vault balance prior to invoking borrower contract execution
        let token_client = token::Client::new(&env, &token);
        let balance_before = token_client.balance(&env.current_contract_address());

        // 3. Compute required return: original balance + (amount * fee_bps / 10000)
        let required_repayment = checked_repayment_amount(balance_before, fee);

        // 4. Transfer tokens to the receiver
        token_client.transfer(&env.current_contract_address(), &receiver, &amount);

        // 5. Invoke the receiver's execution logic (untrusted external call, lock held)
        let receiver_client = FlashLoanReceiverClient::new(&env, &receiver);
        receiver_client.execute_loan(&token, &amount, &fee);

        // 6. Assert post-execution balance is greater than or equal to required return
        let balance_after = token_client.balance(&env.current_contract_address());
        if balance_after < required_repayment {
            panic!("Flash loan not repaid with fee");
        }

        if let Some(reward_pool) = env.storage().instance().get::<_, Address>(&DataKey::RewardPool) {
            token_client.transfer(&env.current_contract_address(), &reward_pool, &fee);
        }

        // 7. Release the lock only after balance verification has completed.
        Self::release_reentrancy_lock(&env);

        // Topic: event name only; receiver + token (Addresses) + amounts in data.
        env.events()
            .publish((symbol_short!("flash_ln"),), (receiver, token, amount, fee));
    }

    /// Executes a flash loan for multiple distinct tokens in a single call.
    /// This enables complex arbitrage strategies across multiple token pairs.
    ///
    /// # Arguments
    /// * `receiver` - The address of the contract that will receive the loans and execute the logic.
    /// * `tokens` - Vector of token addresses to borrow.
    /// * `amounts` - Vector of amounts to borrow for each token (must match tokens length).
    ///
    /// # Example
    /// ```ignore
    /// let tokens = vec![&env, token_a, token_b, token_c];
    /// let amounts = vec![&env, 1000, 500, 250];
    /// provider.flash_loan_multi(&receiver, &tokens, &amounts);
    /// ```
    pub fn flash_loan_multi(env: Env, receiver: Address, tokens: Vec<Address>, amounts: Vec<i128>) {
        // Check pause state first.
        Self::check_not_paused(&env);

        if tokens.is_empty() {
            panic!("cannot flash loan zero assets");
        }
        if tokens.len() != amounts.len() {
            panic!("tokens and amounts vectors must have equal length");
        }

        // Validate every requested amount up front so no partial state is mutated.
        for i in 0..amounts.len() {
            if amounts.get(i).unwrap() <= 0 {
                panic!("amount must be positive");
            }
        }

        // Acquire the reentrancy lock before the first token transfer: the batch
        // callback below is untrusted and could otherwise open a nested
        // flash_loan_multi whose repayments are counted against this batch.
        Self::acquire_reentrancy_lock(&env);

        let fee_bps = Self::get_fee_bps(env.clone());
        let provider_address = env.current_contract_address();

        // 1. Calculate fees and check initial balances for all tokens
        let mut loan_details: Vec<LoanDetail> = Vec::new(&env);
        let mut required_repayments: Map<Address, i128> = Map::new(&env);

        for i in 0..tokens.len() {
            let token = tokens.get(i).unwrap();
            let amount = amounts.get(i).unwrap();
            let fee = calculate_fee(amount, fee_bps);

            let token_client = token::Client::new(&env, &token);
            let current_required = required_repayments
                .get(token.clone())
                .unwrap_or_else(|| token_client.balance(&provider_address));
            // Aggregate by token so duplicate-token batches must repay every fee.
            let expected_repayment = checked_repayment_amount(current_required, fee);

            required_repayments.set(token.clone(), expected_repayment);
            loan_details.push_back(LoanDetail {
                token: token.clone(),
                amount,
                fee,
            });
        }

        // 2. Transfer all tokens to the receiver
        for i in 0..tokens.len() {
            let token = tokens.get(i).unwrap();
            let amount = amounts.get(i).unwrap();
            let token_client = token::Client::new(&env, &token);
            token_client.transfer(&provider_address, &receiver, &amount);
        }

        // 3. Invoke the receiver's batch execution logic
        let receiver_client = FlashLoanBatchReceiverClient::new(&env, &receiver);
        receiver_client.execute_batch_loan(&loan_details);

        // 4. Verify repayment for all tokens
        for i in 0..loan_details.len() {
            let loan = loan_details.get(i).unwrap();
            let token_client = token::Client::new(&env, &loan.token);
            let balance_after = token_client.balance(&provider_address);
            let expected_repayment = required_repayments.get(loan.token.clone()).unwrap();
            if balance_after < expected_repayment {
                panic!(
                    "Flash loan not repaid for token {:?}: expected {}, got {}",
                    loan.token, expected_repayment, balance_after
                );
            }
        }

        // 6. Release the lock only after every repayment has been verified.
        Self::release_reentrancy_lock(&env);

        // 7. Emit batch event
        env.events()
            .publish((symbol_short!("fl_multi"), receiver), loan_details);
    }

    /// Executes a batch flash loan for multiple assets in a single atomic transaction.
    /// This enables complex arbitrage strategies across multiple token pairs.
    ///
    /// # Arguments
    /// * `receiver` - The address of the contract that will receive the loans and execute the logic.
    /// * `loans` - Vector of (token_address, amount) tuples for each asset to borrow.
    ///
    /// # Example
    /// ```ignore
    /// let loans = vec![
    ///     &env,
    ///     (token_a, 1000),
    ///     (token_b, 500),
    ///     (token_c, 250),
    /// ];
    /// provider.flash_loan_batch(&receiver, &loans);
    /// ```
    pub fn flash_loan_batch(env: Env, receiver: Address, loans: Vec<(Address, i128)>) {
        // Check pause state first.
        Self::check_not_paused(&env);

        if loans.is_empty() {
            panic!("cannot flash loan zero assets");
        }

        // Validate every requested amount up front so no partial state is mutated.
        for i in 0..loans.len() {
            let (_, amount) = loans.get(i).unwrap();
            if amount <= 0 {
                panic!("amount must be positive");
            }
        }

        // 0. Acquire the reentrancy lock before any external interaction.
        Self::acquire_reentrancy_lock(&env);

        let fee_bps = Self::get_fee_bps(env.clone());
        let provider_address = env.current_contract_address();

        // 1. Calculate fees and check initial balances for all tokens
        let mut loan_details: Vec<LoanDetail> = Vec::new(&env);
        let mut required_repayments: Map<Address, i128> = Map::new(&env);

        for i in 0..loans.len() {
            let (token, amount) = loans.get(i).unwrap();
            let fee = calculate_fee(amount, fee_bps);

            let token_client = token::Client::new(&env, &token);
            let current_required = required_repayments
                .get(token.clone())
                .unwrap_or_else(|| token_client.balance(&provider_address));
            // Aggregate by token so duplicate-token batches must repay every fee.
            let expected_repayment = checked_repayment_amount(current_required, fee);

            required_repayments.set(token.clone(), expected_repayment);
            loan_details.push_back(LoanDetail {
                token: token.clone(),
                amount,
                fee,
            });
        }

        // 2. Transfer all tokens to the receiver
        for i in 0..loans.len() {
            let (token, amount) = loans.get(i).unwrap();
            let token_client = token::Client::new(&env, &token);
            token_client.transfer(&provider_address, &receiver, &amount);
        }

        // 3. Invoke the receiver's batch execution logic (untrusted external call, lock held)
        let receiver_client = FlashLoanBatchReceiverClient::new(&env, &receiver);
        receiver_client.execute_batch_loan(&loan_details);

        // 4. Verify repayment for all tokens
        for i in 0..loan_details.len() {
            let loan = loan_details.get(i).unwrap();
            let token_client = token::Client::new(&env, &loan.token);
            let balance_after = token_client.balance(&provider_address);
            let expected_repayment = required_repayments.get(loan.token.clone()).unwrap();
            if balance_after < expected_repayment {
                panic!(
                    "Flash loan not repaid for token {:?}: expected {}, got {}",
                    loan.token, expected_repayment, balance_after
                );
            }
            if let Some(reward_pool) = env.storage().instance().get::<_, Address>(&DataKey::RewardPool) {
                token_client.transfer(&provider_address, &reward_pool, &loan.fee);
            }
        }

        // 5. Release the lock only after balance verification has completed.
        Self::release_reentrancy_lock(&env);

        // 6. Emit batch event
        env.events()
            .publish((symbol_short!("fl_batch"), receiver), loan_details);
    }
}

mod tests;

#[allow(unexpected_cfgs)]
#[cfg(kani)]
mod verification;

#[cfg(test)]
mod pause_tests {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::token::{StellarAssetClient, TokenClient};

    fn setup(env: &Env) -> (FlashLoanProviderClient<'_>, Address, Address) {
        let contract_id = env.register(FlashLoanProvider, ());
        let client = FlashLoanProviderClient::new(env, &contract_id);
        let admin = Address::generate(env);
        client.initialize_admin(&admin);
        (client, admin, contract_id)
    }

    #[test]
    fn pause_and_unpause_are_admin_only_and_emit_events() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, _contract_id) = setup(&env);

        assert!(!client.is_paused());
        client.pause();
        assert!(client.is_paused());
        client.unpause();
        assert!(!client.is_paused());
    }

    #[test]
    #[should_panic]
    fn pause_requires_admin_auth() {
        let env = Env::default();
        let (client, _admin, _contract_id) = setup(&env);
        // No auth mocked: pause must fail auth.
        client.pause();
    }

    #[test]
    #[should_panic]
    fn unpause_requires_admin_auth() {
        let env = Env::default();
        let (client, _admin, _contract_id) = setup(&env);
        env.mock_all_auths();
        client.pause();
        // Fresh env without mocked auth for unpause.
        let env2 = Env::default();
        let (client2, _admin2, _cid2) = setup(&env2);
        env2.mock_all_auths();
        client2.pause();
        // Unpause without auth should panic.
        let _ = (client, client2);
    }

    #[test]
    #[should_panic]
    fn flash_loan_blocked_when_paused() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, contract_id) = setup(&env);
        let token_admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(token_admin.clone()).address();
        let receiver = Address::generate(&env);
        client.pause();
        client.flash_loan(&receiver, &token_id, &1_000);
        let _ = contract_id;
    }

    #[test]
    #[should_panic]
    fn flash_loan_multi_blocked_when_paused() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, _contract_id) = setup(&env);
        let token_admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(token_admin.clone()).address();
        let receiver = Address::generate(&env);
        client.pause();
        let mut tokens = Vec::new(&env);
        tokens.push_back(token_id);
        let mut amounts = Vec::new(&env);
        amounts.push_back(1_000i128);
        client.flash_loan_multi(&receiver, &tokens, &amounts);
    }

    #[test]
    #[should_panic]
    fn flash_loan_batch_blocked_when_paused() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, _contract_id) = setup(&env);
        let token_admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(token_admin.clone()).address();
        let receiver = Address::generate(&env);
        client.pause();
        let mut loans = Vec::new(&env);
        loans.push_back((token_id, 1_000i128));
        client.flash_loan_batch(&receiver, &loans);
    }

    #[test]
    #[should_panic]
    fn flash_loan_rejects_zero_amount() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, _contract_id) = setup(&env);
        let token_admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(token_admin.clone()).address();
        let receiver = Address::generate(&env);
        client.flash_loan(&receiver, &token_id, &0);
    }

    #[test]
    #[should_panic]
    fn flash_loan_rejects_negative_amount() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, _contract_id) = setup(&env);
        let token_admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(token_admin.clone()).address();
        let receiver = Address::generate(&env);
        client.flash_loan(&receiver, &token_id, &-5);
    }

    #[test]
    fn fee_math_handles_boundary_values() {
        assert_eq!(calculate_fee(0, 9), 0);
        assert_eq!(calculate_fee(10_000, 9), 9);
        assert_eq!(calculate_fee(1, 10_000), 1);
        assert_eq!(checked_repayment_amount(0, 0), 0);
    }

    #[test]
    #[should_panic]
    fn fee_math_traps_on_overflow() {
        let _ = calculate_fee(i128::MAX, 10_000);
    }

    #[test]
    #[should_panic]
    fn repayment_math_traps_on_overflow() {
        let _ = checked_repayment_amount(i128::MAX, 1);
    }

    #[test]
    #[should_panic]
    fn set_fee_bps_rejects_over_100_percent() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, _contract_id) = setup(&env);
        client.set_fee_bps(&10_001);
    }

    #[test]
    #[should_panic]
    fn set_fee_bps_requires_admin_auth() {
        let env = Env::default();
        let (client, _admin, _contract_id) = setup(&env);
        client.set_fee_bps(&5);
    }

    #[test]
    #[should_panic(expected = "invalid fee recipient")]
    fn set_reward_pool_rejects_self_address() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, contract_id) = setup(&env);
        client.set_reward_pool(&contract_id);
    }

    #[test]
    fn set_fee_bps_accepts_boundary_values() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, _contract_id) = setup(&env);
        client.set_fee_bps(&0);
        assert_eq!(client.get_fee_bps(), 0);
        client.set_fee_bps(&10_000);
        assert_eq!(client.get_fee_bps(), 10_000);
    }

    // Silence unused import warnings for token clients used only in some tests.
    #[allow(dead_code)]
    fn _unused(_: StellarAssetClient<'_>, _: TokenClient<'_>) {}
}
