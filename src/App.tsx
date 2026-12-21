import { useCallback, useEffect, useState } from 'react';
import { OctagonX, Play, Square } from 'lucide-react';
import type {
  ActiveStrategy,
  BacktestResult,
  ChartResponse,
  DashboardSnapshot,
  DayRiderBacktestResult,
  DayRiderSettings,
  StrategySettings,
  TelegramNotificationPrefs,
  TradingPair,
} from './types/trading';
import { DashboardView } from './components/DashboardView';
import { PerformanceView } from './components/PerformanceView';
import { SettingsView } from './components/SettingsView';
import { EmergencyStopModal, MainnetConfirmModal } from './components/Modals';

type PageTab = 'dashboard' | 'performance' | 'settings';

export default function App() {
  const [tab, setTab] = useState<PageTab>('dashboard');
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [selectedSymbol, setSelectedSymbol] = useState<TradingPair>('BTCUSDT');
  const [chartData, setChartData] = useState<ChartResponse | null>(null);
  const [chartLoading, setChartLoading] = useState(true);
  const [backtestResult, setBacktestResult] = useState<BacktestResult | null>(null);
  const [dayRiderBacktestResult, setDayRiderBacktestResult] = useState<DayRiderBacktestResult | null>(null);
  const [strategyError, setStrategyError] = useState<string | null>(null);
  const [switchingStrategy, setSwitchingStrategy] = useState(false);

  const [actionBusy, setActionBusy] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  const [emergencyBusy, setEmergencyBusy] = useState(false);
  const [mainnetOpen, setMainnetOpen] = useState(false);
  const [mainnetBusy, setMainnetBusy] = useState(false);
  const [mainnetError, setMainnetError] = useState<string | null>(null);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as DashboardSnapshot;
        setSnapshot(data);
      }
    } catch {
      // ignore transient poll failures
    }
  }, []);

  const fetchChart = useCallback(async (sym: TradingPair) => {
    setChartLoading(true);
    try {
      const res = await fetch(`/api/chart/${sym}`, { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as ChartResponse;
        setChartData(data);
      }
    } finally {
      setChartLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchState();
    const id = window.setInterval(() => {
      void fetchState();
    }, 5000);
    return () => window.clearInterval(id);
  }, [fetchState]);

  const activeStrategy = snapshot?.activeStrategy ?? 'trend_rider';

  useEffect(() => {
    void fetchChart(selectedSymbol);
    const id = window.setInterval(() => {
      void fetchChart(selectedSymbol);
    }, 30000);
    return () => window.clearInterval(id);
  }, [selectedSymbol, activeStrategy, fetchChart]);

  const handleToggleBot = async () => {
    if (!snapshot) return;
    setActionBusy(true);
    setBannerError(null);
    const endpoint = snapshot.status === 'running' ? '/api/bot/stop' : '/api/bot/start';
    try {
      const res = await fetch(endpoint, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setBannerError(data.error ?? 'Could not change bot state.');
      }
      await fetchState();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Network error.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleEmergencyStop = async () => {
    setEmergencyBusy(true);
    setBannerError(null);
    try {
      const res = await fetch('/api/bot/emergency-stop', { method: 'POST' });
      const data = await res.json();
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        setBannerError(data.errors.join(' '));
      }
      await fetchState();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Emergency stop failed.');
    } finally {
      setEmergencyBusy(false);
      setEmergencyOpen(false);
    }
  };

  const handleSaveSettings = async (next: StrategySettings): Promise<boolean> => {
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
      if (!res.ok) return false;
      await fetchState();
      await fetchChart(selectedSymbol);
      return true;
    } catch {
      return false;
    }
  };

  const handleSaveDayRiderSettings = async (next: DayRiderSettings): Promise<boolean> => {
    try {
      const res = await fetch('/api/day-rider/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
      if (!res.ok) return false;
      await fetchState();
      await fetchChart(selectedSymbol);
      return true;
    } catch {
      return false;
    }
  };

  const handleSwitchStrategy = async (target: ActiveStrategy): Promise<{ ok: boolean; error?: string }> => {
    setSwitchingStrategy(true);
    setStrategyError(null);
    try {
      const res = await fetch('/api/strategy/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ strategy: target }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        const msg = data.error ?? 'Could not switch strategy.';
        setStrategyError(msg);
        return { ok: false, error: msg };
      }
      await fetchState();
      await fetchChart(selectedSymbol);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error switching strategy.';
      setStrategyError(msg);
      return { ok: false, error: msg };
    } finally {
      setSwitchingStrategy(false);
    }
  };

  const handleSaveTelegramPrefs = async (next: Partial<TelegramNotificationPrefs>): Promise<boolean> => {
    try {
      const res = await fetch('/api/telegram/prefs', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(next),
      });
      if (!res.ok) return false;
      await fetchState();
      return true;
    } catch {
      return false;
    }
  };

  const handleSwitchMainnet = async (confirmationText: string) => {
    setMainnetBusy(true);
    setMainnetError(null);
    try {
      const res = await fetch('/api/env/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ env: 'mainnet', confirmationText }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMainnetError(data.error ?? 'Failed to switch to mainnet.');
      } else {
        setMainnetOpen(false);
        await fetchState();
      }
    } catch (err) {
      setMainnetError(err instanceof Error ? err.message : 'Network error.');
    } finally {
      setMainnetBusy(false);
    }
  };

  const handleSwitchDemo = async () => {
    await fetch('/api/env/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ env: 'demo' }),
    });
    await fetchState();
  };

  const env = snapshot?.env ?? 'demo';
  const isRunning = snapshot?.status === 'running';

  return (
    <div className="min-h-screen bg-canvas text-ink">
      {/* Persistent Top Header */}
      <header className="sticky top-0 z-30 border-b border-hairline bg-canvas/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="text-lg font-bold tracking-tight text-ink whitespace-nowrap">
              Trend Rider
            </span>
            <span
              data-testid="env-badge"
              className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold tracking-wide whitespace-nowrap ${
                env === 'mainnet'
                  ? 'bg-red-600 text-white'
                  : 'bg-amber-500 text-neutral-950'
              }`}
            >
              {env.toUpperCase()}
            </span>
            {snapshot && (
              <span
                data-testid="active-strategy-badge"
                className={`hidden sm:inline-block rounded border px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap ${
                  snapshot.activeStrategy === 'day_rider'
                    ? 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300'
                    : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                }`}
              >
                {snapshot.activeStrategyLabel}
              </span>
            )}
          </div>

          <nav className="flex items-center gap-1" aria-label="Primary navigation">
            {(
              [
                { id: 'dashboard', label: 'Dashboard' },
                { id: 'performance', label: 'Performance' },
                { id: 'settings', label: 'Settings' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`rounded-lg px-3.5 py-2 text-sm font-medium whitespace-nowrap transition-colors ${
                  tab === item.id
                    ? 'bg-surface-elevated text-ink'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={!snapshot || actionBusy}
              onClick={handleToggleBot}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold whitespace-nowrap transition-colors disabled:opacity-50 ${
                isRunning
                  ? 'border border-hairline-strong bg-surface-elevated text-ink hover:bg-[#1e2738]'
                  : 'bg-emerald-600 text-white hover:bg-emerald-500'
              }`}
            >
              {isRunning ? <Square className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {isRunning ? 'Stop Bot' : 'Start Bot'}
            </button>
            <button
              type="button"
              onClick={() => setEmergencyOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap transition-colors hover:bg-red-500"
            >
              <OctagonX className="h-3.5 w-3.5" />
              EMERGENCY STOP
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
        {bannerError && (
          <div
            role="alert"
            className="mb-5 flex items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
          >
            <span>{bannerError}</span>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="text-xs font-medium text-red-300 underline hover:text-white"
            >
              Dismiss
            </button>
          </div>
        )}

        {!snapshot ? (
          <div className="flex min-h-[360px] items-center justify-center rounded-xl border border-hairline bg-surface text-sm text-ink-muted">
            Connecting to Trend Rider backend...
          </div>
        ) : tab === 'dashboard' ? (
          <DashboardView
            snapshot={snapshot}
            chartData={chartData}
            chartLoading={chartLoading}
            selectedSymbol={selectedSymbol}
            switchingStrategy={switchingStrategy}
            strategyError={strategyError}
            onClearStrategyError={() => setStrategyError(null)}
            onSwitchStrategy={handleSwitchStrategy}
            onSelectSymbol={setSelectedSymbol}
            onGoToSettings={() => setTab('settings')}
          />
        ) : tab === 'performance' ? (
          <PerformanceView
            activeStrategy={snapshot.activeStrategy}
            settings={snapshot.settings}
            dayRiderSettings={snapshot.dayRiderSettings}
            result={backtestResult}
            onResult={setBacktestResult}
            dayRiderResult={dayRiderBacktestResult}
            onDayRiderResult={setDayRiderBacktestResult}
          />
        ) : (
          <SettingsView
            activeStrategy={snapshot.activeStrategy}
            env={snapshot.env}
            keysConfigured={snapshot.account.keysConfigured}
            settings={snapshot.settings}
            dayRiderSettings={snapshot.dayRiderSettings}
            hasOpenPositions={snapshot.positions.length > 0}
            switchingStrategy={switchingStrategy}
            strategyError={strategyError}
            onClearStrategyError={() => setStrategyError(null)}
            onSwitchStrategy={handleSwitchStrategy}
            wsConnected={snapshot.connection.wsConnected}
            timeDriftMs={snapshot.connection.timeDriftMs}
            telegramStatus={snapshot.telegram.status}
            telegramPrefs={snapshot.telegram.prefs}
            onSaveSettings={handleSaveSettings}
            onSaveDayRiderSettings={handleSaveDayRiderSettings}
            onSaveTelegramPrefs={handleSaveTelegramPrefs}
            onRequestMainnetSwitch={() => {
              setMainnetError(null);
              setMainnetOpen(true);
            }}
            onSwitchToDemo={handleSwitchDemo}
          />
        )}
      </main>

      <EmergencyStopModal
        open={emergencyOpen}
        busy={emergencyBusy}
        onCancel={() => setEmergencyOpen(false)}
        onConfirm={handleEmergencyStop}
      />

      <MainnetConfirmModal
        open={mainnetOpen}
        busy={mainnetBusy}
        error={mainnetError}
        onCancel={() => setMainnetOpen(false)}
        onConfirm={handleSwitchMainnet}
      />
    </div>
  );
}
