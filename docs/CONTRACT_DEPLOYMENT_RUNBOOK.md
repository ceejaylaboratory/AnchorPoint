# Contract Deployment, Upgrade and Admin Runbook

How to build, test, deploy, initialize, upgrade and roll back the AnchorPoint
Soroban contracts, and how to handle the admin keys that control them. Read
[Key Management](KEY_MANAGEMENT.md) and the
[Upgradeable Pattern Guide](UPGRADEABLE_PATTERN_GUIDE.md) before running any
of this against mainnet.

> **Security warnings**
>
> - Never paste a secret key (`S...`) into a command line, a script or a CI
>   log. Store it with `stellar keys` (or `--secure-store`) and refer to it by
>   name.
> - Every contract here is set up by an `initialize` call **after** it is
>   deployed. Until that call lands, anyone can call `initialize` and make
>   themselves admin. Initialize straight after deploying, then read the admin
>   back and confirm it before announcing the contract ID.
> - Mainnet admin authority must not sit on one hot key. Use the multisig
>   `upgradeable` contract or a multisig Stellar account as the admin.
> - Run every step on testnet first, using the same WASM file and the same
>   arguments you will use on mainnet.

## 1. Toolchain

| Tool | Version used here | Check |
| --- | --- | --- |
| Rust | stable (CI uses `dtolnay/rust-toolchain@stable`) | `rustc --version` |
| WASM target | `wasm32v1-none` | `rustup target add wasm32v1-none` |
| Stellar CLI | 22 or newer (commands below checked against 28.0.0) | `stellar --version` |
| `wasm-opt` (binaryen) | optional, used by `tools/optimize-wasm.sh` | `wasm-opt --version` |

`scripts/deploy-soroban-testnet.sh` still calls the old `soroban` binary. The
`stellar` CLI replaces it; the commands in this runbook use `stellar`.

There are two Cargo workspaces:

| Workspace | Manifest | Crates |
| --- | --- | --- |
| Root | `Cargo.toml` | `src/*` (e.g. `sep41-token`, `upgradeable`, `staking`, `governance`, `amm`) |
| Contracts | `contracts/Cargo.toml` | `contracts/*` (e.g. `swap`, `yield`, `xlm_wrapper`, `registry`) |

## 2. Build

```bash
# Root workspace (what Rust CI builds)
cargo build --target wasm32v1-none --release

# Contracts workspace
cargo build --manifest-path contracts/Cargo.toml --target wasm32v1-none --release

# One crate only
stellar contract build --manifest-path Cargo.toml --package sep41-token
```

WASM files land in `target/wasm32v1-none/release/<crate_name>.wasm` (hyphens
become underscores, e.g. `sep41_token.wasm`), or under `contracts/target/...`
for the contracts workspace.

Optimize and check sizes the same way CI does:

```bash
./tools/optimize-wasm.sh target/wasm32v1-none/release
```

Record the SHA-256 of every WASM you plan to deploy. It is the `wasm_hash` you
will see on-chain:

```bash
sha256sum target/wasm32v1-none/release/sep41_token.wasm
```

## 3. Test

Run the same tests CI runs before every deployment:

```bash
cargo test -p sep41-token
cargo test -p upgradeable
cargo test -p anchorpoint-utils -p anchorpoint-security-registry -p event-hub --all-features
cargo test -p soroban-gas-benchmarks benchmark_ -- --nocapture
cargo test --manifest-path contracts/Cargo.toml
```

Do not deploy a build whose tests are failing or whose WASM differs from the
one you tested.

## 4. Network and identities

```bash
# Networks ship with the CLI; list them
stellar network ls

# Deployer identity (testnet: funded by Friendbot)
stellar keys generate deployer --network testnet --fund
stellar keys address deployer

# Mainnet: keep the key in the OS secure store instead of a plain file
stellar keys generate mainnet-deployer --secure-store
```

| Network | `--network` | RPC | Passphrase |
| --- | --- | --- | --- |
| Testnet | `testnet` | `https://soroban-testnet.stellar.org` | `Test SDF Network ; September 2015` |
| Mainnet | `mainnet` | your RPC provider | `Public Global Stellar Network ; September 2015` |

For a custom RPC, pass `--rpc-url` and `--network-passphrase` instead of
`--network`.

Use separate keys for the deployer, each contract admin and each environment.
The deployer only pays fees; it should not end up as admin of anything on
mainnet.

## 5. Deploy

Uploading and deploying in two steps lets you check the hash before any
contract instance exists:

```bash
# 1. Upload the code; prints the wasm hash
stellar contract upload \
  --wasm target/wasm32v1-none/release/sep41_token.wasm \
  --source-account deployer --network testnet

# 2. Create an instance from that hash; prints the contract ID (C...)
stellar contract deploy \
  --wasm-hash <WASM_HASH> \
  --source-account deployer --network testnet \
  --alias sep41-token
```

Check that the printed hash matches the `sha256sum` from step 2. `--alias`
saves the contract ID locally so later commands can use `--id sep41-token`.

## 6. Initialize

Call `initialize` in the very next transaction. Arguments follow `--` and use
the function's parameter names:

