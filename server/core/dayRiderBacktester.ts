import type {
  Candle,
  DayRiderBacktestResult,
  DayRiderBacktestSummary,
  DayRiderBacktestTrade,
  DayRiderBucketMetrics,
  DayRiderSettings,
  EquityPoint,
  PositionSide,
  TradingPair,
} from '../../src/types/trading';
import {
  checkCostGuard,
  computeDayRiderInitialStop,
  isWithinUtcSession,
} from './dayRider';
import {
  calculateATR,
  calculateEMA,
  calculateRSI,
  calculateSMA,
  calculateSessionVWAP,
} from './indicators';

const FIFTEEN_MIN_MS = 15 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

interface SimPosition {
  symbol: TradingPair;
  side: PositionSide;
  mode: 'A' | 'B';
  entryTime: number;
  entryHourUtc: number;
  entryPrice: number;
  initialSize: number;
  remainingSize: number;
  initialStop: number;
  currentStop: number;
  stopDistance: number;
  riskUsd: number;
  highestHigh: number;
  lowestLow: number;
  partialTpHit: boolean;
  realizedGrossPnl: number;
  realizedFees: number;
  realizedSlippage: number;
}

interface PreparedSymbolData {
  symbol: TradingPair;
  c15: Candle[];
  c1h: Candle[];
  ema20: (number | null)[];
  atr15: (number | null)[];
  rsi15: (number | null)[];
  vwap15: (number | null)[];
  volAvg15: (number | null)[];
  ema50_1h: (number | null)[];
  ema200_1h: (number | null)[];
  tsToIdx: Map<number, number>;
  orbByDay: Map<string, { high: number; low: number; endTs: number; skippedWide: boolean }>;
}

function computeProfitFactor(pnls: number[]): number | null {
  let grossWin = 0;
  let grossLoss = 0;
  for (const p of pnls) {
    if (p > 0) grossWin += p;
    else if (p < 0) grossLoss += Math.abs(p);
  }
  if (grossLoss === 0) return grossWin > 0 ? 999 : null;
  return grossWin / grossLoss;
}

