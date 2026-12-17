# Dashboard Smoke Tests

Playwright smoke suite that boots the dashboard against a **mocked backend**, so a
failure means a page stopped rendering rather than an environment problem.

## What is covered

| Test | Page / area | Assertion |
| --- | --- | --- |
| `landing renders the branded shell` | Landing | Branded heading from `GET /api/config/ui` and the Connect Wallet control |
| `login connects the wallet from the mocked extension` | Login | Public key + network shown after connecting the injected Freighter stand-in |
| `dashboard overview mounts against the mock backend` | Dashboard | Active view region mounts |
| `history view renders its filters` | History | History heading and the search control |
| `settings view renders its configuration sections` | Settings | Settings heading, branding section and the synced brand field |

## Running locally

```bash
# from the repository root — installs workspace deps first
npm install

# all Playwright specs (chromium, firefox, webkit)
npm run test:e2e

# only the smoke suite, on chromium
npm run test:browser -w dashboard -- e2e/smoke.spec.ts --project=chromium
```

The Playwright config starts Vite on `http://127.0.0.1:4173` by itself; no
backend, Stellar account or wallet extension is required.

## Mock backend contract

`e2e/smoke.spec.ts` intercepts every `**/api/**`, `**/auth/**` and
`**/contracts/**` request. Anything not given an explicit body returns
`{ "data": {} }`, and the endpoints the dashboard reads on mount return:

- `GET /api/config/ui` — brand name, colors, support email, field requirements
- `GET /api/config` — empty config so no status banner is shown
- `GET /api/transactions` — `{ data: { transactions: [] } }`
- `GET /api/events`, `GET /api/notifications/*` — empty lists
- `GET /api/staking/*` — empty object

Add new routes to that list when a page starts fetching on mount; an unmocked
call would otherwise hit the preview server and 404.

## Artifacts and runtime budget

`playwright.config.ts` keeps traces, a screenshot and a video for every failed
test in `dashboard/test-results`, and writes an HTML report to
`dashboard/playwright-report`. The `Dashboard QA` workflow runs the suite in the
`Dashboard Smoke (mock backend)` job with a 10-minute job timeout and uploads
those artifacts only on failure.

Each smoke test has a 45-second cap and the whole suite runs on one browser, so
the target is well under five minutes. Keep new smoke assertions structural —
deep behaviour belongs in the Vitest unit tests or the cross-browser suite.
