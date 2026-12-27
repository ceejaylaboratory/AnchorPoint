# AnchorPoint: Standardized Stellar Anchor Dashboard

AnchorPoint is a premium, developer-first dashboard template designed for Stellar Anchors. It provides a standardized UI for implementing Stellar Ecosystem Proposals (SEPs), specifically focusing on SEP-24 (Interactive Self-Contained Deposits and Withdrawals).

## Community

- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Security policy](SECURITY.md) for private vulnerability reports
- [Bug report](.github/ISSUE_TEMPLATE/bug_report.md) and [feature request](.github/ISSUE_TEMPLATE/feature_request.md) templates

## Production Operations

- [Service Level Objectives (SLOs)](docs/SLO.md) — availability, latency, transaction success rate, and queue lag targets, with alert-to-SLO mapping.
- [Production Deployment Runbook](docs/PRODUCTION_DEPLOYMENT_RUNBOOK.md) — step-by-step deploy, migrations, health checks, smoke tests, and rollback.
- [Incident Response Runbook](docs/INCIDENT_RESPONSE_RUNBOOK.md) — severity levels, escalation paths, and communication procedures.

## Security

- [Contract Threat Model](docs/contract-threat-model.md) — assets, actors, trust boundaries and attacks for the Soroban contracts, mitigations for the high-risk ones, and the review checklist used in contract PRs.
- [Contract Deployment, Upgrade and Admin Runbook](docs/CONTRACT_DEPLOYMENT_RUNBOOK.md) — building, testing, deploying, initializing, upgrading and rolling back the Soroban contracts, with network config, admin keys and multisig.
- [Contract Error Registry](docs/CONTRACT_ERRORS.md) — every contract's error codes and the rules for adding new ones.
- [Token Interface Compatibility](docs/TOKEN_INTERFACE.md) — how `sep41-token` and `xlm_wrapper` compare with SEP-41, and their non-standard behavior.
- [Key Management](docs/KEY_MANAGEMENT.md) — Stellar key types (signing, distribution, admin, contract admin), storage, access control, and rotation drills.
- [KYC Encryption](docs/KYC_ENCRYPTION.md) — how customer PII is encrypted at rest and in transit.

> Never commit private keys or secret values to this repository or to `.env` examples. Use placeholders only; secret scanning covers Stellar secret seed patterns (`S...`).

## Project Structure

This is a monorepo containing:
- `/dashboard`: A React/Vite frontend built with TypeScript, Tailwind CSS, and Framer Motion.
- `/demo`: A mock anchor server to simulate SEP responses for local development and testing.

## Key Features

- **SEP-24 Wizard**: A multi-step UI flow for handling deposits and withdrawals.
- **Transaction Management**: A detailed view of pending and historical transactions.
- **Keyboard Shortcuts**: Press `?` for help, `N` for a new transaction, `T` for transactions, `S` for settings (disabled while typing in inputs).
- **Interactive KYC**: Placeholder integration for SEP-12 interactive flows.
- **Institutional Branding**: Easily customizable via CSS variables.

## Implementation Guide: Stellar Ecosystem Proposals (SEPs)

### 1. SEP-1: stellar.toml
The entry point for any anchor. It defines the supported assets and the URLs for other SEPs.
- Place your `stellar.toml` in `/.well-known/stellar.toml`.
- Ensure CORS is enabled on your server.

### 2. SEP-10: Stellar Web Authentication
Before initiating transactions, the dashboard must authenticate the user's wallet.
- The dashboard requests a challenge transaction from the anchor.
- The user signs it with their wallet (e.g., Freight, Albedo, Rabe, **Trezor, or Ledger**).
- The dashboard submits the signed transaction to get a JWT.

**Hardware Wallet Support**: AnchorPoint now supports hardware wallets (Trezor, Ledger) for SEP-10 authentication. The backend generates proper Stellar transactions with manage_data operations containing the challenge, which hardware wallets can sign using their secure elements. This ensures compatibility with hardware wallets that require specific transaction structures and signature algorithms.

