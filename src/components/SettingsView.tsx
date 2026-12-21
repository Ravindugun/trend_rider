import { useEffect, useState } from 'react';
import { Bell, CheckCircle2, Loader2, PlugZap, Save, Send, ShieldAlert } from 'lucide-react';
import {
  SUPPORTED_PAIRS,
  type ActiveStrategy,
  type BybitEnv,
  type DayRiderMode,
  type DayRiderSettings,
  type StrategySettings,
  type TelegramNotificationPrefs,
  type TelegramStatus,
  type TestConnectionResponse,
  type Timeframe,
  type TradingPair,
} from '../types/trading';
import { formatTimestamp, formatUsd } from '../utils/format';

interface SettingsViewProps {
  activeStrategy: ActiveStrategy;
  env: BybitEnv;
  keysConfigured: boolean;
  settings: StrategySettings;
  dayRiderSettings: DayRiderSettings;
  hasOpenPositions: boolean;
  switchingStrategy: boolean;
  strategyError: string | null;
  onClearStrategyError: () => void;
  onSwitchStrategy: (target: ActiveStrategy) => Promise<{ ok: boolean; error?: string }>;
  wsConnected: boolean;
  timeDriftMs: number | null;
  telegramStatus: TelegramStatus;
  telegramPrefs: TelegramNotificationPrefs;
  onSaveSettings: (next: StrategySettings) => Promise<boolean>;
  onSaveDayRiderSettings: (next: DayRiderSettings) => Promise<boolean>;
  onSaveTelegramPrefs: (next: Partial<TelegramNotificationPrefs>) => Promise<boolean>;
  onRequestMainnetSwitch: () => void;
  onSwitchToDemo: () => void;
}

const TELEGRAM_EVENTS: { key: keyof TelegramNotificationPrefs; label: string; desc: string }[] = [
  { key: 'tradeOpened', label: 'Trade Opened', desc: 'Entry price, qty, value, leverage, stop loss, risk, and reason' },
  { key: 'stopLossMoved', label: 'Stop Loss Moved (Trailing)', desc: 'Max 1 update per pair per closed 4H candle' },
  { key: 'tradeClosed', label: 'Trade Closed', desc: 'Exit price, PnL in USDT & %, duration, reason, new balance' },
  { key: 'botLifecycle', label: 'Bot Started / Stopped / Paused', desc: 'Lifecycle transitions and pause reasons' },
  { key: 'warningsErrors', label: 'Warnings & Errors', desc: 'Bybit API errors, WS drops/reconnects, rejected orders, limits' },
  { key: 'dailySummary', label: 'Daily Summary (00:00 UTC)', desc: 'Trades today, wins/losses, daily PnL, open positions' },
  { key: 'heartbeat', label: '24h Heartbeat', desc: 'Quiet alive check if nothing sent for 24 hours' },
];

