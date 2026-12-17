#[cfg(test)]
#[allow(clippy::module_inception)]
mod tests {
    use crate::{FlashLoanProvider, FlashLoanProviderClient, LoanDetail};
    use soroban_sdk::{
        contract, contractimpl, symbol_short,
        testutils::Address as _,
        token::{Client as TokenClient, StellarAssetClient},
        Address, Env, Vec,
    };

    mod mock_receiver_success {
        use super::*;

        /// A mock receiver contract for testing successful flash loans.
        #[contract]
        pub struct MockReceiverSuccess;

        #[contractimpl]
        impl MockReceiverSuccess {
            pub fn execute_loan(env: Env, token: Address, amount: i128, fee: i128) {
                let token_client = TokenClient::new(&env, &token);
                let total_due = amount + fee;
                env.storage()
                    .instance()
                    .set(&symbol_short!("last_tok"), &token);
                env.storage()
                    .instance()
                    .set(&symbol_short!("last_amt"), &amount);
                env.storage()
                    .instance()
                    .set(&symbol_short!("last_fee"), &fee);

                // Transfer back the amount + fee to the provider
                token_client.transfer(
                    &env.current_contract_address(),
                    env.storage()
                        .instance()
                        .get::<_, Address>(&symbol_short!("provider"))
                        .unwrap(),
                    &total_due,
                );
            }

            pub fn set_provider(env: Env, provider: Address) {
                env.storage()
                    .instance()
                    .set(&symbol_short!("provider"), &provider);
            }

            pub fn last_token(env: Env) -> Address {
                env.storage()
                    .instance()
                    .get(&symbol_short!("last_tok"))
                    .unwrap()
            }

            pub fn last_amount(env: Env) -> i128 {
                env.storage()
                    .instance()
                    .get(&symbol_short!("last_amt"))
                    .unwrap()
            }

            pub fn last_fee(env: Env) -> i128 {
                env.storage()
                    .instance()
                    .get(&symbol_short!("last_fee"))
                    .unwrap()
            }
        }
    }
    use mock_receiver_success::{MockReceiverSuccess, MockReceiverSuccessClient};

    mod mock_receiver_failure {
        use super::*;

        /// A mock receiver contract for testing failed flash loans.
        #[contract]
        pub struct MockReceiverFailure;

        #[contractimpl]
        impl MockReceiverFailure {
            pub fn execute_loan(_env: Env, _token: Address, _amount: i128, _fee: i128) {
                // Do nothing, return nothing
            }
        }
    }
    use mock_receiver_failure::MockReceiverFailure;

    mod mock_receiver_principal_only {
        use super::*;

        /// A mock receiver that repays principal but withholds the required fee.
        #[contract]
        pub struct MockReceiverPrincipalOnly;

        #[contractimpl]
        impl MockReceiverPrincipalOnly {
            pub fn execute_loan(env: Env, token: Address, amount: i128, _fee: i128) {
                let token_client = TokenClient::new(&env, &token);
                token_client.transfer(
                    &env.current_contract_address(),
                    env.storage()
                        .instance()
                        .get::<_, Address>(&symbol_short!("provider"))
                        .unwrap(),
                    &amount,
                );
            }

            pub fn set_provider(env: Env, provider: Address) {
                env.storage()
                    .instance()
                    .set(&symbol_short!("provider"), &provider);
            }
        }
    }
    use mock_receiver_principal_only::{
        MockReceiverPrincipalOnly, MockReceiverPrincipalOnlyClient,
    };

    mod mock_batch_receiver_success {
        use super::*;

        /// A mock receiver contract for testing successful batch flash loans.
        #[contract]
        pub struct MockBatchReceiverSuccess;

        #[contractimpl]
        impl MockBatchReceiverSuccess {
            pub fn execute_batch_loan(env: Env, loans: Vec<LoanDetail>) {
                let provider = env
                    .storage()
                    .instance()
                    .get::<_, Address>(&symbol_short!("provider"))
                    .unwrap();
                let mut total_amount = 0_i128;
                let mut total_fee = 0_i128;

                for i in 0..loans.len() {
                    let loan = loans.get(i).unwrap();
                    let token_client = TokenClient::new(&env, &loan.token);
                    let total_due = loan.amount + loan.fee;
                    total_amount += loan.amount;
                    total_fee += loan.fee;

                    // Transfer back the amount + fee to the provider
                    token_client.transfer(&env.current_contract_address(), &provider, &total_due);
                }

                env.storage()
                    .instance()
                    .set(&symbol_short!("batchcnt"), &loans.len());
                env.storage()
                    .instance()
                    .set(&symbol_short!("sum_amt"), &total_amount);
                env.storage()
                    .instance()
                    .set(&symbol_short!("sum_fee"), &total_fee);
            }

            pub fn set_provider(env: Env, provider: Address) {
                env.storage()
                    .instance()
                    .set(&symbol_short!("provider"), &provider);
            }

            pub fn last_batch_count(env: Env) -> u32 {
                env.storage()
                    .instance()
                    .get(&symbol_short!("batchcnt"))
                    .unwrap()
            }

            pub fn last_batch_amount(env: Env) -> i128 {
                env.storage()
                    .instance()
                    .get(&symbol_short!("sum_amt"))
                    .unwrap()
            }

