import crypto from 'crypto';
import type {
  ApiUsageStats,
  BybitEnv,
  Candle,
  InstrumentInfo,
  OpenPosition,
  PositionSide,
  Timeframe,
  TradeRecord,
  TradingPair,
} from '../src/types/trading';
import {
  BybitRateLimiter,
  isRateLimitError,
  parseRateLimitHeaders,
  type RateLimiterCallbacks,
} from './core/rateLimiter';
import { parseStrategyFromOrderLinkId } from './core/dayRider';
import { formatByStep, roundPriceToTick, roundQtyToStep } from './core/rounding';
import { timeframeToMs } from './core/strategy';

export interface BybitApiResponse<T = Record<string, unknown>> {
  retCode: number;
  retMsg: string;
  result: T;
  time: number;
}

const RECV_WINDOW = '5000';
const PUBLIC_REST_BASE = 'https://api.bybit.com';
const DEMO_REST_BASE = 'https://api-demo.bybit.com';
const MAINNET_REST_BASE = 'https://api.bybit.com';

export function getPrivateRestBase(env: BybitEnv): string {
  return env === 'mainnet' ? MAINNET_REST_BASE : DEMO_REST_BASE;
}

export function getPrivateWsUrl(env: BybitEnv): string {
  return env === 'mainnet'
    ? 'wss://stream.bybit.com/v5/private'
    : 'wss://stream-demo.bybit.com/v5/private';
}

export function getPublicWsUrl(): string {
  return 'wss://stream.bybit.com/v5/public/linear';
}

/**
 * Generates Bybit V5 HMAC-SHA256 signature:
 *   HMAC_SHA256(secret, timestamp + apiKey + recvWindow + payload)
 * where payload is queryString for GET or raw JSON string for POST.
 */
export function signBybitRequest(params: {
  secret: string;
  timestamp: string;
  apiKey: string;
  recvWindow: string;
  payload: string;
}): string {
  const preSign = `${params.timestamp}${params.apiKey}${params.recvWindow}${params.payload}`;
  return crypto.createHmac('sha256', params.secret).update(preSign).digest('hex');
}

export class BybitApiError extends Error {
  public retCode: number;
  public retMsg: string;

  constructor(retCode: number, retMsg: string, context?: string) {
    super(context ? `${context}: Bybit error ${retCode} — ${retMsg}` : `Bybit error ${retCode} — ${retMsg}`);
    this.name = 'BybitApiError';
    this.retCode = retCode;
    this.retMsg = retMsg;
  }
}

const MAX_RATE_LIMIT_RETRIES = 3;
const INSTRUMENT_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PAGINATION_DELAY_MS = 300; // At least 300ms between paginated historical kline chunks

export class BybitClient {
  private env: BybitEnv;
  private onErrorLog: (msg: string, symbol?: TradingPair | 'SYSTEM', isRateLimit?: boolean) => void;
  private instrumentsCache = new Map<TradingPair, { info: InstrumentInfo; cachedAt: number }>();
  private limiter: BybitRateLimiter;

  constructor(
    env: BybitEnv,
    onErrorLog: (msg: string, symbol?: TradingPair | 'SYSTEM', isRateLimit?: boolean) => void,
    rateLimitCallbacks?: RateLimiterCallbacks,
  ) {
    this.env = env;
    this.onErrorLog = onErrorLog;
    this.limiter = new BybitRateLimiter({
      maxPerSecond: 5,
      minJitterMs: 15,
      maxJitterMs: 60,
      callbacks: rateLimitCallbacks,
    });
  }

  public getApiUsageStats(): ApiUsageStats {
    return this.limiter.getStats();
  }

  public recordCacheHit(count = 1): void {
    this.limiter.recordCacheHit(count);
  }

  public recordCacheMiss(count = 1): void {
    this.limiter.recordCacheMiss(count);
  }

  public isRateLimitBackedOff(): boolean {
    return this.limiter.isBackedOff();
  }

  public setEnv(env: BybitEnv): void {
    this.env = env;
  }

  public getEnv(): BybitEnv {
    return this.env;
  }

  public hasCredentials(): boolean {
    const key = (process.env.BYBIT_API_KEY ?? '').trim();
    const secret = (process.env.BYBIT_API_SECRET ?? '').trim();
    return key.length > 0 && secret.length > 0;
  }

