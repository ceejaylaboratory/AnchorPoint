# Soroban Gas Benchmarks

Run the benchmark tests with:

```sh
cargo test -p soroban-gas-benchmarks benchmark_ -- --nocapture
```

Rust CI runs this command on pull requests and retains the printed measurements in the job log. Measurements use Soroban's CPU-instruction and memory-byte budget counters; they are useful for comparing runs on the same SDK/toolchain, not as wall-clock timings.

| Benchmark | Workload | Correctness result | Measurements |
| --- | --- | --- | --- |
| `stake_and_claim_n_epochs` | One initial stake, then a top-up and claim in each of 1, 10, and 100 ledger epochs | All claims complete successfully | CPU and memory deltas printed for each epoch count |
| `snapshot_weight_1000_stakers` | 1,000 stakers with 100 units each; query all balances at the closed epoch | Snapshot weight is 100,000 | CPU and memory deltas printed for the full query |

Each output line includes the workload parameters and the measured `cpu` and `mem` deltas. Keep the CI log with the pull request when evaluating changes to checkpoint or claim costs; compare measurements from equivalent runner and SDK versions.

## Footprint budgets

The `benchmark_footprint_*` tests make one call to each critical entry point and read what that call used from Soroban's invocation meter (`env.cost_estimate().resources()`). Each prints one line:

```text
BENCH_FOOTPRINT amm_swap cpu=<instructions> mem=<bytes> reads=<entries> writes=<entries> read_bytes=<bytes> write_bytes=<bytes>
```

`reads` counts ledger entries read without being modified and `writes` counts entries written. The test fails, and so does Rust CI, as soon as any value goes over its budget:

| Benchmark | Call measured | CPU instructions | Memory bytes | Ledger reads | Ledger writes |
| --- | --- | --- | --- | --- | --- |
| `benchmark_footprint_amm_deposit` | `AMM::deposit` of 1,000 + 1,000 into an empty pool | 10,000,000 | 10,000,000 | 20 | 15 |
| `benchmark_footprint_amm_withdraw` | `AMM::withdraw` of half the shares | 10,000,000 | 10,000,000 | 20 | 15 |
| `benchmark_footprint_amm_swap` | `AMM::swap` of 100 into a 1,000 / 1,000 pool | 5,000,000 | 10,000,000 | 20 | 15 |
| `benchmark_footprint_staking_stake` | `StakingContract::stake` of 1,000 | 5,000,000 | 10,000,000 | 20 | 15 |
| `benchmark_footprint_staking_claim` | `StakingContract::claim_rewards` one second after staking | 5,000,000 | 10,000,000 | 20 | 15 |
| `benchmark_footprint_governance_execute` | `GovernanceContract::execute_proposal` of a passed proposal | 5,000,000 | 10,000,000 | 20 | 15 |

These budgets are the regression thresholds. The CPU budgets for swap and stake match the existing `benchmark_amm_swap` and `benchmark_staking_stake` limits; the others leave room for the token transfers and storage writes each call makes. The ledger entry limits sit well below the network's per-transaction limits.

The numbers printed in a CI run are the baseline for that commit. When a change is expected to cost more, include the before and after `BENCH_FOOTPRINT` lines in the pull request, and raise the budget in `src/lib.rs` and in this table in the same change.

Contracts are registered natively in these tests, not as Wasm, so VM instantiation and Wasm reads aren't included. Use the numbers to compare runs, and use RPC simulation for exact on-chain fees.
