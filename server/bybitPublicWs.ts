import WebSocket from 'ws';
import { SUPPORTED_PAIRS, type Candle, type Timeframe, type TradingPair } from '../src/types/trading';
import { getPublicWsUrl } from './bybitClient';

export interface BybitPublicWsHandlers {
  onStatusChange: (connected: boolean, reason?: string) => void;
  onReconnect: () => void;
  onTicker: (symbol: TradingPair, lastPrice: number) => void;
  onKline: (symbol: TradingPair, interval: Timeframe, candle: Candle) => void;
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void;
}

const VALID_PAIRS = new Set<string>(SUPPORTED_PAIRS);

/**
 * Bybit V5 public linear WebSocket client.
 * Subscribes to `tickers.<SYMBOL>`, `kline.240.<SYMBOL>`, `kline.D.<SYMBOL>`
 * (and `kline.60.<SYMBOL>` if configured as an active timeframe).
 * Sends ping every 20 seconds and auto-reconnects with exponential backoff.
 */
export class BybitPublicWs {
  private handlers: BybitPublicWsHandlers;
  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private reconnectAttempts = 0;
  private hasConnectedOnce = false;
  private intervals = new Set<Timeframe>(['240', 'D']);

  public connected = false;
  public lastMessageAt: number | null = null;

  constructor(handlers: BybitPublicWsHandlers) {
    this.handlers = handlers;
  }

  public start(extraIntervals: Timeframe[] = []): void {
    this.intervals = new Set<Timeframe>(['240', 'D', ...extraIntervals]);
    this.stop();
    this.stopped = false;
    this.connect();
  }

  public updateIntervals(extraIntervals: Timeframe[]): void {
    const next = new Set<Timeframe>(['240', 'D', ...extraIntervals]);
    const changed =
      next.size !== this.intervals.size || Array.from(next).some((tf) => !this.intervals.has(tf));
    if (!changed) return;
    this.intervals = next;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.subscribeAll(this.ws);
    }
  }

  public stop(): void {
    this.stopped = true;
    this.connected = false;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
  }

  private subscribeAll(ws: WebSocket): void {
    const topics: string[] = [];
    for (const sym of SUPPORTED_PAIRS) {
      topics.push(`tickers.${sym}`);
      for (const tf of this.intervals) {
        topics.push(`kline.${tf}.${sym}`);
      }
    }
    // Bybit allows up to 10 args per subscribe frame for linear topics; send in batches of 10
    for (let i = 0; i < topics.length; i += 10) {
      const batch = topics.slice(i, i + 10);
      ws.send(JSON.stringify({ op: 'subscribe', args: batch }));
    }
  }

  private connect(): void {
    if (this.stopped) return;
    const url = getPublicWsUrl();

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.on('open', () => {
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.reconnectAttempts = 0;
        this.connected = true;
        this.lastMessageAt = Date.now();
        this.handlers.onStatusChange(true);
        this.subscribeAll(ws);
        this.handlers.onLog(
          'info',
          `Bybit public WebSocket ${isReconnect ? 'reconnected' : 'connected'} (tickers + ${Array.from(this.intervals).join('/')} klines).`,
        );
        if (isReconnect) {
          this.handlers.onReconnect();
        }

        // Required 20-second heartbeat ping
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 'ping' }));
          }
        }, 20_000);
      });

      ws.on('message', (raw) => {
        this.lastMessageAt = Date.now();
        try {
          const msg = JSON.parse(raw.toString()) as {
            op?: string;
            topic?: string;
            data?: unknown;
          };
          if (msg.op === 'ping' || msg.op === 'pong' || msg.op === 'subscribe') return;
          if (!msg.topic || msg.data === undefined) return;

          if (msg.topic.startsWith('tickers.')) {
            const sym = msg.topic.slice('tickers.'.length);
            if (!VALID_PAIRS.has(sym)) return;
            const d = msg.data as { lastPrice?: string; markPrice?: string };
            const px = Number(d.lastPrice ?? d.markPrice);
            if (Number.isFinite(px) && px > 0) {
              this.handlers.onTicker(sym as TradingPair, px);
            }
            return;
          }

          if (msg.topic.startsWith('kline.')) {
            const parts = msg.topic.split('.');
            if (parts.length !== 3) return;
            const interval = parts[1] as Timeframe;
            const sym = parts[2];
            if (!VALID_PAIRS.has(sym)) return;
            if (interval !== '15' && interval !== '60' && interval !== '240' && interval !== 'D') return;

            const rows = Array.isArray(msg.data) ? msg.data : [msg.data];
            for (const row of rows as Array<{
              start?: number;
              open?: string;
              high?: string;
              low?: string;
              close?: string;
              volume?: string;
              confirm?: boolean;
            }>) {
              const ts = Number(row.start);
              const close = Number(row.close);
              if (!Number.isFinite(ts) || !Number.isFinite(close)) continue;
              this.handlers.onKline(sym as TradingPair, interval, {
                timestamp: ts,
                open: Number(row.open),
                high: Number(row.high),
                low: Number(row.low),
                close,
                volume: Number(row.volume ?? 0),
                closed: Boolean(row.confirm),
              });
            }
          }
        } catch {
          // ignore malformed WS frames
        }
      });

      ws.on('close', () => {
        const wasConnected = this.connected;
        this.connected = false;
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        if (!this.stopped) {
          if (wasConnected) {
            this.handlers.onLog('warn', 'Bybit public WebSocket disconnected. Reconnecting...');
          }
          this.handlers.onStatusChange(false, 'Public WebSocket disconnected');
          this.scheduleReconnect();
        }
      });

      ws.on('error', (err) => {
        this.handlers.onLog('warn', `Bybit public WebSocket error: ${err.message}`);
      });
    } catch (err) {
      this.handlers.onStatusChange(false, err instanceof Error ? err.message : String(err));
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delayMs = Math.min(30_000, 2_000 * Math.pow(1.6, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      if (!this.stopped) {
        this.connect();
      }
    }, delayMs);
  }
}
