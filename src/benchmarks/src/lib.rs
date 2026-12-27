#![no_std]

pub use anchorpoint_amm::{AMM, AMMClient};
pub use sep41_token::{TokenContract, TokenContractClient};
pub use staking::{StakingContract, StakingContractClient};
pub use staking::snapshot::{SnapshotStaking, SnapshotStakingClient};

#[cfg(test)]
#[allow(deprecated)]
mod tests {
    extern crate std;

    use anchorpoint_amm::{AMMClient, AMM};
    use governance::{GovernanceContract, GovernanceContractClient};
    use sep41_token::{TokenContract, TokenContractClient};
    use soroban_sdk::{
        testutils::{Address as _, Ledger},
        token::StellarAssetClient,
        Address, Env, String,
    };
    use staking::{StakingContract, StakingContractClient};
    use staking::snapshot::{SnapshotStaking, SnapshotStakingClient};

    // Fails CI if gas increases beyond baseline + ~10% (adjust baseline as needed)
    const MAX_CPU: u64 = 50_000_000;
    const MAX_MEM: u64 = 10_000_000;

    fn measure_stake_and_claim_epochs(epochs: u32) -> (u64, u64) {
        let env = Env::default();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let user = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(admin.clone());
        let token = token_id.address();
        let token_client = StellarAssetClient::new(&env, &token);
        token_client.mint(&user, &101_000);

        let staking_id = env.register(StakingContract, ());
        let staking_client = StakingContractClient::new(&env, &staking_id);
        staking_client.initialize(&admin, &token, &10_000_000, &0);
        token_client.mint(&staking_id, &1_000_000);

        env.ledger().with_mut(|ledger| ledger.timestamp = 1);
        staking_client.stake(&user, &1_000, &0);

        let start_cpu = env.budget().cpu_instruction_cost();
        let start_mem = env.budget().memory_bytes_cost();
        for _ in 0..epochs {
            env.ledger().with_mut(|ledger| ledger.timestamp += 1);
            staking_client.stake(&user, &1_000, &0);
            staking_client.claim_rewards(&user);
        }

        (
            env.budget().cpu_instruction_cost() - start_cpu,
            env.budget().memory_bytes_cost() - start_mem,
        )
    }

    #[test]
    fn benchmark_stake_and_claim_n_epochs() {
        for epochs in [1, 10, 100] {
            let (cpu_used, mem_used) = measure_stake_and_claim_epochs(epochs);
            std::println!(
                "BENCH stake_and_claim_n_epochs n={epochs} cpu={cpu_used} mem={mem_used}"
            );
            assert!(cpu_used > 0);
            assert!(mem_used > 0);
        }
    }

