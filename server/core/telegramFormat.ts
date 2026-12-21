import type { BybitEnv, OpenPosition, PositionSide } from '../../src/types/trading';

/**
 * Pure formatting, HTML escaping, token redaction, and command parsing helpers
 * for Telegram notifications and remote bot commands.
 */

export function escapeHtml(input: unknown): string {
  const s = String(input ?? '');
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Ensures a Telegram bot token can never appear in logs, errors, or UI messages. */
export function sanitizeTelegramError(message: string, token?: string): string {
  let clean = message;
  if (token && token.length > 0) {
    clean = clean.split(token).join('[REDACTED]');
  }
  clean = clean.replace(/\/bot\d+:[A-Za-z0-9_-]+/g, '/bot[REDACTED]');
  return clean;
}

export function prefixTitle(env: BybitEnv, title: string, strategyLabel?: string): string {
  const envTag = env === 'mainnet' ? 'MAINNET' : 'DEMO';
  const strat = strategyLabel ? ` | ${strategyLabel.toUpperCase()}` : '';
  return `<b>[${envTag}${strat}] ${escapeHtml(title)}</b>`;
}

function fmtUsd(val: number | null | undefined, signed = false): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const sign = signed ? (val > 0 ? '+' : val < 0 ? '-' : '') : val < 0 ? '-' : '';
  return `${sign}$${Math.abs(val).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtNum(val: number | null | undefined, maxDecimals = 4): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return val.toLocaleString('en-US', { maximumFractionDigits: maxDecimals });
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '<1m';
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin < 60) return `${Math.max(1, totalMin)}m`;
  const totalHrs = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHrs < 24) return remMin > 0 ? `${totalHrs}h ${remMin}m` : `${totalHrs}h`;
  const days = Math.floor(totalHrs / 24);
  const remHrs = totalHrs % 24;
  return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
}

export function formatTradeOpened(params: {
  env: BybitEnv;
  strategyLabel?: string;
  mode?: 'A' | 'B';
  symbol: string;
  side: PositionSide;
  entryPrice: number;
  qty: number;
  positionValue: number;
  leverage: number;
  stopLoss: number;
  riskUsd: number;
  riskPct: number;
  reason: string;
}): string {
  const isLong = params.side === 'Buy';
  const icon = isLong ? '🟢' : '🔴';
  const sideLabel = isLong ? 'LONG' : 'SHORT';
  const modeLine = params.mode ? ` · Mode ${params.mode}` : '';
  return [
    prefixTitle(params.env, `${icon} TRADE OPENED`, params.strategyLabel),
    `Pair: <b>${escapeHtml(params.symbol)}</b> (${sideLabel}${modeLine})`,
    `Entry: <code>${escapeHtml(fmtNum(params.entryPrice))}</code>`,
    `Qty: <code>${escapeHtml(fmtNum(params.qty, 6))}</code> · Value: <code>${escapeHtml(fmtUsd(params.positionValue))}</code>`,
    `Leverage: <code>${escapeHtml(params.leverage)}x</code> (isolated)`,
    `Stop Loss: <code>${escapeHtml(fmtNum(params.stopLoss))}</code>`,
    `Risk: <code>${escapeHtml(fmtUsd(params.riskUsd))}</code> (${escapeHtml(params.riskPct.toFixed(2))}% of balance)`,
    `Reason: ${escapeHtml(params.reason)}`,
  ].join('\n');
}

export function formatStopLossMoved(params: {
  env: BybitEnv;
  strategyLabel?: string;
  mode?: 'A' | 'B';
  symbol: string;
  oldStop: number;
  newStop: number;
  currentPrice: number;
  unrealizedPnl: number;
}): string {
  const modeTag = params.mode ? ` (Mode ${params.mode})` : '';
  return [
    prefixTitle(params.env, 'STOP LOSS MOVED (TRAILING)', params.strategyLabel),
    `Pair: <b>${escapeHtml(params.symbol)}</b>${modeTag}`,
    `Stop: <code>${escapeHtml(fmtNum(params.oldStop))}</code> → <code>${escapeHtml(fmtNum(params.newStop))}</code>`,
    `Current Price: <code>${escapeHtml(fmtNum(params.currentPrice))}</code>`,
    `Unrealized PnL: <code>${escapeHtml(fmtUsd(params.unrealizedPnl, true))}</code>`,
  ].join('\n');
}

export function formatTradeClosed(params: {
  env: BybitEnv;
  strategyLabel?: string;
  mode?: 'A' | 'B';
  symbol: string;
  side: PositionSide;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  pnlUsd: number;
  pnlPct: number;
  rMultiple?: number | null;
  durationMs: number;
  exitReason: string;
  newBalance: number | null;
}): string {
  const icon = params.pnlUsd >= 0 ? '✅' : '❌';
  const sideLabel = params.side === 'Buy' ? 'LONG' : 'SHORT';
  const modeTag = params.mode ? ` · Mode ${params.mode}` : '';
  const rText =
    params.rMultiple !== null && params.rMultiple !== undefined && Number.isFinite(params.rMultiple)
      ? ` · <b>${params.rMultiple >= 0 ? '+' : ''}${params.rMultiple.toFixed(2)}R</b>`
      : '';
  return [
    prefixTitle(params.env, `${icon} TRADE CLOSED`, params.strategyLabel),
    `Pair: <b>${escapeHtml(params.symbol)}</b> (${sideLabel}${modeTag})`,
    `Entry: <code>${escapeHtml(fmtNum(params.entryPrice))}</code> → Exit: <code>${escapeHtml(fmtNum(params.exitPrice))}</code>`,
    `Qty: <code>${escapeHtml(fmtNum(params.qty, 6))}</code> · Duration: ${escapeHtml(formatDuration(params.durationMs))}`,
    `PnL: <b>${escapeHtml(fmtUsd(params.pnlUsd, true))}</b> (${escapeHtml((params.pnlPct >= 0 ? '+' : '') + params.pnlPct.toFixed(2))}%)${rText}`,
    `Exit Reason: ${escapeHtml(params.exitReason)}`,
    `New Balance: <code>${escapeHtml(fmtUsd(params.newBalance))}</code>`,
  ].join('\n');
}

export function formatCostGuardSkip(params: {
  env: BybitEnv;
  strategyLabel?: string;
  mode: 'A' | 'B';
  symbol: string;
  side: PositionSide;
  reason: string;
}): string {
  return [
    prefixTitle(params.env, '⚠️ TRADE SKIPPED (COST GUARD)', params.strategyLabel),
    `Pair: <b>${escapeHtml(params.symbol)}</b> (${params.side === 'Buy' ? 'LONG' : 'SHORT'} · Mode ${params.mode})`,
    escapeHtml(params.reason),
  ].join('\n');
}

export function formatBotLifecycle(params: {
  env: BybitEnv;
  strategyLabel?: string;
  event: 'STARTED' | 'STOPPED' | 'PAUSED' | 'ENTRIES PAUSED' | 'ENTRIES RESUMED' | 'STRATEGY SWITCHED';
  reason?: string;
}): string {
  const lines = [prefixTitle(params.env, `BOT ${params.event}`, params.strategyLabel)];
  if (params.reason) {
    lines.push(`Reason: ${escapeHtml(params.reason)}`);
  }
  return lines.join('\n');
}

export function formatWarningOrError(params: {
  env: BybitEnv;
  strategyLabel?: string;
  severity: 'warn' | 'critical';
  title: string;
  detail: string;
}): string {
  const icon = params.severity === 'critical' ? '🚨' : '⚠️';
  return [
    prefixTitle(params.env, `${icon} ${params.title}`, params.strategyLabel),
    escapeHtml(params.detail),
  ].join('\n');
}

export function formatDailySummary(params: {
  env: BybitEnv;
  strategyLabel?: string;
  dateUtc: string;
  tradesToday: number;
  wins: number;
  losses: number;
  dailyPnl: number;
  balance: number | null;
  positions: OpenPosition[];
}): string {
  const lines = [
    prefixTitle(params.env, `DAILY SUMMARY (${params.dateUtc} UTC)`, params.strategyLabel),
    `Trades Today: <b>${params.tradesToday}</b> (${params.wins}W / ${params.losses}L)`,
    `Daily PnL: <b>${escapeHtml(fmtUsd(params.dailyPnl, true))}</b>`,
    `Balance: <code>${escapeHtml(fmtUsd(params.balance))}</code>`,
  ];

  if (params.positions.length === 0) {
    lines.push('Open Positions: None');
  } else {
    lines.push('Open Positions:');
    for (const p of params.positions) {
      const side = p.side === 'Buy' ? 'LONG' : 'SHORT';
      lines.push(
        `• ${escapeHtml(p.symbol)} ${side}: uPnL <code>${escapeHtml(fmtUsd(p.unrealizedPnl, true))}</code>`,
      );
    }
  }
  return lines.join('\n');
}

export function formatHeartbeat(params: {
  env: BybitEnv;
  strategyLabel?: string;
  botStatus: string;
  entriesPaused: boolean;
  openPositionsCount: number;
  balance: number | null;
}): string {
  const statusLine = params.entriesPaused
    ? `${params.botStatus.toUpperCase()} (new entries paused)`
    : params.botStatus.toUpperCase();
  return [
    prefixTitle(params.env, 'Bot is alive and running 💓', params.strategyLabel),
    `Status: <b>${escapeHtml(statusLine)}</b>`,
    `Open Positions: ${params.openPositionsCount} · Balance: <code>${escapeHtml(fmtUsd(params.balance))}</code>`,
  ].join('\n');
}

export type TelegramCommand =
  | 'status'
  | 'positions'
  | 'pnl'
  | 'pause'
  | 'resume'
  | 'strategy'
  | 'confirmstrategy'
  | 'stop'
  | 'confirmstop'
  | 'help';

const VALID_COMMANDS = new Set<TelegramCommand>([
  'status',
  'positions',
  'pnl',
  'pause',
  'resume',
  'strategy',
  'confirmstrategy',
  'stop',
  'confirmstop',
  'help',
]);

/** Parses a slash command, ignoring optional `@BotName` suffix and returning first argument. */
export function parseTelegramCommand(text: string | undefined): TelegramCommand | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const firstToken = trimmed.split(/\s+/)[0].slice(1);
  const baseCmd = firstToken.split('@')[0].toLowerCase() as TelegramCommand;
  return VALID_COMMANDS.has(baseCmd) ? baseCmd : null;
}

export function parseTelegramCommandArgs(text: string | undefined): string[] {
  if (!text) return [];
  return text.trim().split(/\s+/).slice(1);
}

export function formatHelpMessage(env: BybitEnv, strategyLabel?: string): string {
  return [
    prefixTitle(env, 'COMMANDS', strategyLabel),
    '/status — Bot state, strategy, balance, open positions',
    '/positions — Open positions with entry, stop, uPnL',
    '/pnl — Today and total realized PnL',
    '/strategy — Show active strategy (or /strategy trend_rider | day_rider)',
    '/pause — Pause NEW entries (keeps stops active)',
    '/resume — Resume NEW entries',
    '/stop — Emergency stop (requires /confirmstop in 30s)',
    '/help — Show this command list',
  ].join('\n');
}
