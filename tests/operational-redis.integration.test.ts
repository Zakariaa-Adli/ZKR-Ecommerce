import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import Redis from 'ioredis';

import {
  OperationalRedisRateLimiter,
  enforceOperationalRateLimit,
  getTrustedClientIp,
  operationalRateLimitKey,
} from '../src/lib/operational-rate-limit';

/**
 * Real Redis operational rate limiter integration tests.
 *
 * Runs only when REDIS_INTEGRATION_URL is set to an isolated disposable Redis
 * server (for example the CI service container at redis://127.0.0.1:6379/0).
 * These tests use real ioredis clients and execute the production Lua script;
 * they are not mocked-client unit tests.
 */

const redisUrl = process.env.REDIS_INTEGRATION_URL;
const skip = !redisUrl
  ? 'REDIS_INTEGRATION_URL is not configured; real Redis integration tests skipped.'
  : false;
const runId = `zkr-ci-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

function createClient(url = redisUrl!): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    enableReadyCheck: true,
    retryStrategy: (times) => (times > 2 ? null : 100),
  });
}

function productionLimiter(client: Redis) {
  return new OperationalRedisRateLimiter({
    redis: client as unknown as { eval: (...args: any[]) => Promise<unknown> },
    env: { NODE_ENV: 'production' },
  });
}

test('real Redis operational limiter shares atomic counters and expires windows', { skip }, async () => {
  const clientA = createClient();
  const clientB = createClient();
  try {
    assert.equal(await clientA.ping(), 'PONG');
    assert.equal(await clientB.ping(), 'PONG');

    const sharedKey = `ops:${runId}:shared`;
    await clientA.del(sharedKey);
    const limiterA = productionLimiter(clientA);
    const limiterB = productionLimiter(clientB);

    const first = await limiterA.check(sharedKey, {
      limit: 2,
      windowMs: 60_000,
    });
    assert.equal(first.allowed, true);
    assert.equal(first.remaining, 1);

    const second = await limiterB.check(sharedKey, {
      limit: 2,
      windowMs: 60_000,
    });
    assert.equal(second.allowed, true);
    assert.equal(second.remaining, 0);

    const third = await limiterA.check(sharedKey, {
      limit: 2,
      windowMs: 60_000,
    });
    assert.equal(third.allowed, false);
    if (!third.allowed) {
      assert.equal(third.status, 429);
      assert.equal(third.reason, 'RATE_LIMITED');
      assert.ok(third.retryAfterSeconds >= 1);
    }

    const counter = await clientA.get(sharedKey);
    assert.equal(counter, '3');
    const ttl = await clientA.pttl(sharedKey);
    assert.ok(ttl > 0 && ttl <= 60_000, `unexpected Redis PTTL: ${ttl}`);
    await clientA.del(sharedKey);

    const resetKey = `ops:${runId}:reset`;
    await clientA.del(resetKey);
    const shortLimiter = productionLimiter(clientA);
    const beforeExpiry = await shortLimiter.check(resetKey, {
      limit: 1,
      windowMs: 1000,
    });
    assert.equal(beforeExpiry.allowed, true);
    const blocked = await shortLimiter.check(resetKey, {
      limit: 1,
      windowMs: 1000,
    });
    assert.equal(blocked.allowed, false);

    await new Promise((resolve) => setTimeout(resolve, 1300));
    const afterExpiry = await shortLimiter.check(resetKey, {
      limit: 1,
      windowMs: 1000,
    });
    assert.equal(afterExpiry.allowed, true);
    await clientA.del(resetKey);
  } finally {
    await clientA.quit().catch(() => {});
    await clientB.quit().catch(() => {});
  }
});

test('real Redis limiter enforces one limit under concurrent requests from two clients', { skip }, async () => {
  const clientA = createClient();
  const clientB = createClient();
  try {
    assert.equal(await clientA.ping(), 'PONG');
    assert.equal(await clientB.ping(), 'PONG');
    const key = `ops:${runId}:concurrent`;
    await clientA.del(key);
    const limiterA = productionLimiter(clientA);
    const limiterB = productionLimiter(clientB);
    const limit = 5;

    const results = await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        (index % 2 === 0 ? limiterA : limiterB).check(key, {
          limit,
          windowMs: 60_000,
        })
      )
    );
    const allowed = results.filter((result) => result.allowed);
    const denied = results.filter((result) => !result.allowed);
    assert.equal(allowed.length, limit);
    assert.equal(denied.length, 24 - limit);
    for (const result of denied) {
      assert.equal(result.allowed, false);
      if (!result.allowed) {
        assert.equal(result.status, 429);
        assert.equal(result.reason, 'RATE_LIMITED');
      }
    }
    assert.equal(await clientA.get(key), '24');
    await clientA.del(key);
  } finally {
    await clientA.quit().catch(() => {});
    await clientB.quit().catch(() => {});
  }
});

test('real Redis buckets separate pre-auth and post-auth limits and reject spoofed IP headers', { skip }, async () => {
  const client = createClient();
  try {
    assert.equal(await client.ping(), 'PONG');
    const env = {
      NODE_ENV: 'production',
      OPERATIONAL_CLIENT_IP_HEADER: 'x-edge-client-ip',
    };
    const headers = new Headers({
      'x-edge-client-ip': '198.51.100.9, 10.0.0.2',
      'x-forwarded-for': '203.0.113.7',
      'x-real-ip': '203.0.113.8',
    });

    assert.equal(getTrustedClientIp(headers, {}), 'unknown-client');
    assert.equal(
      getTrustedClientIp(new Headers({ 'x-forwarded-for': '203.0.113.7' }), {
        OPERATIONAL_CLIENT_IP_HEADER: 'x-forwarded-for',
      }),
      'unknown-client'
    );
    assert.equal(getTrustedClientIp(headers, env), '198.51.100.9');

    const preKey = operationalRateLimitKey(
      'redis-it-recovery',
      'pre_auth',
      headers,
      env
    );
    const postKey = operationalRateLimitKey(
      'redis-it-recovery',
      'post_auth',
      headers,
      env
    );
    assert.equal(preKey, 'ops:redis-it-recovery:pre_auth:198.51.100.9');
    assert.equal(postKey, 'ops:redis-it-recovery:post_auth:198.51.100.9');
    assert.notEqual(preKey, postKey);

    const spoofedKey = 'ops:redis-it-recovery:pre_auth:203.0.113.7';
    await client.del(preKey, postKey, spoofedKey);
    const limiter = new OperationalRedisRateLimiter({
      redis: client as unknown as { eval: (...args: any[]) => Promise<unknown> },
      env,
    });

    for (let i = 0; i < 2; i += 1) {
      const pre = await enforceOperationalRateLimit({
        bucket: 'redis-it-recovery',
        phase: 'pre_auth',
        headers,
        limit: 2,
        windowMs: 60_000,
        limiter,
        env,
      });
      assert.equal(pre.ok, true);
    }
    const preBlocked = await enforceOperationalRateLimit({
      bucket: 'redis-it-recovery',
      phase: 'pre_auth',
      headers,
      limit: 2,
      windowMs: 60_000,
      limiter,
      env,
    });
    assert.equal(preBlocked.ok, false);
    if (!preBlocked.ok) assert.equal(preBlocked.status, 429);

    const postAllowed = await enforceOperationalRateLimit({
      bucket: 'redis-it-recovery',
      phase: 'post_auth',
      headers,
      limit: 1,
      windowMs: 60_000,
      limiter,
      env,
    });
    assert.equal(postAllowed.ok, true);
    const postBlocked = await enforceOperationalRateLimit({
      bucket: 'redis-it-recovery',
      phase: 'post_auth',
      headers,
      limit: 1,
      windowMs: 60_000,
      limiter,
      env,
    });
    assert.equal(postBlocked.ok, false);
    if (!postBlocked.ok) assert.equal(postBlocked.status, 429);

    assert.equal(await client.get(preKey), '3');
    assert.equal(await client.get(postKey), '2');
    assert.equal(await client.get(spoofedKey), null);
    await client.del(preKey, postKey, spoofedKey);
  } finally {
    await client.quit().catch(() => {});
  }
});

test('real Redis limiter fails closed in production when the server is unavailable', { skip }, async () => {
  const unavailable = new Redis('redis://127.0.0.1:6399/0', {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    connectTimeout: 500,
    retryStrategy: () => null,
  });
  try {
    const limiter = new OperationalRedisRateLimiter({
      redis: unavailable as unknown as { eval: (...args: any[]) => Promise<unknown> },
      env: { NODE_ENV: 'production' },
    });
    const decision = await limiter.check(`ops:${runId}:unavailable`, {
      limit: 1,
      windowMs: 1000,
    });
    assert.equal(decision.allowed, false);
    if (!decision.allowed) {
      assert.equal(decision.status, 503);
      assert.equal(decision.reason, 'RATE_LIMIT_UNAVAILABLE');
    }

    const gate = await enforceOperationalRateLimit({
      bucket: 'redis-it-unavailable',
      phase: 'pre_auth',
      headers: new Headers(),
      limit: 1,
      windowMs: 1000,
      limiter,
      env: { NODE_ENV: 'production' },
    });
    assert.equal(gate.ok, false);
    if (!gate.ok) {
      assert.equal(gate.status, 503);
      assert.equal(gate.error, 'Rate limit service unavailable');
    }
  } finally {
    unavailable.disconnect();
  }
});

test('health endpoint returns HTTP 503 when production Redis is unavailable', { skip }, async () => {
  const script = `
