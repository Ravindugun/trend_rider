import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, type Candle } from '../../src/types/trading';
import { formatByStep, roundPriceToTick, roundQtyToStep } from './rounding';
import {
  calculateADX,
  calculateATR,
  calculateEMA,
  calculatePriorDonchian,
  calculateSuperTrend,
} from './indicators';
import { computeChandelierStop, computeInitialStop, evaluateTrendRiderSignal } from './strategy';
import { calculateOrderSize, checkConsecutiveLosses, checkDailyLossLimit, checkPositionSlot } from './riskManager';
import { runBacktest } from './backtester';

function makeCandles(closes: number[], spread = 2, startTs = 1_700_000_000_000, stepMs = 4 * 3_600_000): Candle[] {
  return closes.map((close, i) => ({
    timestamp: startTs + i * stepMs,
    open: i === 0 ? close - 0.5 : closes[i - 1],
    high: close + spread,
    low: close - spread,
    close,
    volume: 1000,
    closed: true,
  }));
}

test('rounding floors quantities to qtyStep and rounds prices to tickSize', () => {
  assert.equal(roundQtyToStep(0.1239, 0.001), 0.123);
  assert.equal(roundQtyToStep(15.9, 1), 15);
  assert.equal(roundPriceToTick(95123.47, 0.1, 'nearest'), 95123.5);
  assert.equal(roundPriceToTick(95123.49, 0.1, 'floor'), 95123.4);
  assert.equal(roundPriceToTick(95123.41, 0.1, 'ceil'), 95123.5);
  assert.equal(formatByStep(0.12, 0.001), '0.120');
});

test('prior Donchian channel excludes the current candle (no lookahead)', () => {
  const candles = makeCandles([10, 12, 11, 13, 100], 1);
  // Period 4: index 4 compares against candles [0..3], NOT index 4 (101)
  const dc = calculatePriorDonchian(candles, 4);
  assert.equal(dc.high[3], null);
  assert.equal(dc.high[4], 14); // max high of [11, 13, 12, 14]
  assert.equal(dc.low[4], 9); // min low of [9, 11, 10, 12]
});

test('EMA, ATR, ADX, and SuperTrend produce sensible values on trending data', () => {
  const uptrend = Array.from({ length: 80 }, (_, i) => 100 + i * 2);
  const candles = makeCandles(uptrend, 1.5);

  const ema = calculateEMA(uptrend, 20);
  assert.equal(ema[18], null);
  assert.ok(ema[79]! < uptrend[79]); // EMA lags uptrend price

  const atr = calculateATR(candles, 14);
  assert.equal(atr[12], null);
  assert.ok(atr[79]! > 0);

  const adx = calculateADX(candles, 14);
  assert.ok(adx[79]! > 25); // Strong linear uptrend has high ADX

  const st = calculateSuperTrend(candles, 10, 3);
  assert.equal(st[79].direction, 'up');
  assert.ok(st[79].value! < candles[79].close);
});

test('Chandelier trailing stop only moves in the profitable direction', () => {
  // Long: cannot move down
  assert.equal(computeChandelierStop('Buy', 120, 100, 3, 3, 115), 115); // 111 < 115 -> stays 115
  assert.equal(computeChandelierStop('Buy', 130, 100, 3, 3, 115), 121); // 121 > 115 -> moves up to 121
  // Short: cannot move up
  assert.equal(computeChandelierStop('Sell', 120, 90, 3, 3, 95), 95); // 99 > 95 -> stays 95
  assert.equal(computeChandelierStop('Sell', 120, 80, 3, 3, 95), 89); // 89 < 95 -> moves down to 89

  assert.equal(computeInitialStop('Buy', 100, 4, 3), 88);
  assert.equal(computeInitialStop('Sell', 100, 4, 3), 112);
});

