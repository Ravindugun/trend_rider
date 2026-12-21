import type {
  ActiveStrategy,
  BybitEnv,
  TelegramNotificationPrefs,
  TelegramStatus,
} from '../src/types/trading';
import {
  formatHelpMessage,
  parseTelegramCommand,
  parseTelegramCommandArgs,
  prefixTitle,
  sanitizeTelegramError,
} from './core/telegramFormat';

export interface TelegramCommandHandlers {
  getEnv: () => BybitEnv;
  getActiveStrategy: () => ActiveStrategy;
  getStrategyLabel: () => string;
  hasOpenPositions: () => boolean;
  switchStrategy: (target: ActiveStrategy) => { ok: boolean; error?: string; label: string };
  getPrefs: () => TelegramNotificationPrefs;
  getStatusMessage: () => string;
  getPositionsMessage: () => string;
  getPnlMessage: () => string;
  pauseEntries: () => string;
  resumeEntries: () => string;
  emergencyStop: () => Promise<string>;
  getLastSentAt: () => number | null;
  onSentSuccess: (timestamp: number) => void;
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface QueuedMessage {
  html: string;
  attempts: number;
  resolve?: (result: { ok: boolean; error?: string }) => void;
}

const MIN_SEND_INTERVAL_MS = 1_050; // ~1 message per second max
const MAX_RETRIES = 3;
const MAX_QUEUE_SIZE = 100;
const CONFIRM_STOP_WINDOW_MS = 30_000;
const LONG_POLL_TIMEOUT_SEC = 25;

/**
 * Reusable Telegram Bot notifier & remote command controller.
 * - Reads TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID exclusively from process.env.
 * - Never logs, prints, or returns the bot token.
 * - Uses a non-blocking sequential FIFO queue (~1 msg/s, up to 3 retries).
 * - Guarantees only ONE getUpdates long-polling loop runs at a time.
 * - Calls deleteWebhook on startup before starting long polling.
 * - Silently ignores all messages whose chat.id !== TELEGRAM_CHAT_ID.
 */
export class TelegramNotifier {
  private handlers: TelegramCommandHandlers;
  private queue: QueuedMessage[] = [];
  private draining = false;
  private lastSendCompletedAt = 0;

  // Single-instance long polling state
  private pollingLoopId = 0;
  private pollingAbort: AbortController | null = null;
  private pollingActive = false;
  private updateOffset = 0;

  // /stop confirmation state (30s window)
  private pendingStopExpiresAt: number | null = null;

  // /strategy switch confirmation state (30s window)
  private pendingStrategySwitch: { target: ActiveStrategy; expiresAt: number } | null = null;

  // Rate limit trailing stop notifications: max 1 per pair per 4H candle
  private lastTrailNotifiedCandle = new Map<string, number>();

  // Status tracking (no secrets ever stored here)
  private state: TelegramStatus['state'] = 'not_configured';
  private lastError: string | null = null;
  private lastSentAt: number | null = null;
  private lastReceivedAt: number | null = null;

  constructor(handlers: TelegramCommandHandlers) {
    this.handlers = handlers;
    this.lastSentAt = handlers.getLastSentAt();
    if (this.isConfigured()) {
      this.state = 'connected';
    }
  }

  private getCredentials(): { token: string; chatId: string } | null {
    const token = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
    const chatId = (process.env.TELEGRAM_CHAT_ID ?? '').trim();
    if (!token || !chatId) return null;
    return { token, chatId };
  }

  public isConfigured(): boolean {
    return this.getCredentials() !== null;
  }

  public getStatus(): TelegramStatus {
    const configured = this.isConfigured();
    if (!configured) {
      return {
        configured: false,
        state: 'not_configured',
        error: null,
        pollingActive: false,
        queueLength: 0,
        lastSentAt: this.lastSentAt,
        lastReceivedAt: this.lastReceivedAt,
      };
    }
    return {
      configured: true,
      state: this.state,
      error: this.lastError,
      pollingActive: this.pollingActive,
      queueLength: this.queue.length,
      lastSentAt: this.lastSentAt,
      lastReceivedAt: this.lastReceivedAt,
    };
  }

  /** Enqueues a notification if the given event preference is enabled. Never throws or blocks. */
  public enqueueEvent(eventKey: keyof TelegramNotificationPrefs, html: string): void {
    if (!this.isConfigured()) return;
    const prefs = this.handlers.getPrefs();
    if (!prefs[eventKey]) return;
    this.enqueueRaw(html);
  }

