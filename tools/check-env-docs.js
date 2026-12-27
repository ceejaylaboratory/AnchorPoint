#!/usr/bin/env node
/**
 * Environment documentation parity checker (Issue #1825).
 *
 * Discovers environment variables from:
 *   - backend/src/config/env.ts (startup Zod schema) and backend/src code
 *   - dashboard/src (import.meta.env.VITE_*)
 *   - contracts + deployment scripts (SOROBAN_*, compose vars)
 *
 * Verifies:
 *   1. docs/ENVIRONMENT_MATRIX.md is up to date.
 *   2. Every variable appears in its component's .env.example (active or commented).
 *   3. .env.example files contain no real secrets.
 *
 * Usage:
 *   node tools/check-env-docs.js          # check only (CI)
 *   node tools/check-env-docs.js --write  # regenerate docs + append missing example keys
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const COMPONENTS = {
  backend: {
    example: 'backend/.env.example',
    label: 'Backend',
  },
  dashboard: {
    example: 'dashboard/.env.example',
    label: 'Dashboard',
  },
  contracts: {
    example: 'contracts/.env.example',
    label: 'Contracts & deployment',
  },
  compose: {
    example: '.env.example',
    label: 'Docker Compose / infrastructure',
  },
};

const DASHBOARD_META = {
  VITE_API_BASE_URL: {
    required: false,
    default: 'http://localhost:3002',
    description: 'Base URL of the AnchorPoint backend API used by the dashboard.',
  },
  VITE_ERROR_REPORT_URL: {
    required: false,
    default: '',
    description: 'Optional crash/diagnostics collector endpoint (Sentry-compatible proxy).',
  },
  VITE_SENTRY_DSN: {
    required: false,
    default: '',
    description: 'Optional Sentry DSN for dashboard error reporting.',
  },
};

const CONTRACTS_META = {
  SOROBAN_NETWORK_PASSPHRASE: {
    required: true,
    default: 'Test SDF Network ; September 2015',
    description: 'Stellar network passphrase used by the Soroban CLI during deployment.',
  },
  SOROBAN_RPC_URL: {
    required: true,
    default: 'https://soroban-testnet.stellar.org',
    description: 'Soroban RPC endpoint for contract deployment.',
  },
  SOROBAN_DEPLOYER_SECRET: {
    required: true,
    default: '',
    description: 'Deployer Stellar secret key. Use a secret manager; never commit a real value.',
  },
  SOROBAN_DEPLOYER_PUBLIC: {
    required: false,
    default: '',
    description: 'Deployer public key (derived from SOROBAN_DEPLOYER_SECRET when omitted).',
  },
  CONTRACTS_DIR: {
    required: false,
    default: './contracts',
    description: 'Directory containing contracts to deploy.',
  },
  OUTPUT_FILE: {
    required: false,
    default: './deployed-contracts.json',
    description: 'Path where deployed contract IDs are written.',
  },
  LOG_LEVEL: {
    required: false,
    default: 'info',
    description: 'Deployment script log level.',
  },
};

const COMPOSE_META = {
  POSTGRES_USER: { required: true, default: 'anchorpoint', description: 'Postgres user for the local compose stack.' },
  POSTGRES_PASSWORD: { required: true, default: '', description: 'Postgres password. Generate a strong local value.' },
  POSTGRES_DB: { required: true, default: 'anchorpoint', description: 'Postgres database name.' },
  REDIS_PASSWORD: { required: true, default: '', description: 'Redis password required by docker-compose.' },
  PAGERDUTY_ROUTING_KEY: { required: false, default: '', description: 'Alertmanager PagerDuty routing key.' },
  SLACK_WEBHOOK_URL: { required: false, default: '', description: 'Alertmanager Slack webhook URL for ops alerts.' },
};

const SECRET_KEY_PATTERN =
  /(SECRET|(^|_)PASSWORD(?!_RESET)(?:_|$)|PASS$|(^|_)API_KEY|PRIVATE|CREDENTIAL|MASTER_KEY|ENCRYPTION_KEY|ACCESS_KEY_ID|_DSN$|FALLBACK_KEY|AUTH_TOKEN|ROUTING_KEY|^SLACK_WEBHOOK_URL$)/i;

function walkFiles(dir, extensions) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function isTestFile(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  return (
    normalized.includes('/__tests__/') ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(normalized)
  );
}

function humanizeKey(key) {
  return key
    .replace(/^VITE_/, '')
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());
}

function parseBackendSchema() {
  const envFile = path.join(ROOT, 'backend/src/config/env.ts');
  const source = fs.readFileSync(envFile, 'utf8');
  const start = source.indexOf('const envSchema = z.object({');
  const end = source.indexOf('}).superRefine', start);
  if (start === -1 || end === -1) {
    throw new Error('Unable to locate envSchema block in backend/src/config/env.ts');
  }
  const block = source.slice(start, end);
  const lines = block.split(/\r?\n/);

  const entries = new Map();
  let currentKey = null;
  let currentLines = [];

  const flush = () => {
    if (!currentKey) return;
    const body = currentLines.join('\n');
    const optional = body.includes('.optional()');
    const defaultMatch =
      body.match(/\.default\((['"`])([\s\S]*?)\1\)/) ||
      body.match(/\.default\((true|false|\d+(?:\.\d+)?)\)/) ||
      body.match(/\.default\((\[[\s\S]*?\]|\{[\s\S]*?\})\)/);
    const defaultValue = defaultMatch
      ? defaultMatch[2] !== undefined
        ? defaultMatch[2]
        : defaultMatch[1]
      : '';
    entries.set(currentKey, {
      component: 'backend',
      required: !optional && !defaultMatch,
      default: defaultMatch ? (defaultValue || '(structured default)') : '',
      secret: SECRET_KEY_PATTERN.test(currentKey),
      description: humanizeKey(currentKey),
      source: 'backend/src/config/env.ts',
    });
  };

  for (const line of lines) {
    const keyMatch = line.match(/^  ([A-Z][A-Z0-9_]*):\s*/);
    if (keyMatch) {
      flush();
      currentKey = keyMatch[1];
      currentLines = [line];
    } else if (currentKey) {
      currentLines.push(line);
    }
  }
  flush();
  return entries;
}

