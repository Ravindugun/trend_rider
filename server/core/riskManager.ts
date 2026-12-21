import type {
  BybitEnv,
  InstrumentInfo,
  OpenPosition,
  StrategySettings,
  TradingPair,
} from '../../src/types/trading';
import { roundPriceToTick, roundQtyToStep } from './rounding';

export interface PositionSizeResult {
  allowed: boolean;
  qty: number;
  notionalUsd: number;
  stopPrice: number;
  riskUsd: number;
  cappedByLeverage: boolean;
  cappedByLiveMax: boolean;
  reason: string;
}

/**
 * Calculates risk-managed order quantity:
 *   qty = (balance * risk%) / |entryPrice - stopPrice|
 * Then caps notional by leverage cap (isolated margin) and live mainnet max position size,
 * and floors to instrument qtyStep. Skips if below minOrderQty.
 */
export function calculateOrderSize(params: {
  balance: number;
  entryPrice: number;
  stopPrice: number;
  side: 'Buy' | 'Sell';
  instrument: InstrumentInfo;
  settings: StrategySettings;
  env: BybitEnv;
}): PositionSizeResult {
  const { balance, entryPrice, side, instrument, settings, env } = params;
  const roundedStop = roundPriceToTick(
    params.stopPrice,
    instrument.tickSize,
    side === 'Buy' ? 'floor' : 'ceil',
  );

  if (!Number.isFinite(balance) || balance <= 0) {
    return {
      allowed: false,
      qty: 0,
      notionalUsd: 0,
      stopPrice: roundedStop,
      riskUsd: 0,
      cappedByLeverage: false,
      cappedByLiveMax: false,
      reason: 'Wallet balance is zero or unavailable.',
    };
  }

  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(roundedStop) || roundedStop <= 0) {
    return {
      allowed: false,
      qty: 0,
      notionalUsd: 0,
      stopPrice: roundedStop,
      riskUsd: 0,
      cappedByLeverage: false,
      cappedByLiveMax: false,
      reason: 'Cannot open a trade without a valid stop loss attached.',
    };
  }

  // Stop must sit on the protective side of entry
  if ((side === 'Buy' && roundedStop >= entryPrice) || (side === 'Sell' && roundedStop <= entryPrice)) {
    return {
      allowed: false,
      qty: 0,
      notionalUsd: 0,
      stopPrice: roundedStop,
      riskUsd: 0,
      cappedByLeverage: false,
      cappedByLiveMax: false,
      reason: `Stop price (${roundedStop}) must be on the protective side of entry (${entryPrice}).`,
    };
  }

  const stopDistance = Math.abs(entryPrice - roundedStop);
  const riskUsd = balance * (settings.riskPerTradePct / 100);
  let rawQty = riskUsd / stopDistance;
  let cappedByLeverage = false;
  let cappedByLiveMax = false;

  // Enforce isolated margin leverage cap
  const maxLeverageNotional = balance * settings.leverageCap;
  if (rawQty * entryPrice > maxLeverageNotional) {
    rawQty = maxLeverageNotional / entryPrice;
    cappedByLeverage = true;
  }

  // Enforce extra live mainnet maximum position size cap
  if (env === 'mainnet' && settings.liveMaxPositionUsd > 0 && rawQty * entryPrice > settings.liveMaxPositionUsd) {
    rawQty = settings.liveMaxPositionUsd / entryPrice;
    cappedByLiveMax = true;
  }

  // Respect exchange maxOrderQty
  if (instrument.maxOrderQty > 0 && rawQty > instrument.maxOrderQty) {
    rawQty = instrument.maxOrderQty;
  }

  const qty = roundQtyToStep(rawQty, instrument.qtyStep);
  if (qty < instrument.minOrderQty || qty <= 0) {
    return {
      allowed: false,
      qty: 0,
      notionalUsd: 0,
      stopPrice: roundedStop,
      riskUsd,
      cappedByLeverage,
      cappedByLiveMax,
      reason: `Calculated size (${qty}) is below Bybit minimum order quantity (${instrument.minOrderQty}) for ${instrument.symbol}.`,
    };
  }

  const notionalUsd = qty * entryPrice;
  const actualRiskUsd = qty * stopDistance;
  const notes: string[] = [];
  if (cappedByLeverage) notes.push(`reduced to ${settings.leverageCap}x leverage cap`);
  if (cappedByLiveMax) notes.push(`capped at $${settings.liveMaxPositionUsd} live max`);

  return {
    allowed: true,
    qty,
    notionalUsd,
    stopPrice: roundedStop,
    riskUsd: actualRiskUsd,
    cappedByLeverage,
    cappedByLiveMax,
    reason: notes.length > 0 ? `Size ${qty} (${notes.join(', ')}).` : `Size ${qty} (risk $${actualRiskUsd.toFixed(2)}).`,
  };
}

export interface RiskGuardResult {
  allowed: boolean;
  pauseBot: boolean;
  pauseHours?: number;
  reason: string;
}

/** Checks daily loss limit: stop trading if daily loss >= dailyLossLimitPct% of day's starting balance. */
export function checkDailyLossLimit(
  dailyStartingBalance: number | null,
  realizedPnlToday: number | null,
  unrealizedPnl: number | null,
  limitPct: number,
): RiskGuardResult {
  if (!dailyStartingBalance || dailyStartingBalance <= 0) {
    return { allowed: true, pauseBot: false, reason: '' };
  }
  const totalDayPnl = (realizedPnlToday ?? 0) + (unrealizedPnl ?? 0);
  const lossLimitUsd = dailyStartingBalance * (limitPct / 100);
  if (totalDayPnl <= -lossLimitUsd) {
    return {
      allowed: false,
      pauseBot: true,
      reason: `Daily loss limit reached (${totalDayPnl.toFixed(2)} USDT vs -${lossLimitUsd.toFixed(2)} USDT limit, ${limitPct}% of starting balance). Bot paused.`,
    };
  }
  return { allowed: true, pauseBot: false, reason: '' };
}

/** Checks consecutive loss circuit breaker (default: 3 losses -> 24h pause). */
export function checkConsecutiveLosses(
  consecutiveLosses: number,
  maxConsecutiveLosses: number,
  pauseHours: number,
): RiskGuardResult {
  if (consecutiveLosses >= maxConsecutiveLosses) {
    return {
      allowed: false,
      pauseBot: true,
      pauseHours,
      reason: `${consecutiveLosses} consecutive losses reached. Trading paused for ${pauseHours} hours.`,
    };
  }
  return { allowed: true, pauseBot: false, reason: '' };
}

/** Enforces max open positions and no duplicate positions on the same symbol. */
export function checkPositionSlot(
  symbol: TradingPair,
  openPositions: Pick<OpenPosition, 'symbol'>[],
  maxOpenPositions: number,
): RiskGuardResult {
  if (openPositions.some((p) => p.symbol === symbol)) {
    return {
      allowed: false,
      pauseBot: false,
      reason: `${symbol}: position already open; never holding two positions on the same symbol.`,
    };
  }
  if (openPositions.length >= maxOpenPositions) {
    return {
      allowed: false,
      pauseBot: false,
      reason: `${symbol}: max open positions reached (${openPositions.length}/${maxOpenPositions}).`,
    };
  }
  return { allowed: true, pauseBot: false, reason: '' };
}
