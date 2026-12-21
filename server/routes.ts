import { Router } from 'express';
import { z } from 'zod';
import { SUPPORTED_PAIRS, type TradingPair } from '../src/types/trading';
import type { BotEngine } from './botEngine';

const pairSchema = z.enum(SUPPORTED_PAIRS);

const settingsSchema = z.object({
  strategyMode: z.enum(['trend_rider', 'supertrend_1d']).optional(),
  enabledPairs: z
    .object({
      BTCUSDT: z.boolean().optional(),
      ETHUSDT: z.boolean().optional(),
      SOLUSDT: z.boolean().optional(),
    })
    .optional(),
  donchianEntryLength: z.number().int().min(5).max(100).optional(),
  donchianExitLength: z.number().int().min(3).max(60).optional(),
  atrPeriod: z.number().int().min(5).max(50).optional(),
  atrMultiplier: z.number().min(0.5).max(10).optional(),
  emaRegimeLength: z.number().int().min(20).max(400).optional(),
  adxPeriod: z.number().int().min(5).max(50).optional(),
  adxThreshold: z.number().min(5).max(60).optional(),
  entryTimeframe: z.enum(['60', '240', 'D']).optional(),
  regimeTimeframe: z.enum(['60', '240', 'D']).optional(),
  superTrendAtrPeriod: z.number().int().min(5).max(50).optional(),
  superTrendMultiplier: z.number().min(0.5).max(10).optional(),
  riskPerTradePct: z.number().min(0.1).max(5).optional(),
  leverageCap: z.number().min(1).max(10).optional(),
  maxOpenPositions: z.number().int().min(1).max(3).optional(),
  dailyLossLimitPct: z.number().min(0.5).max(20).optional(),
  maxConsecutiveLosses: z.number().int().min(1).max(10).optional(),
  consecutiveLossPauseHours: z.number().min(1).max(168).optional(),
  stopOutCooldownCandles: z.number().int().min(0).max(50).optional(),
  liveMaxPositionUsd: z.number().min(10).max(1_000_000).optional(),
  feeRatePct: z.number().min(0).max(1).optional(),
  slippagePct: z.number().min(0).max(2).optional(),
});

const envSwitchSchema = z.object({
  env: z.enum(['demo', 'mainnet']),
  confirmationText: z.string().optional(),
});

const backtestSchema = z.object({
  symbols: z.array(pairSchema).min(1).max(3),
  years: z.number().min(0.25).max(2).default(2),
  strategyMode: z.enum(['trend_rider', 'supertrend_1d']).optional(),
  startingEquity: z.number().min(100).max(10_000_000).optional(),
});

const strategySwitchSchema = z.object({
  strategy: z.enum(['trend_rider', 'day_rider']),
});

const dayRiderSettingsSchema = z.object({
  enabledPairs: z
    .object({
      BTCUSDT: z.boolean().optional(),
      ETHUSDT: z.boolean().optional(),
      SOLUSDT: z.boolean().optional(),
    })
    .optional(),
  mode: z.enum(['A', 'B', 'both']).optional(),
  sessionStartHourUtc: z.number().int().min(0).max(23).optional(),
  sessionEndHourUtc: z.number().int().min(0).max(23).optional(),
  openingRangeStartHourUtc: z.number().int().min(0).max(23).optional(),
  openingRangeStartMinuteUtc: z.number().int().min(0).max(45).optional(),
  emaFastPeriod: z.number().int().min(10).max(150).optional(),
  emaSlowPeriod: z.number().int().min(50).max(400).optional(),
  emaPullbackPeriod: z.number().int().min(5).max(100).optional(),
  atrPeriod: z.number().int().min(5).max(50).optional(),
  rsiPeriod: z.number().int().min(5).max(50).optional(),
  pullbackAtrTolerance: z.number().min(0).max(2).optional(),
  rsiLongMin: z.number().min(10).max(70).optional(),
  rsiLongMax: z.number().min(40).max(95).optional(),
  rsiShortMin: z.number().min(5).max(60).optional(),
  rsiShortMax: z.number().min(30).max(90).optional(),
  volumeAvgPeriod: z.number().int().min(5).max(100).optional(),
  maxOpeningRangeAtrMult: z.number().min(0.5).max(5).optional(),
  stopAtrMult: z.number().min(0.5).max(5).optional(),
  trailAtrMult: z.number().min(0.5).max(5).optional(),
  partialTakeProfitR: z.number().min(0.5).max(3).optional(),
  hardTargetR: z.number().min(1).max(10).optional(),
  maxHoldHours: z.number().min(1).max(48).optional(),
  takerFeePct: z.number().min(0).max(1).optional(),
  slippagePct: z.number().min(0).max(1).optional(),
  minStopCostMultiple: z.number().min(1).max(10).optional(),
  preferLimitEntry: z.boolean().optional(),
  limitFallbackCandles: z.number().int().min(1).max(10).optional(),
  riskPerTradePct: z.number().min(0.1).max(3).optional(),
  maxTradesPerDay: z.number().int().min(1).max(20).optional(),
  maxConsecutiveLosses: z.number().int().min(1).max(10).optional(),
  dailyLossLimitPct: z.number().min(0.5).max(10).optional(),
  maxOpenPerSymbol: z.number().int().min(1).max(2).optional(),
  maxOpenTotal: z.number().int().min(1).max(3).optional(),
  leverageCap: z.number().min(1).max(10).optional(),
  liveMaxPositionUsd: z.number().min(10).max(1_000_000).optional(),
});

