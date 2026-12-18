import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { Prisma, PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { chromium, type Browser, type Page } from 'playwright';

/**
 * M8 real Stripe Test Mode end-to-end driver.
 *
 * This file is run by the manual Payment M8 workflow on an ephemeral Linux
 * runner with disposable PostgreSQL and Redis. It requires the real Next.js
 * application to be listening on loopback, the Stripe CLI listener to be
 * forwarding events to the application, and Stripe Test Mode credentials.
 *
 * It fails closed unless every target is loopback/disposable and the explicit
 * Test Mode guard passes. It never prints secret values, Card data, or email
 * addresses. All card payments and refunds use Stripe's Test Mode and the
 * official test card numbers only.
 *
 * Scenarios:
 *   A - successful checkout + real webhook + authoritative PAID state
 *   B - cancelled checkout + owner cancellation and stock restoration
 *   C - declined payment + no PAID / no confirmation / stock held
 *   D - expired checkout + authoritative release + duplicate expiration
 *   E - duplicate/concurrent/out-of-order events + review paths + mismatches
 *   F - authorized partial/full refund lifecycle, limits and audit records
 */

const APP_URL = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/+$/, '');
const DATABASE_URL = process.env.DATABASE_URL || '';
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_PUBLISHABLE_KEY =
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_EXPECTED_MODE = process.env.STRIPE_EXPECTED_MODE || '';
const EXPECTED_ACCOUNT_ID = process.env.M8_EXPECTED_STRIPE_ACCOUNT_ID || '';
const RECONCILIATION_SECRET = process.env.RECONCILIATION_SECRET || '';

const EXPECTED_SHIPPING_MINOR = 1000;
const EXPECTED_TAX_MINOR = 650;
const EXPECTED_SUBTOTAL_MINOR = 6500;
const EXPECTED_TOTAL_MINOR =
  EXPECTED_SUBTOTAL_MINOR + EXPECTED_TAX_MINOR + EXPECTED_SHIPPING_MINOR;

function assertSafeEnvironment(): void {
  assert.equal(
    APP_URL,
    'http://127.0.0.1:3000',
    'M8 E2E requires NEXT_PUBLIC_APP_URL=http://127.0.0.1:3000 (loopback only).'
  );
  assert.match(
    DATABASE_URL,
    /^postgresql:\/\/postgres:[^@]+@127\.0\.0\.1:5432\/zkr_m8(?:\?[^\s]*)?$/,
    'M8 E2E requires the disposable local zkr_m8 PostgreSQL database.'
  );
  assert.equal(
    STRIPE_EXPECTED_MODE,
    'test',
    'M8 E2E requires STRIPE_EXPECTED_MODE=test.'
  );
  assert.ok(
    STRIPE_SECRET_KEY.startsWith('sk_test_'),
    'M8 E2E requires a Stripe Test Mode secret key.'
  );
  assert.ok(
    STRIPE_PUBLISHABLE_KEY.startsWith('pk_test_'),
    'M8 E2E requires a Stripe Test Mode publishable key.'
  );
  assert.ok(
    STRIPE_WEBHOOK_SECRET.startsWith('whsec_'),
    'M8 E2E requires the Stripe CLI listener webhook secret.'
  );
  assert.match(
    EXPECTED_ACCOUNT_ID,
    /^acct_[A-Za-z0-9]+$/,
    'M8 E2E requires M8_EXPECTED_STRIPE_ACCOUNT_ID.'
  );
  assert.ok(
    RECONCILIATION_SECRET.length > 0,
    'M8 E2E requires RECONCILIATION_SECRET for reconciliation verification.'
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs: number,
  label: string
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  const detail =
    lastError instanceof Error ? ` (${lastError.message})` : '';
  throw new Error(`Timed out waiting for ${label}${detail}`);
}

class CookieJar {
  private cookies = new Map<string, string>();

  header(): string {
    return [...this.cookies.entries()]
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }

  entries(): Array<{ name: string; value: string }> {
    return [...this.cookies.entries()].map(([name, value]) => ({
      name,
      value,
    }));
  }

  update(res: Response): void {
    const headers = res.headers as Headers & { getSetCookie?: () => string[] };
    let list: string[] = [];
    if (typeof headers.getSetCookie === 'function') {
      list = headers.getSetCookie();
    } else {
      const combined = headers.get('set-cookie');
      // Fallback only: split combined Set-Cookie values at a comma followed by
      // another cookie name. Expires dates have a comma followed by a digit,
      // so they are not split.
      list = combined
        ? combined.split(/,\s*(?=[A-Za-z0-9_.-]+=)/)
        : [];
    }

    for (const raw of list) {
      const [pair, ...attrs] = raw.split(';');
      const index = pair.indexOf('=');
      if (index < 0) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      const cleared =
        value === '' ||
        attrs.some((attr) => /^\s*max-age\s*=\s*0\s*$/i.test(attr));
      if (cleared) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
}

async function http(
  jar: CookieJar | null,
  method: string,
  pathname: string,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (jar && jar.header()) headers.set('cookie', jar.header());
  const res = await fetch(`${APP_URL}${pathname}`, {
    method,
    ...init,
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(90_000),
  });
  jar?.update(res);
  return res;
}

async function login(
  email: string,
  password: string
): Promise<{ jar: CookieJar; user: any }> {
  const jar = new CookieJar();
  const csrfRes = await http(jar, 'GET', '/api/auth/csrf');
  assert.equal(csrfRes.status, 200, 'CSRF endpoint must be available');
  const csrf = (await csrfRes.json()) as { csrfToken?: string };
  assert.ok(csrf.csrfToken, 'CSRF token missing');

  const loginRes = await http(jar, 'POST', '/api/auth/callback/credentials', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      csrfToken: csrf.csrfToken,
      email,
      password,
      callbackUrl: `${APP_URL}/account`,
      json: 'true',
    }),
  });
  const loginText = await loginRes.text();
  assert.ok(
    loginRes.status === 200 || loginRes.status === 302,
    `Credentials login did not complete (HTTP ${loginRes.status})`
  );

  const sessionRes = await http(jar, 'GET', '/api/auth/session');
  assert.equal(sessionRes.status, 200, 'Session endpoint must be available');
  const session = (await sessionRes.json()) as { user?: any };
  if (session?.user?.email !== email) {
    let loginResultPath = 'unparsed';
    try {
      const parsed = JSON.parse(loginText) as { url?: unknown };
      if (typeof parsed?.url === 'string') {
        const target = new URL(parsed.url, APP_URL);
        const errorCode = target.searchParams.get('error');
        loginResultPath = `${target.pathname}${errorCode ? `?error=${errorCode}` : ''}`;
      }
    } catch {
      // Non-JSON redirect response.
    }
    const location = loginRes.headers.get('location');
    let locationPath = 'none';
    if (location) {
      try {
        const target = new URL(location, APP_URL);
        locationPath = `${target.pathname}${target.searchParams.get('error') ? `?error=${target.searchParams.get('error')}` : ''}`;
      } catch {
        locationPath = 'invalid';
      }
    }
    throw new Error(
      `Authenticated session missing (loginStatus=${loginRes.status}, location=${locationPath}, loginResult=${loginResultPath}, cookieNames=${jar.entries().map((entry) => entry.name).join('|') || 'none'}, sessionKeys=${Object.keys(session || {}).join('|') || 'none'})`
    );
  }
  return { jar, user: session.user };
}