### 3. SEP-24: Interactive Flows
The core of AnchorPoint. 
- **Deposit**: Request `/transactions/deposit/interactive`. The anchor returns a URL to a webview.
- **Withdraw**: Request `/transactions/withdraw/interactive`. Similar to deposit, but requires a subsequent transaction to the anchor's distribution account.

### 4. SEP-12: KYC
Standardized way to collect user information.
- Interactive KYC (supported by AnchorPoint) allows the anchor to provide a URL for complex data collection (documents, biometrics).

## Customization

 instituciones can change the branding by modifying `/dashboard/src/index.css`:

```css
:root {
  --primary: #0052FF;
  --primary-foreground: #FFFFFF;
  --accent: #7928CA;
  --background: #000000;
  --card: #111111;
}
```

## Getting Started

1. **Install dependencies**:
   ```bash
   npm run install:all
   ```

2. **Run the project**:
   ```bash
   npm run dev
   ```

3. **Explore the Demo**:
   The dashboard is pre-configured to point to the local mock anchor server running on port 3001.

## Docker Setup

Quickly deploy the backend with all dependencies using Docker Compose.

### Prerequisites
- Docker (v20+)
- Docker Compose (v2.0+)

### Quick Start

```bash
# Create your local env file and set strong values for
# POSTGRES_PASSWORD and REDIS_PASSWORD
cp .env.example .env

# Start all services (backend, Postgres, Redis)
docker-compose up -d

# View logs
docker-compose logs -f

# Stop services
docker-compose down
```

### Testnet Compose Deployment

For testnet deployment readiness, use the dedicated compose file:

```bash
# Build and run the testnet stack
docker compose -f docker-compose.testnet.yml up -d --build

# Validate backend health
curl http://localhost:3002/health

# Check service status
docker compose -f docker-compose.testnet.yml ps

# Stop testnet stack
docker compose -f docker-compose.testnet.yml down
```

### Services

| Service   | Port | Description                    |
|-----------|------|--------------------------------|
| Backend   | 3002 | Node.js/TypeScript API server  |
| Redis     | 6379 | Cache and session store        |

### Environment Variables

See [`docs/ENVIRONMENT_MATRIX.md`](./docs/ENVIRONMENT_MATRIX.md) for the full environment matrix (development, staging, production) and every variable per component. Run `npm run validate-env-parity` to verify docs stay in sync with `.env.example` files.

| Variable            | Required | Description |
|---------------------|----------|-------------|
| `POSTGRES_PASSWORD` | Yes      | Password for the Postgres `anchorpoint` user. |
| `REDIS_PASSWORD`    | Yes      | Password Redis requires via `--requirepass`. Compose injects it into the backend's `REDIS_URL` (`redis://:<password>@redis:6379`). When running the backend outside Docker, set the same password in `backend/.env`'s `REDIS_URL`. |

### Health Check

Verify the backend is running:

```bash
curl http://localhost:3002/health
```

### Data Persistence

Data is stored in Docker volumes:
- `backend-data`: SQLite database
- `redis-data`: Redis data

To remove volumes along with containers:

```bash
docker-compose down -v
```

### Development

For local development without Docker, see the [Backend README](./backend/README.md).

## Database Backups

`scripts/backup.sh` takes automated PostgreSQL backups and verifies them before
they are considered complete.

### Usage

```bash
DATABASE_URL=postgresql://user:pass@host:5432/anchorpoint \
  BACKUP_DIR=/var/backups/anchorpoint \
  BACKUP_RETENTION=14 \
  scripts/backup.sh
```

Recommended cron entry (daily at 02:00):

```cron
0 2 * * * /path/to/AnchorPoint/scripts/backup.sh >> /var/log/anchorpoint-backup.log 2>&1
```

### What the script does