test('risk manager sizes trades, enforces leverage cap, live cap, and circuit breakers', () => {
  const btc = { symbol: 'BTCUSDT' as const, minOrderQty: 0.001, maxOrderQty: 100, qtyStep: 0.001, tickSize: 0.1, priceScale: 1 };

  // 1% of 10,000 = $100 risk. Stop distance = $1,000 -> 0.1 BTC ($10,000 notional = 1x <= 3x cap)
  const sized = calculateOrderSize({
    balance: 10_000,
    entryPrice: 100_000,
    stopPrice: 99_000,
    side: 'Buy',
    instrument: btc,
    settings: DEFAULT_SETTINGS,
    env: 'demo',
  });
  assert.equal(sized.allowed, true);
  assert.equal(sized.qty, 0.1);
  assert.equal(sized.cappedByLeverage, false);

  // Tight stop distance ($100) would require 1 BTC ($100k = 10x), must cap at 3x ($30k = 0.3 BTC)
  const capped = calculateOrderSize({
    balance: 10_000,
    entryPrice: 100_000,
    stopPrice: 99_900,
    side: 'Buy',
    instrument: btc,
    settings: DEFAULT_SETTINGS,
    env: 'demo',
  });
  assert.equal(capped.allowed, true);
  assert.equal(capped.cappedByLeverage, true);
  assert.equal(capped.qty, 0.3);

  // Live mainnet max position cap ($1,000) reduces qty further
  const liveCapped = calculateOrderSize({
    balance: 10_000,
    entryPrice: 100_000,
    stopPrice: 99_000,
    side: 'Buy',
    instrument: btc,
    settings: { ...DEFAULT_SETTINGS, liveMaxPositionUsd: 1000 },
    env: 'mainnet',
  });
  assert.equal(liveCapped.allowed, true);
  assert.equal(liveCapped.cappedByLiveMax, true);
  assert.equal(liveCapped.qty, 0.01);

  // Daily loss limit 3% of $10,000 = -$300
  assert.equal(checkDailyLossLimit(10_000, -250, 0, 3).allowed, true);
  assert.equal(checkDailyLossLimit(10_000, -310, 0, 3).pauseBot, true);

  // Consecutive losses
  assert.equal(checkConsecutiveLosses(2, 3, 24).allowed, true);
  assert.equal(checkConsecutiveLosses(3, 3, 24).pauseBot, true);

  // Position slots
  assert.equal(checkPositionSlot('BTCUSDT', [{ symbol: 'BTCUSDT' }], 2).allowed, false);
  assert.equal(checkPositionSlot('SOLUSDT', [{ symbol: 'BTCUSDT' }, { symbol: 'ETHUSDT' }], 2).allowed, false);
  assert.equal(checkPositionSlot('SOLUSDT', [{ symbol: 'BTCUSDT' }], 2).allowed, true);
});

test('Trend Rider ignores forming candles and triggers LONG breakout with cooldown check', () => {
  const daily = makeCandles(
    Array.from({ length: 220 }, (_, i) => 50 + i * 0.5),
    1,
    1_680_000_000_000,
    86_400_000,
  );
  const entry = makeCandles(
    Array.from({ length: 60 }, (_, i) => 100 + i * 1.5),
    1,
    1_698_000_000_000,
    4 * 3_600_000,
  );
  // Append a wild forming candle that must be IGNORED
  entry.push({
    timestamp: entry.at(-1)!.timestamp + 4 * 3_600_000,
    open: 190,
    high: 999,
    low: 1,
    close: 1,
    volume: 5000,
    closed: false,
  });

  const evalRes = evaluateTrendRiderSignal({
    symbol: 'SOLUSDT',
    enabled: true,
    entryCandles: entry,
    regimeCandles: daily,
    settings: DEFAULT_SETTINGS,
    lastPrice: 190,
    activePosition: null,
    cooldown: null,
  });
  assert.equal(evalRes.signal.regime, 'long_only');
  assert.equal(evalRes.signal.action, 'enter_long');
  assert.ok(evalRes.initialStopLoss !== null && evalRes.initialStopLoss < evalRes.signal.lastClosedClose!);
  assert.match(evalRes.signal.reason, /SOL: daily above EMA200/);

  // With cooldown active on Buy, breakout is skipped
  const cooled = evaluateTrendRiderSignal({
    symbol: 'SOLUSDT',
    enabled: true,
    entryCandles: entry,
    regimeCandles: daily,
    settings: DEFAULT_SETTINGS,
    lastPrice: 190,
    activePosition: null,
    cooldown: { side: 'Buy', stoppedAtCandleTime: entry[57].timestamp, candlesSinceStop: 1 },
  });
  assert.equal(cooled.signal.action, 'skip');
  assert.equal(cooled.signal.cooldownRemaining, 2);
});

test('backtester computes fees, slippage, equity curve, and split-sample metrics', () => {
  const dailyCloses = Array.from({ length: 420 }, (_, i) => 100 + i * 0.8);
  const daily = makeCandles(dailyCloses, 2, 1_650_000_000_000, 86_400_000);
  // Flat consolidation followed by two distinct rallies to guarantee breakouts in both halves
  const entryCloses: number[] = [];
  for (let i = 0; i < 1200; i++) {
    if (i < 100) entryCloses.push(100 + (i % 2 === 0 ? 0.5 : -0.5));
    else if (i < 350) entryCloses.push(100 + (i - 100) * 3.0);
    else if (i < 550) entryCloses.push(850 - (i - 350) * 1.8);
    else if (i < 900) entryCloses.push(490 + (i - 550) * 3.2);
    else entryCloses.push(1610 - (i - 900) * 1.5);
  }
  const entry = makeCandles(entryCloses, 1.0, 1_670_000_000_000, 4 * 3_600_000);

  const result = runBacktest({
    candlesBySymbol: { BTCUSDT: { entry, daily } },
    symbols: ['BTCUSDT'],
    settings: DEFAULT_SETTINGS,
    startingEquity: 10_000,
    years: 1,
  });

  assert.ok(result.trades.length >= 2, `expected >= 2 trades, got ${result.trades.length}`);
  assert.ok(result.full.totalFees > 0);
  assert.ok(result.equityCurve.length > 10);
  assert.equal(result.firstHalf.numTrades + result.secondHalf.numTrades, result.full.numTrades);
});
