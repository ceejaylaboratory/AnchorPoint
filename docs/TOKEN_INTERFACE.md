# Token Interface Compatibility

How the token contracts in this repository compare with the standard Soroban
token interface,
[SEP-41](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0041.md),
and which of their behaviors are non-standard. Read this before pointing a
wallet, DEX, indexer or other SEP-41 client at one of them.

| Contract | Crate | Shape | Drop-in SEP-41 token? |
| --- | --- | --- | --- |
| Multi-asset token | `sep41-token` (`src/token`) | Many token IDs in one contract | No: every balance call takes a `token_id` |
| Wrapped XLM | `xlm_wrapper` (`contracts/xlm_wrapper`) | One fungible token | Partly: see the differences below |

## `sep41-token`

Despite the crate name, this contract holds several fungible tokens, one per
`token_id: u64`, in the style of ERC-1155. Every balance, allowance and
transfer function takes a `token_id`, so SEP-41 clients can't call it without
an adapter.

### Function mapping

| SEP-41 | `sep41-token` | Notes |
| --- | --- | --- |
| `decimals() -> u32` | `decimals() -> u32` | One value for every token ID. Returns `7` before `initialize`. |
| `name() -> String` | `name() -> String` | Fails with `NotInitialized` (5) before `initialize`. |
| `symbol() -> String` | `symbol() -> String` | Fails with `NotInitialized` (5) before `initialize`. |
| `balance(id)` | `balance_of(owner, token_id)` | Different name and an extra argument. `0` for unknown holders or token IDs. |
| `allowance(from, spender)` | `allowance(owner, spender, token_id)` | `0` once the allowance has expired. |
| `approve(from, spender, amount, expiration_ledger)` | `approve(owner, spender, token_id, amount, expiration_ledger)` | Replaces the allowance; it does not add to it. `amount` of `0` deletes it. |
| `transfer(from, to, amount)` | `transfer(from, to, token_id, amount)` | |
| `transfer_from(spender, from, to, amount)` | `transfer_from(spender, from, to, token_id, amount)` | Operators skip the allowance check (see below). |
| `burn(from, amount)` | `burn(from, token_id, amount)` | |
| `burn_from(spender, from, amount)` | — | Not implemented. |

Extra functions: `initialize`, `mint` (admin), `batch_transfer`,
`set_approval_for_all` / `is_approved_for_all`, `permit` / `permit_nonce`,
`purge_expired_allowance`, `allowance_expiration`, `set_token_metadata` /
`get_token_metadata`, `pause` / `unpause` / `is_paused`, `get_past_balance`
and `total_supply(token_id)`.

### Balance and allowance semantics

These are covered by the `interface_compliance` tests in `src/token/lib.rs`:

- Metadata returns exactly what `initialize` was given.
- Balances and allowances are kept separately for each token ID.
- `transfer` rejects `0` and negative amounts (`InvalidAmount`, 6) and amounts
  above the balance (`InsufficientBalance`, 7). Moving the whole balance leaves
  `0`; a transfer to yourself leaves the balance unchanged.
- `approve` overwrites the previous allowance and rejects negative amounts.
  A non-zero allowance must not already be expired (`ExpirationInPast`, 9).
- `transfer_from` spends the allowance by exactly the amount moved. If the
  transfer fails, for example because the balance is too low, the allowance
  is left unchanged.
- `burn` above the balance fails and leaves the balance and supply unchanged.

All error codes are listed in the [Contract Error Registry](CONTRACT_ERRORS.md).

### Non-standard behavior

- **Operator approvals.** An address approved with `set_approval_for_all` can
  call `transfer_from` for any token ID and any amount. It neither needs nor
  spends an allowance, and the approval never expires.
- **Pause.** While paused, `mint`, `transfer`, `transfer_from`,
  `batch_transfer` and `burn` fail with `ContractPaused` (3). `approve` still
  works.
- **Decimals before initialization.** `decimals()` returns `7` instead of
  failing.
- **Events.** Topics and data don't follow SEP-41. `transfer` publishes topics
  `("transfer", token_id)` with data `(from, to, amount)`. `approve` publishes
  `("approve", token_id)` with data
  `(owner, spender, amount, expiration_ledger)`. `transfer_from` also publishes
  an extra `("xfer_from", token_id)` event. Indexers must decode these shapes
  themselves.

## `xlm_wrapper`

A single wrapped-XLM token, minted 1:1 against deposited native XLM. Its
transfer functions have the SEP-41 signatures, but allowances work
differently.

| SEP-41 | `xlm_wrapper` | Notes |
| --- | --- | --- |
| `decimals()` | `decimals()` | Always `7`, set by `initialize`. |
| `name()` / `symbol()` | `name()` / `symbol()` | Trap before `initialize`. |
| `balance(id)` | `balance(owner)` | Alias of `balance_of(owner)`. |
| `allowance(from, spender)` | `allowance(owner, spender)` | Allowances never expire. |
| `approve(from, spender, amount, expiration_ledger)` | `approve(owner, spender, amount)` | **No `expiration_ledger` argument**, so SEP-41 clients sending four arguments fail. |
| `transfer(from, to, amount)` | `transfer(from, to, amount)` | Same signature. |
| `transfer_from(spender, from, to, amount)` | `transfer_from(spender, from, to, amount)` | Same signature. Operators skip the allowance. |
| `burn(from, amount)` | `burn(from, amount)` | Same signature. |
| `burn_from(spender, from, amount)` | — | Not implemented. |

Non-standard behavior:

- Allowances have no expiry and are kept until changed. `increase_allowance`
  and `decrease_allowance` are available as well as `approve`.
- `set_approval_for_all` operators can move any amount without an allowance.
- Failures use plain panics with messages (for example `"insufficient
  balance"`), not typed error codes.
- `transfer` publishes topics `("transfer", from, to)` with the amount as
  data, which matches SEP-41. `approve` publishes topics
  `("approve", owner, spender)` with only the amount (no expiration ledger),
  and `transfer_from` publishes an extra `("xfer_from", spender)` event.

## Integrating

- Use `xlm_wrapper` where a single SEP-41-style token is needed, and remember
  that `approve` takes three arguments.
- Wrap `sep41-token` in an adapter that fixes one `token_id` if a SEP-41
  client needs to use it.
- Don't assume an allowance limits what an approved operator can move, in
  either contract.
