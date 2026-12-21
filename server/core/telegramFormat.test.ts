import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml,
  formatBotLifecycle,
  formatDailySummary,
  formatDuration,
  formatHeartbeat,
  formatStopLossMoved,
  formatTradeClosed,
  formatTradeOpened,
  formatWarningOrError,
  parseTelegramCommand,
  sanitizeTelegramError,
} from './telegramFormat';

test('escapeHtml neutralizes HTML special characters', () => {
  assert.equal(escapeHtml('<script>"a" & \'b\'</script>'), '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;');
});

test('sanitizeTelegramError strips bot token from errors and URLs', () => {
  const fakeToken = '123456:ABCdef_GHI-jkl';
  const raw = `POST https://api.telegram.org/bot${fakeToken}/sendMessage failed`;
  assert.ok(!sanitizeTelegramError(raw, fakeToken).includes(fakeToken));
  assert.match(sanitizeTelegramError(raw, fakeToken), /\[REDACTED\]/);
  // Also scrubs via regex even without passing token
  assert.ok(!sanitizeTelegramError(raw).includes('ABCdef_GHI-jkl'));
});

test('all notification formatters prefix [DEMO] or [MAINNET] and include required details', () => {
  const opened = formatTradeOpened({
    env: 'demo',
    symbol: 'SOLUSDT',
    side: 'Buy',
    entryPrice: 150.5,
    qty: 10,
    positionValue: 1505,
    leverage: 3,
    stopLoss: 141.2,
    riskUsd: 93,
    riskPct: 1,
    reason: '4H closed above 20-candle high, <EMA200>',
  });
  assert.match(opened, /\[DEMO\] 🟢 TRADE OPENED/);
  assert.match(opened, /&lt;EMA200&gt;/);

  const shortOpened = formatTradeOpened({
    env: 'mainnet',
    symbol: 'BTCUSDT',
    side: 'Sell',
    entryPrice: 90000,
    qty: 0.01,
    positionValue: 900,
    leverage: 3,
    stopLoss: 92000,
    riskUsd: 20,
    riskPct: 1,
    reason: '4H breakdown',
  });
  assert.match(shortOpened, /\[MAINNET\] 🔴 TRADE OPENED/);

  const moved = formatStopLossMoved({
    env: 'demo',
    symbol: 'ETHUSDT',
    oldStop: 2900,
    newStop: 3020,
    currentPrice: 3150,
    unrealizedPnl: 120.5,
  });
  assert.match(moved, /\[DEMO\] STOP LOSS MOVED/);

  const closedWin = formatTradeClosed({
    env: 'demo',
    symbol: 'ETHUSDT',
    side: 'Buy',
    entryPrice: 3000,
    exitPrice: 3200,
    qty: 1,
    pnlUsd: 196,
    pnlPct: 6.53,
    durationMs: 5 * 3_600_000,
    exitReason: 'trailing stop',
    newBalance: 10196,
  });
  assert.match(closedWin, /✅ TRADE CLOSED/);
  assert.match(closedWin, /5h/);

  const closedLoss = formatTradeClosed({
    env: 'demo',
    symbol: 'ETHUSDT',
    side: 'Buy',
    entryPrice: 3000,
    exitPrice: 2900,
    qty: 1,
    pnlUsd: -102,
    pnlPct: -3.4,
    durationMs: 90_000,
    exitReason: 'initial stop',
    newBalance: 9898,
  });
  assert.match(closedLoss, /❌ TRADE CLOSED/);

  assert.match(formatBotLifecycle({ env: 'demo', event: 'PAUSED', reason: 'daily loss limit' }), /BOT PAUSED/);
  assert.match(formatWarningOrError({ env: 'mainnet', severity: 'critical', title: 'EMERGENCY STOP', detail: 'triggered' }), /🚨 EMERGENCY STOP/);
  assert.match(formatDailySummary({ env: 'demo', dateUtc: '2026-12-21', tradesToday: 2, wins: 1, losses: 1, dailyPnl: 45, balance: 10045, positions: [] }), /DAILY SUMMARY/);
  assert.match(formatHeartbeat({ env: 'demo', botStatus: 'running', entriesPaused: false, openPositionsCount: 1, balance: 10045 }), /Bot is alive and running 💓/);
  assert.equal(formatDuration(2 * 86_400_000 + 3 * 3_600_000), '2d 3h');
});

test('parseTelegramCommand handles valid commands, bot suffixes, and ignores non-commands', () => {
  assert.equal(parseTelegramCommand('/status'), 'status');
  assert.equal(parseTelegramCommand('/positions@TrendRiderBot'), 'positions');
  assert.equal(parseTelegramCommand('/confirmstop'), 'confirmstop');
  assert.equal(parseTelegramCommand('/STOP'), 'stop');
  assert.equal(parseTelegramCommand('/unknown'), null);
  assert.equal(parseTelegramCommand('hello'), null);
  assert.equal(parseTelegramCommand(undefined), null);
});
