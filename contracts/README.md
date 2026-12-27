# Contracts

Soroban contracts in this workspace (`contracts/Cargo.toml`). The root
workspace (`Cargo.toml`, crates under `src/`) is built by the same CI workflow.

## Contract test CI

Pull requests that touch `contracts/**` run the dedicated **Soroban contract
tests** job in `.github/workflows/rust.yml`. It executes `cargo test
--workspace` with a separate Cargo cache, so failures identify a contract
workspace crate in the Actions log. Repository administrators should require
the **Soroban contract tests** status check in branch protection for `main`.

## Toolchain

Both workspaces build with the same pinned versions, locally and in CI:

| Tool | Version | Where it is pinned |
| --- | --- | --- |
| Rust | 1.94.0 (with `rustfmt`, `clippy`) | `rust-toolchain.toml` at the repository root |
| Wasm target | `wasm32v1-none` | `rust-toolchain.toml` (`targets`) |
| Stellar CLI | 26.1.0 | this section |
| soroban-sdk | 26.0.1 (root), 22.0.0 (`contracts/`) | each workspace's `Cargo.toml` |

The Rust version has to stay at or above the newest `rust-version` of the
pinned crates: soroban-sdk 26.0.1 needs Rust 1.91 and Stellar CLI 26.1.0
needs Rust 1.93.

**Local setup**

rustup reads `rust-toolchain.toml` on the first `cargo` command in the
repository and installs the pinned toolchain, components and target, so no
manual `rustup default` is needed:

```bash
rustup show active-toolchain   # 1.94.0-<host> (overridden by .../rust-toolchain.toml)
rustup target list --installed # includes wasm32v1-none
cargo build --target wasm32v1-none --release
cd contracts && cargo build --target wasm32v1-none --release
```

`wasm32v1-none` is the target Soroban supports on Rust 1.82 and later; build
artifacts land in `target/wasm32v1-none/release/`. Install the CLI with the
same pinned Rust:

```bash
cargo install --locked stellar-cli --version 26.1.0
stellar --version              # stellar 26.1.0
```

**CI**

Every workflow that installs Rust (`rust.yml`, `wasm-size.yml`, `codeql.yml`)
uses `dtolnay/rust-toolchain` at the `1.94.0` tag, and cargo then resolves
the same toolchain from `rust-toolchain.toml`, so CI and local builds use
the same compiler.

To move to a newer toolchain, change `channel` in `rust-toolchain.toml` and
the `dtolnay/rust-toolchain` refs in those workflows in the same pull
request, then update the table above.

## CI caching

`.github/workflows/rust.yml` uses [`Swatinem/rust-cache@v2`](https://github.com/Swatinem/rust-cache)
in both the `rust-checks` and `mutation-testing` jobs.

**What is cached**

- `~/.cargo/registry` (index and downloaded crates)
- `~/.cargo/git` (git dependencies)
- `target/` for the root workspace and `contracts/target/` for this workspace

**Cache key**

The key is derived from the job, the Rust toolchain version, and a hash of
every `Cargo.toml` and `Cargo.lock` in both workspaces. Changing a dependency
or the toolchain produces a new key, so the next run rebuilds from scratch and
saves a fresh cache.

**Cleanup**

Before saving, the action prunes build artifacts for workspace crates and for
dependencies that are no longer in the dependency graph, so stale artifacts do
not accumulate. `cache-on-failure: true` keeps the dependency cache even when a
later step (e.g. clippy or tests) fails.

**WASM output**

Only intermediate dependency artifacts are restored; workspace crates are
always recompiled, so the release WASM produced by
`cargo build --target wasm32v1-none --release` is the same as an uncached
build.

To force a cold build, delete the caches from the repository's
**Actions → Caches** page or bump the toolchain.
