import {
  checkoutCartFingerprint,
  generateCheckoutIdempotencyKey,
  isValidCheckoutIdempotencyKey,
} from './checkout-idempotency';

export const CHECKOUT_KEY_STORAGE = 'zkr-checkout-idempotency';
const CHECKOUT_LOCK_STORAGE = 'zkr-checkout-idempotency-lock';
const CHECKOUT_LOCK_NAME = 'zkr-checkout-idempotency';
const LOCK_TTL_MS = 5000;
const LOCK_WAIT_TIMEOUT_MS = 3000;
const LOCK_RETRY_MS = 25;

export type CheckoutKeyStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type CheckoutLockManager = {
  request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
};

type KeyRecord = { fingerprint: string; key: string };
type LockRecord = { token: string; expiresAt: number };

export type CheckoutKeyOptions = {
  storage?: CheckoutKeyStorage | null;
  locks?: CheckoutLockManager | null;
  generateKey?: () => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  lockTimeoutMs?: number;
  lockRetryMs?: number;
};

let memoryRecord: KeyRecord | null = null;
let memoryLock: LockRecord | null = null;

function randomToken(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fall through to the timestamp/random token.
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultStorage(): CheckoutKeyStorage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Storage may be blocked; the helper uses an in-memory fallback.
  }
  return null;
}

function defaultLocks(): CheckoutLockManager | null {
  try {
    if (
      typeof navigator !== 'undefined' &&
      'locks' in navigator &&
      navigator.locks
    ) {
      const locks = navigator.locks as unknown as {
        request<T>(
          name: string,
          callback: () => Promise<T> | T
        ): Promise<T>;
      };
      return {
        request: (name, callback) => locks.request(name, callback),
      };
    }
  } catch {
    // Web Locks may be unavailable; use the bounded local lease fallback.
  }
  return null;
}

function parseRecord<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function readKeyRecord(storage: CheckoutKeyStorage | null): KeyRecord | null {
  if (!storage) return memoryRecord;
  try {
    return parseRecord<KeyRecord>(storage.getItem(CHECKOUT_KEY_STORAGE));
  } catch {
    return memoryRecord;
  }
}

function writeKeyRecord(
  storage: CheckoutKeyStorage | null,
  record: KeyRecord
): void {
  memoryRecord = record;
  if (!storage) return;
  try {
    storage.setItem(CHECKOUT_KEY_STORAGE, JSON.stringify(record));
  } catch {
    // Keep the in-memory copy when storage writes fail.
  }
}

function clearKeyRecord(storage: CheckoutKeyStorage | null): void {
  memoryRecord = null;
  if (!storage) return;
  try {
    storage.removeItem(CHECKOUT_KEY_STORAGE);
  } catch {
    // The in-memory copy is already cleared.
  }
}

function readLockRecord(storage: CheckoutKeyStorage | null): LockRecord | null {
  if (!storage) return memoryLock;
  try {
    return parseRecord<LockRecord>(storage.getItem(CHECKOUT_LOCK_STORAGE));
  } catch {
    return memoryLock;
  }
}

function writeLockRecord(
  storage: CheckoutKeyStorage | null,
  record: LockRecord | null
): void {
  memoryLock = record;
  if (!storage) return;
  try {
    if (record) {
      storage.setItem(CHECKOUT_LOCK_STORAGE, JSON.stringify(record));
    } else {
      storage.removeItem(CHECKOUT_LOCK_STORAGE);
    }
  } catch {
    // Fall back to the in-memory lock record.
  }
}

function getOrCreateRecord(
  fingerprint: string,
  storage: CheckoutKeyStorage | null,
  generateKey: () => string
): string {
  const existing = readKeyRecord(storage);
  if (
    existing &&
    existing.fingerprint === fingerprint &&
    isValidCheckoutIdempotencyKey(existing.key)
  ) {
    return existing.key;
  }

  const key = generateKey();
  writeKeyRecord(storage, { fingerprint, key });
  return key;
}

/**
 * Cross-tab coordination for checkout idempotency keys.
 *
 * Web Locks are the primary strategy: only one tab can read or replace the
 * cart key at a time, so two tabs cannot generate different keys for the same
 * cart. When Web Locks are unavailable, a short localStorage lease with a
 * token confirmation is used as a best-effort fallback. The fallback cannot
 * make localStorage truly atomic; an extreme simultaneous race in browsers
 * without Web Locks can still produce two keys, and the server's unique key
 * constraint plus 409 conflict recovery remains the final safeguard.
 */
async function withCheckoutLock<T>(
  options: CheckoutKeyOptions,
  callback: () => T | Promise<T>
): Promise<T> {
  const storage =
    options.storage !== undefined ? options.storage : defaultStorage();
  const locks =
    options.locks !== undefined ? options.locks : defaultLocks();

  if (locks) {
    return locks.request(CHECKOUT_LOCK_NAME, callback);
  }

  if (!storage) {
    return callback();
  }

  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = options.lockTimeoutMs ?? LOCK_WAIT_TIMEOUT_MS;
  const retryMs = options.lockRetryMs ?? LOCK_RETRY_MS;
  const token = randomToken();
  const deadline = now() + timeoutMs;

  for (;;) {
    try {
      const held = readLockRecord(storage);
      if (held && typeof held.expiresAt === 'number' && held.expiresAt > now()) {
        if (now() < deadline) {
          await sleep(retryMs);
          continue;
        }
        return callback();
      }

      writeLockRecord(storage, { token, expiresAt: now() + LOCK_TTL_MS });
      const confirmed = readLockRecord(storage);
      if (confirmed?.token === token) {
        try {
          return await callback();
        } finally {
          const current = readLockRecord(storage);
          if (current?.token === token) {
            writeLockRecord(storage, null);
          }
        }
      }
    } catch {
      return callback();
    }

    if (now() >= deadline) {
      return callback();
    }
    await sleep(retryMs);
  }
}

export async function acquireCheckoutIdempotencyKey(
  fingerprint: string,
  options: CheckoutKeyOptions = {}
): Promise<string> {
  const storage =
    options.storage !== undefined ? options.storage : defaultStorage();
  const generateKey = options.generateKey ?? generateCheckoutIdempotencyKey;

  return withCheckoutLock(options, () =>
    getOrCreateRecord(fingerprint, storage, generateKey)
  );
}

export async function getOrCreateCheckoutIdempotencyKeyForItems(
  items: Array<{ productId: string; variantId?: string; quantity: number }>,
  options: CheckoutKeyOptions = {}
): Promise<string> {
  return acquireCheckoutIdempotencyKey(checkoutCartFingerprint(items), options);
}

export async function clearCheckoutIdempotencyKey(
  options: CheckoutKeyOptions = {}
): Promise<void> {
  const storage =
    options.storage !== undefined ? options.storage : defaultStorage();
  await withCheckoutLock(options, () => clearKeyRecord(storage));
}

export function shouldClearCheckoutIdempotencyKeyOnResult(result: {
  code?: unknown;
}): boolean {
  return (
    typeof result.code === 'string' &&
    [
      'stripe_rejected',
      'attempt_failed',
      'attempt_expired',
      'attempt_cancelled',
    ].includes(result.code)
  );
}