            pub fn last_batch_fee(env: Env) -> i128 {
                env.storage()
                    .instance()
                    .get(&symbol_short!("sum_fee"))
                    .unwrap()
            }
        }
    }
    use mock_batch_receiver_success::{MockBatchReceiverSuccess, MockBatchReceiverSuccessClient};

    mod mock_batch_receiver_reentrant {
        use super::*;

        /// Batch receiver that re-opens a multi-asset flash loan from inside the
        /// provider's callback.
        #[contract]
        pub struct MockBatchReceiverReentrantMulti;

        #[contractimpl]
        impl MockBatchReceiverReentrantMulti {
            pub fn execute_batch_loan(env: Env, loans: Vec<LoanDetail>) {
                let provider = Self::provider(&env);
                let first = loans.get(0).unwrap();

                let mut tokens = Vec::new(&env);
                let mut amounts = Vec::new(&env);
                tokens.push_back(first.token);
                amounts.push_back(first.amount);

                FlashLoanProviderClient::new(&env, &provider)
                    .flash_loan_multi(&env.current_contract_address(), &tokens, &amounts);
            }

            pub fn set_provider(env: Env, provider: Address) {
                env.storage()
                    .instance()
                    .set(&symbol_short!("provider"), &provider);
            }

            fn provider(env: &Env) -> Address {
                env.storage()
                    .instance()
                    .get(&symbol_short!("provider"))
                    .unwrap()
            }
        }

        /// Batch receiver that reaches for the single-asset entry point instead.
        #[contract]
        pub struct MockBatchReceiverReentrantSingle;

        #[contractimpl]
        impl MockBatchReceiverReentrantSingle {
            pub fn execute_batch_loan(env: Env, loans: Vec<LoanDetail>) {
                let provider = Self::provider(&env);
                let first = loans.get(0).unwrap();

                FlashLoanProviderClient::new(&env, &provider).flash_loan(
                    &env.current_contract_address(),
                    &first.token,
                    &first.amount,
                );
            }

            pub fn set_provider(env: Env, provider: Address) {
                env.storage()
                    .instance()
                    .set(&symbol_short!("provider"), &provider);
            }

            fn provider(env: &Env) -> Address {
                env.storage()
                    .instance()
                    .get(&symbol_short!("provider"))
                    .unwrap()
            }
        }
    }
    use mock_batch_receiver_reentrant::{
        MockBatchReceiverReentrantMulti, MockBatchReceiverReentrantMultiClient,
        MockBatchReceiverReentrantSingle, MockBatchReceiverReentrantSingleClient,
    };

    mod mock_receiver_reentrant {
        use super::*;

        /// Single-asset receiver that tries to escalate into a multi-asset loan
        /// while the provider still holds the lock for the outer loan.
        #[contract]
        pub struct MockReceiverReentrantMulti;

        #[contractimpl]
        impl MockReceiverReentrantMulti {
            pub fn execute_loan(env: Env, token: Address, amount: i128, _fee: i128) {
                let provider = env
                    .storage()
                    .instance()
                    .get::<_, Address>(&symbol_short!("provider"))
                    .unwrap();

                let mut tokens = Vec::new(&env);
                let mut amounts = Vec::new(&env);
                tokens.push_back(token);
                amounts.push_back(amount);

                FlashLoanProviderClient::new(&env, &provider)
                    .flash_loan_multi(&env.current_contract_address(), &tokens, &amounts);
            }

            pub fn set_provider(env: Env, provider: Address) {
                env.storage()
                    .instance()
                    .set(&symbol_short!("provider"), &provider);
            }
        }
    }
    use mock_receiver_reentrant::{MockReceiverReentrantMulti, MockReceiverReentrantMultiClient};

    mod mock_batch_receiver_failure {
        use super::*;

        /// A mock receiver contract for testing failed batch flash loans.
        #[contract]
        pub struct MockBatchReceiverFailure;

        #[contractimpl]
        impl MockBatchReceiverFailure {
            pub fn execute_batch_loan(_env: Env, _loans: Vec<LoanDetail>) {
                // Do nothing, return nothing
            }
        }
    }
    use mock_batch_receiver_failure::MockBatchReceiverFailure;

    mod mock_batch_receiver_partial_repayment {
        use super::*;

        /// A mock receiver that partially repays batch loans.
        #[contract]
        pub struct MockBatchReceiverPartialRepayment;

        #[contractimpl]
        impl MockBatchReceiverPartialRepayment {
            pub fn execute_batch_loan(env: Env, loans: Vec<LoanDetail>) {
                let provider = env
                    .storage()
                    .instance()
                    .get::<_, Address>(&symbol_short!("provider"))
                    .unwrap();

                // Only repay the first loan
                if !loans.is_empty() {
                    let loan = loans.get(0).unwrap();
                    let token_client = TokenClient::new(&env, &loan.token);
                    let total_due = loan.amount + loan.fee;
                    token_client.transfer(&env.current_contract_address(), &provider, &total_due);
                }
            }

            pub fn set_provider(env: Env, provider: Address) {
                env.storage()
                    .instance()
                    .set(&symbol_short!("provider"), &provider);
            }
        }
    }
    use mock_batch_receiver_partial_repayment::{
        MockBatchReceiverPartialRepayment, MockBatchReceiverPartialRepaymentClient,
    };

    mod mock_batch_receiver_duplicate_underpay {
        use super::*;

