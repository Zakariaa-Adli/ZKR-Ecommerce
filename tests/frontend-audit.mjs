import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const BASE_URL = process.env.AUDIT_BASE_URL || 'http://127.0.0.1:3000';
const SHOT_DIR =
  process.env.AUDIT_SCREENSHOT_DIR || path.join(os.tmpdir(), 'zkr-frontend-audit');

const CUSTOMER_EMAIL = 'customer@zkrstore.com';
const CUSTOMER_PASSWORD = process.env.SEED_DEMO_PASSWORD || '';
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL || '';
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD || '';

const failures = [];
const checks = [];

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

async function main() {
  if (!CUSTOMER_PASSWORD || !ADMIN_EMAIL || !ADMIN_PASSWORD) {
    throw new Error('Audit seed credentials are required.');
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

    // Login with an open-redirect attempt; must stay on this origin.
    await login(page, CUSTOMER_EMAIL, CUSTOMER_PASSWORD, '//evil.example');
    const afterLogin = new URL(page.url());
    check(
      afterLogin.origin === BASE_URL && afterLogin.pathname.startsWith('/account'),
      `[desktop] safe redirect after login (got ${afterLogin.href})`
    );
    await inspectPage(page, 'desktop', 'account-desktop');

    await goto(page, 'desktop', '/products');
    const productLinks = await page.locator('a[href^="/products/"]').count();
    check(productLinks > 0, '[desktop] product catalog shows product links');
    await inspectPage(page, 'desktop', 'products-desktop');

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
    await inspectPage(page, 'desktop', 'cart-desktop');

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
    await inspectPage(page, 'desktop', 'checkout-desktop');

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

    // ---------- Desktop admin journey ----------
    const adminContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const adminPage = await adminContext.newPage();
    attachWatchers(adminPage, 'admin');
    await login(adminPage, ADMIN_EMAIL, ADMIN_PASSWORD, '/admin');
    check(
      new URL(adminPage.url()).pathname.startsWith('/admin'),
      `[admin] signed in to admin (got ${new URL(adminPage.url()).pathname})`
    );
    check(
      (await adminPage.locator('a[href="/cart"][aria-label="Shopping cart"]').count()) === 0,
      '[admin] storefront header is hidden in admin'
    );
    check(
      (await adminPage.locator('a[href="/products"]').filter({ hasText: /^Products$/ }).count()) === 0,
      '[admin] storefront product navigation is hidden in admin'
    );
    await inspectPage(adminPage, 'admin', 'admin-dashboard-desktop');

    for (const [pathname, name] of [
      ['/admin/orders', 'admin-orders-desktop'],
      ['/admin/products', 'admin-products-desktop'],
      ['/admin/products/new', 'admin-product-new-desktop'],
      ['/admin/customers', 'admin-customers-desktop'],
    ]) {
      await goto(adminPage, 'admin', pathname);
      await inspectPage(adminPage, 'admin', name);
    }

    await goto(adminPage, 'admin', '/admin/products/new');
    check(
      (await adminPage.locator('main').getByLabel('Product Name', { exact: true }).count()) === 1 &&
        (await adminPage.locator('main').getByLabel('Image URL', { exact: true }).count()) === 1 &&
        (await adminPage.locator('main').getByLabel('Category', { exact: true }).count()) === 1,
      '[admin] product form fields are labelled'
    );
    const adminState = await adminContext.storageState();
    await adminContext.close();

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
      check(
        await mobilePage.evaluate(() => document.body.style.overflow !== 'hidden'),
        '[mobile] closing menu restores background scroll'
      );
    }

    await goto(mobilePage, 'mobile', '/products');
    await inspectPage(mobilePage, 'mobile', 'products-mobile');

    await goto(mobilePage, 'mobile', '/products/iphone-15-pro-max');
    await inspectPage(mobilePage, 'mobile', 'product-mobile');

    await goto(mobilePage, 'mobile', '/cart');
    await inspectPage(mobilePage, 'mobile', 'cart-mobile');

    await goto(mobilePage, 'mobile', '/checkout');
    await inspectPage(mobilePage, 'mobile', 'checkout-mobile');

    await goto(mobilePage, 'mobile', '/account/orders');
    await inspectPage(mobilePage, 'mobile', 'account-orders-mobile');
    await mobile.close();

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
      storageState: adminState,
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