  private getCredentials(): { apiKey: string; apiSecret: string } {
    const apiKey = (process.env.BYBIT_API_KEY ?? '').trim();
    const apiSecret = (process.env.BYBIT_API_SECRET ?? '').trim();
    if (!apiKey || !apiSecret) {
      throw new Error('BYBIT_API_KEY and BYBIT_API_SECRET are not configured in server environment variables.');
    }
    return { apiKey, apiSecret };
  }

  private async publicGet<T>(
    endpoint: string,
    params: Record<string, string | number>,
    options?: { minDelayBeforeMs?: number; attempt?: number },
  ): Promise<T> {
    const attempt = options?.attempt ?? 0;
    const qs = new URLSearchParams(
      Object.entries(params).map(([k, v]) => [k, String(v)]),
    ).toString();
    const url = `${PUBLIC_REST_BASE}${endpoint}${qs ? `?${qs}` : ''}`;

    const outcome = await this.limiter.schedule(
      async (): Promise<{ ok: true; result: T } | { ok: false; retry: true; error: Error }> => {
        const res = await fetch(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        });

        const rlHeaders = parseRateLimitHeaders((name) => res.headers.get(name));
        this.limiter.observeHeaders(rlHeaders);

        if (!res.ok) {
          if (isRateLimitError(res.status, null)) {
            const msg = `Bybit public HTTP ${res.status} on ${endpoint}`;
            this.limiter.triggerRateLimitBackoff({
              endpoint,
              statusCode: res.status,
              retCode: null,
              message: msg,
              resetTimestampMs: rlHeaders.resetTimestampMs,
            });
            this.onErrorLog(msg, 'SYSTEM', true);
            if (attempt < MAX_RATE_LIMIT_RETRIES) {
              return { ok: false, retry: true, error: new Error(msg) };
            }
            throw new Error(msg);
          }
          const msg = `Bybit public HTTP ${res.status} on ${endpoint}`;
          this.onErrorLog(msg, 'SYSTEM', false);
          throw new Error(msg);
        }

        const data = (await res.json()) as BybitApiResponse<T>;
        if (data.retCode !== 0) {
          const msg = `Bybit public ${endpoint} failed (${data.retCode}): ${data.retMsg}`;
          if (isRateLimitError(res.status, data.retCode)) {
            this.limiter.triggerRateLimitBackoff({
              endpoint,
              statusCode: res.status,
              retCode: data.retCode,
              message: msg,
              resetTimestampMs: rlHeaders.resetTimestampMs,
            });
            this.onErrorLog(msg, 'SYSTEM', true);
            if (attempt < MAX_RATE_LIMIT_RETRIES) {
              return { ok: false, retry: true, error: new BybitApiError(data.retCode, data.retMsg, endpoint) };
            }
            throw new BybitApiError(data.retCode, data.retMsg, endpoint);
          }
          this.onErrorLog(msg, 'SYSTEM', false);
          throw new BybitApiError(data.retCode, data.retMsg, endpoint);
        }

        this.limiter.recordSuccess();
        return { ok: true, result: data.result };
      },
      { minDelayBeforeMs: options?.minDelayBeforeMs },
    );