  /** Enqueues a trailing-stop update, enforcing max 1 message per pair per closed candle. */
  public enqueueTrailingStop(symbol: string, candleTimestamp: number, html: string): void {
    if (!this.isConfigured()) return;
    const prefs = this.handlers.getPrefs();
    if (!prefs.stopLossMoved) return;
    if (this.lastTrailNotifiedCandle.get(symbol) === candleTimestamp) return;
    this.lastTrailNotifiedCandle.set(symbol, candleTimestamp);
    this.enqueueRaw(html);
  }

  /** Sends an immediate test message and resolves with delivery status (token never exposed). */
  public async sendTestMessage(): Promise<{ ok: boolean; error?: string }> {
    const creds = this.getCredentials();
    if (!creds) {
      return {
        ok: false,
        error: 'Telegram not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in server environment variables.',
      };
    }
    const env = this.handlers.getEnv();
    const strategyLabel = this.handlers.getStrategyLabel();
    const html = [
      prefixTitle(env, 'TEST NOTIFICATION', strategyLabel),
      'Telegram notifications are working for Trend Rider.',
      'Send /help to view available remote commands.',
    ].join('\n');

    return new Promise((resolve) => {
      if (this.queue.length >= MAX_QUEUE_SIZE) {
        this.queue.shift();
      }
      this.queue.push({ html, attempts: 0, resolve });
      void this.drainQueue();
    });
  }

  private enqueueRaw(html: string): void {
    if (!this.isConfigured()) return;
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      // Drop oldest low-risk item rather than exhausting memory during an outage
      this.queue.shift();
    }
    this.queue.push({ html, attempts: 0 });
    void this.drainQueue();
  }

  private async drainQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;

