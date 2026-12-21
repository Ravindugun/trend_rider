import type { ApiUsageStats, RateLimitEvent, Timeframe } from '../../src/types/trading';

export const MAX_REQUESTS_PER_SECOND = 5;
export const BASE_BACKOFF_MS = 60_000; // 60s
export const MAX_BACKOFF_MS = 600_000; // 10 minutes
export const RATE_LIMIT_ALERT_COOLDOWN_MS = 30 * 60_000; // 30 minutes
export const BOUNDARY_SAFETY_DELAY_MS = 5_000; // Wait 5s after candle close

export interface RateLimitHeaders {
  limitStatus: number | null;
  resetTimestampMs: number | null;
}

/** Reads Bybit rate-limit headers safely when present. */
export function parseRateLimitHeaders(
  getHeader: (name: string) => string | null | undefined,
): RateLimitHeaders {
  const rawStatus = getHeader('x-bapi-limit-status');
  const rawReset = getHeader('x-bapi-limit-reset-timestamp');

  const limitStatus = rawStatus !== null && rawStatus !== undefined && rawStatus !== ''
    ? Number(rawStatus)
    : null;
  const resetTimestampMs = rawReset !== null && rawReset !== undefined && rawReset !== ''
    ? Number(rawReset)
    : null;

  return {
    limitStatus: limitStatus !== null && Number.isFinite(limitStatus) ? limitStatus : null,
    resetTimestampMs: resetTimestampMs !== null && Number.isFinite(resetTimestampMs) && resetTimestampMs > 0
      ? resetTimestampMs
      : null,
  };
}

/** Returns true when an HTTP status code or Bybit retCode indicates rate limiting / temporary block. */
export function isRateLimitError(statusCode: number | null, retCode: number | null): boolean {
  if (retCode === 10006) return true;
  if (statusCode === 429 || statusCode === 403) return true;
  return false;
}

/**
 * Exponential backoff:
 *   level 0 -> 60s
 *   level 1 -> 120s
 *   level 2 -> 240s
 *   level 3 -> 480s
 *   level 4+ -> 600s (10 min cap)
 */
export function computeBackoffDelayMs(
  backoffLevel: number,
  resetTimestampMs?: number | null,
  nowMs: number = Date.now(),
): number {
  const exp = BASE_BACKOFF_MS * Math.pow(2, Math.max(0, backoffLevel));
  let delay = Math.min(MAX_BACKOFF_MS, exp);
  if (resetTimestampMs && resetTimestampMs > nowMs) {
    const headerWait = resetTimestampMs - nowMs + 1_000; // +1s safety buffer
    delay = Math.min(MAX_BACKOFF_MS, Math.max(delay, headerWait));
  }
  return Math.round(delay);
}

/**
 * Computes delay until the next closed UTC candle boundary + 5s safety delay.
 * For '240' (4H): 00:00, 04:00, 08:00, 12:00, 16:00, 20:00 UTC + 5s.
 * For 'D' (1D): 00:00 UTC + 5s.
 * For '60' (1H): top of each hour UTC + 5s.
 */
export function computeNextCandleCloseDelayMs(
  timeframe: Timeframe,
  nowMs: number = Date.now(),
  safetyDelayMs: number = BOUNDARY_SAFETY_DELAY_MS,
): { nextRunAt: number; delayMs: number } {
  const stepMs =
    timeframe === 'D'
      ? 86_400_000
      : timeframe === '60'
        ? 3_600_000
        : timeframe === '15'
          ? 15 * 60_000
          : 4 * 3_600_000;
  // Find the most recent boundary whose safety-delayed execution time is still in the future, or advance one step
  const currentBoundary = Math.floor(nowMs / stepMs) * stepMs;
  let target = currentBoundary + safetyDelayMs;
  if (target <= nowMs + 250) {
    target = currentBoundary + stepMs + safetyDelayMs;
  }
  return { nextRunAt: target, delayMs: Math.max(250, target - nowMs) };
}

/**
 * Anti-spam gate for Telegram rate-limit alerts:
 * - Warning sent at most once per 30 minutes
 * - Recovery sent exactly once when calls succeed again after an active rate-limit period
 */
export class RateLimitAlertGate {
  private lastWarnAt: number | null = null;
  private active = false;
  private cooldownMs: number;

  constructor(cooldownMs: number = RATE_LIMIT_ALERT_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs;
  }

