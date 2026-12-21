import fs from 'fs';
import path from 'path';
import {
  DEFAULT_DAY_RIDER_SETTINGS,
  DEFAULT_SETTINGS,
  DEFAULT_TELEGRAM_PREFS,
  type ActiveStrategy,
  type BotStatus,
  type BybitEnv,
  type DayRiderDailyStats,
  type DayRiderSettings,
  type LogEntry,
  type PositionSide,
  type StrategySettings,
  type TelegramNotificationPrefs,
  type TradingPair,
} from '../src/types/trading';

export interface TrackedPositionState {
  symbol: TradingPair;
  side: PositionSide;
  entryPrice: number;
  trailingStop: number;
  highestHighSinceEntry: number;
  lowestLowSinceEntry: number;
  openedAt: number;
  lastUpdatedCandleTime: number;
}

export interface DayRiderTrackedPositionState {
  symbol: TradingPair;
  side: PositionSide;
  mode: 'A' | 'B';
  entryPrice: number;
  initialStop: number;
  trailingStop: number;
  stopDistance: number;
  initialQty: number;
  remainingQty: number;
  riskUsd: number;
  highestHighSinceEntry: number;
  lowestLowSinceEntry: number;
  openedAt: number;
  lastUpdatedCandleTime: number;
  partialTpDone: boolean;
  targetPrice: number;
  orderLinkId: string;
}

export interface PendingLimitEntry {
  symbol: TradingPair;
  side: PositionSide;
  mode: 'A' | 'B';
  orderId: string;
  orderLinkId: string;
  price: number;
  qty: number;
  stopLoss: number;
  riskUsd: number;
  createdAt: number;
  createdCandleTime: number;
  candlesWaited: number;
}

export interface PersistedCooldown {
  side: PositionSide;
  stoppedAtCandleTime: number;
  candlesSinceStop: number;
}

export interface PersistedState {
  activeStrategy: ActiveStrategy;
  env: BybitEnv;
  botStatus: BotStatus;
  entriesPaused: boolean;
  pauseReason: string | null;
  pausedUntil: number | null;
  settings: StrategySettings;
  dayRiderSettings: DayRiderSettings;
  dayRiderDailyStats: DayRiderDailyStats;
  dayRiderTrackedPositions: Record<string, DayRiderTrackedPositionState>;
  pendingLimitOrders: Record<string, PendingLimitEntry>;
  telegramPrefs: TelegramNotificationPrefs;
  lastDailySummaryDate: string | null;
  lastTelegramSentAt: number | null;
  dailyStartingBalance: number | null;
  dailyBaselineDate: string | null; // YYYY-MM-DD UTC
  consecutiveLosses: number;
  trackedPositions: Record<string, TrackedPositionState>;
  cooldowns: Record<string, PersistedCooldown>;
  lastEvaluatedCandleTime: Record<string, number>;
  lastDayRiderEvaluatedCandleTime: Record<string, number>;
  logs: LogEntry[];
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.resolve(DATA_DIR, 'state.json');
const MAX_LOGS = 250;

function getDefaultEnv(): BybitEnv {
  const raw = (process.env.BYBIT_ENV ?? 'demo').trim().toLowerCase();
  return raw === 'mainnet' ? 'mainnet' : 'demo';
}

export function createInitialDayRiderDailyStats(): DayRiderDailyStats {
  return {
    dateUtc: new Date().toISOString().slice(0, 10),
    tradesToday: 0,
    consecutiveLossesToday: 0,
    dailyStartingBalance: null,
    realizedPnlToday: 0,
    dailyLossUsedPct: 0,
    lockedForDay: false,
    lockReason: null,
    orbTakenLong: {},
    orbTakenShort: {},
  };
}

export function createInitialState(): PersistedState {
  return {
    activeStrategy: 'trend_rider',
    env: getDefaultEnv(),
    botStatus: 'stopped',
    entriesPaused: false,
    pauseReason: null,
    pausedUntil: null,
    settings: { ...DEFAULT_SETTINGS, enabledPairs: { ...DEFAULT_SETTINGS.enabledPairs } },
    dayRiderSettings: {
      ...DEFAULT_DAY_RIDER_SETTINGS,
      enabledPairs: { ...DEFAULT_DAY_RIDER_SETTINGS.enabledPairs },
    },
    dayRiderDailyStats: createInitialDayRiderDailyStats(),
    dayRiderTrackedPositions: {},
    pendingLimitOrders: {},
    telegramPrefs: { ...DEFAULT_TELEGRAM_PREFS },
    lastDailySummaryDate: null,
    lastTelegramSentAt: null,
    dailyStartingBalance: null,
    dailyBaselineDate: null,
    consecutiveLosses: 0,
    trackedPositions: {},
    cooldowns: {},
    lastEvaluatedCandleTime: {},
    lastDayRiderEvaluatedCandleTime: {},
    logs: [],
  };
}

export class StateStore {
  public state: PersistedState;

