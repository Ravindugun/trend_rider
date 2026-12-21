import type {
  Candle,
  PairSignal,
  PositionSide,
  StrategySettings,
  TradingPair,
} from '../../src/types/trading';
import {
  calculateADX,
  calculateATR,
  calculateEMA,
  calculatePriorDonchian,
  calculateSuperTrend,
} from './indicators';

export interface ActivePositionContext {
  side: PositionSide;
  entryPrice: number;
  currentStop: number;
  highestHighSinceEntry: number;
  lowestLowSinceEntry: number;
}

export interface CooldownState {
  side: PositionSide;
  /** Timestamp of the closed candle when the stop-out occurred. */
  stoppedAtCandleTime: number;
  /** Number of closed candles elapsed since the stop-out. */
  candlesSinceStop: number;
}

export interface StrategyEvaluation {
  signal: PairSignal;
  initialStopLoss: number | null;
  newTrailingStop: number | null;
  atr: number | null;
  entryHigh: number | null;
  entryLow: number | null;
  exitHigh: number | null;
  exitLow: number | null;
  superTrendValue: number | null;
  superTrendDirection: 'up' | 'down' | null;
}

/**
 * Returns only closed candles from a candle list.
 * The strategy NEVER evaluates forming candles.
 */
export function filterClosedCandles(candles: Candle[]): Candle[] {
  return candles.filter((c) => c.closed);
}

/**
 * Finds the most recent closed regime (1D) candle whose close time is <= targetTime.
 * Bybit kline `timestamp` is candle OPEN time, so a 1D candle closes at `timestamp + 86_400_000`.
 */
export function findLastClosedRegimeIndex(
  dailyCandles: Candle[],
  entryCandleOpenTime: number,
  entryTimeframeMs: number,
  regimeTimeframeMs = 86_400_000,
): number {
  const entryCloseTime = entryCandleOpenTime + entryTimeframeMs;
  let best = -1;
  for (let i = 0; i < dailyCandles.length; i++) {
    if (dailyCandles[i].timestamp + regimeTimeframeMs <= entryCloseTime) {
      best = i;
    } else {
      break;
    }
  }
  return best;
}

export function timeframeToMs(tf: string): number {
  if (tf === 'D') return 86_400_000;
  const minutes = Number(tf);
  if (Number.isFinite(minutes) && minutes > 0) return minutes * 60_000;
  return 4 * 3_600_000;
}

/**
 * Computes the Chandelier trailing stop price.
 * Enforces strict monotonicity: stops may ONLY move in the profitable direction, never backward.
 */
export function computeChandelierStop(
  side: PositionSide,
  highestHighSinceEntry: number,
  lowestLowSinceEntry: number,
  atr: number,
  atrMultiplier: number,
  currentStop: number,
): number {
  if (side === 'Buy') {
    const candidate = highestHighSinceEntry - atrMultiplier * atr;
    return candidate > currentStop ? candidate : currentStop;
  }
  const candidate = lowestLowSinceEntry + atrMultiplier * atr;
  return candidate < currentStop ? candidate : currentStop;
}

/**
 * Computes initial stop loss price at entry: entry -/+ atrMultiplier * ATR.
 */
export function computeInitialStop(
  side: PositionSide,
  entryPrice: number,
  atr: number,
  atrMultiplier: number,
): number {
  if (side === 'Buy') {
    return entryPrice - atrMultiplier * atr;
  }
  return entryPrice + atrMultiplier * atr;
}