function collectProcessEnvRefs() {
  const refs = new Set();
  const files = walkFiles(path.join(ROOT, 'backend/src'), ['.ts', '.tsx']).filter((f) => !isTestFile(f));
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) {
      refs.add(match[1]);
    }
  }
  return refs;
}

function parseContractsDeploy() {
  const scriptPath = path.join(ROOT, 'scripts/deploy-soroban-testnet.sh');
  const text = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, 'utf8') : '';
  const required = new Set();
  const described = new Map();

  const lines = text.split(/\r?\n/);
  let mode = null;
  for (const line of lines) {
    if (/^# Required Environment Variables:/.test(line)) {
      mode = 'required';
      continue;
    }
    if (/^# Optional Environment Variables:/.test(line)) {
      mode = 'optional';
      continue;
    }
    if (mode && /^#\s*$/.test(line)) {
      mode = null;
      continue;
    }
    const m = line.match(/^#\s{3}([A-Z][A-Z0-9_]*)\s*-\s*(.+)$/);
    if (mode && m) {
      described.set(m[1], m[2].trim());
      if (mode === 'required') required.add(m[1]);
    }
  }

  const isDeployVar = (name) =>
    Object.prototype.hasOwnProperty.call(CONTRACTS_META, name) || /^SOROBAN_/.test(name);

  // Variables referenced with ${VAR...} or $VAR (deployment-related only)
  for (const match of text.matchAll(/\$\{([A-Z][A-Z0-9_]+)(?::-([^}]*))?\}|\$([A-Z][A-Z0-9_]+)/g)) {
    const name = match[1] || match[3];
    if (!name || !isDeployVar(name)) continue;
    const fallback = match[2];
    if (!described.has(name)) described.set(name, humanizeKey(name));
    if (fallback !== undefined && !CONTRACTS_META[name]) {
      CONTRACTS_META[name] = {
        required: false,
        default: fallback,
        description: humanizeKey(name),
      };
    }
  }

  const entries = new Map();
  for (const [name, description] of described) {
    const meta = CONTRACTS_META[name] || {};
    const isSecret = SECRET_KEY_PATTERN.test(name) && !/PUBLIC|PASSPHRASE/.test(name);
    entries.set(name, {
      component: 'contracts',
      required: required.has(name) || Boolean(meta.required),
      default: meta.default || '',
      secret: isSecret,
      description: meta.description || description,
      source: 'scripts/deploy-soroban-testnet.sh',
    });
  }
  // Ensure documented required vars exist even if not referenced in shell body
  for (const [name, meta] of Object.entries(CONTRACTS_META)) {
    if (!entries.has(name)) {
      entries.set(name, {
        component: 'contracts',
        required: Boolean(meta.required),
        default: meta.default || '',
        secret: SECRET_KEY_PATTERN.test(name) && !/PUBLIC|PASSPHRASE/.test(name),
        description: meta.description || humanizeKey(name),
        source: 'scripts/deploy-soroban-testnet.sh',
      });
    }
  }
  return entries;
}