1. **Dump & compress** — `pg_dump` (plain format, no owner/ACL) piped through gzip.
2. **SHA-256 checksum** — a `.sha256` sidecar file is written next to every
   backup (`anchorpoint-<timestamp>.sql.gz.sha256`) so backup integrity can be
   verified independently:

   ```bash
   cd /var/backups/anchorpoint
   sha256sum -c anchorpoint-*.sql.gz.sha256
   ```

3. **Automated restore check** — when Docker is available (or
   `BACKUP_VERIFY_RESTORE=1` is set), the script boots a throwaway
   `postgres:16-alpine` container, restores the fresh backup into it, and
   removes the container. A backup that cannot be restored is treated as a
   failure and triggers an alert.
4. **Failure alerts** — if the dump or restore verification fails, a JSON alert
   is POSTed to the configured webhook:

   ```bash
   ALERT_WEBHOOK_URL=https://hooks.slack.com/services/...   # Slack
   ALERT_WEBHOOK_URL=https://events.pagerduty.com/v2/enqueue/...  # PagerDuty
   ```

5. **Retention** — backups older than `BACKUP_RETENTION` days are removed.

### Verifying backups manually

```bash
# Integrity check against the stored checksum
sha256sum -c /var/backups/anchorpoint/anchorpoint-*.sql.gz.sha256

# Spot-check that the dump is restorable
gunzip -c /var/backups/anchorpoint/anchorpoint-latest.sql.gz | head -50
```

### Testing the script

`scripts/backup.test.sh` exercises checksum generation, restore verification,
and failure-alert wiring with mocked binaries (no database or Docker needed):

```bash
bash scripts/backup.test.sh
```

## Testing

### End-to-End Test Suite

The project includes a comprehensive end-to-end test suite that simulates a complete cross-border payment flow, including:

- **SEP-10 Authentication**: Challenge generation and signature verification (mocked for testing)
- **SEP-12 KYC Submission**: Customer information upload and status tracking
- **SEP-31 Cross-Border Payments**: Transaction creation, status updates, and settlement
- **SEP-38 Quotes**: Price discovery and quote generation
- **SEP-24 Deposits/Withdrawals**: Interactive deposit and withdrawal flows

#### Running E2E Tests

```bash
# Ensure Docker services are running
docker-compose up -d

# Run the full E2E test suite
cd backend
npm run test:e2e

# Run SEP-31 specific cross-border payment tests
npm run test:sep31
```

#### Test Coverage

The E2E test suite covers:

1. **SEP-1 Info**: Stellar.toml configuration and asset discovery
2. **SEP-10 Auth**: Challenge-response authentication flow (mocked)
3. **SEP-12 KYC**: Customer information submission and webhook updates
4. **SEP-31 Payments**: Full cross-border payment lifecycle from creation to settlement
5. **SEP-38 Quotes**: Firm quote generation with external price feeds
6. **SEP-24 Interactive**: Deposit/withdrawal flow initiation
7. **Complete Flow Integration**: End-to-end flow from KYC submission through final settlement

#### Test Flow Example