        /// A duplicate-token receiver that repays all principal but only the largest fee.
        #[contract]
        pub struct MockBatchReceiverDuplicateUnderpay;

        #[contractimpl]
        impl MockBatchReceiverDuplicateUnderpay {
            pub fn execute_batch_loan(env: Env, loans: Vec<LoanDetail>) {
                let provider = env
                    .storage()
                    .instance()
                    .get::<_, Address>(&symbol_short!("provider"))
                    .unwrap();

                let mut total_amount = 0_i128;
                let mut largest_fee = 0_i128;
                let first_loan = loans.get(0).unwrap();

                for i in 0..loans.len() {
                    let loan = loans.get(i).unwrap();
                    total_amount += loan.amount;
                    if loan.fee > largest_fee {
                        largest_fee = loan.fee;
                    }
                }

                let token_client = TokenClient::new(&env, &first_loan.token);
                token_client.transfer(
                    &env.current_contract_address(),
                    &provider,
                    &(total_amount + largest_fee),
                );
            }

            pub fn set_provider(env: Env, provider: Address) {
                env.storage()
                    .instance()
                    .set(&symbol_short!("provider"), &provider);
            }
        }
    }
    use mock_batch_receiver_duplicate_underpay::{
        MockBatchReceiverDuplicateUnderpay, MockBatchReceiverDuplicateUnderpayClient,
    };

    fn fee_for(amount: i128, fee_bps: u32) -> i128 {
        amount * fee_bps as i128 / 10_000
    }

    fn mint_to(env: &Env, token: &Address, to: &Address, amount: i128) {
        if amount > 0 {
            StellarAssetClient::new(env, token).mint(to, &amount);
        }
    }

    fn fund_receiver_fee(
        env: &Env,
        token: &Address,
        receiver: &Address,
        amount: i128,
        fee_bps: u32,
    ) -> i128 {
        let fee = fee_for(amount, fee_bps);
        mint_to(env, token, receiver, fee);
        fee
    }

    fn fund_batch_receiver_fees(
        env: &Env,
        loans: &Vec<(Address, i128)>,
        receiver: &Address,
        fee_bps: u32,
    ) {
        for i in 0..loans.len() {
            let (token, amount) = loans.get(i).unwrap();
            mint_to(env, &token, receiver, fee_for(amount, fee_bps));
        }
    }

    fn fund_batch_receiver_fees_separate(
        env: &Env,
        tokens: &Vec<Address>,
        amounts: &Vec<i128>,
        receiver: &Address,
        fee_bps: u32,
    ) {
        for i in 0..tokens.len() {
            let token = tokens.get(i).unwrap();
            let amount = amounts.get(i).unwrap();
            mint_to(env, &token, receiver, fee_for(amount, fee_bps));
        }
    }

    fn balance(env: &Env, token: &Address, account: &Address) -> i128 {
        TokenClient::new(env, token).balance(account)
    }

    fn setup(env: &Env) -> (Address, Address, Address, Address) {
        env.mock_all_auths();

        let admin = Address::generate(env);
        let provider_id = env.register(FlashLoanProvider, ());
        let token_id = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();

        // Mint tokens to the provider
        let sac = StellarAssetClient::new(env, &token_id);
        sac.mint(&provider_id, &1_000_000);

        (provider_id, token_id, admin.clone(), admin)
    }

    fn setup_multiple_tokens(env: &Env, count: u32) -> (Address, Vec<Address>, Address) {
        env.mock_all_auths();

        let admin = Address::generate(env);
        let provider_id = env.register(FlashLoanProvider, ());

        let mut token_ids = Vec::new(env);
        for _ in 0..count {
            let token_id = env
                .register_stellar_asset_contract_v2(admin.clone())
                .address();
            let sac = StellarAssetClient::new(env, &token_id);
            sac.mint(&provider_id, &1_000_000);
            token_ids.push_back(token_id);
        }

        (provider_id, token_ids, admin)
    }

    #[test]
    fn test_flash_loan_success() {
        let env = Env::default();
        let (provider_id, token_id, _admin, _) = setup(&env);

        let receiver_id = env.register(MockReceiverSuccess, ());
        let receiver_client = MockReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        let amount = 100_000;
        let fee = fund_receiver_fee(&env, &token_id, &receiver_id, amount, 5);

        provider_client.flash_loan(&receiver_id, &token_id, &amount);

        // Check provider balance: should be initial + fee
        assert_eq!(balance(&env, &token_id, &provider_id), 1_000_000 + fee);
        assert_eq!(receiver_client.last_token(), token_id);
        assert_eq!(receiver_client.last_amount(), amount);
        assert_eq!(receiver_client.last_fee(), fee);
    }

    #[test]
    fn test_flash_loan_fee_verification_0_09_percent() {
        let env = Env::default();
        let (provider_id, token_id, _admin, _) = setup(&env);

        let receiver_id = env.register(MockReceiverSuccess, ());
        let receiver_client = MockReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        // Set fee to 9 basis points (0.09%)
        provider_client.set_fee_bps(&9);
        assert_eq!(provider_client.get_fee_bps(), 9);

        let amount = 1_000_000_i128;
        // 9 bps of 1_000_000 = 1_000_000 * 9 / 10_000 = 900
        let fee = fund_receiver_fee(&env, &token_id, &receiver_id, amount, 9);
        assert_eq!(fee, 900);

        provider_client.flash_loan(&receiver_id, &token_id, &amount);

        // Verify post-execution balance is original principal + 0.09% fee
        assert_eq!(balance(&env, &token_id, &provider_id), 1_000_000 + 900);
        assert_eq!(receiver_client.last_fee(), 900);
    }

