import { AlertTriangle, Info, ShieldAlert } from 'lucide-react';
import type { ActiveStrategy, ChartResponse, DashboardSnapshot, TradingPair } from '../types/trading';
import {
  formatPrice,
  formatSignedUsd,
  formatTimestamp,
  formatUsd,
} from '../utils/format';
import { CandlestickChart } from './CandlestickChart';

interface DashboardViewProps {
  snapshot: DashboardSnapshot;
  chartData: ChartResponse | null;
  chartLoading: boolean;
  selectedSymbol: TradingPair;
  switchingStrategy: boolean;
  strategyError: string | null;
  onClearStrategyError: () => void;
  onSwitchStrategy: (target: ActiveStrategy) => Promise<{ ok: boolean; error?: string }>;
  onSelectSymbol: (sym: TradingPair) => void;
  onGoToSettings: () => void;
}

export function DashboardView({
  snapshot,
  chartData,
  chartLoading,
  selectedSymbol,
  switchingStrategy,
  strategyError,
  onClearStrategyError,
  onSwitchStrategy,
  onSelectSymbol,
  onGoToSettings,
}: DashboardViewProps) {
  const {
    activeStrategy,
    account,
    connection,
    positions,
    signals,
    dayRiderSignals,
    dayRiderSettings,
    dayRiderDailyStats,
    trades,
    logs,
    settings,
    status,
    pauseReason,
  } = snapshot;
  const isDayRider = activeStrategy === 'day_rider';
  const activeDrSignal = dayRiderSignals.find((s) => s.symbol === selectedSymbol) ?? dayRiderSignals[0];

  const totalUnrealized =
    account.unrealizedPnl !== null
      ? account.unrealizedPnl
      : positions.reduce((acc, p) => acc + p.unrealizedPnl, 0);

  return (
    <div className="space-y-6">
      {/* Contextual Status / Safety Banners */}
      {status === 'paused' && pauseReason && (
        <div
          role="alert"
          className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm"
        >
          <div className="flex items-start gap-2.5 text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <span className="font-semibold text-amber-300">Bot paused: </span>
              {pauseReason}
            </div>
          </div>
          {snapshot.pausedUntil && (
            <span className="font-mono text-xs tabular-nums text-amber-300">
              Resumes {formatTimestamp(snapshot.pausedUntil)}
            </span>
          )}
        </div>
      )}

      {snapshot.entriesPaused && (
        <div
          role="alert"
          className="flex items-center gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <span>
            New entries are paused via Telegram <span className="font-mono text-amber-300">/pause</span>. Existing positions remain protected by trailing stops and exits. Send <span className="font-mono text-amber-300">/resume</span> to re-enable new entries.
          </span>
        </div>
      )}

      {connection.timeDriftWarning && connection.timeDriftMs !== null && (
        <div
          role="alert"
          className="flex items-center gap-2.5 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
        >
          <ShieldAlert className="h-4 w-4 shrink-0 text-red-400" />
          <span>
            Clock drift warning: local clock is off by{' '}
            <strong className="font-mono tabular-nums">{connection.timeDriftMs}ms</strong> from Bybit server time (limit 2,000ms).
          </span>
        </div>
      )}

      {!account.keysConfigured && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hairline-strong bg-surface px-4 py-3 text-sm">
          <div className="flex items-start gap-2.5 text-ink-muted">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <span>
              Public Bybit market data and backtesting are active. Set{' '}
              <span className="font-mono text-xs text-ink">BYBIT_API_KEY</span> and{' '}
              <span className="font-mono text-xs text-ink">BYBIT_API_SECRET</span> on the server to enable account balances and automated order execution.
            </span>
          </div>
          <button
            type="button"
            onClick={onGoToSettings}
            className="rounded-lg border border-hairline-strong px-3 py-1.5 text-xs font-medium text-ink whitespace-nowrap hover:bg-surface-elevated"
          >
            Connection Settings
          </button>
        </div>
      )}

      {/* Strategy Selector Bar */}
      <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-hairline bg-surface px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="dashboard-strategy-select" className="text-xs font-medium text-ink-muted">
            Active Strategy
          </label>
          <select
            id="dashboard-strategy-select"
            data-testid="dashboard-strategy-select"
            value={activeStrategy}
            disabled={switchingStrategy}
            onChange={(e) => void onSwitchStrategy(e.target.value as ActiveStrategy)}
            className="rounded-lg border border-hairline-strong bg-canvas px-3 py-1.5 text-sm font-medium text-ink focus:border-emerald-500 focus:outline-none disabled:opacity-60"
          >
            <option value="trend_rider">Trend Rider (4H-1D)</option>
            <option value="day_rider">Day Rider (15m-1H)</option>
          </select>
          <span className="text-xs text-ink-dim">
            {isDayRider
              ? `Intraday · Mode ${dayRiderSettings.mode === 'both' ? 'A + B' : dayRiderSettings.mode} · Session ${dayRiderSettings.sessionStartHourUtc}:00–${dayRiderSettings.sessionEndHourUtc}:00 UTC`
              : `Swing · ${settings.strategyMode === 'supertrend_1d' ? 'SuperTrend 1D' : 'Donchian 4H / EMA200 1D'}`}
          </span>
        </div>
        {positions.length > 0 && (
          <span className="text-[11px] text-amber-400">
            Switching blocked while {positions.length} position{positions.length > 1 ? 's are' : ' is'} open
          </span>
        )}
      </section>

      {strategyError && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-xs text-red-200">
          <span>{strategyError}</span>
          <button type="button" onClick={onClearStrategyError} className="underline hover:text-white">
            Dismiss
          </button>
        </div>
      )}

      {/* Account Summary Row (straight from Bybit) */}
      <section aria-label="Account summary" className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-hairline bg-hairline lg:grid-cols-4">
        <div className="bg-surface px-4 py-4">
          <p className="text-xs text-ink-muted">Wallet Balance</p>
          <p className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-ink">
            {account.keysConfigured && account.walletBalance !== null ? formatUsd(account.walletBalance) : '—'}
          </p>
          <p className="mt-1 text-[11px] text-ink-dim">
            {account.keysConfigured
              ? account.connected
                ? `Available ${formatUsd(account.availableBalance)}`
                : account.error ?? 'Awaiting Bybit sync'
              : 'Keys not configured'}
          </p>
        </div>

        <div className="bg-surface px-4 py-4">
          <p className="text-xs text-ink-muted">Unrealized PnL</p>
          <p
            className={`mt-1.5 font-mono text-xl font-semibold tabular-nums ${
              !account.keysConfigured
                ? 'text-ink'
                : totalUnrealized > 0
                  ? 'text-profit'
                  : totalUnrealized < 0
                    ? 'text-loss'
                    : 'text-ink'
            }`}
          >
            {account.keysConfigured && account.walletBalance !== null ? formatSignedUsd(totalUnrealized) : '—'}
          </p>
          <p className="mt-1 text-[11px] text-ink-dim">
            {positions.length} / {settings.maxOpenPositions} open positions
          </p>
        </div>

        <div className="bg-surface px-4 py-4">
          <p className="text-xs text-ink-muted">Realized PnL (Today)</p>
          <p
            className={`mt-1.5 font-mono text-xl font-semibold tabular-nums ${
              !account.keysConfigured || account.realizedPnlToday === null
                ? 'text-ink'
                : account.realizedPnlToday > 0
                  ? 'text-profit'
                  : account.realizedPnlToday < 0
                    ? 'text-loss'
                    : 'text-ink'
            }`}
          >
            {account.keysConfigured && account.realizedPnlToday !== null
              ? formatSignedUsd(account.realizedPnlToday)
              : '—'}
          </p>
          <p className="mt-1 text-[11px] text-ink-dim">
            {isDayRider
              ? `Daily limit -${dayRiderSettings.dailyLossLimitPct}% · Trades ${dayRiderDailyStats.tradesToday}/${dayRiderSettings.maxTradesPerDay}`
              : `Daily limit -${settings.dailyLossLimitPct}% · ${snapshot.consecutiveLosses}/${settings.maxConsecutiveLosses} loss streak`}
          </p>
        </div>

        <div className="bg-surface px-4 py-4">
          <p className="text-xs text-ink-muted">Bot & Feed State</p>
          <p className="mt-1.5 text-xl font-semibold capitalize text-ink">
            {status === 'running' ? (
              <span className="text-profit">Running</span>
            ) : status === 'paused' ? (
              <span className="text-amber-400">Paused</span>
            ) : (
              <span className="text-ink-muted">Stopped</span>
            )}
          </p>
          <p className="mt-1 font-mono text-[11px] tabular-nums text-ink-dim">
            {isDayRider
              ? `Day Rider (15m-1H)`
              : settings.strategyMode === 'supertrend_1d'
                ? 'SuperTrend 1D'
                : 'Trend Rider 4H/1D'}
            {connection.timeDriftMs !== null ? ` · Drift ${connection.timeDriftMs}ms` : ''}
          </p>
        </div>
      </section>

      {/* Day Rider Intraday Status Strip */}
      {isDayRider && (
        <section aria-label="Day Rider intraday status" className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-hairline bg-hairline lg:grid-cols-4">
          <div className="bg-surface px-4 py-3">
            <p className="text-[11px] text-ink-dim">1H Trend Gate ({selectedSymbol.replace('USDT', '')})</p>
            <p className={`mt-1 text-base font-semibold uppercase ${
              activeDrSignal?.trendGate === 'long'
                ? 'text-profit'
                : activeDrSignal?.trendGate === 'short'
                  ? 'text-loss'
                  : 'text-amber-400'
            }`}>
              {activeDrSignal?.trendGate ?? 'unavailable'}
            </p>
            <p className="mt-0.5 font-mono text-[11px] tabular-nums text-ink-dim">
              EMA{dayRiderSettings.emaFastPeriod} / EMA{dayRiderSettings.emaSlowPeriod}
            </p>
          </div>
          <div className="bg-surface px-4 py-3">
            <p className="text-[11px] text-ink-dim">Today&apos;s Trades</p>
            <p className="mt-1 font-mono text-base font-semibold tabular-nums text-ink">
              {dayRiderDailyStats.tradesToday} / {dayRiderSettings.maxTradesPerDay}
            </p>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              {dayRiderDailyStats.consecutiveLossesToday} / {dayRiderSettings.maxConsecutiveLosses} consec. losses
            </p>
          </div>
          <div className="bg-surface px-4 py-3">
            <p className="text-[11px] text-ink-dim">Daily Loss Used</p>
            <p className={`mt-1 font-mono text-base font-semibold tabular-nums ${
              dayRiderDailyStats.dailyLossUsedPct >= dayRiderSettings.dailyLossLimitPct
                ? 'text-loss'
                : dayRiderDailyStats.dailyLossUsedPct > 0
                  ? 'text-amber-400'
                  : 'text-ink'
            }`}>
              {dayRiderDailyStats.dailyLossUsedPct.toFixed(2)}% / {dayRiderSettings.dailyLossLimitPct}%
            </p>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              {dayRiderDailyStats.lockedForDay ? dayRiderDailyStats.lockReason ?? 'Locked for day' : 'Risk guard active'}
            </p>
          </div>
          <div className="bg-surface px-4 py-3">
            <p className="text-[11px] text-ink-dim">UTC Trading Session</p>
            <p className={`mt-1 text-base font-semibold ${activeDrSignal?.inSession ? 'text-profit' : 'text-ink-muted'}`}>
              {activeDrSignal?.inSession ? 'In Session' : 'Outside Session'}
            </p>
            <p className="mt-0.5 font-mono text-[11px] tabular-nums text-ink-dim">
              {String(dayRiderSettings.sessionStartHourUtc).padStart(2, '0')}:00–{String(dayRiderSettings.sessionEndHourUtc).padStart(2, '0')}:00 UTC · ORB {String(dayRiderSettings.openingRangeStartHourUtc).padStart(2, '0')}:{String(dayRiderSettings.openingRangeStartMinuteUtc).padStart(2, '0')}
            </p>
          </div>
        </section>
      )}

      {/* Main Chart + Signals Split */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <div className="xl:col-span-8">
          <CandlestickChart
            data={chartData}
            loading={chartLoading}
            symbol={selectedSymbol}
            strategyMode={settings.strategyMode}
            onSelectSymbol={onSelectSymbol}
          />
        </div>

        {/* Signals Panel */}
        <section className="flex flex-col rounded-xl border border-hairline bg-surface xl:col-span-4">
          <div className="border-b border-hairline px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">
              {isDayRider ? 'Day Rider Signals (15m-1H)' : 'Market Signals'}
            </h2>
            <p className="mt-0.5 text-xs text-ink-dim">Evaluated strictly on closed candles</p>
          </div>
          <div className="divide-y divide-hairline">
            {isDayRider
              ? dayRiderSignals.map((sig) => {
                  const isSelected = sig.symbol === selectedSymbol;
                  const gateLabel =
                    sig.trendGate === 'long' ? '1H Long' : sig.trendGate === 'short' ? '1H Short' : sig.trendGate === 'neutral' ? '1H Neutral' : 'Waiting';
                  const gateColor =
                    sig.trendGate === 'long' ? 'text-profit' : sig.trendGate === 'short' ? 'text-loss' : 'text-ink-dim';
                  return (
                    <button
                      key={sig.symbol}
                      type="button"
                      onClick={() => onSelectSymbol(sig.symbol)}
                      className={`block w-full px-4 py-3.5 text-left transition-colors hover:bg-surface-elevated/60 ${
                        isSelected ? 'bg-surface-elevated/50' : ''
                      }`}
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="flex items-baseline gap-2">
                          <span className="font-semibold text-ink">{sig.symbol.replace('USDT', '')}/USDT</span>
                          <span className={`text-xs font-medium ${gateColor}`}>{gateLabel}</span>
                          {sig.modeTriggered && (
                            <span className="font-mono text-[11px] text-cyan-300">Mode {sig.modeTriggered}</span>
                          )}
                          {!sig.enabled && <span className="text-[11px] text-ink-dim">· Disabled</span>}
                        </div>
                        <span className="font-mono text-sm font-medium tabular-nums text-ink">
                          {formatPrice(sig.lastPrice, sig.symbol)}
                        </span>
                      </div>
                      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                        <div className="flex justify-between gap-2">
                          <span className="text-ink-dim">RSI({dayRiderSettings.rsiPeriod})</span>
                          <span className="font-mono tabular-nums text-ink-muted">
                            {sig.rsi15m !== null ? sig.rsi15m.toFixed(1) : '—'}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-ink-dim">VWAP</span>
                          <span className="font-mono tabular-nums text-cyan-400">
                            {sig.vwap !== null ? formatPrice(sig.vwap, sig.symbol) : '—'}
                          </span>
                        </div>
                      </div>
                      {sig.costGuardBlocked && sig.costGuardReason && (
                        <p className="mt-1.5 text-[11px] text-amber-400">{sig.costGuardReason}</p>
                      )}
                      <p className="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-ink-muted">
                        {sig.reason}
                      </p>
                    </button>
                  );
                })
              : signals.map((sig) => {
                  const isSelected = sig.symbol === selectedSymbol;
                  const regimeLabel =
                    sig.regime === 'long_only'
                      ? 'Long only'
                      : sig.regime === 'short_only'
                        ? 'Short only'
                        : 'Waiting';
                  const regimeColor =
                    sig.regime === 'long_only'
                      ? 'text-profit'
                      : sig.regime === 'short_only'
                        ? 'text-loss'
                        : 'text-ink-dim';

                  return (
                    <button
                      key={sig.symbol}
                      type="button"
                      onClick={() => onSelectSymbol(sig.symbol)}
                      className={`block w-full px-4 py-3.5 text-left transition-colors hover:bg-surface-elevated/60 ${
                        isSelected ? 'bg-surface-elevated/50' : ''
                      }`}
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <div className="flex items-baseline gap-2">
                          <span className="font-semibold text-ink">{sig.symbol.replace('USDT', '')}/USDT</span>
                          <span className={`text-xs font-medium ${regimeColor}`}>{regimeLabel}</span>
                          {!sig.enabled && <span className="text-[11px] text-ink-dim">· Disabled</span>}
                        </div>
                        <span className="font-mono text-sm font-medium tabular-nums text-ink">
                          {formatPrice(sig.lastPrice, sig.symbol)}
                        </span>
                      </div>

                      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                        <div className="flex justify-between gap-2">
                          <span className="text-ink-dim">
                            {settings.strategyMode === 'supertrend_1d' ? 'SuperTrend' : `ADX(${settings.adxPeriod})`}
                          </span>
                          <span className={`font-mono tabular-nums ${sig.adxPassing ? 'text-profit' : 'text-amber-400'}`}>
                            {settings.strategyMode === 'supertrend_1d'
                              ? sig.superTrendLevel ? formatPrice(sig.superTrendLevel, sig.symbol) : '—'
                              : sig.adx !== null
                                ? `${sig.adx.toFixed(1)} ${sig.adxPassing ? 'Pass' : 'Chop'}`
                                : '—'}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-ink-dim">
                            {sig.regime === 'short_only' ? 'Short lvl' : 'Long lvl'}
                          </span>
                          <span className="font-mono tabular-nums text-ink-muted">
                            {sig.regime === 'short_only'
                              ? formatPrice(sig.nextShortBreakout, sig.symbol)
                              : formatPrice(sig.nextLongBreakout, sig.symbol)}
                          </span>
                        </div>
                      </div>

                      <p className="mt-2 line-clamp-2 text-[11px] leading-relaxed text-ink-muted">
                        {sig.reason}
                      </p>
                    </button>
                  );
                })}
          </div>
        </section>
      </div>

      {/* API Usage & Rate-Limit Monitor */}
      <section aria-label="API usage" className="rounded-xl border border-hairline bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-3">
          <h2 className="text-sm font-semibold text-ink">API Usage</h2>
          <span className="font-mono text-[11px] tabular-nums text-ink-dim">
            Queue {snapshot.apiUsage.queueLength} · Cap 5 req/s
            {snapshot.apiUsage.backoffActiveUntil && snapshot.apiUsage.backoffActiveUntil > Date.now()
              ? ` · Paused ${Math.max(1, Math.ceil((snapshot.apiUsage.backoffActiveUntil - Date.now()) / 1000))}s`
              : ''}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-px bg-hairline lg:grid-cols-4">
          <div className="bg-surface px-4 py-3">
            <p className="text-[11px] text-ink-dim">Requests / min</p>
            <p className="mt-1 font-mono text-base font-semibold tabular-nums text-ink">
              {snapshot.apiUsage.requestsPerMinute}
            </p>
            <p className="mt-0.5 font-mono text-[11px] tabular-nums text-ink-dim">
              {snapshot.apiUsage.totalRequests} total since boot
            </p>
          </div>
          <div className="bg-surface px-4 py-3">
            <p className="text-[11px] text-ink-dim">Cache Hit Rate</p>
            <p className={`mt-1 font-mono text-base font-semibold tabular-nums ${snapshot.apiUsage.cacheHitRatePct >= 50 ? 'text-profit' : 'text-ink'}`}>
              {snapshot.apiUsage.cacheHitRatePct.toFixed(1)}%
            </p>
            <p className="mt-0.5 font-mono text-[11px] tabular-nums text-ink-dim">
              {snapshot.apiUsage.cacheHits} hits · {snapshot.apiUsage.dedupHits} dedup
            </p>
          </div>
          <div className="bg-surface px-4 py-3">
            <p className="text-[11px] text-ink-dim">Public Market WS</p>
            <p
              className={`mt-1 text-base font-semibold ${
                connection.publicWsConnected ? 'text-profit' : 'text-amber-400'
              }`}
            >
              {connection.publicWsConnected ? 'Connected' : 'Reconnecting'}
            </p>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              Tickers &amp; closed klines
            </p>
          </div>
          <div className="bg-surface px-4 py-3">
            <p className="text-[11px] text-ink-dim">Last Rate Limit</p>
            {snapshot.apiUsage.lastRateLimitEvent ? (
              <>
                <p className="mt-1 font-mono text-base font-semibold tabular-nums text-amber-400">
                  {snapshot.apiUsage.lastRateLimitEvent.retCode !== null
                    ? `Code ${snapshot.apiUsage.lastRateLimitEvent.retCode}`
                    : `HTTP ${snapshot.apiUsage.lastRateLimitEvent.statusCode ?? '?'}`}
                </p>
                <p className="mt-0.5 truncate font-mono text-[11px] tabular-nums text-ink-dim" title={snapshot.apiUsage.lastRateLimitEvent.message}>
                  {formatTimestamp(snapshot.apiUsage.lastRateLimitEvent.timestamp, false)} · {snapshot.apiUsage.lastRateLimitEvent.pauseSeconds}s pause
                </p>
              </>
            ) : (
              <>
                <p className="mt-1 text-base font-semibold text-ink">None</p>
                <p className="mt-0.5 text-[11px] text-ink-dim">No 10006 / 429 events</p>
              </>
            )}
          </div>
        </div>
      </section>

      {/* Open Positions */}
      {positions.length > 0 && (
        <section className="overflow-hidden rounded-xl border border-hairline bg-surface">
          <div className="border-b border-hairline px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Open Positions (Bybit)</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-hairline text-ink-dim">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Pair</th>
                  <th className="px-4 py-2.5 font-medium">Side</th>
                  <th className="px-4 py-2.5 text-right font-medium">Size</th>
                  <th className="px-4 py-2.5 text-right font-medium">Entry</th>
                  <th className="px-4 py-2.5 text-right font-medium">Mark</th>
                  <th className="px-4 py-2.5 text-right font-medium">Trailing Stop</th>
                  <th className="px-4 py-2.5 text-right font-medium">Margin</th>
                  <th className="px-4 py-2.5 text-right font-medium">Unrealized PnL</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline font-mono tabular-nums">
                {positions.map((p) => (
                  <tr key={p.symbol} className="hover:bg-surface-elevated/40">
                    <td className="px-4 py-2.5 font-sans font-medium text-ink">{p.symbol}</td>
                    <td className={`px-4 py-2.5 font-sans font-medium ${p.side === 'Buy' ? 'text-profit' : 'text-loss'}`}>
                      {p.side === 'Buy' ? 'Long' : 'Short'}
                    </td>
                    <td className="px-4 py-2.5 text-right text-ink">{p.size}</td>
                    <td className="px-4 py-2.5 text-right text-ink-muted">{formatPrice(p.entryPrice, p.symbol)}</td>
                    <td className="px-4 py-2.5 text-right text-ink">{formatPrice(p.markPrice, p.symbol)}</td>
                    <td className="px-4 py-2.5 text-right text-purple-400">
                      {p.trailingStop ? formatPrice(p.trailingStop, p.symbol) : '—'}
                    </td>
                    <td className="px-4 py-2.5 text-right font-sans text-ink-muted">
                      {p.marginMode} {p.leverage}x
                    </td>
                    <td className={`px-4 py-2.5 text-right font-medium ${p.unrealizedPnl >= 0 ? 'text-profit' : 'text-loss'}`}>
                      {formatSignedUsd(p.unrealizedPnl)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Trade History & Live Decision Log */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <section className="overflow-hidden rounded-xl border border-hairline bg-surface xl:col-span-7">
          <div className="flex items-center justify-between border-b border-hairline px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Trade History</h2>
            <span className="text-xs text-ink-dim">Closed PnL from Bybit</span>
          </div>
          {trades.length === 0 ? (
            <div className="px-4 py-12 text-center">
              <p className="text-sm font-medium text-ink">No closed trades yet</p>
              <p className="mt-1 text-xs text-ink-muted">
                {account.keysConfigured
                  ? 'Completed trades from your Bybit account will appear here automatically.'
                  : 'Connect your Bybit API keys in server settings or run a historical backtest on the Performance page.'}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-hairline text-ink-dim">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Time</th>
                    <th className="px-4 py-2.5 font-medium">Tag</th>
                    <th className="px-4 py-2.5 font-medium">Pair</th>
                    <th className="px-4 py-2.5 font-medium">Side</th>
                    <th className="px-4 py-2.5 text-right font-medium">Entry</th>
                    <th className="px-4 py-2.5 text-right font-medium">Exit</th>
                    <th className="px-4 py-2.5 text-right font-medium">PnL</th>
                    <th className="px-4 py-2.5 text-right font-medium">R</th>
                    <th className="px-4 py-2.5 font-medium">Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline font-mono tabular-nums">
                  {trades.map((t) => (
                    <tr key={t.id} className="hover:bg-surface-elevated/40">
                      <td className="px-4 py-2.5 text-ink-muted whitespace-nowrap">{formatTimestamp(t.timestamp)}</td>
                      <td className="px-4 py-2.5 text-ink-muted whitespace-nowrap">{t.strategyTag ?? '—'}</td>
                      <td className="px-4 py-2.5 font-sans font-medium text-ink">{t.symbol}</td>
                      <td className={`px-4 py-2.5 font-sans font-medium ${t.side === 'Buy' ? 'text-profit' : 'text-loss'}`}>
                        {t.side === 'Buy' ? 'Long' : 'Short'}
                      </td>
                      <td className="px-4 py-2.5 text-right text-ink-muted">{formatPrice(t.entryPrice, t.symbol)}</td>
                      <td className="px-4 py-2.5 text-right text-ink-muted">{formatPrice(t.exitPrice, t.symbol)}</td>
                      <td className={`px-4 py-2.5 text-right font-medium ${t.pnl >= 0 ? 'text-profit' : 'text-loss'}`}>
                        {formatSignedUsd(t.pnl)}
                      </td>
                      <td className="px-4 py-2.5 text-right text-ink-muted">
                        {t.rMultiple !== undefined && t.rMultiple !== null ? `${t.rMultiple >= 0 ? '+' : ''}${t.rMultiple.toFixed(2)}R` : '—'}
                      </td>
                      <td className="px-4 py-2.5 font-sans capitalize text-ink-muted">{t.exitReason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="flex flex-col overflow-hidden rounded-xl border border-hairline bg-surface xl:col-span-5">
          <div className="flex items-center justify-between border-b border-hairline px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Live Decision Log</h2>
            <span className="text-xs text-ink-dim">{logs.length} entries</span>
          </div>
          <div className="max-h-[360px] divide-y divide-hairline/60 overflow-y-auto">
            {logs.length === 0 ? (
              <div className="px-4 py-10 text-center text-xs text-ink-muted">
                Decision explanations will appear here on each closed candle.
              </div>
            ) : (
              logs.map((entry) => {
                const levelColor =
                  entry.level === 'error'
                    ? 'text-loss'
                    : entry.level === 'warn'
                      ? 'text-amber-400'
                      : entry.level === 'trade'
                        ? 'text-profit'
                        : 'text-ink-dim';
                return (
                  <div key={entry.id} className="px-4 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums text-ink-dim">
                      <span>
                        <span className={levelColor}>{entry.level.toUpperCase()}</span>
                        {entry.symbol && entry.symbol !== 'SYSTEM' ? ` · ${entry.symbol}` : ''}
                      </span>
                      <span>{formatTimestamp(entry.timestamp, false)}</span>
                    </div>
                    <p className="mt-1 leading-relaxed text-ink-muted">{entry.message}</p>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
