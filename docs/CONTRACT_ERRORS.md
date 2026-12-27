# Contract Error Registry

Every typed error code a Soroban contract in this repository can fail with.
Clients, indexers and the backend should match on these codes instead of on
error messages.

## How errors reach clients

Each contract declares a `#[contracterror]` enum with `#[repr(u32)]` codes.
A contract function fails with one of them in one of two ways:

- it returns `Err(Error::X)` from a function whose return type is `Result`, or
- it calls `panic_with_error!(&env, Error::X)`.

Either way the transaction fails with `Error(Contract, #<code>)`, for example
`Error(Contract, #7)`. In Rust tests, the generated `try_<fn>` client method
returns `Err(Ok(Error::X.into()))`, or `Err(Ok(Error::X))` for functions that
return `Result`, and `#[should_panic]` tests see
`HostError: Error(Contract, #<code>)`.

Codes are only unique within one contract: code `3` means different things in
different contracts. Key them by contract and code.

A plain `panic!`, `assert!`, `unwrap()` or `expect()` has no code. The caller
only sees a generic VM trap, so it can't tell what went wrong.

## Rules for contributors

- Fail with the contract's error enum for anything a caller can cause: bad
  input, missing initialization, insufficient balance or allowance, paused
  state, expired deadlines, arithmetic overflow. Keep `panic!`/`unwrap()` for
  invariants that cannot fail.
- Append new variants with the next free number. Never renumber, reuse or
  remove a code once it has been released; clients depend on them.
- Give every variant a `///` doc comment saying when it is raised.
- Assert the code in tests, not just that the call failed.
- Update this file in the same pull request as the enum.

## Registry

Root workspace crates live under `src/`; the `contracts/` workspace has its
own crates (two crate names, `governance` and `staking`, exist in both).

### `sep41-token` — `ContractError`