function parseDashboardEnv() {
  const entries = new Map();
  const files = walkFiles(path.join(ROOT, 'dashboard/src'), ['.ts', '.tsx']).filter((f) => !isTestFile(f));
  const names = new Set();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/import\.meta\.env\.([A-Z][A-Z0-9_]+)/g)) {
      names.add(match[1]);
    }
  }
  for (const name of names) {
    const meta = DASHBOARD_META[name] || {};
    entries.set(name, {
      component: 'dashboard',
      required: Boolean(meta.required),
      default: meta.default || '',
      secret: false,
      description: meta.description || humanizeKey(name),
      source: 'dashboard/src',
    });
  }
  return entries;
}

function parseComposeEnv() {
  const entries = new Map();
  const rootExample = path.join(ROOT, '.env.example');
  const names = new Set();
  if (fs.existsSync(rootExample)) {
    for (const line of fs.readFileSync(rootExample, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*#?\s*([A-Z][A-Z0-9_]*)=/);
      if (m) names.add(m[1]);
    }
  }
  // Variables referenced by docker-compose files
  for (const composeFile of ['docker-compose.yml', 'docker-compose.prod.yml', 'docker-compose.testnet.yml']) {
    const full = path.join(ROOT, composeFile);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const match of text.matchAll(/\$\{([A-Z][A-Z0-9_]+)(?::-[^}]*)?\}/g)) {
      names.add(match[1]);
    }
  }
  for (const name of names) {
    const meta = COMPOSE_META[name] || {};
    entries.set(name, {
      component: 'compose',
      required: Boolean(meta.required),
      default: meta.default || '',
      secret: SECRET_KEY_PATTERN.test(name),
      description: meta.description || humanizeKey(name),
      source: '.env.example',
    });
  }
  return entries;
}

