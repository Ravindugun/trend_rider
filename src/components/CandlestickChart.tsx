import { useEffect, useRef, useState } from 'react';
import type { ChartResponse, StrategyMode, TradingPair } from '../types/trading';
import { formatDateShort, formatPrice, timeframeLabel } from '../utils/format';

interface CandlestickChartProps {
  data: ChartResponse | null;
  loading: boolean;
  symbol: TradingPair;
  strategyMode: StrategyMode;
  onSelectSymbol: (sym: TradingPair) => void;
}

const PAIRS: TradingPair[] = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'];

export function CandlestickChart({
  data,
  loading,
  symbol,
  strategyMode,
  onSelectSymbol,
}: CandlestickChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 800, h: 380 });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0) {
        setSize({ w: Math.floor(rect.width), h: Math.max(300, Math.min(410, Math.floor(rect.width * 0.44))) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = size.w * dpr;
    canvas.height = size.h * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.w, size.h);

    const candles = data?.candles ?? [];
    const overlays = data?.overlays ?? [];
    if (candles.length === 0) return;

    const padLeft = 14;
    const padRight = 78;
    const padTop = 20;
    const padBottom = 30;
    const plotW = size.w - padLeft - padRight;
    const plotH = size.h - padTop - padBottom;

    const isDayRider = data?.activeStrategy === 'day_rider';

    // Determine price scale including visible overlays
    let minP = Infinity;
    let maxP = -Infinity;
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      if (c.low < minP) minP = c.low;
      if (c.high > maxP) maxP = c.high;
      const ov = overlays[i];
      if (!ov) continue;
      if (isDayRider) {
        if (ov.ema20 !== null && ov.ema20 !== undefined) {
          minP = Math.min(minP, ov.ema20);
          maxP = Math.max(maxP, ov.ema20);
        }
        if (ov.vwap !== null && ov.vwap !== undefined) {
          minP = Math.min(minP, ov.vwap);
          maxP = Math.max(maxP, ov.vwap);
        }
        if (ov.orbHigh !== null && ov.orbHigh !== undefined) maxP = Math.max(maxP, ov.orbHigh);
        if (ov.orbLow !== null && ov.orbLow !== undefined) minP = Math.min(minP, ov.orbLow);
        if (ov.trailingStop !== null) {
          minP = Math.min(minP, ov.trailingStop);
          maxP = Math.max(maxP, ov.trailingStop);
        }
      } else if (strategyMode === 'supertrend_1d') {
        if (ov.superTrend !== null) {
          minP = Math.min(minP, ov.superTrend);
          maxP = Math.max(maxP, ov.superTrend);
        }
      } else {
        if (ov.ema200 !== null) {
          minP = Math.min(minP, ov.ema200);
          maxP = Math.max(maxP, ov.ema200);
        }
        if (ov.donchianEntryHigh !== null) maxP = Math.max(maxP, ov.donchianEntryHigh);
        if (ov.donchianEntryLow !== null) minP = Math.min(minP, ov.donchianEntryLow);
        if (ov.trailingStop !== null) {
          minP = Math.min(minP, ov.trailingStop);
          maxP = Math.max(maxP, ov.trailingStop);
        }
      }
    }

    if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) return;
    const padRange = (maxP - minP) * 0.08;
    minP -= padRange;
    maxP += padRange;

    const xOf = (idx: number) => padLeft + ((idx + 0.5) / candles.length) * plotW;
    const yOf = (price: number) => padTop + (1 - (price - minP) / (maxP - minP)) * plotH;
    const barW = Math.max(2, Math.min(10, (plotW / candles.length) * 0.66));

    // Grid lines & right price axis
    ctx.strokeStyle = '#182130';
    ctx.lineWidth = 1;
    ctx.font = '11px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#738299';
    ctx.textAlign = 'left';
    const gridSteps = 5;
    for (let i = 0; i <= gridSteps; i++) {
      const price = minP + ((maxP - minP) * i) / gridSteps;
      const y = Math.round(yOf(price)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(size.w - padRight, y);
      ctx.stroke();
      ctx.fillText(formatPrice(price, symbol), size.w - padRight + 8, y + 4);
    }

    // Bottom time axis labels
    const labelCount = Math.min(6, Math.max(3, Math.floor(plotW / 120)));
    for (let i = 0; i < labelCount; i++) {
      const idx = Math.min(candles.length - 1, Math.round((i / (labelCount - 1)) * (candles.length - 1)));
      ctx.textAlign = i === 0 ? 'left' : i === labelCount - 1 ? 'right' : 'center';
      ctx.fillText(formatDateShort(candles[idx].timestamp).replace(/, \d{4}/, ''), xOf(idx), size.h - 10);
    }

    // Overlay helper
    const drawLine = (
      values: (number | null)[],
      color: string,
      width: number,
      dash: number[] = [],
    ) => {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dash);
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (v === null || !Number.isFinite(v)) {
          started = false;
          continue;
        }
        const x = xOf(i);
        const y = yOf(v);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      ctx.restore();
    };

    if (isDayRider) {
      // Opening Range shaded box & high/low lines
      let firstOrbIdx = -1;
      let lastOrbIdx = -1;
      let orbHighVal: number | null = null;
      let orbLowVal: number | null = null;
      for (let i = 0; i < overlays.length; i++) {
        const oh = overlays[i]?.orbHigh;
        const ol = overlays[i]?.orbLow;
        if (oh !== null && oh !== undefined && ol !== null && ol !== undefined) {
          if (firstOrbIdx === -1) firstOrbIdx = i;
          lastOrbIdx = i;
          orbHighVal = oh;
          orbLowVal = ol;
        }
      }
      if (firstOrbIdx !== -1 && orbHighVal !== null && orbLowVal !== null) {
        const x1 = xOf(firstOrbIdx) - barW / 2;
        const x2 = xOf(lastOrbIdx) + barW / 2;
        const yTop = yOf(orbHighVal);
        const yBot = yOf(orbLowVal);
        ctx.save();
        ctx.fillStyle = data?.openingRange?.skippedWide
          ? 'rgba(245, 158, 11, 0.08)'
          : 'rgba(148, 163, 184, 0.10)';
        ctx.fillRect(x1, yTop, Math.max(barW, x2 - x1), Math.max(2, yBot - yTop));
        ctx.strokeStyle = data?.openingRange?.skippedWide
          ? 'rgba(245, 158, 11, 0.65)'
          : 'rgba(148, 163, 184, 0.65)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(x1, yTop);
        ctx.lineTo(x2, yTop);
        ctx.moveTo(x1, yBot);
        ctx.lineTo(x2, yBot);
        ctx.stroke();
        ctx.restore();
      }
      drawLine(overlays.map((o) => o.vwap ?? null), '#22d3ee', 1.6, [5, 3]);
      drawLine(overlays.map((o) => o.ema20 ?? null), '#f59e0b', 1.8);
    } else if (strategyMode === 'supertrend_1d') {
      // Draw SuperTrend segmented by direction
      for (let i = 1; i < overlays.length; i++) {
        const prev = overlays[i - 1];
        const curr = overlays[i];
        if (prev?.superTrend === null || curr?.superTrend === null) continue;
        ctx.strokeStyle = curr.superTrendDirection === 'up' ? '#22c55e' : '#ef4444';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(xOf(i - 1), yOf(prev.superTrend));
        ctx.lineTo(xOf(i), yOf(curr.superTrend));
        ctx.stroke();
      }
    } else {
      // Soft Donchian channel fill
      ctx.save();
      ctx.fillStyle = 'rgba(56, 189, 248, 0.04)';
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < overlays.length; i++) {
        const h = overlays[i]?.donchianEntryHigh;
        if (h === null || h === undefined) continue;
        if (!started) {
          ctx.moveTo(xOf(i), yOf(h));
          started = true;
        } else {
          ctx.lineTo(xOf(i), yOf(h));
        }
      }
      for (let i = overlays.length - 1; i >= 0; i--) {
        const l = overlays[i]?.donchianEntryLow;
        if (l === null || l === undefined) continue;
        ctx.lineTo(xOf(i), yOf(l));
      }
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      drawLine(overlays.map((o) => o.donchianEntryHigh), 'rgba(56, 189, 248, 0.65)', 1.2, [4, 3]);
      drawLine(overlays.map((o) => o.donchianEntryLow), 'rgba(56, 189, 248, 0.65)', 1.2, [4, 3]);
      drawLine(overlays.map((o) => o.ema200), '#f59e0b', 1.8);
    }

    // Candlesticks
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const isBull = c.close >= c.open;
      const color = isBull ? '#22c55e' : '#ef4444';
      const x = xOf(i);
      const yHigh = yOf(c.high);
      const yLow = yOf(c.low);
      const yOpen = yOf(c.open);
      const yClose = yOf(c.close);

      // Wick
      ctx.strokeStyle = c.closed ? color : 'rgba(139, 152, 174, 0.7)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, yHigh);
      ctx.lineTo(x, yLow);
      ctx.stroke();

      // Body
      const bodyTop = Math.min(yOpen, yClose);
      const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
      ctx.fillStyle = c.closed ? color : isBull ? 'rgba(34, 197, 94, 0.45)' : 'rgba(239, 68, 68, 0.45)';
      ctx.fillRect(x - barW / 2, bodyTop, barW, bodyH);
    }

    // Trailing stop line (when an open position exists)
    const activeStop = data?.position?.trailingStop ?? data?.position?.stopLoss ?? null;
    if (activeStop !== null && activeStop > 0) {
      drawLine(overlays.map((o) => o.trailingStop), '#a855f7', 2, [6, 3]);
      const sy = yOf(activeStop);
      ctx.fillStyle = '#a855f7';
      ctx.fillRect(size.w - padRight + 2, sy - 8, 70, 16);
      ctx.fillStyle = '#ffffff';
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.textAlign = 'left';
      ctx.fillText(formatPrice(activeStop, symbol), size.w - padRight + 6, sy + 3);
    }

    // Hover crosshair
    if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < candles.length) {
      const hx = xOf(hoverIdx);
      const hc = candles[hoverIdx];
      const hy = yOf(hc.close);
      ctx.save();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.4)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, size.h - padBottom);
      ctx.moveTo(padLeft, hy);
      ctx.lineTo(size.w - padRight, hy);
      ctx.stroke();
      ctx.restore();
    }
  }, [data, hoverIdx, size, symbol, strategyMode]);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const candles = data?.candles ?? [];
    if (candles.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const plotW = size.w - 14 - 78;
    const rawIdx = Math.floor(((x - 14) / plotW) * candles.length);
    if (rawIdx >= 0 && rawIdx < candles.length) {
      setHoverIdx(rawIdx);
    } else {
      setHoverIdx(null);
    }
  };

  const activeCandle =
    hoverIdx !== null && data?.candles[hoverIdx]
      ? data.candles[hoverIdx]
      : data?.candles[data.candles.length - 1] ?? null;
  const activeOverlay =
    hoverIdx !== null && data?.overlays[hoverIdx]
      ? data.overlays[hoverIdx]
      : data?.overlays[data.overlays.length - 1] ?? null;

  return (
    <section className="rounded-xl border border-hairline bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex rounded-lg bg-canvas p-1 border border-hairline" role="tablist" aria-label="Chart symbol selector">
            {PAIRS.map((p) => (
              <button
                key={p}
                role="tab"
                type="button"
                aria-selected={symbol === p}
                onClick={() => onSelectSymbol(p)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  symbol === p
                    ? 'bg-surface-elevated text-ink shadow-sm'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                {p.replace('USDT', '')}/USDT
              </button>
            ))}
          </div>
          <span className="text-xs text-ink-muted whitespace-nowrap">
            {data?.activeStrategy === 'day_rider'
              ? '15m · EMA20, Session VWAP & Opening Range'
              : `${data ? timeframeLabel(data.timeframe) : strategyMode === 'supertrend_1d' ? '1D' : '4H'} · ${strategyMode === 'supertrend_1d' ? 'SuperTrend (10, 3)' : 'EMA200 & Donchian Channel'}`}
          </span>
        </div>

        {/* Clean inline legend */}
        <div className="flex flex-wrap items-center gap-4 text-[11px] text-ink-muted">
          {data?.activeStrategy === 'day_rider' ? (
            <>
              <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 bg-amber-500" />EMA20</span>
              <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 border-t border-dashed border-cyan-400" />Session VWAP</span>
              <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-3 border border-dashed border-slate-400/70 bg-slate-400/15" />Opening Range</span>
              {data?.position?.trailingStop && (
                <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 border-t-2 border-dashed border-purple-400" />Stop</span>
              )}
            </>
          ) : strategyMode === 'supertrend_1d' ? (
            <>
              <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 bg-profit" />SuperTrend Bull</span>
              <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 bg-loss" />SuperTrend Bear</span>
            </>
          ) : (
            <>
              <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 bg-amber-500" />EMA200 (1D)</span>
              <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 border-t border-dashed border-sky-400" />Donchian Entry</span>
              {data?.position?.trailingStop && (
                <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-3 border-t-2 border-dashed border-purple-400" />Trailing Stop</span>
              )}
            </>
          )}
        </div>
      </div>

      {/* OHLC readout strip */}
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 border-b border-hairline/60 px-4 py-2 font-mono text-[11px] tabular-nums text-ink-muted">
        {activeCandle ? (
          <>
            <span>{formatDateShort(activeCandle.timestamp).replace(/, \d{4}/, '')}{activeCandle.closed ? '' : ' (forming)'}</span>
            <span>O <span className="text-ink">{formatPrice(activeCandle.open, symbol)}</span></span>
            <span>H <span className="text-ink">{formatPrice(activeCandle.high, symbol)}</span></span>
            <span>L <span className="text-ink">{formatPrice(activeCandle.low, symbol)}</span></span>
            <span>C <span className={activeCandle.close >= activeCandle.open ? 'text-profit' : 'text-loss'}>{formatPrice(activeCandle.close, symbol)}</span></span>
            {data?.activeStrategy === 'day_rider' ? (
              <>
                {activeOverlay?.ema20 !== null && activeOverlay?.ema20 !== undefined && (
                  <span>EMA20 <span className="text-amber-400">{formatPrice(activeOverlay.ema20, symbol)}</span></span>
                )}
                {activeOverlay?.vwap !== null && activeOverlay?.vwap !== undefined && (
                  <span>VWAP <span className="text-cyan-400">{formatPrice(activeOverlay.vwap, symbol)}</span></span>
                )}
                {data.openingRange && (
                  <span>
                    ORB{' '}
                    <span className={data.openingRange.skippedWide ? 'text-amber-400' : 'text-slate-300'}>
                      {formatPrice(data.openingRange.low, symbol)}–{formatPrice(data.openingRange.high, symbol)}
                      {data.openingRange.skippedWide ? ' (wide)' : ''}
                    </span>
                  </span>
                )}
              </>
            ) : (
              <>
                {strategyMode !== 'supertrend_1d' && activeOverlay?.ema200 !== null && activeOverlay?.ema200 !== undefined && (
                  <span>EMA <span className="text-amber-400">{formatPrice(activeOverlay.ema200, symbol)}</span></span>
                )}
                {strategyMode !== 'supertrend_1d' && activeOverlay?.donchianEntryHigh !== null && activeOverlay?.donchianEntryHigh !== undefined && (
                  <span>DCH <span className="text-sky-400">{formatPrice(activeOverlay.donchianEntryHigh, symbol)}</span></span>
                )}
                {strategyMode !== 'supertrend_1d' && activeOverlay?.donchianEntryLow !== null && activeOverlay?.donchianEntryLow !== undefined && (
                  <span>DCL <span className="text-sky-400">{formatPrice(activeOverlay.donchianEntryLow, symbol)}</span></span>
                )}
              </>
            )}
            {data?.position?.trailingStop && (
              <span>Stop <span className="text-purple-400">{formatPrice(data.position.trailingStop, symbol)}</span></span>
            )}
          </>
        ) : (
          <span>{data?.error ?? 'Loading candle history...'}</span>
        )}
      </div>

      <div ref={containerRef} className="relative w-full px-1 py-2">
        {loading && (!data || data.candles.length === 0) ? (
          <div className="flex h-[320px] items-center justify-center text-sm text-ink-muted">
            Loading Bybit public candles for {symbol}...
          </div>
        ) : !data || data.candles.length === 0 ? (
          <div className="flex h-[320px] flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-sm font-medium text-ink">Market chart unavailable</p>
            <p className="max-w-md text-xs text-ink-muted">
              {data?.error ?? 'Could not retrieve public klines from https://api.bybit.com. Check network connectivity and try again.'}
            </p>
          </div>
        ) : (
          <canvas
            ref={canvasRef}
            data-testid="candlestick-chart"
            style={{ width: size.w, height: size.h }}
            className="block w-full cursor-crosshair"
            onMouseMove={handleMouseMove}
            onMouseLeave={() => setHoverIdx(null)}
          />
        )}
      </div>
    </section>
  );
}
