import { useEffect, useRef, useState } from 'react';
import type { EquityPoint } from '../types/trading';
import { formatDateShort, formatUsd } from '../utils/format';

interface EquityChartProps {
  curve: EquityPoint[];
  startingEquity: number;
  splitTimestamp: number;
}

export function EquityChart({ curve, startingEquity, splitTimestamp }: EquityChartProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 800, h: 280 });
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && rect.width > 0) {
        setSize({ w: Math.floor(rect.width), h: 280 });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || curve.length < 2) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = size.w * dpr;
    canvas.height = size.h * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.w, size.h);

    const padLeft = 16;
    const padRight = 82;
    const padTop = 24;
    const padBottom = 30;
    const plotW = size.w - padLeft - padRight;
    const plotH = size.h - padTop - padBottom;

    let minEq = startingEquity;
    let maxEq = startingEquity;
    for (const p of curve) {
      if (p.equity < minEq) minEq = p.equity;
      if (p.equity > maxEq) maxEq = p.equity;
    }
    const span = Math.max(100, (maxEq - minEq) * 0.12);
    minEq -= span;
    maxEq += span;

    const xOf = (idx: number) => padLeft + (idx / (curve.length - 1)) * plotW;
    const yOf = (eq: number) => padTop + (1 - (eq - minEq) / (maxEq - minEq)) * plotH;

    // Horizontal grid
    ctx.strokeStyle = '#182130';
    ctx.lineWidth = 1;
    ctx.font = '11px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#738299';
    ctx.textAlign = 'left';
    for (let i = 0; i <= 4; i++) {
      const val = minEq + ((maxEq - minEq) * i) / 4;
      const y = Math.round(yOf(val)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(size.w - padRight, y);
      ctx.stroke();
      ctx.fillText(formatUsd(val, 0), size.w - padRight + 8, y + 4);
    }

    // Baseline (starting equity)
    const baseY = Math.round(yOf(startingEquity)) + 0.5;
    ctx.save();
    ctx.strokeStyle = '#334158';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(padLeft, baseY);
    ctx.lineTo(size.w - padRight, baseY);
    ctx.stroke();
    ctx.restore();

    // Split-sample midpoint vertical line
    const splitIdx = curve.findIndex((p) => p.timestamp >= splitTimestamp);
    if (splitIdx > 0 && splitIdx < curve.length - 1) {
      const sx = xOf(splitIdx);
      ctx.save();
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(sx, padTop);
      ctx.lineTo(sx, size.h - padBottom);
      ctx.stroke();
      ctx.fillStyle = '#f59e0b';
      ctx.font = '10px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText('1st Half', sx - 6, padTop + 10);
      ctx.textAlign = 'left';
      ctx.fillText('2nd Half', sx + 6, padTop + 10);
      ctx.restore();
    }

    // Bottom dates
    ctx.fillStyle = '#738299';
    ctx.font = '11px "IBM Plex Mono", monospace';
    const ticks = Math.min(5, curve.length);
    for (let i = 0; i < ticks; i++) {
      const idx = Math.round((i / (ticks - 1)) * (curve.length - 1));
      ctx.textAlign = i === 0 ? 'left' : i === ticks - 1 ? 'right' : 'center';
      ctx.fillText(formatDateShort(curve[idx].timestamp), xOf(idx), size.h - 10);
    }

    // Area fill
    const finalEq = curve[curve.length - 1].equity;
    const isProfit = finalEq >= startingEquity;
    const strokeColor = isProfit ? '#22c55e' : '#ef4444';
    const grad = ctx.createLinearGradient(0, padTop, 0, size.h - padBottom);
    grad.addColorStop(0, isProfit ? 'rgba(34, 197, 94, 0.22)' : 'rgba(239, 68, 68, 0.22)');
    grad.addColorStop(1, 'rgba(11, 14, 20, 0.0)');

    ctx.beginPath();
    curve.forEach((p, idx) => {
      if (idx === 0) ctx.moveTo(xOf(idx), yOf(p.equity));
      else ctx.lineTo(xOf(idx), yOf(p.equity));
    });
    ctx.lineTo(xOf(curve.length - 1), size.h - padBottom);
    ctx.lineTo(xOf(0), size.h - padBottom);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Equity line
    ctx.beginPath();
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 2;
    curve.forEach((p, idx) => {
      if (idx === 0) ctx.moveTo(xOf(idx), yOf(p.equity));
      else ctx.lineTo(xOf(idx), yOf(p.equity));
    });
    ctx.stroke();

    // Hover point
    if (hoverIdx !== null && curve[hoverIdx]) {
      const hx = xOf(hoverIdx);
      const hy = yOf(curve[hoverIdx].equity);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, size.h - padBottom);
      ctx.stroke();
      ctx.fillStyle = strokeColor;
      ctx.beginPath();
      ctx.arc(hx, hy, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }, [curve, startingEquity, splitTimestamp, size, hoverIdx]);

  const active = hoverIdx !== null && curve[hoverIdx] ? curve[hoverIdx] : curve.at(-1) ?? null;

  return (
    <div ref={containerRef} className="w-full">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums text-ink-muted">
        <span>
          {active ? `${formatDateShort(active.timestamp)} · Equity ` : ''}
          {active && (
            <span className={active.equity >= startingEquity ? 'text-profit' : 'text-loss'}>
              {formatUsd(active.equity)}
            </span>
          )}
        </span>
        {active && (
          <span>
            Drawdown <span className="text-loss">-{active.drawdownPct.toFixed(2)}%</span>
          </span>
        )}
      </div>
      <canvas
        ref={canvasRef}
        data-testid="equity-chart"
        style={{ width: size.w, height: size.h }}
        className="block w-full cursor-crosshair"
        onMouseMove={(e) => {
          if (curve.length < 2) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const x = e.clientX - rect.left;
          const plotW = size.w - 16 - 82;
          const idx = Math.round(((x - 16) / plotW) * (curve.length - 1));
          setHoverIdx(Math.max(0, Math.min(curve.length - 1, idx)));
        }}
        onMouseLeave={() => setHoverIdx(null)}
      />
    </div>
  );
}