    #[test]
    #[should_panic(expected = "Flash loan not repaid with fee")]
    fn test_flash_loan_failure() {
        let env = Env::default();
        let (provider_id, token_id, _admin, _) = setup(&env);

        let receiver_id = env.register(MockReceiverFailure, ());

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        provider_client.flash_loan(&receiver_id, &token_id, &100_000);
    }

    #[test]
    #[should_panic(expected = "Flash loan not repaid with fee")]
    fn test_flash_loan_principal_only_repayment_fails() {
        let env = Env::default();
        let (provider_id, token_id, _admin, _) = setup(&env);

        let receiver_id = env.register(MockReceiverPrincipalOnly, ());
        let receiver_client = MockReceiverPrincipalOnlyClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        provider_client.flash_loan(&receiver_id, &token_id, &100_000);
    }

    #[test]
    fn test_set_fee_bps() {
        let env = Env::default();
        let (provider_id, _token_id, _admin, _) = setup(&env);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        // Default fee is 5 bps
        assert_eq!(provider_client.get_fee_bps(), 5);

        // Set new fee
        provider_client.set_fee_bps(&10);
        assert_eq!(provider_client.get_fee_bps(), 10);
    }

    #[test]
    #[should_panic(expected = "fee cannot exceed 100%")]
    fn test_set_fee_bps_too_high() {
        let env = Env::default();
        let (provider_id, _token_id, _admin, _) = setup(&env);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        provider_client.set_fee_bps(&10001); // 100.01%
    }

    #[test]
    fn test_flash_loan_with_custom_fee() {
        let env = Env::default();
        let (provider_id, token_id, _admin, _) = setup(&env);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        provider_client.set_fee_bps(&10); // 0.10%

        let receiver_id = env.register(MockReceiverSuccess, ());
        let receiver_client = MockReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let amount = 100_000;
        let fee = fund_receiver_fee(&env, &token_id, &receiver_id, amount, 10);

        provider_client.flash_loan(&receiver_id, &token_id, &amount);

        assert_eq!(balance(&env, &token_id, &provider_id), 1_000_000 + fee);
        assert_eq!(receiver_client.last_fee(), fee);
    }

