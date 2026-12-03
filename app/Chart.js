'use client';

import { useMemo, useRef, useState } from 'react';

const W = 600;
const H = 190;
const PAD = { top: 14, right: 14, bottom: 26, left: 44 };

function fmtTime(t) {
  return new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function niceTicks(min, max, count = 4) {
  const span = max - min || 1;
  const raw = span / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) || raw;
  const start = Math.ceil(min / step) * step;
  const ticks = [];
  for (let v = start; v <= max + 1e-9; v += step) ticks.push(Math.round(v * 1000) / 1000);
  return ticks;
}

// Single-series line chart with a crosshair tooltip. points: [{ t, v }] with
// v = null for gaps; from/to fix the time window.
export default function Chart({ title, unit, points, from, to, digits = 1, color = 'var(--line)' }) {
  const svgRef = useRef(null);
  const [hover, setHover] = useState(null);

  const valid = points.filter((p) => p.v != null);
  const last = valid[valid.length - 1];

  const geo = useMemo(() => {
    if (!valid.length) return null;
    let min = Math.min(...valid.map((p) => p.v));
    let max = Math.max(...valid.map((p) => p.v));
    const pad = Math.max((max - min) * 0.15, 0.5 * 10 ** -digits * 10);
    min -= pad; max += pad;
    const x = (t) => PAD.left + ((t - from) / (to - from)) * (W - PAD.left - PAD.right);
    const y = (v) => PAD.top + (1 - (v - min) / (max - min)) * (H - PAD.top - PAD.bottom);
    let line = '';
    let area = '';
    let segStart = null;
    let prev = null;
    const base = H - PAD.bottom;
    points.forEach((p) => {
      if (p.v == null) {
        if (prev) area += `L${x(prev.t)},${base}Z`;
        prev = null;
        return;
      }
      const px = x(p.t).toFixed(1);
      const py = y(p.v).toFixed(1);
      if (!prev) {
        line += `M${px},${py}`;
        area += `M${px},${base}L${px},${py}`;
        segStart = p;
      } else {
        line += `L${px},${py}`;
        area += `L${px},${py}`;
      }
      prev = p;
    });
    if (prev && segStart) area += `L${x(prev.t)},${base}Z`;
    const xTicks = [];
    const stepH = (to - from) / 3600000 > 12 ? 6 : 1;
    const first = new Date(from);
    first.setMinutes(0, 0, 0);
    for (let t = first.getTime() + 3600000; t < to; t += 3600000) {
      if (new Date(t).getHours() % stepH === 0) xTicks.push(t);
    }
    return { min, max, x, y, line, area, yTicks: niceTicks(min, max), xTicks };
  }, [points, from, to, digits]); // eslint-disable-line react-hooks/exhaustive-deps

  function onMove(event) {
    if (!geo || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const sx = ((event.clientX - rect.left) / rect.width) * W;
    const t = from + ((sx - PAD.left) / (W - PAD.left - PAD.right)) * (to - from);
    let best = null;
    for (const p of valid) {
      if (!best || Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    }
    if (best) setHover(best);
  }

  const gradId = `g-${title.replace(/\W/g, '')}`;

  return (
    <figure className="chart">
      <figcaption>
        <span>{title}</span>
        <strong>{last ? last.v.toFixed(digits) : '—'}<small> {unit}</small></strong>
      </figcaption>
      {geo ? (
        <div className="chartBox">
          <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}
            onTouchStart={(e) => onMove(e.touches[0])} onTouchMove={(e) => onMove(e.touches[0])}
            role="img" aria-label={`${title}: график`}>
            <defs>
              <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity="0.22" />
                <stop offset="100%" stopColor={color} stopOpacity="0" />
              </linearGradient>
            </defs>
            {geo.yTicks.map((v) => (
              <g key={v}>
                <line x1={PAD.left} x2={W - PAD.right} y1={geo.y(v)} y2={geo.y(v)} className="grid" />
                <text x={PAD.left - 8} y={geo.y(v) + 4} textAnchor="end" className="tick">{v}</text>
              </g>
            ))}
            {geo.xTicks.map((t) => (
              <text key={t} x={geo.x(t)} y={H - 8} textAnchor="middle" className="tick">{fmtTime(t)}</text>
            ))}
            <path d={geo.area} fill={`url(#${gradId})`} />
            <path d={geo.line} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
            {last && <circle cx={geo.x(last.t)} cy={geo.y(last.v)} r="4" fill={color} stroke="var(--surface)" strokeWidth="2" />}
            {hover && (
              <g>
                <line x1={geo.x(hover.t)} x2={geo.x(hover.t)} y1={PAD.top} y2={H - PAD.bottom} className="cross" />
                <circle cx={geo.x(hover.t)} cy={geo.y(hover.v)} r="5" fill={color} stroke="var(--surface)" strokeWidth="2" />
              </g>
            )}
          </svg>
          {hover && (
            <div className="tooltip" style={{ left: `${(geo.x(hover.t) / W) * 100}%` }}>
              <b>{hover.v.toFixed(digits)} {unit}</b>
              <span>{fmtTime(hover.t)}</span>
            </div>
          )}
        </div>
      ) : <p className="muted empty">Нет данных за этот период</p>}
    </figure>
  );
}
