export const SUPPORTED_PAIRS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const;
export type TradingPair = (typeof SUPPORTED_PAIRS)[number];

export type BybitEnv = 'demo' | 'mainnet';
export type ActiveStrategy = 'trend_rider' | 'day_rider';
export type StrategyMode = 'trend_rider' | 'supertrend_1d';
export type DayRiderMode = 'A' | 'B' | 'both';
export type StrategyTag = 'TR' | 'ST' | 'DR-A' | 'DR-B' | 'DR';
export type BotStatus = 'running' | 'stopped' | 'paused';
export type PositionSide = 'Buy' | 'Sell';
export type Timeframe = '15' | '60' | '240' | 'D';

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closed: boolean;
}

export interface InstrumentInfo {
  symbol: TradingPair;
  minOrderQty: number;
  maxOrderQty: number;
  qtyStep: number;
  tickSize: number;
  priceScale: number;
}

export interface StrategySettings {
  strategyMode: StrategyMode;
  enabledPairs: Record<TradingPair, boolean>;
  // Trend Rider parameters
  donchianEntryLength: number;
  donchianExitLength: number;
  atrPeriod: number;
  atrMultiplier: number;
  emaRegimeLength: number;
  adxPeriod: number;
  adxThreshold: number;
  entryTimeframe: Timeframe; // '240' = 4H
  regimeTimeframe: Timeframe; // 'D' = 1D
  // SuperTrend 1D alternative parameters
  superTrendAtrPeriod: number;
  superTrendMultiplier: number;
  // Risk management
  riskPerTradePct: number;
  leverageCap: number;
  maxOpenPositions: number;
  dailyLossLimitPct: number;
  maxConsecutiveLosses: number;
  consecutiveLossPauseHours: number;
  stopOutCooldownCandles: number;
  // Live mainnet safety cap
  liveMaxPositionUsd: number;
  // Backtest assumptions
  feeRatePct: number; // per side, default 0.055%
  slippagePct: number; // per side, default 0.05%
}

export const DEFAULT_SETTINGS: StrategySettings = {
  strategyMode: 'trend_rider',
  enabledPairs: {
    BTCUSDT: true,
    ETHUSDT: true,
    SOLUSDT: true,
  },
  donchianEntryLength: 20,
  donchianExitLength: 10,
  atrPeriod: 14,
  atrMultiplier: 3,
  emaRegimeLength: 200,
  adxPeriod: 14,
  adxThreshold: 20,
  entryTimeframe: '240',
  regimeTimeframe: 'D',
  superTrendAtrPeriod: 10,
  superTrendMultiplier: 3,
  riskPerTradePct: 1,
  leverageCap: 3,
  maxOpenPositions: 2,
  dailyLossLimitPct: 3,
  maxConsecutiveLosses: 3,
  consecutiveLossPauseHours: 24,
  stopOutCooldownCandles: 3,
  liveMaxPositionUsd: 1000,
  feeRatePct: 0.055,
  slippagePct: 0.05,
};

export interface DayRiderSettings {
  enabledPairs: Record<TradingPair, boolean>;
  mode: DayRiderMode; // 'A' (EMA/VWAP Pullback), 'B' (ORB), or 'both'
  // Session & Opening Range (UTC)
  sessionStartHourUtc: number; // default 7
  sessionEndHourUtc: number; // default 21
  openingRangeStartHourUtc: number; // default 9
  openingRangeStartMinuteUtc: number; // default 0
  // Indicator parameters
  emaFastPeriod: number; // 1H EMA50
  emaSlowPeriod: number; // 1H EMA200
  emaPullbackPeriod: number; // 15m EMA20
  atrPeriod: number; // 15m ATR14
  rsiPeriod: number; // 15m RSI14
  pullbackAtrTolerance: number; // 0.25 x ATR
  rsiLongMin: number; // 40
  rsiLongMax: number; // 70
  rsiShortMin: number; // 30
  rsiShortMax: number; // 60
  volumeAvgPeriod: number; // 20
  maxOpeningRangeAtrMult: number; // 1.5
  // Stops, exits, and targets
  stopAtrMult: number; // 1.5
  trailAtrMult: number; // 1.5
  partialTakeProfitR: number; // 1.0 (50% off + BE)
  hardTargetR: number; // 2.5
  maxHoldHours: number; // 12
  // Cost guard
  takerFeePct: number; // 0.055 per side
  slippagePct: number; // 0.03 per side
  minStopCostMultiple: number; // 3x estimated round-trip cost
  // Entry execution
  preferLimitEntry: boolean; // default true (post-only)
  limitFallbackCandles: number; // default 2 closed 15m candles
  // Day Rider own risk limits
  riskPerTradePct: number; // default 0.5%
  maxTradesPerDay: number; // default 3
  maxConsecutiveLosses: number; // default 2 (stop for day)
  dailyLossLimitPct: number; // default 2%
  maxOpenPerSymbol: number; // default 1
  maxOpenTotal: number; // default 2
  leverageCap: number; // default 3x
  liveMaxPositionUsd: number; // default 1000
}

