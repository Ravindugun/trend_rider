import { useEffect, useState } from 'react';
import { Loader2, Play } from 'lucide-react';
import type {
  ActiveStrategy,
  BacktestMetrics,
  BacktestProgress,
  BacktestResult,
  DayRiderBacktestResult,
  DayRiderBucketMetrics,
  DayRiderMode,
  DayRiderSettings,
  StrategyMode,
  StrategySettings,
  TradingPair,
} from '../types/trading';
import {
  formatDateShort,
  formatPct,
  formatPrice,
  formatSignedUsd,
  formatUsd,
} from '../utils/format';
import { EquityChart } from './EquityChart';

interface PerformanceViewProps {
  activeStrategy: ActiveStrategy;
  settings: StrategySettings;
  dayRiderSettings: DayRiderSettings;
  result: BacktestResult | null;
  onResult: (res: BacktestResult) => void;
  dayRiderResult: DayRiderBacktestResult | null;
  onDayRiderResult: (res: DayRiderBacktestResult) => void;
}

const PAIR_OPTIONS: { label: string; value: 'COMBINED' | TradingPair; symbols: TradingPair[] }[] = [
  { label: 'Combined (BTC + ETH + SOL)', value: 'COMBINED', symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] },
  { label: 'BTCUSDT', value: 'BTCUSDT', symbols: ['BTCUSDT'] },
  { label: 'ETHUSDT', value: 'ETHUSDT', symbols: ['ETHUSDT'] },
  { label: 'SOLUSDT', value: 'SOLUSDT', symbols: ['SOLUSDT'] },
];

