import test from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../../src/types/trading';
import {
  BybitRateLimiter,
  RateLimitAlertGate,
  computeBackoffDelayMs,
  computeNextCandleCloseDelayMs,
  isRateLimitError,
  parseRateLimitHeaders,
} from './rateLimiter';
import { countMissingClosedCandles, findMissingRanges, mergeCandles } from './candleCacheUtils';

test('parseRateLimitHeaders and isRateLimitError handle Bybit headers and codes', () => {
  const headers = parseRateLimitHeaders((k) => {
    if (k === 'x-bapi-limit-status') return '2';
    if (k === 'x-bapi-limit-reset-timestamp') return '1700000050000';
    return null;
  });
  assert.equal(headers.limitStatus, 2);
  assert.equal(headers.resetTimestampMs, 1700000050000);

  assert.equal(isRateLimitError(200, 10006), true);
  assert.equal(isRateLimitError(429, null), true);
  assert.equal(isRateLimitError(403, null), true);
  assert.equal(isRateLimitError(200, 0), false);
  assert.equal(isRateLimitError(500, 10001), false);
});

test('computeBackoffDelayMs follows 60s -> 120s -> 240s -> 480s -> 600s cap and honors header reset', () => {
  const now = 1_700_000_000_000;
  assert.equal(computeBackoffDelayMs(0, null, now), 60_000);
  assert.equal(computeBackoffDelayMs(1, null, now), 120_000);
  assert.equal(computeBackoffDelayMs(2, null, now), 240_000);
  assert.equal(computeBackoffDelayMs(3, null, now), 480_000);
  assert.equal(computeBackoffDelayMs(4, null, now), 600_000);
  assert.equal(computeBackoffDelayMs(9, null, now), 600_000);

  // Header asks for 180s wait -> longer than level 0 (60s), so honor 181s
  assert.equal(computeBackoffDelayMs(0, now + 180_000, now), 181_000);
  // Header asks for 900s -> still capped at 600s
  assert.equal(computeBackoffDelayMs(0, now + 900_000, now), 600_000);
});

test('computeNextCandleCloseDelayMs aligns to 4H and 1D UTC boundaries + 5s safety delay', () => {
  // 2026-01-01T03:50:00.000Z -> next 4H close is 04:00:05Z (10m 5s later)
  const before4h = Date.parse('2026-01-01T03:50:00.000Z');
  const next4h = computeNextCandleCloseDelayMs('240', before4h, 5_000);
  assert.equal(new Date(next4h.nextRunAt).toISOString(), '2026-01-01T04:00:05.000Z');
  assert.equal(next4h.delayMs, 605_000);

  // Just after 04:00:05Z -> advances to 08:00:05Z
  const after4h = Date.parse('2026-01-01T04:00:06.000Z');
  const next4hAfter = computeNextCandleCloseDelayMs('240', after4h, 5_000);
  assert.equal(new Date(next4hAfter.nextRunAt).toISOString(), '2026-01-01T08:00:05.000Z');

  // Daily: 2026-01-01T12:00:00Z -> next daily close is 2026-01-02T00:00:05Z
  const midday = Date.parse('2026-01-01T12:00:00.000Z');
  const nextD = computeNextCandleCloseDelayMs('D', midday, 5_000);
  assert.equal(new Date(nextD.nextRunAt).toISOString(), '2026-01-02T00:00:05.000Z');
});

test('RateLimitAlertGate sends warnings at most once per 30m and one recovery message', () => {
  const gate = new RateLimitAlertGate(30 * 60_000);
  const t0 = 1_700_000_000_000;
  assert.equal(gate.shouldSendRecovery(), false);
  assert.equal(gate.shouldSendWarning(t0), true);
  assert.equal(gate.shouldSendWarning(t0 + 60_000), false);
  assert.equal(gate.shouldSendWarning(t0 + 29 * 60_000), false);
  assert.equal(gate.shouldSendWarning(t0 + 31 * 60_000), true);
  assert.equal(gate.shouldSendRecovery(), true);
  assert.equal(gate.shouldSendRecovery(), false);
});

