import type { Candle } from '../../src/types/trading';

/**
 * Technical indicators for Trend Rider and SuperTrend 1D strategies.
 * All functions are pure and operate on chronological arrays (oldest first).
 * None of these functions look ahead past index `i`.
 */

/** Exponential Moving Average (EMA). Seeded with SMA of the first `period` values. */
export function calculateEMA(values: number[], period: number): (number | null)[] {
  const result: (number | null)[] = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return result;

  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += values[i];
  }
  let ema = sum / period;
  result[period - 1] = ema;

  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    result[i] = ema;
  }
  return result;
}

/** True Range array matching candles length (first element uses high - low). */
export function calculateTrueRange(candles: Candle[]): number[] {
  const tr: number[] = new Array(candles.length).fill(0);
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (i === 0) {
      tr[i] = c.high - c.low;
    } else {
      const prevClose = candles[i - 1].close;
      tr[i] = Math.max(
        c.high - c.low,
        Math.abs(c.high - prevClose),
        Math.abs(c.low - prevClose),
      );
    }
  }
  return tr;
}

/** Average True Range (ATR) using Wilder's smoothing method. */
export function calculateATR(candles: Candle[], period: number): (number | null)[] {
  const result: (number | null)[] = new Array(candles.length).fill(null);
  if (period <= 0 || candles.length < period) return result;

  const tr = calculateTrueRange(candles);
  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += tr[i];
  }
  let atr = sum / period;
  result[period - 1] = atr;

  for (let i = period; i < candles.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    result[i] = atr;
  }
  return result;
}

/**
 * Average Directional Index (ADX) using Wilder's smoothing.
 * Used as the chop filter: skip breakouts unless ADX > threshold (default 20).
 */
export function calculateADX(candles: Candle[], period: number): (number | null)[] {
  const len = candles.length;
  const result: (number | null)[] = new Array(len).fill(null);
  if (period <= 0 || len < period * 2) return result;

  const tr = calculateTrueRange(candles);
  const plusDM: number[] = new Array(len).fill(0);
  const minusDM: number[] = new Array(len).fill(0);

  for (let i = 1; i < len; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    if (upMove > downMove && upMove > 0) {
      plusDM[i] = upMove;
    }
    if (downMove > upMove && downMove > 0) {
      minusDM[i] = downMove;
    }
  }

  let smoothTR = 0;
  let smoothPlusDM = 0;
  let smoothMinusDM = 0;
  for (let i = 1; i <= period; i++) {
    smoothTR += tr[i];
    smoothPlusDM += plusDM[i];
    smoothMinusDM += minusDM[i];
  }

  const dxValues: number[] = [];
  const calcDX = (sTR: number, sP: number, sM: number): number => {
    if (sTR <= 0) return 0;
    const plusDI = (100 * sP) / sTR;
    const minusDI = (100 * sM) / sTR;
    const denom = plusDI + minusDI;
    return denom <= 0 ? 0 : (100 * Math.abs(plusDI - minusDI)) / denom;
  };

  dxValues.push(calcDX(smoothTR, smoothPlusDM, smoothMinusDM));

  let adx: number | null = null;
  for (let i = period + 1; i < len; i++) {
    smoothTR = smoothTR - smoothTR / period + tr[i];
    smoothPlusDM = smoothPlusDM - smoothPlusDM / period + plusDM[i];
    smoothMinusDM = smoothMinusDM - smoothMinusDM / period + minusDM[i];

    const dx = calcDX(smoothTR, smoothPlusDM, smoothMinusDM);
    dxValues.push(dx);

    if (adx === null && dxValues.length === period) {
      adx = dxValues.reduce((a, b) => a + b, 0) / period;
      result[i] = adx;
    } else if (adx !== null) {
      adx = (adx * (period - 1) + dx) / period;
      result[i] = adx;
    }
  }

  return result;
}

/**
 * Donchian Channel using STRICTLY PRIOR candles: indices [i - period, i - 1].
 * Zero lookahead: candle `i` itself is never included in its own breakout band.
 */
export function calculatePriorDonchian(
  candles: Candle[],
  period: number,
): { high: (number | null)[]; low: (number | null)[] } {
  const len = candles.length;
  const high: (number | null)[] = new Array(len).fill(null);
  const low: (number | null)[] = new Array(len).fill(null);
  if (period <= 0 || len <= period) return { high, low };

  for (let i = period; i < len; i++) {
    let maxH = -Infinity;
    let minL = Infinity;
    for (let j = i - period; j < i; j++) {
      if (candles[j].high > maxH) maxH = candles[j].high;
      if (candles[j].low < minL) minL = candles[j].low;
    }
    high[i] = maxH;
    low[i] = minL;
  }

  return { high, low };
}