export function PerformanceView({
  activeStrategy,
  settings,
  dayRiderSettings,
  result,
  onResult,
  dayRiderResult,
  onDayRiderResult,
}: PerformanceViewProps) {
  const [pairSelection, setPairSelection] = useState<'COMBINED' | TradingPair>('COMBINED');
  const [years, setYears] = useState<number>(2);
  const [strategyMode, setStrategyMode] = useState<StrategyMode>(settings.strategyMode);
  const [startingEquity, setStartingEquity] = useState<number>(10000);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<BacktestProgress | null>(null);

  // Day Rider backtest controls
  const [drPairSelection, setDrPairSelection] = useState<'COMBINED' | TradingPair>('COMBINED');
  const [drMode, setDrMode] = useState<DayRiderMode>(dayRiderSettings.mode);
  const [drDays, setDrDays] = useState<number>(90);
  const [drRunning, setDrRunning] = useState(false);
  const [drError, setDrError] = useState<string | null>(null);

  useEffect(() => {
    if (!running && !drRunning) return;
    let active = true;
    const poll = async () => {
      try {
        const res = await fetch('/api/backtest/progress', { cache: 'no-store' });
        if (res.ok && active) {
          setProgress((await res.json()) as BacktestProgress);
        }
      } catch {
        // ignore transient poll failures
      }
    };
    void poll();
    const id = window.setInterval(() => {
      void poll();
    }, 400);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [running, drRunning]);

  const handleRunBacktest = async () => {
    setRunning(true);
    setError(null);
    setProgress({
      running: true,
      phase: 'checking_cache',
      symbol: null,
      interval: null,
      completedSteps: 0,
      totalSteps: 1,
      pct: 5,
      message: 'Checking local candle cache...',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    });
    const chosen = PAIR_OPTIONS.find((p) => p.value === pairSelection) ?? PAIR_OPTIONS[0];
    try {
      const res = await fetch('/api/backtest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: chosen.symbols,
          years,
          strategyMode,
          startingEquity,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? 'Backtest request failed.');
      } else {
        onResult(data as BacktestResult);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error running backtest.');
    } finally {
      setRunning(false);
      setProgress(null);
    }
  };

  const handleRunDayRiderBacktest = async () => {
    setDrRunning(true);
    setDrError(null);
    setProgress({
      running: true,
      phase: 'checking_cache',
      symbol: null,
      interval: '15',
      completedSteps: 0,
      totalSteps: 1,
      pct: 5,
      message: 'Checking cached 15m/1H candles for Day Rider...',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    });
    const chosen = PAIR_OPTIONS.find((p) => p.value === drPairSelection) ?? PAIR_OPTIONS[0];
    try {
      const res = await fetch('/api/backtest/day-rider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: chosen.symbols,
          days: drDays,
          mode: drMode,
          startingEquity,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setDrError(data.error ?? 'Day Rider backtest failed.');
      } else {
        onDayRiderResult(data as DayRiderBacktestResult);
      }
    } catch (err) {
      setDrError(err instanceof Error ? err.message : 'Network error running Day Rider backtest.');
    } finally {
      setDrRunning(false);
      setProgress(null);
    }
  };

  const renderMetricRow = (label: string, first: string, second: string, full: string) => (
    <tr className="hover:bg-surface-elevated/40">
      <td className="px-4 py-2.5 text-ink-muted">{label}</td>
      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-ink">{first}</td>
      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-ink">{second}</td>
      <td className="px-4 py-2.5 text-right font-mono font-medium tabular-nums text-ink">{full}</td>
    </tr>
  );

  const fmtPF = (m: BacktestMetrics) =>
    m.profitFactor === null ? '—' : m.profitFactor >= 999 ? '∞' : m.profitFactor.toFixed(2);

  const fmtPFNum = (pf: number | null) =>
    pf === null ? '—' : pf >= 999 ? '∞' : pf.toFixed(2);

  const renderBucketTable = (title: string, rows: DayRiderBucketMetrics[]) => (
    <section className="overflow-hidden rounded-xl border border-hairline bg-surface">
      <div className="border-b border-hairline px-4 py-3">
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-xs text-ink-dim">No trades in this breakdown.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-hairline text-ink-dim">
              <tr>
                <th className="px-4 py-2 font-medium">Group</th>
                <th className="px-4 py-2 text-right font-medium">Trades</th>
                <th className="px-4 py-2 text-right font-medium">Win Rate</th>
                <th className="px-4 py-2 text-right font-medium">Avg R</th>
                <th className="px-4 py-2 text-right font-medium">PF</th>
                <th className="px-4 py-2 text-right font-medium">Gross PnL</th>
                <th className="px-4 py-2 text-right font-medium">Net PnL</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline font-mono tabular-nums">
              {rows.map((r) => (
                <tr key={r.key} className="hover:bg-surface-elevated/40">
                  <td className="px-4 py-2 font-sans font-medium text-ink">{r.key}</td>
                  <td className="px-4 py-2 text-right text-ink-muted">{r.trades}</td>
                  <td className="px-4 py-2 text-right text-ink-muted">{r.winRatePct.toFixed(1)}%</td>
                  <td className={`px-4 py-2 text-right ${r.avgR >= 0 ? 'text-profit' : 'text-loss'}`}>
                    {r.avgR >= 0 ? '+' : ''}{r.avgR.toFixed(2)}R
                  </td>
                  <td className="px-4 py-2 text-right text-ink-muted">{fmtPFNum(r.profitFactor)}</td>
                  <td className={`px-4 py-2 text-right ${r.grossPnl >= 0 ? 'text-profit' : 'text-loss'}`}>
                    {formatSignedUsd(r.grossPnl)}
                  </td>
                  <td className={`px-4 py-2 text-right font-medium ${r.netPnl >= 0 ? 'text-profit' : 'text-loss'}`}>
                    {formatSignedUsd(r.netPnl)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );

  return (
    <div className="space-y-6">
      {/* Backtest Control Bar */}
      <section className="rounded-xl border border-hairline bg-surface p-4 sm:p-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="grid w-full grid-cols-1 gap-4 sm:grid-cols-2 lg:w-auto lg:grid-cols-4">
            <div>
              <label htmlFor="bt-strategy" className="block text-xs font-medium text-ink-muted">
                Strategy
              </label>
              <select
                id="bt-strategy"
                value={strategyMode}
                onChange={(e) => setStrategyMode(e.target.value as StrategyMode)}
                className="mt-1.5 w-full rounded-lg border border-hairline-strong bg-canvas py-2 pl-3 pr-8 text-sm text-ink focus:border-emerald-500 focus:outline-none"
              >
                <option value="trend_rider">Trend Rider (4H / 1D EMA)</option>
                <option value="supertrend_1d">SuperTrend (1D, 10×3)</option>
              </select>
            </div>

            <div>
              <label htmlFor="bt-pairs" className="block text-xs font-medium text-ink-muted">
                Market Scope
              </label>
              <select
                id="bt-pairs"
                value={pairSelection}
                onChange={(e) => setPairSelection(e.target.value as 'COMBINED' | TradingPair)}
                className="mt-1.5 w-full rounded-lg border border-hairline-strong bg-canvas py-2 pl-3 pr-8 text-sm text-ink focus:border-emerald-500 focus:outline-none"
              >
                {PAIR_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="bt-years" className="block text-xs font-medium text-ink-muted">
                Lookback Period
              </label>
              <select
                id="bt-years"
                value={years}
                onChange={(e) => setYears(Number(e.target.value))}
                className="mt-1.5 w-full rounded-lg border border-hairline-strong bg-canvas py-2 pl-3 pr-8 text-sm text-ink focus:border-emerald-500 focus:outline-none"
              >
                <option value={0.5}>6 Months</option>
                <option value={1}>1 Year</option>
                <option value={2}>2 Years (Max)</option>
              </select>
            </div>

            <div>
              <label htmlFor="bt-equity" className="block text-xs font-medium text-ink-muted">
                Starting Capital (USDT)
              </label>
              <input
                id="bt-equity"
                type="number"
                min={100}
                step={500}
                value={startingEquity}
                onChange={(e) => setStartingEquity(Number(e.target.value) || 10000)}
                className="mt-1.5 w-full rounded-lg border border-hairline-strong bg-canvas px-3 py-2 font-mono text-sm tabular-nums text-ink focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          <button
            type="button"
            onClick={handleRunBacktest}
            disabled={running}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-emerald-500 disabled:opacity-50"
          >
            {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {running ? 'Running Backtest...' : 'Run Backtest'}
          </button>
        </div>

        <p className="mt-3 text-xs text-ink-dim">
          Simulates cached Bybit public historical candles (missing chunks fetched at 1 req / 300ms via global rate limiter) with{' '}
          <span className="font-mono text-ink-muted">{settings.feeRatePct}%</span> fee per side and{' '}
          <span className="font-mono text-ink-muted">{settings.slippagePct}%</span> slippage per fill.
        </p>

        {running && progress && (
          <div className="mt-3 space-y-1.5 rounded-lg border border-hairline-strong bg-canvas px-3 py-2.5" role="status" aria-live="polite">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-ink-muted">{progress.message || 'Preparing backtest...'}</span>
              <span className="font-mono font-medium tabular-nums text-ink">{Math.max(0, Math.min(100, progress.pct))}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-elevated">
              <div
                className="h-full rounded-full bg-emerald-500 transition-[width] duration-300"
                style={{ width: `${Math.max(3, Math.min(100, progress.pct))}%` }}
              />
            </div>
          </div>
        )}

        {error && (
          <div role="alert" className="mt-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {error}
          </div>
        )}
      </section>

      {!result ? (
        <section className="rounded-xl border border-hairline bg-surface px-6 py-16 text-center">
          <h2 className="text-base font-semibold text-ink">No backtest run yet</h2>
          <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-ink-muted">
            Select a strategy, pair scope, and lookback period above to simulate up to 2 years of Bybit historical candles with full split-sample validation.
          </p>
        </section>
      ) : (
        <>
          {/* Headline KPI Row */}
          <section className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-hairline bg-hairline sm:grid-cols-3 lg:grid-cols-6">
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Total Return</p>
              <p className={`mt-1.5 font-mono text-lg font-semibold tabular-nums ${result.full.totalReturnPct >= 0 ? 'text-profit' : 'text-loss'}`}>
                {formatPct(result.full.totalReturnPct, true)}
              </p>
              <p className="mt-1 font-mono text-[11px] tabular-nums text-ink-dim">
                {formatUsd(result.full.endingEquity, 0)} final
              </p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Trades</p>
              <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-ink">
                {result.full.numTrades}
              </p>
              <p className="mt-1 text-[11px] text-ink-dim">
                {result.full.wins}W / {result.full.losses}L
              </p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Win Rate</p>
              <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-ink">
                {result.full.winRatePct.toFixed(1)}%
              </p>
              <p className="mt-1 text-[11px] text-ink-dim">Closed trades</p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Profit Factor</p>
              <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-ink">
                {fmtPF(result.full)}
              </p>
              <p className="mt-1 text-[11px] text-ink-dim">Gross win / loss</p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Avg Win / Loss</p>
              <p className="mt-1.5 font-mono text-sm font-semibold tabular-nums">
                <span className="text-profit">{formatUsd(result.full.avgWin, 0)}</span>
                <span className="text-ink-dim"> / </span>
                <span className="text-loss">{formatUsd(result.full.avgLoss, 0)}</span>
              </p>
              <p className="mt-1 font-mono text-[11px] tabular-nums text-ink-dim">
                Fees {formatUsd(result.full.totalFees, 0)}
              </p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Max Drawdown</p>
              <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-loss">
                -{result.full.maxDrawdownPct.toFixed(2)}%
              </p>
              <p className="mt-1 text-[11px] text-ink-dim">Peak to trough</p>
            </div>
          </section>

          {/* Equity Curve */}
          <section className="rounded-xl border border-hairline bg-surface p-4 sm:p-5">
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold text-ink">Equity Curve</h2>
              <span className="text-xs text-ink-dim">
                {formatDateShort(result.startTime)} — {formatDateShort(result.endTime)} · {result.symbols.join(', ')}
              </span>
            </div>
            <EquityChart
              curve={result.equityCurve}
              startingEquity={result.startingEquity}
              splitTimestamp={result.splitTimestamp}
            />
          </section>

          {/* Split-Sample Validation Table */}
          <section className="overflow-hidden rounded-xl border border-hairline bg-surface">
            <div className="border-b border-hairline px-4 py-3">
              <h2 className="text-sm font-semibold text-ink">Split-Sample Robustness Check</h2>
              <p className="mt-0.5 text-xs text-ink-dim">
                Compares first half vs second half of the dataset so you can check if edge holds up out-of-sample.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-hairline text-ink-dim">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Metric</th>
                    <th className="px-4 py-2.5 text-right font-medium">First Half</th>
                    <th className="px-4 py-2.5 text-right font-medium">Second Half</th>
                    <th className="px-4 py-2.5 text-right font-medium">Full Period</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline">
                  {renderMetricRow(
                    'Total Return',
                    formatPct(result.firstHalf.totalReturnPct, true),
                    formatPct(result.secondHalf.totalReturnPct, true),
                    formatPct(result.full.totalReturnPct, true),
                  )}
                  {renderMetricRow(
                    'Trades',
                    String(result.firstHalf.numTrades),
                    String(result.secondHalf.numTrades),
                    String(result.full.numTrades),
                  )}
                  {renderMetricRow(
                    'Win Rate',
                    `${result.firstHalf.winRatePct.toFixed(1)}%`,
                    `${result.secondHalf.winRatePct.toFixed(1)}%`,
                    `${result.full.winRatePct.toFixed(1)}%`,
                  )}
                  {renderMetricRow(
                    'Profit Factor',
                    fmtPF(result.firstHalf),
                    fmtPF(result.secondHalf),
                    fmtPF(result.full),
                  )}
                  {renderMetricRow(
                    'Average Win',
                    formatUsd(result.firstHalf.avgWin),
                    formatUsd(result.secondHalf.avgWin),
                    formatUsd(result.full.avgWin),
                  )}
                  {renderMetricRow(
                    'Average Loss',
                    formatUsd(result.firstHalf.avgLoss),
                    formatUsd(result.secondHalf.avgLoss),
                    formatUsd(result.full.avgLoss),
                  )}
                  {renderMetricRow(
                    'Max Drawdown',
                    `-${result.firstHalf.maxDrawdownPct.toFixed(2)}%`,
                    `-${result.secondHalf.maxDrawdownPct.toFixed(2)}%`,
                    `-${result.full.maxDrawdownPct.toFixed(2)}%`,
                  )}
                  {renderMetricRow(
                    'Fees Paid',
                    formatUsd(result.firstHalf.totalFees),
                    formatUsd(result.secondHalf.totalFees),
                    formatUsd(result.full.totalFees),
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Simulated Trades List */}
          <section className="overflow-hidden rounded-xl border border-hairline bg-surface">
            <div className="flex items-center justify-between border-b border-hairline px-4 py-3">
              <h2 className="text-sm font-semibold text-ink">Simulated Trades</h2>
              <span className="text-xs text-ink-dim">Showing latest {Math.min(100, result.trades.length)} of {result.trades.length}</span>
            </div>
            <div className="max-h-[420px] overflow-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 border-b border-hairline bg-surface text-ink-dim">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">Exit Date</th>
                    <th className="px-4 py-2.5 font-medium">Pair</th>
                    <th className="px-4 py-2.5 font-medium">Side</th>
                    <th className="px-4 py-2.5 text-right font-medium">Entry</th>
                    <th className="px-4 py-2.5 text-right font-medium">Exit</th>
                    <th className="px-4 py-2.5 text-right font-medium">Fees</th>
                    <th className="px-4 py-2.5 text-right font-medium">Net PnL</th>
                    <th className="px-4 py-2.5 font-medium">Exit Reason</th>
                    <th className="px-4 py-2.5 font-medium">Sample</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline font-mono tabular-nums">
                  {[...result.trades].reverse().slice(0, 100).map((t) => (
                    <tr key={t.id} className="hover:bg-surface-elevated/40">
                      <td className="px-4 py-2 text-ink-muted whitespace-nowrap">{formatDateShort(t.exitTime)}</td>
                      <td className="px-4 py-2 font-sans font-medium text-ink">{t.symbol}</td>
                      <td className={`px-4 py-2 font-sans font-medium ${t.side === 'Buy' ? 'text-profit' : 'text-loss'}`}>
                        {t.side === 'Buy' ? 'Long' : 'Short'}
                      </td>
                      <td className="px-4 py-2 text-right text-ink-muted">{formatPrice(t.entryPrice, t.symbol)}</td>
                      <td className="px-4 py-2 text-right text-ink-muted">{formatPrice(t.exitPrice, t.symbol)}</td>
                      <td className="px-4 py-2 text-right text-ink-dim">{formatUsd(t.fees)}</td>
                      <td className={`px-4 py-2 text-right font-medium ${t.netPnl >= 0 ? 'text-profit' : 'text-loss'}`}>
                        {formatSignedUsd(t.netPnl)}
                      </td>
                      <td className="px-4 py-2 font-sans capitalize text-ink-muted">{t.exitReason.replace('_', ' ')}</td>
                      <td className="px-4 py-2 font-sans text-ink-dim">{t.half === 'first' ? '1st' : '2nd'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {/* Day Rider (15m-1H) 90-Day Backtest Section */}
      <section className="rounded-xl border border-hairline bg-surface p-4 sm:p-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="grid w-full grid-cols-1 gap-4 sm:grid-cols-3 lg:w-auto">
            <div>
              <label htmlFor="dr-bt-mode" className="block text-xs font-medium text-ink-muted">
                Day Rider Mode
              </label>
              <select
                id="dr-bt-mode"
                value={drMode}
                onChange={(e) => setDrMode(e.target.value as DayRiderMode)}
                className="mt-1.5 w-full rounded-lg border border-hairline-strong bg-canvas py-2 pl-3 pr-8 text-sm text-ink focus:border-cyan-500 focus:outline-none"
              >
                <option value="A">Mode A — EMA/VWAP Pullback</option>
                <option value="B">Mode B — Opening Range Breakout</option>
                <option value="both">Both Modes (A + B)</option>
              </select>
            </div>
            <div>
              <label htmlFor="dr-bt-pairs" className="block text-xs font-medium text-ink-muted">
                Market Scope
              </label>
              <select
                id="dr-bt-pairs"
                value={drPairSelection}
                onChange={(e) => setDrPairSelection(e.target.value as 'COMBINED' | TradingPair)}
                className="mt-1.5 w-full rounded-lg border border-hairline-strong bg-canvas py-2 pl-3 pr-8 text-sm text-ink focus:border-cyan-500 focus:outline-none"
              >
                {PAIR_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="dr-bt-days" className="block text-xs font-medium text-ink-muted">
                Lookback Days (15m + 1H)
              </label>
              <select
                id="dr-bt-days"
                value={drDays}
                onChange={(e) => setDrDays(Number(e.target.value))}
                className="mt-1.5 w-full rounded-lg border border-hairline-strong bg-canvas py-2 pl-3 pr-8 text-sm text-ink focus:border-cyan-500 focus:outline-none"
              >
                <option value={30}>30 Days</option>
                <option value={60}>60 Days</option>
                <option value={90}>90 Days (Default)</option>
              </select>
            </div>
          </div>

          <button
            type="button"
            data-testid="run-day-rider-backtest"
            onClick={handleRunDayRiderBacktest}
            disabled={drRunning || running}
            className="inline-flex items-center gap-2 rounded-lg bg-cyan-600 px-5 py-2.5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-cyan-500 disabled:opacity-50"
          >
            {drRunning ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {drRunning ? 'Backtesting 15m/1H...' : `Run Day Rider Backtest (${drDays}d)`}
          </button>
        </div>

        <p className="mt-3 text-xs text-ink-dim">
          Active strategy: <span className="font-medium text-ink-muted">{activeStrategy === 'day_rider' ? 'Day Rider (15m-1H)' : 'Trend Rider (4H-1D)'}</span> ·
          Uses cached 15m + 1H candles (missing chunks fetched at 1 req / 300ms). Cost model: {dayRiderSettings.takerFeePct}% taker fee/side + {dayRiderSettings.slippagePct}% est. slippage.
        </p>

        {drRunning && progress && (
          <div className="mt-3 space-y-1.5 rounded-lg border border-hairline-strong bg-canvas px-3 py-2.5" role="status" aria-live="polite">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-ink-muted">{progress.message || 'Checking 15m/1H cache...'}</span>
              <span className="font-mono font-medium tabular-nums text-ink">{Math.max(0, Math.min(100, progress.pct))}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-elevated">
              <div
                className="h-full rounded-full bg-cyan-500 transition-[width] duration-300"
                style={{ width: `${Math.max(3, Math.min(100, progress.pct))}%` }}
              />
            </div>
          </div>
        )}

        {drError && (
          <div role="alert" className="mt-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
            {drError}
          </div>
        )}
      </section>

      {dayRiderResult && (
        <div className="space-y-6">
          {/* Day Rider KPI Row */}
          <section className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-hairline bg-hairline sm:grid-cols-3 lg:grid-cols-6">
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Net Return (After Fees)</p>
              <p className={`mt-1.5 font-mono text-lg font-semibold tabular-nums ${dayRiderResult.full.totalReturnNetPct >= 0 ? 'text-profit' : 'text-loss'}`}>
                {formatPct(dayRiderResult.full.totalReturnNetPct, true)}
              </p>
              <p className="mt-1 font-mono text-[11px] tabular-nums text-ink-dim">
                Gross {formatPct(dayRiderResult.full.totalReturnGrossPct, true)}
              </p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Trades / Cost Skips</p>
              <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-ink">
                {dayRiderResult.full.numTrades}
              </p>
              <p className="mt-1 text-[11px] text-ink-dim">
                {dayRiderResult.full.wins}W / {dayRiderResult.full.losses}L · {dayRiderResult.full.skippedByCostGuard} skipped
              </p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Win Rate</p>
              <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-ink">
                {dayRiderResult.full.winRatePct.toFixed(1)}%
              </p>
              <p className="mt-1 text-[11px] text-ink-dim">Mode {dayRiderResult.mode}</p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Profit Factor (Net)</p>
              <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-ink">
                {fmtPFNum(dayRiderResult.full.profitFactorNet)}
              </p>
              <p className="mt-1 font-mono text-[11px] tabular-nums text-ink-dim">
                Gross {fmtPFNum(dayRiderResult.full.profitFactorGross)}
              </p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Avg R / Expectancy</p>
              <p className={`mt-1.5 font-mono text-lg font-semibold tabular-nums ${dayRiderResult.full.expectancyR >= 0 ? 'text-profit' : 'text-loss'}`}>
                {dayRiderResult.full.expectancyR >= 0 ? '+' : ''}{dayRiderResult.full.expectancyR.toFixed(2)}R
              </p>
              <p className="mt-1 font-mono text-[11px] tabular-nums text-ink-dim">
                Costs {formatUsd(dayRiderResult.full.totalCosts, 0)}
              </p>
            </div>
            <div className="bg-surface px-4 py-4">
              <p className="text-xs text-ink-muted">Max Drawdown (Net)</p>
              <p className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-loss">
                -{dayRiderResult.full.maxDrawdownNetPct.toFixed(2)}%
              </p>
              <p className="mt-1 font-mono text-[11px] tabular-nums text-ink-dim">
                Gross -{dayRiderResult.full.maxDrawdownGrossPct.toFixed(2)}%
              </p>
            </div>
          </section>

          {/* Day Rider Equity Curve */}
          <section className="rounded-xl border border-hairline bg-surface p-4 sm:p-5">
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">Day Rider Equity Curve ({dayRiderResult.days}d)</h3>
              <span className="text-xs text-ink-dim">
                {formatDateShort(dayRiderResult.startTime)} — {formatDateShort(dayRiderResult.endTime)} · {dayRiderResult.symbols.join(', ')}
              </span>
            </div>
            <EquityChart
              curve={dayRiderResult.equityCurve}
              startingEquity={dayRiderResult.startingEquity}
              splitTimestamp={dayRiderResult.splitTimestamp}
            />
          </section>

          {/* Gross vs Net & Split-Sample */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <section className="overflow-hidden rounded-xl border border-hairline bg-surface">
              <div className="border-b border-hairline px-4 py-3">
                <h3 className="text-sm font-semibold text-ink">Gross vs Net of Fees</h3>
                <p className="mt-0.5 text-xs text-ink-dim">Shows real impact of taker fees and slippage on intraday edge.</p>
              </div>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-hairline text-ink-dim">
                  <tr>
                    <th className="px-4 py-2 font-medium">Metric</th>
                    <th className="px-4 py-2 text-right font-medium">Gross</th>
                    <th className="px-4 py-2 text-right font-medium">Net</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline font-mono tabular-nums">
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Ending Equity</td>
                    <td className="px-4 py-2 text-right text-ink">{formatUsd(dayRiderResult.full.endingEquityGross)}</td>
                    <td className="px-4 py-2 text-right font-medium text-ink">{formatUsd(dayRiderResult.full.endingEquityNet)}</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Total Return</td>
                    <td className="px-4 py-2 text-right text-ink">{formatPct(dayRiderResult.full.totalReturnGrossPct, true)}</td>
                    <td className={`px-4 py-2 text-right font-medium ${dayRiderResult.full.totalReturnNetPct >= 0 ? 'text-profit' : 'text-loss'}`}>{formatPct(dayRiderResult.full.totalReturnNetPct, true)}</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Profit Factor</td>
                    <td className="px-4 py-2 text-right text-ink">{fmtPFNum(dayRiderResult.full.profitFactorGross)}</td>
                    <td className="px-4 py-2 text-right font-medium text-ink">{fmtPFNum(dayRiderResult.full.profitFactorNet)}</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Max Drawdown</td>
                    <td className="px-4 py-2 text-right text-ink">-{dayRiderResult.full.maxDrawdownGrossPct.toFixed(2)}%</td>
                    <td className="px-4 py-2 text-right font-medium text-loss">-{dayRiderResult.full.maxDrawdownNetPct.toFixed(2)}%</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Fees + Slippage</td>
                    <td className="px-4 py-2 text-right text-ink-dim">—</td>
                    <td className="px-4 py-2 text-right text-amber-400">{formatUsd(dayRiderResult.full.totalFees)} + {formatUsd(dayRiderResult.full.totalSlippage)}</td>
                  </tr>
                </tbody>
              </table>
            </section>

            <section className="overflow-hidden rounded-xl border border-hairline bg-surface">
              <div className="border-b border-hairline px-4 py-3">
                <h3 className="text-sm font-semibold text-ink">Day Rider Split-Sample (1st vs 2nd Half)</h3>
              </div>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-hairline text-ink-dim">
                  <tr>
                    <th className="px-4 py-2 font-medium">Metric</th>
                    <th className="px-4 py-2 text-right font-medium">First Half</th>
                    <th className="px-4 py-2 text-right font-medium">Second Half</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline font-mono tabular-nums">
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Net Return</td>
                    <td className="px-4 py-2 text-right text-ink">{formatPct(dayRiderResult.firstHalf.totalReturnNetPct, true)}</td>
                    <td className="px-4 py-2 text-right text-ink">{formatPct(dayRiderResult.secondHalf.totalReturnNetPct, true)}</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Trades</td>
                    <td className="px-4 py-2 text-right text-ink">{dayRiderResult.firstHalf.numTrades}</td>
                    <td className="px-4 py-2 text-right text-ink">{dayRiderResult.secondHalf.numTrades}</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Win Rate</td>
                    <td className="px-4 py-2 text-right text-ink">{dayRiderResult.firstHalf.winRatePct.toFixed(1)}%</td>
                    <td className="px-4 py-2 text-right text-ink">{dayRiderResult.secondHalf.winRatePct.toFixed(1)}%</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Avg R</td>
                    <td className="px-4 py-2 text-right text-ink">{dayRiderResult.firstHalf.avgR >= 0 ? '+' : ''}{dayRiderResult.firstHalf.avgR.toFixed(2)}R</td>
                    <td className="px-4 py-2 text-right text-ink">{dayRiderResult.secondHalf.avgR >= 0 ? '+' : ''}{dayRiderResult.secondHalf.avgR.toFixed(2)}R</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2 font-sans text-ink-muted">Max DD (Net)</td>
                    <td className="px-4 py-2 text-right text-loss">-{dayRiderResult.firstHalf.maxDrawdownNetPct.toFixed(2)}%</td>
                    <td className="px-4 py-2 text-right text-loss">-{dayRiderResult.secondHalf.maxDrawdownNetPct.toFixed(2)}%</td>
                  </tr>
                </tbody>
              </table>
            </section>
          </div>

          {/* Breakdowns: Mode, Pair, Hour of Day */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {renderBucketTable('Split by Mode (A vs B)', dayRiderResult.byMode)}
            {renderBucketTable('Split by Pair', dayRiderResult.byPair)}
          </div>
          {renderBucketTable('Split by Entry Hour (UTC)', dayRiderResult.byHour)}
        </div>
      )}

      {/* Side-by-Side Compare Strategies Table */}
      {(result || dayRiderResult) && (
        <section className="overflow-hidden rounded-xl border border-hairline bg-surface">
          <div className="border-b border-hairline px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Compare Strategies</h2>
            <p className="mt-0.5 text-xs text-ink-dim">
              Side-by-side summary of Trend Rider (4H-1D) vs Day Rider (15m-1H) backtest results.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-hairline text-ink-dim">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Metric</th>
                  <th className="px-4 py-2.5 text-right font-medium">Trend Rider (4H-1D)</th>
                  <th className="px-4 py-2.5 text-right font-medium">Day Rider (15m-1H)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline font-mono tabular-nums">
                <tr>
                  <td className="px-4 py-2 font-sans text-ink-muted">Lookback Window</td>
                  <td className="px-4 py-2 text-right text-ink">{result ? `${result.years}y` : '—'}</td>
                  <td className="px-4 py-2 text-right text-ink">{dayRiderResult ? `${dayRiderResult.days}d` : '—'}</td>
                </tr>
                <tr>
                  <td className="px-4 py-2 font-sans text-ink-muted">Net Return</td>
                  <td className={`px-4 py-2 text-right font-medium ${result && result.full.totalReturnPct >= 0 ? 'text-profit' : 'text-loss'}`}>
                    {result ? formatPct(result.full.totalReturnPct, true) : '—'}
                  </td>
                  <td className={`px-4 py-2 text-right font-medium ${dayRiderResult && dayRiderResult.full.totalReturnNetPct >= 0 ? 'text-profit' : 'text-loss'}`}>
                    {dayRiderResult ? formatPct(dayRiderResult.full.totalReturnNetPct, true) : '—'}
                  </td>
                </tr>
                <tr>
                  <td className="px-4 py-2 font-sans text-ink-muted">Trades</td>
                  <td className="px-4 py-2 text-right text-ink">{result ? result.full.numTrades : '—'}</td>
                  <td className="px-4 py-2 text-right text-ink">{dayRiderResult ? dayRiderResult.full.numTrades : '—'}</td>
                </tr>
                <tr>
                  <td className="px-4 py-2 font-sans text-ink-muted">Win Rate</td>
                  <td className="px-4 py-2 text-right text-ink">{result ? `${result.full.winRatePct.toFixed(1)}%` : '—'}</td>
                  <td className="px-4 py-2 text-right text-ink">{dayRiderResult ? `${dayRiderResult.full.winRatePct.toFixed(1)}%` : '—'}</td>
                </tr>
                <tr>
                  <td className="px-4 py-2 font-sans text-ink-muted">Profit Factor (Net)</td>
                  <td className="px-4 py-2 text-right text-ink">{result ? fmtPF(result.full) : '—'}</td>
                  <td className="px-4 py-2 text-right text-ink">{dayRiderResult ? fmtPFNum(dayRiderResult.full.profitFactorNet) : '—'}</td>
                </tr>
                <tr>
                  <td className="px-4 py-2 font-sans text-ink-muted">Expectancy (Avg R)</td>
                  <td className="px-4 py-2 text-right text-ink-dim">—</td>
                  <td className="px-4 py-2 text-right text-ink">
                    {dayRiderResult ? `${dayRiderResult.full.expectancyR >= 0 ? '+' : ''}${dayRiderResult.full.expectancyR.toFixed(2)}R` : '—'}
                  </td>
                </tr>
                <tr>
                  <td className="px-4 py-2 font-sans text-ink-muted">Max Drawdown</td>
                  <td className="px-4 py-2 text-right text-loss">{result ? `-${result.full.maxDrawdownPct.toFixed(2)}%` : '—'}</td>
                  <td className="px-4 py-2 text-right text-loss">{dayRiderResult ? `-${dayRiderResult.full.maxDrawdownNetPct.toFixed(2)}%` : '—'}</td>
                </tr>
                <tr>
                  <td className="px-4 py-2 font-sans text-ink-muted">Total Fees / Costs</td>
                  <td className="px-4 py-2 text-right text-ink-muted">{result ? formatUsd(result.full.totalFees) : '—'}</td>
                  <td className="px-4 py-2 text-right text-ink-muted">{dayRiderResult ? formatUsd(dayRiderResult.full.totalCosts) : '—'}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
