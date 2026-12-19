import { chromium } from 'playwright';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const require = createRequire(import.meta.url);
const AXE_PATH = require.resolve('axe-core/axe.min.js');

const BASE_URL = process.env.AUDIT_BASE_URL || 'http://127.0.0.1:3000';
const SHOT_DIR =
  process.env.AUDIT_SCREENSHOT_DIR || path.join(os.tmpdir(), 'zkr-frontend-audit');

const CUSTOMER_EMAIL = 'customer@zkrstore.com';
const CUSTOMER_PASSWORD = process.env.SEED_DEMO_PASSWORD || '';
const ADMIN_EMAIL_ONE = process.env.AUDIT_ADMIN_EMAIL_ONE || '';
const ADMIN_EMAIL_TWO = process.env.AUDIT_ADMIN_EMAIL_TWO || '';
const ADMIN_PASSWORD =
  process.env.AUDIT_ADMIN_PASSWORD || process.env.SEED_ADMIN_PASSWORD || '';

const failures = [];
const checks = [];
const expectedConsoleStatuses = new WeakMap();

function expectConsoleStatus(page, status) {
  if (!expectedConsoleStatuses.has(page)) {
    expectedConsoleStatuses.set(page, new Set());
  }
  expectedConsoleStatuses.get(page).add(status);
}

function check(condition, message) {
  if (condition) {
    checks.push(message);
  } else {
    failures.push(message);
  }
}

