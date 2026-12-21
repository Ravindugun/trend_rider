import type { Candle, Timeframe } from '../../src/types/trading';
import { timeframeToMs } from './strategy';

/**
 * Merges incoming candles into an existing array, deduplicating by timestamp
 * and keeping them sorted oldest -> newest.
 */
export function mergeCandles(existing: Candle[], incoming: Candle[], closedOnly = true): Candle[] {
  const byTs = new Map<number, Candle>();
  for (const c of existing) {
    if (!closedOnly || c.closed) {
      byTs.set(c.timestamp, c);
    }
  }
  for (const c of incoming) {
    if (!closedOnly || c.closed) {
      byTs.set(c.timestamp, c);
    }
  }
  return Array.from(byTs.values()).sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Computes how many candles are missing between the last cached closed candle
 * and the current closed candle boundary. Returns 0 when already up to date.
 */
export function countMissingClosedCandles(
  cachedClosed: Candle[],
  interval: Timeframe,
  nowMs: number = Date.now(),
): number {
  const tfMs = timeframeToMs(interval);
  const latestExpectedCloseStart = Math.floor(nowMs / tfMs) * tfMs - tfMs;
  if (cachedClosed.length === 0) return Number.POSITIVE_INFINITY;
  const lastTs = cachedClosed[cachedClosed.length - 1].timestamp;
  if (lastTs >= latestExpectedCloseStart) return 0;
  return Math.max(1, Math.floor((latestExpectedCloseStart - lastTs) / tfMs));
}

/**
 * Determines which historical range(s) are missing from the cached array
 * for a requested `[startTimeMs, endTimeMs]` window.
 */
export function findMissingRanges(
  cachedClosed: Candle[],
  interval: Timeframe,
  startTimeMs: number,
  endTimeMs: number,
): Array<{ start: number; end: number }> {
  const tfMs = timeframeToMs(interval);
  const latestClosedStart = Math.floor(endTimeMs / tfMs) * tfMs - tfMs;
  if (cachedClosed.length === 0) {
    return [{ start: startTimeMs, end: endTimeMs }];
  }

  const ranges: Array<{ start: number; end: number }> = [];
  const oldestTs = cachedClosed[0].timestamp;
  const newestTs = cachedClosed[cachedClosed.length - 1].timestamp;

  // Missing older history (with 1-candle tolerance)
  if (oldestTs > startTimeMs + tfMs) {
    ranges.push({ start: startTimeMs, end: oldestTs - 1 });
  }
  // Missing newer closed candles
  if (newestTs + tfMs <= latestClosedStart) {
    ranges.push({ start: newestTs + tfMs, end: endTimeMs });
  }

  return ranges;
}
