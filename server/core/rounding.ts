/**
 * Precision rounding helpers for Bybit V5 linear perpetuals.
 * Every order quantity and price sent to Bybit MUST be rounded to the
 * instrument's qtyStep and tickSize to avoid order rejections.
 */

export function decimalsFromStep(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const s = step.toString().toLowerCase();
  if (s.includes('e-')) {
    const [, exp] = s.split('e-');
    return parseInt(exp, 10) || 0;
  }
  const idx = s.indexOf('.');
  return idx === -1 ? 0 : s.length - idx - 1;
}

/**
 * Floors a quantity down to the nearest valid qtyStep increment.
 * Flooring guarantees we never accidentally exceed our risk budget or leverage cap.
 */
export function roundQtyToStep(qty: number, qtyStep: number): number {
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  if (!Number.isFinite(qtyStep) || qtyStep <= 0) return qty;
  const decimals = decimalsFromStep(qtyStep);
  const scale = Math.pow(10, decimals);
  const scaledQty = Math.floor((qty + 1e-12) * scale / Math.round(qtyStep * scale)) * Math.round(qtyStep * scale);
  return Number((scaledQty / scale).toFixed(decimals));
}

/**
 * Rounds a price to the nearest valid tickSize increment.
 * Optional mode allows rounding stops conservatively if desired.
 */
export function roundPriceToTick(
  price: number,
  tickSize: number,
  mode: 'nearest' | 'floor' | 'ceil' = 'nearest',
): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  if (!Number.isFinite(tickSize) || tickSize <= 0) return price;
  const decimals = decimalsFromStep(tickSize);
  const steps = price / tickSize;
  const roundedSteps =
    mode === 'floor'
      ? Math.floor(steps + 1e-10)
      : mode === 'ceil'
        ? Math.ceil(steps - 1e-10)
        : Math.round(steps);
  return Number((roundedSteps * tickSize).toFixed(decimals));
}

/**
 * Formats a number as an exact decimal string matching step precision
 * (avoids scientific notation in Bybit API payloads).
 */
export function formatByStep(value: number, step: number): string {
  const decimals = decimalsFromStep(step);
  if (!Number.isFinite(value)) return '0';
  return value.toFixed(decimals);
}
