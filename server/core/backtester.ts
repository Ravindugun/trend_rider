import type {
  BacktestMetrics,
  BacktestResult,
  BacktestTrade,
  Candle,
  EquityPoint,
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
import { computeChandelierStop, computeInitialStop, findLastClosedRegimeIndex, timeframeToMs } from './strategy';

interface OpenSimTrade {
  id: number;
  symbol: TradingPair;
  side: PositionSide;
  entryTime: number;
  entryPrice: number;
  size: number;
  entryFee: number;
  stopPrice: number;
  highestHigh: number;
  lowestLow: number;
}

interface SymbolSeries {
  symbol: TradingPair;
  entry: Candle[];
  daily: Candle[];
  dailyEma: (number | null)[];
  atr: (number | null)[];
  adx: (number | null)[];
  entryHigh: (number | null)[];
  entryLow: (number | null)[];
  exitHigh: (number | null)[];
  exitLow: (number | null)[];
  superTrend: { value: number | null; direction: 'up' | 'down' | null }[];
  dailyAtr: (number | null)[];
}

function applySlippage(price: number, side: PositionSide, isEntry: boolean, slippagePct: number): number {
  const slip = slippagePct / 100;
  // Buying pays slightly higher; selling receives slightly lower
  const isBuyOrder = (side === 'Buy' && isEntry) || (side === 'Sell' && !isEntry);
  return isBuyOrder ? price * (1 + slip) : price * (1 - slip);
}

function computeMetrics(
  label: string,
  trades: BacktestTrade[],
  equityCurve: EquityPoint[],
  startingEquity: number,
  startTime: number,
  endTime: number,
): BacktestMetrics {
  const endingEquity = equityCurve.length > 0 ? equityCurve[equityCurve.length - 1].equity : startingEquity;
  const totalReturnPct = startingEquity > 0 ? ((endingEquity - startingEquity) / startingEquity) * 100 : 0;

  let wins = 0;
  let losses = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let totalFees = 0;

  for (const t of trades) {
    totalFees += t.fees;
    if (t.netPnl > 0) {
      wins += 1;
      grossProfit += t.netPnl;
    } else if (t.netPnl < 0) {
      losses += 1;
      grossLoss += Math.abs(t.netPnl);
    }
  }

  let peak = startingEquity;
  let maxDrawdownPct = 0;
  for (const p of equityCurve) {
    if (p.equity > peak) peak = p.equity;
    const dd = peak > 0 ? ((peak - p.equity) / peak) * 100 : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  const numTrades = trades.length;
  const winRatePct = numTrades > 0 ? (wins / numTrades) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 999 : null;
  const avgWin = wins > 0 ? grossProfit / wins : 0;
  const avgLoss = losses > 0 ? grossLoss / losses : 0;

  return {
    label,
    startTime,
    endTime,
    startingEquity,
    endingEquity,
    totalReturnPct,
    numTrades,
    wins,
    losses,
    winRatePct,
    profitFactor,
    avgWin,
    avgLoss,
    maxDrawdownPct,
    totalFees,
  };
}

/**
 * Pure portfolio backtest engine supporting both single-symbol and combined multi-symbol runs.
 * Models trading fees (default 0.055%/side), slippage (default 0.05%/side),
 * leverage cap, max open positions, stop-out cooldown, and split-sample validation.
 */
export function runBacktest(params: {
  candlesBySymbol: Record<string, { entry: Candle[]; daily: Candle[] }>;
  symbols: TradingPair[];
  settings: StrategySettings;
  startingEquity?: number;
  years?: number;
}): BacktestResult {
  const { settings, symbols, candlesBySymbol } = params;
  const startingEquity = params.startingEquity ?? 10_000;
  const years = params.years ?? 2;
  const feeRate = settings.feeRatePct / 100;
  const slippagePct = settings.slippagePct;
  const isSuperTrend = settings.strategyMode === 'supertrend_1d';
  const entryTfMs = isSuperTrend ? 86_400_000 : timeframeToMs(settings.entryTimeframe);

  // Build indicator series per symbol
  const seriesMap = new Map<TradingPair, SymbolSeries>();
  const candleCountBySymbol: Record<string, number> = {};
  const allTimestampsSet = new Set<number>();

  for (const sym of symbols) {
    const raw = candlesBySymbol[sym];
    if (!raw) continue;
    const entry = (isSuperTrend ? raw.daily : raw.entry).filter((c) => c.closed).sort((a, b) => a.timestamp - b.timestamp);
    const daily = raw.daily.filter((c) => c.closed).sort((a, b) => a.timestamp - b.timestamp);
    candleCountBySymbol[sym] = entry.length;
    if (entry.length === 0) continue;

    const entryDonchian = calculatePriorDonchian(entry, settings.donchianEntryLength);
    const exitDonchian = calculatePriorDonchian(entry, settings.donchianExitLength);

    seriesMap.set(sym, {
      symbol: sym,
      entry,
      daily,
      dailyEma: calculateEMA(daily.map((c) => c.close), settings.emaRegimeLength),
      atr: calculateATR(entry, settings.atrPeriod),
      adx: calculateADX(entry, settings.adxPeriod),
      entryHigh: entryDonchian.high,
      entryLow: entryDonchian.low,
      exitHigh: exitDonchian.high,
      exitLow: exitDonchian.low,
      superTrend: calculateSuperTrend(daily, settings.superTrendAtrPeriod, settings.superTrendMultiplier),
      dailyAtr: calculateATR(daily, settings.superTrendAtrPeriod),
    });

    for (const c of entry) allTimestampsSet.add(c.timestamp);
  }

  const timeline = Array.from(allTimestampsSet).sort((a, b) => a - b);
  // Build fast index lookup: symbol -> timestamp -> barIndex
  const indexLookup = new Map<TradingPair, Map<number, number>>();
  for (const [sym, s] of seriesMap.entries()) {
    const m = new Map<number, number>();
    s.entry.forEach((c, idx) => m.set(c.timestamp, idx));
    indexLookup.set(sym, m);
  }

  const startTime = timeline[0] ?? Date.now();
  const endTime = timeline[timeline.length - 1] ?? startTime;
  const splitTimestamp = startTime + (endTime - startTime) / 2;

  let equity = startingEquity;
  let peakEquity = startingEquity;
  let nextTradeId = 1;

  const openPositions = new Map<TradingPair, OpenSimTrade>();
  const lastStopInfo = new Map<TradingPair, { side: PositionSide; barIndex: number }>();
  const trades: BacktestTrade[] = [];
  const equityCurve: EquityPoint[] = [];

  // Track last known close for mark-to-market equity calculation
  const lastCloseBySymbol = new Map<TradingPair, number>();

  const closeTrade = (
    sym: TradingPair,
    exitTime: number,
    rawExitPrice: number,
    reason: BacktestTrade['exitReason'],
    barIndex: number,
  ) => {
    const pos = openPositions.get(sym);
    if (!pos) return;
    const exitPrice = applySlippage(rawExitPrice, pos.side, false, slippagePct);
    const grossPnl =
      pos.side === 'Buy'
        ? (exitPrice - pos.entryPrice) * pos.size
        : (pos.entryPrice - exitPrice) * pos.size;
    const exitFee = exitPrice * pos.size * feeRate;
    const totalFees = pos.entryFee + exitFee;
    const netPnl = grossPnl - totalFees;
    const notional = pos.entryPrice * pos.size;

    equity += netPnl;
    openPositions.delete(sym);

    if (reason === 'stop' || reason === 'trail') {
      lastStopInfo.set(sym, { side: pos.side, barIndex });
    }

    trades.push({
      id: pos.id,
      symbol: sym,
      side: pos.side,
      entryTime: pos.entryTime,
      exitTime,
      entryPrice: pos.entryPrice,
      exitPrice,
      size: pos.size,
      grossPnl,
      fees: totalFees,
      netPnl,
      returnPct: notional > 0 ? (netPnl / notional) * 100 : 0,
      exitReason: reason,
      half: exitTime <= splitTimestamp ? 'first' : 'second',
    });
  };

  for (const ts of timeline) {
    // 1. Update open positions: check intra-candle stop/trail hit, then closed-candle exits & trail moves
    for (const sym of symbols) {
      const s = seriesMap.get(sym);
      const idx = indexLookup.get(sym)?.get(ts);
      if (!s || idx === undefined) continue;
      const bar = s.entry[idx];
      lastCloseBySymbol.set(sym, bar.close);

      const pos = openPositions.get(sym);
      if (!pos) continue;

      // Conservative stop check first using bar high/low (worst case inside the candle)
      const initialOrTrailReason: BacktestTrade['exitReason'] =
        (pos.side === 'Buy' && pos.stopPrice > pos.entryPrice) ||
        (pos.side === 'Sell' && pos.stopPrice < pos.entryPrice)
          ? 'trail'
          : 'stop';

      if (pos.side === 'Buy' && bar.low <= pos.stopPrice) {
        closeTrade(sym, ts, Math.min(pos.stopPrice, bar.open), initialOrTrailReason, idx);
        continue;
      }
      if (pos.side === 'Sell' && bar.high >= pos.stopPrice) {
        closeTrade(sym, ts, Math.max(pos.stopPrice, bar.open), initialOrTrailReason, idx);
        continue;
      }

      if (isSuperTrend) {
        const stPoint = s.superTrend[idx];
        if (stPoint.direction === 'down' && pos.side === 'Buy') {
          closeTrade(sym, ts, bar.close, 'supertrend', idx);
          continue;
        }
        if (stPoint.direction === 'up' && pos.side === 'Sell') {
          closeTrade(sym, ts, bar.close, 'supertrend', idx);
          continue;
        }
        if (stPoint.value !== null) {
          pos.stopPrice =
            pos.side === 'Buy'
              ? Math.max(pos.stopPrice, stPoint.value)
              : Math.min(pos.stopPrice, stPoint.value);
        }
      } else {
        // Channel exit check on closed candle
        const exLow = s.exitLow[idx];
        const exHigh = s.exitHigh[idx];
        if (pos.side === 'Buy' && exLow !== null && bar.close < exLow) {
          closeTrade(sym, ts, bar.close, 'channel', idx);
          continue;
        }
        if (pos.side === 'Sell' && exHigh !== null && bar.close > exHigh) {
          closeTrade(sym, ts, bar.close, 'channel', idx);
          continue;
        }

        // Update Chandelier trailing stop for the NEXT candle (no lookahead!)
        pos.highestHigh = Math.max(pos.highestHigh, bar.high);
        pos.lowestLow = Math.min(pos.lowestLow, bar.low);
        const atr = s.atr[idx];
        if (atr !== null) {
          pos.stopPrice = computeChandelierStop(
            pos.side,
            pos.highestHigh,
            pos.lowestLow,
            atr,
            settings.atrMultiplier,
            pos.stopPrice,
          );
        }
      }
    }

    // 2. Check new entries on symbols without an open position
    for (const sym of symbols) {
      if (openPositions.size >= settings.maxOpenPositions) break;
      if (openPositions.has(sym)) continue;

      const s = seriesMap.get(sym);
      const idx = indexLookup.get(sym)?.get(ts);
      if (!s || idx === undefined || idx < 1) continue;
      const bar = s.entry[idx];

      let entrySide: PositionSide | null = null;
      let rawStop: number | null = null;

      if (isSuperTrend) {
        const prevSt = s.superTrend[idx - 1];
        const currSt = s.superTrend[idx];
        if (prevSt?.direction === 'down' && currSt?.direction === 'up' && currSt.value !== null && currSt.value < bar.close) {
          entrySide = 'Buy';
          rawStop = currSt.value;
        } else if (prevSt?.direction === 'up' && currSt?.direction === 'down' && currSt.value !== null && currSt.value > bar.close) {
          entrySide = 'Sell';
          rawStop = currSt.value;
        }
      } else {
        const atr = s.atr[idx];
        const adx = s.adx[idx];
        const eHigh = s.entryHigh[idx];
        const eLow = s.entryLow[idx];
        if (atr === null || adx === null || eHigh === null || eLow === null) continue;
        if (adx <= settings.adxThreshold) continue;

        const regimeIdx = findLastClosedRegimeIndex(s.daily, bar.timestamp, entryTfMs);
        if (regimeIdx < 0) continue;
        const dailyClose = s.daily[regimeIdx].close;
        const dailyEma = s.dailyEma[regimeIdx];
        if (dailyEma === null) continue;

        const lastStop = lastStopInfo.get(sym);
        const allowSide = (side: PositionSide) =>
          !lastStop || lastStop.side !== side || idx - lastStop.barIndex >= settings.stopOutCooldownCandles;

        if (dailyClose > dailyEma && bar.close > eHigh && allowSide('Buy')) {
          entrySide = 'Buy';
          rawStop = computeInitialStop('Buy', bar.close, atr, settings.atrMultiplier);
        } else if (dailyClose < dailyEma && bar.close < eLow && allowSide('Sell')) {
          entrySide = 'Sell';
          rawStop = computeInitialStop('Sell', bar.close, atr, settings.atrMultiplier);
        }
      }

      if (!entrySide || rawStop === null || equity <= 0) continue;

      const entryPrice = applySlippage(bar.close, entrySide, true, slippagePct);
      const stopDistance = Math.abs(entryPrice - rawStop);
      if (stopDistance <= 0) continue;

      const riskUsd = equity * (settings.riskPerTradePct / 100);
      let size = riskUsd / stopDistance;
      const maxNotional = equity * settings.leverageCap;
      if (size * entryPrice > maxNotional) {
        size = maxNotional / entryPrice;
      }
      if (size <= 0 || !Number.isFinite(size)) continue;

      const entryFee = entryPrice * size * feeRate;
      openPositions.set(sym, {
        id: nextTradeId++,
        symbol: sym,
        side: entrySide,
        entryTime: ts,
        entryPrice,
        size,
        entryFee,
        stopPrice: rawStop,
        highestHigh: bar.high,
        lowestLow: bar.low,
      });
    }

    // 3. Record mark-to-market equity point
    let unrealized = 0;
    for (const [sym, pos] of openPositions.entries()) {
      const mark = lastCloseBySymbol.get(sym) ?? pos.entryPrice;
      unrealized += pos.side === 'Buy' ? (mark - pos.entryPrice) * pos.size : (pos.entryPrice - mark) * pos.size;
      unrealized -= pos.entryFee;
    }
    const mtmEquity = Math.max(0, equity + unrealized);
    if (mtmEquity > peakEquity) peakEquity = mtmEquity;
    const drawdownPct = peakEquity > 0 ? ((peakEquity - mtmEquity) / peakEquity) * 100 : 0;

    equityCurve.push({ timestamp: ts, equity: mtmEquity, drawdownPct });
  }

  // Close remaining open positions at end of test
  for (const sym of Array.from(openPositions.keys())) {
    const s = seriesMap.get(sym);
    const lastBar = s?.entry.at(-1);
    if (lastBar) {
      closeTrade(sym, lastBar.timestamp, lastBar.close, 'end_of_test', (s?.entry.length ?? 1) - 1);
    }
  }
  if (equityCurve.length > 0) {
    equityCurve[equityCurve.length - 1].equity = equity;
  }

  // Split-sample curves and metrics
  const firstHalfCurve = equityCurve.filter((p) => p.timestamp <= splitTimestamp);
  const secondHalfCurve = equityCurve.filter((p) => p.timestamp > splitTimestamp);
  const firstHalfTrades = trades.filter((t) => t.half === 'first');
  const secondHalfTrades = trades.filter((t) => t.half === 'second');
  const secondStartEquity = firstHalfCurve.at(-1)?.equity ?? startingEquity;

  return {
    strategyMode: settings.strategyMode,
    symbols,
    years,
    dataSource: 'bybit_public',
    candleCountBySymbol,
    startTime,
    endTime,
    startingEquity,
    splitTimestamp,
    full: computeMetrics('Full Period', trades, equityCurve, startingEquity, startTime, endTime),
    firstHalf: computeMetrics(
      'First Half (In-Sample)',
      firstHalfTrades,
      firstHalfCurve,
      startingEquity,
      startTime,
      splitTimestamp,
    ),
    secondHalf: computeMetrics(
      'Second Half (Out-of-Sample)',
      secondHalfTrades,
      secondHalfCurve,
      secondStartEquity,
      splitTimestamp,
      endTime,
    ),
    equityCurve: downsampleCurve(equityCurve, 400),
    trades,
    settingsUsed: settings,
  };
}

function downsampleCurve(curve: EquityPoint[], maxPoints: number): EquityPoint[] {
  if (curve.length <= maxPoints) return curve;
  const step = (curve.length - 1) / (maxPoints - 1);
  const result: EquityPoint[] = [];
  for (let i = 0; i < maxPoints; i++) {
    result.push(curve[Math.round(i * step)]);
  }
  return result;
}