export const DEFAULT_DAY_RIDER_SETTINGS: DayRiderSettings = {
  enabledPairs: {
    BTCUSDT: true,
    ETHUSDT: true,
    SOLUSDT: true,
  },
  mode: 'A',
  sessionStartHourUtc: 7,
  sessionEndHourUtc: 21,
  openingRangeStartHourUtc: 9,
  openingRangeStartMinuteUtc: 0,
  emaFastPeriod: 50,
  emaSlowPeriod: 200,
  emaPullbackPeriod: 20,
  atrPeriod: 14,
  rsiPeriod: 14,
  pullbackAtrTolerance: 0.25,
  rsiLongMin: 40,
  rsiLongMax: 70,
  rsiShortMin: 30,
  rsiShortMax: 60,
  volumeAvgPeriod: 20,
  maxOpeningRangeAtrMult: 1.5,
  stopAtrMult: 1.5,
  trailAtrMult: 1.5,
  partialTakeProfitR: 1.0,
  hardTargetR: 2.5,
  maxHoldHours: 12,
  takerFeePct: 0.055,
  slippagePct: 0.03,
  minStopCostMultiple: 3,
  preferLimitEntry: true,
  limitFallbackCandles: 2,
  riskPerTradePct: 0.5,
  maxTradesPerDay: 3,
  maxConsecutiveLosses: 2,
  dailyLossLimitPct: 2,
  maxOpenPerSymbol: 1,
  maxOpenTotal: 2,
  leverageCap: 3,
  liveMaxPositionUsd: 1000,
};

export interface OpeningRangeInfo {
  dateUtc: string;
  high: number;
  low: number;
  startTs: number;
  endTs: number;
  rangeSize: number;
  atrAtRange: number | null;
  skippedWide: boolean;
}

export interface ChartOverlayPoint {
  timestamp: number;
  ema200: number | null;
  donchianEntryHigh: number | null;
  donchianEntryLow: number | null;
  donchianExitHigh: number | null;
  donchianExitLow: number | null;
  trailingStop: number | null;
  superTrend: number | null;
  superTrendDirection: 'up' | 'down' | null;
  // Day Rider overlays
  ema20?: number | null;
  vwap?: number | null;
  orbHigh?: number | null;
  orbLow?: number | null;
}

export interface PairSignal {
  symbol: TradingPair;
  enabled: boolean;
  lastPrice: number | null;
  lastClosedClose: number | null;
  lastClosedTime: number | null;
  regime: 'long_only' | 'short_only' | 'unavailable';
  dailyClose: number | null;
  dailyEma: number | null;
  adx: number | null;
  adxPassing: boolean;
  atr: number | null;
  nextLongBreakout: number | null;
  nextShortBreakout: number | null;
  channelExitLong: number | null;
  channelExitShort: number | null;
  superTrendDirection: 'up' | 'down' | null;
  superTrendLevel: number | null;
  action: 'enter_long' | 'enter_short' | 'exit_long' | 'exit_short' | 'hold' | 'skip';
  reason: string;
  cooldownRemaining: number;
  cooldownSide: PositionSide | null;
}

export interface DayRiderSignal {
  symbol: TradingPair;
  enabled: boolean;
  lastPrice: number | null;
  lastClosedClose: number | null;
  lastClosedTime: number | null;
  trendGate: 'long' | 'short' | 'neutral' | 'unavailable';
  ema50_1h: number | null;
  ema200_1h: number | null;
  close1h: number | null;
  ema20_15m: number | null;
  vwap: number | null;
  atr15m: number | null;
  rsi15m: number | null;
  volume15m: number | null;
  volumeAvg15m: number | null;
  inSession: boolean;
  openingRange: OpeningRangeInfo | null;
  modeTriggered: 'A' | 'B' | null;
  action: 'enter_long' | 'enter_short' | 'exit_long' | 'exit_short' | 'hold' | 'skip';
  costGuardBlocked: boolean;
  costGuardReason: string | null;
  reason: string;
  pendingLimitOrder?: {
    orderId: string;
    side: PositionSide;
    price: number;
    mode: 'A' | 'B';
    candlesWaited: number;
  } | null;
}

