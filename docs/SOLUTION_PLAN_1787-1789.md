# Solution plan: issues #1787, #1788, #1789

Plan only. No source, test or config files change in this PR. Findings are from reading `dashboard/` and `backend/` at the current `main`.

## #1787 Persist and restore user preferences safely

**Where it stands.** `usePreferencesStore` in `dashboard/src/store/walletStore.ts` already persists theme, language, sidebar, default network, recent addresses and layout through `createSecureStorage`, and has `resetPreferences`. Missing:
- no `version` or `migrate`, so any shape change breaks old saved data;
- no validation of what is read back: `createEncryptedStorage.getItem` in `store/storage.ts` does `JSON.parse(decrypted) as T`, so a hand-edited or truncated value is trusted;
- `decrypt` returns `''` on failure, and `JSON.parse('')` throws. That is caught and returns `null`, so nothing crashes, but the user silently loses data with no log of why;
- the issue names a **currency** preference. `UserPreferences` has no such field.

**Steps.**
1. Add `currency` (a small union such as `'USD' | 'EUR' | ...`) to `UserPreferences` and `DEFAULT_PREFERENCES`.
2. Write a `zod` schema for `UserPreferences` (zod is already used in the backend) in `dashboard/src/store/preferencesSchema.ts`. Unknown or invalid fields fall back to defaults per field, so one bad field does not discard the rest.
3. In the persist options add `version: 1`, `migrate(persisted, version)` (version 0 is today's shape; add `currency`) and a `merge` that runs the schema and falls back to defaults on failure.
4. In `getItem`, treat an empty decrypt result as "no data" and `console.warn` once, instead of throwing into the catch.
5. Keep `resetPreferences` and expose it in `SettingsView.tsx` if it is not already there.

**Tests** (`walletStore.test.ts` or a new `preferences.test.ts`): corrupt localStorage (garbage, truncated JSON, wrong types) leaves the app on defaults without throwing; set, reload, value persists; a version-0 blob migrates and gains `currency`; reset restores defaults.

## #1788 Review step for irreversible transactions

**Where it stands.** `WithdrawalFlow.tsx` has four steps (asset, amount, anchor webview, confirmation) and an optional biometric confirmation for high-value withdrawals. `ConfirmModal.tsx` exists and is used in `AdminControls`, `AdminWidgets` and `NetworkSelector`. There is no summary showing amount, asset, destination, fees and network before submit, and the biometric step only applies above a threshold. I found no send or stake flow in `dashboard/src/components`, so withdraw is the only irreversible flow today.

**Steps.**
1. Add `TransactionReviewModal.tsx` (built on `Modal`/`ConfirmModal`) that takes `{ amount, asset, destination, fee, network }` and shows them as a labelled list. It has "Confirm" and "Cancel" buttons.
2. In `WithdrawalFlow.tsx`, open it before the submit call. Confirm runs the existing submit (and biometric check where required); Cancel closes it and calls nothing.
3. After submit, show the final success or failure state with the existing result message pattern.
4. Keep the component generic so a future send or stake flow can reuse it.

**Tests:** modal shows every field; Cancel does not call the submit function; Confirm calls it once; double-click on Confirm submits once; failure shows an error state.

## #1789 Maintenance and feature-disabled states

**Where it stands.** The backend has `GET /feature-flags` (`feature-flags.route.ts`) with flags such as `sep6.enabled`, `sep6.deposit` and `sep6.withdraw`. The dashboard only uses it in the admin widget (`AdminWidgets.tsx`). `CircuitBreakerBanner.tsx` is an existing banner pattern with a retry control. Nothing reads flags for normal users or handles a 503.

**Steps.**
1. Add a `useFeatureFlags` hook that fetches the flags once and on a slow interval, with a timeout. Network errors and 503 resolve to a `{ status: 'unavailable' }` value, never a throw.
2. Add `MaintenanceBanner.tsx` modelled on `CircuitBreakerBanner`: message, retry button and a support link (use a config value, not a hard-coded address).
3. Wrap affected actions (deposit, withdraw) so a disabled flag shows the banner and disables the control with an explanatory `aria-describedby`.
4. Treat an unknown flag as enabled, so a missing flag never locks users out.

**Tests:** flag off renders the banner and a disabled button; 503 and network error render the unavailable state without an uncaught error; retry refetches; flag on renders the normal UI.

## Order and risk
- #1787 first, because it is self-contained.
- #1788 and #1789 both touch `WithdrawalFlow.tsx`, so land them in separate PRs to avoid conflicts.
- The `currency` choice (which codes) is a product decision to confirm before coding.

## Not verified
Nothing was built or run. File and line references are from reading the code only.

## Not part of this plan
#439 (job assignment) was in the same message but belongs to `Decentralized-Freelance-Payment-Platform`; it is covered by PR #1 there.