function discoverEnv() {
  const result = {
    backend: parseBackendSchema(),
    dashboard: parseDashboardEnv(),
    contracts: parseContractsDeploy(),
    compose: parseComposeEnv(),
  };

  for (const name of collectProcessEnvRefs()) {
    if (!result.backend.has(name)) {
      result.backend.set(name, {
        component: 'backend',
        required: false,
        default: '',
        secret: SECRET_KEY_PATTERN.test(name),
        description: `${humanizeKey(name)} (referenced in backend source).`,
        source: 'backend/src',
      });
    }
  }

  // Production pre-deployment validator (tools/validate-env.js) requires these
  // even where the dev schema provides an insecure default.
  const PRODUCTION_REQUIRED = {
    JWT_SECRET: 'Required in production by tools/validate-env.js (min 32 chars, no placeholder values).',
    DATABASE_URL: 'Required in production by tools/validate-env.js.',
    REDIS_URL: 'Required in production by tools/validate-env.js (redis:// or rediss://); compose injects it from REDIS_PASSWORD.',
    STELLAR_NETWORK_PASSPHRASE: 'Required in production by tools/validate-env.js.',
    PRODUCTION_CORS_ORIGINS: 'Required in production by tools/validate-env.js (comma-separated origins; wildcard warns).',
  };
  for (const [name, description] of Object.entries(PRODUCTION_REQUIRED)) {
    const existing = result.backend.get(name);
    if (existing) {
      existing.required = true;
      existing.description = description;
    } else {
      result.backend.set(name, {
        component: 'backend',
        required: true,
        default: name === 'STELLAR_NETWORK_PASSPHRASE' ? 'Test SDF Network ; September 2015' : '',
        secret: SECRET_KEY_PATTERN.test(name),
        description,
        source: 'tools/validate-env.js',
      });
    }
  }

  const kms = result.backend.get('KMS_KEY_ID');
  if (kms) {
    kms.description = 'Alias for AWS_KMS_KEY_ARN; at least one of KMS_KEY_ID or AWS_KMS_KEY_ARN is required when KEY_MANAGEMENT_BACKEND=aws-kms.';
  }
  const kmsArn = result.backend.get('AWS_KMS_KEY_ARN');
  if (kmsArn) {
    kmsArn.description = 'AWS KMS key ARN; at least one of KMS_KEY_ID or AWS_KMS_KEY_ARN is required when KEY_MANAGEMENT_BACKEND=aws-kms.';
  }

  return result;
}

function parseExampleFile(relPath) {
  const full = path.join(ROOT, relPath);
  const keys = new Map();
  const values = [];
  if (!fs.existsSync(full)) return { keys, values, exists: false };
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*(#)?\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (m) {
      const value = m[3].trim();
      keys.set(m[2], { commented: Boolean(m[1]), value });
      if (value) values.push({ key: m[2], value });
    }
  }
  return { keys, values, exists: true };
}

const PLACEHOLDER_HINTS = /(example|placeholder|replace|your[-_]|changeme|redacted|xxxx|<[^>]+>|xxx|dummy|test[-_]?key|secret-key-min)/i;

function isLikelyRealSecret(value) {
  if (!value) return false;
  if (PLACEHOLDER_HINTS.test(value)) return false;
  const patterns = [
    /ghp_[A-Za-z0-9]{20,}/,
    /github_pat_[A-Za-z0-9_]{20,}/,
    /sk_(live|test)_[A-Za-z0-9]{16,}/,
    /AKIA[0-9A-Z]{16}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\bS[A-Z2-7]{55}\b/,
    /xox[baprs]-[A-Za-z0-9-]{10,}/,
    /SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/,
  ];
  return patterns.some((re) => re.test(value));
}