    #[test]
    fn benchmark_snapshot_weight_1000_stakers() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(SnapshotStaking, ());
        let client = SnapshotStakingClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);

        let stakers: std::vec::Vec<Address> = (0..1_000)
            .map(|_| Address::generate(&env))
            .collect();
        for staker in &stakers {
            client.stake(staker, &100);
        }
        client.advance_epoch();

        let start_cpu = env.budget().cpu_instruction_cost();
        let start_mem = env.budget().memory_bytes_cost();
        let snapshot_weight: i128 = stakers
            .iter()
            .map(|staker| client.balance_at(staker, &0))
            .sum();
        let cpu_used = env.budget().cpu_instruction_cost() - start_cpu;
        let mem_used = env.budget().memory_bytes_cost() - start_mem;

        std::println!(
            "BENCH snapshot_weight stakers=1000 weight={snapshot_weight} cpu={cpu_used} mem={mem_used}"
        );
        assert_eq!(snapshot_weight, 100_000);
        assert!(cpu_used > 0);
        assert!(mem_used > 0);
    }

    #[test]
    fn benchmark_amm_deposit_and_swap() {
        let env = Env::default();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let user = Address::generate(&env);

        let token_a_contract = env.register_stellar_asset_contract_v2(admin.clone());
        let token_b_contract = env.register_stellar_asset_contract_v2(admin.clone());
        let token_a = token_a_contract.address();
        let token_b = token_b_contract.address();

        let token_a_client = StellarAssetClient::new(&env, &token_a);
        let token_b_client = StellarAssetClient::new(&env, &token_b);

        token_a_client.mint(&user, &1000);
        token_b_client.mint(&user, &1000);

        let amm_id = env.register(AMM, ());
        let amm_client = AMMClient::new(&env, &amm_id);

        let start_cpu = env.budget().cpu_instruction_cost();
        let start_mem = env.budget().memory_bytes_cost();

        amm_client.initialize(&admin, &token_a, &token_b);

        let cpu_used = env.budget().cpu_instruction_cost() - start_cpu;
        let mem_used = env.budget().memory_bytes_cost() - start_mem;

        // In a real framework, we'd log this or compare with previous runs exactly
        assert!(cpu_used < MAX_CPU, "AMM initialize CPU regression!");
        assert!(mem_used < MAX_MEM, "AMM initialize MEM regression!");

        let _shares = amm_client.deposit(&user, &1000, &1000);

        let deposit_cpu_used = env.budget().cpu_instruction_cost() - cpu_used - start_cpu;
        assert!(deposit_cpu_used < MAX_CPU, "AMM deposit CPU regression!");
    }

    #[test]
    fn benchmark_token_transfer() {
        let env = Env::default();
        env.mock_all_auths();

        let id = env.register(TokenContract, ());
        let client = TokenContractClient::new(&env, &id);
        let admin = Address::generate(&env);

        client.initialize(
            &admin,
            &7u32,
            &String::from_str(&env, "AnchorToken"),
            &String::from_str(&env, "ANCT"),
        );

        let user1 = Address::generate(&env);
        let user2 = Address::generate(&env);
        client.mint(&user1, &1, &1000);

        let start_cpu = env.budget().cpu_instruction_cost();
        let start_mem = env.budget().memory_bytes_cost();

        client.transfer(&user1, &user2, &1, &500);

        let cpu_used = env.budget().cpu_instruction_cost() - start_cpu;
        let mem_used = env.budget().memory_bytes_cost() - start_mem;

        assert!(cpu_used < MAX_CPU, "Token transfer CPU regression!");
        assert!(mem_used < MAX_MEM, "Token transfer MEM regression!");
    }

    #[test]
    fn benchmark_amm_swap() {
        let env = Env::default();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let user = Address::generate(&env);

        let token_a_contract = env.register_stellar_asset_contract_v2(admin.clone());
        let token_b_contract = env.register_stellar_asset_contract_v2(admin.clone());
        let token_a = token_a_contract.address();
        let token_b = token_b_contract.address();

        let token_a_client = StellarAssetClient::new(&env, &token_a);
        let token_b_client = StellarAssetClient::new(&env, &token_b);

        token_a_client.mint(&user, &1000);
        token_b_client.mint(&user, &1000);

        let amm_id = env.register(AMM, ());
        let amm_client = AMMClient::new(&env, &amm_id);
        amm_client.initialize(&admin, &token_a, &token_b);
        amm_client.deposit(&user, &1000, &1000);

        let start_cpu = env.budget().cpu_instruction_cost();
        let start_mem = env.budget().memory_bytes_cost();

        amm_client.swap(&user, &token_a, &100, &1);

        let cpu_used = env.budget().cpu_instruction_cost() - start_cpu;
        let mem_used = env.budget().memory_bytes_cost() - start_mem;

        assert!(cpu_used < 5_000_000, "AMM swap CPU regression!");
        assert!(mem_used < MAX_MEM, "AMM swap MEM regression!");
    }

    #[test]
    fn benchmark_staking_stake() {
        let env = Env::default();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let user = Address::generate(&env);

        let token_admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(token_admin.clone());
        let token = token_id.address();

        let token_sac = StellarAssetClient::new(&env, &token);
        token_sac.mint(&user, &1000);

        let stake_id = env.register(StakingContract, ());
        let stake_client = StakingContractClient::new(&env, &stake_id);
        stake_client.initialize(&admin, &token, &100i128, &500i128);

        let start_cpu = env.budget().cpu_instruction_cost();
        let start_mem = env.budget().memory_bytes_cost();

        stake_client.stake(&user, &500, &0);

        let cpu_used = env.budget().cpu_instruction_cost() - start_cpu;
        let mem_used = env.budget().memory_bytes_cost() - start_mem;

        assert!(cpu_used < 5_000_000, "Staking stake CPU regression!");
        assert!(mem_used < MAX_MEM, "Staking stake MEM regression!");
    }

    // ---------------------------------------------------------------------
    // Per-function footprint budgets (#1807)
    //
    // Each benchmark below makes one call to a critical entry point, reads
    // what that call used from Soroban's invocation meter, prints a
    // `BENCH_FOOTPRINT` line and fails if anything is over its budget. The
    // budgets are the regression thresholds; README.md lists them.
    // ---------------------------------------------------------------------

    /// Resources used by one top-level contract invocation.
    struct Footprint {
        cpu: i64,
        mem: i64,
        reads: u32,
        writes: u32,
        read_bytes: u32,
        write_bytes: u32,
    }

    /// Upper bounds for a `Footprint`; going over any of them fails CI.
    struct Budget {
        cpu: i64,
        mem: i64,
        reads: u32,
        writes: u32,
    }

    /// Ledger entry limits shared by every footprint benchmark.
    const MAX_READ_ENTRIES: u32 = 20;
    const MAX_WRITE_ENTRIES: u32 = 15;

    /// What the most recent top-level invocation on `env` used.
    fn last_footprint(env: &Env) -> Footprint {
        let r = env.cost_estimate().resources();
        Footprint {
            cpu: r.instructions,
            mem: r.mem_bytes,
            reads: r.disk_read_entries + r.memory_read_entries,
            writes: r.write_entries,
            read_bytes: r.disk_read_bytes,
            write_bytes: r.write_bytes,
        }
    }

    fn check_budget(name: &str, f: &Footprint, budget: &Budget) {
        std::println!(
            "BENCH_FOOTPRINT {name} cpu={} mem={} reads={} writes={} read_bytes={} write_bytes={}",
            f.cpu,
            f.mem,
            f.reads,
            f.writes,
            f.read_bytes,
            f.write_bytes
        );
        assert!(f.cpu <= budget.cpu, "{name}: cpu {} over budget {}", f.cpu, budget.cpu);
        assert!(f.mem <= budget.mem, "{name}: mem {} over budget {}", f.mem, budget.mem);
        assert!(
            f.reads <= budget.reads,
            "{name}: {} ledger reads over budget {}",
            f.reads,
            budget.reads
        );
        assert!(
            f.writes <= budget.writes,
            "{name}: {} ledger writes over budget {}",
            f.writes,
            budget.writes
        );
    }

    fn budget(cpu: i64) -> Budget {
        Budget {
            cpu,
            mem: MAX_MEM as i64,
            reads: MAX_READ_ENTRIES,
            writes: MAX_WRITE_ENTRIES,
        }
    }

    /// An initialized AMM pool and a user holding 2_000 of each pool token.
    fn amm_setup(env: &Env) -> (AMMClient<'static>, Address, Address) {
        let admin = Address::generate(env);
        let user = Address::generate(env);
        let token_a = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let token_b = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        StellarAssetClient::new(env, &token_a).mint(&user, &2_000);
        StellarAssetClient::new(env, &token_b).mint(&user, &2_000);

        let amm = AMMClient::new(env, &env.register(AMM, ()));
        amm.initialize(&admin, &token_a, &token_b);
        (amm, user, token_a)
    }

    /// A staking contract funded for rewards, with `user` holding 2_000
    /// of the staked token. The clock starts at 1.
    fn staking_setup(env: &Env) -> (StakingContractClient<'static>, Address) {
        let admin = Address::generate(env);
        let user = Address::generate(env);
        let token = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let token_client = StellarAssetClient::new(env, &token);
        token_client.mint(&user, &2_000);

        let staking_id = env.register(StakingContract, ());
        let staking = StakingContractClient::new(env, &staking_id);
        staking.initialize(&admin, &token, &10_000_000, &0);
        token_client.mint(&staking_id, &1_000_000);
        env.ledger().with_mut(|ledger| ledger.timestamp = 1);
        (staking, user)
    }

    #[test]
    fn benchmark_footprint_amm_deposit() {
        let env = Env::default();
        env.mock_all_auths();
        let (amm, user, _) = amm_setup(&env);

        amm.deposit(&user, &1_000, &1_000);
        check_budget("amm_deposit", &last_footprint(&env), &budget(10_000_000));
    }

    #[test]
    fn benchmark_footprint_amm_withdraw() {
        let env = Env::default();
        env.mock_all_auths();
        let (amm, user, _) = amm_setup(&env);
        let shares = amm.deposit(&user, &1_000, &1_000);

        amm.withdraw(&user, &(shares / 2));
        check_budget("amm_withdraw", &last_footprint(&env), &budget(10_000_000));
    }

    #[test]
    fn benchmark_footprint_amm_swap() {
        let env = Env::default();
        env.mock_all_auths();
        let (amm, user, token_a) = amm_setup(&env);
        amm.deposit(&user, &1_000, &1_000);

        amm.swap(&user, &token_a, &100, &1);
        check_budget("amm_swap", &last_footprint(&env), &budget(5_000_000));
    }

    #[test]
    fn benchmark_footprint_staking_stake() {
        let env = Env::default();
        env.mock_all_auths();
        let (staking, user) = staking_setup(&env);

        staking.stake(&user, &1_000, &0);
        check_budget("staking_stake", &last_footprint(&env), &budget(5_000_000));
    }

    #[test]
    fn benchmark_footprint_staking_claim() {
        let env = Env::default();
        env.mock_all_auths();
        let (staking, user) = staking_setup(&env);
        staking.stake(&user, &1_000, &0);
        env.ledger().with_mut(|ledger| ledger.timestamp += 1);

        staking.claim_rewards(&user);
        check_budget("staking_claim", &last_footprint(&env), &budget(5_000_000));
    }

    #[test]
    fn benchmark_footprint_governance_execute() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let creator = Address::generate(&env);
        let voter = Address::generate(&env);

        // Votes are checked against the voter's token balance (token id 1).
        let token_id = env.register(TokenContract, ());
        let token = TokenContractClient::new(&env, &token_id);
        token.initialize(
            &admin,
            &7u32,
            &String::from_str(&env, "Vote"),
            &String::from_str(&env, "VOTE"),
        );
        token.mint(&voter, &1, &10_000);

        let gov = GovernanceContractClient::new(&env, &env.register(GovernanceContract, ()));
        gov.initialize(&admin, &token_id);
        gov.allocate_credits(&admin, &voter, &10_000);
        gov.set_min_quorum_bps(&admin, &100);
        let proposal_id = gov.create_proposal(
            &creator,
            &String::from_str(&env, "Benchmark"),
            &String::from_str(&env, "Governance execute benchmark"),
            &86_400,
        );
        gov.vote(&voter, &proposal_id, &true, &100);
        env.ledger().with_mut(|ledger| ledger.timestamp += 86_401);

        gov.execute_proposal(&admin, &proposal_id);
        check_budget(
            "governance_execute",
            &last_footprint(&env),
            &budget(5_000_000),
        );
    }
}
