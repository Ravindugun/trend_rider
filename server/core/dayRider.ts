import type {
  ActiveStrategy,
  Candle,
  DayRiderSettings,
  DayRiderSignal,
  OpeningRangeInfo,
  PositionSide,
  StrategyTag,
  TradingPair,
} from '../../src/types/trading';
import {
  calculateATR,
  calculateEMA,
  calculateRSI,
  calculateSMA,
  calculateSessionVWAP,
} from './indicators';
import { filterClosedCandles, findLastClosedRegimeIndex } from './strategy';

export interface DayRiderActivePosition {
  side: PositionSide;
  mode: 'A' | 'B';
  entryPrice: number;
  initialStop: number;
  currentStop: number;
  stopDistance: number;
  highestHighSinceEntry: number;
  lowestLowSinceEntry: number;
  openedAt: number;
  partialTpDone: boolean;
}

export interface DayRiderEvaluation {
  signal: DayRiderSignal;
  initialStopLoss: number | null;
  newTrailingStop: number | null;
  takePartial1R: boolean;
  hitHardTarget2_5R: boolean;
  hitTimeExit12h: boolean;
  atr: number | null;
  mode: 'A' | 'B' | null;
  targetPrice: number | null;
  partialTpPrice: number | null;
  costGuardBlocked: boolean;
  costGuardReason: string | null;
}

const FIFTEEN_MIN_MS = 15 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