export interface DayRiderDailyStats {
  dateUtc: string;
  tradesToday: number;
  consecutiveLossesToday: number;
  dailyStartingBalance: number | null;
  realizedPnlToday: number;
  dailyLossUsedPct: number;
  lockedForDay: boolean;
  lockReason: string | null;
  orbTakenLong: Record<string, boolean>;
  orbTakenShort: Record<string, boolean>;
}

export interface OpenPosition {
  symbol: TradingPair;
  side: PositionSide;
  size: number;
  entryPrice: number;
  markPrice: number;
  stopLoss: number | null;
  trailingStop: number | null;
  unrealizedPnl: number;
  leverage: number;
  marginMode: string;
  positionValue: number;
  liqPrice: number | null;
  updatedAt: number;
  strategyTag?: StrategyTag;
  dayRiderMode?: 'A' | 'B';
  partialTpDone?: boolean;
  targetPrice?: number | null;
}

export interface TradeRecord {
  id: string;
  timestamp: number;
  symbol: TradingPair;
  side: PositionSide;
  entryPrice: number;
  exitPrice: number;
  size: number;
  pnl: number;
  exitReason:
    | 'stop'
    | 'trail'
    | 'channel'
    | 'supertrend'
    | 'partial_1r'
    | 'target_2_5r'
    | 'breakeven'
    | 'time_12h'
    | 'emergency'
    | 'manual'
    | 'unknown';
  strategyTag?: StrategyTag;
  orderLinkId?: string;
  rMultiple?: number | null;
}

export interface LogEntry {
  id: string;
  timestamp: number;
  level: 'info' | 'trade' | 'warn' | 'error';
  symbol?: TradingPair | 'SYSTEM';
  message: string;
}

export interface AccountSummary {
  connected: boolean;
  keysConfigured: boolean;
  env: BybitEnv;
  walletBalance: number | null;
  availableBalance: number | null;
  unrealizedPnl: number | null;
  realizedPnlToday: number | null;
  dailyStartingBalance: number | null;
  error: string | null;
  lastSyncedAt: number | null;
}

export interface RateLimitEvent {
  timestamp: number;
  endpoint: string;
  statusCode: number | null;
  retCode: number | null;
  message: string;
  pauseSeconds: number;
}

export interface ApiUsageStats {
  requestsPerMinute: number;
  totalRequests: number;
  cacheHits: number;
  cacheMisses: number;
  dedupHits: number;
  cacheHitRatePct: number;
  queueLength: number;
  backoffActiveUntil: number | null;
  backoffLevel: number;
  lastRateLimitEvent: RateLimitEvent | null;
}

export interface BacktestProgress {
  running: boolean;
  phase: 'idle' | 'checking_cache' | 'fetching' | 'simulating' | 'done' | 'error';
  symbol: TradingPair | null;
  interval: Timeframe | null;
  completedSteps: number;
  totalSteps: number;
  pct: number;
  message: string;
  startedAt: number | null;
  updatedAt: number;
}

export interface ConnectionStatus {
  keysConfigured: boolean;
  env: BybitEnv;
  wsConnected: boolean;
  wsLastMessageAt: number | null;
  publicWsConnected: boolean;
  publicWsLastMessageAt: number | null;
  timeDriftMs: number | null;
  timeDriftWarning: boolean;
  marketDataSource: 'bybit_public' | 'unavailable';
  marketDataError: string | null;
  lastCandleSyncAt: number | null;
}

export interface TelegramNotificationPrefs {
  tradeOpened: boolean;
  stopLossMoved: boolean;
  tradeClosed: boolean;
  botLifecycle: boolean;
  warningsErrors: boolean;
  dailySummary: boolean;
  heartbeat: boolean;
}

export const DEFAULT_TELEGRAM_PREFS: TelegramNotificationPrefs = {
  tradeOpened: true,
  stopLossMoved: true,
  tradeClosed: true,
  botLifecycle: true,
  warningsErrors: true,
  dailySummary: true,
  heartbeat: true,
};

export interface TelegramStatus {
  configured: boolean;
  state: 'connected' | 'not_configured' | 'error';
  error: string | null;
  pollingActive: boolean;
  queueLength: number;
  lastSentAt: number | null;
  lastReceivedAt: number | null;
}

export interface DashboardSnapshot {
  activeStrategy: ActiveStrategy;
  activeStrategyLabel: string;
  status: BotStatus;
  entriesPaused: boolean;
  pauseReason: string | null;
  pausedUntil: number | null;
  consecutiveLosses: number;
  env: BybitEnv;
  settings: StrategySettings;
  dayRiderSettings: DayRiderSettings;
  dayRiderDailyStats: DayRiderDailyStats;
  account: AccountSummary;
  connection: ConnectionStatus;
  apiUsage: ApiUsageStats;
  telegram: {
    status: TelegramStatus;
    prefs: TelegramNotificationPrefs;
  };
  positions: OpenPosition[];
  signals: PairSignal[];
  dayRiderSignals: DayRiderSignal[];
  trades: TradeRecord[];
  logs: LogEntry[];
  instruments: Record<string, InstrumentInfo>;
  updatedAt: number;
}

