import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DAY_RIDER_SETTINGS, type Candle } from '../../src/types/trading';
import { calculateRSI, calculateSMA, calculateSessionVWAP } from './indicators';
import {
  checkCostGuard,
  computeDayRiderInitialStop,
  computeOpeningRangeForDay,
  evaluate1HTrendGate,
  evaluateDayRiderSignal,
  formatOrderLinkId,
  isWithinUtcSession,
  parseStrategyFromOrderLinkId,
} from './dayRider';
import { runDayRiderBacktest } from './dayRiderBacktester';

const M15 = 15 * 60_000;
const H1 = 60 * 60_000;

function makeCandles(
  startIso: string,
  stepMs: number,
  rows: Array<{ o: number; h: number; l: number; c: number; v?: number }>,
): Candle[] {
  const start = Date.parse(startIso);
  return rows.map((r, i) => ({
    timestamp: start + i * stepMs,
    open: r.o,
    high: r.h,
    low: r.l,
    close: r.c,
    volume: r.v ?? 100,
    closed: true,
  }));
}

test('calculateRSI, calculateSMA, and UTC-resetting calculateSessionVWAP work causally', () => {
  const closes = Array.from({ length: 30 }, (_, i) => 100 + i * 2);
  const rsi = calculateRSI(closes, 14);
  assert.equal(rsi[13], null);
  assert.ok(rsi[29]! > 95); // Pure monotonic uptrend -> RSI near 100

  const sma = calculateSMA([10, 20, 30, 40], 2);
  assert.deepEqual(sma, [null, 15, 25, 35]);

  // Day 1 has price 100; Day 2 resets at 00:00 UTC to price 200
  const candles = makeCandles('2026-01-01T23:30:00Z', M15, [
    { o: 100, h: 100, l: 100, c: 100, v: 500 },
    { o: 100, h: 100, l: 100, c: 100, v: 500 },
    { o: 200, h: 200, l: 200, c: 200, v: 10 }, // 00:00 UTC reset
  ]);
  const vwap = calculateSessionVWAP(candles);
  assert.equal(vwap[1], 100);
  assert.equal(vwap[2], 200);
});

test('cost guard blocks tight stops and formats plain-English skip reason', () => {
  // Default round-trip cost: 2*0.055 + 0.03 = 0.14%; 3x = 0.42% min stop
  const blocked = checkCostGuard({
    entryPrice: 100,
    stopPrice: 99.7, // 0.30% < 0.42%
    takerFeePct: 0.055,
    slippagePct: 0.03,
    minStopCostMultiple: 3,
  });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason!, /skipped: edge too small vs fees/);

  const ok = checkCostGuard({
    entryPrice: 100,
    stopPrice: 99.2, // 0.80% >= 0.42%
    takerFeePct: 0.055,
    slippagePct: 0.03,
    minStopCostMultiple: 3,
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.reason, null);
});

test('orderLinkId tags distinguish Trend Rider, SuperTrend, and Day Rider Mode A/B', () => {
  assert.equal(parseStrategyFromOrderLinkId(formatOrderLinkId('trend_rider')), 'TR');
  assert.equal(parseStrategyFromOrderLinkId(formatOrderLinkId('trend_rider', undefined, true)), 'ST');
  assert.equal(parseStrategyFromOrderLinkId(formatOrderLinkId('day_rider', 'A')), 'DR-A');
  assert.equal(parseStrategyFromOrderLinkId(formatOrderLinkId('day_rider', 'B')), 'DR-B');
});

test('1H trend gate, UTC session filter, and wider stop logic work accurately', () => {
  const up1h = makeCandles(
    '2026-01-01T00:00:00Z',
    H1,
    Array.from({ length: 220 }, (_, i) => ({ o: 100 + i, h: 102 + i, l: 99 + i, c: 101 + i })),
  );
  assert.equal(evaluate1HTrendGate(up1h, 50, 200).gate, 'long');

  const down1h = makeCandles(
    '2026-01-01T00:00:00Z',
    H1,
    Array.from({ length: 220 }, (_, i) => ({ o: 500 - i, h: 502 - i, l: 499 - i, c: 499 - i })),
  );
  assert.equal(evaluate1HTrendGate(down1h, 50, 200).gate, 'short');

  assert.equal(isWithinUtcSession(Date.parse('2026-01-10T06:59:00Z'), 7, 21), false);
  assert.equal(isWithinUtcSession(Date.parse('2026-01-10T09:00:00Z'), 7, 21), true);
  assert.equal(isWithinUtcSession(Date.parse('2026-01-10T21:00:00Z'), 7, 21), false);

  // Wider of 1.5*ATR (1.5*2=3 -> 97) or pullback swing low (95) => 95
  assert.equal(computeDayRiderInitialStop('Buy', 100, 2, 95, 1.5), 95);
  assert.equal(computeDayRiderInitialStop('Buy', 100, 2, 99, 1.5), 97);
  assert.equal(computeDayRiderInitialStop('Sell', 100, 2, 106, 1.5), 106);
});

