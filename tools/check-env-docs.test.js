'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  discoverEnv,
  parseExampleFile,
  isLikelyRealSecret,
  renderDocs,
} = require('./check-env-docs.js');

const ROOT = path.resolve(__dirname, '..');

test('discovers env vars for every component', () => {
  const env = discoverEnv();
  assert.ok(env.backend.size > 100, 'backend vars discovered');
  assert.ok(env.dashboard.has('VITE_API_BASE_URL'));
  assert.ok(env.contracts.has('SOROBAN_RPC_URL'));
  assert.ok(env.contracts.has('SOROBAN_DEPLOYER_SECRET'));
  assert.ok(env.compose.has('POSTGRES_PASSWORD'));
  assert.ok(env.compose.has('REDIS_PASSWORD'));

  // Production validator keys are documented as required
  assert.equal(env.backend.get('JWT_SECRET').required, true);
  assert.equal(env.backend.get('PRODUCTION_CORS_ORIGINS').required, true);
  assert.equal(env.backend.get('SOROBAN_DEPLOYER_SECRET'), undefined);
  assert.equal(env.contracts.get('SOROBAN_DEPLOYER_SECRET').secret, true);
});

test('every .env.example contains all discovered vars for its component', () => {
  const env = discoverEnv();
  const examples = {
    backend: 'backend/.env.example',
    dashboard: 'dashboard/.env.example',
    contracts: 'contracts/.env.example',
    compose: '.env.example',
  };
  for (const [component, rel] of Object.entries(examples)) {
    const parsed = parseExampleFile(rel);
    assert.ok(parsed.exists, `${rel} exists`);
    const missing = [...env[component].keys()].filter((k) => !parsed.keys.has(k));
    assert.deepEqual(missing, [], `${rel} missing keys`);
  }
});

test('generated docs match docs/ENVIRONMENT_MATRIX.md', () => {
  const env = discoverEnv();
  const expected = renderDocs(env).replace(/\r\n/g, '\n');
  const actual = fs
    .readFileSync(path.join(ROOT, 'docs/ENVIRONMENT_MATRIX.md'), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.equal(actual, expected);
});

test('secret scanner flags real-looking values and allows placeholders', () => {
  assert.equal(isLikelyRealSecret('ghp_' + 'A'.repeat(36)), true);
  assert.equal(isLikelyRealSecret('S' + 'A'.repeat(55)), true);
  assert.equal(isLikelyRealSecret('AKIA' + 'B'.repeat(16)), true);
  assert.equal(isLikelyRealSecret('-----BEGIN PRIVATE KEY-----'), true);
  assert.equal(isLikelyRealSecret('replace-with-a-strong-local-password'), false);
  assert.equal(isLikelyRealSecret('your-secret-key-min-8-chars'), false);
  assert.equal(isLikelyRealSecret('https://example.com/hook'), false);
});

test('example files contain no real secrets', () => {
  for (const rel of ['backend/.env.example', 'dashboard/.env.example', 'contracts/.env.example', '.env.example']) {
    const parsed = parseExampleFile(rel);
    for (const { key, value } of parsed.values) {
      assert.equal(isLikelyRealSecret(value), false, `${rel}:${key} must be a placeholder`);
    }
  }
});