function attachWatchers(page, label) {
  page.on('pageerror', (error) => {
    failures.push(`[${label}] page error: ${error.message}`);
  });
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (text.includes('favicon')) return;
    const expected = expectedConsoleStatuses.get(page);
    if (
      expected &&
      Array.from(expected).some((status) =>
        text.includes(`status of ${status}`)
      )
    ) {
      return;
    }
    failures.push(`[${label}] console error: ${text}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 500) {
      failures.push(`[${label}] HTTP ${response.status()}: ${response.url()}`);
    }
  });
  page.on('requestfailed', (request) => {
    const failureText = request.failure()?.errorText || '';
    if (failureText.includes('ERR_ABORTED')) return;
    failures.push(`[${label}] request failed: ${request.url()} (${failureText})`);
  });
}

async function settle(page) {
  await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(350);
}

async function goto(page, label, pathname) {
  const response = await page.goto(`${BASE_URL}${pathname}`, {
    waitUntil: 'domcontentloaded',
    timeout: 30000,
  });
  check(
    response && response.status() < 400,
    `[${label}] ${pathname} returned HTTP ${response?.status()}`
  );
  await settle(page);
}

async function inspectPage(page, label, name) {
  const brokenImages = await page.evaluate(() =>
    Array.from(document.images)
      .filter((img) => img.complete && img.naturalWidth === 0)
      .map((img) => img.currentSrc || img.src)
  );
  if (brokenImages.length > 0) {
    failures.push(
      `[${label}] ${name} has broken images: ${brokenImages.join(', ')}`
    );
  } else {
    checks.push(`[${label}] ${name} has no broken images`);
  }

  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (overflow.scrollWidth > overflow.innerWidth + 2) {
    failures.push(
      `[${label}] ${name} overflows horizontally (${overflow.scrollWidth}px > ${overflow.innerWidth}px)`
    );
  } else {
    checks.push(
      `[${label}] ${name} fits horizontally (${overflow.scrollWidth}px <= ${overflow.innerWidth}px)`
    );
  }

  await page.screenshot({
    path: path.join(SHOT_DIR, `${name}.png`),
    fullPage: true,
  });
}

async function runAxe(page, label, name) {
  await page.addScriptTag({ path: AXE_PATH });
  const result = await page.evaluate(async () => {
    if (!window.axe) throw new Error('axe-core did not load');
    return window.axe.run(document, {
      runOnly: {
        type: 'tag',
        values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
      },
    });
  });
  const violations = result.violations || [];
  if (violations.length === 0) {
    checks.push(`[a11y] ${label} ${name} has no axe WCAG A/AA violations`);
  } else {
    const details = violations
      .map(
        (violation) =>
          `${violation.id} (${violation.impact}, ${violation.nodes.length} node(s)): ` +
          violation.nodes
            .slice(0, 3)
            .map((node) => node.target?.join(' ') || 'unknown')
            .join(', ')
      )
      .join(' | ');
    failures.push(`[a11y] ${label} ${name} axe violations: ${details}`);
  }
  return violations;
}

async function login(page, email, password, redirectPath) {
  await goto(page, 'auth', `/login?redirect=${encodeURIComponent(redirectPath)}`);
  await page.locator('#login-email').fill(email);
  await page.locator('#login-password').fill(password);
  await page.locator('main form button[type="submit"]').click();
  await page
    .waitForURL(
      (url) => {
        const pathname = new URL(url).pathname;
        return pathname.startsWith('/account') || pathname.startsWith('/admin');
      },
      { timeout: 20000 }
    )
    .catch(() => {});
  await settle(page);
}

async function setTheme(page, theme) {
  await page.evaluate((value) => {
    localStorage.setItem('theme', value);
  }, theme);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await settle(page);
}

async function main() {
  if (!CUSTOMER_PASSWORD || !ADMIN_EMAIL_ONE || !ADMIN_EMAIL_TWO || !ADMIN_PASSWORD) {
    throw new Error(
      'Audit seed credentials and two disposable admin emails are required.'
    );
  }
  await mkdir(SHOT_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  try {
    // ---------- Desktop customer journey ----------
    const desktop = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await desktop.newPage();
    attachWatchers(page, 'desktop');

    await goto(page, 'desktop', '/');
    check(
      (await page.locator('h1').count()) > 0,
      '[desktop] homepage renders a main heading'
    );
    check(
      (await page.locator('a[href="/admin"]').count()) === 0,
      '[desktop] storefront does not show admin links to guests'
    );
    await inspectPage(page, 'desktop', 'home-desktop');
    await runAxe(page, 'desktop', 'home-dark');

    // Skip link must be the first keyboard stop and jump to main content.
    await page.keyboard.press('Tab');
    check(
      (await page.evaluate(() => document.activeElement?.textContent?.trim())) ===
        'Skip to content',
      '[desktop] first Tab focuses the skip link'
    );
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    check(
      new URL(page.url()).hash === '#main-content',
      '[desktop] skip link moves to main content'
    );

    // Command palette: dialog semantics, focus trap, Escape and focus return.
    const searchTrigger = page.locator('[data-search-trigger="desktop"]').first();
    await searchTrigger.click();
    const commandDialog = page.getByRole('dialog', { name: 'Search catalog' });
    await commandDialog
      .waitFor({ state: 'visible', timeout: 5000 })
      .catch(() => {});
    check(
      await commandDialog.isVisible().catch(() => false),
      '[desktop] command palette opens as a labelled dialog'
    );
    check(
      await page.evaluate(
        () => !!document.activeElement?.closest('[role="dialog"]')
      ),
      '[desktop] command palette moves focus inside the dialog'
    );
    await page.keyboard.press('Shift+Tab');
    check(
      await page.evaluate(
        () => !!document.activeElement?.closest('[role="dialog"]')
      ),
      '[desktop] command palette keeps Shift+Tab focus inside the dialog'
    );
    await page.keyboard.press('Escape');
    await commandDialog
      .waitFor({ state: 'hidden', timeout: 3000 })
      .catch(() => {});
    await page.waitForTimeout(250);
    check(
      !(await commandDialog.isVisible().catch(() => false)),
      '[desktop] Escape closes the command palette'
    );
    check(
      await page.evaluate(() =>
        (document.activeElement?.getAttribute('data-search-trigger') || '') ===
        'desktop'
      ),
      '[desktop] closing the command palette returns focus to its trigger'
    );

    // Login with an open-redirect attempt; must stay on this origin.
    await login(page, CUSTOMER_EMAIL, CUSTOMER_PASSWORD, '//evil.example');
    const afterLogin = new URL(page.url());
    check(
      afterLogin.origin === BASE_URL && afterLogin.pathname.startsWith('/account'),
      `[desktop] safe redirect after login (got ${afterLogin.href})`
    );
    await inspectPage(page, 'desktop', 'account-desktop');

    // Theme toggle switches between the two supported themes.
    await goto(page, 'desktop', '/');
    const themeButton = page.getByRole('button', {
      name: 'Switch to light theme',
    });
    check(
      (await themeButton.count()) === 1,
      '[desktop] dark theme exposes the light-theme toggle'
    );
    if ((await themeButton.count()) === 1) {
      await themeButton.click();
      await page.waitForTimeout(300);
      check(
        await page.evaluate(
          () => !document.documentElement.classList.contains('dark')
        ),
        '[desktop] theme toggle switches to light theme'
      );
      await page
        .getByRole('button', { name: 'Switch to dark theme' })
        .click();
      await page.waitForTimeout(300);
      check(
        await page.evaluate(() =>
          document.documentElement.classList.contains('dark')
        ),
        '[desktop] theme toggle switches back to dark theme'
      );
    }

    await goto(page, 'desktop', '/products');
    const productLinks = await page.locator('a[href^="/products/"]').count();
    check(productLinks > 0, '[desktop] product catalog shows product links');
    await inspectPage(page, 'desktop', 'products-desktop');
    await runAxe(page, 'desktop', 'products-dark');

    await goto(page, 'desktop', '/products/iphone-15-pro-max');
    check(
      (await page.getByRole('heading', { name: /iPhone 15 Pro Max/i }).count()) > 0,
      '[desktop] product detail renders product heading'
    );
    check(
      (await page.getByText('No customer reviews yet.').count()) > 0,
      '[desktop] product detail renders empty reviews state'
    );
    const addToCart = page.getByRole('button', { name: 'Add to Cart', exact: true });
    check((await addToCart.count()) === 1, '[desktop] product has Add to Cart button');
    if ((await addToCart.count()) === 1) {
      await addToCart.click();
      await page.waitForTimeout(500);
    }
    await inspectPage(page, 'desktop', 'product-desktop');

    await goto(page, 'desktop', '/cart');
    check(
      (await page.getByText('iPhone 15 Pro Max').count()) > 0,
      '[desktop] cart shows added product'
    );
    const increase = page
      .locator('button[aria-label="Increase quantity"]')
      .first();
    if ((await increase.count()) > 0) {
      await increase.click();
      await page.waitForTimeout(400);
    }
    const cartTextTwo = await page.locator('main').innerText();
    check(
      cartTextTwo.includes('$2,398.00') &&
        cartTextTwo.includes('$239.80') &&
        cartTextTwo.includes('$2,637.80'),
      '[desktop] cart quantity and totals recalculate (2,398.00 + 239.80 = 2,637.80)'
    );

    // Variant product with real variants, approved review and disabled out-of-stock option.
    await goto(page, 'desktop', '/products/audit-variant-sneaker');
    check(
      (await page.getByRole('heading', { name: /Audit Variant Sneaker/i }).count()) > 0,
      '[desktop] variant product renders heading'
    );
    check(
      (await page.getByText('Comfortable audit sneaker with reliable sizing.').count()) > 0,
      '[desktop] approved review renders on product detail'
    );
    check(
      (await page.getByText('5.0 (1 review)').count()) > 0,
      '[desktop] review summary renders review count'
    );
    check(
      (await page.getByText('Select an option to see availability').count()) > 0,
      '[desktop] variant product asks for an option before purchase'
    );
    const variantAdd = page.getByRole('button', { name: 'Add to Cart', exact: true });
    check(
      (await variantAdd.count()) === 1 && (await variantAdd.isDisabled()),
      '[desktop] Add to Cart is disabled until a variant is selected'
    );
    const sizeNine = page.getByRole('button', { name: 'Size 9', exact: true });
    const sizeTen = page.getByRole('button', { name: /Size 10/i });
    check(
      (await sizeNine.count()) === 1 && !(await sizeNine.isDisabled()),
      '[desktop] in-stock variant is selectable'
    );
    check(
      (await sizeTen.count()) === 1 && (await sizeTen.isDisabled()),
      '[desktop] out-of-stock variant is disabled'
    );
    await sizeNine.click();
    await page.waitForTimeout(250);
    check(
      (await sizeNine.getAttribute('aria-pressed')) === 'true',
      '[desktop] selecting a variant sets aria-pressed'
    );
    check(
      (await page.getByText('In Stock (5 available)').count()) > 0,
      '[desktop] selecting a variant updates availability'
    );
    check(
      !(await variantAdd.isDisabled()),
      '[desktop] Add to Cart enables after selecting an in-stock variant'
    );
    await variantAdd.click();
    await page.waitForTimeout(500);
    await inspectPage(page, 'desktop', 'product-variant-dark');
    await runAxe(page, 'desktop', 'product-variant-dark');

    await goto(page, 'desktop', '/cart');
    const cartTextVariant = await page.locator('main').innerText();
    check(
      cartTextVariant.includes('Audit Variant Sneaker — Size 9'),
      '[desktop] cart shows selected variant by name'
    );
    check(
      cartTextVariant.includes('$2,518.00') &&
        cartTextVariant.includes('$251.80') &&
        cartTextVariant.includes('$2,769.80'),
      '[desktop] cart totals include the variant price (2,518.00 + 251.80 = 2,769.80)'
    );
    await inspectPage(page, 'desktop', 'cart-desktop');
    await runAxe(page, 'desktop', 'cart-dark');

    await goto(page, 'desktop', '/checkout');
    for (const label of [
      'Full name',
      'Email',
      'Phone',
      'Street address',
      'City',
      'Postal code',
    ]) {
      check(
        (await page.locator('main').getByLabel(label, { exact: true }).count()) === 1,
        `[desktop] checkout field is labelled: ${label}`
      );
    }
    check(
      (await page.getByText('iPhone 15 Pro Max').count()) > 0,
      '[desktop] checkout displays the cart item'
    );
    check(
      (await page.locator('main').innerText()).includes('$2,769.80'),
      '[desktop] checkout displays the calculated cart total'
    );
    await inspectPage(page, 'desktop', 'checkout-desktop');
    await runAxe(page, 'desktop', 'checkout-dark');

    await goto(page, 'desktop', '/checkout/cancel');
    check(
      (await page.getByRole('link', { name: 'Continue shopping' }).count()) === 1,
      '[desktop] cancel page offers Continue shopping'
    );
    check(
      (await page.getByRole('link', { name: 'View my orders' }).count()) === 1,
      '[desktop] cancel page offers View my orders'
    );
    await inspectPage(page, 'desktop', 'checkout-cancel-desktop');

    await goto(page, 'desktop', '/checkout/success');
    check(
      (await page.getByRole('heading', { name: /Payment processing/i }).count()) > 0,
      '[desktop] checkout success without proof shows neutral pending state'
    );

    await goto(page, 'desktop', '/track-order');
    check(
      (await page.locator('main').getByLabel('Order Number', { exact: true }).count()) === 1 &&
        (await page.locator('main').getByLabel('Email', { exact: true }).count()) === 1,
      '[desktop] track order form fields are labelled'
    );
    await inspectPage(page, 'desktop', 'track-order-desktop');

    await goto(page, 'desktop', '/account/orders');
    check(
      (await page.getByRole('heading', { name: /^My Orders$/i }).count()) > 0,
      '[desktop] account orders page renders heading'
    );
    await inspectPage(page, 'desktop', 'account-orders-desktop');
    await runAxe(page, 'desktop', 'account-orders-dark');

    // Customer order detail states and unpaid cancellation.
    await goto(page, 'desktop', '/account/orders/AUDIT-UNPAID-0001');
    check(
      (await page.getByRole('heading', { name: /Order #AUDIT-UNPAID-0001/i }).count()) > 0,
      '[desktop] customer order detail renders unpaid order'
    );
    check(
      (await page.getByText('Payment pending', { exact: true }).count()) > 0,
      '[desktop] pending order shows payment pending badge'
    );
    const cancelUnpaid = page.getByRole('button', { name: 'Cancel unpaid order' });
    check(
      (await cancelUnpaid.count()) === 1,
      '[desktop] unpaid order offers customer cancellation'
    );
    if ((await cancelUnpaid.count()) === 1) {
      await cancelUnpaid.click();
      await page
        .getByText('Unpaid order cancelled and reserved stock released.')
        .waitFor({ state: 'visible', timeout: 10000 })
        .catch(() => {});
      await page
        .waitForFunction(
          () => {
            const main = document.querySelector('main');
            if (!main) return false;
            const text = main.innerText || '';
            return (
              text.includes('Cancelled') &&
              !text.includes('Cancel unpaid order')
            );
          },
          null,
          { timeout: 15000 }
        )
        .catch(() => {});
      await page.waitForTimeout(350);
      const unpaidAfterCancel = await page.locator('main').innerText();
      check(
        unpaidAfterCancel.includes('Cancelled') &&
          !unpaidAfterCancel.includes('Cancel unpaid order'),
        '[desktop] customer cancellation updates the order to Cancelled and hides the button'
      );
    }

    await goto(page, 'desktop', '/account/orders/AUDIT-PAID-0001');
    const paidOrderText = await page.locator('main').innerText();
    check(
      paidOrderText.includes('Order #AUDIT-PAID-0001') &&
        (await page.getByText('Paid', { exact: true }).count()) >= 2,
      '[desktop] paid order detail shows order and payment Paid badges'
    );
    check(
      paidOrderText.includes('$250.00') &&
        !paidOrderText.includes('Cancel unpaid order'),
      '[desktop] paid order shows total and no unpaid-cancel action'
    );

    await goto(page, 'desktop', '/account/orders/AUDIT-REVIEW-0001');
    const reviewOrderText = await page.locator('main').innerText();
    check(
      reviewOrderText.includes('Payment verification is under review.'),
      '[desktop] needs-review order detail shows the review notice'
    );

    await goto(page, 'desktop', '/account/orders/AUDIT-FAILED-0001');
    const failedOrderText = await page.locator('main').innerText();
    check(
      failedOrderText.includes('Payment failed') && failedOrderText.includes('Failed'),
      '[desktop] failed payment order detail shows failed badges'
    );

    await goto(page, 'desktop', '/account/orders/AUDIT-PARTIAL-0001');
    const partialOrderText = await page.locator('main').innerText();
    check(
      partialOrderText.includes('Partially refunded') &&
        partialOrderText.includes('Refunds') &&
        partialOrderText.includes('$50.00 USD') &&
        partialOrderText.includes('SUCCEEDED'),
      '[desktop] partially refunded order detail shows refund history'
    );

    // Authorization and validation errors through the same-origin API.
    const customerRefund = await desktop.request.post(
      `${BASE_URL}/api/admin/refunds`,
      {
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({
          orderNumber: 'AUDIT-PAID-0001',
          amountMinor: 100,
          currency: 'USD',
          idempotencyKey: 'audit-customer-forbidden',
        }),
      }
    );
    check(
      customerRefund.status() === 403,
      `[desktop] customer admin refund API returns 403 (got ${customerRefund.status()})`
    );

    const anonContext = await browser.newContext();
    const anonymousRefund = await anonContext.request.post(
      `${BASE_URL}/api/admin/refunds`,
      {
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({
          orderNumber: 'AUDIT-PAID-0001',
          amountMinor: 100,
          currency: 'USD',
          idempotencyKey: 'audit-anon-forbidden',
        }),
      }
    );
    check(
      anonymousRefund.status() === 401,
      `[desktop] anonymous admin refund API returns 401 (got ${anonymousRefund.status()})`
    );
    const longQuery = 'a'.repeat(101);
    const searchTooLong = await anonContext.request.get(
      `${BASE_URL}/api/products/search?q=${longQuery}`
    );
    check(
      searchTooLong.status() === 400,
      `[desktop] over-long product search query returns 400 (got ${searchTooLong.status()})`
    );
    const contactBadType = await anonContext.request.post(
      `${BASE_URL}/api/contact`,
      {
        headers: { 'Content-Type': 'text/plain' },
        data: '{}',
      }
    );
    check(
      contactBadType.status() === 415,
      `[desktop] contact API rejects non-JSON content type (got ${contactBadType.status()})`
    );
    const contactInvalid = await anonContext.request.post(
      `${BASE_URL}/api/contact`,
      {
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({ name: 'A' }),
      }
    );
    check(
      contactInvalid.status() === 400,
      `[desktop] contact API validates the request body (got ${contactInvalid.status()})`
    );
    await anonContext.close();

    await goto(page, 'desktop', '/account/wishlist');
    await inspectPage(page, 'desktop', 'account-wishlist-desktop');

    await goto(page, 'desktop', '/account/settings');
    check(
      (await page.locator('main').getByLabel('First Name', { exact: true }).count()) === 1 &&
        (await page.locator('main').getByLabel('Current Password', { exact: true }).count()) === 1,
      '[desktop] account settings fields are labelled'
    );
    await inspectPage(page, 'desktop', 'account-settings-desktop');

    await goto(page, 'desktop', '/compare');
    await inspectPage(page, 'desktop', 'compare-desktop');

    // Customer must not reach the admin area.
    await goto(page, 'desktop', '/admin/orders');
    check(
      !new URL(page.url()).pathname.startsWith('/admin'),
      `[desktop] customer is redirected away from admin (got ${new URL(page.url()).pathname})`
    );

    const customerState = await desktop.storageState();
    await desktop.close();

    // ---------- Desktop admin journey (first disposable ADMIN account) ----------
    const adminContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const adminPage = await adminContext.newPage();
    attachWatchers(adminPage, 'admin');
    await login(adminPage, ADMIN_EMAIL_ONE, ADMIN_PASSWORD, '/admin');
    check(
      new URL(adminPage.url()).pathname.startsWith('/admin'),
      `[admin] ADMIN account signs in to admin (got ${new URL(adminPage.url()).pathname})`
    );
    check(
      (await adminPage.locator('a[href="/cart"][aria-label="Shopping cart"]').count()) === 0,
      '[admin] storefront header is hidden in admin'
    );
    check(
      (await adminPage.locator('a[href="/products"]').filter({ hasText: /^Products$/ }).count()) === 0,
      '[admin] storefront product navigation is hidden in admin'
    );
    const adminOneSession = await (
      await adminContext.request.get(`${BASE_URL}/api/auth/session`)
    )
      .json()
      .catch(() => null);
    check(
      adminOneSession?.user?.role === 'ADMIN',
      `[admin] first admin session role is ADMIN (got ${adminOneSession?.user?.role})`
    );
    check(
      (await adminPage.locator('a[href="/admin/roles"]').count()) === 0,
      '[admin] ADMIN does not see the SUPER_ADMIN-only roles navigation'
    );
    await inspectPage(adminPage, 'admin', 'admin-dashboard-desktop');
    await runAxe(adminPage, 'admin', 'dashboard-dark');

    for (const [pathname, name] of [
      ['/admin/orders', 'admin-orders-desktop'],
      ['/admin/products', 'admin-products-desktop'],
      ['/admin/products/new', 'admin-product-new-desktop'],
      ['/admin/customers', 'admin-customers-desktop'],
    ]) {
      await goto(adminPage, 'admin', pathname);
      await inspectPage(adminPage, 'admin', name);
    }
    await runAxe(adminPage, 'admin', 'orders-list-dark');

    await goto(adminPage, 'admin', '/admin/orders');
    const adminOrdersText = await adminPage.locator('main').innerText();
    check(
      adminOrdersText.includes('AUDIT-PAID-0001') &&
        adminOrdersText.includes('AUDIT-REVIEW-0001'),
      '[admin] orders list includes seeded audit orders'
    );

    await goto(adminPage, 'admin', '/admin/products/new');
    check(
      (await adminPage.locator('main').getByLabel('Product Name', { exact: true }).count()) === 1 &&
        (await adminPage.locator('main').getByLabel('Image URL', { exact: true }).count()) === 1 &&
        (await adminPage.locator('main').getByLabel('Category', { exact: true }).count()) === 1,
      '[admin] product form fields are labelled'
    );

    // Paid order: fulfillment status and refund form (over-refund rejected before Stripe).
    await goto(adminPage, 'admin', '/admin/orders/AUDIT-PAID-0001');
    check(
      (await adminPage.getByRole('heading', { name: /Order #AUDIT-PAID-0001/i }).count()) > 0,
      '[admin] order detail renders paid audit order'
    );
    check(
      (await adminPage.locator('#refund-amount').count()) === 1 &&
        (await adminPage.locator('#refund-reason').count()) === 1 &&
        (await adminPage.locator('main').getByLabel('Amount (USD)', { exact: true }).count()) === 1 &&
        (await adminPage.locator('main').getByLabel('Reason (optional)', { exact: true }).count()) === 1,
      '[admin] refund form fields are labelled'
    );
    await runAxe(adminPage, 'admin', 'order-detail-dark');

    await adminPage.locator('#refund-amount').fill('0');
    await adminPage.getByRole('button', { name: 'Request refund' }).click();
    await adminPage
      .getByText('Enter a valid positive refund amount.')
      .waitFor({ state: 'visible', timeout: 5000 })
      .catch(() => {});
    check(
      (await adminPage.getByText('Enter a valid positive refund amount.').count()) > 0,
      '[admin] refund form rejects a zero amount on the client'
    );

    await adminPage.locator('#refund-amount').fill('300');
    expectConsoleStatus(adminPage, 409);
    const [refundResponse] = await Promise.all([
      adminPage.waitForResponse(
        (response) =>
          response.url().includes('/api/admin/refunds') &&
          response.request().method() === 'POST',
        { timeout: 15000 }
      ),
      adminPage.getByRole('button', { name: 'Request refund' }).click(),
    ]);
    const refundResponseBody = await refundResponse.json().catch(() => ({}));
    check(
      refundResponse.status() === 409 &&
        refundResponseBody.code === 'EXCEEDS_REMAINING',
      `[admin] over-refund is rejected with 409 EXCEEDS_REMAINING (got ${refundResponse.status()} ${refundResponseBody.code || ''})`
    );
    await adminPage
      .locator('[data-sonner-toast]')
      .filter({ hasText: /exceeds the remaining refundable balance/i })
      .first()
      .waitFor({ state: 'visible', timeout: 8000 })
      .catch(() => {});
    check(
      (await adminPage.getByText(/exceeds the remaining refundable balance/i).count()) > 0,
      '[admin] over-refund error is shown in the UI'
    );
    check(
      (await adminPage.getByRole('heading', { name: 'Refunds', exact: true }).count()) === 0,
      '[admin] rejected refund creates no refund history row'
    );

    const statusSelect = adminPage.getByLabel('Update fulfillment status');
    check((await statusSelect.count()) === 1, '[admin] fulfillment status select is labelled');
    if ((await statusSelect.count()) === 1) {
      await statusSelect.selectOption('PROCESSING');
      await adminPage
        .waitForFunction(
          () =>
            Array.from(document.querySelectorAll('main div, main span')).some(
              (element) =>
                element.children.length === 0 &&
                element.textContent?.trim() === 'Processing'
            ),
          null,
          { timeout: 15000 }
        )
        .catch(() => {});
      check(
        await adminPage.evaluate(() =>
          Array.from(document.querySelectorAll('main div, main span')).some(
            (element) =>
              element.children.length === 0 &&
              element.textContent?.trim() === 'Processing'
          )
        ),
        '[admin] fulfillment update changes the order status badge to Processing'
      );
    }

    await goto(adminPage, 'admin', '/admin/orders/AUDIT-REVIEW-0001');
    const adminReviewText = await adminPage.locator('main').innerText();
    check(
      adminReviewText.includes('Payment verification requires review') &&
        adminReviewText.includes('Needs review') &&
        adminReviewText.includes('Audit fixture: payment requires manual review'),
      '[admin] needs-review order detail shows review banner, badge and reason'
    );

    await goto(adminPage, 'admin', '/admin/orders/AUDIT-FAILED-0001');
    const adminFailedText = await adminPage.locator('main').innerText();
    check(
      adminFailedText.includes('card_declined') &&
        adminFailedText.includes('Payment failed'),
      '[admin] failed order detail shows failure code and payment badge'
    );

    await goto(adminPage, 'admin', '/admin/orders/AUDIT-PARTIAL-0001');
    const adminPartialText = await adminPage.locator('main').innerText();
    check(
      adminPartialText.includes('Partially refunded') &&
        adminPartialText.includes('$50.00 USD') &&
        adminPartialText.includes('SUCCEEDED') &&
        adminPartialText.includes('Audit partial refund'),
      '[admin] partial refund history displays amount, status and reason'
    );

    const adminOneState = await adminContext.storageState();
    await adminContext.close();

    // ---------- Second disposable ADMIN account ----------
    const adminTwoContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const adminTwoPage = await adminTwoContext.newPage();
    attachWatchers(adminTwoPage, 'admin-two');
    await login(adminTwoPage, ADMIN_EMAIL_TWO, ADMIN_PASSWORD, '/admin');
    check(
      new URL(adminTwoPage.url()).pathname.startsWith('/admin'),
      `[admin-two] second ADMIN account signs in to admin (got ${new URL(adminTwoPage.url()).pathname})`
    );
    const adminTwoSession = await (
      await adminTwoContext.request.get(`${BASE_URL}/api/auth/session`)
    )
      .json()
      .catch(() => null);
    check(
      adminTwoSession?.user?.role === 'ADMIN',
      `[admin-two] second admin session role is ADMIN (got ${adminTwoSession?.user?.role})`
    );
    await goto(adminTwoPage, 'admin-two', '/admin/orders');
    check(
      (await adminTwoPage.getByRole('heading', { name: /Orders/i }).count()) > 0,
      '[admin-two] second ADMIN can open admin orders'
    );
    await goto(adminTwoPage, 'admin-two', '/admin/orders/AUDIT-PARTIAL-0001');
    check(
      (await adminTwoPage.getByRole('heading', { name: /Order #AUDIT-PARTIAL-0001/i }).count()) > 0,
      '[admin-two] second ADMIN can open admin order detail'
    );
    await adminTwoContext.close();

    // ---------- Mobile customer journey ----------
    const mobile = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      storageState: customerState,
    });
    const mobilePage = await mobile.newPage();
    attachWatchers(mobilePage, 'mobile');
    await goto(mobilePage, 'mobile', '/');
    await inspectPage(mobilePage, 'mobile', 'home-mobile');
    await runAxe(mobilePage, 'mobile', 'home-dark');

    const menuButton = mobilePage.getByRole('button', { name: 'Open menu' });
    check((await menuButton.count()) === 1, '[mobile] menu button is present');
    if ((await menuButton.count()) === 1) {
      await menuButton.click();
      const dialog = mobilePage.getByRole('dialog', { name: 'Site navigation' });
      await dialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
      check(await dialog.isVisible().catch(() => false), '[mobile] menu opens as a dialog');
      check(
        await mobilePage.evaluate(() => document.body.style.overflow === 'hidden'),
        '[mobile] open menu locks background scroll'
      );
      await mobilePage.waitForTimeout(700);
      check(
        (await dialog.getByRole('button', { name: 'Products', exact: true }).count()) > 0,
        '[mobile] open menu shows navigation options'
      );
      check(
        await mobilePage.evaluate(
          () => document.activeElement?.getAttribute('aria-label') === 'Close menu'
        ),
        '[mobile] menu moves focus to the close button'
      );
      await mobilePage.keyboard.press('Shift+Tab');
      check(
        await mobilePage.evaluate(() => !!document.activeElement?.closest('#mobile-navigation')),
        '[mobile] Shift+Tab stays inside the menu dialog'
      );
      for (let index = 0; index < 6; index += 1) {
        await mobilePage.keyboard.press('Tab');
      }
      check(
        await mobilePage.evaluate(() => !!document.activeElement?.closest('#mobile-navigation')),
        '[mobile] Tab cycles focus inside the menu dialog'
      );
      await mobilePage.screenshot({
        path: path.join(SHOT_DIR, 'mobile-menu-open.png'),
        fullPage: false,
      });
      await mobilePage.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
      check(
        !(await dialog.isVisible().catch(() => false)),
        '[mobile] Escape closes the menu dialog'
      );
      await mobilePage.waitForTimeout(250);
      check(
        await mobilePage.evaluate(() => document.body.style.overflow !== 'hidden'),
        '[mobile] closing menu restores background scroll'
      );
      check(
        await mobilePage.evaluate(
          () => document.activeElement?.getAttribute('aria-label') === 'Open menu'
        ),
        '[mobile] closing menu returns focus to the menu button'
      );
    }

    await goto(mobilePage, 'mobile', '/products');
    await inspectPage(mobilePage, 'mobile', 'products-mobile');

    await goto(mobilePage, 'mobile', '/products/audit-variant-sneaker');
    await inspectPage(mobilePage, 'mobile', 'product-variant-mobile');

    await goto(mobilePage, 'mobile', '/products/iphone-15-pro-max');
    await inspectPage(mobilePage, 'mobile', 'product-mobile');

    await goto(mobilePage, 'mobile', '/cart');
    await inspectPage(mobilePage, 'mobile', 'cart-mobile');

    await goto(mobilePage, 'mobile', '/checkout');
    await inspectPage(mobilePage, 'mobile', 'checkout-mobile');

    await goto(mobilePage, 'mobile', '/account/orders');
    await inspectPage(mobilePage, 'mobile', 'account-orders-mobile');
    await mobile.close();

    // ---------- Light theme (customer + admin) ----------
    const lightDesktop = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      storageState: customerState,
    });
    await lightDesktop.addInitScript(() => {
      try {
        localStorage.setItem('theme', 'light');
      } catch {
        // ignore unavailable storage
      }
    });
    const lightPage = await lightDesktop.newPage();
    attachWatchers(lightPage, 'light');
    for (const [pathname, name] of [
      ['/', 'home-light-desktop'],
      ['/products/audit-variant-sneaker', 'product-variant-light-desktop'],
      ['/cart', 'cart-light-desktop'],
      ['/checkout', 'checkout-light-desktop'],
      ['/account/orders', 'account-orders-light-desktop'],
    ]) {
      await goto(lightPage, 'light', pathname);
      check(
        await lightPage.evaluate(
          () => !document.documentElement.classList.contains('dark')
        ),
        `[light] ${pathname} renders in light theme`
      );
      await inspectPage(lightPage, 'light', name);
      await runAxe(lightPage, 'light', name.replace('-desktop', ''));
    }
    await lightDesktop.close();

    const lightAdmin = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      storageState: adminOneState,
    });
    await lightAdmin.addInitScript(() => {
      try {
        localStorage.setItem('theme', 'light');
      } catch {
        // ignore unavailable storage
      }
    });
    const lightAdminPage = await lightAdmin.newPage();
    attachWatchers(lightAdminPage, 'admin-light');
    await goto(lightAdminPage, 'admin-light', '/admin');
    check(
      await lightAdminPage.evaluate(
        () => !document.documentElement.classList.contains('dark')
      ),
      '[admin-light] admin dashboard renders in light theme'
    );
    await inspectPage(lightAdminPage, 'admin-light', 'admin-dashboard-light-desktop');
    await runAxe(lightAdminPage, 'admin-light', 'dashboard-light');
    await goto(lightAdminPage, 'admin-light', '/admin/orders/AUDIT-PAID-0001');
    await inspectPage(lightAdminPage, 'admin-light', 'admin-order-light-desktop');
    await runAxe(lightAdminPage, 'admin-light', 'order-detail-light');
    await lightAdmin.close();

    // ---------- Tablet spot checks ----------
    const tablet = await browser.newContext({
      viewport: { width: 768, height: 1024 },
      storageState: customerState,
    });
    const tabletPage = await tablet.newPage();
    attachWatchers(tabletPage, 'tablet');
    await goto(tabletPage, 'tablet', '/');
    await inspectPage(tabletPage, 'tablet', 'home-tablet');
    await goto(tabletPage, 'tablet', '/products');
    await inspectPage(tabletPage, 'tablet', 'products-tablet');
    await tablet.close();

    const adminTablet = await browser.newContext({
      viewport: { width: 768, height: 1024 },
      storageState: adminOneState,
    });
    const adminTabletPage = await adminTablet.newPage();
    attachWatchers(adminTabletPage, 'admin-tablet');
    await goto(adminTabletPage, 'admin-tablet', '/admin/orders');
    await inspectPage(adminTabletPage, 'admin-tablet', 'admin-orders-tablet');
    await adminTablet.close();
  } finally {
    await browser.close();
  }

  console.log(`Frontend browser checks passed: ${checks.length}`);
  for (const message of checks) console.log(`PASS ${message}`);
  console.log(`Screenshots: ${SHOT_DIR}`);

  if (failures.length > 0) {
    console.error(`Frontend browser failures: ${failures.length}`);
    for (const message of failures) console.error(`FAIL ${message}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