function escapeCell(text) {
  return String(text || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function renderDocs(discovered) {
  const lines = [];
  lines.push('# Environment Configuration Matrix');
  lines.push('');
  lines.push(
    '> Generated by `node tools/check-env-docs.js --write`. Do not edit by hand without updating the source or the checker will fail in CI.'
  );
  lines.push('');
  lines.push('This document is the single source of truth for environment variables across the AnchorPoint backend, dashboard, contracts/deployment tooling, and Docker Compose infrastructure.');
  lines.push('');
  lines.push('## Validation commands');
  lines.push('');
  lines.push('| Purpose | Command |');
  lines.push('| --- | --- |');
  lines.push('| Documentation / `.env.example` parity (CI gate) | `npm run validate-env-parity` |');
  lines.push('| Pre-deployment production environment validation | `npm run validate-env` |');
  lines.push('| Backend startup validation | `npm run build -w backend` / backend `env.ts` Zod schema |');
  lines.push('');
  lines.push('Backend startup validates `backend/src/config/env.ts` with Zod and exits on invalid configuration. `tools/validate-env.js` additionally enforces the production-only variables `JWT_SECRET`, `DATABASE_URL`, `REDIS_URL`, `STELLAR_NETWORK_PASSPHRASE`, and `PRODUCTION_CORS_ORIGINS`. The tables below are derived from those validators so documentation and startup checks stay aligned.');
  lines.push('');
  lines.push('## Environment matrix (development / staging / production)');
  lines.push('');
  lines.push('| Component | Development | Staging | Production |');
  lines.push('| --- | --- | --- | --- |');
  lines.push('| Backend | `backend/.env` copied from `backend/.env.example`; SQLite/Postgres local defaults, `NODE_ENV=development`, `STELLAR_NETWORK=testnet`, AWS KMS or Vault dev fallback key | Helm `values-staging.yaml` + secret `anchorpoint-staging-secrets` (compose/Helm secret keys: `REDIS_URL`, `DATABASE_URL`, `STELLAR_PASSPHRASE`, `STELLAR_DEPLOYER_SECRET`, `JWT_SECRET`), `NODE_ENV=production`, `STELLAR_NETWORK=testnet` | Helm `values-prod.yaml` + secret `anchorpoint-prod-secrets` (same secret keys), `NODE_ENV=production`, `STELLAR_NETWORK=mainnet`, secrets injected from AWS KMS/Vault, `DB_SSL_MODE=require` recommended |');
  lines.push('| Dashboard | `dashboard/.env` with `VITE_API_BASE_URL=http://localhost:3002`; Sentry/error reporting optional | Build-time `VITE_API_BASE_URL` pointing at staging API; `VITE_ERROR_REPORT_URL` / `VITE_SENTRY_DSN` optional | Build-time `VITE_API_BASE_URL` pointing at production API; error reporting recommended; no server secrets are exposed to Vite |');
  lines.push('| Contracts & deployment | `scripts/deploy-soroban-testnet.sh` with testnet RPC/passphrase and a test-only deployer key from your local secret store | Testnet/mainnet deployment variables via secret manager; never commit `SOROBAN_DEPLOYER_SECRET` | Mainnet deployment variables via secret manager / KMS; `SOROBAN_DEPLOYER_SECRET` injected at runtime only |');
  lines.push('| Docker Compose / infrastructure | Root `.env` copied from `.env.example` with strong `POSTGRES_PASSWORD` and `REDIS_PASSWORD` | Managed Postgres/Redis URLs and Alertmanager receivers injected by deployment platform | Managed Postgres/Redis URLs, PagerDuty/Slack secrets from secret manager |');
  lines.push('');

  for (const [component, meta] of Object.entries(COMPONENTS)) {
    const entries = discovered[component];
    lines.push(`## ${meta.label} (\`${meta.example}\`)`);
    lines.push('');
    lines.push('| Variable | Required | Default | Secret | Description |');
    lines.push('| --- | --- | --- | --- | --- |');
    const sorted = [...entries.values()].sort((a, b) =>
      a.description.localeCompare(b.description)
    );
    // Sort alphabetically by variable name for stable diffs
    const byName = [...entries.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [name, info] of byName) {
      lines.push(
        `| \`${name}\` | ${info.required ? 'Yes' : 'No'} | ${info.default ? `\`${escapeCell(info.default)}\`` : '—'} | ${info.secret ? 'Yes' : 'No'} | ${escapeCell(info.description)} |`
      );
    }
    lines.push('');
  }

  lines.push('## Secret handling');
  lines.push('');
  lines.push('- `.env.example` files must contain placeholders only; `npm run validate-env-parity` rejects real-looking tokens, Stellar secret seeds, private keys, and cloud keys.');
  lines.push('- Backend secrets are listed in `docs/KEY_MANAGEMENT.md` and should be injected via AWS KMS, HashiCorp Vault, Kubernetes Secrets, or your platform secret manager.');
  lines.push('- Dashboard variables are prefixed with `VITE_` and compiled into the client bundle — never place secrets in `dashboard/.env.example` or any `VITE_*` variable.');
  lines.push('');
  return lines.join('\n');
}

function writeExamples(discovered, checkOnly) {
  const issues = [];
  for (const [component, meta] of Object.entries(COMPONENTS)) {
    const entries = discovered[component];
    const rel = meta.example;
    const full = path.join(ROOT, rel);
    const parsed = parseExampleFile(rel);

    const missing = [...entries.keys()].filter((key) => !parsed.keys.has(key));
    if (missing.length) {
      if (checkOnly) {
        issues.push(`${rel} is missing: ${missing.join(', ')}`);
      } else {
        const additions = [];
        for (const key of missing) {
          const info = entries.get(key);
          if (info.default) {
            additions.push(`${key}=${info.default}`);
          } else if (info.required) {
            const placeholder = /SECRET|KEY|PASSWORD|TOKEN/i.test(key)
              ? 'replace-with-secret-placeholder'
              : /URL|ENDPOINT|SERVER/.test(key)
                ? 'https://example.com'
                : 'replace-me';
            additions.push(`${key}=${placeholder}`);
          } else {
            additions.push(`# ${key}=`);
          }
        }
        fs.mkdirSync(path.dirname(full), { recursive: true });
        let existing = parsed.exists ? fs.readFileSync(full, 'utf8') : '';
        if (!existing) {
          existing = `# ${meta.label} environment variables (see docs/ENVIRONMENT_MATRIX.md)\n`;
        }
        if (!existing.endsWith('\n')) existing += '\n';
        existing += `\n# Added for docs parity (Issue #1825)\n${additions.join('\n')}\n`;
        fs.writeFileSync(full, existing, 'utf8');
      }
    }

    if (!parsed.exists && checkOnly) {
      issues.push(`${rel} does not exist`);
      continue;
    }

    // Secret scan on existing example content (and newly written after write pass)
    const scanned = parseExampleFile(rel);
    for (const { key, value } of scanned.values) {
      if (isLikelyRealSecret(value)) {
        issues.push(`${rel}: ${key} looks like a real secret; replace with a placeholder`);
      }
    }
  }
  return issues;
}