export function SettingsView({
  activeStrategy,
  env,
  keysConfigured,
  settings,
  dayRiderSettings,
  hasOpenPositions,
  switchingStrategy,
  strategyError,
  onClearStrategyError,
  onSwitchStrategy,
  wsConnected,
  timeDriftMs,
  telegramStatus,
  telegramPrefs,
  onSaveSettings,
  onSaveDayRiderSettings,
  onSaveTelegramPrefs,
  onRequestMainnetSwitch,
  onSwitchToDemo,
}: SettingsViewProps) {
  const [draft, setDraft] = useState<StrategySettings>(settings);
  const [drDraft, setDrDraft] = useState<DayRiderSettings>(dayRiderSettings);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [drSaving, setDrSaving] = useState(false);
  const [drSaveMsg, setDrSaveMsg] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestConnectionResponse | null>(null);
  const [tgPrefs, setTgPrefs] = useState<TelegramNotificationPrefs>(telegramPrefs);
  const [tgTesting, setTgTesting] = useState(false);
  const [tgTestResult, setTgTestResult] = useState<{ ok: boolean; error?: string } | null>(null);

  useEffect(() => {
    setTgPrefs(telegramPrefs);
  }, [telegramPrefs]);

  useEffect(() => {
    setDrDraft(dayRiderSettings);
  }, [dayRiderSettings]);

  const handleToggleTgEvent = async (key: keyof TelegramNotificationPrefs) => {
    const nextVal = !tgPrefs[key];
    setTgPrefs((prev) => ({ ...prev, [key]: nextVal }));
    const ok = await onSaveTelegramPrefs({ [key]: nextVal });
    if (!ok) {
      setTgPrefs((prev) => ({ ...prev, [key]: !nextVal }));
    }
  };

  const handleSendTgTest = async () => {
    setTgTesting(true);
    setTgTestResult(null);
    try {
      const res = await fetch('/api/telegram/test', { method: 'POST' });
      const data = (await res.json()) as { ok: boolean; error?: string };
      setTgTestResult(data);
    } catch (err) {
      setTgTestResult({
        ok: false,
        error: err instanceof Error ? err.message : 'Network error sending test message.',
      });
    } finally {
      setTgTesting(false);
    }
  };

  const updateNum = (key: keyof StrategySettings, raw: string) => {
    const val = Number(raw);
    if (Number.isFinite(val)) {
      setDraft((prev) => ({ ...prev, [key]: val }));
    }
  };

  const togglePair = (pair: TradingPair) => {
    setDraft((prev) => ({
      ...prev,
      enabledPairs: { ...prev.enabledPairs, [pair]: !prev.enabledPairs[pair] },
    }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveMsg(null);
    const ok = await onSaveSettings(draft);
    setSaving(false);
    setSaveMsg(ok ? 'Trend Rider settings saved and applied.' : 'Failed to save settings.');
  };

  const updateDrNum = (key: keyof DayRiderSettings, raw: string) => {
    const val = Number(raw);
    if (Number.isFinite(val)) {
      setDrDraft((prev) => ({ ...prev, [key]: val }));
    }
  };

  const toggleDrPair = (pair: TradingPair) => {
    setDrDraft((prev) => ({
      ...prev,
      enabledPairs: { ...prev.enabledPairs, [pair]: !prev.enabledPairs[pair] },
    }));
  };

  const handleSaveDayRider = async (e: React.FormEvent) => {
    e.preventDefault();
    setDrSaving(true);
    setDrSaveMsg(null);
    const ok = await onSaveDayRiderSettings(drDraft);
    setDrSaving(false);
    setDrSaveMsg(ok ? 'Day Rider settings saved and applied.' : 'Failed to save Day Rider settings.');
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch('/api/bybit/test-connection', { method: 'POST' });
      const data = (await res.json()) as TestConnectionResponse;
      setTestResult(data);
    } catch (err) {
      setTestResult({
        ok: false,
        env,
        error: err instanceof Error ? err.message : 'Network error testing connection.',
      });
    } finally {
      setTesting(false);
    }
  };

  const fieldCls =
    'mt-1.5 w-full rounded-lg border border-hairline-strong bg-canvas px-3 py-2 font-mono text-sm tabular-nums text-ink focus:border-emerald-500 focus:outline-none';

  return (
    <div className="space-y-6">
      {/* Connection & Environment Card */}
      <section className="rounded-xl border border-hairline bg-surface p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-ink">Bybit V5 Connection & Environment</h2>
            <p className="mt-1 text-xs text-ink-muted">
              API credentials stay strictly in server environment variables (<span className="font-mono text-ink">BYBIT_API_KEY</span>, <span className="font-mono text-ink">BYBIT_API_SECRET</span>) and are never sent to the browser.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleTestConnection}
              disabled={testing}
              className="inline-flex items-center gap-2 rounded-lg border border-hairline-strong bg-surface-elevated px-4 py-2 text-xs font-semibold text-ink hover:bg-[#1e2738] disabled:opacity-50"
            >
              {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
              Test Connection
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 border-t border-hairline pt-4 sm:grid-cols-3 text-xs">
          <div>
            <p className="text-ink-dim">Active Environment</p>
            <p className={`mt-1 font-semibold ${env === 'mainnet' ? 'text-red-400' : 'text-amber-400'}`}>
              <span className="uppercase">{env}</span>{' '}
              <span className="font-mono text-[11px] font-normal text-ink-muted">
                ({env === 'mainnet' ? 'api.bybit.com' : 'api-demo.bybit.com'})
              </span>
            </p>
          </div>
          <div>
            <p className="text-ink-dim">Server Credentials</p>
            <p className="mt-1 font-medium text-ink">
              {keysConfigured ? 'Configured in env' : 'Missing on server'}
            </p>
          </div>
          <div>
            <p className="text-ink-dim">Private WebSocket / Clock Drift</p>
            <p className="mt-1 font-mono tabular-nums text-ink">
              {wsConnected ? 'Connected' : 'Disconnected'}
              {timeDriftMs !== null ? ` · ${timeDriftMs}ms` : ''}
            </p>
          </div>
        </div>

        {testResult && (
          <div
            role="status"
            className={`mt-4 rounded-lg border px-3.5 py-2.5 text-xs ${
              testResult.ok
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                : 'border-red-500/40 bg-red-500/10 text-red-200'
            }`}
          >
            {testResult.ok ? (
              <span className="flex flex-wrap items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                Connected to {testResult.env.toUpperCase()}! Balance:{' '}
                <strong className="font-mono tabular-nums">{formatUsd(testResult.walletBalance)}</strong>
                {' · '}Available:{' '}
                <strong className="font-mono tabular-nums">{formatUsd(testResult.availableBalance)}</strong>
                {testResult.timeDriftMs !== undefined ? ` · Drift: ${testResult.timeDriftMs}ms` : ''}
              </span>
            ) : (
              <span>Connection failed: {testResult.error}</span>
            )}
          </div>
        )}

        {/* Environment Switcher */}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-4">
          <div className="flex items-start gap-2.5 text-xs text-ink-muted">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <span>
              Switching from DEMO to MAINNET requires typing <span className="font-mono text-ink">I UNDERSTAND THE RISK</span> and stops the bot automatically.
            </span>
          </div>
          {env === 'demo' ? (
            <button
              type="button"
              onClick={onRequestMainnetSwitch}
              className="rounded-lg border border-red-500/50 bg-red-500/10 px-4 py-2 text-xs font-semibold text-red-300 hover:bg-red-500/20"
            >
              Switch to Mainnet
            </button>
          ) : (
            <button
              type="button"
              onClick={onSwitchToDemo}
              className="rounded-lg border border-amber-500/50 bg-amber-500/10 px-4 py-2 text-xs font-semibold text-amber-300 hover:bg-amber-500/20"
            >
              Switch Back to Demo
            </button>
          )}
        </div>
      </section>

      {/* Telegram Notifications Section */}
      <section className="rounded-xl border border-hairline bg-surface p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-ink-muted" />
              <h2 className="text-base font-semibold text-ink">Notifications (Telegram)</h2>
            </div>
            <p className="mt-1 text-xs text-ink-muted">
              Credentials stay strictly in server environment variables (<span className="font-mono text-ink">TELEGRAM_BOT_TOKEN</span>, <span className="font-mono text-ink">TELEGRAM_CHAT_ID</span>). Tokens are never sent to or shown in the browser.
            </p>
          </div>

          <button
            type="button"
            onClick={handleSendTgTest}
            disabled={tgTesting}
            className="inline-flex items-center gap-2 rounded-lg border border-hairline-strong bg-surface-elevated px-4 py-2 text-xs font-semibold text-ink whitespace-nowrap hover:bg-[#1e2738] disabled:opacity-50"
          >
            {tgTesting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            Send Test Message
          </button>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 border-t border-hairline pt-4 sm:grid-cols-3 text-xs">
          <div>
            <p className="text-ink-dim">Status</p>
            <p
              data-testid="telegram-status"
              className={`mt-1 font-semibold ${
                telegramStatus.state === 'connected'
                  ? 'text-profit'
                  : telegramStatus.state === 'error'
                    ? 'text-loss'
                    : 'text-amber-400'
              }`}
            >
              {telegramStatus.state === 'connected'
                ? 'Connected'
                : telegramStatus.state === 'error'
                  ? `Error: ${telegramStatus.error ?? 'Connection issue'}`
                  : 'Telegram not configured'}
            </p>
          </div>
          <div>
            <p className="text-ink-dim">Remote Polling</p>
            <p className="mt-1 font-medium text-ink">
              {telegramStatus.configured
                ? telegramStatus.pollingActive
                  ? 'Active (allowlisted chat only)'
                  : 'Starting'
                : 'Disabled until env vars are set'}
            </p>
          </div>
          <div>
            <p className="text-ink-dim">Last Sent / Received</p>
            <p className="mt-1 font-mono tabular-nums text-ink">
              {telegramStatus.lastSentAt ? formatTimestamp(telegramStatus.lastSentAt) : '—'}
              {' / '}
              {telegramStatus.lastReceivedAt ? formatTimestamp(telegramStatus.lastReceivedAt) : '—'}
            </p>
          </div>
        </div>

        {tgTestResult && (
          <div
            role="status"
            className={`mt-4 rounded-lg border px-3.5 py-2.5 text-xs ${
              tgTestResult.ok
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                : 'border-red-500/40 bg-red-500/10 text-red-200'
            }`}
          >
            {tgTestResult.ok
              ? 'Test message queued for delivery to your Telegram chat.'
              : `Could not send test message: ${tgTestResult.error}`}
          </div>
        )}

        <div className="mt-5 divide-y divide-hairline border-t border-hairline">
          {TELEGRAM_EVENTS.map((ev) => {
            const on = tgPrefs[ev.key];
            return (
              <div key={ev.key} className="flex items-center justify-between gap-4 py-3">
                <div>
                  <p className="text-xs font-medium text-ink">{ev.label}</p>
                  <p className="mt-0.5 text-[11px] text-ink-dim">{ev.desc}</p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={on}
                  aria-label={`${ev.label} notification`}
                  onClick={() => handleToggleTgEvent(ev.key)}
                  className={`rounded-md border px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors ${
                    on
                      ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                      : 'border-hairline-strong bg-canvas text-ink-dim hover:text-ink'
                  }`}
                >
                  {on ? 'On' : 'Off'}
                </button>
              </div>
            );
          })}
        </div>

        <p className="mt-3 border-t border-hairline pt-3 text-[11px] text-ink-dim">
          Remote commands (allowed chat only): <span className="font-mono text-ink-muted">/status</span> · <span className="font-mono text-ink-muted">/positions</span> · <span className="font-mono text-ink-muted">/pnl</span> · <span className="font-mono text-ink-muted">/strategy</span> · <span className="font-mono text-ink-muted">/pause</span> · <span className="font-mono text-ink-muted">/resume</span> · <span className="font-mono text-ink-muted">/stop</span> (confirm with <span className="font-mono text-ink-muted">/confirmstop</span> in 30s) · <span className="font-mono text-ink-muted">/help</span>
        </p>
      </section>

      {/* Active Strategy Selector */}
      <section className="rounded-xl border border-hairline bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-ink">Active Strategy Selector</h2>
            <p className="mt-1 text-xs text-ink-muted">
              Only one strategy runs at a time. Switching is blocked whenever any position is open so the two strategies never trade the same symbol simultaneously.
            </p>
          </div>
          <select
            id="settings-strategy-select"
            aria-label="Active Strategy Selector"
            data-testid="settings-strategy-select"
            value={activeStrategy}
            disabled={switchingStrategy}
            onChange={(e) => void onSwitchStrategy(e.target.value as ActiveStrategy)}
            className="rounded-lg border border-hairline-strong bg-canvas px-4 py-2 text-sm font-medium text-ink focus:border-emerald-500 focus:outline-none disabled:opacity-60"
          >
            <option value="trend_rider">Trend Rider (4H-1D)</option>
            <option value="day_rider">Day Rider (15m-1H)</option>
          </select>
        </div>
        {hasOpenPositions && (
          <p className="mt-3 text-xs text-amber-400">
            Close all open positions on Bybit before switching strategies.
          </p>
        )}
        {strategyError && (
          <div role="alert" className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
            <span>{strategyError}</span>
            <button type="button" onClick={onClearStrategyError} className="underline hover:text-white">
              Dismiss
            </button>
          </div>
        )}
      </section>

      {/* Editable Trend Rider Strategy & Risk Form */}
      <form onSubmit={handleSave} className="space-y-6">
        {/* Pairs & Strategy Switch */}
        <section className="rounded-xl border border-hairline bg-surface p-5">
          <h2 className="text-base font-semibold text-ink">Trend Rider (4H-1D) — Pairs &amp; Variant</h2>
          <div className="mt-4 grid grid-cols-1 gap-6 md:grid-cols-2">
            <div>
              <p className="text-xs font-medium text-ink-muted">Enabled Pairs</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {SUPPORTED_PAIRS.map((pair) => {
                  const active = draft.enabledPairs[pair];
                  return (
                    <button
                      key={pair}
                      type="button"
                      onClick={() => togglePair(pair)}
                      aria-pressed={active}
                      className={`rounded-lg border px-4 py-2 text-xs font-semibold transition-colors ${
                        active
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                          : 'border-hairline-strong bg-canvas text-ink-dim hover:text-ink'
                      }`}
                    >
                      {pair} {active ? 'On' : 'Off'}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label htmlFor="strategy-mode" className="block text-xs font-medium text-ink-muted">
                Trend Rider Variant
              </label>
              <select
                id="strategy-mode"
                value={draft.strategyMode}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    strategyMode: e.target.value as StrategySettings['strategyMode'],
                  }))
                }
                className="mt-2 w-full rounded-lg border border-hairline-strong bg-canvas px-3 py-2 text-sm text-ink focus:border-emerald-500 focus:outline-none"
              >
                <option value="trend_rider">Trend Rider (Donchian Breakout + Chandelier Stop)</option>
                <option value="supertrend_1d">SuperTrend (ATR 10, Multiplier 3 on 1D)</option>
              </select>
            </div>
          </div>
        </section>

        {/* Trend Rider Parameters */}
        <section className="rounded-xl border border-hairline bg-surface p-5">
          <h2 className="text-base font-semibold text-ink">Indicator & Timeframe Parameters</h2>
          <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            <div>
              <label htmlFor="donchian-entry" className="block text-xs text-ink-muted">Donchian Entry Length</label>
              <input id="donchian-entry" type="number" min={5} max={100} value={draft.donchianEntryLength} onChange={(e) => updateNum('donchianEntryLength', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="donchian-exit" className="block text-xs text-ink-muted">Donchian Exit Length</label>
              <input id="donchian-exit" type="number" min={3} max={60} value={draft.donchianExitLength} onChange={(e) => updateNum('donchianExitLength', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="atr-period" className="block text-xs text-ink-muted">ATR Period</label>
              <input id="atr-period" type="number" min={5} max={50} value={draft.atrPeriod} onChange={(e) => updateNum('atrPeriod', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="atr-mult" className="block text-xs text-ink-muted">ATR Multiplier</label>
              <input id="atr-mult" type="number" step={0.1} min={0.5} max={10} value={draft.atrMultiplier} onChange={(e) => updateNum('atrMultiplier', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="ema-length" className="block text-xs text-ink-muted">EMA Regime Length</label>
              <input id="ema-length" type="number" min={20} max={400} value={draft.emaRegimeLength} onChange={(e) => updateNum('emaRegimeLength', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="adx-threshold" className="block text-xs text-ink-muted">ADX Threshold</label>
              <input id="adx-threshold" type="number" min={5} max={60} value={draft.adxThreshold} onChange={(e) => updateNum('adxThreshold', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="entry-tf" className="block text-xs text-ink-muted">Entry Timeframe</label>
              <select
                id="entry-tf"
                value={draft.entryTimeframe}
                onChange={(e) => setDraft((prev) => ({ ...prev, entryTimeframe: e.target.value as Timeframe }))}
                className={fieldCls}
              >
                <option value="60">1H</option>
                <option value="240">4H (Default)</option>
                <option value="D">1D</option>
              </select>
            </div>
            <div>
              <label htmlFor="regime-tf" className="block text-xs text-ink-muted">Regime Timeframe</label>
              <select
                id="regime-tf"
                value={draft.regimeTimeframe}
                onChange={(e) => setDraft((prev) => ({ ...prev, regimeTimeframe: e.target.value as Timeframe }))}
                className={fieldCls}
              >
                <option value="240">4H</option>
                <option value="D">1D (Default)</option>
              </select>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-2 gap-4 border-t border-hairline pt-4 sm:grid-cols-4">
            <div>
              <label htmlFor="st-atr" className="block text-xs text-ink-muted">SuperTrend ATR Period</label>
              <input id="st-atr" type="number" min={5} max={50} value={draft.superTrendAtrPeriod} onChange={(e) => updateNum('superTrendAtrPeriod', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="st-mult" className="block text-xs text-ink-muted">SuperTrend Multiplier</label>
              <input id="st-mult" type="number" step={0.1} min={0.5} max={10} value={draft.superTrendMultiplier} onChange={(e) => updateNum('superTrendMultiplier', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="fee-pct" className="block text-xs text-ink-muted">Backtest Fee % (per side)</label>
              <input id="fee-pct" type="number" step={0.005} min={0} max={1} value={draft.feeRatePct} onChange={(e) => updateNum('feeRatePct', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="slip-pct" className="block text-xs text-ink-muted">Backtest Slippage %</label>
              <input id="slip-pct" type="number" step={0.01} min={0} max={2} value={draft.slippagePct} onChange={(e) => updateNum('slippagePct', e.target.value)} className={fieldCls} />
            </div>
          </div>
        </section>

        {/* Risk Management Parameters */}
        <section className="rounded-xl border border-hairline bg-surface p-5">
          <h2 className="text-base font-semibold text-ink">Risk Management & Safety Caps</h2>
          <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            <div>
              <label htmlFor="risk-pct" className="block text-xs text-ink-muted">Risk Per Trade (%)</label>
              <input id="risk-pct" type="number" step={0.1} min={0.1} max={5} value={draft.riskPerTradePct} onChange={(e) => updateNum('riskPerTradePct', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="lev-cap" className="block text-xs text-ink-muted">Isolated Leverage Cap (x)</label>
              <input id="lev-cap" type="number" step={1} min={1} max={10} value={draft.leverageCap} onChange={(e) => updateNum('leverageCap', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="max-pos" className="block text-xs text-ink-muted">Max Open Positions</label>
              <input id="max-pos" type="number" min={1} max={3} value={draft.maxOpenPositions} onChange={(e) => updateNum('maxOpenPositions', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="daily-loss" className="block text-xs text-ink-muted">Daily Loss Limit (%)</label>
              <input id="daily-loss" type="number" step={0.5} min={0.5} max={20} value={draft.dailyLossLimitPct} onChange={(e) => updateNum('dailyLossLimitPct', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="consec-loss" className="block text-xs text-ink-muted">Consecutive Loss Pause</label>
              <input id="consec-loss" type="number" min={1} max={10} value={draft.maxConsecutiveLosses} onChange={(e) => updateNum('maxConsecutiveLosses', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="pause-hrs" className="block text-xs text-ink-muted">Pause Duration (hours)</label>
              <input id="pause-hrs" type="number" min={1} max={168} value={draft.consecutiveLossPauseHours} onChange={(e) => updateNum('consecutiveLossPauseHours', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="cooldown" className="block text-xs text-ink-muted">Stop-Out Cooldown (candles)</label>
              <input id="cooldown" type="number" min={0} max={50} value={draft.stopOutCooldownCandles} onChange={(e) => updateNum('stopOutCooldownCandles', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="live-max" className="block text-xs text-ink-muted">Mainnet Max Position (USD)</label>
              <input id="live-max" type="number" step={100} min={10} value={draft.liveMaxPositionUsd} onChange={(e) => updateNum('liveMaxPositionUsd', e.target.value)} className={fieldCls} />
            </div>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-4">
            <div className="text-xs text-ink-muted">
              {saveMsg && (
                <span className={saveMsg.includes('Failed') ? 'text-loss' : 'text-profit'}>
                  {saveMsg}
                </span>
              )}
            </div>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              {saving ? 'Saving...' : 'Save Trend Rider Settings'}
            </button>
          </div>
        </section>
      </form>

      {/* Separate Day Rider (15m-1H) Settings & Risk Form */}
      <form onSubmit={handleSaveDayRider} className="space-y-6">
        <section className="rounded-xl border border-hairline bg-surface p-5">
          <h2 className="text-base font-semibold text-ink">Day Rider (15m-1H) — Separate Intraday Settings</h2>
          <p className="mt-1 text-xs text-ink-muted">
            Uses its own settings, risk limits, session window, and <span className="font-mono text-ink">DR-A-</span> / <span className="font-mono text-ink">DR-B-</span> order tags.
          </p>

          <div className="mt-4 grid grid-cols-1 gap-6 md:grid-cols-2">
            <div>
              <p className="text-xs font-medium text-ink-muted">Enabled Pairs (Day Rider)</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {SUPPORTED_PAIRS.map((pair) => {
                  const active = drDraft.enabledPairs[pair];
                  return (
                    <button
                      key={pair}
                      type="button"
                      onClick={() => toggleDrPair(pair)}
                      aria-pressed={active}
                      className={`rounded-lg border px-4 py-2 text-xs font-semibold transition-colors ${
                        active
                          ? 'border-cyan-500/60 bg-cyan-500/15 text-cyan-300'
                          : 'border-hairline-strong bg-canvas text-ink-dim hover:text-ink'
                      }`}
                    >
                      {pair} {active ? 'On' : 'Off'}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label htmlFor="dr-mode" className="block text-xs font-medium text-ink-muted">
                Day Rider Entry Mode
              </label>
              <select
                id="dr-mode"
                value={drDraft.mode}
                onChange={(e) => setDrDraft((prev) => ({ ...prev, mode: e.target.value as DayRiderMode }))}
                className="mt-2 w-full rounded-lg border border-hairline-strong bg-canvas px-3 py-2 text-sm text-ink focus:border-cyan-500 focus:outline-none"
              >
                <option value="A">Mode A — EMA(20) / VWAP Pullback (Default)</option>
                <option value="B">Mode B — Opening Range Breakout (ORB)</option>
                <option value="both">Both Modes (A + B)</option>
              </select>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-2 gap-4 border-t border-hairline pt-4 sm:grid-cols-3 lg:grid-cols-4">
            <div>
              <label htmlFor="dr-sess-start" className="block text-xs text-ink-muted">Session Start (UTC Hr)</label>
              <input id="dr-sess-start" type="number" min={0} max={23} value={drDraft.sessionStartHourUtc} onChange={(e) => updateDrNum('sessionStartHourUtc', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-sess-end" className="block text-xs text-ink-muted">Session End (UTC Hr)</label>
              <input id="dr-sess-end" type="number" min={0} max={23} value={drDraft.sessionEndHourUtc} onChange={(e) => updateDrNum('sessionEndHourUtc', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-orb-hr" className="block text-xs text-ink-muted">ORB Anchor Hour (UTC)</label>
              <input id="dr-orb-hr" type="number" min={0} max={23} value={drDraft.openingRangeStartHourUtc} onChange={(e) => updateDrNum('openingRangeStartHourUtc', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-orb-min" className="block text-xs text-ink-muted">ORB Anchor Min</label>
              <input id="dr-orb-min" type="number" min={0} max={45} step={15} value={drDraft.openingRangeStartMinuteUtc} onChange={(e) => updateDrNum('openingRangeStartMinuteUtc', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-stop-atr" className="block text-xs text-ink-muted">Initial Stop ATR Mult</label>
              <input id="dr-stop-atr" type="number" step={0.1} min={0.5} max={5} value={drDraft.stopAtrMult} onChange={(e) => updateDrNum('stopAtrMult', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-trail-atr" className="block text-xs text-ink-muted">Trail ATR Mult</label>
              <input id="dr-trail-atr" type="number" step={0.1} min={0.5} max={5} value={drDraft.trailAtrMult} onChange={(e) => updateDrNum('trailAtrMult', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-partial-r" className="block text-xs text-ink-muted">Partial 50% TP (R)</label>
              <input id="dr-partial-r" type="number" step={0.1} min={0.5} max={3} value={drDraft.partialTakeProfitR} onChange={(e) => updateDrNum('partialTakeProfitR', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-target-r" className="block text-xs text-ink-muted">Hard Target (R)</label>
              <input id="dr-target-r" type="number" step={0.1} min={1} max={10} value={drDraft.hardTargetR} onChange={(e) => updateDrNum('hardTargetR', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-max-hold" className="block text-xs text-ink-muted">Max Hold (hours)</label>
              <input id="dr-max-hold" type="number" min={1} max={48} value={drDraft.maxHoldHours} onChange={(e) => updateDrNum('maxHoldHours', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-fee" className="block text-xs text-ink-muted">Taker Fee % (per side)</label>
              <input id="dr-fee" type="number" step={0.005} min={0} max={1} value={drDraft.takerFeePct} onChange={(e) => updateDrNum('takerFeePct', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-slip" className="block text-xs text-ink-muted">Slippage % (est.)</label>
              <input id="dr-slip" type="number" step={0.01} min={0} max={1} value={drDraft.slippagePct} onChange={(e) => updateDrNum('slippagePct', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-cost-mult" className="block text-xs text-ink-muted">Cost Guard Min ×</label>
              <input id="dr-cost-mult" type="number" step={0.5} min={1} max={10} value={drDraft.minStopCostMultiple} onChange={(e) => updateDrNum('minStopCostMultiple', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-risk-pct" className="block text-xs text-ink-muted">Risk Per Trade (%)</label>
              <input id="dr-risk-pct" type="number" step={0.1} min={0.1} max={3} value={drDraft.riskPerTradePct} onChange={(e) => updateDrNum('riskPerTradePct', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-max-trades" className="block text-xs text-ink-muted">Max Trades / Day</label>
              <input id="dr-max-trades" type="number" min={1} max={20} value={drDraft.maxTradesPerDay} onChange={(e) => updateDrNum('maxTradesPerDay', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-consec" className="block text-xs text-ink-muted">Stop After Consec. Losses</label>
              <input id="dr-consec" type="number" min={1} max={10} value={drDraft.maxConsecutiveLosses} onChange={(e) => updateDrNum('maxConsecutiveLosses', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-daily-loss" className="block text-xs text-ink-muted">Daily Loss Limit (%)</label>
              <input id="dr-daily-loss" type="number" step={0.5} min={0.5} max={10} value={drDraft.dailyLossLimitPct} onChange={(e) => updateDrNum('dailyLossLimitPct', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-max-open" className="block text-xs text-ink-muted">Max Open Total</label>
              <input id="dr-max-open" type="number" min={1} max={3} value={drDraft.maxOpenTotal} onChange={(e) => updateDrNum('maxOpenTotal', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-lev" className="block text-xs text-ink-muted">Leverage Cap (x)</label>
              <input id="dr-lev" type="number" min={1} max={10} value={drDraft.leverageCap} onChange={(e) => updateDrNum('leverageCap', e.target.value)} className={fieldCls} />
            </div>
            <div>
              <label htmlFor="dr-fallback" className="block text-xs text-ink-muted">Limit Fallback (candles)</label>
              <input id="dr-fallback" type="number" min={1} max={10} value={drDraft.limitFallbackCandles} onChange={(e) => updateDrNum('limitFallbackCandles', e.target.value)} className={fieldCls} />
            </div>
            <div className="flex items-end pb-1">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-muted">
                <input
                  type="checkbox"
                  checked={drDraft.preferLimitEntry}
                  onChange={(e) => setDrDraft((prev) => ({ ...prev, preferLimitEntry: e.target.checked }))}
                  className="h-4 w-4 accent-cyan-500"
                />
                Prefer Post-Only Limit Entry
              </label>
            </div>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-4">
            <div className="text-xs text-ink-muted">
              {drSaveMsg && (
                <span className={drSaveMsg.includes('Failed') ? 'text-loss' : 'text-profit'}>
                  {drSaveMsg}
                </span>
              )}
            </div>
            <button
              type="submit"
              disabled={drSaving}
              className="inline-flex items-center gap-2 rounded-lg bg-cyan-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-cyan-500 disabled:opacity-50"
            >
              {drSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              {drSaving ? 'Saving...' : 'Save Day Rider Settings'}
            </button>
          </div>
        </section>
      </form>
    </div>
  );
}
