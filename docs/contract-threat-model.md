# Contract Threat Model and Review Checklist

The shared security baseline for the Soroban contracts in this repository
(`src/*` and `contracts/*`). Use it when you design a contract change, and
work through the [review checklist](#review-checklist) in every pull request
that touches contract code. The pull request template links here.

Related: [Key Management](KEY_MANAGEMENT.md) for admin keys,
[Upgradeable Pattern Guide](UPGRADEABLE_PATTERN_GUIDE.md) for upgrades,
[Security Audit](security-audit.md), and `SECURITY.md` for private
vulnerability reports.

## 1. Assets

What an attacker wants to take, freeze or corrupt.

| Asset | Where it lives |
| --- | --- |
| Token balances and allowances | `sep41-token`, `xlm_wrapper`, SAC tokens held by pools and vaults |
| Pooled liquidity and LP shares | `amm`, `contracts/swap`, `yield_farming` |
| Staked funds and accrued rewards | `staking`, `contracts/liquid_staking`, `revenue_distributor` |
| Escrowed funds | `escrow_multisig`, `escrow_timelock`, `bridge` |
| Flash-loan liquidity | `flash_loan` |
| Collateral and debt positions | `liquidation` |
| Price data | `oracle_consumer`, `oracle_medianizer` |
| Admin roles, upgrade rights and pause state | `upgradeable`, `security_registry`, every contract's `Admin` key |
| Contract code and storage layout | Wasm hashes, `StorageVersion` / schema version |

## 2. Actors

| Actor | Trust | Can do |
| --- | --- | --- |
| End user | Untrusted | Call any public function with any arguments, sign for their own address |
| Admin / multisig admins | Trusted, but keys can leak | Configure, pause, upgrade, mint where allowed |
| Operator / keeper / relayer | Partly trusted | Submit oracle prices, bridge messages, sweeps, liquidations |
| Oracle source | Partly trusted | Report prices; one source can be wrong or malicious |
| Other contracts | Untrusted unless allow-listed | Be called by ours, call back into ours |
| Validators / network | Trusted for consensus | Order transactions within a ledger; set ledger time |
| Front-runner / MEV searcher | Untrusted | See pending transactions and submit their own first |

## 3. Trust boundaries

1. **Caller → contract.** Every argument and every `Address` is
   attacker-controlled until `require_auth` has run for the address whose
   assets or rights are used.
2. **Contract → token / external contract.** A cross-contract call can fail,
   panic or call back in (re-entrancy). Token contracts may not be the SAC.
3. **Oracle → contract.** Prices can be stale, manipulated within one ledger,
   or reported by a single compromised source.
4. **Admin → contract.** Admin functions are the highest-value target; a leaked
   admin key is a full compromise of what that admin controls.
5. **Old code → new code (upgrade).** New Wasm runs against the old storage
   layout.
6. **Relayer → bridge.** Off-chain messages enter the chain through the
   relayer; replay and forgery are the risks.

## 4. Attacks

| Category | Attack | Typical impact |
| --- | --- | --- |
| Authorization | Missing or wrong `require_auth`; authorizing a caller-supplied address instead of the stored admin; replaying a signed payload | Theft, privilege escalation |
| Initialization | Calling `initialize` before the deployer does (deploy and init are separate transactions) | Attacker becomes admin |
| Oracle | Stale price, single-source price, flash-loan-moved spot price used for liquidation or minting | Bad liquidations, under-collateralized debt |
| Upgrade | Unauthorized upgrade, upgrade to unaudited Wasm, schema mismatch corrupting state, upgrade while paused | Total loss, bricked contract |
| Re-entrancy | Token or callback re-enters before state is updated (flash-loan callback, AMM swap hooks) | Double spend, broken invariants |
| Arithmetic | Overflow/underflow, rounding in favour of the user, division by zero, negative amounts | Minting value, draining pools |
| Allowances | Approve-overwrite race, negative or overflowing allowance | Spending more than intended |
| Economic | Sandwiching swaps without slippage or deadline bounds; first-depositor share inflation | Value extraction |
| Denial of service | Unbounded loops over user-controlled lists, storage growth, archived entries (TTL), a griefer keeping a contract paused | Frozen funds, unusable contract |
| Bridge | Replayed or forged messages, accounting mismatch between chains | Unbacked minting |

## 5. High-risk contracts and their mitigations

| Contract | Main risks | Mitigations in the code | What reviewers check |
| --- | --- | --- | --- |
| `upgradeable` | Unauthorized upgrade, schema corruption | 5-admin list; `propose_upgrade` + 3-of-5 `approve_upgrade`; deprecated single-call `upgrade` panics; schema-version check before swapping Wasm; refuses while the security registry is paused | Admin-set changes (`replace_admin`) and every new entry point keep the multi-party rule |
| `security_registry` | Griefing pause, admin takeover | Two-step admin transfer (`propose_admin` / `accept_admin`); admin-only pause flags | Who can pause and unpause; how contracts read the flags |
| `amm` | Re-entrancy, sandwiching, share inflation | `ReentrancyGuard` on value-moving calls; `min_amount_out` and deadline (`SlippageExceeded`, `DeadlineExpired`); checked math; pool pause | Rounding direction on deposit/withdraw; first-deposit handling |
| `contracts/swap` | Price/tick math, sandwiching | Checked math throughout; slippage and deadline errors; tick and sqrt-price validation (`SwapError`) | New math paths use checked ops and have boundary tests |
| `flash_loan` | Unrepaid loans, re-entrant callbacks | Checked fee and repayment computation; a lock held across the borrower callback; contract balance checked against the required repayment after the callback; pause via the security registry | Balance is measured after the callback, on the right token |
| `liquidation` | Stale or manipulated prices | `OraclePriceStale` check; `VaultHealthy` refuses healthy vaults; checked math | Price source and freshness for every liquidation path |
| `oracle_consumer` / `oracle_medianizer` | Stale data, single bad source | `MaxPriceAge` / `MaxStaleness`; TWAP needs ≥2 observations; median over a minimum number of sources; heartbeat and deviation thresholds | Minimum sources and staleness limits for each asset |
| `xlm_wrapper`, `sep41-token` | Peg break, allowance abuse | 1:1 deposit/withdraw; minimum-reserve check on deposit; owner/spender `require_auth`; checked allowance increase; pause | Supply equals locked XLM; allowance semantics in `contracts/xlm_wrapper/README.md` |
| `staking`, `liquid_staking`, `revenue_distributor` | Reward overflow, draining the reward pool | Typed overflow errors (`CalculationOverflow`, `RptOverflow`); pause; deposit caps | Reward rate × time bounds; early-withdraw penalties |
| `escrow_multisig`, `escrow_timelock` | Early release, wrong signer | Signature threshold; `unlock_time` must be in the future; party `require_auth` | Every release path checks both the threshold and time |
| `bridge` | Replay, forged messages | Relayer `require_auth`; replay window; collateral ratio; pause and emergency mode | Message uniqueness key and source accounting |
| `governance` | Vote buying, flash-loan votes, rushed execution | Quadratic voting with credits; vote weight checked against a past token balance snapshot; voting deadline; minimum quorum; timelock bounds | Snapshot ledger is fixed at proposal creation |

## Review checklist

Copy the sections that apply into the pull request description and tick them.

### Authorization
- [ ] Every function that moves value or changes configuration calls
      `require_auth` on the address whose assets or role it uses.
- [ ] Admin checks compare against the **stored** admin, not an argument.
- [ ] `initialize` can only run once, and the deploy script initializes in the
      next transaction.
- [ ] Signed payloads (permits, relayed messages) bind the contract, function,
      arguments, a nonce and an expiry.

### Oracles
- [ ] Every price read checks freshness (`MaxPriceAge` / heartbeat).
- [ ] Prices that decide liquidations or minting come from a median or TWAP,
      not a single spot read.
- [ ] Behavior when the oracle is unavailable is a safe failure, not a stale
      fallback.

### Upgrades
- [ ] Upgrades go through the multi-party flow; no new single-key upgrade path.
- [ ] Storage changes bump the schema version and ship a migration.
- [ ] The rollback plan (the previous Wasm hash and how to restore it) is written down.

### Re-entrancy
- [ ] State is updated before external calls (checks, effects, interactions).
- [ ] Value-moving functions that call untrusted contracts use the
      `ReentrancyGuard`.

### Arithmetic
- [ ] All arithmetic on amounts, shares, rewards and time uses `checked_*`.
      Release builds set `overflow-checks = false`, so plain `+`/`-`/`*` wrap.
- [ ] Negative and zero amounts are rejected where they make no sense.
- [ ] Rounding favours the protocol, and division by zero is impossible.
- [ ] Boundary values (0, 1, `i128::MAX`) have tests.

### Denial of service
- [ ] No loop is bounded only by user-controlled input; batch sizes are capped.
- [ ] Storage per user is bounded, and TTLs are extended for entries the
      contract must keep.
- [ ] Pause cannot be triggered or held by an unprivileged party.

### General
- [ ] Errors are typed contract errors (`#[contracterror]`), not plain
      panics.
- [ ] Events are emitted for every state change an indexer needs.
- [ ] Tests cover the failure paths, not only the happy path.