    if (outcome.ok) {
      return outcome.result;
    }
    // Global limiter already armed the exponential backoff window; re-enqueueing waits for it.
    return this.publicGet<T>(endpoint, params, {
      minDelayBeforeMs: options?.minDelayBeforeMs,
      attempt: attempt + 1,
    });
  }

  private async privateRequest<T>(
    method: 'GET' | 'POST',
    endpoint: string,
    params: Record<string, unknown> = {},
    symbolContext?: TradingPair,
    attempt = 0,
  ): Promise<T> {
    const { apiKey, apiSecret } = this.getCredentials();
    const base = getPrivateRestBase(this.env);

    const outcome = await this.limiter.schedule(
      async (): Promise<{ ok: true; result: T } | { ok: false; retry: true; error: Error }> => {
        // Compute fresh timestamp & signature right when the slot executes (after any backoff wait)
        const timestamp = Date.now().toString();
        let url = `${base}${endpoint}`;
        let payload = '';
        let body: string | undefined;

        if (method === 'GET') {
          const qs = new URLSearchParams(
            Object.entries(params)
              .filter(([, v]) => v !== undefined && v !== null)
              .map(([k, v]) => [k, String(v)]),
          ).toString();
          payload = qs;
          if (qs) url += `?${qs}`;
        } else {
          body = JSON.stringify(params);
          payload = body;
        }

        const signature = signBybitRequest({
          secret: apiSecret,
          timestamp,
          apiKey,
          recvWindow: RECV_WINDOW,
          payload,
        });

        const headers: Record<string, string> = {
          'X-BAPI-API-KEY': apiKey,
          'X-BAPI-TIMESTAMP': timestamp,
          'X-BAPI-SIGN': signature,
          'X-BAPI-RECV-WINDOW': RECV_WINDOW,
          Accept: 'application/json',
        };
        if (method === 'POST') {
          headers['Content-Type'] = 'application/json';
        }

        const res = await fetch(url, {
          method,
          headers,
          body,
          signal: AbortSignal.timeout(15_000),
        });

        const rlHeaders = parseRateLimitHeaders((name) => res.headers.get(name));
        this.limiter.observeHeaders(rlHeaders);

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const msg = `Bybit ${this.env.toUpperCase()} HTTP ${res.status} on ${endpoint}${text ? `: ${text.slice(0, 120)}` : ''}`;
          if (isRateLimitError(res.status, null)) {
            this.limiter.triggerRateLimitBackoff({
              endpoint,
              statusCode: res.status,
              retCode: null,
              message: msg,
              resetTimestampMs: rlHeaders.resetTimestampMs,
            });
            this.onErrorLog(msg, symbolContext ?? 'SYSTEM', true);
            if (attempt < MAX_RATE_LIMIT_RETRIES) {
              return { ok: false, retry: true, error: new Error(msg) };
            }
            throw new Error(msg);
          }
          this.onErrorLog(msg, symbolContext ?? 'SYSTEM', false);
          throw new Error(msg);
        }

        const data = (await res.json()) as BybitApiResponse<T>;
        if (data.retCode !== 0) {
          const msg = `Bybit ${endpoint} rejected (${data.retCode}): ${data.retMsg}`;
          if (isRateLimitError(res.status, data.retCode)) {
            this.limiter.triggerRateLimitBackoff({
              endpoint,
              statusCode: res.status,
              retCode: data.retCode,
              message: msg,
              resetTimestampMs: rlHeaders.resetTimestampMs,
            });
            this.onErrorLog(msg, symbolContext ?? 'SYSTEM', true);
            if (attempt < MAX_RATE_LIMIT_RETRIES) {
              return { ok: false, retry: true, error: new BybitApiError(data.retCode, data.retMsg, endpoint) };
            }
            throw new BybitApiError(data.retCode, data.retMsg, endpoint);
          }
          // Never retry blindly on non-rate-limit non-zero retCode; surface exact retMsg
          this.onErrorLog(msg, symbolContext ?? 'SYSTEM', false);
          throw new BybitApiError(data.retCode, data.retMsg, endpoint);
        }

        this.limiter.recordSuccess();
        return { ok: true, result: data.result };
      },
    );

    if (outcome.ok) {
      return outcome.result;
    }
    return this.privateRequest<T>(method, endpoint, params, symbolContext, attempt + 1);
  }

  /** Checks server time drift between local clock and Bybit public server time. */
  public async getServerTimeDriftMs(): Promise<{ serverTimeMs: number; driftMs: number }> {
    const t0 = Date.now();
    const res = await this.publicGet<{ timeSecond: string; timeNano: string }>('/v5/market/time', {});
    const t1 = Date.now();
    const midpoint = (t0 + t1) / 2;
    const serverTimeMs = Number(res.timeNano) / 1_000_000;
    const driftMs = Math.abs(midpoint - serverTimeMs);
    return { serverTimeMs, driftMs };
  }

  /** Reads instrument rules (minOrderQty, maxOrderQty, qtyStep, tickSize) with 24h cache TTL. */
  public async getInstrumentInfo(symbol: TradingPair, forceRefresh = false): Promise<InstrumentInfo> {
    const cached = this.instrumentsCache.get(symbol);
    if (!forceRefresh && cached && Date.now() - cached.cachedAt < INSTRUMENT_CACHE_TTL_MS) {
      this.limiter.recordCacheHit();
      return cached.info;
    }
    this.limiter.recordCacheMiss();
    const res = await this.publicGet<{
      list: Array<{
        symbol: string;
        priceScale: string;
        lotSizeFilter: { minOrderQty: string; maxOrderQty: string; qtyStep: string };
        priceFilter: { tickSize: string };
      }>;
    }>('/v5/market/instruments-info', { category: 'linear', symbol });

    const item = res.list?.[0];
    if (!item) {
      throw new Error(`Bybit instruments-info returned no entry for ${symbol}`);
    }

    const info: InstrumentInfo = {
      symbol,
      minOrderQty: Number(item.lotSizeFilter.minOrderQty),
      maxOrderQty: Number(item.lotSizeFilter.maxOrderQty),
      qtyStep: Number(item.lotSizeFilter.qtyStep),
      tickSize: Number(item.priceFilter.tickSize),
      priceScale: Number(item.priceScale) || 2,
    };
    this.instrumentsCache.set(symbol, { info, cachedAt: Date.now() });
    return info;
  }

  /**
   * Fetches a single chunk (up to 1000 candles) from Bybit public kline API, sorted oldest -> newest.
   * Deduplicates identical in-flight requests so concurrent callers reuse the same response.
   */
  public async getKlines(params: {
    symbol: TradingPair;
    interval: Timeframe;
    limit?: number;
    start?: number;
    end?: number;
    minDelayBeforeMs?: number;
  }): Promise<Candle[]> {
    const limit = Math.min(params.limit ?? 1000, 1000);
    const startKey = params.start !== undefined ? Math.floor(params.start) : '';
    const endKey = params.end !== undefined ? Math.floor(params.end) : '';
    const dedupKey = `kline:${params.symbol}:${params.interval}:${limit}:${startKey}:${endKey}`;

    return this.limiter.deduplicate(dedupKey, async () => {
      const query: Record<string, string | number> = {
        category: 'linear',
        symbol: params.symbol,
        interval: params.interval,
        limit,
      };
      if (params.start !== undefined) query.start = Math.floor(params.start);
      if (params.end !== undefined) query.end = Math.floor(params.end);

      const res = await this.publicGet<{
        list: string[][];
      }>('/v5/market/kline', query, { minDelayBeforeMs: params.minDelayBeforeMs });

      const tfMs = timeframeToMs(params.interval);
      const now = Date.now();
      // Bybit returns newest first: [startTime, open, high, low, close, volume, turnover]
      return (res.list ?? [])
        .map((row) => {
          const ts = Number(row[0]);
          return {
            timestamp: ts,
            open: Number(row[1]),
            high: Number(row[2]),
            low: Number(row[3]),
            close: Number(row[4]),
            volume: Number(row[5]),
            // Strictly mark a candle closed only once its full duration has elapsed
            closed: ts + tfMs <= now,
          };
        })
        .sort((a, b) => a.timestamp - b.timestamp);
    });
  }

  /**
   * Paginates Bybit public klines in chunks of 1000 candles back to `startTimeMs`.
   * Always spaces chunk requests by at least 300ms through the global rate limiter.
   */
  public async getKlinesPaginated(
    symbol: TradingPair,
    interval: Timeframe,
    startTimeMs: number,
    endTimeMs: number = Date.now(),
    onChunk?: (info: { page: number; estimatedPages: number; chunkCount: number }) => void,
  ): Promise<Candle[]> {
    const tfMs = timeframeToMs(interval);
    const byTs = new Map<number, Candle>();
    let cursorEnd = endTimeMs;
    const maxPages = 15; // Up to 15,000 candles (>150 days of 15m, >6 years of 4H)
    const spanCandles = Math.max(1, Math.ceil((endTimeMs - startTimeMs) / tfMs));
    const estimatedPages = Math.min(maxPages, Math.max(1, Math.ceil(spanCandles / 1000)));

    for (let page = 0; page < maxPages; page++) {
      const chunk = await this.getKlines({
        symbol,
        interval,
        limit: 1000,
        end: cursorEnd,
        minDelayBeforeMs: PAGINATION_DELAY_MS,
      });
      onChunk?.({ page: page + 1, estimatedPages, chunkCount: chunk.length });
      if (chunk.length === 0) break;

      let added = 0;
      for (const c of chunk) {
        if (c.timestamp >= startTimeMs - tfMs && !byTs.has(c.timestamp)) {
          byTs.set(c.timestamp, c);
          added++;
        }
      }

      const oldestTs = chunk[0].timestamp;
      if (oldestTs <= startTimeMs || chunk.length < 1000 || added === 0) break;
      cursorEnd = oldestTs - 1;
    }

    return Array.from(byTs.values())
      .filter((c) => c.timestamp >= startTimeMs)
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  /** Reads latest ticker price from public API. */
  public async getTickerPrice(symbol: TradingPair): Promise<number | null> {
    const res = await this.publicGet<{ list: Array<{ lastPrice: string }> }>('/v5/market/tickers', {
      category: 'linear',
      symbol,
    });
    const raw = res.list?.[0]?.lastPrice;
    return raw ? Number(raw) : null;
  }

  /** UNIFIED account wallet balance (USDT equity & available). */
  public async getWalletBalance(): Promise<{
    walletBalance: number;
    availableBalance: number;
    unrealizedPnl: number;
  }> {
    const res = await this.privateRequest<{
      list: Array<{
        totalEquity: string;
        totalAvailableBalance: string;
        totalPerpUPL: string;
        coin?: Array<{ coin: string; equity: string; walletBalance: string; availableToWithdraw: string; unrealisedPnl: string }>;
      }>;
    }>('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED', coin: 'USDT' });

    const acc = res.list?.[0];
    if (!acc) {
      throw new Error('Bybit wallet-balance returned no UNIFIED account.');
    }
    const usdt = acc.coin?.find((c) => c.coin === 'USDT');
    return {
      walletBalance: Number(usdt?.walletBalance ?? acc.totalEquity ?? 0),
      availableBalance: Number(usdt?.availableToWithdraw ?? acc.totalAvailableBalance ?? 0),
      unrealizedPnl: Number(usdt?.unrealisedPnl ?? acc.totalPerpUPL ?? 0),
    };
  }

  /** Active linear USDT perpetual positions from Bybit. */
  public async getPositions(): Promise<OpenPosition[]> {
    const res = await this.privateRequest<{
      list: Array<{
        symbol: string;
        side: string;
        size: string;
        avgPrice: string;
        markPrice: string;
        stopLoss: string;
        unrealisedPnl: string;
        leverage: string;
        tradeMode: number;
        positionValue: string;
        liqPrice: string;
        updatedTime: string;
      }>;
    }>('GET', '/v5/position/list', { category: 'linear', settleCoin: 'USDT' });

    return (res.list ?? [])
      .filter((p) => Number(p.size) > 0 && (p.symbol === 'BTCUSDT' || p.symbol === 'ETHUSDT' || p.symbol === 'SOLUSDT'))
      .map((p) => ({
        symbol: p.symbol as TradingPair,
        side: (p.side === 'Sell' ? 'Sell' : 'Buy') as PositionSide,
        size: Number(p.size),
        entryPrice: Number(p.avgPrice),
        markPrice: Number(p.markPrice),
        stopLoss: p.stopLoss && Number(p.stopLoss) > 0 ? Number(p.stopLoss) : null,
        trailingStop: p.stopLoss && Number(p.stopLoss) > 0 ? Number(p.stopLoss) : null,
        unrealizedPnl: Number(p.unrealisedPnl),
        leverage: Number(p.leverage),
        marginMode: p.tradeMode === 1 ? 'isolated' : 'cross',
        positionValue: Number(p.positionValue),
        liqPrice: p.liqPrice && Number(p.liqPrice) > 0 ? Number(p.liqPrice) : null,
        updatedAt: Number(p.updatedTime) || Date.now(),
      }));
  }

  /** Closed PnL records from Bybit. */
  public async getClosedPnl(limit = 50, startTime?: number): Promise<TradeRecord[]> {
    const params: Record<string, unknown> = { category: 'linear', limit };
    if (startTime !== undefined) params.startTime = Math.floor(startTime);

    const res = await this.privateRequest<{
      list: Array<{
        orderId: string;
        orderLinkId?: string;
        symbol: string;
        side: string;
        qty: string;
        avgEntryPrice: string;
        avgExitPrice: string;
        closedPnl: string;
        updatedTime: string;
        execType: string;
      }>;
    }>('GET', '/v5/position/closed-pnl', params);

    return (res.list ?? [])
      .filter((r) => r.symbol === 'BTCUSDT' || r.symbol === 'ETHUSDT' || r.symbol === 'SOLUSDT')
      .map((r) => ({
        id: r.orderId,
        timestamp: Number(r.updatedTime) || Date.now(),
        symbol: r.symbol as TradingPair,
        // Bybit closed-pnl `side` is the closing order side, so invert to show original position side
        side: (r.side === 'Sell' ? 'Buy' : 'Sell') as PositionSide,
        entryPrice: Number(r.avgEntryPrice),
        exitPrice: Number(r.avgExitPrice),
        size: Number(r.qty),
        pnl: Number(r.closedPnl),
        exitReason: 'unknown',
        orderLinkId: r.orderLinkId,
        strategyTag: parseStrategyFromOrderLinkId(r.orderLinkId),
      }));
  }

  /** Sets isolated margin mode (tradeMode=1) with leverage cap. Safely ignores "not modified" retCode 110026/110043. */
  public async ensureIsolatedLeverage(symbol: TradingPair, leverageCap: number): Promise<void> {
    const levStr = String(Math.max(1, Math.floor(leverageCap)));
    try {
      await this.privateRequest(
        'POST',
        '/v5/position/switch-isolated',
        { category: 'linear', symbol, tradeMode: 1, buyLeverage: levStr, sellLeverage: levStr },
        symbol,
      );
    } catch (err) {
      if (err instanceof BybitApiError && (err.retCode === 110026 || err.retCode === 100028)) {
        // Already isolated or account uses unified portfolio margin
      } else {
        throw err;
      }
    }

    try {
      await this.privateRequest(
        'POST',
        '/v5/position/set-leverage',
        { category: 'linear', symbol, buyLeverage: levStr, sellLeverage: levStr },
        symbol,
      );
    } catch (err) {
      if (err instanceof BybitApiError && err.retCode === 110043) {
        // Leverage not modified (already set to levStr)
      } else {
        throw err;
      }
    }
  }

  /** Creates a Market order with a mandatory attached Stop Loss and optional orderLinkId tag. */
  public async createMarketOrderWithStop(params: {
    symbol: TradingPair;
    side: PositionSide;
    qty: number;
    stopLoss: number;
    instrument: InstrumentInfo;
    orderLinkId?: string;
  }): Promise<{ orderId: string }> {
    const safeQty = roundQtyToStep(params.qty, params.instrument.qtyStep);
    const safeStop = roundPriceToTick(
      params.stopLoss,
      params.instrument.tickSize,
      params.side === 'Buy' ? 'floor' : 'ceil',
    );
    if (safeQty < params.instrument.minOrderQty || safeStop <= 0) {
      throw new Error(`Invalid order qty (${safeQty}) or stopLoss (${safeStop}) for ${params.symbol}.`);
    }

    const body: Record<string, unknown> = {
      category: 'linear',
      symbol: params.symbol,
      side: params.side,
      orderType: 'Market',
      qty: formatByStep(safeQty, params.instrument.qtyStep),
      stopLoss: formatByStep(safeStop, params.instrument.tickSize),
      slTriggerBy: 'LastPrice',
      positionIdx: 0,
    };
    if (params.orderLinkId) body.orderLinkId = params.orderLinkId;

    const res = await this.privateRequest<{ orderId: string }>(
      'POST',
      '/v5/order/create',
      body,
      params.symbol,
    );
    return { orderId: res.orderId };
  }

  /** Creates a Post-Only Limit order with attached mandatory Stop Loss (Day Rider preferred entry). */
  public async createLimitPostOnlyOrderWithStop(params: {
    symbol: TradingPair;
    side: PositionSide;
    qty: number;
    price: number;
    stopLoss: number;
    instrument: InstrumentInfo;
    orderLinkId?: string;
  }): Promise<{ orderId: string }> {
    const safeQty = roundQtyToStep(params.qty, params.instrument.qtyStep);
    const safePrice = roundPriceToTick(
      params.price,
      params.instrument.tickSize,
      params.side === 'Buy' ? 'floor' : 'ceil',
    );
    const safeStop = roundPriceToTick(
      params.stopLoss,
      params.instrument.tickSize,
      params.side === 'Buy' ? 'floor' : 'ceil',
    );
    if (safeQty < params.instrument.minOrderQty || safePrice <= 0 || safeStop <= 0) {
      throw new Error(`Invalid limit order params for ${params.symbol}.`);
    }

    const body: Record<string, unknown> = {
      category: 'linear',
      symbol: params.symbol,
      side: params.side,
      orderType: 'Limit',
      timeInForce: 'PostOnly',
      price: formatByStep(safePrice, params.instrument.tickSize),
      qty: formatByStep(safeQty, params.instrument.qtyStep),
      stopLoss: formatByStep(safeStop, params.instrument.tickSize),
      slTriggerBy: 'LastPrice',
      positionIdx: 0,
    };
    if (params.orderLinkId) body.orderLinkId = params.orderLinkId;

    const res = await this.privateRequest<{ orderId: string }>(
      'POST',
      '/v5/order/create',
      body,
      params.symbol,
    );
    return { orderId: res.orderId };
  }

  /** Fetches open order status so pending post-only entries can be canceled/promoted after timeout. */
  public async getOpenOrders(symbol?: TradingPair): Promise<Array<{ orderId: string; orderLinkId?: string; symbol: string; orderStatus: string; qty: string; price: string }>> {
    const params: Record<string, unknown> = { category: 'linear', settleCoin: 'USDT' };
    if (symbol) params.symbol = symbol;
    const res = await this.privateRequest<{
      list: Array<{ orderId: string; orderLinkId?: string; symbol: string; orderStatus: string; qty: string; price: string }>;
    }>('GET', '/v5/order/realtime', params, symbol);
    return res.list ?? [];
  }

  /** Updates trailing stop loss on an open position via Bybit trading-stop endpoint. */
  public async updateTrailingStop(params: {
    symbol: TradingPair;
    stopLoss: number;
    side: PositionSide;
    instrument: InstrumentInfo;
  }): Promise<void> {
    const safeStop = roundPriceToTick(
      params.stopLoss,
      params.instrument.tickSize,
      params.side === 'Buy' ? 'floor' : 'ceil',
    );
    await this.privateRequest(
      'POST',
      '/v5/position/trading-stop',
      {
        category: 'linear',
        symbol: params.symbol,
        stopLoss: formatByStep(safeStop, params.instrument.tickSize),
        slTriggerBy: 'LastPrice',
        positionIdx: 0,
      },
      params.symbol,
    );
  }

  /** Cancels a single active order. */
  public async cancelOrder(symbol: TradingPair, orderId: string): Promise<void> {
    await this.privateRequest('POST', '/v5/order/cancel', { category: 'linear', symbol, orderId }, symbol);
  }

  /** Cancels all active linear orders. */
  public async cancelAllOrders(): Promise<void> {
    await this.privateRequest('POST', '/v5/order/cancel-all', { category: 'linear', settleCoin: 'USDT' });
  }

  /** Closes an open position (full or partial) with a reduce-only market order. */
  public async closePositionMarket(
    pos: OpenPosition,
    instrument: InstrumentInfo,
    overrideQty?: number,
    orderLinkId?: string,
  ): Promise<{ orderId: string }> {
    const closeSide: PositionSide = pos.side === 'Buy' ? 'Sell' : 'Buy';
    const rawQty = overrideQty !== undefined ? Math.min(pos.size, overrideQty) : pos.size;
    const safeQty = roundQtyToStep(rawQty, instrument.qtyStep);
    if (safeQty < instrument.minOrderQty) {
      throw new Error(`Reduce-only close qty ${safeQty} below minOrderQty ${instrument.minOrderQty} for ${pos.symbol}.`);
    }
    const body: Record<string, unknown> = {
      category: 'linear',
      symbol: pos.symbol,
      side: closeSide,
      orderType: 'Market',
      qty: formatByStep(safeQty, instrument.qtyStep),
      reduceOnly: true,
      positionIdx: 0,
    };
    if (orderLinkId) body.orderLinkId = orderLinkId;
    const res = await this.privateRequest<{ orderId: string }>(
      'POST',
      '/v5/order/create',
      body,
      pos.symbol,
    );
    return { orderId: res.orderId };
  }
}
