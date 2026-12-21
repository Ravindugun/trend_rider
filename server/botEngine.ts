import {
  SUPPORTED_PAIRS,
  getActiveStrategyLabel,
  type AccountSummary,
  type ActiveStrategy,
  type BacktestProgress,
  type BacktestResult,
  type BybitEnv,
  type Candle,
  type ChartOverlayPoint,
  type ChartResponse,
  type DashboardSnapshot,
  type DayRiderBacktestResult,
  type DayRiderMode,
  type DayRiderSettings,
  type DayRiderSignal,
  type InstrumentInfo,
  type OpenPosition,
  type PairSignal,
  type RateLimitEvent,
  type StrategySettings,
  type TelegramNotificationPrefs,
  type TestConnectionResponse,
  type Timeframe,
  type TradeRecord,
  type TradingPair,
} from '../src/types/trading';
import { BybitClient } from './bybitClient';
import { BybitPublicWs } from './bybitPublicWs';
import { BybitPrivateWs } from './bybitWs';
import { CandleCache } from './candleCache';
import { runBacktest } from './core/backtester';
import { countMissingClosedCandles, findMissingRanges } from './core/candleCacheUtils';
import {
  computeOpeningRangeForDay,
  evaluateDayRiderSignal,
  formatOrderLinkId,
  type DayRiderActivePosition,
} from './core/dayRider';
import { runDayRiderBacktest as runDayRiderBacktestCore } from './core/dayRiderBacktester';
import {
  calculateATR,
  calculateEMA,
  calculatePriorDonchian,
  calculateSessionVWAP,
  calculateSuperTrend,
} from './core/indicators';
import {
  RateLimitAlertGate,
  computeNextCandleCloseDelayMs,
} from './core/rateLimiter';
import {
  calculateOrderSize,
  checkConsecutiveLosses,
  checkDailyLossLimit,
  checkPositionSlot,
} from './core/riskManager';
import {
  evaluateSuperTrendSignal,
  evaluateTrendRiderSignal,
  filterClosedCandles,
  timeframeToMs,
  type ActivePositionContext,
} from './core/strategy';
import {
  escapeHtml,
  formatBotLifecycle,
  formatCostGuardSkip,
  formatDailySummary,
  formatHeartbeat,
  formatStopLossMoved,
  formatTradeClosed,
  formatTradeOpened,
  formatWarningOrError,
  prefixTitle,
} from './core/telegramFormat';
import { StateStore, createInitialDayRiderDailyStats } from './storage';
import { TelegramNotifier } from './telegramNotifier';

const TELEGRAM_SCHEDULER_MS = 60_000; // Check 00:00 UTC daily summary & 24h heartbeat
const HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DRIFT_CHECK_INTERVAL_MS = 30 * 60_000; // Check clock drift every 30 min (not every 30s)
const ACCOUNT_SAFETY_SYNC_MS = 5 * 60_000; // Gentle fallback sync every 5 min; WS pushes live updates
const PRIVATE_WS_DEBOUNCE_MS = 1_000;
const MAX_TIME_DRIFT_MS = 2_000; // 2 seconds max allowed drift
const INITIAL_ENTRY_CANDLES = 300;
const INITIAL_DAILY_CANDLES = 300;

/**
 * Central orchestrator for Trend Rider:
 * - Persists closed candles in CandleCache (`./data/candles-cache.json`)
 * - Streams live prices & candle closes via Bybit public WebSocket
 * - Schedules minimal REST boundary fetches (4H at 00/04/08/12/16/20 UTC + 5s, 1D once at 00 UTC + 5s)
 * - Routes ALL Bybit REST calls (public, private, and backtests) through one global rate limiter
 * - Throttles Telegram rate-limit alerts to max 1 per 30 minutes + 1 recovery message
 * - Evaluates ONLY closed candles on each boundary / confirmed WS close
 */
export class BotEngine {
  private store: StateStore;
  private cache: CandleCache;
  private client: BybitClient;
  private publicWs: BybitPublicWs;
  private ws: BybitPrivateWs;
  private telegram: TelegramNotifier;
  private rateLimitAlertGate = new RateLimitAlertGate(30 * 60_000);

  private entryBoundaryTimer: NodeJS.Timeout | null = null;
  private dailyBoundaryTimer: NodeJS.Timeout | null = null;
  private driftTimer: NodeJS.Timeout | null = null;
  private accountTimer: NodeJS.Timeout | null = null;
  private telegramTimer: NodeJS.Timeout | null = null;
  private privateSyncDebounceTimer: NodeJS.Timeout | null = null;
  private isStartupRunning = false;
  private isBoundarySyncRunning = false;

  // Live in-memory market & account snapshots
  private tickerPrices = new Map<TradingPair, number>();
  private instruments = new Map<TradingPair, InstrumentInfo>();
  private signals = new Map<TradingPair, PairSignal>();
  private dayRiderSignals = new Map<TradingPair, DayRiderSignal>();
  private positions: OpenPosition[] = [];
  private closedTrades: TradeRecord[] = [];

  private account: AccountSummary;
  private marketDataSource: 'bybit_public' | 'unavailable' = 'unavailable';
  private marketDataError: string | null = null;
  private lastCandleSyncAt: number | null = null;
  private timeDriftMs: number | null = null;
  private timeDriftWarning = false;
  private wsConnected = false;
  private wsLastMessageAt: number | null = null;
  private publicWsConnected = false;
  private publicWsLastMessageAt: number | null = null;
  private lastRateLimitLogAt = 0;

  private backtestProgress: BacktestProgress = {
    running: false,
    phase: 'idle',
    symbol: null,
    interval: null,
    completedSteps: 0,
    totalSteps: 0,
    pct: 0,
    message: '',
    startedAt: null,
    updatedAt: Date.now(),
  };

  constructor() {
    this.store = new StateStore();
    this.cache = new CandleCache();

    this.telegram = new TelegramNotifier({
      getEnv: () => this.store.state.env,
      getActiveStrategy: () => this.store.state.activeStrategy,
      getStrategyLabel: () => this.getStrategyLabel(),
      hasOpenPositions: () => this.hasOpenPositions(),
      switchStrategy: (target) => this.switchStrategy(target),
      getPrefs: () => this.store.state.telegramPrefs,
      getStatusMessage: () => this.buildTelegramStatusMessage(),
      getPositionsMessage: () => this.buildTelegramPositionsMessage(),
      getPnlMessage: () => this.buildTelegramPnlMessage(),
      pauseEntries: () => this.pauseNewEntriesFromTelegram(),
      resumeEntries: () => this.resumeNewEntriesFromTelegram(),
      emergencyStop: async () => {
        const res = await this.emergencyStop();
        return [
          prefixTitle(this.store.state.env, '🚨 EMERGENCY STOP COMPLETED', this.getStrategyLabel()),
          `Cancelled orders: ${res.cancelledOrders ? 'Yes' : 'No'}`,
          `Closed positions: ${res.closedPositions}`,
          res.errors.length > 0 ? `Notes: ${escapeHtml(res.errors.join('; '))}` : 'Bot is now STOPPED.',
        ].join('\n');
      },
      getLastSentAt: () => this.store.state.lastTelegramSentAt,
      onSentSuccess: (ts) => {
        this.store.state.lastTelegramSentAt = ts;
        this.store.save();
      },
      onLog: (level, message) => {
        this.store.addLog(level, message, 'SYSTEM');
      },
    });

    this.client = new BybitClient(
      this.store.state.env,
      (msg, symbol, isRateLimit) => {
        if (isRateLimit) {
          // Deduplicate rate-limit log noise; Telegram warning is handled by onRateLimit gate
          const now = Date.now();
          if (now - this.lastRateLimitLogAt > 15_000) {
            this.lastRateLimitLogAt = now;
            this.store.addLog('warn', msg, symbol ?? 'SYSTEM');
          }
          return;
        }
        this.store.addLog('error', msg, symbol ?? 'SYSTEM');
        this.telegram.enqueueEvent(
          'warningsErrors',
          formatWarningOrError({
            env: this.store.state.env,
            strategyLabel: this.getStrategyLabel(),
            severity: 'warn',
            title: symbol && symbol !== 'SYSTEM' ? `BYBIT ERROR (${symbol})` : 'BYBIT API ERROR',
            detail: msg,
          }),
        );
      },
      {
        onRateLimit: (event) => this.handleRateLimitEvent(event),
        onRecovered: () => this.handleRateLimitRecovered(),
      },
    );

    this.publicWs = new BybitPublicWs({
      onStatusChange: (connected) => {
        this.publicWsConnected = connected;
        if (connected) {
          this.publicWsLastMessageAt = Date.now();
        }
      },
      onReconnect: () => {
        void this.gapFillAfterReconnect();
      },
      onTicker: (symbol, lastPrice) => {
        this.publicWsLastMessageAt = Date.now();
        this.tickerPrices.set(symbol, lastPrice);
        const sig = this.signals.get(symbol);
        if (sig) sig.lastPrice = lastPrice;
        const drSig = this.dayRiderSignals.get(symbol);
        if (drSig) drSig.lastPrice = lastPrice;
      },
      onKline: (symbol, interval, candle) => {
        this.publicWsLastMessageAt = Date.now();
        const { justClosed } = this.cache.applyWsKline(symbol, interval, candle);
        if (candle.closed) {
          this.marketDataSource = 'bybit_public';
          this.lastCandleSyncAt = Date.now();
          if (justClosed) {
            const tfLabel = interval === 'D' ? '1D' : interval === '240' ? '4H' : interval === '60' ? '1H' : '15m';
            this.store.addLog('info', `Closed ${tfLabel} candle received via WebSocket.`, symbol);
            void this.evaluateActiveStrategy(this.store.state.botStatus === 'running');
          }
        }
      },
      onLog: (level, message) => {
        this.store.addLog(level, message, 'SYSTEM');
      },
    });

    this.ws = new BybitPrivateWs(this.store.state.env, {
      onStatusChange: (connected, reason) => {
        this.wsConnected = connected;
        this.wsLastMessageAt = this.ws.lastMessageAt;
        if (!connected && reason) {
          this.telegram.enqueueEvent(
            'warningsErrors',
            formatWarningOrError({
              env: this.store.state.env,
              strategyLabel: this.getStrategyLabel(),
              severity: 'warn',
              title: 'WEBSOCKET DISCONNECTED',
              detail: reason,
            }),
          );
          if (this.store.state.botStatus === 'running') {
            this.pauseBot(`Private WebSocket dropped: ${reason}`);
          }
        }
      },
      onReconnect: () => {
        this.telegram.enqueueEvent(
          'warningsErrors',
          formatWarningOrError({
            env: this.store.state.env,
            strategyLabel: this.getStrategyLabel(),
            severity: 'warn',
            title: 'WEBSOCKET RECONNECTED',
            detail: `Bybit ${this.store.state.env.toUpperCase()} private WebSocket reconnected and authenticated.`,
          }),
        );
        this.scheduleDebouncedPrivateSync();
      },
      onMessage: (topic, data) => {
        this.wsLastMessageAt = Date.now();
        if (topic === 'position' || topic === 'execution' || topic === 'order') {
          this.scheduleDebouncedPrivateSync();
          this.handleWsEvent(topic, data);
        }
      },
      onLog: (level, message) => {
        this.store.addLog(level, message, 'SYSTEM');
      },
    });

    this.account = {
      connected: false,
      keysConfigured: this.client.hasCredentials(),
      env: this.store.state.env,
      walletBalance: null,
      availableBalance: null,
      unrealizedPnl: null,
      realizedPnlToday: null,
      dailyStartingBalance: this.store.state.dailyStartingBalance,
      error: null,
      lastSyncedAt: null,
    };

    // Hydrate signals immediately from persisted cache on boot (zero REST calls)
    const activeTfs = this.getActiveIntervals();
    const hasCached = SUPPORTED_PAIRS.some((sym) => this.cache.getClosed(sym, activeTfs[0]).length > 0);
    if (hasCached) {
      this.marketDataSource = 'bybit_public';
      void this.evaluateActiveStrategy(false);
    }

    if (this.store.state.logs.length === 0) {
      this.store.addLog(
        'info',
        `Trend Rider initialized in ${this.store.state.env.toUpperCase()} mode. Evaluating closed candles only with WebSocket streaming and persistent cache.`,
      );
      if (!this.client.hasCredentials()) {
        this.store.addLog(
          'warn',
          'Bybit API keys are not set in server environment variables. Public market data and backtesting work; private trading is disabled until keys are added.',
        );
      }
    }
  }

  private getStrategyLabel(): string {
    return getActiveStrategyLabel(this.store.state.activeStrategy);
  }

  private getActiveIntervals(): [Timeframe, Timeframe] {
    if (this.store.state.activeStrategy === 'day_rider') {
      return ['15', '60'];
    }
    return [this.store.state.settings.entryTimeframe, this.store.state.settings.regimeTimeframe];
  }

  public hasOpenPositions(): boolean {
    return (
      this.positions.length > 0 ||
      Object.keys(this.store.state.trackedPositions).length > 0 ||
      Object.keys(this.store.state.dayRiderTrackedPositions).length > 0
    );
  }