test('Opening Range Breakout skips day when range exceeds 1.5 x ATR(14)', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ o: 100, h: 101, l: 99, c: 100, v: 50 }));
  // Start 07:00 UTC -> idx 8 is 09:00 UTC
  rows[8] = { o: 100, h: 110, l: 90, c: 102, v: 100 }; // huge 20pt range
  const c15 = makeCandles('2026-01-10T07:00:00Z', M15, rows);
  const atrSeries = c15.map(() => 2);
  const orb = computeOpeningRangeForDay(c15, c15[9].timestamp, 9, 0, atrSeries, 1.5);
  assert.ok(orb);
  assert.equal(orb!.skippedWide, true);
});

test('Day Rider Mode A/B evaluation and backtester produce gross vs net metrics & R-multiples', () => {
  // Build steady uptrend 1H gate
  const c1h = makeCandles(
    '2025-12-01T00:00:00Z',
    H1,
    Array.from({ length: 400 }, (_, i) => ({ o: 100 + i * 0.2, h: 101 + i * 0.2, l: 99 + i * 0.2, c: 100.5 + i * 0.2, v: 1000 })),
  );

  // Build 15m data with morning dips to EMA20 and afternoon rallies inside 07:00–21:00 UTC
  const c15Rows: Array<{ o: number; h: number; l: number; c: number; v: number }> = [];
  let px = 140;
  for (let i = 0; i < 600; i++) {
    const slot = i % 96;
    const isOrbBar = slot === 36; // 09:00 UTC
    if (isOrbBar) {
      c15Rows.push({ o: px, h: px + 1.2, l: px - 0.6, c: px + 0.5, v: 120 });
      px += 0.5;
    } else if (slot >= 37 && slot <= 44) {
      // Gentle pullback followed by bullish bounce
      const dip = slot % 3 === 0 ? -1.2 : 1.4;
      c15Rows.push({ o: px, h: px + Math.max(1.2, dip + 0.8), l: px + Math.min(-0.8, dip - 0.4), c: px + dip, v: 300 });
      px += dip;
    } else {
      const drift = 0.15;
      c15Rows.push({ o: px, h: px + 0.8, l: px - 0.6, c: px + drift, v: 100 });
      px += drift;
    }
  }
  const c15 = makeCandles('2025-12-10T00:00:00Z', M15, c15Rows);

  const evalRes = evaluateDayRiderSignal({
    symbol: 'BTCUSDT',
    enabled: true,
    candles15m: c15.slice(0, 200),
    candles1h: c1h,
    settings: { ...DEFAULT_DAY_RIDER_SETTINGS, mode: 'both' },
    lastPrice: c15[199].close,
    activePosition: null,
    orbTakenLongToday: false,
    orbTakenShortToday: false,
    lockedForDay: false,
  });
  assert.equal(evalRes.signal.trendGate, 'long');

  const bt = runDayRiderBacktest({
    candlesBySymbol: { BTCUSDT: { c15, c1h } },
    symbols: ['BTCUSDT'],
    settings: { ...DEFAULT_DAY_RIDER_SETTINGS, mode: 'both' },
    startingEquity: 10_000,
    days: 10,
  });
  assert.ok(bt.full.numTrades >= 1, `expected >= 1 Day Rider trade, got ${bt.full.numTrades}`);
  assert.ok(bt.full.totalCosts > 0);
  assert.ok(bt.full.endingEquityGross > bt.full.endingEquityNet);
  assert.equal(bt.byMode.length, 2);
  assert.equal(bt.byPair.length, 1);
  assert.ok(bt.byHour.length >= 1);
});