  constructor() {
    this.state = this.load();
  }

  private load(): PersistedState {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const raw = fs.readFileSync(STATE_FILE, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        const init = createInitialState();
        return {
          ...init,
          ...parsed,
          activeStrategy: parsed.activeStrategy === 'day_rider' ? 'day_rider' : 'trend_rider',
          settings: {
            ...init.settings,
            ...(parsed.settings ?? {}),
            enabledPairs: {
              ...init.settings.enabledPairs,
              ...(parsed.settings?.enabledPairs ?? {}),
            },
          },
          dayRiderSettings: {
            ...init.dayRiderSettings,
            ...(parsed.dayRiderSettings ?? {}),
            enabledPairs: {
              ...init.dayRiderSettings.enabledPairs,
              ...(parsed.dayRiderSettings?.enabledPairs ?? {}),
            },
          },
          dayRiderDailyStats: {
            ...init.dayRiderDailyStats,
            ...(parsed.dayRiderDailyStats ?? {}),
            orbTakenLong: parsed.dayRiderDailyStats?.orbTakenLong ?? {},
            orbTakenShort: parsed.dayRiderDailyStats?.orbTakenShort ?? {},
          },
          dayRiderTrackedPositions: parsed.dayRiderTrackedPositions ?? {},
          pendingLimitOrders: parsed.pendingLimitOrders ?? {},
          telegramPrefs: {
            ...init.telegramPrefs,
            ...(parsed.telegramPrefs ?? {}),
          },
          entriesPaused: Boolean(parsed.entriesPaused),
          trackedPositions: parsed.trackedPositions ?? {},
          cooldowns: parsed.cooldowns ?? {},
          lastEvaluatedCandleTime: parsed.lastEvaluatedCandleTime ?? {},
          lastDayRiderEvaluatedCandleTime: parsed.lastDayRiderEvaluatedCandleTime ?? {},
          logs: Array.isArray(parsed.logs) ? parsed.logs.slice(0, MAX_LOGS) : [],
        };
      }
    } catch (err) {
      console.error('[StateStore] Failed to load state.json, starting fresh:', err instanceof Error ? err.message : err);
    }
    return createInitialState();
  }

  public save(): void {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      const tmpFile = path.resolve(DATA_DIR, 'state.json.tmp');
      if (!tmpFile.startsWith(DATA_DIR + path.sep) || !STATE_FILE.startsWith(DATA_DIR + path.sep)) {
        throw new Error('Invalid state file path');
      }
      fs.writeFileSync(tmpFile, JSON.stringify(this.state, null, 2), 'utf-8');
      fs.renameSync(tmpFile, STATE_FILE);
    } catch (err) {
      console.error('[StateStore] Failed to persist state.json:', err instanceof Error ? err.message : err);
    }
  }

  public addLog(level: LogEntry['level'], message: string, symbol: LogEntry['symbol'] = 'SYSTEM'): LogEntry {
    const entry: LogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now(),
      level,
      symbol,
      message,
    };
    this.state.logs.unshift(entry);
    if (this.state.logs.length > MAX_LOGS) {
      this.state.logs.length = MAX_LOGS;
    }
    this.save();
    return entry;
  }
}