  private handleRateLimitEvent(event: RateLimitEvent): void {
    const codeLabel = event.retCode !== null ? `retCode ${event.retCode}` : `HTTP ${event.statusCode ?? '?'}`;
    this.store.addLog(
      'warn',
      `Rate limit hit on ${event.endpoint} (${codeLabel}). All REST calls paused for ${event.pauseSeconds}s with exponential backoff.`,
      'SYSTEM',
    );
    if (this.rateLimitAlertGate.shouldSendWarning(event.timestamp)) {
      const resumeAt = new Date(event.timestamp + event.pauseSeconds * 1000).toISOString().slice(11, 19);
      this.telegram.enqueueEvent(
        'warningsErrors',
        formatWarningOrError({
          env: this.store.state.env,
          strategyLabel: this.getStrategyLabel(),
          severity: 'warn',
          title: 'BYBIT RATE LIMIT PAUSE',
          detail: `${event.endpoint} (${codeLabel}) hit rate limit. All Bybit REST calls paused for ${event.pauseSeconds}s (auto-retry around ${resumeAt} UTC). Further rate-limit alerts muted for 30m.`,
        }),
      );
    }
  }

  private handleRateLimitRecovered(): void {
    this.store.addLog('info', 'Bybit REST API recovered after rate-limit backoff.', 'SYSTEM');
    if (this.rateLimitAlertGate.shouldSendRecovery()) {
      this.telegram.enqueueEvent(
        'warningsErrors',
        formatWarningOrError({
          env: this.store.state.env,
          strategyLabel: this.getStrategyLabel(),
          severity: 'warn',
          title: 'BYBIT API RECOVERED',
          detail: 'Bybit REST requests are succeeding again. Normal rate-limited operation resumed.',
        }),
      );
    }
  }

  private scheduleDebouncedPrivateSync(): void {
    if (this.privateSyncDebounceTimer) return;
    this.privateSyncDebounceTimer = setTimeout(() => {
      this.privateSyncDebounceTimer = null;
      void this.syncPrivateAccount();
    }, PRIVATE_WS_DEBOUNCE_MS);
  }

  public startLoop(): void {
    if (this.telegramTimer) return;

    this.publicWs.start(this.getActiveIntervals());
    if (this.client.hasCredentials()) {
      this.ws.start(this.store.state.env);
    }
    this.telegram.startPolling();

    // Run one-time startup bootstrap (cache-first, only downloads missing history slowly)
    void this.runStartupBootstrap();

    // Smart boundary scheduling — NO 30-second REST polling loop!
    this.scheduleNextEntryBoundary();
    this.scheduleNextDailyBoundary();

    this.driftTimer = setInterval(() => {
      void this.checkClockDriftSafe();
    }, DRIFT_CHECK_INTERVAL_MS);

    this.accountTimer = setInterval(() => {
      if (this.client.hasCredentials()) {
        void this.syncPrivateAccount();
      }
      this.checkTimedPauseExpiry();
    }, ACCOUNT_SAFETY_SYNC_MS);

    this.telegramTimer = setInterval(() => {
      this.runTelegramScheduler();
    }, TELEGRAM_SCHEDULER_MS);
  }

  public stopLoop(): void {
    for (const t of [
      this.entryBoundaryTimer,
      this.dailyBoundaryTimer,
    ]) {
      if (t) clearTimeout(t);
    }
    this.entryBoundaryTimer = null;
    this.dailyBoundaryTimer = null;

    for (const i of [this.driftTimer, this.accountTimer, this.telegramTimer]) {
      if (i) clearInterval(i);
    }
    this.driftTimer = null;
    this.accountTimer = null;
    this.telegramTimer = null;

    if (this.privateSyncDebounceTimer) {
      clearTimeout(this.privateSyncDebounceTimer);
      this.privateSyncDebounceTimer = null;
    }

    this.telegram.stopPolling();
    this.publicWs.stop();
    this.ws.stop();
    this.cache.dispose();
  }

  private scheduleNextEntryBoundary(): void {
    if (this.entryBoundaryTimer) {
      clearTimeout(this.entryBoundaryTimer);
      this.entryBoundaryTimer = null;
    }
    const tf: Timeframe = this.store.state.activeStrategy === 'day_rider' ? '15' : this.store.state.settings.entryTimeframe;
    const { delayMs } = computeNextCandleCloseDelayMs(tf);
    this.entryBoundaryTimer = setTimeout(() => {
      this.entryBoundaryTimer = null;
      void this.runBoundarySync(tf, false).finally(() => {
        if (this.telegramTimer) {
          this.scheduleNextEntryBoundary();
        }
      });
    }, delayMs);
  }

  private scheduleNextDailyBoundary(): void {
    if (this.dailyBoundaryTimer) {
      clearTimeout(this.dailyBoundaryTimer);
      this.dailyBoundaryTimer = null;
    }
    const tf: Timeframe = this.store.state.activeStrategy === 'day_rider' ? '60' : 'D';
    const { delayMs } = computeNextCandleCloseDelayMs(tf);
    this.dailyBoundaryTimer = setTimeout(() => {
      this.dailyBoundaryTimer = null;
      void this.runBoundarySync(tf, tf === 'D').finally(() => {
        if (this.telegramTimer) {
          this.scheduleNextDailyBoundary();
        }
      });
    }, delayMs);
  }

  private async runStartupBootstrap(): Promise<void> {
    if (this.isStartupRunning) return;
    this.isStartupRunning = true;
    try {
      await this.checkClockDriftSafe();
      const isDayRider = this.store.state.activeStrategy === 'day_rider';
      const settings = this.store.state.settings;
      const now = Date.now();
      const todayUtc = new Date(now).toISOString().slice(0, 10);

      let anyOk = false;
      for (const symbol of SUPPORTED_PAIRS) {
        try {
          // Instrument info (cached 24h)
          const info = await this.client.getInstrumentInfo(symbol);
          this.instruments.set(symbol, info);

          if (isDayRider) {
            // Day Rider: 15m (300 candles for EMA20/ATR/RSI/VWAP/ORB) + 1H (260 candles for EMA200 gate)
            await this.ensureSeriesFresh(symbol, '15', 300, now);
            await this.ensureSeriesFresh(symbol, '60', 260, now);
            if (!this.tickerPrices.has(symbol)) {
              const last = this.cache.getClosed(symbol, '15').at(-1);
              if (last) this.tickerPrices.set(symbol, last.close);
            }
          } else {
            // Trend Rider: Entry timeframe + Daily regime
            await this.ensureSeriesFresh(symbol, settings.entryTimeframe, INITIAL_ENTRY_CANDLES, now);
            const cachedDaily = this.cache.getClosed(symbol, 'D');
            const missingDaily = countMissingClosedCandles(cachedDaily, 'D', now);
            if (
              cachedDaily.length < Math.min(220, INITIAL_DAILY_CANDLES) ||
              missingDaily > 0 ||
              this.cache.getLastDailyFetchDate() !== todayUtc
            ) {
              await this.ensureSeriesFresh(symbol, 'D', INITIAL_DAILY_CANDLES, now);
            } else {
              this.client.recordCacheHit();
            }
            if (!this.tickerPrices.has(symbol)) {
              const last = this.cache.getClosed(symbol, settings.entryTimeframe).at(-1);
              if (last) this.tickerPrices.set(symbol, last.close);
            }
          }
          anyOk = true;
        } catch (err) {
          this.marketDataError = err instanceof Error ? err.message : String(err);
        }
      }

      if (anyOk) {
        if (!isDayRider) this.cache.setLastDailyFetchDate(todayUtc);
        this.cache.flush();
        this.marketDataSource = 'bybit_public';
        this.marketDataError = null;
        this.lastCandleSyncAt = Date.now();
      }

      if (this.client.hasCredentials()) {
        await this.syncPrivateAccount();
      }

      this.checkTimedPauseExpiry();
      if (this.store.state.botStatus === 'running') {
        this.checkRiskCircuitBreakers();
      }
      await this.evaluateActiveStrategy(this.store.state.botStatus === 'running');
    } finally {
      this.isStartupRunning = false;
    }
  }

  /**
   * Ensures cached closed candles for `(symbol, interval)` are up to date using
   * minimal REST requests (0 when fresh, limit=2..3 when a candle just closed,
   * paginated 1000-candle chunks with 300ms delay ONLY on first-ever empty cache).
   */
  private async ensureSeriesFresh(
    symbol: TradingPair,
    interval: Timeframe,
    minCandlesNeeded: number,
    nowMs: number,
  ): Promise<void> {
    const tfMs = timeframeToMs(interval);
    const cached = this.cache.getClosed(symbol, interval);
    const missing = countMissingClosedCandles(cached, interval, nowMs);

    if (cached.length >= minCandlesNeeded && missing === 0) {
      this.client.recordCacheHit();
      return;
    }

    this.client.recordCacheMiss();
    if (cached.length < minCandlesNeeded) {
      const startTime = nowMs - (minCandlesNeeded + 20) * tfMs;
      const fetched = await this.client.getKlinesPaginated(symbol, interval, startTime, nowMs);
      this.cache.upsertCandles(symbol, interval, fetched, true);
      return;
    }

    // Already have deep history: only fetch the missing tail (min 2-3 candles, max 1000)
    const limit = Math.min(1000, Math.max(3, missing + 1));
    const tail = await this.client.getKlines({ symbol, interval, limit });
    this.cache.upsertCandles(symbol, interval, tail, false);
  }