const dayRiderBacktestSchema = z.object({
  symbols: z.array(pairSchema).min(1).max(3),
  days: z.number().int().min(14).max(120).default(90),
  mode: z.enum(['A', 'B', 'both']).optional(),
  startingEquity: z.number().min(100).max(10_000_000).optional(),
});

const telegramPrefsSchema = z.object({
  tradeOpened: z.boolean().optional(),
  stopLossMoved: z.boolean().optional(),
  tradeClosed: z.boolean().optional(),
  botLifecycle: z.boolean().optional(),
  warningsErrors: z.boolean().optional(),
  dailySummary: z.boolean().optional(),
  heartbeat: z.boolean().optional(),
});

export function createApiRouter(engine: BotEngine): Router {
  const router = Router();

  // Never cache live trading snapshots
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/state', (_req, res) => {
    res.json(engine.getSnapshot());
  });

  router.get('/chart/:symbol', (req, res) => {
    const parsed = pairSchema.safeParse(req.params.symbol.toUpperCase());
    if (!parsed.success) {
      res.status(400).json({ error: 'Unsupported symbol. Use BTCUSDT, ETHUSDT, or SOLUSDT.' });
      return;
    }
    res.json(engine.getChartData(parsed.data as TradingPair));
  });

  router.post('/bot/start', async (_req, res) => {
    const result = await engine.startBot();
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post('/bot/stop', (_req, res) => {
    engine.stopBot();
    res.json({ ok: true });
  });

  router.post('/bot/emergency-stop', async (_req, res) => {
    const result = await engine.emergencyStop();
    res.json(result);
  });

  router.post('/bybit/test-connection', async (_req, res) => {
    const result = await engine.testConnection();
    res.json(result);
  });

  router.put('/settings', (req, res) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid settings payload.',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
      return;
    }
    const currentPairs = engine.getSnapshot().settings.enabledPairs;
    const { enabledPairs, ...rest } = parsed.data;
    const updated = engine.updateSettings({
      ...rest,
      enabledPairs: enabledPairs ? { ...currentPairs, ...enabledPairs } : currentPairs,
    });
    res.json({ ok: true, settings: updated });
  });

  router.post('/strategy/switch', (req, res) => {
    const parsed = strategySwitchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid strategy. Use "trend_rider" or "day_rider".' });
      return;
    }
    const result = engine.switchStrategy(parsed.data.strategy);
    res.status(result.ok ? 200 : 409).json(result);
  });

  router.put('/day-rider/settings', (req, res) => {
    const parsed = dayRiderSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid Day Rider settings payload.',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
      return;
    }
    const currentPairs = engine.getSnapshot().dayRiderSettings.enabledPairs;
    const { enabledPairs, ...rest } = parsed.data;
    const updated = engine.updateDayRiderSettings({
      ...rest,
      enabledPairs: enabledPairs ? { ...currentPairs, ...enabledPairs } : currentPairs,
    });
    res.json({ ok: true, settings: updated });
  });

  router.post('/env/switch', (req, res) => {
    const parsed = envSwitchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid environment switch request.' });
      return;
    }
    const result = engine.switchEnvironment(parsed.data.env, parsed.data.confirmationText);
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.get('/backtest/progress', (_req, res) => {
    res.json(engine.getBacktestProgress());
  });

  router.post('/backtest', async (req, res) => {
    const parsed = backtestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid backtest parameters.',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
      return;
    }
    try {
      const result = await engine.runHistoricalBacktest(parsed.data);
      res.json(result);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Backtest failed while fetching historical candles from Bybit.',
      });
    }
  });

  router.post('/backtest/day-rider', async (req, res) => {
    const parsed = dayRiderBacktestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Invalid Day Rider backtest parameters.',
        details: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
      return;
    }
    try {
      const result = await engine.runDayRiderBacktest(parsed.data);
      res.json(result);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Day Rider backtest failed while fetching 15m/1H candles.',
      });
    }
  });

  router.put('/telegram/prefs', (req, res) => {
    const parsed = telegramPrefsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid Telegram notification preferences.' });
      return;
    }
    const updated = engine.updateTelegramPrefs(parsed.data);
    res.json({ ok: true, prefs: updated });
  });

  router.post('/telegram/test', async (_req, res) => {
    const result = await engine.sendTelegramTest();
    res.status(result.ok ? 200 : 400).json(result);
  });

  return router;
}
