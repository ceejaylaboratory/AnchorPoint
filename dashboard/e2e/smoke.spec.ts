import { expect, test, type Page } from '@playwright/test';

/**
 * Dashboard smoke suite.
 *
 * Runs against the local preview server with every backend call mocked, so the
 * suite proves that the core pages mount and navigate without needing the Node
 * API, a wallet extension or funded accounts. Keep the assertions structural
 * (headings, controls, landmarks) so the suite stays under its five-minute
 * budget; behaviour belongs to the unit and integration tests.
 */

const BRAND = 'AnchorPoint Smoke';
const MOCK_PUBLIC_KEY = 'GBRPYHIL2CI3FNQ4BXLFMNDLFIMPKVDTLVYS6KDRVREKMY47M0000000';

/** Each smoke test must finish quickly; a hang is a failure, not a retry. */
const SMOKE_TIMEOUT_MS = 45_000;

function jsonResponse(payload: unknown) {
  return {
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  };
}

/**
 * Stubs the API surface the dashboard touches on load. Playwright matches
 * routes in reverse registration order, so the catch-all is registered first
 * and the specific endpoints below win over it.
 */
async function mockBackend(page: Page): Promise<void> {
  await page.route('**/api/**', (route) => route.fulfill(jsonResponse({ data: {} })));
  await page.route('**/auth/**', (route) => route.fulfill(jsonResponse({ data: {} })));
  await page.route('**/contracts/**', (route) => route.fulfill(jsonResponse({ data: {} })));
  await page.route('**/api/config/ui', (route) =>
    route.fulfill(
      jsonResponse({
        data: {
          brandName: BRAND,
          primaryColor: '#3b82f6',
          accentColor: '#14b8a6',
          supportEmail: 'smoke@anchorpoint.local',
          fieldRequirements: { deposit: [], withdraw: [], kyc: [] },
        },
      }),
    ),
  );
  await page.route('**/api/config', (route) => route.fulfill(jsonResponse({ data: {} })));
  await page.route('**/api/transactions*', (route) =>
    route.fulfill(jsonResponse({ data: { transactions: [] } })),
  );
  await page.route('**/api/events*', (route) => route.fulfill(jsonResponse({ data: [] })));
  await page.route('**/api/notifications/**', (route) => route.fulfill(jsonResponse({ data: [] })));
  await page.route('**/api/staking/**', (route) => route.fulfill(jsonResponse({ data: {} })));

  // A minimal Freighter stand-in so the connect flow is exercised without an
  // installed extension.
  await page.addInitScript((publicKey: string) => {
    (window as unknown as Record<string, unknown>).freighterApi = {
      isConnected: async () => true,
      getPublicKey: async () => publicKey,
      getNetwork: async () => 'TESTNET',
    };
  }, MOCK_PUBLIC_KEY);
}

test.describe('Dashboard smoke', () => {
  test.beforeEach(async ({ page }) => {
    test.setTimeout(SMOKE_TIMEOUT_MS);
    await mockBackend(page);
  });

  test('landing renders the branded shell', async ({ page }) => {
    await page.goto('/');

    await expect(page.getByRole('heading', { name: BRAND })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect Wallet' })).toBeVisible();
  });

  test('login connects the wallet from the mocked extension', async ({ page }) => {
    await page.goto('/');

    await page.getByRole('button', { name: 'Connect Wallet' }).click();

    await expect(page.getByText('TESTNET public key')).toBeVisible();
    await expect(page.getByText(MOCK_PUBLIC_KEY.slice(0, 8))).toBeVisible();
  });

  test('dashboard overview mounts against the mock backend', async ({ page }) => {
    await page.goto('/');

    await expect(page.getByTestId('active-view')).toBeVisible();
    await expect(page.locator('main, #root')).toHaveCount(1);
  });

  test('history view renders its filters', async ({ page }) => {
    await page.goto('/');

    await page.getByRole('button', { name: 'History' }).click();

    await expect(page.getByRole('heading', { name: 'History' })).toBeVisible();
    await expect(page.getByPlaceholder('Search by ID, asset, type, or ref...')).toBeVisible();
  });

  test('settings view renders its configuration sections', async ({ page }) => {
    await page.goto('/');

    await page.getByRole('button', { name: 'Settings' }).click();

    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Branding Configuration' })).toBeVisible();
    await expect(page.locator('#brand-name')).toHaveValue(BRAND);
  });
});