function computeMaxDrawdownPct(values: number[]): number {
  let peak = -Infinity;
  let maxDd = 0;
  for (const v of values) {
    if (v > peak) peak = v;
    if (peak > 0) {
      const dd = ((peak - v) / peak) * 100;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}

function buildBucket(key: string, trades: DayRiderBacktestTrade[]): DayRiderBucketMetrics {
  const n = trades.length;
  const wins = trades.filter((t) => t.netPnl > 0).length;
  const losses = trades.filter((t) => t.netPnl < 0).length;
  const grossPnl = trades.reduce((acc, t) => acc + t.grossPnl, 0);
  const netPnl = trades.reduce((acc, t) => acc + t.netPnl, 0);
  const avgR = n > 0 ? trades.reduce((acc, t) => acc + t.rMultiple, 0) / n : 0;
  return {
    key,
    trades: n,
    wins,
    losses,
    winRatePct: n > 0 ? (wins / n) * 100 : 0,
    grossPnl,
    netPnl,
    avgR,
    expectancyR: avgR,
    profitFactor: computeProfitFactor(trades.map((t) => t.netPnl)),
  };
}

function summarize(
  label: string,
  trades: DayRiderBacktestTrade[],
  startingEquity: number,
  startTime: number,
  endTime: number,
  skippedByCostGuard: number,
): DayRiderBacktestSummary {
  const n = trades.length;
  const wins = trades.filter((t) => t.netPnl > 0).length;
  const losses = trades.filter((t) => t.netPnl < 0).length;
  const totalFees = trades.reduce((acc, t) => acc + t.fees, 0);
  const totalSlippage = trades.reduce((acc, t) => acc + t.slippageCost, 0);
  const totalCosts = totalFees + totalSlippage;
  const netPnlSum = trades.reduce((acc, t) => acc + t.netPnl, 0);
  const grossPnlSum = trades.reduce((acc, t) => acc + t.grossPnl, 0);
  const endingEquityNet = startingEquity + netPnlSum;
  const endingEquityGross = startingEquity + grossPnlSum;
  const avgR = n > 0 ? trades.reduce((acc, t) => acc + t.rMultiple, 0) / n : 0;

  // Build equity sequences for max drawdown
  const netSeq = [startingEquity];
  const grossSeq = [startingEquity];
  let eqNet = startingEquity;
  let eqGross = startingEquity;
  for (const t of trades) {
    eqNet += t.netPnl;
    eqGross += t.grossPnl;
    netSeq.push(eqNet);
    grossSeq.push(eqGross);
  }

  return {
    label,
    startTime,
    endTime,
    startingEquity,
    endingEquityNet,
    endingEquityGross,
    totalReturnNetPct: startingEquity > 0 ? (netPnlSum / startingEquity) * 100 : 0,
    totalReturnGrossPct: startingEquity > 0 ? (grossPnlSum / startingEquity) * 100 : 0,
    numTrades: n,
    wins,
    losses,
    winRatePct: n > 0 ? (wins / n) * 100 : 0,
    profitFactorNet: computeProfitFactor(trades.map((t) => t.netPnl)),
    profitFactorGross: computeProfitFactor(trades.map((t) => t.grossPnl)),
    avgR,
    expectancyR: avgR,
    maxDrawdownNetPct: computeMaxDrawdownPct(netSeq),
    maxDrawdownGrossPct: computeMaxDrawdownPct(grossSeq),
    totalFees,
    totalSlippage,
    totalCosts,
    skippedByCostGuard,
  };
}

/**
 * Simulates Day Rider (15m-1H) strictly on closed candles with zero lookahead.
 * Produces gross vs net of fees, R-multiples, expectancy, mode/pair/hour splits, and split-sample validation.
 */
export function runDayRiderBacktest(params: {
  candlesBySymbol: Record<string, { c15: Candle[]; c1h: Candle[] }>;
  symbols: TradingPair[];
  settings: DayRiderSettings;
  startingEquity?: number;
  days?: number;
}): DayRiderBacktestResult {
  const { settings, symbols } = params;
  const days = params.days ?? 90;
  const startingEquity = params.startingEquity ?? 10_000;
  const feeRate = settings.takerFeePct / 100;
  const slipRate = settings.slippagePct / 100;

  const prepared: PreparedSymbolData[] = [];
  const candleCountBySymbol: Record<string, number> = {};
  const allTimestamps = new Set<number>();

  let maxEnd = 0;
  for (const symbol of symbols) {
    const raw = params.candlesBySymbol[symbol];
    if (!raw) continue;
    const c15 = raw.c15.filter((c) => c.closed).sort((a, b) => a.timestamp - b.timestamp);
    const c1h = raw.c1h.filter((c) => c.closed).sort((a, b) => a.timestamp - b.timestamp);
    if (c15.length === 0 || c1h.length === 0) continue;

    candleCountBySymbol[symbol] = c15.length;
    const lastTs = c15[c15.length - 1].timestamp;
    if (lastTs > maxEnd) maxEnd = lastTs;

    const ema20 = calculateEMA(c15.map((c) => c.close), settings.emaPullbackPeriod);
    const atr15 = calculateATR(c15, settings.atrPeriod);
    const rsi15 = calculateRSI(c15.map((c) => c.close), settings.rsiPeriod);
    const vwap15 = calculateSessionVWAP(c15);
    const volAvg15 = calculateSMA(c15.map((c) => c.volume), settings.volumeAvgPeriod);
    const ema50_1h = calculateEMA(c1h.map((c) => c.close), settings.emaFastPeriod);
    const ema200_1h = calculateEMA(c1h.map((c) => c.close), settings.emaSlowPeriod);

    const tsToIdx = new Map<number, number>();
    const orbByDay = new Map<string, { high: number; low: number; endTs: number; skippedWide: boolean }>();

    for (let i = 0; i < c15.length; i++) {
      const c = c15[i];
      tsToIdx.set(c.timestamp, i);
      const d = new Date(c.timestamp);
      if (d.getUTCHours() === settings.openingRangeStartHourUtc && d.getUTCMinutes() === settings.openingRangeStartMinuteUtc) {
        const dayKey = d.toISOString().slice(0, 10);
        const rangeSize = c.high - c.low;
        const atrAt = atr15[i];
        orbByDay.set(dayKey, {
          high: c.high,
          low: c.low,
          endTs: c.timestamp + FIFTEEN_MIN_MS,
          skippedWide: atrAt !== null && rangeSize > settings.maxOpeningRangeAtrMult * atrAt,
        });
      }
    }

    prepared.push({ symbol, c15, c1h, ema20, atr15, rsi15, vwap15, volAvg15, ema50_1h, ema200_1h, tsToIdx, orbByDay });
  }

  const windowStart = maxEnd - days * 86_400_000;
  const splitTimestamp = windowStart + (maxEnd - windowStart) / 2;

  for (const p of prepared) {
    for (const c of p.c15) {
      if (c.timestamp >= windowStart && c.timestamp <= maxEnd) {
        allTimestamps.add(c.timestamp);
      }
    }
  }
  const timeline = Array.from(allTimestamps).sort((a, b) => a - b);

  // Track last closed 1H pointer per symbol for O(N) causal alignment
  const hPtr = new Map<TradingPair, number>();
  for (const p of prepared) hPtr.set(p.symbol, -1);

  let equityNet = startingEquity;
  let peakEquity = startingEquity;
  const openPositions = new Map<TradingPair, SimPosition>();
  const trades: DayRiderBacktestTrade[] = [];
  const equityCurve: EquityPoint[] = [];

  let currentDay = '';
  let dailyStartEquity = startingEquity;
  let dailyRealizedPnl = 0;
  let tradesToday = 0;
  let consecLossesToday = 0;
  let orbTakenLong = new Set<TradingPair>();
  let orbTakenShort = new Set<TradingPair>();
  let skippedByCostGuard = 0;
  let nextTradeId = 1;

  const finalizePosition = (
    pos: SimPosition,
    exitTime: number,
    exitPrice: number,
    exitReason: DayRiderBacktestTrade['exitReason'],
  ) => {
    const dir = pos.side === 'Buy' ? 1 : -1;
    const remGross = dir * (exitPrice - pos.entryPrice) * pos.remainingSize;
    const remFee = exitPrice * pos.remainingSize * feeRate;
    const remSlip = exitPrice * pos.remainingSize * slipRate;
    const totalGross = pos.realizedGrossPnl + remGross;
    const totalFees = pos.realizedFees + remFee;
    const totalSlip = pos.realizedSlippage + remSlip;
    const totalNet = totalGross - totalFees - totalSlip;
    const rMult = pos.riskUsd > 0 ? totalNet / pos.riskUsd : 0;

    equityNet += remGross - remFee - remSlip;
    dailyRealizedPnl += totalNet;
    if (totalNet < 0) consecLossesToday += 1;
    else consecLossesToday = 0;

    trades.push({
      id: nextTradeId++,
      symbol: pos.symbol,
      side: pos.side,
      mode: pos.mode,
      entryTime: pos.entryTime,
      exitTime,
      entryHourUtc: pos.entryHourUtc,
      entryPrice: pos.entryPrice,
      exitPrice,
      size: pos.initialSize,
      riskUsd: pos.riskUsd,
      grossPnl: totalGross,
      fees: totalFees,
      slippageCost: totalSlip,
      netPnl: totalNet,
      rMultiple: rMult,
      partialTpHit: pos.partialTpHit,
      exitReason,
      half: exitTime < splitTimestamp ? 'first' : 'second',
    });
    openPositions.delete(pos.symbol);
  };

  for (let tIdx = 0; tIdx < timeline.length; tIdx++) {
    const ts = timeline[tIdx];
    const dayKey = new Date(ts).toISOString().slice(0, 10);
    if (dayKey !== currentDay) {
      currentDay = dayKey;
      dailyStartEquity = equityNet;
      dailyRealizedPnl = 0;
      tradesToday = 0;
      consecLossesToday = 0;
      orbTakenLong = new Set();
      orbTakenShort = new Set();
    }

    for (const p of prepared) {
      const idx = p.tsToIdx.get(ts);
      if (idx === undefined || idx < 3) continue;
      const bar = p.c15[idx];

      // Advance causal 1H pointer to latest closed 1H bar completed by bar close
      let hp = hPtr.get(p.symbol) ?? -1;
      while (hp + 1 < p.c1h.length && p.c1h[hp + 1].timestamp + ONE_HOUR_MS <= ts + FIFTEEN_MIN_MS) {
        hp += 1;
      }
      hPtr.set(p.symbol, hp);

      const atr = p.atr15[idx];
      const ema20 = p.ema20[idx];
      const rsi = p.rsi15[idx];
      const vwap = p.vwap15[idx];
      const volAvg = p.volAvg15[idx];

      // 1. Manage existing open position
      const pos = openPositions.get(p.symbol);
      if (pos) {
        const isLong = pos.side === 'Buy';
        const dir = isLong ? 1 : -1;
        const stopHit = isLong ? bar.low <= pos.currentStop : bar.high >= pos.currentStop;
        if (stopHit) {
          const reason: DayRiderBacktestTrade['exitReason'] = pos.partialTpHit
            ? Math.abs(pos.currentStop - pos.entryPrice) <= pos.stopDistance * 0.05
              ? 'breakeven'
              : 'trail'
            : 'stop';
          finalizePosition(pos, ts, pos.currentStop, reason);
          continue;
        }

        // Partial 50% take profit at +1R -> move stop to break-even
        const partialPrice = pos.entryPrice + dir * settings.partialTakeProfitR * pos.stopDistance;
        if (!pos.partialTpHit && (isLong ? bar.high >= partialPrice : bar.low <= partialPrice)) {
          const partQty = pos.initialSize * 0.5;
          const partGross = dir * (partialPrice - pos.entryPrice) * partQty;
          const partFee = partialPrice * partQty * feeRate;
          const partSlip = partialPrice * partQty * slipRate;
          pos.realizedGrossPnl += partGross;
          pos.realizedFees += partFee;
          pos.realizedSlippage += partSlip;
          equityNet += partGross - partFee - partSlip;
          pos.remainingSize -= partQty;
          pos.partialTpHit = true;
          pos.currentStop = isLong
            ? Math.max(pos.currentStop, pos.entryPrice)
            : Math.min(pos.currentStop, pos.entryPrice);
        }

        // Hard +2.5R target
        const targetPrice = pos.entryPrice + dir * settings.hardTargetR * pos.stopDistance;
        if (isLong ? bar.high >= targetPrice : bar.low <= targetPrice) {
          finalizePosition(pos, ts, targetPrice, 'target_2_5r');
          continue;
        }

        // Force close after 12 hours
        if (ts + FIFTEEN_MIN_MS - pos.entryTime >= settings.maxHoldHours * ONE_HOUR_MS) {
          finalizePosition(pos, ts, bar.close, 'time_12h');
          continue;
        }

        // Trailing stop (1.5 x ATR from extreme after updating high/low)
        pos.highestHigh = Math.max(pos.highestHigh, bar.high);
        pos.lowestLow = Math.min(pos.lowestLow, bar.low);
        if (atr !== null) {
          const trailCandidate = isLong
            ? pos.highestHigh - settings.trailAtrMult * atr
            : pos.lowestLow + settings.trailAtrMult * atr;
          pos.currentStop = isLong
            ? Math.max(pos.currentStop, trailCandidate)
            : Math.min(pos.currentStop, trailCandidate);
        }
        continue;
      }

      // 2. Check daily risk limits & session before new entry
      if (openPositions.size >= settings.maxOpenTotal) continue;
      if (tradesToday >= settings.maxTradesPerDay) continue;
      if (consecLossesToday >= settings.maxConsecutiveLosses) continue;
      if (dailyStartEquity > 0 && dailyRealizedPnl <= -(settings.dailyLossLimitPct / 100) * dailyStartEquity) continue;
      if (!isWithinUtcSession(ts, settings.sessionStartHourUtc, settings.sessionEndHourUtc)) continue;
      if (hp < 0 || atr === null || ema20 === null || rsi === null || vwap === null) continue;

      const e50 = p.ema50_1h[hp];
      const e200 = p.ema200_1h[hp];
      const c1hClose = p.c1h[hp].close;
      if (e50 === null || e200 === null) continue;

      const gate: 'long' | 'short' | 'neutral' =
        e50 > e200 && c1hClose > e200
          ? 'long'
          : e50 < e200 && c1hClose < e200
            ? 'short'
            : 'neutral';
      if (gate === 'neutral') continue;

      let triggerSide: PositionSide | null = null;
      let triggerMode: 'A' | 'B' | null = null;
      let structuralLevel = bar.low;

      // Mode A — EMA/VWAP Pullback
      if (settings.mode === 'A' || settings.mode === 'both') {
        const startCheck = Math.max(0, idx - 2);
        if (gate === 'long') {
          let touched = false;
          let swingLow = Infinity;
          for (let j = startCheck; j <= idx; j++) {
            const ej = p.ema20[j];
            const aj = p.atr15[j] ?? atr;
            if (ej !== null && p.c15[j].low <= ej + settings.pullbackAtrTolerance * aj) touched = true;
            if (p.c15[j].low < swingLow) swingLow = p.c15[j].low;
          }
          if (
            touched &&
            bar.close > vwap &&
            bar.close > bar.open &&
            bar.close > ema20 &&
            rsi >= settings.rsiLongMin &&
            rsi <= settings.rsiLongMax
          ) {
            triggerSide = 'Buy';
            triggerMode = 'A';
            structuralLevel = swingLow;
          }
        } else {
          let touched = false;
          let swingHigh = -Infinity;
          for (let j = startCheck; j <= idx; j++) {
            const ej = p.ema20[j];
            const aj = p.atr15[j] ?? atr;
            if (ej !== null && p.c15[j].high >= ej - settings.pullbackAtrTolerance * aj) touched = true;
            if (p.c15[j].high > swingHigh) swingHigh = p.c15[j].high;
          }
          if (
            touched &&
            bar.close < vwap &&
            bar.close < bar.open &&
            bar.close < ema20 &&
            rsi >= settings.rsiShortMin &&
            rsi <= settings.rsiShortMax
          ) {
            triggerSide = 'Sell';
            triggerMode = 'A';
            structuralLevel = swingHigh;
          }
        }
      }

      // Mode B — Opening Range Breakout
      if (!triggerSide && (settings.mode === 'B' || settings.mode === 'both')) {
        const orb = p.orbByDay.get(dayKey);
        if (orb && !orb.skippedWide && ts >= orb.endTs && volAvg !== null && bar.volume > volAvg) {
          if (gate === 'long' && !orbTakenLong.has(p.symbol) && bar.close > orb.high && bar.close > vwap) {
            triggerSide = 'Buy';
            triggerMode = 'B';
            structuralLevel = bar.low;
          } else if (gate === 'short' && !orbTakenShort.has(p.symbol) && bar.close < orb.low && bar.close < vwap) {
            triggerSide = 'Sell';
            triggerMode = 'B';
            structuralLevel = bar.high;
          }
        }
      }

      if (!triggerSide || !triggerMode) continue;

      const entryPrice = bar.close;
      const stopPrice = computeDayRiderInitialStop(triggerSide, entryPrice, atr, structuralLevel, settings.stopAtrMult);
      const costCheck = checkCostGuard({
        entryPrice,
        stopPrice,
        takerFeePct: settings.takerFeePct,
        slippagePct: settings.slippagePct,
        minStopCostMultiple: settings.minStopCostMultiple,
      });
      if (!costCheck.allowed) {
        skippedByCostGuard += 1;
        continue;
      }

      const stopDist = Math.abs(entryPrice - stopPrice);
      if (stopDist <= 0 || equityNet <= 0) continue;

      const desiredRiskUsd = equityNet * (settings.riskPerTradePct / 100);
      let qty = desiredRiskUsd / stopDist;
      const maxNotional = equityNet * settings.leverageCap;
      if (qty * entryPrice > maxNotional) {
        qty = maxNotional / entryPrice;
      }
      const actualRiskUsd = qty * stopDist;
      const entryFee = qty * entryPrice * feeRate;
      const entrySlip = qty * entryPrice * slipRate;
      equityNet -= entryFee + entrySlip;

      if (triggerMode === 'B') {
        if (triggerSide === 'Buy') orbTakenLong.add(p.symbol);
        else orbTakenShort.add(p.symbol);
      }
      tradesToday += 1;

      openPositions.set(p.symbol, {
        symbol: p.symbol,
        side: triggerSide,
        mode: triggerMode,
        entryTime: ts,
        entryHourUtc: new Date(ts).getUTCHours(),
        entryPrice,
        initialSize: qty,
        remainingSize: qty,
        initialStop: stopPrice,
        currentStop: stopPrice,
        stopDistance: stopDist,
        riskUsd: actualRiskUsd,
        highestHigh: bar.high,
        lowestLow: bar.low,
        partialTpHit: false,
        realizedGrossPnl: 0,
        realizedFees: entryFee,
        realizedSlippage: entrySlip,
      });
    }

    // Sample equity curve roughly every 4 hours (every 16 bars) to keep payload compact
    if (tIdx % 16 === 0 || tIdx === timeline.length - 1) {
      if (equityNet > peakEquity) peakEquity = equityNet;
      const dd = peakEquity > 0 ? ((peakEquity - equityNet) / peakEquity) * 100 : 0;
      equityCurve.push({ timestamp: ts, equity: equityNet, drawdownPct: dd });
    }
  }

  // Close any open positions at end of test
  for (const pos of Array.from(openPositions.values())) {
    const pData = prepared.find((x) => x.symbol === pos.symbol);
    const lastClose = pData?.c15.at(-1)?.close ?? pos.entryPrice;
    finalizePosition(pos, maxEnd, lastClose, 'end_of_test');
  }

  const firstHalfTrades = trades.filter((t) => t.half === 'first');
  const secondHalfTrades = trades.filter((t) => t.half === 'second');
  const full = summarize('Full Period', trades, startingEquity, windowStart, maxEnd, skippedByCostGuard);
  const firstHalf = summarize('First Half', firstHalfTrades, startingEquity, windowStart, splitTimestamp, 0);
  const secondHalf = summarize('Second Half', secondHalfTrades, startingEquity, splitTimestamp, maxEnd, 0);

  const byMode: DayRiderBucketMetrics[] = (['A', 'B'] as const).map((m) =>
    buildBucket(`Mode ${m}`, trades.filter((t) => t.mode === m)),
  );
  const byPair: DayRiderBucketMetrics[] = symbols.map((sym) =>
    buildBucket(sym, trades.filter((t) => t.symbol === sym)),
  );
  const hours = Array.from(new Set(trades.map((t) => t.entryHourUtc))).sort((a, b) => a - b);
  const byHour: DayRiderBucketMetrics[] = hours.map((h) =>
    buildBucket(`${String(h).padStart(2, '0')}:00`, trades.filter((t) => t.entryHourUtc === h)),
  );

  return {
    symbols,
    days,
    mode: settings.mode,
    dataSource: 'bybit_public',
    candleCountBySymbol,
    startTime: windowStart,
    endTime: maxEnd,
    splitTimestamp,
    startingEquity,
    full,
    firstHalf,
    secondHalf,
    byMode,
    byPair,
    byHour,
    equityCurve,
    trades,
    settingsUsed: { ...settings, enabledPairs: { ...settings.enabledPairs } },
  };
}