/** Tags every order with its strategy prefix so trade history always knows which strategy opened it. */
export function formatOrderLinkId(strategy: ActiveStrategy, dayRiderMode?: 'A' | 'B', isSuperTrend = false): string {
  const prefix =
    strategy === 'day_rider'
      ? dayRiderMode === 'B'
        ? 'DR-B'
        : dayRiderMode === 'A'
          ? 'DR-A'
          : 'DR'
      : isSuperTrend
        ? 'ST'
        : 'TR';
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function parseStrategyFromOrderLinkId(orderLinkId: string | undefined): StrategyTag | undefined {
  if (!orderLinkId) return undefined;
  if (orderLinkId.startsWith('DR-A-')) return 'DR-A';
  if (orderLinkId.startsWith('DR-B-')) return 'DR-B';
  if (orderLinkId.startsWith('DR-')) return 'DR';
  if (orderLinkId.startsWith('ST-')) return 'ST';
  if (orderLinkId.startsWith('TR-')) return 'TR';
  return undefined;
}

/** Returns true when timestamp falls inside the configured UTC trading session `[startHour, endHour)`. */
export function isWithinUtcSession(
  timestampMs: number,
  startHourUtc: number,
  endHourUtc: number,
): boolean {
  const hour = new Date(timestampMs).getUTCHours();
  if (startHourUtc === endHourUtc) return true;
  if (startHourUtc < endHourUtc) {
    return hour >= startHourUtc && hour < endHourUtc;
  }
  // Overnight wrap support
  return hour >= startHourUtc || hour < endHourUtc;
}

/**
 * Computes the 1H trend gate strictly on closed 1H candles:
 * - 'long': EMA(50) > EMA(200) AND last closed 1H close > EMA(200)
 * - 'short': EMA(50) < EMA(200) AND last closed 1H close < EMA(200)
 * - 'neutral': otherwise
 */
export function evaluate1HTrendGate(
  candles1hClosed: Candle[],
  emaFastPeriod = 50,
  emaSlowPeriod = 200,
): { gate: 'long' | 'short' | 'neutral' | 'unavailable'; ema50: number | null; ema200: number | null; close1h: number | null } {
  if (candles1hClosed.length < emaSlowPeriod) {
    return { gate: 'unavailable', ema50: null, ema200: null, close1h: candles1hClosed.at(-1)?.close ?? null };
  }
  const closes = candles1hClosed.map((c) => c.close);
  const emaFast = calculateEMA(closes, emaFastPeriod);
  const emaSlow = calculateEMA(closes, emaSlowPeriod);
  const last = candles1hClosed.length - 1;
  const ema50 = emaFast[last];
  const ema200 = emaSlow[last];
  const close1h = closes[last];
  if (ema50 === null || ema200 === null) {
    return { gate: 'unavailable', ema50, ema200, close1h };
  }
  if (ema50 > ema200 && close1h > ema200) {
    return { gate: 'long', ema50, ema200, close1h };
  }
  if (ema50 < ema200 && close1h < ema200) {
    return { gate: 'short', ema50, ema200, close1h };
  }
  return { gate: 'neutral', ema50, ema200, close1h };
}

/**
 * Computes the Opening Range for the UTC day of `refTimestampMs`:
 * the high/low of the closed 15m candle starting at `startHourUtc:startMinuteUtc UTC`.
 */
export function computeOpeningRangeForDay(
  candles15mClosed: Candle[],
  refTimestampMs: number,
  startHourUtc: number,
  startMinuteUtc: number,
  atrSeries?: (number | null)[],
  maxOpeningRangeAtrMult = 1.5,
): OpeningRangeInfo | null {
  const dateUtc = new Date(refTimestampMs).toISOString().slice(0, 10);
  const startTs = Date.UTC(
    Number(dateUtc.slice(0, 4)),
    Number(dateUtc.slice(5, 7)) - 1,
    Number(dateUtc.slice(8, 10)),
    startHourUtc,
    startMinuteUtc,
    0,
    0,
  );
  const endTs = startTs + FIFTEEN_MIN_MS;

  const idx = candles15mClosed.findIndex((c) => c.timestamp === startTs);
  if (idx === -1) return null;
  const c = candles15mClosed[idx];
  const rangeSize = c.high - c.low;
  const atrAtRange = atrSeries?.[idx] ?? null;
  const skippedWide = atrAtRange !== null && rangeSize > maxOpeningRangeAtrMult * atrAtRange;

  return {
    dateUtc,
    high: c.high,
    low: c.low,
    startTs,
    endTs,
    rangeSize,
    atrAtRange,
    skippedWide,
  };
}

/**
 * Cost guard:
 * Estimated round-trip cost = 2 × takerFeePct + 2 × slippagePct?
 * Note: user spec says "estimate round-trip cost = 2 x taker fee + estimated slippage (defaults 0.055% fee per side, 0.03% slippage)".
 * We use exactly `2 * takerFeePct + slippagePct` (0.14% default), and skip if stop distance < `minStopCostMultiple * roundTripCostPct` (0.42%).
 */
export function checkCostGuard(params: {
  entryPrice: number;
  stopPrice: number;
  takerFeePct: number;
  slippagePct: number;
  minStopCostMultiple: number;
}): {
  allowed: boolean;
  stopDistancePct: number;
  roundTripCostPct: number;
  minRequiredStopPct: number;
  reason: string | null;
} {
  if (params.entryPrice <= 0 || params.stopPrice <= 0) {
    return {
      allowed: false,
      stopDistancePct: 0,
      roundTripCostPct: 0,
      minRequiredStopPct: 0,
      reason: 'skipped: edge too small vs fees (invalid price or stop)',
    };
  }
  const stopDistancePct = (Math.abs(params.entryPrice - params.stopPrice) / params.entryPrice) * 100;
  const roundTripCostPct = 2 * params.takerFeePct + params.slippagePct;
  const minRequiredStopPct = params.minStopCostMultiple * roundTripCostPct;
  if (stopDistancePct < minRequiredStopPct) {
    return {
      allowed: false,
      stopDistancePct,
      roundTripCostPct,
      minRequiredStopPct,
      reason: `skipped: edge too small vs fees (stop ${stopDistancePct.toFixed(2)}% < ${params.minStopCostMultiple}x est. cost ${roundTripCostPct.toFixed(3)}%)`,
    };
  }
  return {
    allowed: true,
    stopDistancePct,
    roundTripCostPct,
    minRequiredStopPct,
    reason: null,
  };
}

/**
 * Stop distance = the wider of `stopAtrMult * ATR(14)` or the pullback swing low/high
 * (or breakout candle low/high for Mode B).
 */
export function computeDayRiderInitialStop(
  side: PositionSide,
  entryPrice: number,
  atr: number,
  structuralLevel: number,
  stopAtrMult: number,
): number {
  const atrDist = stopAtrMult * atr;
  if (side === 'Buy') {
    const atrStop = entryPrice - atrDist;
    return Math.min(atrStop, structuralLevel);
  }
  const atrStop = entryPrice + atrDist;
  return Math.max(atrStop, structuralLevel);
}

function fmt(n: number | null | undefined, decimals = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function decimalsFor(sym: TradingPair): number {
  return sym === 'BTCUSDT' ? 1 : 2;
}

/**
 * Evaluates Day Rider (15m-1H) strictly on CLOSED candles with zero lookahead.
 */
export function evaluateDayRiderSignal(params: {
  symbol: TradingPair;
  enabled: boolean;
  candles15m: Candle[];
  candles1h: Candle[];
  settings: DayRiderSettings;
  lastPrice: number | null;
  activePosition: DayRiderActivePosition | null;
  orbTakenLongToday: boolean;
  orbTakenShortToday: boolean;
  lockedForDay: boolean;
  lockReason?: string | null;
  pendingLimitOrder?: DayRiderSignal['pendingLimitOrder'];
}): DayRiderEvaluation {
  const {
    symbol,
    enabled,
    settings,
    lastPrice,
    activePosition,
    orbTakenLongToday,
    orbTakenShortToday,
    lockedForDay,
    lockReason,
    pendingLimitOrder,
  } = params;
  const c15 = filterClosedCandles(params.candles15m);
  const c1h = filterClosedCandles(params.candles1h);
  const dec = decimalsFor(symbol);
  const baseLabel = symbol.replace('USDT', '');

  const min15Needed = Math.max(
    settings.emaPullbackPeriod + 5,
    settings.atrPeriod + 5,
    settings.rsiPeriod + 5,
    settings.volumeAvgPeriod + 5,
  );

  if (c15.length < min15Needed || c1h.length < settings.emaSlowPeriod) {
    return emptyEval({
      symbol,
      enabled,
      lastPrice,
      lastClosedClose: c15.at(-1)?.close ?? null,
      lastClosedTime: c15.at(-1)?.timestamp ?? null,
      reason: `${baseLabel}: waiting for closed candles (${c15.length}/${min15Needed} 15m, ${c1h.length}/${settings.emaSlowPeriod} 1H).`,
      pendingLimitOrder,
    });
  }

  const lastIdx = c15.length - 1;
  const lastCandle = c15[lastIdx];
  const closes15 = c15.map((c) => c.close);
  const vols15 = c15.map((c) => c.volume);

  const ema20Series = calculateEMA(closes15, settings.emaPullbackPeriod);
  const atrSeries = calculateATR(c15, settings.atrPeriod);
  const rsiSeries = calculateRSI(closes15, settings.rsiPeriod);
  const vwapSeries = calculateSessionVWAP(c15);
  const volAvgSeries = calculateSMA(vols15, settings.volumeAvgPeriod);

  const ema20 = ema20Series[lastIdx];
  const atr = atrSeries[lastIdx];
  const rsi = rsiSeries[lastIdx];
  const vwap = vwapSeries[lastIdx];
  const volAvg = volAvgSeries[lastIdx];

  // Strictly match last closed 1H candle finished by the 15m candle close
  const hIdx = findLastClosedRegimeIndex(c1h, lastCandle.timestamp, FIFTEEN_MIN_MS, ONE_HOUR_MS);
  const effective1h = hIdx >= 0 ? c1h.slice(0, hIdx + 1) : c1h;
  const gateInfo = evaluate1HTrendGate(effective1h, settings.emaFastPeriod, settings.emaSlowPeriod);

  const inSession = isWithinUtcSession(
    lastCandle.timestamp,
    settings.sessionStartHourUtc,
    settings.sessionEndHourUtc,
  );
  const orb = computeOpeningRangeForDay(
    c15,
    lastCandle.timestamp,
    settings.openingRangeStartHourUtc,
    settings.openingRangeStartMinuteUtc,
    atrSeries,
    settings.maxOpeningRangeAtrMult,
  );

  const baseSignal: DayRiderSignal = {
    symbol,
    enabled,
    lastPrice,
    lastClosedClose: lastCandle.close,
    lastClosedTime: lastCandle.timestamp,
    trendGate: gateInfo.gate,
    ema50_1h: gateInfo.ema50,
    ema200_1h: gateInfo.ema200,
    close1h: gateInfo.close1h,
    ema20_15m: ema20,
    vwap,
    atr15m: atr,
    rsi15m: rsi,
    volume15m: lastCandle.volume,
    volumeAvg15m: volAvg,
    inSession,
    openingRange: orb,
    modeTriggered: null,
    action: 'skip',
    costGuardBlocked: false,
    costGuardReason: null,
    reason: '',
    pendingLimitOrder: pendingLimitOrder ?? null,
  };

  // CASE 1: Manage open Day Rider position
  if (activePosition && atr !== null) {
    const isLong = activePosition.side === 'Buy';
    const rDist = Math.max(activePosition.stopDistance, 1e-8);
    const partialTpPrice = isLong
      ? activePosition.entryPrice + settings.partialTakeProfitR * rDist
      : activePosition.entryPrice - settings.partialTakeProfitR * rDist;
    const hardTargetPrice = isLong
      ? activePosition.entryPrice + settings.hardTargetR * rDist
      : activePosition.entryPrice - settings.hardTargetR * rDist;

    const heldMs = lastCandle.timestamp + FIFTEEN_MIN_MS - activePosition.openedAt;
    const hitTimeExit12h = heldMs >= settings.maxHoldHours * ONE_HOUR_MS;
    const hitHardTarget2_5R = isLong
      ? lastCandle.high >= hardTargetPrice || lastCandle.close >= hardTargetPrice
      : lastCandle.low <= hardTargetPrice || lastCandle.close <= hardTargetPrice;
    const takePartial1R =
      !activePosition.partialTpDone &&
      (isLong ? lastCandle.high >= partialTpPrice : lastCandle.low <= partialTpPrice);

    // Trailing stop: after +1R partial TP, move to break-even and trail at 1.5 x ATR from extreme
    const hh = Math.max(activePosition.highestHighSinceEntry, lastCandle.high);
    const ll = Math.min(activePosition.lowestLowSinceEntry, lastCandle.low);
    let candidateStop = activePosition.currentStop;
    if (activePosition.partialTpDone || takePartial1R) {
      candidateStop = isLong
        ? Math.max(candidateStop, activePosition.entryPrice)
        : Math.min(candidateStop, activePosition.entryPrice);
    }
    const atrTrail = isLong ? hh - settings.trailAtrMult * atr : ll + settings.trailAtrMult * atr;
    candidateStop = isLong ? Math.max(candidateStop, atrTrail) : Math.min(candidateStop, atrTrail);

    let action: DayRiderSignal['action'] = 'hold';
    let reason = `${baseLabel} [DR-${activePosition.mode}]: holding ${isLong ? 'long' : 'short'}, stop ${fmt(candidateStop, dec)}, target ${fmt(hardTargetPrice, dec)}.`;
    if (hitTimeExit12h) {
      action = isLong ? 'exit_long' : 'exit_short';
      reason = `${baseLabel} [DR-${activePosition.mode}]: reached ${settings.maxHoldHours}h max hold time, closing ${isLong ? 'long' : 'short'}.`;
    } else if (hitHardTarget2_5R) {
      action = isLong ? 'exit_long' : 'exit_short';
      reason = `${baseLabel} [DR-${activePosition.mode}]: hit +${settings.hardTargetR}R target (${fmt(hardTargetPrice, dec)}), closing ${isLong ? 'long' : 'short'}.`;
    } else if (takePartial1R) {
      reason = `${baseLabel} [DR-${activePosition.mode}]: hit +${settings.partialTakeProfitR}R (${fmt(partialTpPrice, dec)}), taking 50% off and moving stop to break-even.`;
    }

    return {
      signal: {
        ...baseSignal,
        modeTriggered: activePosition.mode,
        action,
        reason,
      },
      initialStopLoss: null,
      newTrailingStop: candidateStop,
      takePartial1R,
      hitHardTarget2_5R,
      hitTimeExit12h,
      atr,
      mode: activePosition.mode,
      targetPrice: hardTargetPrice,
      partialTpPrice,
      costGuardBlocked: false,
      costGuardReason: null,
    };
  }

  // CASE 2: Flat — check gates & mode triggers
  if (!enabled) {
    return {
      signal: { ...baseSignal, reason: `${baseLabel}: pair is disabled in Day Rider settings.` },
      ...emptyExtras(atr),
    };
  }
  if (lockedForDay) {
    return {
      signal: { ...baseSignal, reason: `${baseLabel}: Day Rider locked for today — ${lockReason ?? 'daily limit reached'}.` },
      ...emptyExtras(atr),
    };
  }
  if (gateInfo.gate === 'neutral' || gateInfo.gate === 'unavailable') {
    return {
      signal: { ...baseSignal, reason: `${baseLabel}: 1H trend gate is ${gateInfo.gate}, waiting for EMA${settings.emaFastPeriod}/EMA${settings.emaSlowPeriod} alignment.` },
      ...emptyExtras(atr),
    };
  }
  if (!inSession) {
    return {
      signal: { ...baseSignal, reason: `${baseLabel}: outside trading session (${settings.sessionStartHourUtc}:00–${settings.sessionEndHourUtc}:00 UTC).` },
      ...emptyExtras(atr),
    };
  }
  if (ema20 === null || atr === null || rsi === null || vwap === null) {
    return {
      signal: { ...baseSignal, reason: `${baseLabel}: waiting for 15m indicators (EMA/ATR/RSI/VWAP).` },
      ...emptyExtras(atr),
    };
  }

  const allowA = settings.mode === 'A' || settings.mode === 'both';
  const allowB = settings.mode === 'B' || settings.mode === 'both';

  // MODE A — EMA/VWAP Pullback
  if (allowA) {
    const startCheck = Math.max(0, lastIdx - 2);
    if (gateInfo.gate === 'long') {
      let touchedEma = false;
      let swingLow = Infinity;
      for (let i = startCheck; i <= lastIdx; i++) {
        const e = ema20Series[i];
        const a = atrSeries[i] ?? atr;
        if (e !== null && c15[i].low <= e + settings.pullbackAtrTolerance * a) {
          touchedEma = true;
        }
        if (c15[i].low < swingLow) swingLow = c15[i].low;
      }
      const isBullish = lastCandle.close > lastCandle.open;
      const rsiOk = rsi >= settings.rsiLongMin && rsi <= settings.rsiLongMax;
      if (touchedEma && lastCandle.close > vwap && isBullish && lastCandle.close > ema20 && rsiOk) {
        const stop = computeDayRiderInitialStop('Buy', lastCandle.close, atr, swingLow, settings.stopAtrMult);
        return buildEntryResult({
          baseSignal,
          side: 'Buy',
          mode: 'A',
          entryPrice: lastCandle.close,
          stopPrice: stop,
          atr,
          settings,
          reason: `${baseLabel} [Mode A]: 1H gate long, 15m pulled back to EMA${settings.emaPullbackPeriod} above VWAP (${fmt(vwap, dec)}), bullish close, RSI ${rsi.toFixed(1)}.`,
        });
      }
    } else if (gateInfo.gate === 'short') {
      let touchedEma = false;
      let swingHigh = -Infinity;
      for (let i = startCheck; i <= lastIdx; i++) {
        const e = ema20Series[i];
        const a = atrSeries[i] ?? atr;
        if (e !== null && c15[i].high >= e - settings.pullbackAtrTolerance * a) {
          touchedEma = true;
        }
        if (c15[i].high > swingHigh) swingHigh = c15[i].high;
      }
      const isBearish = lastCandle.close < lastCandle.open;
      const rsiOk = rsi >= settings.rsiShortMin && rsi <= settings.rsiShortMax;
      if (touchedEma && lastCandle.close < vwap && isBearish && lastCandle.close < ema20 && rsiOk) {
        const stop = computeDayRiderInitialStop('Sell', lastCandle.close, atr, swingHigh, settings.stopAtrMult);
        return buildEntryResult({
          baseSignal,
          side: 'Sell',
          mode: 'A',
          entryPrice: lastCandle.close,
          stopPrice: stop,
          atr,
          settings,
          reason: `${baseLabel} [Mode A]: 1H gate short, 15m pulled back to EMA${settings.emaPullbackPeriod} below VWAP (${fmt(vwap, dec)}), bearish close, RSI ${rsi.toFixed(1)}.`,
        });
      }
    }
  }

  // MODE B — Opening Range Breakout
  if (allowB && orb && lastCandle.timestamp >= orb.endTs) {
    if (orb.skippedWide) {
      return {
        signal: {
          ...baseSignal,
          reason: `${baseLabel} [Mode B]: opening range (${fmt(orb.rangeSize, dec)}) wider than ${settings.maxOpeningRangeAtrMult}× ATR, skipping breakout for today.`,
        },
        ...emptyExtras(atr),
      };
    }

    const volOk = volAvg !== null && lastCandle.volume > volAvg;
    if (gateInfo.gate === 'long' && !orbTakenLongToday && lastCandle.close > orb.high && lastCandle.close > vwap && volOk) {
      const stop = computeDayRiderInitialStop('Buy', lastCandle.close, atr, lastCandle.low, settings.stopAtrMult);
      return buildEntryResult({
        baseSignal,
        side: 'Buy',
        mode: 'B',
        entryPrice: lastCandle.close,
        stopPrice: stop,
        atr,
        settings,
        reason: `${baseLabel} [Mode B]: 15m broke above ORB high (${fmt(orb.high, dec)}) with above-avg volume, above VWAP, 1H gate long.`,
      });
    }
    if (gateInfo.gate === 'short' && !orbTakenShortToday && lastCandle.close < orb.low && lastCandle.close < vwap && volOk) {
      const stop = computeDayRiderInitialStop('Sell', lastCandle.close, atr, lastCandle.high, settings.stopAtrMult);
      return buildEntryResult({
        baseSignal,
        side: 'Sell',
        mode: 'B',
        entryPrice: lastCandle.close,
        stopPrice: stop,
        atr,
        settings,
        reason: `${baseLabel} [Mode B]: 15m broke below ORB low (${fmt(orb.low, dec)}) with above-avg volume, below VWAP, 1H gate short.`,
      });
    }
  }

  const modeSummary = settings.mode === 'both' ? 'Mode A/B' : `Mode ${settings.mode}`;
  return {
    signal: {
      ...baseSignal,
      reason: `${baseLabel} [${modeSummary}]: 1H gate ${gateInfo.gate}, RSI ${rsi.toFixed(1)}, ${lastCandle.close >= vwap ? 'above' : 'below'} VWAP — waiting for setup.`,
    },
    ...emptyExtras(atr),
  };
}

function buildEntryResult(params: {
  baseSignal: DayRiderSignal;
  side: PositionSide;
  mode: 'A' | 'B';
  entryPrice: number;
  stopPrice: number;
  atr: number;
  settings: DayRiderSettings;
  reason: string;
}): DayRiderEvaluation {
  const { baseSignal, side, mode, entryPrice, stopPrice, atr, settings, reason } = params;
  const cost = checkCostGuard({
    entryPrice,
    stopPrice,
    takerFeePct: settings.takerFeePct,
    slippagePct: settings.slippagePct,
    minStopCostMultiple: settings.minStopCostMultiple,
  });

  if (!cost.allowed) {
    return {
      signal: {
        ...baseSignal,
        modeTriggered: mode,
        action: 'skip',
        costGuardBlocked: true,
        costGuardReason: cost.reason,
        reason: `${baseSignal.symbol.replace('USDT', '')} [Mode ${mode}]: ${cost.reason}`,
      },
      initialStopLoss: null,
      newTrailingStop: null,
      takePartial1R: false,
      hitHardTarget2_5R: false,
      hitTimeExit12h: false,
      atr,
      mode,
      targetPrice: null,
      partialTpPrice: null,
      costGuardBlocked: true,
      costGuardReason: cost.reason,
    };
  }

  const rDist = Math.abs(entryPrice - stopPrice);
  const partialTpPrice = side === 'Buy' ? entryPrice + settings.partialTakeProfitR * rDist : entryPrice - settings.partialTakeProfitR * rDist;
  const targetPrice = side === 'Buy' ? entryPrice + settings.hardTargetR * rDist : entryPrice - settings.hardTargetR * rDist;

  return {
    signal: {
      ...baseSignal,
      modeTriggered: mode,
      action: side === 'Buy' ? 'enter_long' : 'enter_short',
      costGuardBlocked: false,
      costGuardReason: null,
      reason,
    },
    initialStopLoss: stopPrice,
    newTrailingStop: stopPrice,
    takePartial1R: false,
    hitHardTarget2_5R: false,
    hitTimeExit12h: false,
    atr,
    mode,
    targetPrice,
    partialTpPrice,
    costGuardBlocked: false,
    costGuardReason: null,
  };
}

function emptyExtras(atr: number | null) {
  return {
    initialStopLoss: null,
    newTrailingStop: null,
    takePartial1R: false,
    hitHardTarget2_5R: false,
    hitTimeExit12h: false,
    atr,
    mode: null,
    targetPrice: null,
    partialTpPrice: null,
    costGuardBlocked: false,
    costGuardReason: null,
  };
}

function emptyEval(params: {
  symbol: TradingPair;
  enabled: boolean;
  lastPrice: number | null;
  lastClosedClose: number | null;
  lastClosedTime: number | null;
  reason: string;
  pendingLimitOrder?: DayRiderSignal['pendingLimitOrder'];
}): DayRiderEvaluation {
  return {
    signal: {
      symbol: params.symbol,
      enabled: params.enabled,
      lastPrice: params.lastPrice,
      lastClosedClose: params.lastClosedClose,
      lastClosedTime: params.lastClosedTime,
      trendGate: 'unavailable',
      ema50_1h: null,
      ema200_1h: null,
      close1h: null,
      ema20_15m: null,
      vwap: null,
      atr15m: null,
      rsi15m: null,
      volume15m: null,
      volumeAvg15m: null,
      inSession: false,
      openingRange: null,
      modeTriggered: null,
      action: 'skip',
      costGuardBlocked: false,
      costGuardReason: null,
      reason: params.reason,
      pendingLimitOrder: params.pendingLimitOrder ?? null,
    },
    ...emptyExtras(null),
  };
}