test('BybitRateLimiter enforces cap, deduplicates in-flight calls, and tracks RPM + backoff recovery', async () => {
  let fakeNow = 1_700_000_000_000;
  const sleeps: number[] = [];
  let rateLimitEvents = 0;
  let recoveredEvents = 0;

  const limiter = new BybitRateLimiter({
    maxPerSecond: 5,
    minJitterMs: 0,
    maxJitterMs: 0,
    now: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
    random: () => 0,
    callbacks: {
      onRateLimit: () => {
        rateLimitEvents += 1;
      },
      onRecovered: () => {
        recoveredEvents += 1;
      },
    },
  });

  // Deduplicate two simultaneous identical requests
  let calls = 0;
  const [a, b] = await Promise.all([
    limiter.deduplicate('kline:BTCUSDT:240:3', async () => {
      calls += 1;
      return limiter.schedule(async () => 'ok');
    }),
    limiter.deduplicate('kline:BTCUSDT:240:3', async () => {
      calls += 1;
      return limiter.schedule(async () => 'ok');
    }),
  ]);
  assert.equal(a, 'ok');
  assert.equal(b, 'ok');
  assert.equal(calls, 1);

  // Fire 6 sequential calls; total elapsed must be >= 1000ms for 5 req/s pacing
  const startTime = fakeNow;
  for (let i = 0; i < 6; i++) {
    await limiter.schedule(async () => i);
  }
  assert.ok(fakeNow - startTime >= 1_000, `Expected >=1000ms pacing, got ${fakeNow - startTime}ms`);

  // Trigger rate-limit backoff and confirm next call waits 60s then emits recovery once
  const pauseMs = limiter.triggerRateLimitBackoff({
    endpoint: '/v5/market/kline',
    statusCode: 200,
    retCode: 10006,
    message: 'Too many visits',
  });
  assert.equal(pauseMs, 60_000);
  assert.equal(rateLimitEvents, 1);
  assert.equal(limiter.isBackedOff(), true);

  const beforeBackoffWait = fakeNow;
  await limiter.schedule(async () => {
    limiter.recordSuccess();
  });
  assert.ok(fakeNow - beforeBackoffWait >= 60_000);
  assert.equal(recoveredEvents, 1);
  assert.equal(limiter.isBackedOff(), false);

  const stats = limiter.getStats();
  assert.equal(stats.dedupHits, 1);
  // After the 60s backoff pause, the earlier 7 calls rolled out of the 1-minute window
  assert.equal(stats.requestsPerMinute, 1);
  assert.equal(stats.totalRequests, 8);
  assert.equal(stats.lastRateLimitEvent?.retCode, 10006);
  assert.ok(sleeps.length > 0);
});

test('candleCacheUtils merges closed candles cleanly and detects missing history ranges', () => {
  const step = 4 * 3_600_000;
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  const make = (idx: number, closed = true): Candle => ({
    timestamp: base + idx * step,
    open: 100,
    high: 105,
    low: 95,
    close: 100 + idx,
    volume: 10,
    closed,
  });

  const merged = mergeCandles([make(2), make(0)], [make(1), make(2), make(3, false)], true);
  assert.deepEqual(
    merged.map((c) => c.timestamp),
    [base, base + step, base + 2 * step],
  );

  // At 00:00 on day 2 (idx=6), latest expected closed bar start is idx=5
  const now = base + 6 * step;
  assert.equal(countMissingClosedCandles(merged, '240', now), 3);

  const missing = findMissingRanges(merged, '240', base - 10 * step, now);
  assert.equal(missing.length, 2);
  assert.equal(missing[0].start, base - 10 * step);
  assert.equal(missing[0].end, base - 1);
  assert.equal(missing[1].start, base + 3 * step);
  assert.equal(missing[1].end, now);
});