```typescript
// 1. SEP-10 Authentication (Mocked for testing)
const authToken = 'mock-jwt-token-for-e2e-testing';

// 2. SEP-12 KYC Submission
const kycRes = await request(app)
  .put('/sep12/customer')
  .set('Authorization', `Bearer ${authToken}`)
  .field('account', clientPublicKey)
  .field('first_name', 'John')
  .field('last_name', 'Doe');

// 3. SEP-38 Quote Generation
const quoteRes = await request(app)
  .post('/sep38/quote')
  .set('Authorization', `Bearer ${authToken}`)
  .send({
    source_asset: 'USDC',
    source_amount: '100',
    destination_asset: 'XLM'
  });

// 4. SEP-31 Transaction Creation
const transaction = await request(app)
  .post('/sep31/transactions')
  .set('Authorization', `Bearer ${authToken}`)
  .send({
    asset_code: 'USDC',
    amount: '100.00',
    sender_info: { /* KYC data */ },
    receiver_info: { /* KYC data */ }
  });

// 5. Status Updates and Settlement
await request(app)
  .patch(`/api/admin/transactions/${transaction.id}`)
  .send({
    status: 'completed',
    stellar_transaction_id: 'tx_123',
    external_transaction_id: 'bank_tx_456',
    amount_out: '99.50',
    amount_fee: '0.50'
  
 * AnchorPoint provides core system utilities for streamlining application workflows.
 * Refactored architecture documentation to clarify system integration procedures.
 * Updated environment setup instructions for local development environments.
 * Enhanced inline code comments across core service integration modules.
 * Corrected outdated dependency references and configuration flags.
 * Clarified testing suite commands to ensure consistent test coverage validation.
 * Standardized logging standards and error definitions for debugging procedures.
 * Improved security guidelines regarding access tokens and permissions.
 * Added step-by-step instructions for deploying release build artifacts.
 * Updated system maintenance procedures 
 * AnchorPoint is an immersive, narrative-driven game designed for an engaging player experience.
 * Explore dynamic environments, solve complex puzzles, and uncover hidden secrets throughout the journey.
 * Features smooth control mechanics, responsive gameplay, and optimized performance across supported devices.
 * Test your strategy and reflexes through challenging levels and evolving obstacles.
 * Designed with a modern user interface and intuitive navigation for effortless interaction.
 * Includes local and cloud saving features to ensure your game progress is never lost.
 * Regular updates bring new content, quality-of-life improvements, and bug fixes.
 * To start playing, simply download or clone the repository and run the setup launcher.
 * Contributions, bug reports, and feature requests from the developer community are highly welcome.
 * Check out the documentation below for installation guides, system requirements, and controls.
Master intuitive gameplay controls designed for both casual players and experienced gamers.
​Navigate through carefully crafted environments filled with unique challenges and secrets.
​Immerse yourself in rich audio soundscapes and dynamic visual effects that bring the world to life.
​Customize your character abilities and equipment to adapt to various gameplay scenarios.
​Compete on global leaderboards and showcase your high scores to players worldwide.
​Built with performance optimization in mind to ensure smooth framerates on all hardware.
​Experience an expanding storyline with meaningful player choices and multiple endings.
​Follow step-by-step setup instructions to configure local build dependencies effortlessly.
​Join our official community channels on Discord and Matrix to share feedback directl
 * Experience fluid combat and movement mechanics crafted for precise player control.
 * Discover hidden pathways, rare loot, and secrets tucked away in every level.
 * Enjoy an adaptive soundtrack that seamlessly shifts based on in-game action.
 * Tailor your playstyle with customizable skill trees and gear upgrade options.
 * Track your personal records and achievements through the integrated statistics dashboard.
 * Optimized for low resource usage to ensure fast load times and stable performance.
 * Unravel a rich, branching narrative where choices carry distinct consequences.
 * Follow simple command-line instructions to set up and run the project locally.
 * Join the community forum to share strategies, speedruns, and custom mods.
 * Report issues or suggest features directly via our public GitHub tracker.

## Handsoff notes

<!-- handsoff-issue-1658 -->
- #1658: feat(contracts/revenue_distributor): add proportional token burning mechanism on revenue distribution

<!-- handsoff-issue-1647 -->
- #1647: fix(contracts/swap): enforce minimum output amount (slippage check) in single-transaction multi-hop swaps

<!-- handsoff-issue-1659 -->
- #1659: fix(contracts/staking): prevent zero-token staking deposits from creating empty state records

<!-- handsoff-issue-1661 -->
- #1661: perf(contracts): reduce storage footprint by packing user stake state into compact bitfields

<!-- handsoff-issue-1662 -->
- #1662: security(contracts): audit and prevent flash-loan price manipulation vulnerabilities in oracle feeds

## API Documentation

- [OpenAPI Spec](docs/openapi.json)
- [OpenAPI Documentation Guide](docs/api-docs-guide.md) (run `npm run swagger:validate` in `backend/` to validate)