function fmt(n: number | null | undefined, decimals = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function priceDecimalsForSymbol(symbol: TradingPair): number {
  if (symbol === 'SOLUSDT') return 2;
  if (symbol === 'ETHUSDT') return 2;
  return 1;
}

/**
 * Evaluates the Trend Rider strategy strictly on CLOSED candles.
 * Produces both the structured action and a plain-English explanation for the live log.
 */
export function evaluateTrendRiderSignal(params: {
  symbol: TradingPair;
  enabled: boolean;
  entryCandles: Candle[];
  regimeCandles: Candle[];
  settings: StrategySettings;
  lastPrice: number | null;
  activePosition: ActivePositionContext | null;
  cooldown: CooldownState | null;
}): StrategyEvaluation {
  const { symbol, enabled, settings, lastPrice, activePosition, cooldown } = params;
  const entryClosed = filterClosedCandles(params.entryCandles);
  const regimeClosed = filterClosedCandles(params.regimeCandles);
  const dec = priceDecimalsForSymbol(symbol);
  const baseLabel = symbol.replace('USDT', '');

  const minEntryNeeded = Math.max(
    settings.donchianEntryLength + 2,
    settings.donchianExitLength + 2,
    settings.adxPeriod * 2 + 2,
    settings.atrPeriod + 2,
  );

  if (entryClosed.length < minEntryNeeded || regimeClosed.length < settings.emaRegimeLength) {
    return {
      signal: {
        symbol,
        enabled,
        lastPrice,
        lastClosedClose: entryClosed.at(-1)?.close ?? null,
        lastClosedTime: entryClosed.at(-1)?.timestamp ?? null,
        regime: 'unavailable',
        dailyClose: regimeClosed.at(-1)?.close ?? null,
        dailyEma: null,
        adx: null,
        adxPassing: false,
        atr: null,
        nextLongBreakout: null,
        nextShortBreakout: null,
        channelExitLong: null,
        channelExitShort: null,
        superTrendDirection: null,
        superTrendLevel: null,
        action: 'skip',
        reason: `${baseLabel}: waiting for enough closed candles (${entryClosed.length}/${minEntryNeeded} entry, ${regimeClosed.length}/${settings.emaRegimeLength} daily).`,
        cooldownRemaining: 0,
        cooldownSide: null,
      },
      initialStopLoss: null,
      newTrailingStop: null,
      atr: null,
      entryHigh: null,
      entryLow: null,
      exitHigh: null,
      exitLow: null,
      superTrendValue: null,
      superTrendDirection: null,
    };
  }

  const lastIdx = entryClosed.length - 1;
  const lastCandle = entryClosed[lastIdx];

  const emaSeries = calculateEMA(
    regimeClosed.map((c) => c.close),
    settings.emaRegimeLength,
  );
  const atrSeries = calculateATR(entryClosed, settings.atrPeriod);
  const adxSeries = calculateADX(entryClosed, settings.adxPeriod);
  const entryDonchian = calculatePriorDonchian(entryClosed, settings.donchianEntryLength);
  const exitDonchian = calculatePriorDonchian(entryClosed, settings.donchianExitLength);

  // Use the last closed daily candle strictly completed by the entry candle's close
  const regimeIdx = findLastClosedRegimeIndex(
    regimeClosed,
    lastCandle.timestamp,
    timeframeToMs(settings.entryTimeframe),
    timeframeToMs(settings.regimeTimeframe),
  );
  const effectiveRegimeIdx = regimeIdx >= 0 ? regimeIdx : regimeClosed.length - 1;
  const dailyClose = regimeClosed[effectiveRegimeIdx]?.close ?? null;
  const dailyEma = emaSeries[effectiveRegimeIdx] ?? null;

  const atr = atrSeries[lastIdx];
  const adx = adxSeries[lastIdx];
  const entryHigh = entryDonchian.high[lastIdx];
  const entryLow = entryDonchian.low[lastIdx];
  const exitHigh = exitDonchian.high[lastIdx];
  const exitLow = exitDonchian.low[lastIdx];

  const regime: 'long_only' | 'short_only' | 'unavailable' =
    dailyClose !== null && dailyEma !== null
      ? dailyClose > dailyEma
        ? 'long_only'
        : 'short_only'
      : 'unavailable';

  const adxPassing = adx !== null && adx > settings.adxThreshold;

  // Next breakout levels shown to user are computed from the most recent N closed candles
  // (which will become "prior N" for the next closing 4H candle).
  let nextLongBreakout: number | null = null;
  let nextShortBreakout: number | null = null;
  if (entryClosed.length >= settings.donchianEntryLength) {
    let maxH = -Infinity;
    let minL = Infinity;
    for (let j = entryClosed.length - settings.donchianEntryLength; j < entryClosed.length; j++) {
      if (entryClosed[j].high > maxH) maxH = entryClosed[j].high;
      if (entryClosed[j].low < minL) minL = entryClosed[j].low;
    }
    nextLongBreakout = maxH;
    nextShortBreakout = minL;
  }

  let cooldownRemaining = 0;
  let cooldownSide: PositionSide | null = null;
  if (cooldown && cooldown.candlesSinceStop < settings.stopOutCooldownCandles) {
    cooldownRemaining = settings.stopOutCooldownCandles - cooldown.candlesSinceStop;
    cooldownSide = cooldown.side;
  }

  // Case 1: Existing position — check channel exit & Chandelier trailing stop
  if (activePosition && atr !== null) {
    const newTrailingStop = computeChandelierStop(
      activePosition.side,
      Math.max(activePosition.highestHighSinceEntry, lastCandle.high),
      Math.min(activePosition.lowestLowSinceEntry, lastCandle.low),
      atr,
      settings.atrMultiplier,
      activePosition.currentStop,
    );

    if (activePosition.side === 'Buy' && exitLow !== null && lastCandle.close < exitLow) {
      return {
        signal: {
          symbol,
          enabled,
          lastPrice,
          lastClosedClose: lastCandle.close,
          lastClosedTime: lastCandle.timestamp,
          regime,
          dailyClose,
          dailyEma,
          adx,
          adxPassing,
          atr,
          nextLongBreakout,
          nextShortBreakout,
          channelExitLong: exitLow,
          channelExitShort: exitHigh,
          superTrendDirection: null,
          superTrendLevel: null,
          action: 'exit_long',
          reason: `${baseLabel}: 4H closed at ${fmt(lastCandle.close, dec)}, below prior ${settings.donchianExitLength}-candle low (${fmt(exitLow, dec)}). Closing long on channel exit.`,
          cooldownRemaining,
          cooldownSide,
        },
        initialStopLoss: null,
        newTrailingStop,
        atr,
        entryHigh,
        entryLow,
        exitHigh,
        exitLow,
        superTrendValue: null,
        superTrendDirection: null,
      };
    }

    if (activePosition.side === 'Sell' && exitHigh !== null && lastCandle.close > exitHigh) {
      return {
        signal: {
          symbol,
          enabled,
          lastPrice,
          lastClosedClose: lastCandle.close,
          lastClosedTime: lastCandle.timestamp,
          regime,
          dailyClose,
          dailyEma,
          adx,
          adxPassing,
          atr,
          nextLongBreakout,
          nextShortBreakout,
          channelExitLong: exitLow,
          channelExitShort: exitHigh,
          superTrendDirection: null,
          superTrendLevel: null,
          action: 'exit_short',
          reason: `${baseLabel}: 4H closed at ${fmt(lastCandle.close, dec)}, above prior ${settings.donchianExitLength}-candle high (${fmt(exitHigh, dec)}). Closing short on channel exit.`,
          cooldownRemaining,
          cooldownSide,
        },
        initialStopLoss: null,
        newTrailingStop,
        atr,
        entryHigh,
        entryLow,
        exitHigh,
        exitLow,
        superTrendValue: null,
        superTrendDirection: null,
      };
    }

    const stopMoved =
      (activePosition.side === 'Buy' && newTrailingStop > activePosition.currentStop) ||
      (activePosition.side === 'Sell' && newTrailingStop < activePosition.currentStop);

    return {
      signal: {
        symbol,
        enabled,
        lastPrice,
        lastClosedClose: lastCandle.close,
        lastClosedTime: lastCandle.timestamp,
        regime,
        dailyClose,
        dailyEma,
        adx,
        adxPassing,
        atr,
        nextLongBreakout,
        nextShortBreakout,
        channelExitLong: exitLow,
        channelExitShort: exitHigh,
        superTrendDirection: null,
        superTrendLevel: null,
        action: 'hold',
        reason: stopMoved
          ? `${baseLabel}: holding ${activePosition.side === 'Buy' ? 'long' : 'short'}, trailing stop moved from ${fmt(activePosition.currentStop, dec)} to ${fmt(newTrailingStop, dec)}.`
          : `${baseLabel}: holding ${activePosition.side === 'Buy' ? 'long' : 'short'}, trailing stop stays at ${fmt(activePosition.currentStop, dec)}.`,
        cooldownRemaining,
        cooldownSide,
      },
      initialStopLoss: null,
      newTrailingStop,
      atr,
      entryHigh,
      entryLow,
      exitHigh,
      exitLow,
      superTrendValue: null,
      superTrendDirection: null,
    };
  }

  // Case 2: Flat — evaluate new entries
  if (!enabled) {
    return {
      signal: {
        symbol,
        enabled,
        lastPrice,
        lastClosedClose: lastCandle.close,
        lastClosedTime: lastCandle.timestamp,
        regime,
        dailyClose,
        dailyEma,
        adx,
        adxPassing,
        atr,
        nextLongBreakout,
        nextShortBreakout,
        channelExitLong: exitLow,
        channelExitShort: exitHigh,
        superTrendDirection: null,
        superTrendLevel: null,
        action: 'skip',
        reason: `${baseLabel}: pair is disabled in Settings.`,
        cooldownRemaining,
        cooldownSide,
      },
      initialStopLoss: null,
      newTrailingStop: null,
      atr,
      entryHigh,
      entryLow,
      exitHigh,
      exitLow,
      superTrendValue: null,
      superTrendDirection: null,
    };
  }

  const regimeText =
    regime === 'long_only'
      ? `daily above EMA${settings.emaRegimeLength}`
      : regime === 'short_only'
        ? `daily below EMA${settings.emaRegimeLength}`
        : 'daily regime unavailable';

  if (regime === 'unavailable' || atr === null || adx === null || entryHigh === null || entryLow === null) {
    return {
      signal: {
        symbol,
        enabled,
        lastPrice,
        lastClosedClose: lastCandle.close,
        lastClosedTime: lastCandle.timestamp,
        regime,
        dailyClose,
        dailyEma,
        adx,
        adxPassing,
        atr,
        nextLongBreakout,
        nextShortBreakout,
        channelExitLong: exitLow,
        channelExitShort: exitHigh,
        superTrendDirection: null,
        superTrendLevel: null,
        action: 'skip',
        reason: `${baseLabel}: indicators incomplete on closed candles, skipping.`,
        cooldownRemaining,
        cooldownSide,
      },
      initialStopLoss: null,
      newTrailingStop: null,
      atr,
      entryHigh,
      entryLow,
      exitHigh,
      exitLow,
      superTrendValue: null,
      superTrendDirection: null,
    };
  }

  if (!adxPassing) {
    return {
      signal: {
        symbol,
        enabled,
        lastPrice,
        lastClosedClose: lastCandle.close,
        lastClosedTime: lastCandle.timestamp,
        regime,
        dailyClose,
        dailyEma,
        adx,
        adxPassing,
        atr,
        nextLongBreakout,
        nextShortBreakout,
        channelExitLong: exitLow,
        channelExitShort: exitHigh,
        superTrendDirection: null,
        superTrendLevel: null,
        action: 'skip',
        reason: `${baseLabel}: ${regimeText}, ADX ${adx.toFixed(1)} is below ${settings.adxThreshold} (chop filter), skipping.`,
        cooldownRemaining,
        cooldownSide,
      },
      initialStopLoss: null,
      newTrailingStop: null,
      atr,
      entryHigh,
      entryLow,
      exitHigh,
      exitLow,
      superTrendValue: null,
      superTrendDirection: null,
    };
  }

  // LONG breakout check
  if (regime === 'long_only' && lastCandle.close > entryHigh) {
    if (cooldownSide === 'Buy' && cooldownRemaining > 0) {
      return {
        signal: {
          symbol,
          enabled,
          lastPrice,
          lastClosedClose: lastCandle.close,
          lastClosedTime: lastCandle.timestamp,
          regime,
          dailyClose,
          dailyEma,
          adx,
          adxPassing,
          atr,
          nextLongBreakout,
          nextShortBreakout,
          channelExitLong: exitLow,
          channelExitShort: exitHigh,
          superTrendDirection: null,
          superTrendLevel: null,
          action: 'skip',
          reason: `${baseLabel}: long breakout triggered, but cooling down after stop-out (${cooldownRemaining} closed candles left).`,
          cooldownRemaining,
          cooldownSide,
        },
        initialStopLoss: null,
        newTrailingStop: null,
        atr,
        entryHigh,
        entryLow,
        exitHigh,
        exitLow,
        superTrendValue: null,
        superTrendDirection: null,
      };
    }

    const initialStopLoss = computeInitialStop('Buy', lastCandle.close, atr, settings.atrMultiplier);
    return {
      signal: {
        symbol,
        enabled,
        lastPrice,
        lastClosedClose: lastCandle.close,
        lastClosedTime: lastCandle.timestamp,
        regime,
        dailyClose,
        dailyEma,
        adx,
        adxPassing,
        atr,
        nextLongBreakout,
        nextShortBreakout,
        channelExitLong: exitLow,
        channelExitShort: exitHigh,
        superTrendDirection: null,
        superTrendLevel: null,
        action: 'enter_long',
        reason: `${baseLabel}: ${regimeText}, ADX ${adx.toFixed(1)}, 4H closed above ${settings.donchianEntryLength}-candle high (${fmt(entryHigh, dec)}), opening long, risk ${settings.riskPerTradePct}%.`,
        cooldownRemaining: 0,
        cooldownSide: null,
      },
      initialStopLoss,
      newTrailingStop: initialStopLoss,
      atr,
      entryHigh,
      entryLow,
      exitHigh,
      exitLow,
      superTrendValue: null,
      superTrendDirection: null,
    };
  }

  // SHORT breakout check
  if (regime === 'short_only' && lastCandle.close < entryLow) {
    if (cooldownSide === 'Sell' && cooldownRemaining > 0) {
      return {
        signal: {
          symbol,
          enabled,
          lastPrice,
          lastClosedClose: lastCandle.close,
          lastClosedTime: lastCandle.timestamp,
          regime,
          dailyClose,
          dailyEma,
          adx,
          adxPassing,
          atr,
          nextLongBreakout,
          nextShortBreakout,
          channelExitLong: exitLow,
          channelExitShort: exitHigh,
          superTrendDirection: null,
          superTrendLevel: null,
          action: 'skip',
          reason: `${baseLabel}: short breakout triggered, but cooling down after stop-out (${cooldownRemaining} closed candles left).`,
          cooldownRemaining,
          cooldownSide,
        },
        initialStopLoss: null,
        newTrailingStop: null,
        atr,
        entryHigh,
        entryLow,
        exitHigh,
        exitLow,
        superTrendValue: null,
        superTrendDirection: null,
      };
    }

    const initialStopLoss = computeInitialStop('Sell', lastCandle.close, atr, settings.atrMultiplier);
    return {
      signal: {
        symbol,
        enabled,
        lastPrice,
        lastClosedClose: lastCandle.close,
        lastClosedTime: lastCandle.timestamp,
        regime,
        dailyClose,
        dailyEma,
        adx,
        adxPassing,
        atr,
        nextLongBreakout,
        nextShortBreakout,
        channelExitLong: exitLow,
        channelExitShort: exitHigh,
        superTrendDirection: null,
        superTrendLevel: null,
        action: 'enter_short',
        reason: `${baseLabel}: ${regimeText}, ADX ${adx.toFixed(1)}, 4H closed below ${settings.donchianEntryLength}-candle low (${fmt(entryLow, dec)}), opening short, risk ${settings.riskPerTradePct}%.`,
        cooldownRemaining: 0,
        cooldownSide: null,
      },
      initialStopLoss,
      newTrailingStop: initialStopLoss,
      atr,
      entryHigh,
      entryLow,
      exitHigh,
      exitLow,
      superTrendValue: null,
      superTrendDirection: null,
    };
  }

  // No breakout on this closed candle
  const breakoutMsg =
    regime === 'long_only'
      ? `waiting for close above ${fmt(nextLongBreakout, dec)}`
      : `waiting for close below ${fmt(nextShortBreakout, dec)}`;

  return {
    signal: {
      symbol,
      enabled,
      lastPrice,
      lastClosedClose: lastCandle.close,
      lastClosedTime: lastCandle.timestamp,
      regime,
      dailyClose,
      dailyEma,
      adx,
      adxPassing,
      atr,
      nextLongBreakout,
      nextShortBreakout,
      channelExitLong: exitLow,
      channelExitShort: exitHigh,
      superTrendDirection: null,
      superTrendLevel: null,
      action: 'skip',
      reason: `${baseLabel}: ${regimeText}, ADX ${adx.toFixed(1)}, ${breakoutMsg}.`,
      cooldownRemaining,
      cooldownSide,
    },
    initialStopLoss: null,
    newTrailingStop: null,
    atr,
    entryHigh,
    entryLow,
    exitHigh,
    exitLow,
    superTrendValue: null,
    superTrendDirection: null,
  };
}

/**
 * Alternative strategy: SuperTrend (ATR period 10, multiplier 3) on closed 1D candles.
 * Enters when direction flips, trails stop at the SuperTrend band.
 */
export function evaluateSuperTrendSignal(params: {
  symbol: TradingPair;
  enabled: boolean;
  dailyCandles: Candle[];
  settings: StrategySettings;
  lastPrice: number | null;
  activePosition: ActivePositionContext | null;
}): StrategyEvaluation {
  const { symbol, enabled, settings, lastPrice, activePosition } = params;
  const closed = filterClosedCandles(params.dailyCandles);
  const dec = priceDecimalsForSymbol(symbol);
  const baseLabel = symbol.replace('USDT', '');

  if (closed.length < settings.superTrendAtrPeriod + 5) {
    return {
      signal: {
        symbol,
        enabled,
        lastPrice,
        lastClosedClose: closed.at(-1)?.close ?? null,
        lastClosedTime: closed.at(-1)?.timestamp ?? null,
        regime: 'unavailable',
        dailyClose: closed.at(-1)?.close ?? null,
        dailyEma: null,
        adx: null,
        adxPassing: true,
        atr: null,
        nextLongBreakout: null,
        nextShortBreakout: null,
        channelExitLong: null,
        channelExitShort: null,
        superTrendDirection: null,
        superTrendLevel: null,
        action: 'skip',
        reason: `${baseLabel}: waiting for enough 1D candles for SuperTrend.`,
        cooldownRemaining: 0,
        cooldownSide: null,
      },
      initialStopLoss: null,
      newTrailingStop: null,
      atr: null,
      entryHigh: null,
      entryLow: null,
      exitHigh: null,
      exitLow: null,
      superTrendValue: null,
      superTrendDirection: null,
    };
  }

  const st = calculateSuperTrend(closed, settings.superTrendAtrPeriod, settings.superTrendMultiplier);
  const atrSeries = calculateATR(closed, settings.superTrendAtrPeriod);
  const lastIdx = closed.length - 1;
  const prev = st[lastIdx - 1];
  const curr = st[lastIdx];
  const lastCandle = closed[lastIdx];
  const atr = atrSeries[lastIdx];
  const regime = curr.direction === 'up' ? 'long_only' : curr.direction === 'down' ? 'short_only' : 'unavailable';

  let action: PairSignal['action'] = 'skip';
  let reason = `${baseLabel}: SuperTrend 1D is ${curr.direction ?? 'unavailable'} at ${fmt(curr.value, dec)}.`;
  let initialStopLoss: number | null = null;
  let newTrailingStop: number | null = null;

  if (activePosition) {
    if (curr.direction === 'down' && activePosition.side === 'Buy') {
      action = 'exit_long';
      reason = `${baseLabel}: SuperTrend 1D flipped bearish (${fmt(curr.value, dec)}), closing long.`;
    } else if (curr.direction === 'up' && activePosition.side === 'Sell') {
      action = 'exit_short';
      reason = `${baseLabel}: SuperTrend 1D flipped bullish (${fmt(curr.value, dec)}), closing short.`;
    } else {
      action = 'hold';
      if (curr.value !== null) {
        newTrailingStop =
          activePosition.side === 'Buy'
            ? Math.max(activePosition.currentStop, curr.value)
            : Math.min(activePosition.currentStop, curr.value);
      }
      reason = `${baseLabel}: holding ${activePosition.side === 'Buy' ? 'long' : 'short'} on SuperTrend 1D (${fmt(newTrailingStop ?? activePosition.currentStop, dec)}).`;
    }
  } else if (enabled && prev.direction && curr.direction && curr.value !== null) {
    if (prev.direction === 'down' && curr.direction === 'up') {
      action = 'enter_long';
      initialStopLoss = curr.value;
      newTrailingStop = curr.value;
      reason = `${baseLabel}: SuperTrend 1D flipped bullish at ${fmt(lastCandle.close, dec)}, opening long with stop ${fmt(curr.value, dec)}.`;
    } else if (prev.direction === 'up' && curr.direction === 'down') {
      action = 'enter_short';
      initialStopLoss = curr.value;
      newTrailingStop = curr.value;
      reason = `${baseLabel}: SuperTrend 1D flipped bearish at ${fmt(lastCandle.close, dec)}, opening short with stop ${fmt(curr.value, dec)}.`;
    } else {
      reason = `${baseLabel}: SuperTrend 1D remains ${curr.direction === 'up' ? 'bullish' : 'bearish'} (band ${fmt(curr.value, dec)}), waiting for trend flip.`;
    }
  }

  return {
    signal: {
      symbol,
      enabled,
      lastPrice,
      lastClosedClose: lastCandle.close,
      lastClosedTime: lastCandle.timestamp,
      regime,
      dailyClose: lastCandle.close,
      dailyEma: null,
      adx: null,
      adxPassing: true,
      atr,
      nextLongBreakout: curr.direction === 'down' ? curr.value : null,
      nextShortBreakout: curr.direction === 'up' ? curr.value : null,
      channelExitLong: curr.direction === 'up' ? curr.value : null,
      channelExitShort: curr.direction === 'down' ? curr.value : null,
      superTrendDirection: curr.direction,
      superTrendLevel: curr.value,
      action,
      reason,
      cooldownRemaining: 0,
      cooldownSide: null,
    },
    initialStopLoss,
    newTrailingStop,
    atr,
    entryHigh: null,
    entryLow: null,
    exitHigh: null,
    exitLow: null,
    superTrendValue: curr.value,
    superTrendDirection: curr.direction,
  };
}