  public shouldSendWarning(nowMs: number = Date.now()): boolean {
    this.active = true;
    if (this.lastWarnAt !== null && nowMs - this.lastWarnAt < this.cooldownMs) {
      return false;
    }
    this.lastWarnAt = nowMs;
    return true;
  }

  public shouldSendRecovery(): boolean {
    if (!this.active) return false;
    this.active = false;
    return true;
  }

  public isActive(): boolean {
    return this.active;
  }
}

export interface RateLimiterCallbacks {
  onRateLimit?: (event: RateLimitEvent) => void;
  onRecovered?: () => void;
}

export interface RateLimiterOptions {
  maxPerSecond?: number;
  minJitterMs?: number;
  maxJitterMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  callbacks?: RateLimiterCallbacks;
}

interface QueuedTask {
  run: () => Promise<void>;
}

/**
 * Global rate limiter, header-aware circuit breaker, request deduplicator,
 * and usage tracker for ALL Bybit REST calls (public and private).
 */
export class BybitRateLimiter {
  private maxPerSecond: number;
  private minIntervalMs: number;
  private minJitterMs: number;
  private maxJitterMs: number;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private random: () => number;
  private callbacks: RateLimiterCallbacks;

  private queue: QueuedTask[] = [];
  private processing = false;
  private requestTimestamps: number[] = [];
  private totalRequests = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private dedupHits = 0;
  private lastDispatchAt = 0;

  private backoffActiveUntil: number | null = null;
  private backoffLevel = 0;
  private lastRateLimitEvent: RateLimitEvent | null = null;
  private headerCooldownUntil = 0;
  private wasRateLimited = false;

  private inflight = new Map<string, Promise<unknown>>();

  constructor(options: RateLimiterOptions = {}) {
    this.maxPerSecond = Math.max(1, options.maxPerSecond ?? MAX_REQUESTS_PER_SECOND);
    this.minIntervalMs = Math.ceil(1000 / this.maxPerSecond);
    this.minJitterMs = options.minJitterMs ?? 15;
    this.maxJitterMs = options.maxJitterMs ?? 60;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = options.random ?? Math.random;
    this.callbacks = options.callbacks ?? {};
  }

  public recordCacheHit(count = 1): void {
    this.cacheHits += count;
  }

  public recordCacheMiss(count = 1): void {
    this.cacheMisses += count;
  }

  public isBackedOff(): boolean {
    return this.backoffActiveUntil !== null && this.backoffActiveUntil > this.now();
  }

  public getBackoffRemainingMs(): number {
    if (this.backoffActiveUntil === null) return 0;
    return Math.max(0, this.backoffActiveUntil - this.now());
  }