function signStripePayload(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`)
    .digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

async function postSignedEvent(
  event: Record<string, unknown>,
  options: { secret?: string; rawBody?: string } = {}
): Promise<{ status: number; data: Record<string, unknown> }> {
  const payload = options.rawBody ?? JSON.stringify(event);
  const signature = signStripePayload(
    payload,
    options.secret ?? STRIPE_WEBHOOK_SECRET
  );
  const res = await fetch(`${APP_URL}/api/webhooks/stripe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': signature,
    },
    body: payload,
    signal: AbortSignal.timeout(90_000),
  });
  return {
    status: res.status,
    data: (await res.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

function eventFor(
  type: string,
  object: Record<string, unknown>,
  options: { eventId: string; livemode?: boolean }
): Record<string, unknown> {
  return {
    id: options.eventId,
    object: 'event',
    api_version: '2024-04-10',
    created: Math.floor(Date.now() / 1000),
    livemode: options.livemode ?? false,
    pending_webhooks: 0,
    request: { id: null, idempotency_key: null },
    type,
    data: { object },
  };
}

async function findVisibleLocator(page: Page, selectors: string[], timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const main = page.locator(selector).first();
      if (await main.isVisible().catch(() => false)) return main;
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        const inFrame = frame.locator(selector).first();
        if (await inFrame.isVisible().catch(() => false)) return inFrame;
      }
    }
    await sleep(250);
  }
  throw new Error(`Stripe Checkout field not found: ${selectors[0]}`);
}

async function fillOptionalField(
  page: Page,
  selectors: string[],
  value: string
): Promise<boolean> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const main = page.locator(selector).first();
      if (await main.isVisible().catch(() => false)) {
        await main.fill(value);
        return true;
      }
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        const inFrame = frame.locator(selector).first();
        if (await inFrame.isVisible().catch(() => false)) {
          await inFrame.fill(value);
          return true;
        }
      }
    }
    await sleep(200);
  }
  return false;
}

async function collectFrameText(page: Page): Promise<string> {
  let combined = '';
  for (const frame of page.frames()) {
    const text = await frame.locator('body').innerText().catch(() => '');
    if (text) combined += `\n${text}`;
  }
  return combined;
}

