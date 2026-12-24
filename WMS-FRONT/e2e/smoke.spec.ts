import { test, expect, type Page } from '@playwright/test';

/**
 * End-to-end smoke: first-run bootstrap → dashboard → the eight lifecycle
 * stages → session persistence across a reload.
 *
 * Requires a production build (`npm run build`) so `preview` serves `dist/`.
 *
 * There are deliberately no hard-coded credentials here. The app ships without
 * seeded logins, so the smoke test drives the same first-run flow an operator
 * meets on a fresh warehouse tablet: the login screen reports that no
 * administrator exists, offers **Create administrator**, and closes that
 * door permanently once one account exists. The password below is generated per
 * run in a throwaway browser profile and is never a real credential.
 *
 * v3.3 note — sign-in is Telegram-only: an operator types a login ID and the
 * one-time code is delivered to their linked Telegram account, which a headless
 * CI profile cannot read. The smoke run therefore drives the first-run
 * bootstrap branch (a fresh browser profile has no administrator yet).
 *
 * The sign-in surface is wordmark-first: the <h1> is always the "YESI-WMS"
 * brand lockup and the mode is announced by the card's <h2> ("Log in",
 * "First-run setup", "New password", "Enter code"). Assertions therefore key
 * off the card heading (`headingOf`), never the <h1>.
 */

const ADMIN_USERNAME = 'e2e.floor.admin';

/**
 * A per-run throwaway password that satisfies `validatePasswordStrength`:
 * ≥10 characters, at least 3 of 4 character classes, not equal to the username
 * and not a common password.
 */
function throwawayPassword(): string {
  return `E2e!Floor-${Date.now().toString(36)}Aa9X`;
}

const CORE_ROUTES = [
  '/dock',
  '/inbound',
  '/qc',
  '/putaway',
  '/inventory',
  '/pick-pack',
  '/shipping',
  '/returns',
  '/cloud',
  '/guardian',
];

/** The card heading names the active sign-in mode; the <h1> is the brand. */
async function headingOf(page: Page): Promise<string> {
  return (await page.locator('h2').first().innerText()).trim();
}

/** Boots a fresh warehouse: creates the first administrator, or signs in if one exists. */
async function authenticate(page: Page, password: string): Promise<'bootstrap' | 'signin'> {
  await page.goto('/');
  // ProtectedRoute bounces an unauthenticated visitor to /login.
  await expect(page).toHaveURL(/\/login/, { timeout: 30_000 });
  await expect(page.locator('h2').first()).toBeVisible({ timeout: 30_000 });
  // The card heading starts as "Checking setup" until the bootstrap probe
  // finishes. Reading it earlier races the first-run switch to "First-run setup".
  await expect(page.getByText(/Checking secure sign-in setup/i)).toHaveCount(0, { timeout: 30_000 });
  await expect(page.locator('h2').first()).not.toHaveText(/Checking setup/i, { timeout: 30_000 });

  const heading = await headingOf(page);

  if (/First-run setup/i.test(heading)) {
    await expect(page.getByText(/Create the first administrator for/i)).toBeVisible();

    await expect(page.locator('input[autocomplete="username"]').first()).toHaveValue('vinoth');
    await expect(page.locator('input[type="email"]').first()).toHaveValue('vinoth@yesi.ae');
    await page.getByPlaceholder('floor.admin').fill(ADMIN_USERNAME);
    await page.getByPlaceholder('Floor Administrator').fill('E2E Floor Administrator');
    await page.locator('input[type="email"]').first().fill('e2e@yesi.example');

    // Bootstrap renders exactly two password fields: the new password and its
    // confirmation. Keep the locators DOM-attribute-specific so the confirmation
    // field cannot accidentally receive the password.
    const newPasswordFields = page.locator('input[autocomplete="new-password"]');
    await expect(newPasswordFields).toHaveCount(2);
    await newPasswordFields.nth(0).fill(password);
    await newPasswordFields.nth(1).fill(password);

    // The warehouse scope selector must be present and pre-filled: every screen
    // is bound to exactly one facility.
    const scope = page.locator('select');
    await expect(scope.first()).toBeVisible();
    expect((await scope.first().inputValue()).length).toBeGreaterThan(0);

    await page.getByRole('button', { name: /Create administrator/i }).click();
    await expect(page).toHaveURL(/\/($|\?)/, { timeout: 30_000 });
    return 'bootstrap';
  }

  // Telegram-only sign-in: the code goes to the operator's linked Telegram
  // account, which CI cannot read (and there is no password form to fall back
  // to — that escape hatch was removed in v3.3). A fresh profile always takes
  // the bootstrap branch above, so reaching here means the profile is already
  // provisioned; fail loudly instead of driving a removed flow.
  expect(heading, 'login screen heading').toMatch(/Log in|New password/i);
  throw new Error(
    'This profile already has an administrator. Telegram-only sign-in needs a Telegram app, ' +
      'so the smoke run must start from a fresh browser profile (bootstrap branch).',
  );
}

test.describe('WMS smoke flow', () => {
  test('first-run bootstrap, core lifecycle routes and session persistence', async ({ page }) => {
    const password = throwawayPassword();
    const mode = await authenticate(page, password);
    expect(mode, 'a fresh browser profile has no administrator, so bootstrap is expected').toBe('bootstrap');

    // The encrypted session envelope survives a reload without re-prompting.
    await page.reload();
    await expect(page).toHaveURL(/\/($|\?)/, { timeout: 30_000 });
    await expect(page.getByText(/something went wrong/i)).toHaveCount(0);

    // Walk every operational domain: no route may hit the error boundary, and
    // each must render real content for the single warehouse in scope.
    for (const route of CORE_ROUTES) {
      await page.goto(route);
      // The PWA service worker keeps connections warm, so `networkidle` may never
      // settle: bound the wait and carry on regardless.
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
      await expect(page.getByText(/something went wrong/i)).toHaveCount(0);
      const body = await page.locator('main, body').first().innerText();
      expect(body.length, `${route} rendered no content`).toBeGreaterThan(20);
    }

    // Guardian Ops Center: resolve an active scenario when one is offered.
    await page.goto('/guardian');
    const resolveBtn = page.getByRole('button', { name: /resolve|auto|apply/i }).first();
    if (await resolveBtn.count()) {
      await resolveBtn.click();
      await page.waitForTimeout(500);
      await expect(page.getByText(/something went wrong/i)).toHaveCount(0);
    }

    // Density toggle in the top bar.
    await page.goto('/');
    const densityBtn = page
      .locator('header button[title*="density" i], header button[title*="compact" i], header button[title*="comfortable" i]')
      .first();
    if (await densityBtn.count()) {
      await densityBtn.click();
      await page.waitForTimeout(200);
      await expect(page.getByText(/something went wrong/i)).toHaveCount(0);
    }
  });
});