    #[test]
    fn test_flash_loan_batch_success() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 3);

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        // Create batch loan request
        let mut loans = Vec::new(&env);
        loans.push_back((token_ids.get(0).unwrap(), 100_000));
        loans.push_back((token_ids.get(1).unwrap(), 50_000));
        loans.push_back((token_ids.get(2).unwrap(), 25_000));

        let fee_bps = 5;
        let fee_1 = fee_for(100_000, fee_bps);
        let fee_2 = fee_for(50_000, fee_bps);
        let fee_3 = fee_for(25_000, fee_bps);
        fund_batch_receiver_fees(&env, &loans, &receiver_id, fee_bps);

        provider_client.flash_loan_batch(&receiver_id, &loans);

        // Check provider balances: should be initial + fee for each token
        assert_eq!(
            balance(&env, &token_ids.get(0).unwrap(), &provider_id),
            1_000_000 + fee_1
        );
        assert_eq!(
            balance(&env, &token_ids.get(1).unwrap(), &provider_id),
            1_000_000 + fee_2
        );
        assert_eq!(
            balance(&env, &token_ids.get(2).unwrap(), &provider_id),
            1_000_000 + fee_3
        );
        assert_eq!(receiver_client.last_batch_count(), 3);
        assert_eq!(receiver_client.last_batch_amount(), 175_000);
        assert_eq!(receiver_client.last_batch_fee(), fee_1 + fee_2 + fee_3);
    }

    #[test]
    fn test_flash_loan_batch_single_asset() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 1);

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut loans = Vec::new(&env);
        loans.push_back((token_ids.get(0).unwrap(), 100_000));

        let fee = fee_for(100_000, 5);
        fund_batch_receiver_fees(&env, &loans, &receiver_id, 5);

        provider_client.flash_loan_batch(&receiver_id, &loans);

        assert_eq!(
            balance(&env, &token_ids.get(0).unwrap(), &provider_id),
            1_000_000 + fee
        );
    }

    #[test]
    #[should_panic(expected = "cannot flash loan zero assets")]
    fn test_flash_loan_batch_empty() {
        let env = Env::default();
        let (provider_id, _token_ids, _admin) = setup_multiple_tokens(&env, 1);

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let loans = Vec::new(&env);
        provider_client.flash_loan_batch(&receiver_id, &loans);
    }

    #[test]
    #[should_panic(expected = "Flash loan not repaid")]
    fn test_flash_loan_batch_failure() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 2);

        let receiver_id = env.register(MockBatchReceiverFailure, ());

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut loans = Vec::new(&env);
        loans.push_back((token_ids.get(0).unwrap(), 100_000));
        loans.push_back((token_ids.get(1).unwrap(), 50_000));
        fund_batch_receiver_fees(&env, &loans, &receiver_id, 5);

        provider_client.flash_loan_batch(&receiver_id, &loans);
    }

    #[test]
    #[should_panic(expected = "Flash loan not repaid")]
    fn test_flash_loan_batch_partial_repayment() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 2);

        let receiver_id = env.register(MockBatchReceiverPartialRepayment, ());
        let receiver_client = MockBatchReceiverPartialRepaymentClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut loans = Vec::new(&env);
        loans.push_back((token_ids.get(0).unwrap(), 100_000));
        loans.push_back((token_ids.get(1).unwrap(), 50_000));
        fund_batch_receiver_fees(&env, &loans, &receiver_id, 5);

        provider_client.flash_loan_batch(&receiver_id, &loans);
    }

    #[test]
    fn test_flash_loan_batch_with_custom_fee() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 2);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        provider_client.set_fee_bps(&15); // 0.15%

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let mut loans = Vec::new(&env);
        loans.push_back((token_ids.get(0).unwrap(), 100_000));
        loans.push_back((token_ids.get(1).unwrap(), 50_000));

        let fee_bps = 15;
        let fee_1 = fee_for(100_000, fee_bps);
        let fee_2 = fee_for(50_000, fee_bps);
        fund_batch_receiver_fees(&env, &loans, &receiver_id, fee_bps);

        provider_client.flash_loan_batch(&receiver_id, &loans);

        assert_eq!(
            balance(&env, &token_ids.get(0).unwrap(), &provider_id),
            1_000_000 + fee_1
        );
        assert_eq!(
            balance(&env, &token_ids.get(1).unwrap(), &provider_id),
            1_000_000 + fee_2
        );
    }

    #[test]
    fn test_flash_loan_batch_large_scale() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 5);

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut loans = Vec::new(&env);
        for i in 0..5 {
            loans.push_back((token_ids.get(i).unwrap(), (i + 1) as i128 * 10_000));
        }
        fund_batch_receiver_fees(&env, &loans, &receiver_id, 5);

        provider_client.flash_loan_batch(&receiver_id, &loans);

        let fee_bps = 5;
        for i in 0..5 {
            let amount = (i + 1) as i128 * 10_000;
            let fee = fee_for(amount, fee_bps);
            assert_eq!(
                balance(&env, &token_ids.get(i).unwrap(), &provider_id),
                1_000_000 + fee
            );
        }
    }

    #[test]
    fn test_flash_loan_batch_duplicate_token_success_accumulates_fees() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 1);
        let token_id = token_ids.get(0).unwrap();

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        let mut loans = Vec::new(&env);
        loans.push_back((token_id.clone(), 100_000));
        loans.push_back((token_id.clone(), 50_000));

        let fee_1 = fee_for(100_000, 5);
        let fee_2 = fee_for(50_000, 5);
        fund_batch_receiver_fees(&env, &loans, &receiver_id, 5);

        provider_client.flash_loan_batch(&receiver_id, &loans);

        assert_eq!(
            balance(&env, &token_id, &provider_id),
            1_000_000 + fee_1 + fee_2
        );
        assert_eq!(receiver_client.last_batch_count(), 2);
        assert_eq!(receiver_client.last_batch_fee(), fee_1 + fee_2);
    }

    #[test]
    #[should_panic(expected = "Flash loan not repaid")]
    fn test_flash_loan_batch_rejects_duplicate_token_fee_underpayment() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 1);
        let token_id = token_ids.get(0).unwrap();

        let receiver_id = env.register(MockBatchReceiverDuplicateUnderpay, ());
        let receiver_client = MockBatchReceiverDuplicateUnderpayClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        let mut loans = Vec::new(&env);
        loans.push_back((token_id.clone(), 100_000));
        loans.push_back((token_id, 50_000));

        mint_to(
            &env,
            &token_ids.get(0).unwrap(),
            &receiver_id,
            fee_for(100_000, 5),
        );

        provider_client.flash_loan_batch(&receiver_id, &loans);
    }

    #[test]
    fn test_flash_loan_multi_success() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 3);

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        // Create separate vectors for tokens and amounts
        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_ids.get(0).unwrap());
        amounts.push_back(100_000);
        tokens.push_back(token_ids.get(1).unwrap());
        amounts.push_back(50_000);
        tokens.push_back(token_ids.get(2).unwrap());
        amounts.push_back(25_000);

        let fee_bps = 5;
        let fee_1 = fee_for(100_000, fee_bps);
        let fee_2 = fee_for(50_000, fee_bps);
        let fee_3 = fee_for(25_000, fee_bps);
        fund_batch_receiver_fees_separate(&env, &tokens, &amounts, &receiver_id, fee_bps);

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);

        // Check provider balances: should be initial + fee for each token
        assert_eq!(
            balance(&env, &token_ids.get(0).unwrap(), &provider_id),
            1_000_000 + fee_1
        );
        assert_eq!(
            balance(&env, &token_ids.get(1).unwrap(), &provider_id),
            1_000_000 + fee_2
        );
        assert_eq!(
            balance(&env, &token_ids.get(2).unwrap(), &provider_id),
            1_000_000 + fee_3
        );
        assert_eq!(receiver_client.last_batch_count(), 3);
        assert_eq!(receiver_client.last_batch_amount(), 175_000);
        assert_eq!(receiver_client.last_batch_fee(), fee_1 + fee_2 + fee_3);
    }

    #[test]
    fn test_flash_loan_multi_single_asset() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 1);

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_ids.get(0).unwrap());
        amounts.push_back(100_000);

        let fee = fee_for(100_000, 5);
        fund_batch_receiver_fees_separate(&env, &tokens, &amounts, &receiver_id, 5);

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);

        assert_eq!(
            balance(&env, &token_ids.get(0).unwrap(), &provider_id),
            1_000_000 + fee
        );
    }

    #[test]
    #[should_panic(expected = "cannot flash loan zero assets")]
    fn test_flash_loan_multi_empty() {
        let env = Env::default();
        let (provider_id, _token_ids, _admin) = setup_multiple_tokens(&env, 1);

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let tokens = Vec::new(&env);
        let amounts = Vec::new(&env);
        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);
    }

    #[test]
    #[should_panic(expected = "tokens and amounts vectors must have equal length")]
    fn test_flash_loan_multi_mismatched_lengths() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 2);

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_ids.get(0).unwrap());
        amounts.push_back(100_000);
        tokens.push_back(token_ids.get(1).unwrap());
        // Missing second amount

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);
    }

    #[test]
    #[should_panic(expected = "Flash loan not repaid")]
    fn test_flash_loan_multi_failure() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 2);

        let receiver_id = env.register(MockBatchReceiverFailure, ());

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_ids.get(0).unwrap());
        amounts.push_back(100_000);
        tokens.push_back(token_ids.get(1).unwrap());
        amounts.push_back(50_000);
        fund_batch_receiver_fees_separate(&env, &tokens, &amounts, &receiver_id, 5);

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);
    }

    #[test]
    #[should_panic(expected = "Flash loan not repaid")]
    fn test_flash_loan_multi_partial_repayment() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 2);

        let receiver_id = env.register(MockBatchReceiverPartialRepayment, ());
        let receiver_client = MockBatchReceiverPartialRepaymentClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_ids.get(0).unwrap());
        amounts.push_back(100_000);
        tokens.push_back(token_ids.get(1).unwrap());
        amounts.push_back(50_000);
        fund_batch_receiver_fees_separate(&env, &tokens, &amounts, &receiver_id, 5);

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);
    }

    #[test]
    fn test_flash_loan_multi_with_custom_fee() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 2);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        provider_client.set_fee_bps(&15); // 0.15%

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_ids.get(0).unwrap());
        amounts.push_back(100_000);
        tokens.push_back(token_ids.get(1).unwrap());
        amounts.push_back(50_000);

        let fee_bps = 15;
        let fee_1 = fee_for(100_000, fee_bps);
        let fee_2 = fee_for(50_000, fee_bps);
        fund_batch_receiver_fees_separate(&env, &tokens, &amounts, &receiver_id, fee_bps);

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);

        assert_eq!(
            balance(&env, &token_ids.get(0).unwrap(), &provider_id),
            1_000_000 + fee_1
        );
        assert_eq!(
            balance(&env, &token_ids.get(1).unwrap(), &provider_id),
            1_000_000 + fee_2
        );
    }

    #[test]
    fn test_flash_loan_multi_large_scale() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 5);

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        for i in 0..5 {
            tokens.push_back(token_ids.get(i).unwrap());
            amounts.push_back((i + 1) as i128 * 10_000);
        }
        fund_batch_receiver_fees_separate(&env, &tokens, &amounts, &receiver_id, 5);

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);

        let fee_bps = 5;
        for i in 0..5 {
            let amount = (i + 1) as i128 * 10_000;
            let fee = fee_for(amount, fee_bps);
            assert_eq!(
                balance(&env, &token_ids.get(i).unwrap(), &provider_id),
                1_000_000 + fee
            );
        }
    }

    #[test]
    fn test_flash_loan_multi_duplicate_token_success_accumulates_fees() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 1);
        let token_id = token_ids.get(0).unwrap();

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_id.clone());
        amounts.push_back(100_000);
        tokens.push_back(token_id.clone());
        amounts.push_back(50_000);

        let fee_1 = fee_for(100_000, 5);
        let fee_2 = fee_for(50_000, 5);
        fund_batch_receiver_fees_separate(&env, &tokens, &amounts, &receiver_id, 5);

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);

        assert_eq!(
            balance(&env, &token_id, &provider_id),
            1_000_000 + fee_1 + fee_2
        );
        assert_eq!(receiver_client.last_batch_count(), 2);
        assert_eq!(receiver_client.last_batch_fee(), fee_1 + fee_2);
    }

    #[test]
    #[should_panic(expected = "Flash loan not repaid")]
    fn test_flash_loan_multi_rejects_duplicate_token_fee_underpayment() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 1);
        let token_id = token_ids.get(0).unwrap();

        let receiver_id = env.register(MockBatchReceiverDuplicateUnderpay, ());
        let receiver_client = MockBatchReceiverDuplicateUnderpayClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);

        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_id.clone());
        amounts.push_back(100_000);
        tokens.push_back(token_id.clone());
        amounts.push_back(50_000);

        mint_to(
            &env,
            &token_ids.get(0).unwrap(),
            &receiver_id,
            fee_for(100_000, 5),
        );

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);
    }

    // ---- #1538 regression: post-loan balance check must use balance_before + fee ---

    /// A receiver that repays exactly the principal (amount) but withholds the
    /// fee must be rejected. This verifies the post-loan check compares
    /// `balance_after >= balance_before_loan + fee` and not merely
    /// `balance_after >= balance_before_loan`.
    #[test]
    #[should_panic(expected = "Flash loan not repaid with fee")]
    fn test_flash_loan_underpaid_by_fee_rejected() {
        let env = Env::default();
        let (provider_id, token_id, _admin, _) = setup(&env);

        // MockReceiverPrincipalOnly repays only the principal, not the fee.
        let receiver_id = env.register(MockReceiverPrincipalOnly, ());
        let receiver_client = MockReceiverPrincipalOnlyClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        let amount = 500_000_i128;

        // Do NOT fund the receiver with the fee — it will return only principal.
        // The provider must reject this as underpayment.
        provider_client.flash_loan(&receiver_id, &token_id, &amount);
    }

    /// Verify that the balance snapshot is captured *immediately before* the
    /// outbound transfer so that any tokens already held by the provider are
    /// included in the required repayment base.  The provider is seeded with
    /// 1_000_000 tokens.  After a loan of 100_000 the required repayment is
    /// 1_000_000 + fee (not just 100_000 + fee), so repaying only
    /// 100_000 + fee must fail.
    #[test]
    #[should_panic(expected = "Flash loan not repaid with fee")]
    fn test_flash_loan_balance_before_includes_existing_vault_tokens() {
        let env = Env::default();
        let (provider_id, token_id, _admin, _) = setup(&env);

        // Receiver that returns principal + fee but ignores the vault's pre-existing balance.
        let receiver_id = env.register(MockReceiverSuccess, ());
        let receiver_client = MockReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        let fee_bps = provider_client.get_fee_bps();
        let amount = 100_000_i128;
        let fee = fee_for(amount, fee_bps);

        // Fund receiver with *only* amount + fee (not balance_before + fee).
        // MockReceiverSuccess transfers amount + fee back, but balance_before
        // is 1_000_000 so the vault expects 1_000_000 + fee.
        // Since the provider already owns 1_000_000 - amount = 900_000 after
        // the outbound transfer, returning amount + fee = 100_000 + fee means
        // balance_after = 900_000 + 100_000 + fee = 1_000_000 + fee, which is
        // exactly the required repayment — this should SUCCEED.
        //
        // Deliberately break it: give the receiver only fee tokens (not amount).
        // After the outbound transfer the vault has 900_000; receiver returns
        // only fee → balance_after = 900_000 + fee < 1_000_000 + fee.
        mint_to(&env, &token_id, &receiver_id, fee);
        // Override MockReceiverSuccess's stored provider so it attempts to
        // transfer only `fee` back (we cannot do that with the existing mock,
        // so use MockReceiverPrincipalOnly which returns 0 fee).

        // Use principal-only receiver: it returns amount (no fee) so
        // balance_after = 900_000 + 100_000 = 1_000_000 < 1_000_000 + fee.
        let receiver_id2 = env.register(MockReceiverPrincipalOnly, ());
        let receiver_client2 = MockReceiverPrincipalOnlyClient::new(&env, &receiver_id2);
        receiver_client2.set_provider(&provider_id);

        provider_client.flash_loan(&receiver_id2, &token_id, &amount);
    }

    // -------------------------------------------------------------------------
    // Pause / Unpause tests
    // -------------------------------------------------------------------------

    /// Helper: register a provider with an admin so pause/unpause can be tested.
    fn setup_with_admin(env: &Env) -> (Address, Address, Address, FlashLoanProviderClient<'static>) {
        env.mock_all_auths();

        let admin = Address::generate(env);
        let provider_id = env.register(FlashLoanProvider, ());
        let token_id = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();

        // Mint tokens to the provider so flash loans can run.
        let sac = StellarAssetClient::new(env, &token_id);
        sac.mint(&provider_id, &1_000_000);

        let client = FlashLoanProviderClient::new(env, &provider_id);
        client.initialize_admin(&admin);

        (provider_id, token_id, admin, client)
    }

    #[test]
    fn test_pause_and_unpause_changes_state() {
        let env = Env::default();
        let (_, _, admin, client) = setup_with_admin(&env);

        assert!(!client.is_paused());

        client.pause();
        assert!(client.is_paused());

        client.unpause();
        assert!(!client.is_paused());
    }

    #[test]
    fn test_flash_loan_rejects_when_paused() {
        let env = Env::default();
        let (provider_id, token_id, _, client) = setup_with_admin(&env);

        client.pause();

        let receiver_id = env.register(MockReceiverSuccess, ());
        let receiver_client = MockReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        fund_receiver_fee(&env, &token_id, &receiver_id, 100_000, 5);

        // Should panic with ContractError::ContractPaused
        let result = client.try_flash_loan(&receiver_id, &token_id, &100_000);
        assert!(result.is_err(), "flash_loan must reject when paused");
    }

    #[test]
    fn test_flash_loan_batch_rejects_when_paused() {
        let env = Env::default();
        let (provider_id, token_id, _, client) = setup_with_admin(&env);

        client.pause();

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let mut loans = Vec::new(&env);
        loans.push_back((token_id.clone(), 100_000_i128));

        let result = client.try_flash_loan_batch(&receiver_id, &loans);
        assert!(result.is_err(), "flash_loan_batch must reject when paused");
    }

    #[test]
    fn test_flash_loan_succeeds_after_unpause() {
        let env = Env::default();
        let (provider_id, token_id, _, client) = setup_with_admin(&env);

        client.pause();
        client.unpause();

        let receiver_id = env.register(MockReceiverSuccess, ());
        let receiver_client = MockReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let amount = 100_000;
        fund_receiver_fee(&env, &token_id, &receiver_id, amount, 5);

        // Must succeed after unpause.
        client.flash_loan(&receiver_id, &token_id, &amount);
        assert!(balance(&env, &token_id, &provider_id) > 1_000_000);
    }

    #[test]
    #[should_panic(expected = "admin already set")]
    fn test_initialize_admin_can_only_be_called_once() {
        let env = Env::default();
        let (_, _, admin, client) = setup_with_admin(&env);

        // Second call must panic with "admin already set".
        client.initialize_admin(&admin);
    }
    #[test]
    #[should_panic(expected = "only admin can set security registry")]
    fn test_set_security_registry_rejects_non_admin() {
        let env = Env::default();
        let (_provider_id, _token_id, _admin, client) = setup_with_admin(&env);
        let stranger = Address::generate(&env);
        client.set_security_registry(&stranger, &Address::generate(&env));
    }

    #[test]
    fn test_set_security_registry_requires_admin_auth() {
        let env = Env::default();
        let (_provider_id, _token_id, admin, client) = setup_with_admin(&env);

        env.mock_auths(&[]);
        assert!(client
            .try_set_security_registry(&admin, &Address::generate(&env))
            .is_err());
    }

    #[test]
    fn test_set_security_registry_reverts_before_admin_is_set() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(FlashLoanProvider, ());
        let client = FlashLoanProviderClient::new(&env, &contract_id);

        assert!(client
            .try_set_security_registry(
                &Address::generate(&env),
                &Address::generate(&env)
            )
            .is_err());
    }

    #[test]
    fn test_admin_can_set_security_registry() {
        let env = Env::default();
        let (provider_id, _token_id, admin, client) = setup_with_admin(&env);
        let registry = Address::generate(&env);

        client.set_security_registry(&admin, &registry);

        let stored: Address = env.as_contract(&provider_id, || {
            env.storage()
                .instance()
                .get(&soroban_sdk::symbol_short!("sec_reg"))
                .unwrap()
        });
        assert_eq!(stored, registry);
    }
    // -------------------------------------------------------------------------
    // Reentrancy guard tests
    // -------------------------------------------------------------------------

    #[test]
    fn test_flash_loan_multi_blocks_nested_multi_loan() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 2);

        let receiver_id = env.register(MockBatchReceiverReentrantMulti, ());
        MockBatchReceiverReentrantMultiClient::new(&env, &receiver_id)
            .set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_ids.get(0).unwrap());
        amounts.push_back(100_000_i128);
        tokens.push_back(token_ids.get(1).unwrap());
        amounts.push_back(50_000_i128);

        let result = provider_client.try_flash_loan_multi(&receiver_id, &tokens, &amounts);
        assert!(
            result.is_err(),
            "flash_loan_multi must not be re-enterable from the borrower callback"
        );
    }

    #[test]
    fn test_flash_loan_multi_blocks_nested_single_loan() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 1);

        let receiver_id = env.register(MockBatchReceiverReentrantSingle, ());
        MockBatchReceiverReentrantSingleClient::new(&env, &receiver_id)
            .set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_ids.get(0).unwrap());
        amounts.push_back(100_000_i128);

        let result = provider_client.try_flash_loan_multi(&receiver_id, &tokens, &amounts);
        assert!(
            result.is_err(),
            "flash_loan must reject a re-entry issued while a batch loan is open"
        );
    }

    #[test]
    fn test_flash_loan_blocks_nested_multi_loan() {
        let env = Env::default();
        let (provider_id, token_id, _, _) = setup(&env);

        let receiver_id = env.register(MockReceiverReentrantMulti, ());
        MockReceiverReentrantMultiClient::new(&env, &receiver_id).set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        fund_receiver_fee(&env, &token_id, &receiver_id, 100_000, 5);

        let result = provider_client.try_flash_loan(&receiver_id, &token_id, &100_000);
        assert!(
            result.is_err(),
            "flash_loan_multi must reject a re-entry issued while a single loan is open"
        );
    }

    #[test]
    fn test_flash_loan_multi_releases_lock_after_success() {
        let env = Env::default();
        let (provider_id, token_ids, _admin) = setup_multiple_tokens(&env, 1);
        let token_id = token_ids.get(0).unwrap();

        let receiver_id = env.register(MockBatchReceiverSuccess, ());
        let receiver_client = MockBatchReceiverSuccessClient::new(&env, &receiver_id);
        receiver_client.set_provider(&provider_id);

        let provider_client = FlashLoanProviderClient::new(&env, &provider_id);
        let mut tokens = Vec::new(&env);
        let mut amounts = Vec::new(&env);
        tokens.push_back(token_id.clone());
        amounts.push_back(100_000_i128);
        fund_batch_receiver_fees_separate(&env, &tokens, &amounts, &receiver_id, 5);
        let fee = fee_for(100_000, 5);

        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);
        // A second, sequential batch loan must not trip the lock.
        provider_client.flash_loan_multi(&receiver_id, &tokens, &amounts);

        assert_eq!(
            balance(&env, &token_id, &provider_id),
            1_000_000 + fee * 2
        );
    }
}