export interface SuperTrendPoint {
  value: number | null;
  direction: 'up' | 'down' | null;
}

/**
 * Standard SuperTrend indicator (default ATR period 10, multiplier 3).
 * Used as the optional alternative 1D strategy for comparison & backtesting.
 */
export function calculateSuperTrend(
  candles: Candle[],
  atrPeriod = 10,
  multiplier = 3,
): SuperTrendPoint[] {
  const len = candles.length;
  const result: SuperTrendPoint[] = Array.from({ length: len }, () => ({
    value: null,
    direction: null,
  }));
  const atr = calculateATR(candles, atrPeriod);

  let prevFinalUpper = 0;
  let prevFinalLower = 0;
  let prevDirection: 'up' | 'down' = 'up';
  let initialized = false;

  for (let i = 0; i < len; i++) {
    const a = atr[i];
    if (a === null) continue;

    const c = candles[i];
    const hl2 = (c.high + c.low) / 2;
    const basicUpper = hl2 + multiplier * a;
    const basicLower = hl2 - multiplier * a;

    if (!initialized) {
      prevFinalUpper = basicUpper;
      prevFinalLower = basicLower;
      prevDirection = c.close >= hl2 ? 'up' : 'down';
      initialized = true;
      result[i] = {
        value: prevDirection === 'up' ? prevFinalLower : prevFinalUpper,
        direction: prevDirection,
      };
      continue;
    }

    const prevClose = candles[i - 1].close;
    const finalUpper =
      basicUpper < prevFinalUpper || prevClose > prevFinalUpper
        ? basicUpper
        : prevFinalUpper;
    const finalLower =
      basicLower > prevFinalLower || prevClose < prevFinalLower
        ? basicLower
        : prevFinalLower;

    let direction: 'up' | 'down' = prevDirection;
    if (prevDirection === 'up' && c.close < finalLower) {
      direction = 'down';
    } else if (prevDirection === 'down' && c.close > finalUpper) {
      direction = 'up';
    }

    prevFinalUpper = finalUpper;
    prevFinalLower = finalLower;
    prevDirection = direction;

    result[i] = {
      value: direction === 'up' ? finalLower : finalUpper,
      direction,
    };
  }

  return result;
}

/** Simple Moving Average (SMA) over the trailing `period` values including index `i`. */
export function calculateSMA(values: number[], period: number): (number | null)[] {
  const result: (number | null)[] = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return result;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) {
      sum -= values[i - period];
    }
    if (i >= period - 1) {
      result[i] = sum / period;
    }
  }
  return result;
}

/**
 * Relative Strength Index (RSI) using Wilder's smoothing (default period 14).
 * Zero lookahead: value at index `i` uses only closes `[0..i]`.
 */
export function calculateRSI(values: number[], period = 14): (number | null)[] {
  const len = values.length;
  const result: (number | null)[] = new Array(len).fill(null);
  if (period <= 0 || len <= period) return result;

  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const delta = values[i] - values[i - 1];
    if (delta > 0) avgGain += delta;
    else avgLoss -= delta;
  }
  avgGain /= period;
  avgLoss /= period;

  result[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < len; i++) {
    const delta = values[i] - values[i - 1];
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    result[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return result;
}

/**
 * Session VWAP resetting every day at 00:00 UTC.
 * Uses typical price (H + L + C) / 3 weighted by bar volume.
 */
export function calculateSessionVWAP(candles: Candle[]): (number | null)[] {
  const result: (number | null)[] = new Array(candles.length).fill(null);
  let currentDay = '';
  let cumPV = 0;
  let cumVol = 0;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const dayKey = new Date(c.timestamp).toISOString().slice(0, 10);
    if (dayKey !== currentDay) {
      currentDay = dayKey;
      cumPV = 0;
      cumVol = 0;
    }
    const typical = (c.high + c.low + c.close) / 3;
    const vol = Math.max(0, c.volume);
    cumPV += typical * vol;
    cumVol += vol;
    result[i] = cumVol > 0 ? cumPV / cumVol : c.close;
  }
  return result;
}