Source: [`src/token/lib.rs`](../src/token/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `VectorLengthMismatch` | `token_ids` and `amounts` vectors have different lengths. |
| 2 | `BatchTooLarge` | The batch exceeds the maximum allowed size (100 transfers). |
| 3 | `ContractPaused` | The contract is paused; sensitive operations are blocked. |
| 4 | `AlreadyInitialized` | `initialize` was called on an already initialized contract. |
| 5 | `NotInitialized` | The contract has not been initialized (no admin, name or symbol). |
| 6 | `InvalidAmount` | The amount is zero or negative where a positive amount is required, or negative where zero is allowed. |
| 7 | `InsufficientBalance` | The holder's balance is lower than the amount. |
| 8 | `InsufficientAllowance` | The spender's live allowance is lower than the amount. |
| 9 | `ExpirationInPast` | A non-zero approval was given an `expiration_ledger` already in the past. |
| 10 | `PermitExpired` | The permit's `deadline` timestamp has passed. |
| 11 | `InvalidNonce` | The permit's `nonce` is not the owner's current nonce. |
| 12 | `Overflow` | A balance or total supply would overflow `i128`. |

### `anchorpoint-amm` — `ContractError`

Source: [`src/amm/lib.rs`](../src/amm/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `SlippageExceeded` | The calculated output amount is below the caller's minimum threshold. |
| 2 | `InsufficientShares` | The caller does not hold enough LP shares to satisfy the withdrawal. |
| 3 | `PoolPaused` | The pool is paused and cannot process value-moving operations. |
| 4 | `Unauthorized` | The caller is not the pool administrator. |
| 5 | `InvalidAmount` | A user-supplied amount was zero or negative. |
| 6 | `DeadlineExpired` | The supplied deadline has already passed. |

### `anchorpoint-batch-executor` — `BatchError`

Source: [`src/batch/lib.rs`](../src/batch/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `UnsupportedOperation` | The operation cannot be estimated or executed by this contract. |
| 2 | `InvalidBatchSize` | The batch has no operations or more than `MAX_ESTIMATE_OPS`. |

### `flash-loan-provider` — `ContractError`

Source: [`src/flash_loan/lib.rs`](../src/flash_loan/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `ContractPaused` | The contract (or the global security registry) is paused. |

### `governance` — `ContractError`

Source: [`src/governance/lib.rs`](../src/governance/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `InvalidTimelockDuration` |  |
| 2 | `QuorumNotMet` | Total participation is below the minimum quorum. |
| 3 | `InvalidQuorum` | `min_quorum_bps` must be in `1..=10_000`. |

### `liquidation` — `ContractError`

Source: [`src/liquidation/src/lib.rs`](../src/liquidation/src/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `VaultHealthy` |  |
| 2 | `OraclePriceStale` |  |

### `anchorpoint-oracle-consumer` — `Error`

Source: [`src/oracle_consumer/lib.rs`](../src/oracle_consumer/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `StalePriceFeed` | The price data returned by the oracle is older than the configured `MaxPriceAge` threshold and must not be used. |
| 2 | `OraclePriceStale` | The price data returned by the oracle is older than the configured `MaxStaleness` threshold and must not be used. |
| 3 | `InsufficientObservations` | Fewer than 2 ledger-sequence observations are stored; TWAP cannot be calculated without at least two data points. |

### `staking` — `Error`

Source: [`src/staking/lib.rs`](../src/staking/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `CalculationOverflow` |  |
| 2 | `ContractPaused` |  |

### `anchorpoint` — `Error`

Source: [`contracts/anchorpoint/src/lib.rs`](../contracts/anchorpoint/src/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `Unauthorized` | Caller is not the authorised admin. |
| 2 | `AlreadyInitialized` | Contract has already been initialised. |
| 3 | `InvalidAmount` | The supplied amount is zero or negative. |
| 4 | `InsufficientBalance` | The caller's balance is too low for the requested operation. |
| 5 | `InsufficientAllowance` | The caller's allowance is too low for the requested operation. |
| 6 | `SupplyCapExceeded` | The deposit would push total supply past the configured cap. |
| 7 | `ContractPaused` | The requested operation is blocked while the contract is paused. |
| 8 | `NotInitialized` | A required storage entry was not found. |
| 9 | `BatchTooLarge` | The provided batch exceeds the maximum allowed size. |
| 10 | `EmptyBatch` | The provided batch is empty. |
| 11 | `BalanceNotFound` | The claimable balance has already been claimed or clawed back. |
| 12 | `BalanceExpired` | The claimable balance has expired and can no longer be claimed. |
| 13 | `BalanceNotExpired` | The claimable balance has not yet expired and cannot be clawed back. |
| 14 | `ArithmeticOverflow` | Arithmetic overflow or underflow occurred. |

### `anchorpoint` — `RateLimitError`

Source: [`contracts/anchorpoint/src/rate_limit.rs`](../contracts/anchorpoint/src/rate_limit.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `CooldownNotElapsed` | The cooldown period has not yet elapsed for this action. |
| 2 | `InvalidCooldown` | An invalid cooldown duration (e.g., zero) was configured. |
| 3 | `TimestampOverflow` | Timestamp math overflowed. |

### `governance` — `GovernanceError`

Source: [`contracts/governance/src/lib.rs`](../contracts/governance/src/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `QuorumNotReached` |  |
| 2 | `VotingClosed` |  |
| 3 | `AlreadyVoted` |  |
| 4 | `InvalidPhase` |  |
| 5 | `InsufficientSignatures` |  |
| 6 | `UnauthorizedSigner` |  |
| 7 | `DuplicateSigner` |  |
| 8 | `TimelockNotExpired` |  |
| 9 | `InvalidTimelockDelay` |  |
| 10 | `CyclicalDelegation` |  |
| 11 | `SelfDelegation` |  |

### `liquid_staking` — `Error`

Source: [`contracts/liquid_staking/src/lib.rs`](../contracts/liquid_staking/src/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `AlreadyInitialized` |  |
| 2 | `AmountNotPositive` |  |
| 3 | `RptOverflow` |  |
| 4 | `ContractPaused` |  |
| 5 | `LockTimeOverflow` |  |
| 6 | `NotTokenOwner` |  |
| 7 | `StakeLocked` |  |
| 8 | `NoStakeFound` |  |
| 9 | `TotalStakedUnderflow` |  |
| 10 | `TotalStakedOverflow` |  |
| 11 | `RewardsOverflow` |  |
| 12 | `AdminNotFound` |  |
| 13 | `OnlyAdmin` |  |
| 14 | `MetadataUriTooLong` |  |

### `random-gen` — `Error`

Source: [`contracts/random_gen/src/lib.rs`](../contracts/random_gen/src/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `AlreadyInitialized` |  |
| 2 | `InvalidMinCommits` |  |
| 3 | `NotInCommitPhase` |  |
| 4 | `NotInRevealPhase` |  |
| 5 | `AlreadyCommitted` |  |
| 6 | `ParticipantLimitReached` |  |
| 7 | `NoCommitment` |  |
| 8 | `HashMismatch` |  |
| 9 | `AlreadyRevealed` |  |
| 10 | `NotEnoughReveals` |  |

### `revenue-distributor` — `Error`

Source: [`contracts/revenue_distributor/src/lib.rs`](../contracts/revenue_distributor/src/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `DepositCapExceeded` | Incoming deposit would push the pool total over the configured cap. |
| 2 | `UnauthorizedSweep` | Caller is neither the admin nor a registered sweep operator. |

### `staking` — `Error`

Source: [`contracts/staking/src/lib.rs`](../contracts/staking/src/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `CalculationOverflow` |  |
| 2 | `InvalidAmount` |  |
| 3 | `InsufficientStake` |  |
| 4 | `ArithmeticOverflow` |  |
| 5 | `Unauthorized` |  |
| 6 | `ContractPaused` |  |
| 7 | `ContractNotPaused` |  |
| 8 | `NotWhitelisted` |  |
| 9 | `AlreadyInitialized` |  |

### `swap` — `SwapError`

Source: [`contracts/swap/src/lib.rs`](../contracts/swap/src/lib.rs)

| Code | Name | Meaning |
| --- | --- | --- |
| 1 | `SlippageExceeded` |  |
| 2 | `InvariantViolation` |  |
| 3 | `DeadlineExpired` |  |
| 4 | `InvalidAmount` |  |
| 5 | `ArithmeticOverflow` |  |
| 6 | `ZeroLiquidity` |  |
| 7 | `InsufficientLiquidity` |  |
| 8 | `InvalidTickRange` |  |
| 9 | `InvalidPriceLimit` |  |
| 10 | `InvalidToken` |  |
| 11 | `InvalidSqrtPrice` |  |
| 12 | `TickNotInitialized` |  |
| 13 | `PositionNotFound` |  |
| 14 | `AlreadyInitialized` |  |
| 15 | `NotInitialized` |  |
| 16 | `InvalidFeeRate` |  |
| 17 | `ReferrerAlreadySet` |  |
| 18 | `SelfReferral` |  |
| 19 | `TokenDecimalMismatch` |  |
| 20 | `TickAlreadyInitialized` |  |
| 21 | `InvalidTickSpacing` |  |
| 22 | `SqrtPriceMismatch` |  |
| 23 | `InsufficientPositionLiquidity` |  |