```bash
# sep41-token: initialize(admin, decimals, name, symbol)
stellar contract invoke --id sep41-token \
  --source-account token-admin --network testnet \
  -- initialize \
  --admin "$(stellar keys address token-admin)" \
  --decimals 7 --name "AnchorToken" --symbol "ANCT"

# upgradeable: initialize(admin_list) — exactly 5 admins
stellar contract invoke --id upgradeable \
  --source-account deployer --network testnet \
  -- initialize \
  --admin_list '["GADMIN1...","GADMIN2...","GADMIN3...","GADMIN4...","GADMIN5..."]'
```

Print any contract's function names and arguments with:

```bash
stellar contract info interface --contract-id <CONTRACT_ID> --network testnet
```

Then confirm the result with read-only calls:

```bash
stellar contract invoke --id sep41-token --source-account deployer --network testnet -- name
stellar contract invoke --id upgradeable --source-account deployer --network testnet -- get_admin_list
stellar contract invoke --id upgradeable --source-account deployer --network testnet -- version
```

Record the network, contract ID, WASM hash, git commit and admin addresses in
the deployment record (`deployed-contracts.json` or your release notes).

## 7. Admin keys and multisig

- **Single-admin contracts** (`sep41-token`, `staking`, `governance`, `amm`,
  ...) take one `admin` address. On mainnet, make that address a multisig
  Stellar account (for example 3 of 5 signers, master key weight 0), not an
  individual's key.
- **`upgradeable`** holds a list of exactly 5 admins. An upgrade needs 3 of
  the 5 to approve.

To collect signatures from several people for one transaction, build it
without sending, pass the XDR around, then submit:

```bash
stellar contract invoke --id sep41-token \
  --source-account <MULTISIG_ACCOUNT> --network mainnet --build-only \
  -- pause > pause.xdr

stellar tx sign --sign-with-key signer-1 --network mainnet < pause.xdr > pause.signed-1.xdr
stellar tx sign --sign-with-key signer-2 --network mainnet < pause.signed-1.xdr > pause.signed-2.xdr
stellar tx send --network mainnet < pause.signed-2.xdr
```

Prefer `--sign-with-ledger` on signer machines that have a hardware wallet.

To replace an admin of `upgradeable` (for staff changes or a suspected
compromise), call `replace_admin --proposer <ADMIN> --old_admin <OLD>
--new_admin <NEW>`. A single admin's signature makes this change immediately,
so protect each of the 5 admin keys as if it controlled the whole set.

## 8. Upgrade

Soroban upgrades keep the contract ID and its storage and swap the code.
Contracts built on the `upgradeable` pattern use a 3-of-5 flow; the old
single-call `upgrade` function panics on purpose.

1. Build and test the new version (sections 2 and 3). If it changes the
   storage layout, it must ship a `migrate_schema` entry point; see the
   [Upgradeable Pattern Guide](UPGRADEABLE_PATTERN_GUIDE.md).
2. Record the **current** WASM hash, so you can roll back:

   ```bash
   stellar contract fetch --id upgradeable --network mainnet --out-file current.wasm
   sha256sum current.wasm
   ```

3. Upload the new code and note its hash:

   ```bash
   stellar contract upload --wasm new.wasm --source-account deployer --network mainnet
   ```

4. One admin proposes it. The proposer's call counts as the first approval.
   Use `0` for either schema argument to skip that check.

   ```bash
   stellar contract invoke --id upgradeable --source-account admin-1 --network mainnet \
     -- propose_upgrade --admin "$(stellar keys address admin-1)" \
     --new_wasm_hash <NEW_WASM_HASH> \
     --required_schema_version 1 --new_schema_version 2
   ```

5. Two more admins approve. The third approval runs the upgrade in the same
   transaction:

   ```bash
   stellar contract invoke --id upgradeable --source-account admin-2 --network mainnet \
     -- approve_upgrade --admin "$(stellar keys address admin-2)"
   ```

6. Verify: `version` went up by one, `schema_version` is what you expected,
   and a smoke test of the main functions passes.

If something is wrong before the third approval, any admin can withdraw the
proposal with `cancel_upgrade --admin <ADMIN>`.

Upgrades refuse to run while the linked security registry reports the
contract as paused, and when `required_schema_version` doesn't match the
stored schema version.

## 9. Rollback

There is no automatic rollback. To go back, upgrade to the previous code:

1. Take the previous WASM hash from the deployment record or from
   `current.wasm` (section 8, step 2). If the code is no longer on the ledger,
   upload it again with `stellar contract upload --wasm current.wasm`; the
   hash will be the same.
2. Run the upgrade flow (section 8, steps 4 and 5) with that hash.
3. If the bad version already migrated storage to a newer schema, the old
   code may not be able to read it. Plan the rollback before upgrading: either
   ship a version that can migrate the data back, or keep schema-changing
   upgrades behind the `required_schema_version` check so they can't run on
   the wrong data.
4. If users are at risk while you prepare the rollback, pause the affected
   contracts first (for example `pause` on `sep41-token` or `xlm_wrapper`),
   then unpause after the fix is verified.

## 10. Pre-mainnet checklist

- [ ] Tests from section 3 pass on the exact commit being deployed.
- [ ] WASM hashes are recorded and match the uploaded code.
- [ ] Every admin is a multisig account or the `upgradeable` 5-admin set, not
      the deployer key.
- [ ] Each contract was initialized right after deploying, and its admin was
      read back and confirmed.
- [ ] The rollback hash and procedure for each upgradeable contract are
      written down.
- [ ] The same steps ran on testnet first, with the same WASM files.
