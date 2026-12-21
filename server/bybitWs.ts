import crypto from 'crypto';
import WebSocket from 'ws';
import type { BybitEnv } from '../src/types/trading';
import { getPrivateWsUrl } from './bybitClient';

export interface BybitWsHandlers {
  onStatusChange: (connected: boolean, reason?: string) => void;
  onReconnect?: () => void;
  onMessage: (topic: string, data: unknown) => void;
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/**
 * Bybit V5 private WebSocket client.
 * Subscribes to `order`, `execution`, and `position`.
 * Maintains a 20-second ping heartbeat and auto-reconnects with backoff.
 */
export class BybitPrivateWs {
  private env: BybitEnv;
  private handlers: BybitWsHandlers;
  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private reconnectAttempts = 0;
  private hasConnectedOnce = false;
  public connected = false;
  public lastMessageAt: number | null = null;

  constructor(env: BybitEnv, handlers: BybitWsHandlers) {
    this.env = env;
    this.handlers = handlers;
  }

  public start(env?: BybitEnv): void {
    if (env) this.env = env;
    this.stop();
    const apiKey = (process.env.BYBIT_API_KEY ?? '').trim();
    const apiSecret = (process.env.BYBIT_API_SECRET ?? '').trim();
    if (!apiKey || !apiSecret) {
      this.handlers.onStatusChange(false, 'API keys not configured');
      return;
    }
    this.stopped = false;
    this.connect(apiKey, apiSecret);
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
    this.handlers.onStatusChange(false);
  }

  private connect(apiKey: string, apiSecret: string): void {
    if (this.stopped) return;
    const url = getPrivateWsUrl(this.env);

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.on('open', () => {
        this.reconnectAttempts = 0;
        const expires = Date.now() + 10_000;
        const signature = crypto
          .createHmac('sha256', apiSecret)
          .update(`GET/realtime${expires}`)
          .digest('hex');

        ws.send(JSON.stringify({ op: 'auth', args: [apiKey, expires, signature] }));

        // Ping every 20 seconds as required by Bybit V5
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
            success?: boolean;
            ret_msg?: string;
            topic?: string;
            data?: unknown;
          };

          if (msg.op === 'auth') {
            if (msg.success) {
              const isReconnect = this.hasConnectedOnce;
              this.hasConnectedOnce = true;
              this.connected = true;
              this.handlers.onStatusChange(true);
              if (isReconnect) {
                this.handlers.onReconnect?.();
              }
              this.handlers.onLog('info', `Bybit ${this.env.toUpperCase()} private WebSocket ${isReconnect ? 'reconnected' : 'connected'} and authenticated.`);
              ws.send(JSON.stringify({ op: 'subscribe', args: ['order', 'execution', 'position'] }));
            } else {
              this.connected = false;
              const reason = `WebSocket auth failed: ${msg.ret_msg ?? 'unknown error'}`;
              this.handlers.onStatusChange(false, reason);
              this.handlers.onLog('error', reason);
            }
            return;
          }

          if (msg.op === 'pong' || msg.op === 'ping' || msg.op === 'subscribe') {
            return;
          }

          if (msg.topic && msg.data !== undefined) {
            this.handlers.onMessage(msg.topic, msg.data);
          }
        } catch (err) {
          this.handlers.onLog('warn', `Failed to parse WebSocket message: ${err instanceof Error ? err.message : String(err)}`);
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
            this.handlers.onLog('warn', `Bybit ${this.env.toUpperCase()} private WebSocket disconnected. Pausing bot and reconnecting...`);
          }
          this.handlers.onStatusChange(false, 'Private WebSocket connection dropped');
          this.scheduleReconnect(apiKey, apiSecret);
        }
      });

      ws.on('error', (err) => {
        this.handlers.onLog('error', `Bybit private WebSocket error: ${err.message}`);
      });
    } catch (err) {
      this.handlers.onStatusChange(false, err instanceof Error ? err.message : String(err));
      this.scheduleReconnect(apiKey, apiSecret);
    }
  }

  private scheduleReconnect(apiKey: string, apiSecret: string): void {
    if (this.stopped) return;
    const delayMs = Math.min(30_000, 2_000 * Math.pow(1.6, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      if (!this.stopped) {
        this.connect(apiKey, apiSecret);
      }
    }, delayMs);
  }
}