  /** Triggered strictly at closed candle boundaries (4H + 5s, or 1D + 5s). Fetches only last 3 candles. */
  private async runBoundarySync(timeframe: Timeframe, isDailyJob: boolean): Promise<void> {
    if (this.isBoundarySyncRunning) return;
    this.isBoundarySyncRunning = true;
    try {
      const now = Date.now();
      const todayUtc = new Date(now).toISOString().slice(0, 10);
      let succeeded = 0;
      let lastErr: string | null = null;

      for (const symbol of SUPPORTED_PAIRS) {
        try {
          const cached = this.cache.getClosed(symbol, timeframe);
          const missing = countMissingClosedCandles(cached, timeframe, now);
          const limit = missing === 0 ? 2 : Math.min(1000, Math.max(3, missing + 1));
          if (missing === 0 && isDailyJob && this.cache.getLastDailyFetchDate() === todayUtc) {
            this.client.recordCacheHit();
            succeeded += 1;
            continue;
          }
          this.client.recordCacheMiss();
          const candles = await this.client.getKlines({ symbol, interval: timeframe, limit });
          this.cache.upsertCandles(symbol, timeframe, candles, false);
          succeeded += 1;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }

      if (succeeded > 0) {
        if (isDailyJob) {
          this.cache.setLastDailyFetchDate(todayUtc);
        }
        this.marketDataSource = 'bybit_public';
        this.marketDataError = null;
        this.lastCandleSyncAt = Date.now();
      } else if (lastErr) {
        this.marketDataError = lastErr;
      }

      this.checkTimedPauseExpiry();
      if (this.store.state.botStatus === 'running') {
        this.checkRiskCircuitBreakers();
      }
      await this.evaluateActiveStrategy(this.store.state.botStatus === 'running');
    } finally {
      this.isBoundarySyncRunning = false;
    }
  }

  /** Targeted REST gap-fill after public WebSocket reconnects from a disconnect. */
  private async gapFillAfterReconnect(): Promise<void> {
    const now = Date.now();
    const timeframes = Array.from(new Set<Timeframe>(this.getActiveIntervals()));

    let filled = 0;
    for (const symbol of SUPPORTED_PAIRS) {
      for (const tf of timeframes) {
        try {
          const cached = this.cache.getClosed(symbol, tf);
          const missing = countMissingClosedCandles(cached, tf, now);
          if (missing === 0) {
            this.client.recordCacheHit();
            continue;
          }
          this.client.recordCacheMiss();
          const limit = Math.min(1000, Math.max(3, missing + 1));
          const candles = await this.client.getKlines({ symbol, interval: tf, limit });
          this.cache.upsertCandles(symbol, tf, candles, false);
          filled += 1;
        } catch {
          // Backoff / logging already handled by BybitClient
        }
      }
    }

    if (filled > 0) {
      this.lastCandleSyncAt = Date.now();
      this.marketDataSource = 'bybit_public';
      this.store.addLog('info', `Gap-filled ${filled} candle series after public WebSocket reconnect.`);
      await this.evaluateActiveStrategy(this.store.state.botStatus === 'running');
    }
  }

  private async checkClockDriftSafe(): Promise<void> {
    try {
      const { driftMs } = await this.client.getServerTimeDriftMs();
      this.timeDriftMs = Math.round(driftMs);
      this.timeDriftWarning = driftMs > MAX_TIME_DRIFT_MS;
      if (this.timeDriftWarning && this.store.state.botStatus === 'running') {
        this.pauseBot(`Clock drift ${Math.round(driftMs)}ms exceeds 2000ms threshold.`);
      }
    } catch (err) {
      this.marketDataError = err instanceof Error ? err.message : String(err);
    }
  }

  private checkTimedPauseExpiry(): void {
    if (
      this.store.state.botStatus === 'paused' &&
      this.store.state.pausedUntil &&
      Date.now() >= this.store.state.pausedUntil
    ) {
      this.store.state.pausedUntil = null;
      this.store.state.pauseReason = null;
      this.store.state.consecutiveLosses = 0;
      this.store.state.botStatus = 'running';
      this.store.save();
      this.store.addLog('info', 'Consecutive-loss cooldown expired. Bot resumed automatically.');
    }
  }

  private checkRiskCircuitBreakers(): void {
    const dailyGuard = checkDailyLossLimit(
      this.store.state.dailyStartingBalance,
      this.account.realizedPnlToday,
      this.account.unrealizedPnl,
      this.store.state.settings.dailyLossLimitPct,
    );
    if (dailyGuard.pauseBot) {
      this.pauseBot(dailyGuard.reason);
    }

    const consecGuard = checkConsecutiveLosses(
      this.store.state.consecutiveLosses,
      this.store.state.settings.maxConsecutiveLosses,
      this.store.state.settings.consecutiveLossPauseHours,
    );
    if (consecGuard.pauseBot && this.store.state.botStatus === 'running') {
      this.pauseBot(consecGuard.reason, consecGuard.pauseHours);
    }
  }

  private runTelegramScheduler(): void {
    if (!this.telegram.isConfigured()) return;
    const now = Date.now();
    const todayUtc = new Date(now).toISOString().slice(0, 10);

    // 1. Daily summary at 00:00 UTC (once per UTC day)
    if (this.store.state.lastDailySummaryDate !== todayUtc) {
      if (this.store.state.lastDailySummaryDate === null) {
        this.store.state.lastDailySummaryDate = todayUtc;
        this.store.save();
      } else {
        this.store.state.lastDailySummaryDate = todayUtc;
        this.store.save();
        const prevDate = new Date(now - 60_000).toISOString().slice(0, 10);
        const startPrevDay = Date.parse(`${prevDate}T00:00:00.000Z`);
        const endPrevDay = Date.parse(`${todayUtc}T00:00:00.000Z`);
        const dayTrades = this.closedTrades.filter(
          (t) => t.timestamp >= startPrevDay && t.timestamp < endPrevDay,
        );
        const wins = dayTrades.filter((t) => t.pnl > 0).length;
        const losses = dayTrades.filter((t) => t.pnl < 0).length;
        const dailyPnl = dayTrades.reduce((acc, t) => acc + t.pnl, 0);
        this.telegram.enqueueEvent(
          'dailySummary',
          formatDailySummary({
            env: this.store.state.env,
            strategyLabel: this.getStrategyLabel(),
            dateUtc: prevDate,
            tradesToday: dayTrades.length,
            wins,
            losses,
            dailyPnl,
            balance: this.account.walletBalance,
            positions: this.positions,
          }),
        );
      }
    }

    // 2. Heartbeat if nothing sent for 24 hours
    const lastSent = this.store.state.lastTelegramSentAt;
    if (lastSent === null) {
      this.store.state.lastTelegramSentAt = now;
      this.store.save();
    } else if (now - lastSent >= HEARTBEAT_INTERVAL_MS) {
      this.telegram.enqueueEvent(
        'heartbeat',
        formatHeartbeat({
          env: this.store.state.env,
          strategyLabel: this.getStrategyLabel(),
          botStatus: this.store.state.botStatus,
          entriesPaused: this.store.state.entriesPaused,
          openPositionsCount: this.positions.length,
          balance: this.account.walletBalance,
        }),
      );
    }
  }

  public updateTelegramPrefs(partial: Partial<TelegramNotificationPrefs>): TelegramNotificationPrefs {
    const next: TelegramNotificationPrefs = {
      ...this.store.state.telegramPrefs,
      ...partial,
    };
    this.store.state.telegramPrefs = next;
    this.store.save();
    this.store.addLog('info', 'Telegram notification preferences updated.');
    return next;
  }

  public async sendTelegramTest(): Promise<{ ok: boolean; error?: string }> {
    return this.telegram.sendTestMessage();
  }

  private pauseNewEntriesFromTelegram(): string {
    this.store.state.entriesPaused = true;
    this.store.save();
    this.store.addLog('warn', 'New entries PAUSED via Telegram /pause. Existing positions keep trailing stops.');
    return formatBotLifecycle({
      env: this.store.state.env,
      strategyLabel: this.getStrategyLabel(),
      event: 'ENTRIES PAUSED',
      reason: 'Paused via Telegram /pause. Existing positions keep their stops and exits.',
    });
  }

  private resumeNewEntriesFromTelegram(): string {
    this.store.state.entriesPaused = false;
    this.store.save();
    this.store.addLog('info', 'New entries RESUMED via Telegram /resume.');
    return formatBotLifecycle({
      env: this.store.state.env,
      strategyLabel: this.getStrategyLabel(),
      event: 'ENTRIES RESUMED',
      reason: 'Resumed via Telegram /resume.',
    });
  }

  private buildTelegramStatusMessage(): string {
    const env = this.store.state.env;
    const stratLabel = this.getStrategyLabel();
    const bal = this.account.walletBalance !== null ? `$${this.account.walletBalance.toFixed(2)}` : '—';
    const statusText = this.store.state.entriesPaused
      ? `${this.store.state.botStatus.toUpperCase()} (new entries paused)`
      : this.store.state.botStatus.toUpperCase();
    const maxPos =
      this.store.state.activeStrategy === 'day_rider'
        ? this.store.state.dayRiderSettings.maxOpenTotal
        : this.store.state.settings.maxOpenPositions;
    return [
      prefixTitle(env, 'STATUS', stratLabel),
      `Strategy: <b>${escapeHtml(stratLabel)}</b>`,
      `Bot State: <b>${escapeHtml(statusText)}</b>`,
      `Balance: <code>${escapeHtml(bal)}</code>`,
      `Open Positions: <b>${this.positions.length}</b> / ${maxPos}`,
      this.store.state.pauseReason ? `Pause Reason: ${escapeHtml(this.store.state.pauseReason)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private buildTelegramPositionsMessage(): string {
    const env = this.store.state.env;
    const stratLabel = this.getStrategyLabel();
    if (this.positions.length === 0) {
      return [prefixTitle(env, 'OPEN POSITIONS', stratLabel), 'No open positions.'].join('\n');
    }
    const lines = [prefixTitle(env, 'OPEN POSITIONS', stratLabel)];
    for (const p of this.positions) {
      const side = p.side === 'Buy' ? 'LONG' : 'SHORT';
      const uPnl = `${p.unrealizedPnl >= 0 ? '+' : ''}$${p.unrealizedPnl.toFixed(2)}`;
      const stop = p.trailingStop ?? p.stopLoss;
      const modeTag = p.dayRiderMode ? ` [DR-${p.dayRiderMode}]` : p.strategyTag ? ` [${p.strategyTag}]` : '';
      lines.push(
        `<b>${escapeHtml(p.symbol)}</b>${modeTag} ${side} ${escapeHtml(p.size)}\nEntry <code>${p.entryPrice}</code> · Stop <code>${stop ?? '—'}</code> · uPnL <code>${uPnl}</code>`,
      );
    }
    return lines.join('\n');
  }

  private buildTelegramPnlMessage(): string {
    const env = this.store.state.env;
    const stratLabel = this.getStrategyLabel();
    const today = this.account.realizedPnlToday;
    const total = this.closedTrades.reduce((acc, t) => acc + t.pnl, 0);
    const fmt = (n: number | null) => (n === null ? '—' : `${n >= 0 ? '+' : ''}$${n.toFixed(2)}`);
    const uPnl = this.positions.reduce((acc, p) => acc + p.unrealizedPnl, 0);
    return [
      prefixTitle(env, 'PnL SUMMARY', stratLabel),
      `Today (Realized): <b>${escapeHtml(fmt(today))}</b>`,
      `Total (Recent ${this.closedTrades.length} trades): <b>${escapeHtml(fmt(total))}</b>`,
      `Unrealized (Open): <code>${escapeHtml(fmt(uPnl))}</code>`,
    ].join('\n');
  }

  private handleWsEvent(topic: string, data: unknown): void {
    if (topic === 'execution' && Array.isArray(data)) {
      for (const exec of data as Array<{ symbol?: string; side?: string; execPrice?: string; execQty?: string }>) {
        if (exec.symbol && exec.execPrice && exec.execQty) {
          this.store.addLog(
            'trade',
            `Execution: ${exec.symbol} ${exec.side} ${exec.execQty} @ ${exec.execPrice}`,
            exec.symbol as TradingPair,
          );
        }
      }
    }
  }

  public pauseBot(reason: string, pauseHours?: number): void {
    this.store.state.botStatus = 'paused';
    this.store.state.pauseReason = reason;
    this.store.state.pausedUntil = pauseHours ? Date.now() + pauseHours * 3_600_000 : null;
    this.store.save();
    this.store.addLog('warn', `Bot PAUSED — ${reason}`);
    this.telegram.enqueueEvent(
      'botLifecycle',
      formatBotLifecycle({ env: this.store.state.env, strategyLabel: this.getStrategyLabel(), event: 'PAUSED', reason }),
    );
    if (reason.toLowerCase().includes('daily loss limit')) {
      this.telegram.enqueueEvent(
        'warningsErrors',
        formatWarningOrError({
          env: this.store.state.env,
          strategyLabel: this.getStrategyLabel(),
          severity: 'critical',
          title: 'DAILY LOSS LIMIT REACHED',
          detail: reason,
        }),
      );
    }
  }

  public async startBot(): Promise<{ ok: boolean; error?: string }> {
    if (!this.client.hasCredentials()) {
      const msg = 'Cannot start live bot: BYBIT_API_KEY and BYBIT_API_SECRET are not configured on the server.';
      this.store.addLog('error', msg);
      return { ok: false, error: msg };
    }

    try {
      const { driftMs } = await this.client.getServerTimeDriftMs();
      this.timeDriftMs = Math.round(driftMs);
      this.timeDriftWarning = driftMs > MAX_TIME_DRIFT_MS;
      if (this.timeDriftWarning) {
        const msg = `Server time drift is ${Math.round(driftMs)}ms (exceeds 2000ms limit). Sync system clock before starting.`;
        this.pauseBot(msg);
        return { ok: false, error: msg };
      }
    } catch (err) {
      const msg = `Failed to verify Bybit server time: ${err instanceof Error ? err.message : String(err)}`;
      this.store.addLog('error', msg);
      return { ok: false, error: msg };
    }

    this.store.state.botStatus = 'running';
    this.store.state.entriesPaused = false;
    this.store.state.pauseReason = null;
    this.store.state.pausedUntil = null;
    this.store.save();
    const strategyDesc =
      this.store.state.activeStrategy === 'day_rider'
        ? `Day Rider (15m-1H, Mode ${this.store.state.dayRiderSettings.mode})`
        : this.store.state.settings.strategyMode === 'supertrend_1d'
          ? 'SuperTrend 1D'
          : 'Trend Rider 4H/1D';
    this.store.addLog('info', `Bot STARTED in ${this.store.state.env.toUpperCase()} mode (${strategyDesc}).`);
    this.telegram.enqueueEvent(
      'botLifecycle',
      formatBotLifecycle({
        env: this.store.state.env,
        strategyLabel: this.getStrategyLabel(),
        event: 'STARTED',
        reason: `Running ${strategyDesc}.`,
      }),
    );

    if (!this.wsConnected) {
      this.ws.start(this.store.state.env);
    }

    void this.syncPrivateAccount();
    await this.evaluateActiveStrategy(true);
    return { ok: true };
  }

  public stopBot(): void {
    this.store.state.botStatus = 'stopped';
    this.store.state.pauseReason = null;
    this.store.state.pausedUntil = null;
    this.store.save();
    this.store.addLog('info', 'Bot STOPPED manually.');
    this.telegram.enqueueEvent(
      'botLifecycle',
      formatBotLifecycle({ env: this.store.state.env, strategyLabel: this.getStrategyLabel(), event: 'STOPPED', reason: 'Stopped manually.' }),
    );
  }

  public async emergencyStop(): Promise<{ ok: boolean; cancelledOrders: boolean; closedPositions: number; errors: string[] }> {
    const errors: string[] = [];
    let cancelledOrders = false;
    let closedPositions = 0;

    this.store.state.botStatus = 'stopped';
    this.store.state.pauseReason = 'Emergency Stop triggered manually';
    this.store.state.pausedUntil = null;
    this.store.state.pendingLimitOrders = {};
    this.store.save();
    this.store.addLog('error', 'EMERGENCY STOP triggered — disabling bot, cancelling all orders, and closing all positions.');
    this.telegram.enqueueEvent(
      'warningsErrors',
      formatWarningOrError({
        env: this.store.state.env,
        strategyLabel: this.getStrategyLabel(),
        severity: 'critical',
        title: 'EMERGENCY STOP TRIGGERED',
        detail: 'Cancelling all active orders, closing all open positions, and disabling the bot.',
      }),
    );

    if (!this.client.hasCredentials()) {
      return {
        ok: true,
        cancelledOrders: false,
        closedPositions: 0,
        errors: ['Bot disabled. No Bybit API keys configured so no exchange orders/positions were touched.'],
      };
    }

    try {
      await this.client.cancelAllOrders();
      cancelledOrders = true;
      this.store.addLog('warn', 'Emergency Stop: cancelled all open orders.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Cancel all orders failed: ${msg}`);
    }

    try {
      const open = await this.client.getPositions();
      for (const pos of open) {
        try {
          const info = await this.client.getInstrumentInfo(pos.symbol);
          await this.client.closePositionMarket(pos, info);
          closedPositions += 1;
          const tr = this.store.state.trackedPositions[pos.symbol];
          const dr = this.store.state.dayRiderTrackedPositions[pos.symbol];
          const durationMs = dr ? Date.now() - dr.openedAt : tr ? Date.now() - tr.openedAt : 0;
          const notional = pos.entryPrice * pos.size;
          const pnlPct = notional > 0 ? (pos.unrealizedPnl / notional) * 100 : 0;
          const rMult = dr && dr.riskUsd > 0 ? pos.unrealizedPnl / dr.riskUsd : null;
          delete this.store.state.trackedPositions[pos.symbol];
          delete this.store.state.dayRiderTrackedPositions[pos.symbol];
          this.store.addLog('warn', `Emergency Stop: closed ${pos.symbol} ${pos.side} ${pos.size}.`, pos.symbol);
          this.telegram.enqueueEvent(
            'tradeClosed',
            formatTradeClosed({
              env: this.store.state.env,
              strategyLabel: this.getStrategyLabel(),
              mode: dr?.mode,
              symbol: pos.symbol,
              side: pos.side,
              entryPrice: pos.entryPrice,
              exitPrice: pos.markPrice,
              qty: pos.size,
              pnlUsd: pos.unrealizedPnl,
              pnlPct,
              rMultiple: rMult,
              durationMs,
              exitReason: 'emergency',
              newBalance: this.account.walletBalance,
            }),
          );
        } catch (err) {
          errors.push(`Failed closing ${pos.symbol}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      this.store.save();
    } catch (err) {
      errors.push(`Failed fetching positions: ${err instanceof Error ? err.message : String(err)}`);
    }

    void this.syncPrivateAccount();
    return { ok: errors.length === 0, cancelledOrders, closedPositions, errors };
  }

  public async testConnection(): Promise<TestConnectionResponse> {
    const env = this.store.state.env;
    if (!this.client.hasCredentials()) {
      return {
        ok: false,
        env,
        error: 'BYBIT_API_KEY and BYBIT_API_SECRET are not set in server environment variables.',
      };
    }

    try {
      const { driftMs } = await this.client.getServerTimeDriftMs();
      this.timeDriftMs = Math.round(driftMs);
      this.timeDriftWarning = driftMs > MAX_TIME_DRIFT_MS;

      const bal = await this.client.getWalletBalance();
      this.account = {
        ...this.account,
        connected: true,
        keysConfigured: true,
        env,
        walletBalance: bal.walletBalance,
        availableBalance: bal.availableBalance,
        unrealizedPnl: bal.unrealizedPnl,
        error: null,
        lastSyncedAt: Date.now(),
      };
      this.store.addLog(
        'info',
        `Connection test succeeded (${env.toUpperCase()}). Wallet balance: ${bal.walletBalance.toFixed(2)} USDT, clock drift: ${Math.round(driftMs)}ms.`,
      );
      return {
        ok: true,
        env,
        walletBalance: bal.walletBalance,
        availableBalance: bal.availableBalance,
        timeDriftMs: Math.round(driftMs),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.account.connected = false;
      this.account.error = msg;
      this.store.addLog('error', `Connection test failed (${env.toUpperCase()}): ${msg}`);
      return { ok: false, env, error: msg };
    }
  }

  /**
   * Switches the active strategy between Trend Rider (4H-1D) and Day Rider (15m-1H).
   * Strictly blocked whenever any position is open so the two strategies never collide.
   */
  public switchStrategy(target: ActiveStrategy): { ok: boolean; error?: string; activeStrategy: ActiveStrategy; label: string } {
    if (this.hasOpenPositions()) {
      const msg = 'Cannot switch strategies while a position is open. Close all open positions first.';
      this.store.addLog('warn', msg, 'SYSTEM');
      return {
        ok: false,
        error: msg,
        activeStrategy: this.store.state.activeStrategy,
        label: this.getStrategyLabel(),
      };
    }

    if (this.store.state.activeStrategy === target) {
      return {
        ok: true,
        activeStrategy: target,
        label: getActiveStrategyLabel(target),
      };
    }

    this.store.state.activeStrategy = target;
    this.store.state.pendingLimitOrders = {};
    this.store.save();

    const label = getActiveStrategyLabel(target);
    this.store.addLog('info', `Strategy switched to ${label}. Subscriptions and schedule updated.`, 'SYSTEM');
    this.telegram.enqueueEvent(
      'botLifecycle',
      formatBotLifecycle({
        env: this.store.state.env,
        strategyLabel: label,
        event: 'STRATEGY SWITCHED',
        reason: `Active strategy is now ${label}.`,
      }),
    );

    this.publicWs.updateIntervals(this.getActiveIntervals());
    this.scheduleNextEntryBoundary();
    this.scheduleNextDailyBoundary();

    // Immediately hydrate signals from cache if available, and kick off bootstrap for missing history
    void this.evaluateActiveStrategy(false);
    void this.runStartupBootstrap();

    return { ok: true, activeStrategy: target, label };
  }

  public updateSettings(partial: Partial<StrategySettings>): StrategySettings {
    const prev = this.store.state.settings;
    const next: StrategySettings = {
      ...prev,
      ...partial,
      enabledPairs: {
        ...prev.enabledPairs,
        ...(partial.enabledPairs ?? {}),
      },
    };
    this.store.state.settings = next;
    this.store.save();

    if (
      this.store.state.activeStrategy === 'trend_rider' &&
      (prev.entryTimeframe !== next.entryTimeframe || prev.regimeTimeframe !== next.regimeTimeframe)
    ) {
      this.publicWs.updateIntervals(this.getActiveIntervals());
      this.scheduleNextEntryBoundary();
      void this.runStartupBootstrap();
    }

    this.store.addLog(
      'info',
      `Trend Rider settings saved: ${next.strategyMode === 'trend_rider' ? 'Trend Rider (4H/1D)' : 'SuperTrend (1D)'}, Donchian ${next.donchianEntryLength}/${next.donchianExitLength}, ATR ${next.atrPeriod}×${next.atrMultiplier}, EMA ${next.emaRegimeLength}, ADX>${next.adxThreshold}, Risk ${next.riskPerTradePct}%.`,
    );
    if (this.store.state.activeStrategy === 'trend_rider') {
      void this.evaluateAllSignals(false);
    }
    return next;
  }

  public updateDayRiderSettings(partial: Partial<DayRiderSettings>): DayRiderSettings {
    const prev = this.store.state.dayRiderSettings;
    const next: DayRiderSettings = {
      ...prev,
      ...partial,
      enabledPairs: {
        ...prev.enabledPairs,
        ...(partial.enabledPairs ?? {}),
      },
    };
    this.store.state.dayRiderSettings = next;
    this.store.save();
    this.store.addLog(
      'info',
      `Day Rider settings saved: Mode ${next.mode}, Session ${next.sessionStartHourUtc}:00–${next.sessionEndHourUtc}:00 UTC, ORB ${next.openingRangeStartHourUtc}:${String(next.openingRangeStartMinuteUtc).padStart(2, '0')} UTC, Risk ${next.riskPerTradePct}%, Max ${next.maxTradesPerDay}/day.`,
    );
    if (this.store.state.activeStrategy === 'day_rider') {
      void this.evaluateDayRiderAllSignals(false);
    }
    return next;
  }

  public switchEnvironment(targetEnv: BybitEnv, confirmationText?: string): { ok: boolean; error?: string; env: BybitEnv } {
    if (targetEnv === 'mainnet' && confirmationText !== 'I UNDERSTAND THE RISK') {
      return {
        ok: false,
        env: this.store.state.env,
        error: 'To switch to MAINNET, you must type "I UNDERSTAND THE RISK" exactly.',
      };
    }
    if (this.store.state.env === targetEnv) {
      return { ok: true, env: targetEnv };
    }

    this.store.state.botStatus = 'stopped';
    this.store.state.pauseReason = null;
    this.store.state.pausedUntil = null;
    this.store.state.env = targetEnv;
    this.store.state.trackedPositions = {};
    this.store.state.dayRiderTrackedPositions = {};
    this.store.state.pendingLimitOrders = {};
    this.store.state.cooldowns = {};
    this.store.state.dailyStartingBalance = null;
    this.store.state.dailyBaselineDate = null;
    this.store.state.dayRiderDailyStats = createInitialDayRiderDailyStats();
    this.store.save();

    this.client.setEnv(targetEnv);
    this.account.env = targetEnv;
    this.account.connected = false;
    this.account.walletBalance = null;
    this.account.availableBalance = null;
    this.account.unrealizedPnl = null;
    this.account.realizedPnlToday = null;
    this.positions = [];
    this.closedTrades = [];

    if (this.client.hasCredentials()) {
      this.ws.start(targetEnv);
    } else {
      this.ws.stop();
    }

    this.store.addLog(
      targetEnv === 'mainnet' ? 'warn' : 'info',
      `Environment switched to ${targetEnv.toUpperCase()}. Bot stopped for safety. Please test connection before starting.`,
    );
    void this.syncPrivateAccount();
    return { ok: true, env: targetEnv };
  }

  private async syncPrivateAccount(): Promise<void> {
    if (!this.client.hasCredentials()) return;
    try {
      const [bal, openPos, closed] = await Promise.all([
        this.client.getWalletBalance(),
        this.client.getPositions(),
        this.client.getClosedPnl(50),
      ]);

      const todayUtc = new Date().toISOString().slice(0, 10);
      if (this.store.state.dailyBaselineDate !== todayUtc || !this.store.state.dailyStartingBalance) {
        this.store.state.dailyBaselineDate = todayUtc;
        this.store.state.dailyStartingBalance = bal.walletBalance;
        this.store.save();
      }

      const startOfDayUtc = Date.parse(`${todayUtc}T00:00:00.000Z`);
      const realizedPnlToday = closed
        .filter((t) => t.timestamp >= startOfDayUtc)
        .reduce((acc, t) => acc + t.pnl, 0);

      let streak = 0;
      for (const t of closed) {
        if (t.pnl < 0) streak += 1;
        else break;
      }
      this.store.state.consecutiveLosses = streak;

      const tracked = this.store.state.trackedPositions;
      const drTracked = this.store.state.dayRiderTrackedPositions;
      const pendingLimits = this.store.state.pendingLimitOrders;
      const openSymbols = new Set<string>();
      this.ensureDayRiderDailyStats(bal.walletBalance);

      // Promote any filled PostOnly Day Rider limit orders into tracked positions immediately
      for (const p of openPos) {
        const pending = pendingLimits[p.symbol];
        if (pending && !drTracked[p.symbol]) {
          const drSettings = this.store.state.dayRiderSettings;
          const entryPx = p.entryPrice > 0 ? p.entryPrice : pending.price;
          const stopDist = Math.abs(entryPx - pending.stopLoss);
          drTracked[p.symbol] = {
            symbol: p.symbol,
            side: pending.side,
            mode: pending.mode,
            entryPrice: entryPx,
            initialStop: pending.stopLoss,
            trailingStop: pending.stopLoss,
            stopDistance: stopDist,
            initialQty: p.size,
            remainingQty: p.size,
            riskUsd: pending.riskUsd,
            highestHighSinceEntry: entryPx,
            lowestLowSinceEntry: entryPx,
            openedAt: pending.createdAt,
            lastUpdatedCandleTime: pending.createdCandleTime,
            partialTpDone: false,
            targetPrice:
              pending.side === 'Buy'
                ? entryPx + drSettings.hardTargetR * stopDist
                : entryPx - drSettings.hardTargetR * stopDist,
            orderLinkId: pending.orderLinkId,
          };
          const stats = this.store.state.dayRiderDailyStats;
          stats.tradesToday += 1;
          if (pending.mode === 'B') {
            if (pending.side === 'Buy') stats.orbTakenLong[p.symbol] = true;
            else stats.orbTakenShort[p.symbol] = true;
          }
          delete pendingLimits[p.symbol];
          this.updateDayRiderLockState(bal.walletBalance);
          this.store.addLog(
            'trade',
            `${p.symbol} [DR-${pending.mode}]: PostOnly LIMIT filled @ ${entryPx} (stop ${pending.stopLoss}).`,
            p.symbol,
          );
        }
      }

      this.positions = openPos.map((p) => {
        openSymbols.add(p.symbol);
        const tr = tracked[p.symbol];
        const dr = drTracked[p.symbol];
        return {
          ...p,
          trailingStop: dr?.trailingStop ?? tr?.trailingStop ?? p.stopLoss,
          strategyTag: dr ? (dr.mode === 'B' ? 'DR-B' : 'DR-A') : tr ? 'TR' : undefined,
          dayRiderMode: dr?.mode,
          partialTpDone: dr?.partialTpDone,
          targetPrice: dr?.targetPrice ?? null,
        };
      });

      // Reconcile closed Trend Rider positions
      const entryTf = this.store.state.settings.entryTimeframe;
      for (const sym of Object.keys(tracked)) {
        if (!openSymbols.has(sym)) {
          const old = tracked[sym];
          const lastClosed = this.cache.getClosed(sym as TradingPair, entryTf).at(-1);
          const matchClose = closed.find((t) => t.symbol === sym);
          if (matchClose) {
            const notional = matchClose.entryPrice * matchClose.size;
            const pnlPct = notional > 0 ? (matchClose.pnl / notional) * 100 : 0;
            const isTrailProfit =
              (old.side === 'Buy' && old.trailingStop > old.entryPrice) ||
              (old.side === 'Sell' && old.trailingStop < old.entryPrice);
            this.telegram.enqueueEvent(
              'tradeClosed',
              formatTradeClosed({
                env: this.store.state.env,
                strategyLabel: getActiveStrategyLabel('trend_rider'),
                symbol: sym,
                side: old.side,
                entryPrice: matchClose.entryPrice,
                exitPrice: matchClose.exitPrice,
                qty: matchClose.size,
                pnlUsd: matchClose.pnl,
                pnlPct,
                durationMs: Date.now() - old.openedAt,
                exitReason: isTrailProfit ? 'trailing stop' : 'initial stop',
                newBalance: bal.walletBalance,
              }),
            );
          }
          this.store.state.cooldowns[sym] = {
            side: old.side,
            stoppedAtCandleTime: lastClosed?.timestamp ?? Date.now(),
            candlesSinceStop: 0,
          };
          delete tracked[sym];
          this.store.addLog(
            'info',
            `${sym}: position closed on exchange. Cooldown active (${this.store.state.settings.stopOutCooldownCandles} closed candles) before re-entering ${old.side === 'Buy' ? 'long' : 'short'}.`,
            sym as TradingPair,
          );
        }
      }

      // Reconcile closed Day Rider positions
      for (const sym of Object.keys(drTracked)) {
        if (!openSymbols.has(sym)) {
          const old = drTracked[sym];
          const matchClose = closed.find((t) => t.symbol === sym);
          const pnlUsd = matchClose?.pnl ?? 0;
          const rMult = old.riskUsd > 0 ? pnlUsd / old.riskUsd : null;
          const stats = this.store.state.dayRiderDailyStats;
          stats.realizedPnlToday += pnlUsd;
          if (pnlUsd < 0) stats.consecutiveLossesToday += 1;
          else stats.consecutiveLossesToday = 0;
          this.updateDayRiderLockState(bal.walletBalance);

          if (matchClose) {
            const notional = matchClose.entryPrice * matchClose.size;
            const pnlPct = notional > 0 ? (pnlUsd / notional) * 100 : 0;
            const exitReason = old.partialTpDone
              ? Math.abs(old.trailingStop - old.entryPrice) <= old.stopDistance * 0.05
                ? 'break-even stop'
                : 'trailing stop'
              : 'initial stop';
            this.telegram.enqueueEvent(
              'tradeClosed',
              formatTradeClosed({
                env: this.store.state.env,
                strategyLabel: getActiveStrategyLabel('day_rider'),
                mode: old.mode,
                symbol: sym,
                side: old.side,
                entryPrice: matchClose.entryPrice,
                exitPrice: matchClose.exitPrice,
                qty: matchClose.size,
                pnlUsd,
                pnlPct,
                rMultiple: rMult,
                durationMs: Date.now() - old.openedAt,
                exitReason,
                newBalance: bal.walletBalance,
              }),
            );
          }
          delete drTracked[sym];
          this.store.addLog(
            'info',
            `${sym} [DR-${old.mode}]: position closed on exchange (${rMult !== null ? `${rMult >= 0 ? '+' : ''}${rMult.toFixed(2)}R` : 'stopped'}).`,
            sym as TradingPair,
          );
        }
      }
      this.store.save();

      this.closedTrades = closed;
      this.account = {
        connected: true,
        keysConfigured: true,
        env: this.store.state.env,
        walletBalance: bal.walletBalance,
        availableBalance: bal.availableBalance,
        unrealizedPnl: bal.unrealizedPnl,
        realizedPnlToday,
        dailyStartingBalance: this.store.state.dailyStartingBalance,
        error: null,
        lastSyncedAt: Date.now(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.account.connected = false;
      this.account.error = msg;
      if (this.store.state.botStatus === 'running' && !this.client.isRateLimitBackedOff()) {
        this.pauseBot(`Account sync failed: ${msg}`);
      }
    }
  }

  private ensureDayRiderDailyStats(balance: number | null): void {
    const todayUtc = new Date().toISOString().slice(0, 10);
    const stats = this.store.state.dayRiderDailyStats;
    if (stats.dateUtc !== todayUtc) {
      this.store.state.dayRiderDailyStats = {
        ...createInitialDayRiderDailyStats(),
        dateUtc: todayUtc,
        dailyStartingBalance: balance,
      };
      this.store.save();
    } else if (stats.dailyStartingBalance === null && balance !== null && balance > 0) {
      stats.dailyStartingBalance = balance;
      this.store.save();
    }
    this.updateDayRiderLockState(balance);
  }

  private updateDayRiderLockState(balance: number | null): void {
    const dr = this.store.state.dayRiderSettings;
    const stats = this.store.state.dayRiderDailyStats;
    const startBal = stats.dailyStartingBalance ?? balance;
    const uPnl = this.positions.reduce((acc, p) => acc + p.unrealizedPnl, 0);
    const totalDayPnl = stats.realizedPnlToday + uPnl;
    stats.dailyLossUsedPct =
      startBal && startBal > 0 && totalDayPnl < 0 ? Math.min(100, (Math.abs(totalDayPnl) / startBal) * 100) : 0;

    if (stats.dailyLossUsedPct >= dr.dailyLossLimitPct) {
      stats.lockedForDay = true;
      stats.lockReason = `Daily loss limit reached (${stats.dailyLossUsedPct.toFixed(2)}% / ${dr.dailyLossLimitPct}%)`;
    } else if (stats.consecutiveLossesToday >= dr.maxConsecutiveLosses) {
      stats.lockedForDay = true;
      stats.lockReason = `Stopped for day after ${stats.consecutiveLossesToday} consecutive losses`;
    } else if (stats.tradesToday >= dr.maxTradesPerDay) {
      stats.lockedForDay = true;
      stats.lockReason = `Max daily trades reached (${stats.tradesToday} / ${dr.maxTradesPerDay})`;
    } else {
      stats.lockedForDay = false;
      stats.lockReason = null;
    }
  }

  private async evaluateActiveStrategy(executeTrades: boolean): Promise<void> {
    if (this.store.state.activeStrategy === 'day_rider') {
      await this.evaluateDayRiderAllSignals(executeTrades);
    } else {
      await this.evaluateAllSignals(executeTrades);
    }
  }

  private async evaluateDayRiderAllSignals(executeTrades: boolean): Promise<void> {
    const dr = this.store.state.dayRiderSettings;
    this.ensureDayRiderDailyStats(this.account.walletBalance);
    const stats = this.store.state.dayRiderDailyStats;

    for (const symbol of SUPPORTED_PAIRS) {
      const c15 = this.cache.getWithForming(symbol, '15');
      const c1h = this.cache.getWithForming(symbol, '60');
      const closed15 = filterClosedCandles(c15);
      const lastClosed = closed15.at(-1);
      const lastPrice = this.tickerPrices.get(symbol) ?? lastClosed?.close ?? null;
      const prevEvalTs = this.store.state.lastDayRiderEvaluatedCandleTime[symbol];
      const isNewClosed = Boolean(lastClosed && prevEvalTs !== undefined && lastClosed.timestamp > prevEvalTs);

      const openPos = this.positions.find((p) => p.symbol === symbol);
      const tracked = this.store.state.dayRiderTrackedPositions[symbol];
      const pending = this.store.state.pendingLimitOrders[symbol];

      const activeCtx: DayRiderActivePosition | null = openPos && tracked
        ? {
            side: openPos.side,
            mode: tracked.mode,
            entryPrice: tracked.entryPrice,
            initialStop: tracked.initialStop,
            currentStop: tracked.trailingStop,
            stopDistance: tracked.stopDistance,
            highestHighSinceEntry: tracked.highestHighSinceEntry,
            lowestLowSinceEntry: tracked.lowestLowSinceEntry,
            openedAt: tracked.openedAt,
            partialTpDone: tracked.partialTpDone,
          }
        : null;

      const evalRes = evaluateDayRiderSignal({
        symbol,
        enabled: dr.enabledPairs[symbol],
        candles15m: c15,
        candles1h: c1h,
        settings: dr,
        lastPrice,
        activePosition: activeCtx,
        orbTakenLongToday: Boolean(stats.orbTakenLong[symbol]),
        orbTakenShortToday: Boolean(stats.orbTakenShort[symbol]),
        lockedForDay: stats.lockedForDay,
        lockReason: stats.lockReason,
        pendingLimitOrder: pending
          ? {
              orderId: pending.orderId,
              side: pending.side,
              price: pending.price,
              mode: pending.mode,
              candlesWaited: pending.candlesWaited,
            }
          : null,
      });

      this.dayRiderSignals.set(symbol, evalRes.signal);

      if (!lastClosed || prevEvalTs === lastClosed.timestamp) continue;

      this.store.state.lastDayRiderEvaluatedCandleTime[symbol] = lastClosed.timestamp;
      this.store.save();

      if (prevEvalTs !== undefined || this.store.state.logs.length < 10) {
        this.store.addLog(
          evalRes.signal.action.startsWith('enter') || evalRes.signal.action.startsWith('exit')
            ? 'trade'
            : evalRes.costGuardBlocked
              ? 'warn'
              : 'info',
          evalRes.signal.reason,
          symbol,
        );
      }

      if (evalRes.costGuardBlocked && evalRes.costGuardReason && evalRes.mode) {
        this.telegram.enqueueEvent(
          'warningsErrors',
          formatCostGuardSkip({
            env: this.store.state.env,
            strategyLabel: getActiveStrategyLabel('day_rider'),
            mode: evalRes.mode,
            symbol,
            side: evalRes.signal.trendGate === 'short' ? 'Sell' : 'Buy',
            reason: evalRes.costGuardReason,
          }),
        );
      }

      if (!executeTrades || !this.client.hasCredentials()) continue;
      const instrument = this.instruments.get(symbol);
      if (!instrument) continue;

      // Promote pending limit record if position filled since last sync
      if (openPos && pending) {
        if (!this.store.state.dayRiderTrackedPositions[symbol]) {
          const entryPx = openPos.entryPrice > 0 ? openPos.entryPrice : pending.price;
          const stopDist = Math.abs(entryPx - pending.stopLoss);
          this.store.state.dayRiderTrackedPositions[symbol] = {
            symbol,
            side: pending.side,
            mode: pending.mode,
            entryPrice: entryPx,
            initialStop: pending.stopLoss,
            trailingStop: pending.stopLoss,
            stopDistance: stopDist,
            initialQty: openPos.size,
            remainingQty: openPos.size,
            riskUsd: pending.riskUsd,
            highestHighSinceEntry: entryPx,
            lowestLowSinceEntry: entryPx,
            openedAt: pending.createdAt,
            lastUpdatedCandleTime: pending.createdCandleTime,
            partialTpDone: false,
            targetPrice:
              pending.side === 'Buy'
                ? entryPx + dr.hardTargetR * stopDist
                : entryPx - dr.hardTargetR * stopDist,
            orderLinkId: pending.orderLinkId,
          };
          stats.tradesToday += 1;
          if (pending.mode === 'B') {
            if (pending.side === 'Buy') stats.orbTakenLong[symbol] = true;
            else stats.orbTakenShort[symbol] = true;
          }
          this.updateDayRiderLockState(this.account.walletBalance);
        }
        delete this.store.state.pendingLimitOrders[symbol];
        this.store.save();
      }

      // Check pending PostOnly limit entry timeout -> fallback to Market
      if (!openPos && pending && isNewClosed) {
        pending.candlesWaited += 1;
        if (pending.candlesWaited >= dr.limitFallbackCandles) {
          try {
            await this.client.cancelOrder(symbol, pending.orderId).catch(() => undefined);
            const fallbackLinkId = formatOrderLinkId('day_rider', pending.mode);
            const { orderId } = await this.client.createMarketOrderWithStop({
              symbol,
              side: pending.side,
              qty: pending.qty,
              stopLoss: pending.stopLoss,
              instrument,
              orderLinkId: fallbackLinkId,
            });
            const entryPx = lastPrice ?? lastClosed.close;
            const stopDist = Math.abs(entryPx - pending.stopLoss);
            this.store.state.dayRiderTrackedPositions[symbol] = {
              symbol,
              side: pending.side,
              mode: pending.mode,
              entryPrice: entryPx,
              initialStop: pending.stopLoss,
              trailingStop: pending.stopLoss,
              stopDistance: stopDist,
              initialQty: pending.qty,
              remainingQty: pending.qty,
              riskUsd: pending.riskUsd,
              highestHighSinceEntry: lastClosed.high,
              lowestLowSinceEntry: lastClosed.low,
              openedAt: Date.now(),
              lastUpdatedCandleTime: lastClosed.timestamp,
              partialTpDone: false,
              targetPrice:
                pending.side === 'Buy'
                  ? entryPx + dr.hardTargetR * stopDist
                  : entryPx - dr.hardTargetR * stopDist,
              orderLinkId: fallbackLinkId,
            };
            delete this.store.state.pendingLimitOrders[symbol];
            stats.tradesToday += 1;
            if (pending.mode === 'B') {
              if (pending.side === 'Buy') stats.orbTakenLong[symbol] = true;
              else stats.orbTakenShort[symbol] = true;
            }
            this.updateDayRiderLockState(this.account.walletBalance);
            this.store.save();
            this.store.addLog('trade', `${symbol} [DR-${pending.mode}]: limit order unfilled after ${pending.candlesWaited} candles — filled via Market (${orderId}) with stop ${pending.stopLoss}.`, symbol);
            await this.syncPrivateAccount();
          } catch (err) {
            this.store.addLog('error', `${symbol} [DR-${pending.mode}]: market fallback failed — ${err instanceof Error ? err.message : String(err)}`, symbol);
            delete this.store.state.pendingLimitOrders[symbol];
            this.store.save();
          }
          continue;
        }
        this.store.save();
        continue;
      }

      // Manage open Day Rider position
      if (openPos && tracked) {
        if (
          (evalRes.signal.action === 'exit_long' && openPos.side === 'Buy') ||
          (evalRes.signal.action === 'exit_short' && openPos.side === 'Sell')
        ) {
          const exitReason = evalRes.hitTimeExit12h ? 'time limit (12h)' : `target +${dr.hardTargetR}R`;
          try {
            await this.client.closePositionMarket(openPos, instrument, undefined, formatOrderLinkId('day_rider', tracked.mode));
            const durationMs = Date.now() - tracked.openedAt;
            const exitPx = lastPrice ?? lastClosed.close;
            const notional = openPos.entryPrice * openPos.size;
            const pnlPct = notional > 0 ? (openPos.unrealizedPnl / notional) * 100 : 0;
            const rMult = tracked.riskUsd > 0 ? openPos.unrealizedPnl / tracked.riskUsd : null;
            stats.realizedPnlToday += openPos.unrealizedPnl;
            if (openPos.unrealizedPnl < 0) stats.consecutiveLossesToday += 1;
            else stats.consecutiveLossesToday = 0;
            delete this.store.state.dayRiderTrackedPositions[symbol];
            this.updateDayRiderLockState(this.account.walletBalance);
            this.store.save();
            this.store.addLog('trade', `${symbol} [DR-${tracked.mode}]: closed via ${exitReason} (${rMult !== null ? `${rMult >= 0 ? '+' : ''}${rMult.toFixed(2)}R` : '—'}).`, symbol);
            this.telegram.enqueueEvent(
              'tradeClosed',
              formatTradeClosed({
                env: this.store.state.env,
                strategyLabel: getActiveStrategyLabel('day_rider'),
                mode: tracked.mode,
                symbol,
                side: openPos.side,
                entryPrice: openPos.entryPrice,
                exitPrice: exitPx,
                qty: openPos.size,
                pnlUsd: openPos.unrealizedPnl,
                pnlPct,
                rMultiple: rMult,
                durationMs,
                exitReason,
                newBalance: this.account.walletBalance,
              }),
            );
            await this.syncPrivateAccount();
          } catch (err) {
            this.store.addLog('error', `${symbol} [DR-${tracked.mode}]: exit failed — ${err instanceof Error ? err.message : String(err)}`, symbol);
          }
          continue;
        }

        // Take 50% off at +1R and move stop to break-even
        if (evalRes.takePartial1R && !tracked.partialTpDone) {
          const halfQty = openPos.size * 0.5;
          try {
            if (halfQty >= instrument.minOrderQty) {
              await this.client.closePositionMarket(openPos, instrument, halfQty, formatOrderLinkId('day_rider', tracked.mode));
              tracked.remainingQty = Math.max(0, openPos.size - halfQty);
            }
            const beStop = tracked.entryPrice;
            await this.client.updateTrailingStop({
              symbol,
              side: openPos.side,
              stopLoss: beStop,
              instrument,
            });
            const oldStop = tracked.trailingStop;
            tracked.trailingStop = beStop;
            tracked.partialTpDone = true;
            this.store.save();
            this.store.addLog('trade', `${symbol} [DR-${tracked.mode}]: hit +${dr.partialTakeProfitR}R — closed 50% and moved stop to break-even (${beStop.toFixed(instrument.priceScale)}).`, symbol);
            this.telegram.enqueueTrailingStop(
              symbol,
              lastClosed.timestamp,
              formatStopLossMoved({
                env: this.store.state.env,
                strategyLabel: getActiveStrategyLabel('day_rider'),
                mode: tracked.mode,
                symbol,
                oldStop,
                newStop: beStop,
                currentPrice: lastPrice ?? lastClosed.close,
                unrealizedPnl: openPos.unrealizedPnl,
              }),
            );
          } catch (err) {
            this.store.addLog('error', `${symbol} [DR-${tracked.mode}]: partial TP / BE failed — ${err instanceof Error ? err.message : String(err)}`, symbol);
          }
          continue;
        }

        // Trail remainder with 1.5 x ATR from extreme
        if (evalRes.newTrailingStop !== null) {
          const oldStop = tracked.trailingStop;
          const moved =
            (openPos.side === 'Buy' && evalRes.newTrailingStop > oldStop) ||
            (openPos.side === 'Sell' && evalRes.newTrailingStop < oldStop);
          tracked.highestHighSinceEntry = Math.max(tracked.highestHighSinceEntry, lastClosed.high);
          tracked.lowestLowSinceEntry = Math.min(tracked.lowestLowSinceEntry, lastClosed.low);
          tracked.lastUpdatedCandleTime = lastClosed.timestamp;
          if (moved) {
            try {
              await this.client.updateTrailingStop({
                symbol,
                side: openPos.side,
                stopLoss: evalRes.newTrailingStop,
                instrument,
              });
              tracked.trailingStop = evalRes.newTrailingStop;
              this.store.save();
              this.store.addLog('trade', `${symbol} [DR-${tracked.mode}]: trailed stop to ${evalRes.newTrailingStop.toFixed(instrument.priceScale)}.`, symbol);
              this.telegram.enqueueTrailingStop(
                symbol,
                lastClosed.timestamp,
                formatStopLossMoved({
                  env: this.store.state.env,
                  strategyLabel: getActiveStrategyLabel('day_rider'),
                  mode: tracked.mode,
                  symbol,
                  oldStop,
                  newStop: evalRes.newTrailingStop,
                  currentPrice: lastPrice ?? lastClosed.close,
                  unrealizedPnl: openPos.unrealizedPnl,
                }),
              );
            } catch (err) {
              this.store.addLog('error', `${symbol} [DR-${tracked.mode}]: trailing stop failed — ${err instanceof Error ? err.message : String(err)}`, symbol);
            }
          }
        }
        continue;
      }

      if (this.store.state.entriesPaused || stats.lockedForDay) continue;

      if (
        (evalRes.signal.action === 'enter_long' || evalRes.signal.action === 'enter_short') &&
        evalRes.initialStopLoss !== null &&
        evalRes.mode &&
        this.account.walletBalance
      ) {
        const side = evalRes.signal.action === 'enter_long' ? 'Buy' : 'Sell';
        const slot = checkPositionSlot(symbol, this.positions, dr.maxOpenTotal);
        if (!slot.allowed) {
          this.store.addLog('info', slot.reason, symbol);
          continue;
        }
        const entryRefPrice = lastPrice ?? lastClosed.close;
        const sizing = calculateOrderSize({
          balance: this.account.walletBalance,
          entryPrice: entryRefPrice,
          stopPrice: evalRes.initialStopLoss,
          side,
          instrument,
          settings: {
            ...this.store.state.settings,
            riskPerTradePct: dr.riskPerTradePct,
            leverageCap: dr.leverageCap,
            maxOpenPositions: dr.maxOpenTotal,
            liveMaxPositionUsd: dr.liveMaxPositionUsd,
          },
          env: this.store.state.env,
        });
        if (!sizing.allowed) {
          this.store.addLog('warn', `${symbol} [DR-${evalRes.mode}]: skipped entry — ${sizing.reason}`, symbol);
          continue;
        }

        const orderLinkId = formatOrderLinkId('day_rider', evalRes.mode);
        try {
          await this.client.ensureIsolatedLeverage(symbol, dr.leverageCap);
          let openedImmediately = true;
          let placedOrderId = '';
          if (dr.preferLimitEntry) {
            try {
              const limitRes = await this.client.createLimitPostOnlyOrderWithStop({
                symbol,
                side,
                qty: sizing.qty,
                price: entryRefPrice,
                stopLoss: sizing.stopPrice,
                instrument,
                orderLinkId,
              });
              placedOrderId = limitRes.orderId;
              openedImmediately = false;
              this.store.state.pendingLimitOrders[symbol] = {
                symbol,
                side,
                mode: evalRes.mode,
                orderId: placedOrderId,
                orderLinkId,
                price: entryRefPrice,
                qty: sizing.qty,
                stopLoss: sizing.stopPrice,
                riskUsd: sizing.riskUsd,
                createdAt: Date.now(),
                createdCandleTime: lastClosed.timestamp,
                candlesWaited: 0,
              };
              this.store.save();
              this.store.addLog(
                'trade',
                `${symbol} [DR-${evalRes.mode}]: placed PostOnly LIMIT ${side === 'Buy' ? 'LONG' : 'SHORT'} ${sizing.qty} @ ${entryRefPrice} (stop ${sizing.stopPrice}). Fallback to market after ${dr.limitFallbackCandles} closed candles.`,
                symbol,
              );
            } catch {
              // Post-only rejected because it would cross spread -> fall back to Market with stop
              openedImmediately = true;
            }
          }

          if (openedImmediately) {
            const mktRes = await this.client.createMarketOrderWithStop({
              symbol,
              side,
              qty: sizing.qty,
              stopLoss: sizing.stopPrice,
              instrument,
              orderLinkId,
            });
            placedOrderId = mktRes.orderId;
            const stopDist = Math.abs(entryRefPrice - sizing.stopPrice);
            this.store.state.dayRiderTrackedPositions[symbol] = {
              symbol,
              side,
              mode: evalRes.mode,
              entryPrice: entryRefPrice,
              initialStop: sizing.stopPrice,
              trailingStop: sizing.stopPrice,
              stopDistance: stopDist,
              initialQty: sizing.qty,
              remainingQty: sizing.qty,
              riskUsd: sizing.riskUsd,
              highestHighSinceEntry: lastClosed.high,
              lowestLowSinceEntry: lastClosed.low,
              openedAt: Date.now(),
              lastUpdatedCandleTime: lastClosed.timestamp,
              partialTpDone: false,
              targetPrice: evalRes.targetPrice ?? (side === 'Buy' ? entryRefPrice + dr.hardTargetR * stopDist : entryRefPrice - dr.hardTargetR * stopDist),
              orderLinkId,
            };
            stats.tradesToday += 1;
            if (evalRes.mode === 'B') {
              if (side === 'Buy') stats.orbTakenLong[symbol] = true;
              else stats.orbTakenShort[symbol] = true;
            }
            this.updateDayRiderLockState(this.account.walletBalance);
            this.store.save();
            this.store.addLog(
              'trade',
              `${symbol} [DR-${evalRes.mode}]: OPENED ${side === 'Buy' ? 'LONG' : 'SHORT'} ${sizing.qty} (${placedOrderId}) with stop ${sizing.stopPrice}.`,
              symbol,
            );
            const riskPctActual = this.account.walletBalance > 0 ? (sizing.riskUsd / this.account.walletBalance) * 100 : dr.riskPerTradePct;
            this.telegram.enqueueEvent(
              'tradeOpened',
              formatTradeOpened({
                env: this.store.state.env,
                strategyLabel: getActiveStrategyLabel('day_rider'),
                mode: evalRes.mode,
                symbol,
                side,
                entryPrice: entryRefPrice,
                qty: sizing.qty,
                positionValue: sizing.notionalUsd,
                leverage: dr.leverageCap,
                stopLoss: sizing.stopPrice,
                riskUsd: sizing.riskUsd,
                riskPct: riskPctActual,
                reason: evalRes.signal.reason,
              }),
            );
            await this.syncPrivateAccount();
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.store.addLog('error', `${symbol} [DR-${evalRes.mode}]: order failed — ${msg}`, symbol);
          this.telegram.enqueueEvent(
            'warningsErrors',
            formatWarningOrError({
              env: this.store.state.env,
              strategyLabel: getActiveStrategyLabel('day_rider'),
              severity: 'critical',
              title: `ORDER REJECTED (${symbol})`,
              detail: msg,
            }),
          );
        }
      }
    }
  }

  private async evaluateAllSignals(executeTrades: boolean): Promise<void> {
    const settings = this.store.state.settings;

    for (const symbol of SUPPORTED_PAIRS) {
      const entryCandles = this.cache.getWithForming(symbol, settings.entryTimeframe);
      const dailyCandles = this.cache.getWithForming(symbol, 'D');
      const entryClosed = filterClosedCandles(entryCandles);
      const lastClosed = settings.strategyMode === 'supertrend_1d'
        ? filterClosedCandles(dailyCandles).at(-1)
        : entryClosed.at(-1);
      const lastPrice = this.tickerPrices.get(symbol) ?? lastClosed?.close ?? null;

      const cd = this.store.state.cooldowns[symbol];
      const prevEvalTs = this.store.state.lastEvaluatedCandleTime[symbol];
      const isNewClosedCandle = Boolean(lastClosed && prevEvalTs !== undefined && lastClosed.timestamp > prevEvalTs);
      if (cd && isNewClosedCandle) {
        cd.candlesSinceStop += 1;
        if (cd.candlesSinceStop >= settings.stopOutCooldownCandles) {
          delete this.store.state.cooldowns[symbol];
        }
      }

      const openPos = this.positions.find((p) => p.symbol === symbol);
      const tracked = this.store.state.trackedPositions[symbol];
      const activeCtx: ActivePositionContext | null = openPos
        ? {
            side: openPos.side,
            entryPrice: openPos.entryPrice,
            currentStop: tracked?.trailingStop ?? openPos.stopLoss ?? openPos.entryPrice,
            highestHighSinceEntry: tracked?.highestHighSinceEntry ?? openPos.entryPrice,
            lowestLowSinceEntry: tracked?.lowestLowSinceEntry ?? openPos.entryPrice,
          }
        : null;

      const evalRes =
        settings.strategyMode === 'supertrend_1d'
          ? evaluateSuperTrendSignal({
              symbol,
              enabled: settings.enabledPairs[symbol],
              dailyCandles,
              settings,
              lastPrice,
              activePosition: activeCtx,
            })
          : evaluateTrendRiderSignal({
              symbol,
              enabled: settings.enabledPairs[symbol],
              entryCandles,
              regimeCandles: dailyCandles,
              settings,
              lastPrice,
              activePosition: activeCtx,
              cooldown: this.store.state.cooldowns[symbol]
                ? {
                    side: this.store.state.cooldowns[symbol].side,
                    stoppedAtCandleTime: this.store.state.cooldowns[symbol].stoppedAtCandleTime,
                    candlesSinceStop: this.store.state.cooldowns[symbol].candlesSinceStop,
                  }
                : null,
            });

      this.signals.set(symbol, evalRes.signal);

      if (!lastClosed) continue;
      if (prevEvalTs === lastClosed.timestamp) continue;

      this.store.state.lastEvaluatedCandleTime[symbol] = lastClosed.timestamp;
      this.store.save();

      if (prevEvalTs !== undefined || this.store.state.logs.length < 10) {
        this.store.addLog(
          evalRes.signal.action.startsWith('enter') || evalRes.signal.action.startsWith('exit')
            ? 'trade'
            : 'info',
          evalRes.signal.reason,
          symbol,
        );
      }

      if (!executeTrades || !this.client.hasCredentials()) continue;
      const instrument = this.instruments.get(symbol);
      if (!instrument) continue;

      if (openPos) {
        if (
          (evalRes.signal.action === 'exit_long' && openPos.side === 'Buy') ||
          (evalRes.signal.action === 'exit_short' && openPos.side === 'Sell')
        ) {
          try {
            await this.client.closePositionMarket(openPos, instrument);
            const durationMs = tracked ? Date.now() - tracked.openedAt : 0;
            const exitPx = lastPrice ?? lastClosed.close;
            const notional = openPos.entryPrice * openPos.size;
            const pnlPct = notional > 0 ? (openPos.unrealizedPnl / notional) * 100 : 0;
            delete this.store.state.trackedPositions[symbol];
            this.store.save();
            const exitReason = settings.strategyMode === 'supertrend_1d' ? 'SuperTrend flip' : 'channel exit';
            this.store.addLog('trade', `${symbol}: closed ${openPos.side} position via ${exitReason}.`, symbol);
            this.telegram.enqueueEvent(
              'tradeClosed',
              formatTradeClosed({
                env: this.store.state.env,
                strategyLabel: getActiveStrategyLabel('trend_rider'),
                symbol,
                side: openPos.side,
                entryPrice: openPos.entryPrice,
                exitPrice: exitPx,
                qty: openPos.size,
                pnlUsd: openPos.unrealizedPnl,
                pnlPct,
                durationMs,
                exitReason,
                newBalance: this.account.walletBalance,
              }),
            );
            await this.syncPrivateAccount();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.store.addLog('error', `${symbol}: exit failed — ${msg}`, symbol);
          }
        } else if (evalRes.newTrailingStop !== null && tracked) {
          const oldStop = tracked.trailingStop;
          const moved =
            (openPos.side === 'Buy' && evalRes.newTrailingStop > tracked.trailingStop) ||
            (openPos.side === 'Sell' && evalRes.newTrailingStop < tracked.trailingStop);
          tracked.highestHighSinceEntry = Math.max(tracked.highestHighSinceEntry, lastClosed.high);
          tracked.lowestLowSinceEntry = Math.min(tracked.lowestLowSinceEntry, lastClosed.low);
          tracked.lastUpdatedCandleTime = lastClosed.timestamp;

          if (moved) {
            try {
              await this.client.updateTrailingStop({
                symbol,
                side: openPos.side,
                stopLoss: evalRes.newTrailingStop,
                instrument,
              });
              tracked.trailingStop = evalRes.newTrailingStop;
              this.store.save();
              this.store.addLog('trade', `${symbol}: updated Chandelier stop on Bybit to ${evalRes.newTrailingStop.toFixed(instrument.priceScale)}.`, symbol);
              this.telegram.enqueueTrailingStop(
                symbol,
                lastClosed.timestamp,
                formatStopLossMoved({
                  env: this.store.state.env,
                  strategyLabel: getActiveStrategyLabel('trend_rider'),
                  symbol,
                  oldStop,
                  newStop: evalRes.newTrailingStop,
                  currentPrice: lastPrice ?? lastClosed.close,
                  unrealizedPnl: openPos.unrealizedPnl,
                }),
              );
            } catch (err) {
              this.store.addLog('error', `${symbol}: trailing stop update failed — ${err instanceof Error ? err.message : String(err)}`, symbol);
            }
          }
        }
        continue;
      }

      if (this.store.state.entriesPaused) continue;

      if (evalRes.signal.action === 'enter_long' || evalRes.signal.action === 'enter_short') {
        const side = evalRes.signal.action === 'enter_long' ? 'Buy' : 'Sell';
        const slot = checkPositionSlot(symbol, this.positions, settings.maxOpenPositions);
        if (!slot.allowed) {
          this.store.addLog('info', slot.reason, symbol);
          continue;
        }
        if (evalRes.initialStopLoss === null || !this.account.walletBalance) {
          this.store.addLog('warn', `${symbol}: skipped entry — missing stop loss or wallet balance.`, symbol);
          continue;
        }
        const entryRefPrice = lastPrice ?? lastClosed.close;
        const sizing = calculateOrderSize({
          balance: this.account.walletBalance,
          entryPrice: entryRefPrice,
          stopPrice: evalRes.initialStopLoss,
          side,
          instrument,
          settings,
          env: this.store.state.env,
        });
        if (!sizing.allowed) {
          this.store.addLog('warn', `${symbol}: skipped entry — ${sizing.reason}`, symbol);
          continue;
        }

        try {
          await this.client.ensureIsolatedLeverage(symbol, settings.leverageCap);
          const orderLinkId = formatOrderLinkId('trend_rider', undefined, settings.strategyMode === 'supertrend_1d');
          const { orderId } = await this.client.createMarketOrderWithStop({
            symbol,
            side,
            qty: sizing.qty,
            stopLoss: sizing.stopPrice,
            instrument,
            orderLinkId,
          });
          this.store.state.trackedPositions[symbol] = {
            symbol,
            side,
            entryPrice: entryRefPrice,
            trailingStop: sizing.stopPrice,
            highestHighSinceEntry: lastClosed.high,
            lowestLowSinceEntry: lastClosed.low,
            openedAt: Date.now(),
            lastUpdatedCandleTime: lastClosed.timestamp,
          };
          this.store.save();
          this.store.addLog(
            'trade',
            `${symbol}: OPENED ${side === 'Buy' ? 'LONG' : 'SHORT'} ${sizing.qty} (order ${orderId}) with stop ${sizing.stopPrice}. ${sizing.reason}`,
            symbol,
          );
          const riskPctActual = this.account.walletBalance > 0
            ? (sizing.riskUsd / this.account.walletBalance) * 100
            : settings.riskPerTradePct;
          this.telegram.enqueueEvent(
            'tradeOpened',
            formatTradeOpened({
              env: this.store.state.env,
              strategyLabel: getActiveStrategyLabel('trend_rider'),
              symbol,
              side,
              entryPrice: entryRefPrice,
              qty: sizing.qty,
              positionValue: sizing.notionalUsd,
              leverage: settings.leverageCap,
              stopLoss: sizing.stopPrice,
              riskUsd: sizing.riskUsd,
              riskPct: riskPctActual,
              reason: evalRes.signal.reason,
            }),
          );
          await this.syncPrivateAccount();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.store.addLog('error', `${symbol}: order failed — ${msg}`, symbol);
          this.telegram.enqueueEvent(
            'warningsErrors',
            formatWarningOrError({
              env: this.store.state.env,
              strategyLabel: getActiveStrategyLabel('trend_rider'),
              severity: 'critical',
              title: `ORDER REJECTED (${symbol})`,
              detail: msg,
            }),
          );
        }
      }
    }
  }

  public getChartData(symbol: TradingPair): ChartResponse {
    const activeStrategy = this.store.state.activeStrategy;
    const pos = this.positions.find((p) => p.symbol === symbol) ?? null;

    if (activeStrategy === 'day_rider') {
      const dr = this.store.state.dayRiderSettings;
      const candles = this.cache.getWithForming(symbol, '15');
      if (candles.length === 0) {
        return {
          activeStrategy,
          symbol,
          timeframe: '15',
          candles: [],
          overlays: [],
          position: pos,
          signal: this.signals.get(symbol) ?? null,
          dayRiderSignal: this.dayRiderSignals.get(symbol) ?? null,
          openingRange: null,
          dataSource: this.marketDataSource,
          error: this.marketDataError ?? 'Waiting for Bybit public 15m candles...',
        };
      }

      const ema20Series = calculateEMA(candles.map((c) => c.close), dr.emaPullbackPeriod);
      const vwapSeries = calculateSessionVWAP(candles);
      const atrSeries = calculateATR(candles, dr.atrPeriod);
      const lastClosed = filterClosedCandles(candles).at(-1) ?? candles[candles.length - 1];
      const orb = computeOpeningRangeForDay(
        filterClosedCandles(candles),
        lastClosed.timestamp,
        dr.openingRangeStartHourUtc,
        dr.openingRangeStartMinuteUtc,
        atrSeries,
        dr.maxOpeningRangeAtrMult,
      );

      const overlays: ChartOverlayPoint[] = candles.map((c, idx) => {
        const sameOrbDay = orb && new Date(c.timestamp).toISOString().slice(0, 10) === orb.dateUtc && c.timestamp >= orb.startTs;
        const trail = pos && idx >= candles.length - 25 ? (pos.trailingStop ?? pos.stopLoss) : null;
        return {
          timestamp: c.timestamp,
          ema200: null,
          donchianEntryHigh: null,
          donchianEntryLow: null,
          donchianExitHigh: null,
          donchianExitLow: null,
          trailingStop: trail,
          superTrend: null,
          superTrendDirection: null,
          ema20: ema20Series[idx] ?? null,
          vwap: vwapSeries[idx] ?? null,
          orbHigh: sameOrbDay ? orb.high : null,
          orbLow: sameOrbDay ? orb.low : null,
        };
      });

      const sliceStart = Math.max(0, candles.length - 160);
      return {
        activeStrategy,
        symbol,
        timeframe: '15',
        candles: candles.slice(sliceStart),
        overlays: overlays.slice(sliceStart),
        position: pos,
        signal: this.signals.get(symbol) ?? null,
        dayRiderSignal: this.dayRiderSignals.get(symbol) ?? null,
        openingRange: orb,
        dataSource: this.marketDataSource,
        error: this.marketDataError,
      };
    }

    const settings = this.store.state.settings;
    const isST = settings.strategyMode === 'supertrend_1d';
    const timeframe: Timeframe = isST ? 'D' : settings.entryTimeframe;
    const candles = this.cache.getWithForming(symbol, timeframe);
    const daily = this.cache.getWithForming(symbol, 'D');

    if (candles.length === 0) {
      return {
        activeStrategy,
        symbol,
        timeframe,
        candles: [],
        overlays: [],
        position: pos,
        signal: this.signals.get(symbol) ?? null,
        dataSource: this.marketDataSource,
        error: this.marketDataError ?? 'Waiting for Bybit public candles...',
      };
    }

    const dailyEma = calculateEMA(
      daily.map((c) => c.close),
      settings.emaRegimeLength,
    );
    const entryDc = calculatePriorDonchian(candles, settings.donchianEntryLength);
    const exitDc = calculatePriorDonchian(candles, settings.donchianExitLength);
    const st = calculateSuperTrend(daily, settings.superTrendAtrPeriod, settings.superTrendMultiplier);
    const entryTfMs = timeframeToMs(timeframe);
    const dailyAtr = calculateATR(candles, settings.atrPeriod);

    let dIdx = 0;
    const overlays: ChartOverlayPoint[] = candles.map((c, idx) => {
      while (dIdx + 1 < daily.length && daily[dIdx + 1].timestamp + 86_400_000 <= c.timestamp + entryTfMs) {
        dIdx += 1;
      }
      const stIdx = isST ? idx : dIdx;
      const trail = pos && idx >= candles.length - 25 ? (pos.trailingStop ?? pos.stopLoss) : null;
      void dailyAtr;

      return {
        timestamp: c.timestamp,
        ema200: dailyEma[dIdx] ?? null,
        donchianEntryHigh: entryDc.high[idx] ?? null,
        donchianEntryLow: entryDc.low[idx] ?? null,
        donchianExitHigh: exitDc.high[idx] ?? null,
        donchianExitLow: exitDc.low[idx] ?? null,
        trailingStop: trail,
        superTrend: st[stIdx]?.value ?? null,
        superTrendDirection: st[stIdx]?.direction ?? null,
      };
    });

    const sliceStart = Math.max(0, candles.length - 150);
    return {
      activeStrategy,
      symbol,
      timeframe,
      candles: candles.slice(sliceStart),
      overlays: overlays.slice(sliceStart),
      position: pos,
      signal: this.signals.get(symbol) ?? null,
      dataSource: this.marketDataSource,
      error: this.marketDataError,
    };
  }

  public getBacktestProgress(): BacktestProgress {
    return { ...this.backtestProgress };
  }

  private setBacktestProgress(partial: Partial<BacktestProgress>): void {
    this.backtestProgress = {
      ...this.backtestProgress,
      ...partial,
      updatedAt: Date.now(),
    };
  }

  /**
   * Cache-first backtester:
   * - Uses persisted closed candles from CandleCache first
   * - Fetches only missing date ranges slowly (>=300ms per chunk) through the global rate limiter
   * - Publishes live step/percentage progress for the Performance page progress bar
   */
  public async runHistoricalBacktest(params: {
    symbols: TradingPair[];
    years: number;
    strategyMode?: StrategySettings['strategyMode'];
    startingEquity?: number;
  }): Promise<BacktestResult> {
    const years = Math.min(2, Math.max(0.25, params.years));
    const endTime = Date.now();
    const startTime = endTime - years * 365 * 86_400_000;
    const dailyStartTime = startTime - 230 * 86_400_000;
    const settings: StrategySettings = {
      ...this.store.state.settings,
      strategyMode: params.strategyMode ?? this.store.state.settings.strategyMode,
    };
    const entryStartTime = startTime - 40 * timeframeToMs(settings.entryTimeframe);

    const totalSteps = params.symbols.length * 2 + 1;
    let completedSteps = 0;
    this.setBacktestProgress({
      running: true,
      phase: 'checking_cache',
      symbol: params.symbols[0] ?? null,
      interval: settings.entryTimeframe,
      completedSteps: 0,
      totalSteps,
      pct: 5,
      message: 'Checking local candle cache...',
      startedAt: Date.now(),
    });

    try {
      const candlesBySymbol: Record<string, { entry: Candle[]; daily: Candle[] }> = {};

      for (const symbol of params.symbols) {
        const entry = await this.loadCachedRangeWithSlowFill(symbol, settings.entryTimeframe, entryStartTime, endTime, completedSteps, totalSteps);
        completedSteps += 1;

        const daily = await this.loadCachedRangeWithSlowFill(symbol, 'D', dailyStartTime, endTime, completedSteps, totalSteps);
        completedSteps += 1;

        if (entry.length === 0 || daily.length === 0) {
          throw new Error(`No historical candles returned from Bybit public API for ${symbol}.`);
        }
        candlesBySymbol[symbol] = { entry, daily };
      }

      this.cache.flush();
      this.setBacktestProgress({
        phase: 'simulating',
        symbol: null,
        interval: null,
        completedSteps,
        pct: 92,
        message: `Running ${settings.strategyMode === 'supertrend_1d' ? 'SuperTrend 1D' : 'Trend Rider 4H/1D'} simulation...`,
      });

      const result = runBacktest({
        candlesBySymbol,
        symbols: params.symbols,
        settings,
        startingEquity: params.startingEquity ?? 10_000,
        years,
      });

      this.store.addLog(
        'info',
        `Backtest finished (${settings.strategyMode === 'trend_rider' ? 'Trend Rider' : 'SuperTrend 1D'}, ${params.symbols.join('+')}, ${years}y): ${result.full.numTrades} trades, ${result.full.totalReturnPct >= 0 ? '+' : ''}${result.full.totalReturnPct.toFixed(2)}% return, max DD ${result.full.maxDrawdownPct.toFixed(2)}%.`,
      );

      this.setBacktestProgress({
        running: false,
        phase: 'done',
        completedSteps: totalSteps,
        pct: 100,
        message: `Complete — ${result.full.numTrades} trades simulated from cached history.`,
      });

      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setBacktestProgress({
        running: false,
        phase: 'error',
        message: msg,
      });
      throw err;
    }
  }

  /**
   * Cache-first 90-day Day Rider (15m-1H) backtester.
   */
  public async runDayRiderBacktest(params: {
    symbols: TradingPair[];
    days: number;
    mode?: DayRiderMode;
    startingEquity?: number;
  }): Promise<DayRiderBacktestResult> {
    const days = Math.min(120, Math.max(14, params.days || 90));
    const endTime = Date.now();
    const startTime = endTime - days * 86_400_000;
    const c15StartTime = startTime - 60 * 15 * 60_000;
    const c1hStartTime = startTime - 240 * 60 * 60_000;
    const settings: DayRiderSettings = {
      ...this.store.state.dayRiderSettings,
      mode: params.mode ?? this.store.state.dayRiderSettings.mode,
    };

    const totalSteps = params.symbols.length * 2 + 1;
    let completedSteps = 0;
    this.setBacktestProgress({
      running: true,
      phase: 'checking_cache',
      symbol: params.symbols[0] ?? null,
      interval: '15',
      completedSteps: 0,
      totalSteps,
      pct: 5,
      message: 'Checking cached 15m/1H candles for Day Rider...',
      startedAt: Date.now(),
    });

    try {
      const candlesBySymbol: Record<string, { c15: Candle[]; c1h: Candle[] }> = {};
      for (const symbol of params.symbols) {
        const c15 = await this.loadCachedRangeWithSlowFill(symbol, '15', c15StartTime, endTime, completedSteps, totalSteps);
        completedSteps += 1;
        const c1h = await this.loadCachedRangeWithSlowFill(symbol, '60', c1hStartTime, endTime, completedSteps, totalSteps);
        completedSteps += 1;
        if (c15.length === 0 || c1h.length === 0) {
          throw new Error(`No historical 15m/1H candles returned from Bybit for ${symbol}.`);
        }
        candlesBySymbol[symbol] = { c15, c1h };
      }

      this.cache.flush();
      this.setBacktestProgress({
        phase: 'simulating',
        symbol: null,
        interval: null,
        completedSteps,
        pct: 92,
        message: `Running Day Rider (Mode ${settings.mode}, ${days}d) simulation...`,
      });

      const result = runDayRiderBacktestCore({
        candlesBySymbol,
        symbols: params.symbols,
        settings,
        startingEquity: params.startingEquity ?? 10_000,
        days,
      });

      this.store.addLog(
        'info',
        `Day Rider backtest finished (Mode ${settings.mode}, ${params.symbols.join('+')}, ${days}d): ${result.full.numTrades} trades, net ${result.full.totalReturnNetPct >= 0 ? '+' : ''}${result.full.totalReturnNetPct.toFixed(2)}% (gross ${result.full.totalReturnGrossPct >= 0 ? '+' : ''}${result.full.totalReturnGrossPct.toFixed(2)}%), Avg R ${result.full.avgR.toFixed(2)}R.`,
      );

      this.setBacktestProgress({
        running: false,
        phase: 'done',
        completedSteps: totalSteps,
        pct: 100,
        message: `Complete — ${result.full.numTrades} Day Rider trades simulated.`,
      });

      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setBacktestProgress({
        running: false,
        phase: 'error',
        message: msg,
      });
      throw err;
    }
  }

  private async loadCachedRangeWithSlowFill(
    symbol: TradingPair,
    interval: Timeframe,
    startTimeMs: number,
    endTimeMs: number,
    completedSteps: number,
    totalSteps: number,
  ): Promise<Candle[]> {
    const tfLabel = interval === 'D' ? '1D' : interval === '240' ? '4H' : interval === '60' ? '1H' : '15m';
    const basePct = Math.round((completedSteps / totalSteps) * 85) + 5;
    const cached = this.cache.getClosed(symbol, interval);
    const missingRanges = findMissingRanges(cached, interval, startTimeMs, endTimeMs);

    if (missingRanges.length === 0) {
      this.client.recordCacheHit();
      const slice = this.cache.getRange(symbol, interval, startTimeMs, endTimeMs);
      this.setBacktestProgress({
        phase: 'checking_cache',
        symbol,
        interval,
        completedSteps: completedSteps + 1,
        pct: Math.min(90, Math.round(((completedSteps + 1) / totalSteps) * 85) + 5),
        message: `Using cached ${symbol} ${tfLabel} (${slice.length.toLocaleString()} candles)`,
      });
      return slice;
    }

    this.client.recordCacheMiss();
    for (const range of missingRanges) {
      this.setBacktestProgress({
        phase: 'fetching',
        symbol,
        interval,
        completedSteps,
        pct: basePct,
        message: `Fetching missing ${symbol} ${tfLabel} history (1 req / 300ms)...`,
      });
      const fetched = await this.client.getKlinesPaginated(
        symbol,
        interval,
        range.start,
        range.end,
        ({ page, estimatedPages }) => {
          const stepSpan = 85 / totalSteps;
          const frac = Math.min(0.95, page / Math.max(1, estimatedPages));
          this.setBacktestProgress({
            phase: 'fetching',
            symbol,
            interval,
            completedSteps,
            pct: Math.min(90, Math.round(basePct + stepSpan * frac)),
            message: `Downloading ${symbol} ${tfLabel} (chunk ${page}/${estimatedPages})...`,
          });
        },
      );
      this.cache.upsertCandles(symbol, interval, fetched, false);
    }

    return this.cache.getRange(symbol, interval, startTimeMs, endTimeMs);
  }

  public getSnapshot(): DashboardSnapshot {
    const signals: PairSignal[] = SUPPORTED_PAIRS.map(
      (symbol) =>
        this.signals.get(symbol) ?? {
          symbol,
          enabled: this.store.state.settings.enabledPairs[symbol],
          lastPrice: this.tickerPrices.get(symbol) ?? null,
          lastClosedClose: null,
          lastClosedTime: null,
          regime: 'unavailable',
          dailyClose: null,
          dailyEma: null,
          adx: null,
          adxPassing: false,
          atr: null,
          nextLongBreakout: null,
          nextShortBreakout: null,
          channelExitLong: null,
          channelExitShort: null,
          superTrendDirection: null,
          superTrendLevel: null,
          action: 'skip',
          reason: this.marketDataError ?? 'Loading market candles from Bybit...',
          cooldownRemaining: 0,
          cooldownSide: null,
        },
    );

    const dayRiderSignals: DayRiderSignal[] = SUPPORTED_PAIRS.map(
      (symbol) =>
        this.dayRiderSignals.get(symbol) ?? {
          symbol,
          enabled: this.store.state.dayRiderSettings.enabledPairs[symbol],
          lastPrice: this.tickerPrices.get(symbol) ?? null,
          lastClosedClose: null,
          lastClosedTime: null,
          trendGate: 'unavailable',
          ema50_1h: null,
          ema200_1h: null,
          close1h: null,
          ema20_15m: null,
          vwap: null,
          atr15m: null,
          rsi15m: null,
          volume15m: null,
          volumeAvg15m: null,
          inSession: false,
          openingRange: null,
          modeTriggered: null,
          action: 'skip',
          costGuardBlocked: false,
          costGuardReason: null,
          reason: this.marketDataError ?? 'Loading 15m/1H market candles from Bybit...',
          pendingLimitOrder: null,
        },
    );

    const instrumentsObj: Record<string, InstrumentInfo> = {};
    for (const [k, v] of this.instruments.entries()) {
      instrumentsObj[k] = v;
    }

    return {
      activeStrategy: this.store.state.activeStrategy,
      activeStrategyLabel: this.getStrategyLabel(),
      status: this.store.state.botStatus,
      entriesPaused: this.store.state.entriesPaused,
      pauseReason: this.store.state.pauseReason,
      pausedUntil: this.store.state.pausedUntil,
      consecutiveLosses: this.store.state.consecutiveLosses,
      env: this.store.state.env,
      settings: this.store.state.settings,
      dayRiderSettings: this.store.state.dayRiderSettings,
      dayRiderDailyStats: this.store.state.dayRiderDailyStats,
      account: {
        ...this.account,
        keysConfigured: this.client.hasCredentials(),
        env: this.store.state.env,
      },
      connection: {
        keysConfigured: this.client.hasCredentials(),
        env: this.store.state.env,
        wsConnected: this.wsConnected,
        wsLastMessageAt: this.wsLastMessageAt,
        publicWsConnected: this.publicWsConnected,
        publicWsLastMessageAt: this.publicWsLastMessageAt,
        timeDriftMs: this.timeDriftMs,
        timeDriftWarning: this.timeDriftWarning,
        marketDataSource: this.marketDataSource,
        marketDataError: this.marketDataError,
        lastCandleSyncAt: this.lastCandleSyncAt,
      },
      apiUsage: this.client.getApiUsageStats(),
      telegram: {
        status: this.telegram.getStatus(),
        prefs: this.store.state.telegramPrefs,
      },
      positions: this.positions,
      signals,
      dayRiderSignals,
      trades: this.closedTrades,
      logs: this.store.state.logs,
      instruments: instrumentsObj,
      updatedAt: Date.now(),
    };
  }
}
