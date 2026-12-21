# Solution plan: issues #1783, #1784, #1785

Plan only. No source, test, workflow or config files change in this PR. Findings are from reading `dashboard/` at the current `main`; nothing was built or run. (#1783 was pasted twice in the request; it is treated as one issue.)

## #1783 Stale chart data when switching assets or time ranges

**Where it stands.** `dashboard/src/hooks/usePriceHistory.ts` already does most of what the issue asks:
- the effect depends on `sourceAsset`, `destinationAsset`, `duration` and `refreshInterval`, so a change re-runs the request;
- it calls `setData(null)` on a change, so the old asset's data is dropped;
- each run owns an `AbortController` and an `isMounted` flag, and the cleanup aborts the previous request, so a late response from the old selection cannot call `setData`;
- the loading state is on for a fresh request and left alone for background refreshes.

So on a read-through, the "out-of-order responses overwrite the latest selection" bug does not reproduce in this hook. Not yet confirmed by running it.

**What is missing.**
1. There is **no test** for the hook (no `usePriceHistory.test.ts` in `src/hooks`), which is the third acceptance criterion.
2. `PriceChart.tsx` is the only caller I found. `MetricsChart.tsx` and `ThroughputChart.tsx` are also charts, and I did not read how they fetch. If they fetch in their own effects, they may lack the abort and reset logic.
3. The `finally` block depends on `isMounted` to skip `setLoading(false)` for an aborted request. That works, but it is easy to break in a refactor, so a test should pin it.

**Steps.**
1. Write `usePriceHistory.test.ts` with `renderHook` and a mocked `fetch`: (a) changing the asset triggers a new request and clears old data; (b) resolve request A after request B and assert the hook still shows B; (c) the aborted request does not set an error; (d) a background refresh keeps the current data and does not flip `loading`; (e) unmount aborts.
2. Read `MetricsChart.tsx` and `ThroughputChart.tsx`. If either fetches in an effect without an abort, move them onto the same pattern (a small shared `useAbortableFetch`, or the same structure as this hook).
3. Add a visible loading state during refetch in any chart that lacks one.

**Risk.** Low. If the new tests pass without any code change, the issue is mostly a test-coverage gap and the PR can say so.

## #1784 i18n foundation

**Where it stands.** An i18n foundation already exists, and it is not `react-i18next`:
- `src/i18n/config.tsx` is a hand-written provider with `t(key, params)`, `{{param}}` interpolation, `changeLanguage`, browser-language detection with a fallback, and right-to-left support (`ar`, `he`).
- Locale files: `en.json` and `es.json` have 229 lines each, `fr.json` and `pt.json` 120, `ar.json` and `he.json` 52.
- A language selector is in `App.tsx` and `SettingsView.tsx`.
- Only 8 of about 64 component files call `useTranslation`, including `DepositForm`, `KycForm` and `SettingsView`.
- I found no documentation on adding a translation (a search of `docs/`, the README and `CONTRIBUTING.md` found nothing).

**What is missing against the acceptance criteria.**
1. **Core-flow strings.** English resources are not complete for auth, KYC, payments and errors, because most components still use hard-coded text.
2. **Docs** explaining how to add a translation.
3. A guard against missing keys and drifting locale files.

**Decision for the maintainers.** Keep the custom provider (no new dependency, already tested in `config.test.tsx`) or move to `react-i18next` (plural rules, lazy-loaded namespaces, a larger ecosystem). The plan recommends keeping the custom provider and extending it only if plurals or lazy loading become necessary, because replacing it would touch every translated component.

**Steps.**
1. Inventory hard-coded strings in the core flows (wallet connect and auth, `KycForm` and `KycStatusView`, `DepositForm`, `WithdrawalFlow`, `SEP24Flow`, shared error messages) and move them into `en.json` under per-flow keys.
2. Convert those components to `t()`, one flow per commit.
3. Make `en.json` the source of truth. Add a test that fails when any locale has a key that `en` lacks, and reports keys a locale is missing (as a warning, since fr, pt, ar and he are partial).
4. Write `dashboard/docs/translations.md`: where the files are, key naming, how to add a language (file, `Language` type, `resources` map, `RTL_LANGUAGES` if it is right-to-left), and how to run the key check.
5. Confirm the fallback chain: a missing key in a locale falls back to English, then to the key itself.

**Risk.** Large diff if done in one PR. Split by flow.

## #1785 Performance budget and bundle analysis

**Where it stands.**
- Route-level code splitting is already in place: `App.tsx` lazy-loads `DashboardOverview`, `TransactionHistory`, `SEP24Flow`, `KycStatusView`, the notification views, `Sep38QuotePanel`, `ServiceStatusPanel` and `SettingsView`.
- `vite.config.ts` already defines `manualChunks` for `vendor-charts`, `vendor-stellar` and `vendor-ui`.
- CI (`.github/workflows/dashboard.yml`) runs lint and `npm run build -w dashboard`, but there is **no bundle analyzer, no size budget and no report**. I found no `size-limit`, `visualizer` or `chunkSizeWarningLimit`.
- Images and fonts: the only `<img>` uses are the logo and the KYC upload previews; I found no web-font imports. So the image and font work is small.

**Steps.**
1. Add `rollup-plugin-visualizer` as a dev dependency, enabled by an env flag (`ANALYZE=1`) and an `npm run analyze` script, writing `dashboard/dist/stats.html`.
2. Build once on `main` and record the gzip size of the entry chunk and each vendor chunk. Set budgets slightly above those numbers (for example +10%), not guessed ones.
3. Add a budget check. Either `size-limit` with a config file, or a small Node script that reads `dist/assets/*.js`, gzips them and compares them with a `bundle-budget.json`. Fail CI when a chunk exceeds its budget and print a table of sizes.
4. In `dashboard.yml`, run the analyzer build after the existing build, upload `stats.html` as an artifact, and post the size table to the job summary.
5. Look at what is still in the entry chunk using the report. Candidates are `@stellar/stellar-sdk`, the wallet kits (`@creit.tech`, `@albedo-link`, Ledger) and `framer-motion`. Load wallet kits and the chart library only when the user opens the screen that needs them (dynamic `import()`).
6. Check `lodash`-style transitive dependencies in the report before removing any package.

**Risk.** A budget set before measuring will either fail immediately or never fail. Measure first, in the same PR. Wallet-kit lazy loading touches the connect flow, so it needs a manual test.

## Order
1. #1783 tests first: small and independent.
2. #1785 analyzer and budget: CI only, plus a measurement.
3. #1784 string extraction: largest, split by flow. It also changes many component files, so land it after #1785's lazy-loading change to avoid conflicts.

## Not verified
Nothing was built or run. The claim that the price hook has no stale-data bug is from reading the code. The behaviour of `MetricsChart` and `ThroughputChart`, the actual bundle sizes, and which strings remain hard-coded all need checking against a running build.