  /**
   * Deduplicates concurrent identical calls (e.g., identical kline ranges).
   * If a request with the same key is already in flight, reuses its Promise.
   */
  public deduplicate<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) {
      this.dedupHits += 1;
      this.cacheHits += 1;
      return existing as Promise<T>;
    }
    const p = fn().finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, p);
    return p;
  }

  /**
   * Updates pacing based on Bybit's `X-Bapi-Limit-Status` and `X-Bapi-Limit-Reset-Timestamp`.
   */
  public observeHeaders(headers: RateLimitHeaders): void {
    const now = this.now();
    if (headers.limitStatus !== null && headers.limitStatus <= 2 && headers.resetTimestampMs) {
      const waitUntil = Math.min(now + MAX_BACKOFF_MS, headers.resetTimestampMs + 500);
      if (waitUntil > this.headerCooldownUntil) {
        this.headerCooldownUntil = waitUntil;
      }
    }
  }

  /**
   * Trips the global pause window after a 10006 / HTTP 403 / HTTP 429 error.
   * Returns the pause duration in milliseconds.
   */
  public triggerRateLimitBackoff(params: {
    endpoint: string;
    statusCode: number | null;
    retCode: number | null;
    message: string;
    resetTimestampMs?: number | null;
  }): number {
    const now = this.now();
    const delayMs = computeBackoffDelayMs(this.backoffLevel, params.resetTimestampMs, now);
    const until = now + delayMs;

    // Never shorten an existing longer backoff
    if (this.backoffActiveUntil === null || until > this.backoffActiveUntil) {
      this.backoffActiveUntil = until;
    }
    this.backoffLevel = Math.min(this.backoffLevel + 1, 6);
    this.wasRateLimited = true;

    const event: RateLimitEvent = {
      timestamp: now,
      endpoint: params.endpoint,
      statusCode: params.statusCode,
      retCode: params.retCode,
      message: params.message,
      pauseSeconds: Math.round(delayMs / 1000),
    };
    this.lastRateLimitEvent = event;
    this.callbacks.onRateLimit?.(event);
    return delayMs;
  }

  /** Marks a successful REST call; clears backoff and emits recovery event once. */
  public recordSuccess(): void {
    if (this.backoffActiveUntil !== null && this.backoffActiveUntil <= this.now()) {
      this.backoffActiveUntil = null;
    }
    if (this.wasRateLimited) {
      this.wasRateLimited = false;
      this.backoffLevel = 0;
      this.backoffActiveUntil = null;
      this.callbacks.onRecovered?.();
    }
  }

  /**
   * Enqueues any Bybit REST operation through the single global queue.
   * Honors 5 req/s cap, random jitter, header reset pauses, and global backoff.
   */
  public schedule<T>(fn: () => Promise<T>, options?: { minDelayBeforeMs?: number }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        run: async () => {
          try {
            await this.waitForSlot(options?.minDelayBeforeMs ?? 0);
            const result = await fn();
            resolve(result);
          } catch (err) {
            reject(err);
          }
        },
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        await next.run();
      }
    } finally {
      this.processing = false;
    }
  }

  private async waitForSlot(extraMinDelayMs: number): Promise<void> {
    while (true) {
      const now = this.now();

      // 1. Honor global rate-limit backoff window (10006 / 403 / 429)
      if (this.backoffActiveUntil !== null && now < this.backoffActiveUntil) {
        await this.sleep(this.backoffActiveUntil - now);
        continue;
      }

      // 2. Honor X-Bapi-Limit-Reset-Timestamp when quota is nearly exhausted
      if (now < this.headerCooldownUntil) {
        await this.sleep(this.headerCooldownUntil - now);
        continue;
      }

      // 3. Enforce sliding 1-second window cap (max 5 requests per second) while keeping 60s history
      const oneMinAgo = now - 60_000;
      if (this.requestTimestamps.length > 0 && this.requestTimestamps[0] <= oneMinAgo) {
        this.requestTimestamps = this.requestTimestamps.filter((ts) => ts > oneMinAgo);
      }
      const oneSecAgo = now - 1_000;
      let countLastSec = 0;
      let oldestInSec = now;
      for (let i = this.requestTimestamps.length - 1; i >= 0; i--) {
        const ts = this.requestTimestamps[i];
        if (ts > oneSecAgo) {
          countLastSec += 1;
          oldestInSec = ts;
        } else {
          break;
        }
      }
      if (countLastSec >= this.maxPerSecond) {
        const waitMs = Math.max(20, oldestInSec + 1_000 - now + 15);
        await this.sleep(waitMs);
        continue;
      }

      // 4. Enforce minimum spacing + small random jitter (and optional caller extra delay)
      const requiredSpacing = Math.max(this.minIntervalMs, extraMinDelayMs);
      const jitter = this.minJitterMs + this.random() * Math.max(0, this.maxJitterMs - this.minJitterMs);
      const elapsedSinceLast = now - this.lastDispatchAt;
      if (this.lastDispatchAt > 0 && elapsedSinceLast < requiredSpacing + jitter) {
        await this.sleep(Math.ceil(requiredSpacing + jitter - elapsedSinceLast));
        continue;
      }

      // Slot acquired
      const dispatchAt = this.now();
      this.lastDispatchAt = dispatchAt;
      this.requestTimestamps.push(dispatchAt);
      this.totalRequests += 1;
      return;
    }
  }

  public getStats(): ApiUsageStats {
    const now = this.now();
    const oneMinAgo = now - 60_000;
    this.requestTimestamps = this.requestTimestamps.filter((ts) => ts > oneMinAgo);
    const totalLookups = this.cacheHits + this.cacheMisses;
    const hitRate = totalLookups > 0 ? (this.cacheHits / totalLookups) * 100 : 100;

    return {
      requestsPerMinute: this.requestTimestamps.length,
      totalRequests: this.totalRequests,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      dedupHits: this.dedupHits,
      cacheHitRatePct: Math.round(hitRate * 10) / 10,
      queueLength: this.queue.length,
      backoffActiveUntil:
        this.backoffActiveUntil !== null && this.backoffActiveUntil > now
          ? this.backoffActiveUntil
          : null,
      backoffLevel: this.backoffLevel,
      lastRateLimitEvent: this.lastRateLimitEvent,
    };
  }
}