async function submitHostedCheckout(
  browser: Browser,
  sessionUrl: string,
  customerJar: CookieJar,
  email: string,
  cardNumber: string,
  options: { expectSuccess: boolean }
): Promise<{ completed: boolean; errorText: string | null }> {
  const context = await browser.newContext({
    locale: 'en-US',
    timezoneId: 'UTC',
    viewport: { width: 1280, height: 1100 },
    userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`,
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'languages', {
      get: () => ['en-US', 'en'],
    });
    Object.defineProperty(navigator, 'plugins', {
      get: () => [1, 2, 3, 4, 5],
    });
  });
  try {
    const cookies = customerJar.entries().map(({ name, value }) => ({
      name,
      value,
      url: APP_URL,
    }));
    if (cookies.length > 0) await context.addCookies(cookies);

    const page = await context.newPage();
    page.setDefaultTimeout(45_000);
    await page.goto(sessionUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // Stripe may prefills customer_email from the session; fill only if shown.
    try {
      const emailField = await findVisibleLocator(
        page,
        ['input[name="email"]', 'input[type="email"]'],
        8_000
      );
      if (!(await emailField.inputValue().catch(() => ''))) {
        await emailField.fill(email);
      }
    } catch {
      // Email field can be absent when the hosted page prefills it.
    }

    // Stripe Checkout lists payment methods with none selected by default.
    // Select Card so the card number, expiry, and CVC fields are rendered.
    {
      const selectionDeadline = Date.now() + 20_000;
      let selected = false;
      while (Date.now() < selectionDeadline && !selected) {
        for (const frame of page.frames()) {
          if (frame === page.mainFrame()) continue;
          const frameText = await frame
            .locator('body')
            .innerText()
            .catch(() => '');
          if (!/Payment method/i.test(frameText)) continue;
          const candidates = [
            frame.getByRole('radio', { name: /card/i }).first(),
            frame
              .locator('label, [role="radio"], button')
              .filter({ hasText: /^\s*Card\b/i })
              .first(),
            frame.getByText(/^Card\b/).first(),
          ];
          for (const candidate of candidates) {
            const visible = await candidate
              .waitFor({ state: 'visible', timeout: 400 })
              .then(() => true)
              .catch(() => false);
            if (!visible) continue;
            await candidate.click();
            await sleep(1_000);
            selected = true;
            break;
          }
          if (selected) break;
        }
        if (!selected) await sleep(300);
      }
      if (!selected) {
        throw new Error(
          'Stripe Checkout payment method option for Card was not found'
        );
      }
    }

    // Stripe can present an hCaptcha challenge to automated browsers. Click a
    // visible checkbox once (best effort) without attempting to solve images.
    for (const frame of page.frames()) {
      if (!frame.url().includes('hcaptcha.com')) continue;
      const checkbox = frame
        .locator('#checkbox, [role="checkbox"], input[type="checkbox"]')
        .first();
      if (await checkbox.isVisible().catch(() => false)) {
        await checkbox.click().catch(() => {});
        await sleep(3_000);
        break;
      }
    }

    let cardField;
    try {
      cardField = await findVisibleLocator(page, [
        'input[name="cardnumber"]',
        'input[name="cardNumber"]',
        'input[name="card-number"]',
        'input[name="number"]',
        'input[autocomplete="cc-number"]',
        'input[placeholder*="Card number" i]',
        'input[placeholder*="1234 1234" i]',
        'input[aria-label*="Card number" i]',
      ]);
    } catch (error) {
      const clean = (value: string) =>
        value
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, '[email]')
          .replace(/\s+/g, ' ')
          .trim();
      const frameSummaries: string[] = [];
      for (const frame of page.frames()) {
        const text = clean(await frame.locator('body').innerText().catch(() => '')).slice(0, 320);
        const buttons = await frame
          .locator('button, [role="button"]')
          .evaluateAll((elements) =>
            elements.map((element) => clean(element.textContent || '').slice(0, 80))
          )
          .catch(() => []);
        const inputs = await frame
          .locator('input')
          .evaluateAll((elements) =>
            elements.map((element) => ({
              name: element.getAttribute('name'),
              type: element.getAttribute('type'),
              placeholder: element.getAttribute('placeholder'),
              autocomplete: element.getAttribute('autocomplete'),
              aria: element.getAttribute('aria-label'),
              valueLength: (element as HTMLInputElement).value.length,
            }))
          )
          .catch(() => []);
        let host = 'unknown';
        try {
          const frameUrl = new URL(frame.url());
          host = `${frameUrl.host}${frameUrl.pathname.slice(0, 80)}`;
        } catch {
          // Ignore about:blank and internal frames.
        }
        let structure = '';
        if (/Payment method|Contact information/i.test(text)) {
          const info = await frame
            .evaluate(() => ({
              customTags: Array.from(
                new Set(
                  Array.from(document.querySelectorAll('*'))
                    .map((element) => element.tagName)
                    .filter((tag) => tag.includes('-'))
                )
              ).slice(0, 15),
              shadowRoots: Array.from(document.querySelectorAll('*')).filter(
                (element) => Boolean(element.shadowRoot)
              ).length,
              editable: document.querySelectorAll('[contenteditable="true"]').length,
              labels: Array.from(document.querySelectorAll('label'))
                .map((element) => (element.textContent || '').trim().slice(0, 30))
                .filter(Boolean)
                .slice(0, 12),
              iframes: document.querySelectorAll('iframe').length,
            }))
            .catch(() => null);
          structure = ` structure=${JSON.stringify(info)}`;
        }
        frameSummaries.push(
          `[${frame === page.mainFrame() ? 'main' : 'iframe'} host=${host} text=${text || 'empty'} buttons=${JSON.stringify(buttons).slice(0, 240)} inputs=${JSON.stringify(inputs).slice(0, 420)}${structure}]`
        );
      }
      await page
        .screenshot({ path: '/tmp/m8-checkout-failure.png', fullPage: true })
        .catch(() => {});
      const iframeElements = await page
        .locator('iframe')
        .evaluateAll((elements) =>
          elements
            .map((element) => ({
              title: element.getAttribute('title'),
              name: (element.getAttribute('name') || '').slice(0, 28),
            }))
            .slice(0, 25)
        )
        .catch(() => []);
      throw new Error(
        `Stripe Checkout card field unavailable (title=${await page.title().catch(() => '')}, path=${new URL(page.url()).pathname}, frames=${page.frames().length}, iframeElements=${JSON.stringify(iframeElements).slice(0, 1200)}, details=${frameSummaries.join(' ')}\nCause: ${error instanceof Error ? error.message : 'unknown'}`
      );
    }
    await cardField.fill(cardNumber);

    const expiryField = await findVisibleLocator(page, [
      'input[name="exp-date"]',
      'input[name="expiry"]',
      'input[autocomplete="cc-exp"]',
      'input[placeholder*="MM" i]',
      'input[aria-label*="Expiration" i]',
    ]);
    await expiryField.fill('12 / 34');

    const cvcField = await findVisibleLocator(page, [
      'input[name="cvc"]',
      'input[autocomplete="cc-csc"]',
      'input[placeholder*="CVC" i]',
      'input[aria-label*="CVC" i]',
    ]);
    await cvcField.fill('123');

    // Stripe now requires the cardholder name and billing details.
    await fillOptionalField(
      page,
      [
        'input[name="billingName"]',
        'input[name="name"]',
        'input[autocomplete="cc-name"]',
        'input[placeholder*="Name on card" i]',
        'input[aria-label*="Name on card" i]',
      ],
      'M8 Customer'
    );

    for (const frame of page.frames()) {
      for (const selector of [
        'select[name="country"]',
        'select[autocomplete="country"]',
        'select[name="billingCountry"]',
        'select[aria-label="Country"]',
      ]) {
        const country = frame.locator(selector).first();
        if (await country.isVisible().catch(() => false)) {
          await country.selectOption('US').catch(() => {});
          await sleep(400);
          break;
        }
      }
    }

    // Some card forms collect a postal code inside the card element.
    await fillOptionalField(
      page,
      [
        'input[name="postalCode"]',
        'input[name="postal-code"]',
        'input[autocomplete="postal-code"]',
        'input[placeholder*="ZIP" i]',
        'input[aria-label*="ZIP" i]',
        'input[aria-label*="Postal code" i]',
      ],
      '10001'
    );

    // Disable the optional Link account opt-in; it requires a phone number.
    for (const frame of page.frames()) {
      if (frame === page.mainFrame()) continue;
      const frameText = await frame.locator('body').innerText().catch(() => '');
      if (!/Payment method/i.test(frameText)) continue;
      const saveInfo = frame
        .getByRole('checkbox', { name: /save my information/i })
        .first();
      if (await saveInfo.isVisible().catch(() => false)) {
        if (await saveInfo.isChecked().catch(() => false)) {
          await saveInfo.uncheck().catch(async () => {
            await saveInfo.click().catch(() => {});
          });
          await sleep(600);
        }
      }
      break;
    }

    // Dismiss a possible Link / autofill prompt if present, then submit.
    const payButton = await findVisibleLocator(
      page,
      [
        'button[data-testid="hosted-payment-submit-button"]',
        'button[type="submit"]',
      ],
      30_000
    );
    await payButton.click();

    if (options.expectSuccess) {
      const successDeadline = Date.now() + 90_000;
      let lastFrameText = '';
      while (Date.now() < successDeadline) {
        const current = new URL(page.url());
        if (
          current.origin === new URL(APP_URL).origin &&
          current.pathname.startsWith('/checkout/success')
        ) {
          return { completed: true, errorText: null };
        }
        lastFrameText = await collectFrameText(page);
        await sleep(500);
      }
      if (
        new URL(page.url()).origin === new URL(APP_URL).origin &&
        new URL(page.url()).pathname.startsWith('/checkout/success')
      ) {
        return { completed: true, errorText: null };
      }
      await page
        .screenshot({ path: '/tmp/m8-checkout-failure.png', fullPage: true })
        .catch(() => {});
      const clean = (value: string) =>
        value
          .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, '[email]')
          .replace(/\s+/g, ' ')
          .trim();
      throw new Error(
        `Stripe Checkout did not redirect to success (host=${new URL(page.url()).host}, path=${new URL(page.url()).pathname}, frameText=${clean(lastFrameText).slice(0, 2600)})`
      );
    }

    const deadline = Date.now() + 30_000;
    let errorText: string | null = null;
    while (Date.now() < deadline) {
      if (
        page.url().startsWith(`${APP_URL}/checkout/success`)
      ) {
        return { completed: true, errorText: null };
      }
      const combined = await collectFrameText(page);
      if (/declined|not successful|try again|invalid|failed/i.test(combined)) {
        errorText = combined;
        break;
      }
      await sleep(400);
    }

    if (!errorText) {
      throw new Error('Stripe Checkout did not return a success or error state.');
    }
    return { completed: false, errorText };
  } finally {
    await context.close();
  }
}

async function main() {
  assertSafeEnvironment();

  const stripe = new Stripe(STRIPE_SECRET_KEY, {
    apiVersion: '2024-04-10',
    typescript: true,
    timeout: 20_000,
    maxNetworkRetries: 1,
  });

  // Authoritative account identity and key-consistency check. The secret key
  // must read the expected account, and a PaymentMethod created with the
  // publishable key must be retrievable with the secret key (same account).
  const account = await stripe.accounts.retrieve();
  assert.equal(
    account.id,
    EXPECTED_ACCOUNT_ID,
    'Stripe account identity does not match M8_EXPECTED_STRIPE_ACCOUNT_ID.'
  );

  const pmCreate = await fetch('https://api.stripe.com/v1/payment_methods', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${STRIPE_PUBLISHABLE_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      type: 'card',
      'card[token]': 'tok_visa',
    }),
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(
    pmCreate.status,
    200,
    'Publishable key could not create a Test Mode PaymentMethod.'
  );
  const pm = (await pmCreate.json()) as { id?: string };
  assert.match(pm.id || '', /^pm_/);
  const pmRetrieve = await fetch(
    `https://api.stripe.com/v1/payment_methods/${encodeURIComponent(pm.id || '')}`,
    {
      headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
      signal: AbortSignal.timeout(20_000),
    }
  );
  assert.equal(
    pmRetrieve.status,
    200,
    'Secret and publishable keys do not belong to the same Stripe account.'
  );

  // Real customer/admin database fixtures in the disposable application DB.
  const prisma = new PrismaClient({
    datasources: { db: { url: DATABASE_URL } },
  });
  await prisma.$connect();

  const runId = randomBytes(5).toString('hex');
  const password = randomBytes(24).toString('base64url');
  const passwordHash = await bcrypt.hash(password, 10);
  const customerEmail = `m8-customer-${runId}@example.invalid`;
  const adminEmail = `m8-admin-${runId}@example.invalid`;

  const customer = await prisma.user.create({
    data: {
      email: customerEmail,
      name: 'M8 Customer',
      firstName: 'M8',
      lastName: 'Customer',
      password: passwordHash,
      role: 'CUSTOMER',
      status: 'active',
      emailVerified: new Date(),
    },
  });
  const admin = await prisma.user.create({
    data: {
      email: adminEmail,
      name: 'M8 Admin',
      firstName: 'M8',
      lastName: 'Admin',
      password: passwordHash,
      role: 'ADMIN',
      status: 'active',
      emailVerified: new Date(),
    },
  });

  const category = await prisma.category.create({
    data: {
      name: `M8 Category ${runId}`,
      slug: `m8-category-${runId}`,
      isActive: true,
    },
  });
  const product = await prisma.product.create({
    data: {
      name: 'M8 Test Product',
      slug: `m8-product-${runId}`,
      sku: `M8-${runId}`,
      description: 'Disposable M8 Stripe Test Mode product.',
      price: new Prisma.Decimal('65.00'),
      stock: 100,
      isActive: true,
      categoryId: category.id,
    },
  });

  const headed = process.env.M8_HEADED === '1';
  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: !headed,
      channel: 'chromium',
      args: ['--disable-blink-features=AutomationControlled'],
    });
  } catch {
    browser = await chromium.launch({
      headless: !headed,
      channel: 'chromium',
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
      ],
    });
  }

  try {
    const customerLogin = await login(customerEmail, password);
    const adminLogin = await login(adminEmail, password);
    assert.equal(customerLogin.user.id, customer.id);
    assert.equal(adminLogin.user.id, admin.id);

    const shippingAddress = {
      fullName: 'M8 Customer',
      email: customerEmail,
      phone: '+15555550123',
      address: '1 Test Street',
      city: 'Testville',
      postalCode: '10001',
    };

    async function createCheckout(label: string, quantity = 1) {
      const idempotencyKey = randomUUID();
      const res = await http(customerLogin.jar, 'POST', '/api/checkout', {
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          items: [{ productId: product.id, quantity }],
          shippingAddress,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      assert.ok(
        res.status === 200 || res.status === 201,
        `${label} checkout failed with HTTP ${res.status}: ${data?.error ?? 'unknown'}`
      );
      assert.equal(data.status, 'open', `${label} checkout was not open`);
      assert.match(String(data.url || ''), /^https:\/\/checkout\.stripe\.com\//);
      assert.ok(data.orderNumber, `${label} order number missing`);
      assert.ok(data.attemptId, `${label} attempt id missing`);
      const attempt = await prisma.paymentAttempt.findUniqueOrThrow({
        where: { id: data.attemptId },
      });
      assert.equal(attempt.status, 'OPEN');
      assert.ok(attempt.stripeSessionId?.startsWith('cs_test_'));
      return {
        orderNumber: data.orderNumber as string,
        attemptId: data.attemptId as string,
        sessionId: attempt.stripeSessionId as string,
        sessionUrl: data.url as string,
        idempotencyKey,
      };
    }

    async function getOrder(orderNumber: string) {
      return prisma.order.findUniqueOrThrow({
        where: { orderNumber },
        include: {
          paymentAttempts: true,
          inventoryReservations: true,
          refunds: { orderBy: { createdAt: 'asc' } },
          transitions: { orderBy: { createdAt: 'asc' } },
          outboxMessages: true,
        },
      });
    }

    async function getStock() {
      const row = await prisma.product.findUniqueOrThrow({
        where: { id: product.id },
        select: { stock: true },
      });
      return row.stock;
    }

    console.log(
      `[M8] Environment verified: account=${account.id}, disposable DB, Test Mode keys, same-account publishable key.`
    );

    // ---------------------------------------------------------------------
    // Scenario A: successful checkout + real forwarded webhook.
    // ---------------------------------------------------------------------
    const checkoutA = await createCheckout('A');
    const sessionA = await stripe.checkout.sessions.retrieve(checkoutA.sessionId);
    assert.equal(sessionA.livemode, false, 'Checkout Session must be Test Mode');
    assert.equal(sessionA.amount_total, EXPECTED_TOTAL_MINOR);
    assert.equal(sessionA.currency, 'usd');
    assert.equal(sessionA.metadata?.attemptId, checkoutA.attemptId);
    assert.equal(sessionA.metadata?.orderNumber, checkoutA.orderNumber);

    let orderA = await getOrder(checkoutA.orderNumber);
    assert.equal(orderA.paymentStatus, 'PENDING');
    assert.equal(orderA.status, 'PENDING');
    assert.equal(Number(orderA.subtotal), 65);
    assert.equal(Number(orderA.tax), 6.5);
    assert.equal(Number(orderA.shipping), 10);
    assert.equal(Number(orderA.total), 81.5);
    assert.equal(orderA.paymentAttempts[0].amountMinor, EXPECTED_TOTAL_MINOR);
    assert.equal(orderA.paymentAttempts[0].currency, 'USD');
    assert.equal(orderA.inventoryReservations.length, 1);
    assert.equal(orderA.inventoryReservations[0].status, 'RESERVED');
    assert.equal(await getStock(), 99);
    assert.equal(orderA.outboxMessages.length, 0);

    const resultA = await submitHostedCheckout(
      browser,
      checkoutA.sessionUrl,
      customerLogin.jar,
      customerEmail,
      '4242424242424242',
      { expectSuccess: true }
    );
    assert.equal(resultA.completed, true, 'Hosted Checkout did not complete');

    orderA = await waitFor(
      async () => {
        const order = await getOrder(checkoutA.orderNumber);
        return order.paymentStatus === 'PAID' && order.status === 'CONFIRMED'
          ? order
          : null;
      },
      60_000,
      'Scenario A authoritative PAID order'
    );

    assert.ok(orderA.paymentId?.startsWith('pi_'));
    assert.ok(orderA.paidAt);
    assert.equal(orderA.needsReview, false);
    const attemptA = orderA.paymentAttempts[0];
    assert.equal(attemptA.status, 'PAID');
    assert.equal(attemptA.stripeSessionId, checkoutA.sessionId);
    assert.equal(attemptA.stripePaymentIntentId, orderA.paymentId);
    assert.equal(attemptA.activeSlot, null);
    assert.equal(orderA.inventoryReservations[0].status, 'CONSUMED');
    assert.ok(orderA.inventoryReservations[0].consumedAt);
    assert.equal(await getStock(), 99);
    assert.equal(orderA.outboxMessages.length, 1);
    assert.equal(orderA.outboxMessages[0].type, 'ORDER_CONFIRMED');
    assert.equal(
      orderA.outboxMessages[0].dedupeKey,
      `order-confirmed:${orderA.id}`
    );
    assert.equal(orderA.transitions.length, 1);
    assert.equal(orderA.transitions[0].action, 'PAYMENT_CONFIRMED');
    assert.equal(orderA.transitions[0].newPaymentStatus, 'PAID');
    assert.equal(orderA.transitions[0].previousPaymentStatus, 'PENDING');

    const completedEventsA = await prisma.webhookEvent.findMany({
      where: { type: 'checkout.session.completed', status: 'PROCESSED' },
      orderBy: { receivedAt: 'desc' },
    });
    assert.ok(
      completedEventsA.length >= 1,
      'Real forwarded checkout.session.completed event was not processed'
    );
    assert.ok(JSON.stringify(completedEventsA[0].payload).includes(checkoutA.sessionId));

    // Success page and customer order page must show backend-authoritative state.
    const successRes = await http(
      customerLogin.jar,
      'GET',
      `/checkout/success?session_id=${encodeURIComponent(checkoutA.sessionId)}`
    );
    assert.equal(successRes.status, 200);
    const successHtml = await successRes.text();
    assert.match(successHtml, /Order confirmed/i);
    assert.ok(successHtml.includes(checkoutA.orderNumber));

    const customerOrderRes = await http(
      customerLogin.jar,
      'GET',
      `/account/orders/${checkoutA.orderNumber}`
    );
    assert.equal(customerOrderRes.status, 200);
    const customerOrderHtml = await customerOrderRes.text();
    assert.match(customerOrderHtml, /Paid/);
    assert.ok(
      (customerOrderHtml.match(/>Paid</g) || []).length >= 2,
      'Customer order page must show both order and payment Paid badges'
    );
    assert.ok(customerOrderHtml.includes(checkoutA.orderNumber));
    assert.doesNotMatch(
      customerOrderHtml,
      /Payment pending|has not been paid yet/i
    );

    console.log('[M8] Scenario A passed: checkout -> hosted payment -> real webhook -> PAID/CONFIRMED once.');

    // ---------------------------------------------------------------------
    // Scenario B: cancelled checkout + owner cancellation and stock restore.
    // ---------------------------------------------------------------------
    const checkoutB = await createCheckout('B');
    assert.equal(await getStock(), 98);
    let orderB = await getOrder(checkoutB.orderNumber);
    assert.equal(orderB.paymentStatus, 'PENDING');
    assert.equal(orderB.inventoryReservations[0].status, 'RESERVED');

    // Simulate the customer backing out of hosted Checkout to cancel_url.
    const cancelContext = await browser.newContext();
    try {
      const cookies = customerLogin.jar.entries().map(({ name, value }) => ({
        name,
        value,
        url: APP_URL,
      }));
      if (cookies.length > 0) await cancelContext.addCookies(cookies);
      const cancelPage = await cancelContext.newPage();
      await cancelPage.goto(checkoutB.sessionUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      await cancelPage.goto(`${APP_URL}/checkout/cancel`, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
    } finally {
      await cancelContext.close();
    }

    await sleep(1_000);
    orderB = await getOrder(checkoutB.orderNumber);
    assert.equal(orderB.paymentStatus, 'PENDING');
    assert.equal(orderB.status, 'PENDING');
    assert.equal(orderB.outboxMessages.length, 0);
    assert.equal(await getStock(), 98);

    // Customer UI cancel action (real server action through the browser).
    const cancelUiContext = await browser.newContext();
    try {
      const cookies = customerLogin.jar.entries().map(({ name, value }) => ({
        name,
        value,
        url: APP_URL,
      }));
      if (cookies.length > 0) await cancelUiContext.addCookies(cookies);
      const cancelUiPage = await cancelUiContext.newPage();
      cancelUiPage.setDefaultTimeout(45_000);
      await cancelUiPage.goto(
        `${APP_URL}/account/orders/${checkoutB.orderNumber}`,
        { waitUntil: 'domcontentloaded', timeout: 60_000 }
      );
      const cancelButton = cancelUiPage.getByRole('button', {
        name: /Cancel unpaid order/i,
      });
      assert.equal(await cancelButton.isVisible(), true);
      const actionResponse = cancelUiPage.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().startsWith(APP_URL),
        { timeout: 30_000 }
      );
      await cancelButton.click();
      const response = await actionResponse;
      assert.ok(
        response.status() < 400,
        `Cancel order action failed with HTTP ${response.status()}`
      );
      await cancelUiPage
        .getByText('Cancelled', { exact: true })
        .first()
        .waitFor({ state: 'visible', timeout: 30_000 });
    } finally {
      await cancelUiContext.close();
    }

    orderB = await waitFor(
      async () => {
        const order = await getOrder(checkoutB.orderNumber);
        return order.status === 'CANCELLED' ? order : null;
      },
      30_000,
      'Scenario B owner cancellation'
    );
    assert.equal(orderB.paymentStatus, 'PENDING');
    assert.equal(orderB.paymentAttempts[0].status, 'CANCELLED');
    assert.equal(orderB.paymentAttempts[0].failureCode, 'ORDER_CANCELLED');
    assert.equal(orderB.inventoryReservations[0].status, 'RELEASED');
    assert.ok(orderB.inventoryReservations[0].releasedAt);
    assert.equal(orderB.outboxMessages.length, 0);
    assert.equal(await getStock(), 99);

    console.log('[M8] Scenario B passed: cancelled checkout stayed unpaid; owner cancel released stock once.');

    // ---------------------------------------------------------------------
    // Scenario C: real declined card payment.
    // ---------------------------------------------------------------------
    const checkoutC = await createCheckout('C');
    assert.equal(await getStock(), 98);
    const declined = await submitHostedCheckout(
      browser,
      checkoutC.sessionUrl,
      customerLogin.jar,
      customerEmail,
      '4000000000000002',
      { expectSuccess: false }
    );
    assert.equal(declined.completed, false, 'Declined card must not complete checkout');
    assert.match(declined.errorText || '', /declined|not successful|error|try again|invalid/i);

    await sleep(2_000);
    const orderC = await getOrder(checkoutC.orderNumber);
    assert.equal(orderC.paymentStatus, 'PENDING');
    assert.equal(orderC.status, 'PENDING');
    assert.equal(orderC.paymentAttempts[0].status, 'OPEN');
    assert.equal(orderC.inventoryReservations[0].status, 'RESERVED');
    assert.equal(orderC.outboxMessages.length, 0);
    assert.equal(await getStock(), 98);
    const completedForC = await prisma.webhookEvent.count({
      where: {
        type: 'checkout.session.completed',
        payload: { path: ['data', 'object', 'id'], equals: checkoutC.sessionId },
      },
    });
    assert.equal(completedForC, 0, 'Declined payment produced no completed event');

    console.log('[M8] Scenario C passed: declined card did not mark PAID, consumed stock, or create email outbox.');

    // ---------------------------------------------------------------------
    // Scenario D: authoritative expiration + duplicate expiration events.
    // ---------------------------------------------------------------------
    // Different quantity -> different cart fingerprint -> separate active slot
    // while Scenario C's declined Checkout Session is still open.
    const checkoutD = await createCheckout('D', 2);
    assert.equal(await getStock(), 96);
    await stripe.checkout.sessions.expire(checkoutD.sessionId);

    let orderD = await waitFor(
      async () => {
        const order = await getOrder(checkoutD.orderNumber);
        return order.status === 'FAILED' &&
          order.paymentAttempts[0]?.status === 'EXPIRED'
          ? order
          : null;
      },
      60_000,
      'Scenario D expired-session release'
    );
    assert.equal(orderD.paymentStatus, 'PENDING');
    assert.equal(orderD.inventoryReservations[0].status, 'RELEASED');
    assert.ok(orderD.inventoryReservations[0].releasedAt);
    assert.equal(orderD.outboxMessages.length, 0);
    assert.equal(await getStock(), 98);

    const expiredEventsD = await prisma.webhookEvent.findMany({
      where: {
        type: 'checkout.session.expired',
        status: 'PROCESSED',
        payload: {
          path: ['data', 'object', 'id'],
          equals: checkoutD.sessionId,
        },
      },
    });
    assert.ok(expiredEventsD.length >= 1, 'Expired event was not processed');

    // Replay the real expired event and also deliver a new event id for the
    // same already-expired Session. Both must be safe and non-mutating.
    const replayExpired = await postSignedEvent({}, {
      rawBody: JSON.stringify(expiredEventsD[0].payload),
    });
    assert.equal(replayExpired.status, 200);
    const duplicateExpired = await postSignedEvent(
      eventFor(
        'checkout.session.expired',
        { id: checkoutD.sessionId, object: 'checkout.session' },
        { eventId: `evt_m8_dup_expired_${runId}` }
      )
    );
    assert.equal(duplicateExpired.status, 200);
    assert.equal(duplicateExpired.data.status, 'already_closed');

    orderD = await getOrder(checkoutD.orderNumber);
    assert.equal(orderD.status, 'FAILED');
    assert.equal(orderD.paymentStatus, 'PENDING');
    assert.equal(orderD.inventoryReservations[0].status, 'RELEASED');
    assert.equal(orderD.outboxMessages.length, 0);
    assert.equal(await getStock(), 98);

    console.log('[M8] Scenario D passed: authoritative expiration released stock once; duplicate expiry was safe.');

    // ---------------------------------------------------------------------
    // Scenario F (run before late expired-safety check): refund lifecycle.
    // ---------------------------------------------------------------------
    // Authorization: unauthenticated and customer requests cannot refund.
    const unauthRefund = await http(null, 'POST', '/api/admin/refunds', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderNumber: checkoutA.orderNumber,
        amountMinor: 2000,
        currency: 'USD',
        idempotencyKey: randomUUID(),
      }),
    });
    assert.equal(unauthRefund.status, 401);
    const customerRefund = await http(
      customerLogin.jar,
      'POST',
      '/api/admin/refunds',
      {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderNumber: checkoutA.orderNumber,
          amountMinor: 2000,
          currency: 'USD',
          idempotencyKey: randomUUID(),
        }),
      }
    );
    assert.equal(customerRefund.status, 403);
    assert.equal(await prisma.refund.count({ where: { orderId: orderA.id } }), 0);

    // Over-refund is rejected before Stripe is called.
    const overRefund = await http(adminLogin.jar, 'POST', '/api/admin/refunds', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderNumber: checkoutA.orderNumber,
        amountMinor: EXPECTED_TOTAL_MINOR + 1,
        currency: 'USD',
        idempotencyKey: randomUUID(),
      }),
    });
    assert.equal(overRefund.status, 409);
    const overRefundBody = (await overRefund.json().catch(() => ({}))) as any;
    assert.equal(overRefundBody.code, 'EXCEEDS_REMAINING');
    assert.equal(await prisma.refund.count({ where: { orderId: orderA.id } }), 0);

    // Partial refund through the authorized admin HTTP endpoint.
    const partialKey = randomUUID();
    const partialRes = await http(adminLogin.jar, 'POST', '/api/admin/refunds', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderNumber: checkoutA.orderNumber,
        amountMinor: 2000,
        currency: 'USD',
        reason: 'M8 partial refund',
        idempotencyKey: partialKey,
      }),
    });
    assert.equal(partialRes.status, 200);
    const partialBody = (await partialRes.json()) as any;
    assert.equal(partialBody.ok, true);
    assert.equal(partialBody.refund.amountMinor, 2000);
    assert.ok(partialBody.refund.stripeRefundId?.startsWith('re_'));
    const firstRefundId = partialBody.refund.id as string;
    const stripeRefund1 = await stripe.refunds.retrieve(
      partialBody.refund.stripeRefundId
    );
    assert.equal(
      (stripeRefund1 as Stripe.Refund & { livemode?: boolean }).livemode,
      false
    );
    assert.equal(stripeRefund1.amount, 2000);
    assert.equal(stripeRefund1.currency, 'usd');
    assert.equal(stripeRefund1.payment_intent, orderA.paymentId);

    orderA = await waitFor(
      async () => {
        const order = await getOrder(checkoutA.orderNumber);
        const refund = order.refunds.find((entry) => entry.id === firstRefundId);
        return order.paymentStatus === 'PARTIALLY_REFUNDED' &&
          order.amountRefundedMinor === 2000 &&
          refund?.status === 'SUCCEEDED'
          ? order
          : null;
      },
      60_000,
      'Scenario F partial refund webhook application'
    );
    assert.equal(orderA.status, 'CONFIRMED');
    assert.equal(orderA.inventoryReservations[0].status, 'CONSUMED');
    assert.equal(await getStock(), 98);
    assert.ok(
      orderA.transitions.some(
        (entry) =>
          entry.action === 'REFUND_REQUESTED' &&
          entry.actorUserId === admin.id &&
          entry.reason === 'M8 partial refund'
      )
    );
    assert.ok(
      orderA.transitions.some(
        (entry) => entry.action === 'REFUND_SUCCEEDED_PARTIAL'
      )
    );
    assert.ok(
      orderA.outboxMessages.some(
        (entry) =>
          entry.dedupeKey === `refund-succeeded:${firstRefundId}` &&
          entry.type === `REFUND_SUCCEEDED_${firstRefundId}`
      )
    );

    const refundEvents = await prisma.webhookEvent.findMany({
      where: {
        type: { in: ['refund.created', 'refund.updated', 'charge.refunded'] },
        status: 'PROCESSED',
      },
      orderBy: { receivedAt: 'desc' },
    });
    assert.ok(refundEvents.length >= 1, 'Refund webhook events were not processed');

    // Idempotent repeat of the same admin refund request must reuse the row and
    // must not create a second Stripe refund.
    const repeatPartial = await http(
      adminLogin.jar,
      'POST',
      '/api/admin/refunds',
      {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderNumber: checkoutA.orderNumber,
          amountMinor: 2000,
          currency: 'USD',
          reason: 'M8 partial refund',
          idempotencyKey: partialKey,
        }),
      }
    );
    assert.equal(repeatPartial.status, 200);
    const repeatBody = (await repeatPartial.json()) as any;
    assert.equal(repeatBody.refund.id, firstRefundId);
    const stripeRefundsAfterRepeat = await stripe.refunds.list({
      payment_intent: orderA.paymentId as string,
      limit: 10,
    });
    assert.equal(stripeRefundsAfterRepeat.data.length, 1);
    assert.equal(
      await prisma.refund.count({ where: { orderId: orderA.id } }),
      1
    );

    // Replay a real refund event and send a new signed refund.updated event for
    // the same succeeded refund: no double counting, no state downgrade.
    const replayRefund = await postSignedEvent({}, {
      rawBody: JSON.stringify(refundEvents[0].payload),
    });
    assert.equal(replayRefund.status, 200);
    const duplicateRefundUpdated = await Promise.all([
      postSignedEvent(
        eventFor(
          'refund.updated',
          { id: stripeRefund1.id, object: 'refund' },
          { eventId: `evt_m8_dup_refund_a_${runId}` }
        )
      ),
      postSignedEvent(
        eventFor(
          'refund.updated',
          { id: stripeRefund1.id, object: 'refund' },
          { eventId: `evt_m8_dup_refund_b_${runId}` }
        )
      ),
    ]);
    for (const response of duplicateRefundUpdated) {
      assert.equal(response.status, 200);
      assert.ok(
        ['already_processed', 'processed', 'ignored'].includes(
          String(response.data.status)
        )
      );
    }
    orderA = await getOrder(checkoutA.orderNumber);
    assert.equal(orderA.amountRefundedMinor, 2000);
    assert.equal(orderA.paymentStatus, 'PARTIALLY_REFUNDED');
    assert.equal(orderA.refunds.length, 1);
    assert.equal(orderA.status, 'CONFIRMED');

    // Complete the refund with the exact remaining balance.
    const finalRes = await http(adminLogin.jar, 'POST', '/api/admin/refunds', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderNumber: checkoutA.orderNumber,
        amountMinor: EXPECTED_TOTAL_MINOR - 2000,
        currency: 'USD',
        reason: 'M8 final refund',
        idempotencyKey: randomUUID(),
      }),
    });
    assert.equal(finalRes.status, 200);
    const finalBody = (await finalRes.json()) as any;
    assert.equal(finalBody.ok, true);
    assert.equal(finalBody.refund.amountMinor, EXPECTED_TOTAL_MINOR - 2000);
    const secondRefundId = finalBody.refund.id as string;

    orderA = await waitFor(
      async () => {
        const order = await getOrder(checkoutA.orderNumber);
        const refund = order.refunds.find((entry) => entry.id === secondRefundId);
        return order.paymentStatus === 'REFUNDED' &&
          order.status === 'REFUNDED' &&
          order.amountRefundedMinor === EXPECTED_TOTAL_MINOR &&
          refund?.status === 'SUCCEEDED'
          ? order
          : null;
      },
      60_000,
      'Scenario F full refund webhook application'
    );
    assert.ok(orderA.refundedAt);
    assert.ok(
      orderA.transitions.some(
        (entry) => entry.action === 'REFUND_SUCCEEDED_FULL'
      )
    );
    assert.ok(
      orderA.outboxMessages.some(
        (entry) => entry.dedupeKey === `refund-succeeded:${secondRefundId}`
      )
    );
    // Established business rule: refunds do not restock inventory.
    assert.equal(orderA.inventoryReservations[0].status, 'CONSUMED');
    assert.equal(await getStock(), 98);

    // Refunded order cannot accept a further refund, even for 1 cent.
    const postRefundAttempt = await http(
      adminLogin.jar,
      'POST',
      '/api/admin/refunds',
      {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderNumber: checkoutA.orderNumber,
          amountMinor: 1,
          currency: 'USD',
          idempotencyKey: randomUUID(),
        }),
      }
    );
    assert.equal(postRefundAttempt.status, 409);
    const finalStripeRefunds = await stripe.refunds.list({
      payment_intent: orderA.paymentId as string,
      limit: 10,
    });
    assert.equal(finalStripeRefunds.data.length, 2);
    assert.equal(
      finalStripeRefunds.data.reduce((sum, refund) => sum + refund.amount, 0),
      EXPECTED_TOTAL_MINOR
    );
    assert.equal(await prisma.refund.count({ where: { orderId: orderA.id } }), 2);

    // Frontend/admin pages reflect authoritative refund status.
    const refundedCustomerRes = await http(
      customerLogin.jar,
      'GET',
      `/account/orders/${checkoutA.orderNumber}`
    );
    assert.equal(refundedCustomerRes.status, 200);
    const refundedCustomerHtml = await refundedCustomerRes.text();
    assert.match(refundedCustomerHtml, /Refunded/);

    const refundedAdminRes = await http(
      adminLogin.jar,
      'GET',
      `/admin/orders/${checkoutA.orderNumber}`
    );
    assert.equal(refundedAdminRes.status, 200);
    const refundedAdminHtml = await refundedAdminRes.text();
    assert.match(refundedAdminHtml, /Refunded/);
    assert.match(refundedAdminHtml, /Refund Payment/i);

    console.log('[M8] Scenario F passed: authorized partial + full refunds, limits, audit, duplicated events, and UI state.');

    // ---------------------------------------------------------------------
    // Scenario E: duplicate/concurrent events, out-of-order and review paths.
    // ---------------------------------------------------------------------
    // Replay real completed event twice concurrently.
    const replayA = await Promise.all([
      postSignedEvent({}, {
        rawBody: JSON.stringify(completedEventsA[0].payload),
      }),
      postSignedEvent({}, {
        rawBody: JSON.stringify(completedEventsA[0].payload),
      }),
    ]);
    for (const response of replayA) assert.equal(response.status, 200);

    // New event IDs for the already paid session delivered concurrently.
    const concurrentDupes = await Promise.all(
      [1, 2, 3, 4].map((index) =>
        postSignedEvent(
          eventFor(
            'checkout.session.completed',
            { id: checkoutA.sessionId, object: 'checkout.session' },
            { eventId: `evt_m8_concurrent_paid_${runId}_${index}` }
          )
        )
      )
    );
    for (const response of concurrentDupes) assert.equal(response.status, 200);

    const orderAAfterDupes = await getOrder(checkoutA.orderNumber);
    assert.equal(orderAAfterDupes.paymentStatus, 'REFUNDED');
    assert.equal(orderAAfterDupes.paymentAttempts.length, 1);
    assert.equal(orderAAfterDupes.inventoryReservations[0].status, 'CONSUMED');
    assert.equal(await getStock(), 98);
    assert.equal(
      orderAAfterDupes.outboxMessages.filter(
        (entry) => entry.type === 'ORDER_CONFIRMED'
      ).length,
      1
    );
    assert.equal(
      orderAAfterDupes.transitions.filter(
        (entry) => entry.action === 'PAYMENT_CONFIRMED'
      ).length,
      1
    );

    // Invalid signature must be rejected before any state change.
    const badSigRes = await fetch(`${APP_URL}/api/webhooks/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'stripe-signature': 't=1,v1=deadbeef',
      },
      body: JSON.stringify({}),
    });
    assert.equal(badSigRes.status, 400);
    const badSigBody = (await badSigRes.json().catch(() => ({}))) as any;
    assert.equal(badSigBody.status, 'invalid_signature');

    // Expire Scenario C's declined-but-open Checkout Session so its active
    // checkout slot and reserved stock are released before the review fixture.
    await stripe.checkout.sessions.expire(checkoutC.sessionId);
    const orderCExpired = await waitFor(
      async () => {
        const order = await getOrder(checkoutC.orderNumber);
        return order.status === 'FAILED' &&
          order.paymentAttempts[0]?.status === 'EXPIRED' &&
          order.inventoryReservations[0]?.status === 'RELEASED'
          ? order
          : null;
      },
      60_000,
      'Scenario C declined session expiry release'
    );
    assert.equal(orderCExpired.outboxMessages.length, 0);
    assert.equal(await getStock(), 99);

    // Review fixture order: real app checkout kept unpaid and used for
    // prepayment/out-of-order, wrong-mode, unknown-object, mismatch and PI
    // metadata review checks. It never becomes PAID or consumes stock.
    const reviewCheckout = await createCheckout('Review');
    assert.equal(await getStock(), 98);
    let reviewOrder = await getOrder(reviewCheckout.orderNumber);

    // Premature completed event for an unpaid session -> needs review only.
    const premature = await postSignedEvent(
      eventFor(
        'checkout.session.completed',
        { id: reviewCheckout.sessionId, object: 'checkout.session' },
        { eventId: `evt_m8_premature_${runId}` }
      )
    );
    assert.equal(premature.status, 200);
    assert.equal(premature.data.status, 'needs_review');
    assert.match(String(premature.data.reason), /SESSION_NOT_PAID/);

    // Wrong mode (signed event claiming livemode=true, test-mode session).
    const wrongMode = await postSignedEvent(
      eventFor(
        'checkout.session.completed',
        { id: reviewCheckout.sessionId, object: 'checkout.session' },
        { eventId: `evt_m8_wrong_mode_${runId}`, livemode: true }
      )
    );
    assert.equal(wrongMode.status, 200);
    assert.equal(wrongMode.data.status, 'needs_review');
    assert.match(String(wrongMode.data.reason), /LIVEMODE_MISMATCH/);

    // Unknown Stripe object -> authoritative retrieval fails safely to review.
    const unknownSessionId = `cs_test_m8_unknown_${runId}`;
    const unknownObject = await postSignedEvent(
      eventFor(
        'checkout.session.completed',
        { id: unknownSessionId, object: 'checkout.session' },
        { eventId: `evt_m8_unknown_${runId}` }
      )
    );
    assert.equal(unknownObject.status, 200);
    assert.equal(unknownObject.data.status, 'needs_review');
    assert.match(String(unknownObject.data.reason), /^STRIPE_RETRIEVE_/);

    reviewOrder = await getOrder(reviewCheckout.orderNumber);
    assert.equal(reviewOrder.paymentStatus, 'PENDING');
    assert.equal(reviewOrder.status, 'PENDING');
    assert.equal(reviewOrder.needsReview, true);
    assert.equal(reviewOrder.inventoryReservations[0].status, 'RESERVED');
    assert.equal(reviewOrder.outboxMessages.length, 0);
    assert.equal(await getStock(), 98);
    assert.ok(
      reviewOrder.transitions.some(
        (entry) => entry.action === 'PAYMENT_VERIFICATION_REVIEW'
      )
    );
    const reviewEvents = await prisma.webhookEvent.findMany({
      where: {
        eventId: {
          in: [
            `evt_m8_premature_${runId}`,
            `evt_m8_wrong_mode_${runId}`,
            `evt_m8_unknown_${runId}`,
          ],
        },
      },
    });
    assert.equal(reviewEvents.length, 3);
    for (const event of reviewEvents) assert.equal(event.status, 'NEEDS_REVIEW');

    // Wrong amount: create a manual unfinished Test Mode Session with matching
    // metadata but a different amount, point the review attempt at it, and
    // deliver a signed completed event. Stripe retrieval is authoritative.
    async function createManualSession(input: {
      amountMinor: number;
      currency: string;
      metadata: Record<string, string>;
      piMetadata?: Record<string, string>;
    }) {
      return stripe.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card'],
        line_items: [
          {
            price_data: {
              currency: input.currency,
              product_data: { name: 'M8 Mismatch Fixture' },
              unit_amount: input.amountMinor,
            },
            quantity: 1,
          },
        ],
        success_url: `${APP_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${APP_URL}/checkout/cancel`,
        client_reference_id: reviewOrder.orderNumber,
        metadata: input.metadata,
        ...(input.piMetadata
          ? { payment_intent_data: { metadata: input.piMetadata } }
          : {}),
      });
    }

    const reviewMeta = {
      orderId: reviewOrder.orderNumber,
      orderNumber: reviewOrder.orderNumber,
      orderDbId: reviewOrder.id,
      attemptId: reviewCheckout.attemptId,
    };

    const wrongAmountSession = await createManualSession({
      amountMinor: EXPECTED_TOTAL_MINOR - 150,
      currency: 'usd',
      metadata: reviewMeta,
    });
    await prisma.paymentAttempt.update({
      where: { id: reviewCheckout.attemptId },
      data: { stripeSessionId: wrongAmountSession.id },
    });
    const wrongAmount = await postSignedEvent(
      eventFor(
        'checkout.session.completed',
        { id: wrongAmountSession.id, object: 'checkout.session' },
        { eventId: `evt_m8_wrong_amount_${runId}` }
      )
    );
    assert.equal(wrongAmount.status, 200);
    assert.equal(wrongAmount.data.status, 'needs_review');
    assert.match(String(wrongAmount.data.reason), /AMOUNT_MISMATCH/);

    const wrongCurrencySession = await createManualSession({
      amountMinor: EXPECTED_TOTAL_MINOR,
      currency: 'eur',
      metadata: reviewMeta,
    });
    await prisma.paymentAttempt.update({
      where: { id: reviewCheckout.attemptId },
      data: { stripeSessionId: wrongCurrencySession.id },
    });
    const wrongCurrency = await postSignedEvent(
      eventFor(
        'checkout.session.completed',
        { id: wrongCurrencySession.id, object: 'checkout.session' },
        { eventId: `evt_m8_wrong_currency_${runId}` }
      )
    );
    assert.equal(wrongCurrency.status, 200);
    assert.equal(wrongCurrency.data.status, 'needs_review');
    assert.match(String(wrongCurrency.data.reason), /CURRENCY_MISMATCH/);

    // Mismatched Session stored ID: event references the original app session
    // while the stored attempt session ID is a different Stripe Session.
    await prisma.paymentAttempt.update({
      where: { id: reviewCheckout.attemptId },
      data: { stripeSessionId: wrongCurrencySession.id },
    });
    const mismatchedSession = await postSignedEvent(
      eventFor(
        'checkout.session.completed',
        { id: reviewCheckout.sessionId, object: 'checkout.session' },
        { eventId: `evt_m8_mismatch_session_${runId}` }
      )
    );
    assert.equal(mismatchedSession.status, 200);
    assert.equal(mismatchedSession.data.status, 'needs_review');
    assert.match(String(mismatchedSession.data.reason), /SESSION_/);

    // Mismatched PaymentIntent metadata: real manual Test Mode session with
    // matching Session metadata but a PaymentIntent whose attemptId differs.
    // Complete it in hosted Checkout; real webhook arrives via Stripe CLI.
    const piMismatchSession = await createManualSession({
      amountMinor: EXPECTED_TOTAL_MINOR,
      currency: 'usd',
      metadata: reviewMeta,
      piMetadata: {
        ...reviewMeta,
        attemptId: `mismatch-${runId}`,
      },
    });
    assert.ok(piMismatchSession.url);
    await prisma.paymentAttempt.update({
      where: { id: reviewCheckout.attemptId },
      data: { stripeSessionId: piMismatchSession.id },
    });
    const piMismatchResult = await submitHostedCheckout(
      browser,
      piMismatchSession.url,
      customerLogin.jar,
      customerEmail,
      '4242424242424242',
      { expectSuccess: true }
    );
    assert.equal(piMismatchResult.completed, true);

    const piMismatchEvent = await waitFor(
      async () =>
        prisma.webhookEvent.findFirst({
          where: {
            type: 'checkout.session.completed',
            payload: {
              path: ['data', 'object', 'id'],
              equals: piMismatchSession.id,
            },
          },
        }),
      60_000,
      'Mismatched PaymentIntent webhook event'
    );
    const piMismatchFinal = await waitFor(
      async () => {
        const event = await prisma.webhookEvent.findUnique({
          where: { id: piMismatchEvent.id },
        });
        return event &&
          ['NEEDS_REVIEW', 'PROCESSED', 'IGNORED', 'FAILED', 'DEAD_LETTER'].includes(
            event.status
          )
          ? event
          : null;
      },
      30_000,
      'Mismatched PaymentIntent review processing'
    );
    assert.equal(piMismatchFinal.status, 'NEEDS_REVIEW');
    assert.match(String(piMismatchFinal.lastError), /PI|PAYMENT_INTENT/);

    reviewOrder = await getOrder(reviewCheckout.orderNumber);
    assert.equal(reviewOrder.paymentStatus, 'PENDING');
    assert.equal(reviewOrder.status, 'PENDING');
    assert.equal(reviewOrder.outboxMessages.length, 0);
    assert.equal(reviewOrder.inventoryReservations[0].status, 'RESERVED');
    assert.equal(await getStock(), 98);

    // Customer and admin review visibility.
    const reviewCustomerRes = await http(
      customerLogin.jar,
      'GET',
      `/account/orders/${reviewCheckout.orderNumber}`
    );
    assert.equal(reviewCustomerRes.status, 200);
    const reviewCustomerHtml = await reviewCustomerRes.text();
    assert.match(reviewCustomerHtml, /under review|Payment pending/i);

    const reviewAdminRes = await http(
      adminLogin.jar,
      'GET',
      `/admin/orders/${reviewCheckout.orderNumber}`
    );
    assert.equal(reviewAdminRes.status, 200);
    const reviewAdminHtml = await reviewAdminRes.text();
    assert.match(reviewAdminHtml, /Needs review|Payment verification requires review/i);

    // Out-of-order/late expired event on the already-refunded paid order must
    // not release stock, unpay, or create any new confirmation.
    const lateExpired = await postSignedEvent(
      eventFor(
        'checkout.session.expired',
        { id: checkoutA.sessionId, object: 'checkout.session' },
        { eventId: `evt_m8_late_expired_paid_${runId}` }
      )
    );
    assert.equal(lateExpired.status, 200);
    assert.equal(lateExpired.data.status, 'needs_review');
    assert.match(String(lateExpired.data.reason), /PAID_SESSION_RELEASE_BLOCKED/);
    const orderALate = await getOrder(checkoutA.orderNumber);
    assert.equal(orderALate.paymentStatus, 'REFUNDED');
    assert.equal(orderALate.amountRefundedMinor, EXPECTED_TOTAL_MINOR);
    assert.equal(orderALate.inventoryReservations[0].status, 'CONSUMED');
    assert.equal(await getStock(), 98);

    console.log('[M8] Scenario E passed: duplicate/concurrent/late/out-of-order events failed closed to review safely.');

    // ---------------------------------------------------------------------
    // Reconciliation endpoint with real Stripe adapters and disposable DB.
    // ---------------------------------------------------------------------
    const reconcileRes = await http(null, 'POST', '/api/internal/reconciliation', {
      headers: {
        'Content-Type': 'application/json',
        'x-reconciliation-secret': RECONCILIATION_SECRET,
      },
      body: JSON.stringify({ limit: 25 }),
    });
    assert.equal(reconcileRes.status, 200);
    const reconcileBody = (await reconcileRes.json()) as any;
    assert.equal(reconcileBody.skipped, false);
    assert.ok(reconcileBody.runId);
    assert.ok(reconcileBody.counts);

    console.log('[M8] Reconciliation endpoint passed against real Test Mode Stripe + disposable DB.');

    // No real email provider is configured. Outbox rows remain non-SENT.
    const sentOutbox = await prisma.outboxMessage.count({
      where: { status: 'SENT' },
    });
    assert.equal(sentOutbox, 0, 'No email may be sent during M8 Test Mode E2E');

    console.log('[M8] All scenarios A-F and negative/reconciliation checks passed.');
  } finally {
    await browser.close().catch(() => {});
    await prisma.$disconnect().catch(() => {});
  }
}

test('M8 real Stripe Test Mode E2E scenarios A-F', { timeout: 15 * 60_000 }, async () => {
  await main();
});
