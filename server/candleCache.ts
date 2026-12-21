import fs from 'fs';
import path from 'path';
import type { Candle, Timeframe, TradingPair } from '../src/types/trading';
import { mergeCandles } from './core/candleCacheUtils';

interface PersistedCandleCacheFile {
  version: number;
  updatedAt: number;
  lastDailyFetchDate: string | null;
  series: Record<string, Candle[]>; // key: `${symbol}:${interval}`
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CACHE_FILE = path.resolve(DATA_DIR, 'candles-cache.json');
const MAX_CACHED_CANDLES_PER_SERIES = 10_000; // >104 days of 15m, ~4.5y of 4H, ~27y of 1D

/**
 * Persistent closed-candle cache backed by `./data/candles-cache.json`.
 * Live forming candles from WebSocket are held separately in memory so
 * unfinished bars can never corrupt the persisted closed-candle store.
 */
export class CandleCache {
  private closedSeries = new Map<string, Candle[]>();
  private formingCandles = new Map<string, Candle>();
  private lastDailyFetchDate: string | null = null;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.load();
  }

  private key(symbol: TradingPair, interval: Timeframe): string {
    return `${symbol}:${interval}`;
  }

  private load(): void {
    try {
      if (!fs.existsSync(CACHE_FILE)) return;
      const raw = fs.readFileSync(CACHE_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedCandleCacheFile>;
      if (typeof parsed.lastDailyFetchDate === 'string') {
        this.lastDailyFetchDate = parsed.lastDailyFetchDate;
      }
      if (parsed.series && typeof parsed.series === 'object') {
        for (const [k, arr] of Object.entries(parsed.series)) {
          if (Array.isArray(arr)) {
            const clean = arr
              .filter(
                (c): c is Candle =>
                  c !== null &&
                  typeof c === 'object' &&
                  typeof c.timestamp === 'number' &&
                  Number.isFinite(c.close),
              )
              .map((c) => ({ ...c, closed: true }));
            this.closedSeries.set(k, mergeCandles([], clean, true).slice(-MAX_CACHED_CANDLES_PER_SERIES));
          }
        }
      }
    } catch (err) {
      console.error('[CandleCache] Failed to load candles-cache.json, starting empty:', err instanceof Error ? err.message : err);
    }
  }

  private scheduleSave(immediate = false): void {
    if (immediate) {
      if (this.saveTimer) {
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
      }
      this.flush();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 1_000);
  }

  public flush(): void {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      const seriesObj: Record<string, Candle[]> = {};
      for (const [k, candles] of this.closedSeries.entries()) {
        seriesObj[k] = candles;
      }
      const payload: PersistedCandleCacheFile = {
        version: 1,
        updatedAt: Date.now(),
        lastDailyFetchDate: this.lastDailyFetchDate,
        series: seriesObj,
      };
      const tmpFile = path.resolve(DATA_DIR, 'candles-cache.json.tmp');
      if (!tmpFile.startsWith(DATA_DIR + path.sep) || !CACHE_FILE.startsWith(DATA_DIR + path.sep)) {
        throw new Error('Invalid candle cache path');
      }
      fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf-8');
      fs.renameSync(tmpFile, CACHE_FILE);
    } catch (err) {
      console.error('[CandleCache] Failed to persist candles-cache.json:', err instanceof Error ? err.message : err);
    }
  }

  public getLastDailyFetchDate(): string | null {
    return this.lastDailyFetchDate;
  }

  public setLastDailyFetchDate(dateUtc: string): void {
    this.lastDailyFetchDate = dateUtc;
    this.scheduleSave(false);
  }

  /** Returns cached CLOSED candles sorted oldest -> newest. */
  public getClosed(symbol: TradingPair, interval: Timeframe): Candle[] {
    return this.closedSeries.get(this.key(symbol, interval)) ?? [];
  }

  /** Returns closed candles plus the latest forming candle (if newer) for live chart display. */
  public getWithForming(symbol: TradingPair, interval: Timeframe): Candle[] {
    const closed = this.getClosed(symbol, interval);
    const forming = this.formingCandles.get(this.key(symbol, interval));
    if (!forming) return closed;
    const lastClosedTs = closed.at(-1)?.timestamp ?? -1;
    if (forming.timestamp > lastClosedTs) {
      return [...closed, forming];
    }
    return closed;
  }

  /** Returns closed candles in `[startTimeMs, endTimeMs]`. */
  public getRange(symbol: TradingPair, interval: Timeframe, startTimeMs: number, endTimeMs: number): Candle[] {
    const all = this.getClosed(symbol, interval);
    return all.filter((c) => c.timestamp >= startTimeMs && c.timestamp <= endTimeMs);
  }

  /** Merges incoming REST or WS candles; only closed candles are persisted. */
  public upsertCandles(symbol: TradingPair, interval: Timeframe, incoming: Candle[], immediatePersist = false): Candle[] {
    const k = this.key(symbol, interval);
    const closedIncoming = incoming.filter((c) => c.closed);
    const formingIncoming = incoming.filter((c) => !c.closed).sort((a, b) => a.timestamp - b.timestamp).at(-1);

    if (formingIncoming) {
      const existingForming = this.formingCandles.get(k);
      if (!existingForming || formingIncoming.timestamp >= existingForming.timestamp) {
        this.formingCandles.set(k, formingIncoming);
      }
    }

    if (closedIncoming.length > 0) {
      const existing = this.closedSeries.get(k) ?? [];
      const merged = mergeCandles(existing, closedIncoming, true).slice(-MAX_CACHED_CANDLES_PER_SERIES);
      this.closedSeries.set(k, merged);

      const newestClosedTs = merged.at(-1)?.timestamp ?? -1;
      const curForming = this.formingCandles.get(k);
      if (curForming && curForming.timestamp <= newestClosedTs) {
        this.formingCandles.delete(k);
      }
      this.scheduleSave(immediatePersist);
      return merged;
    }

    return this.closedSeries.get(k) ?? [];
  }

  /** Handles a single live WebSocket kline update (either forming or newly confirmed). */
  public applyWsKline(symbol: TradingPair, interval: Timeframe, candle: Candle): { justClosed: boolean } {
    const k = this.key(symbol, interval);
    if (!candle.closed) {
      this.formingCandles.set(k, candle);
      return { justClosed: false };
    }

    const existing = this.closedSeries.get(k) ?? [];
    const prevLastTs = existing.at(-1)?.timestamp ?? -1;
    this.upsertCandles(symbol, interval, [candle], false);
    return { justClosed: candle.timestamp > prevLastTs };
  }

  public getNewestClosedTimestamp(symbol: TradingPair, interval: Timeframe): number | null {
    const series = this.closedSeries.get(this.key(symbol, interval));
    return series && series.length > 0 ? series[series.length - 1].timestamp : null;
  }

  public getOldestClosedTimestamp(symbol: TradingPair, interval: Timeframe): number | null {
    const series = this.closedSeries.get(this.key(symbol, interval));
    return series && series.length > 0 ? series[0].timestamp : null;
  }

  public dispose(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.flush();
    }
  }
}