export interface ChartResponse {
  activeStrategy: ActiveStrategy;
  symbol: TradingPair;
  timeframe: Timeframe;
  candles: Candle[];
  overlays: ChartOverlayPoint[];
  position: OpenPosition | null;
  signal: PairSignal | null;
  dayRiderSignal?: DayRiderSignal | null;
  openingRange?: OpeningRangeInfo | null;
  dataSource: 'bybit_public' | 'unavailable';
  error: string | null;
}

export interface TestConnectionResponse {
  ok: boolean;
  env: BybitEnv;
  walletBalance?: number;
  availableBalance?: number;
  timeDriftMs?: number;
  error?: string;
}

export interface BacktestTrade {
  id: number;
  symbol: TradingPair;
  side: PositionSide;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  size: number;
  grossPnl: number;
  fees: number;
  netPnl: number;
  returnPct: number;
  exitReason: 'stop' | 'trail' | 'channel' | 'supertrend' | 'end_of_test';
  half: 'first' | 'second';
}

export interface EquityPoint {
  timestamp: number;
  equity: number;
  drawdownPct: number;
}

export interface BacktestMetrics {
  label: string;
  startTime: number;
  endTime: number;
  startingEquity: number;
  endingEquity: number;
  totalReturnPct: number;
  numTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number | null;
  avgWin: number;
  avgLoss: number;
  maxDrawdownPct: number;
  totalFees: number;
}

export interface BacktestResult {
  strategyMode: StrategyMode;
  symbols: TradingPair[];
  years: number;
  dataSource: 'bybit_public';
  candleCountBySymbol: Record<string, number>;
  startTime: number;
  endTime: number;
  startingEquity: number;
  full: BacktestMetrics;
  firstHalf: BacktestMetrics;
  secondHalf: BacktestMetrics;
  equityCurve: EquityPoint[];
  trades: BacktestTrade[];
  splitTimestamp: number;
  settingsUsed: StrategySettings;
}

export interface DayRiderBacktestTrade {
  id: number;
  symbol: TradingPair;
  side: PositionSide;
  mode: 'A' | 'B';
  entryTime: number;
  exitTime: number;
  entryHourUtc: number;
  entryPrice: number;
  exitPrice: number;
  size: number;
  riskUsd: number;
  grossPnl: number;
  fees: number;
  slippageCost: number;
  netPnl: number;
  rMultiple: number;
  partialTpHit: boolean;
  exitReason: 'stop' | 'breakeven' | 'trail' | 'target_2_5r' | 'time_12h' | 'end_of_test';
  half: 'first' | 'second';
}

export interface DayRiderBucketMetrics {
  key: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  grossPnl: number;
  netPnl: number;
  avgR: number;
  expectancyR: number;
  profitFactor: number | null;
}

export interface DayRiderBacktestSummary {
  label: string;
  startTime: number;
  endTime: number;
  startingEquity: number;
  endingEquityNet: number;
  endingEquityGross: number;
  totalReturnNetPct: number;
  totalReturnGrossPct: number;
  numTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactorNet: number | null;
  profitFactorGross: number | null;
  avgR: number;
  expectancyR: number;
  maxDrawdownNetPct: number;
  maxDrawdownGrossPct: number;
  totalFees: number;
  totalSlippage: number;
  totalCosts: number;
  skippedByCostGuard: number;
}

export interface DayRiderBacktestResult {
  symbols: TradingPair[];
  days: number;
  mode: DayRiderMode;
  dataSource: 'bybit_public';
  candleCountBySymbol: Record<string, number>;
  startTime: number;
  endTime: number;
  splitTimestamp: number;
  startingEquity: number;
  full: DayRiderBacktestSummary;
  firstHalf: DayRiderBacktestSummary;
  secondHalf: DayRiderBacktestSummary;
  byMode: DayRiderBucketMetrics[];
  byPair: DayRiderBucketMetrics[];
  byHour: DayRiderBucketMetrics[];
  equityCurve: EquityPoint[];
  trades: DayRiderBacktestTrade[];
  settingsUsed: DayRiderSettings;
}

export function getActiveStrategyLabel(strategy: ActiveStrategy): string {
  return strategy === 'day_rider' ? 'Day Rider (15m-1H)' : 'Trend Rider (4H-1D)';
}
