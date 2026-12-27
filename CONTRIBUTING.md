# Contributing to AnchorPoint

Thank you for your interest in contributing to AnchorPoint! This guide is written
for first-time open source contributors and covers everything you need to go from
clone to merged pull request.

> **Found a security vulnerability?** Do **not** open a public issue. Follow the
> private disclosure process in [SECURITY.md](SECURITY.md).

## Quick Start

### Prerequisites

- **Node.js** >= 18.x
- **npm** >= 9.x
- **Rust** and **Cargo** (for smart contracts)
- **Docker** and **Docker Compose** (optional, for full stack)

### 1. Clone the repository

```bash
git clone https://github.com/ceejaylaboratory/AnchorPoint.git
cd AnchorPoint
```

### 2. Install root dependencies (sets up git hooks)

```bash
npm install
```

This also installs the secretlint pre-commit hook via
`scripts/install-git-hooks.mjs` (see [Secret Scanning](#secret-scanning-pre-commit)).

### 3. Backend

```bash
cd backend
npm install
cp .env.example .env        # edit .env with your local configuration
npx prisma migrate dev      # create/apply the local database schema
npm run dev                 # start the API server
```

### 4. Dashboard

```bash
cd dashboard
npm install
npm run dev                 # http://localhost:5173
```

### 5. Contracts

```bash
cd contracts
cargo test                  # run contract tests
cargo clippy                # ensure no compiler warnings
```

### Using Docker (Full Stack)

```bash
docker-compose up -d
```

This starts the backend, Redis, Jaeger (tracing), and Prometheus (metrics).

### Manual end-to-end testing

1. Start the demo anchor server: `cd demo && npm start`
2. Start the dashboard: `cd dashboard && npm run dev`
3. Open http://localhost:5173 in your browser.

## Project Structure

```
AnchorPoint/
├── backend/          # Node.js/TypeScript API server
│   ├── src/          # Source code
│   ├── prisma/       # Database schema and migrations
│   ├── docs/         # Backend documentation
│   └── scripts/      # Utility scripts
├── dashboard/        # React/Vite frontend
│   └── src/          # Source code (components, pages, hooks)
├── contracts/        # Stellar smart contracts (Rust/Soroban)
│   ├── anchorpoint/  # Core anchor contract
│   ├── staking/      # Staking contract
│   ├── swap/         # Token swap contract
│   └── ...           # Other contracts
├── demo/             # Mock anchor server for local testing
├── infra/            # Infrastructure configuration
├── scripts/          # Project-level scripts
└── tools/            # Development tools
```

## How to Contribute

### Reporting Bugs

1. Check [existing issues](https://github.com/ceejaylaboratory/AnchorPoint/issues) to avoid duplicates.
2. Open a new issue using the **Bug report** template (`.github/ISSUE_TEMPLATE/`).
3. Include:
   - Steps to reproduce
   - Expected vs actual behavior
   - Logs and environment details (OS, Node version, etc.)

### Suggesting Features

1. Open an issue using the **Feature request** template.
2. Describe the use case and proposed solution.
3. Wait for discussion before implementing.

### Reporting Security Vulnerabilities

Never report vulnerabilities in public issues, discussions, or pull requests.
Use the private disclosure process documented in [SECURITY.md](SECURITY.md).

### Good First Issues

New to the project? Look for issues labelled **`good first issue`** in the
[issue tracker](https://github.com/ceejaylaboratory/AnchorPoint/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
These are scoped, well-described tasks that do not require deep knowledge of the
codebase.

**How to claim an issue:**

1. Comment on the issue saying you would like to work on it.
2. Wait for a maintainer to assign it to you (usually within a couple of days).
3. Ask questions in the issue thread if anything is unclear — that is what it is for.
4. If you can no longer work on it, comment so it can be reassigned.

### Submitting Changes

1. **Fork** the repository.
2. **Create a branch** from `main` using the naming convention below.
3. **Make your changes** following the code style guidelines below.
4. **Write or update tests** for your changes.
5. **Commit** using [Conventional Commits](#commit-message-convention).
6. **Push** to your fork:
   ```bash
   git push origin <your-branch>
   ```
7. **Open a Pull Request** against `main` using the PR template and complete the checklist.

### Branch Naming

Create branches from `main` using one of these prefixes:

| Prefix     | Use for                                  | Example                          |
| ---------- | ---------------------------------------- | -------------------------------- |
| `feature/` | New features                             | `feature/dark-mode-toggle`       |
| `fix/`     | Bug fixes                                | `fix/expired-jwt-handling`       |
| `docs/`    | Documentation only                       | `docs/update-setup-guide`        |
| `chore/`   | Build, tooling, dependency updates       | `chore/bump-prisma`              |

### Code Ownership and Review

Ownership is defined in [`.github/CODEOWNERS`](.github/CODEOWNERS). When you open
a PR, GitHub automatically requests review from the owners of the files you
touched.

| Area        | Paths                                              |
| ----------- | -------------------------------------------------- |
| Backend     | `backend/`                                         |
| Dashboard   | `dashboard/`                                       |
| Contracts   | `contracts/`, `src/`                               |
| Infra       | `infra/`, `docker-compose.yml`, `.github/`         |
| Docs        | `docs/`, `*.md`                                    |

**Security-sensitive paths** — authentication and authorization, key management,
smart contracts, and infrastructure configuration — require review from the
relevant code owners before merge. Do not merge or self-approve changes to these
paths; at least one owner approval is mandatory.

### Secret Scanning (pre-commit)

A leaked key cannot be un-leaked. Even if you delete the file and force-push,
the blob stays in the reflog, in every clone, and on GitHub's servers until the
credential is rotated. The repository therefore installs a
[secretlint](https://github.com/secretlint/secretlint) pre-commit hook that scans
staged content and aborts the commit when it finds a credential.

**Nothing to install by hand.** The root `npm install` runs
`scripts/install-git-hooks.mjs`, which points `core.hooksPath` at `.husky`. The
hook uses the husky v9 layout, so if you later add husky itself the existing
hook file is picked up unchanged.

Verify it is active:

```bash
git config --get core.hooksPath   # -> .husky
```

**What it checks**

- every staged file, via secretlint's recommended rule set (private keys, AWS,
  GCP, GitHub, Slack, Stripe, npm, and generic high-entropy credentials)
- a separate hard refusal for any staged `.env` file — only `*.env.example`
  belongs in git, and `.env` is already gitignored, so this only fires on
  `git add -f`
- a PEM private-key header check that still runs when secretlint itself cannot
  start (offline machine, cold npx cache)

**Scan the whole repository at any time**

```bash
npm run lint:secrets
```

**Bypassing the hook**

```bash
SKIP_SECRETLINT=1 git commit -m "..."
```

Only for a false positive you have already confirmed, and say so in the commit
message. The hook fails closed: if secretlint cannot run, the commit is
aborted, because a contributor with no network must not be able to opt out of
the check by accident.

**If the hook blocks you with a real finding**

1. Do not commit it. Unstage the file: `git reset -- <file>`.
2. If the value may have been exposed, revoke it immediately, rotate dependent
   credentials, and check the issuer's audit logs. Removing the line is not
   enough.
3. Move the replacement into a secret manager, GitHub Actions secret, or an
   untracked `.env`; commit only a placeholder to `*.env.example`.
4. If it is a confirmed false positive, add the narrowest path to
   `.secretlintignore` with a comment explaining why it is safe.

If it was already pushed, notify maintainers privately and follow the
revocation, investigation, and coordinated history-cleanup guidance in
[SECURITY.md](SECURITY.md). A force-push cannot revoke a credential or erase
copies already held by clones, forks, or caches. Use `gh auth login` for
repository administration scripts; never paste a PAT into a shell command or
commit one to a script.

### Commit Message Convention

We follow [Conventional Commits](https://www.conventionalcommits.org/):

```
type(scope): short description

Optional longer description.
```

**Types:**
- `feat` — New feature
- `fix` — Bug fix
- `docs` — Documentation changes
- `style` — Formatting, no code change
- `refactor` — Code restructuring
- `test` — Adding or updating tests
- `chore` — Build process, dependencies

**Examples:**
```
feat(dashboard): add dark mode toggle
fix(backend): handle expired JWT tokens gracefully
docs: update README with setup instructions
```

## Code Style

### Backend (TypeScript)

- Use **TypeScript** strict mode.
- Run linter before committing:
  ```bash
  cd backend && npm run lint
  ```
- Run tests:
  ```bash
  cd backend && npm test
  ```

### Dashboard (React/TypeScript)

- Use **functional components** with hooks.
- Use **Tailwind CSS** for styling.
- Follow the existing component structure in `src/components/`.
- Lint and type checks must be clean before a PR is opened; CI runs both and
  fails on any lint warning (`--max-warnings 0`) or TypeScript diagnostic:
  ```bash
  npm run lint -w dashboard
  npm run typecheck -w dashboard
  ```
- Prefer fixing a warning. If one must stay, suppress it on the narrowest scope
  with `// eslint-disable-next-line <rule>` and a comment stating why —
  `--report-unused-disable-directives` rejects suppressions that do nothing.

### UI Components (Storybook)

Shared UI lives in `dashboard/src/components` and is documented as stories in
`dashboard/src/stories/<Component>.stories.tsx`. Run the explorer locally:

```bash
npm install
npm run storybook -w dashboard          # http://localhost:6006
npm run build-storybook -w dashboard    # static build
```

Workflow for a UI change:

1. **Reuse before creating.** Check the Storybook `Components` section first —
   buttons, copy controls (`CopyButton`, `CopyableText`), dialogs (`Modal`),
   tooltips (`Tooltip`, `InfoTooltip`), status pills
   (`TransactionStatusBadge`) and form controls (`AssetDropdown`) already exist.
   A one-off component that duplicates one of these is rejected in review.
2. **Add a story with every state the component owns.** One story per
   meaningful state (default, disabled/loading/locked, dense or long content),
   plus `docs.description.component` explaining when to use it. Use `argTypes`
   so the controls panel documents the props, and keep `render` for cases that
   need local state — the components above are controlled.
3. **Keep accessibility in the story.** If a component depends on focus, a live
   region or `aria-describedby`, make the story exercise it (see
   `Tooltip.stories.tsx` and `CopyableText.stories.tsx`) and run the a11y addon
   panel; the suite also asserts these contracts in
   `Modal.a11y.test.tsx` / `Tooltip.test.tsx`.
4. **Visual regression.** Storybook is the baseline: build the static site
   (`npm run build-storybook -w dashboard`) and compare it before and after a
   styling change. `@chromatic-com/storybook` is already a dev dependency, so
   `npx chromatic --project-token=$CHROMATIC_PROJECT_TOKEN` can be wired into CI
   to post per-PR visual diffs; until a project token exists, attach screenshots
   of the changed stories to the PR. Never accept a visual diff you cannot
   explain.
5. **Stories are excluded from the production bundle** (`vite build` only pulls
   them in via Storybook), so a story may import fixtures freely — but keep
   secrets and real accounts out of them; they are public artifacts.

### Contracts (Rust/Soroban)

- Run tests:
  ```bash
  cd contracts
  cargo test
  ```
- Ensure no compiler warnings:
  ```bash
  cargo clippy
  ```

## Testing

### Backend Tests

```bash
cd backend
npm test                 # Run all tests
npm test -- --watch      # Watch mode
```

### Contract Tests

```bash
cd contracts
cargo test               # Run all contract tests
```

### Manual Testing

1. Start the demo server:
   ```bash
   cd demo && npm start
   ```
2. Start the dashboard:
   ```bash
   cd dashboard && npm run dev
   ```
3. Open http://localhost:5173 in your browser.

### Rust CI local equivalents

The Rust CI workflow runs a specific set of package checks. To reproduce them locally from the repository root:

```bash
# Toolchain target and CI tools (installed automatically in CI)
rustup target add wasm32v1-none
cargo install cargo-audit --locked
cargo install cargo-mutants --locked

# Clippy and package tests
cargo clippy -p anchorpoint-utils -p anchorpoint-security-registry -p event-hub --all-targets --all-features -- -D warnings
cargo test -p sep41-token
cargo test -p upgradeable
cargo test -p soroban-gas-benchmarks benchmark_ -- --nocapture
cargo test -p anchorpoint-utils -p anchorpoint-security-registry -p event-hub --all-features

# Dependency audit
cargo audit

# WASM build, optimization and 64 KiB size gate
cargo build --workspace --target wasm32v1-none --release
./tools/optimize-wasm.sh target/wasm32v1-none/release
```

Mutation testing commands are listed in the section below.

### Mutation Testing

Mutation testing (via [`cargo-mutants`](https://mutants.rs/)) measures how well the
contract test suites detect injected bugs ("mutants"). Every mutant that is not
caught by a failing test is a gap in the test coverage. The CI pipeline runs the
mutation suite for the core token, staking, and liquid staking contracts; a PR
must not leave any *missed* mutants.

**Install the tool:**

```bash
cargo install cargo-mutants --locked
```

**Run locally** — the repository has two Cargo workspaces, each with its own
`mutants.toml` config (cargo-mutants only auto-discovers `.cargo/mutants.toml`,
so the config is passed explicitly with `--config`):

```bash
# Root workspace: SEP-41 token + staking contracts
cargo mutants --config mutants.toml -p sep41-token -p staking -j 2

# Contracts workspace: liquid staking (--in-place is required because the
# contracts workspace references a crate outside of it via a path dependency)
cd contracts && cargo mutants --config mutants.toml -p liquid_staking --in-place
```

A successful run ends with `0 missed` and exit code 0.

**Guidelines for improving the mutation score:**

- When a mutant is *missed*, add a focused edge-case test that exercises the
  mutated behavior, e.g. zero amounts, negative inputs, boundary timestamps,
  or the absence of an emitted event. See the `get_past_balance` balance-history
tests in `src/token/lib.rs` or the string-helper tests in
`contracts/liquid_staking/src/lib.rs` for examples.
- Some mutants are *behaviorally equivalent* to the original code (e.g. a guard
  changed from `> 0` to `>= 0` where a zero-value token transfer is a no-op).
  These cannot be killed by any test; document them in the `exclude_re` list of
the relevant `mutants.toml` with an explanation, and keep the file's comment
up to date so the exclusion stays justified.
- `unviable` mutants (that fail to compile) are expected and do not fail the run.

## Pull Request Guidelines

- Keep PRs focused — one feature or fix per PR.
- Include a clear description of what changed and why.
- Reference related issues (e.g., `Closes #42`).
- Ensure CI passes before requesting review.
- Be responsive to review feedback.
- Request review from the code owners listed in `.github/CODEOWNERS` for the
  areas you changed.

### PR Checklist

Copy this into your PR description (the PR template includes it):

- [ ] Tests added or updated for the change
- [ ] Documentation updated (README, `docs/`, or inline docs) if behavior changed
- [ ] CI is passing
- [ ] Related issue linked (`Closes #...`)
- [ ] No secrets, credentials, or `.env` files committed
- [ ] Code owner review requested for security-sensitive paths (auth, key
      management, contracts, infra)

## Repository Hygiene

Only source, configuration and intentional fixtures belong in git. Keep these
out of commits:

- **Build output**: `target/`, `dist/`, `build/`, `*.wasm`, `*.tsbuildinfo`.
- **Generated test output**: Soroban `test_snapshots/`, coverage reports
  (`coverage/`, `lcov.info`, `.nyc_output/`), JUnit XML, `mutants.out/`,
  `*.snap.new`. The dashboard's `__snapshots__/*.snap` files are deliberate
  snapshot-test fixtures and stay committed; update them on purpose with
  `npx vitest -u`.
- **Local state**: `.env` files (only `.env.example` is committed), SQLite
  databases such as `backend/prisma/dev.db`, logs, and outputs such as
  `deployed-contracts.json`.
- **Editor and tool junk**: `.vscode/` settings, `.idea/`, `.DS_Store`, swap
  and backup files (`*.sw?`, `*~`, `*.bak`, `*.orig`), and AI-assistant folders
  (`.kiro/`, `.kilo/`, `.freebuff/`, `.codex/`).

`.gitignore` covers all of these. Before pushing, run:

```bash
./scripts/check-repo-hygiene.sh
```

It fails when a tracked file matches `.gitignore`, looks like generated output,
or is larger than 1 MiB (`MAX_FILE_KB` changes the limit). The **Repo Hygiene**
workflow runs the same check on every pull request. If it flags a file you
committed by mistake, untrack it with `git rm --cached <path>`. If a large file
really is needed, explain why in the pull request.

## Dependency Update Policy

Dependency updates are automated with Dependabot (`.github/dependabot.yml`) to
keep the project secure without creating noise.

- **Grouped updates:** minor and patch updates for npm and Cargo dependencies are
  grouped into a single PR per ecosystem so routine bumps are easy to review.
- **Schedules:** updates run on a weekly schedule (Monday mornings) to avoid
  mid-week churn.
- **Automerge:** safe patch updates (patch-level bumps that pass CI) are
  auto-merged once checks are green. Minor and major updates require human review.
- **Critical security updates are prioritized:** Dependabot security alerts and
  security PRs are opened immediately, labelled `security`, and reviewed and
  merged ahead of feature work. Do not let a security PR sit unreviewed.
- **Reviewing dependency PRs:** check the changelog for breaking changes, confirm
  CI passes, and verify lockfiles are updated consistently.

If you need to bump a dependency manually, follow the same rules: keep the change
focused, explain why in the PR description, and link any related advisory.

## Code of Conduct

Please be respectful and constructive in all interactions. We are building a welcoming community for developers of all backgrounds.

## Questions?

If you have questions, feel free to:
- Open a [discussion](https://github.com/ceejaylaboratory/AnchorPoint/issues) on GitHub
- Check existing documentation in the `docs/` directories
- Review [SECURITY.md](SECURITY.md) for vulnerability disclosure

Thank you for contributing to AnchorPoint!