function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const discovered = discoverEnv();
  const docPath = path.join(ROOT, 'docs/ENVIRONMENT_MATRIX.md');
  const rendered = renderDocs(discovered);

  if (write) {
    fs.mkdirSync(path.dirname(docPath), { recursive: true });
    fs.writeFileSync(docPath, rendered, 'utf8');
  }

  const issues = [];

  if (!fs.existsSync(docPath)) {
    issues.push('docs/ENVIRONMENT_MATRIX.md is missing (run: node tools/check-env-docs.js --write)');
  } else if (!write) {
    const current = fs.readFileSync(docPath, 'utf8').replace(/\r\n/g, '\n');
    if (current !== rendered.replace(/\r\n/g, '\n')) {
      issues.push('docs/ENVIRONMENT_MATRIX.md is out of date (run: node tools/check-env-docs.js --write)');
    }
  }

  issues.push(...writeExamples(discovered, !write));

  if (issues.length) {
    console.error('\nEnvironment documentation parity check FAILED:\n');
    for (const issue of issues) console.error(`  - ${issue}`);
    console.error('\nRun `node tools/check-env-docs.js --write` to regenerate docs/examples.\n');
    process.exit(1);
  }

  const totals = Object.entries(discovered)
    .map(([component, entries]) => `${component}=${entries.size}`)
    .join(', ');
  console.log(`Environment documentation parity check passed (${totals}).`);
}

if (require.main === module) {
  main();
}

module.exports = {
  discoverEnv,
  parseExampleFile,
  isLikelyRealSecret,
  renderDocs,
};