const mod = await import('./src/app/api/internal/health/route.ts');
const GET = mod.GET ?? mod.default?.GET;
const response = await GET(new Request('http://127.0.0.1:3000/api/internal/health', {
  headers: {
    'x-edge-client-ip': '198.51.100.9',
    'x-forwarded-for': '203.0.113.7'
  }
}));
const body = await response.json().catch(() => ({}));
console.log('ZKR_RESULT=' + JSON.stringify({ status: response.status, body }));
process.exit(0);
`;
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        REDIS_URL: 'redis://127.0.0.1:6399/0',
        OPERATIONS_SECRET: 'ci_dummy_secret',
        OPERATIONAL_CLIENT_IP_HEADER: 'x-edge-client-ip',
      },
    }
  );
  assert.equal(
    child.status,
    0,
    `child failed: ${String(child.stderr || child.stdout).slice(0, 500)}`
  );
  const line = String(child.stdout)
    .split(/\r?\n/)
    .find((entry) => entry.startsWith('ZKR_RESULT='));
  assert.ok(line, `missing ZKR_RESULT line: ${String(child.stdout).slice(0, 300)}`);
  const result = JSON.parse(line!.slice('ZKR_RESULT='.length));
  assert.equal(result.status, 503);
  assert.equal(result.body.error, 'Rate limit service unavailable');
});