    try {
      while (this.queue.length > 0) {
        const creds = this.getCredentials();
        if (!creds) {
          this.state = 'not_configured';
          this.queue.length = 0;
          break;
        }

        const item = this.queue.shift()!;
        const elapsed = Date.now() - this.lastSendCompletedAt;
        if (elapsed < MIN_SEND_INTERVAL_MS) {
          await sleep(MIN_SEND_INTERVAL_MS - elapsed);
        }

        const result = await this.sendWithRetries(creds.token, creds.chatId, item.html);
        this.lastSendCompletedAt = Date.now();

        if (result.ok) {
          this.state = 'connected';
          this.lastError = null;
          this.lastSentAt = Date.now();
          this.handlers.onSentSuccess(this.lastSentAt);
        } else {
          this.state = 'error';
          this.lastError = result.error ?? 'Failed to deliver Telegram message';
          this.handlers.onLog('warn', `Telegram send failed: ${this.lastError}`);
        }

        item.resolve?.(result);
      }
    } finally {
      this.draining = false;
    }
  }

  private async sendWithRetries(
    token: string,
    chatId: string,
    html: string,
  ): Promise<{ ok: boolean; error?: string }> {
    let lastErr = 'Unknown Telegram API error';

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: html,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(10_000),
        });

        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          description?: string;
          parameters?: { retry_after?: number };
        } | null;

        if (res.ok && data?.ok) {
          return { ok: true };
        }

        const desc = data?.description ? sanitizeTelegramError(data.description, token) : `HTTP ${res.status}`;
        lastErr = desc;

        // Respect Telegram 429 retry_after if provided
        if (res.status === 429 && data?.parameters?.retry_after && attempt < MAX_RETRIES) {
          await sleep(Math.min(10_000, data.parameters.retry_after * 1000));
          continue;
        }
        // Do not retry permanent 4xx errors other than 429
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          return { ok: false, error: lastErr };
        }
      } catch (err) {
        lastErr = sanitizeTelegramError(err instanceof Error ? err.message : String(err), token);
      }

      if (attempt < MAX_RETRIES) {
        await sleep(1_500 * attempt);
      }
    }

    return { ok: false, error: lastErr };
  }

  /** Starts the single long-polling loop after calling deleteWebhook. */
  public startPolling(): void {
    this.stopPolling();
    const creds = this.getCredentials();
    if (!creds) {
      this.state = 'not_configured';
      this.pollingActive = false;
      return;
    }

    const myLoopId = ++this.pollingLoopId;
    const abort = new AbortController();
    this.pollingAbort = abort;
    this.pollingActive = true;

    void this.runPollingLoop(myLoopId, abort.signal, creds.token, creds.chatId);
  }

  public stopPolling(): void {
    this.pollingLoopId += 1;
    this.pollingActive = false;
    if (this.pollingAbort) {
      this.pollingAbort.abort();
      this.pollingAbort = null;
    }
  }

  private async runPollingLoop(
    loopId: number,
    signal: AbortSignal,
    token: string,
    allowedChatId: string,
  ): Promise<void> {
    // Delete any existing webhook on startup so getUpdates works reliably
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ drop_pending_updates: false }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (!res.ok) {
        const msg = sanitizeTelegramError(`deleteWebhook HTTP ${res.status}`, token);
        this.state = 'error';
        this.lastError = msg;
      } else {
        this.state = 'connected';
        this.lastError = null;
        this.handlers.onLog('info', 'Telegram command polling active.');
      }
    } catch (err) {
      if (signal.aborted || loopId !== this.pollingLoopId) return;
      const msg = sanitizeTelegramError(err instanceof Error ? err.message : String(err), token);
      this.state = 'error';
      this.lastError = msg;
      this.handlers.onLog('warn', `Telegram deleteWebhook failed: ${msg}`);
    }

    let backoffMs = 2_000;

    while (!signal.aborted && loopId === this.pollingLoopId) {
      try {
        const url = `https://api.telegram.org/bot${token}/getUpdates?timeout=${LONG_POLL_TIMEOUT_SEC}&offset=${this.updateOffset}`;
        const res = await fetch(url, {
          method: 'GET',
          signal: AbortSignal.any([signal, AbortSignal.timeout((LONG_POLL_TIMEOUT_SEC + 10) * 1000)]),
        });

        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          description?: string;
          result?: Array<{
            update_id: number;
            message?: {
              chat?: { id?: number | string };
              text?: string;
              date?: number;
            };
          }>;
        } | null;

        if (!res.ok || !data?.ok) {
          const msg = data?.description
            ? sanitizeTelegramError(data.description, token)
            : `getUpdates HTTP ${res.status}`;
          this.state = 'error';
          this.lastError = msg;
          await sleep(backoffMs);
          backoffMs = Math.min(30_000, backoffMs * 1.5);
          continue;
        }

        // Healthy poll response
        backoffMs = 2_000;
        if (this.state !== 'connected') {
          this.state = 'connected';
          this.lastError = null;
        }

        for (const update of data.result ?? []) {
          this.updateOffset = Math.max(this.updateOffset, update.update_id + 1);
          const msg = update.message;
          if (!msg || !msg.text) continue;

          // STRICT ALLOWLIST: silently ignore every chat ID except TELEGRAM_CHAT_ID
          if (String(msg.chat?.id ?? '') !== allowedChatId) {
            continue;
          }

          this.lastReceivedAt = Date.now();
          await this.handleCommand(msg.text);
        }
      } catch (err) {
        if (signal.aborted || loopId !== this.pollingLoopId) break;
        const msg = sanitizeTelegramError(err instanceof Error ? err.message : String(err), token);
        this.state = 'error';
        this.lastError = msg;
        await sleep(backoffMs);
        backoffMs = Math.min(30_000, backoffMs * 1.5);
      }
    }

    if (loopId === this.pollingLoopId) {
      this.pollingActive = false;
    }
  }

  private async handleCommand(text: string): Promise<void> {
    const cmd = parseTelegramCommand(text);
    if (!cmd) return;
    const env = this.handlers.getEnv();
    const strategyLabel = this.handlers.getStrategyLabel();

    try {
      switch (cmd) {
        case 'status':
          this.enqueueRaw(this.handlers.getStatusMessage());
          break;
        case 'positions':
          this.enqueueRaw(this.handlers.getPositionsMessage());
          break;
        case 'pnl':
          this.enqueueRaw(this.handlers.getPnlMessage());
          break;
        case 'pause':
          this.enqueueRaw(this.handlers.pauseEntries());
          break;
        case 'resume':
          this.enqueueRaw(this.handlers.resumeEntries());
          break;
        case 'strategy': {
          const args = parseTelegramCommandArgs(text);
          const rawArg = (args[0] ?? '').toLowerCase();
          if (!rawArg) {
            const current = this.handlers.getActiveStrategy();
            this.enqueueRaw(
              [
                prefixTitle(env, 'ACTIVE STRATEGY', strategyLabel),
                `Current: <b>${current === 'day_rider' ? 'Day Rider (15m-1H)' : 'Trend Rider (4H-1D)'}</b>`,
                'To switch (only when flat):',
                '• <code>/strategy trend_rider</code>',
                '• <code>/strategy day_rider</code>',
              ].join('\n'),
            );
            break;
          }
          const target: ActiveStrategy | null =
            rawArg === 'trend_rider' || rawArg === 'trend'
              ? 'trend_rider'
              : rawArg === 'day_rider' || rawArg === 'day'
                ? 'day_rider'
                : null;
          if (!target) {
            this.enqueueRaw(
              [
                prefixTitle(env, 'UNKNOWN STRATEGY', strategyLabel),
                'Use <code>/strategy trend_rider</code> or <code>/strategy day_rider</code>.',
              ].join('\n'),
            );
            break;
          }
          if (target === this.handlers.getActiveStrategy()) {
            this.enqueueRaw(
              [
                prefixTitle(env, 'STRATEGY UNCHANGED', strategyLabel),
                `Already running <b>${target === 'day_rider' ? 'Day Rider (15m-1H)' : 'Trend Rider (4H-1D)'}</b>.`,
              ].join('\n'),
            );
            break;
          }
          if (this.handlers.hasOpenPositions()) {
            this.enqueueRaw(
              [
                prefixTitle(env, '⚠️ STRATEGY SWITCH BLOCKED', strategyLabel),
                'Cannot switch strategies while a position is open. Close open positions first.',
              ].join('\n'),
            );
            break;
          }
          this.pendingStrategySwitch = {
            target,
            expiresAt: Date.now() + CONFIRM_STOP_WINDOW_MS,
          };
          const targetLabel = target === 'day_rider' ? 'Day Rider (15m-1H)' : 'Trend Rider (4H-1D)';
          this.enqueueRaw(
            [
              prefixTitle(env, 'CONFIRM STRATEGY SWITCH', strategyLabel),
              `Switch to <b>${targetLabel}</b>?`,
              'Reply <code>/confirmstrategy</code> within <b>30 seconds</b> to confirm.',
            ].join('\n'),
          );
          break;
        }
        case 'confirmstrategy': {
          const pending = this.pendingStrategySwitch;
          this.pendingStrategySwitch = null;
          if (!pending || Date.now() > pending.expiresAt) {
            this.enqueueRaw(
              [
                prefixTitle(env, 'CONFIRMATION EXPIRED', strategyLabel),
                'No active /strategy switch window. Send /strategy trend_rider or /strategy day_rider first.',
              ].join('\n'),
            );
            break;
          }
          const result = this.handlers.switchStrategy(pending.target);
          if (!result.ok) {
            this.enqueueRaw(
              [
                prefixTitle(env, '⚠️ STRATEGY SWITCH BLOCKED', strategyLabel),
                result.error ?? 'Switch rejected.',
              ].join('\n'),
            );
          } else {
            this.enqueueRaw(
              [
                prefixTitle(env, 'STRATEGY SWITCHED', result.label),
                `Active strategy is now <b>${result.label}</b>.`,
              ].join('\n'),
            );
          }
          break;
        }
        case 'stop':
          this.pendingStopExpiresAt = Date.now() + CONFIRM_STOP_WINDOW_MS;
          this.enqueueRaw(
            [
              prefixTitle(env, '🚨 CONFIRM EMERGENCY STOP', strategyLabel),
              'Reply <code>/confirmstop</code> within <b>30 seconds</b> to cancel all orders, close all open positions, and disable the bot.',
            ].join('\n'),
          );
          break;
        case 'confirmstop':
          if (this.pendingStopExpiresAt && Date.now() <= this.pendingStopExpiresAt) {
            this.pendingStopExpiresAt = null;
            const summary = await this.handlers.emergencyStop();
            this.enqueueRaw(summary);
          } else {
            this.pendingStopExpiresAt = null;
            this.enqueueRaw(
              [
                prefixTitle(env, 'CONFIRMATION EXPIRED', strategyLabel),
                'No active /stop confirmation window. Send /stop first, then reply /confirmstop within 30 seconds.',
              ].join('\n'),
            );
          }
          break;
        case 'help':
          this.enqueueRaw(formatHelpMessage(env, strategyLabel));
          break;
      }
    } catch (err) {
      this.handlers.onLog(
        'error',
        `Telegram command /${cmd} failed: ${sanitizeTelegramError(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
