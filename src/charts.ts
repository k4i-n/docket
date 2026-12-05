import { esc } from "./markdown.ts";

export type Slice = { label: string; value: number; tone: string; href?: string };

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

export function percent(done: number, total: number): number {
  return total === 0 ? 0 : Math.round((done / total) * 100);
}

export function ring(pct: number, size: number, stroke: number, complete: boolean): string {
  const c = size / 2;
  const r = round((size - stroke) / 2);
  const arc =
    pct === 0
      ? ""
      : `<circle class="arc" cx="${c}" cy="${c}" r="${r}" pathLength="100" stroke-dasharray="${pct} 100" transform="rotate(-90 ${c} ${c})"/>`;
  return `<svg class="ring${complete ? " complete" : ""}" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" stroke-width="${stroke}" aria-hidden="true"><circle class="track" cx="${c}" cy="${c}" r="${r}"/>${arc}</svg>`;
}

export function bar(pct: number): string {
  return `<span class="bar"><span style="width:${pct}%"></span></span>`;
}

function slice(s: Slice, arc: string): string {
  return s.href === undefined ? arc : `<a href="${esc(s.href)}">${arc}</a>`;
}

export function donut(slices: Slice[], total: number, size: number, stroke: number): string {
  const c = size / 2;
  const r = round((size - stroke) / 2);
  const sum = slices.reduce((n, s) => n + s.value, 0);
  const shown = slices.filter((s) => s.value > 0);
  const gap = shown.length > 1 ? 1.5 : 0;
  let at = 0;
  const arcs = shown
    .map((s) => {
      const len = (s.value / sum) * 100;
      const arc = `<circle class="slice tone-${s.tone}" cx="${c}" cy="${c}" r="${r}" pathLength="100" stroke-dasharray="${round(Math.max(len - gap, 0.5))} 100" stroke-dashoffset="${round(-at)}" transform="rotate(-90 ${c} ${c})"><title>${esc(`${s.label} ${s.value}`)}</title></circle>`;
      at += len;
      return slice(s, arc);
    })
    .join("");
  return `<div class="donut${sum === 0 ? " is-empty" : ""}" style="width:${size}px;height:${size}px"><svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" stroke-width="${stroke}" aria-hidden="true"><circle class="track" cx="${c}" cy="${c}" r="${r}"/>${arcs}</svg><span class="donut-n">${total}</span></div>`;
}

export function legend(slices: Slice[]): string {
  const rows = slices
    .filter((s) => s.value > 0)
    .map((s) => {
      const body = `<i class="tone-${s.tone}"></i><span>${esc(s.label)}</span><b>${s.value}</b>`;
      return s.href === undefined ? `<li>${body}</li>` : `<li><a href="${esc(s.href)}">${body}</a></li>`;
    })
    .join("");
  return `<ul class="legend">${rows}</ul>`;
}

export type Point = { label: string; values: number[]; tip: string };

export function lines(points: Point[], tones: string[], end: string, dash = -1): string {
  const max = Math.max(1, ...points.flatMap((p) => p.values));
  const step = points.length > 1 ? 100 / (points.length - 1) : 100;
  const y = (n: number) => round(100 - (5 + (n / max) * 85));
  const coords = (k: number): [number, number][] =>
    points.length === 1
      ? [
          [0, y(points[0]?.values[k] ?? 0)],
          [100, y(points[0]?.values[k] ?? 0)],
        ]
      : points.map((p, i) => [round(i * step), y(p.values[k] ?? 0)]);
  const shades = tones
    .map((t, k) => {
      const edge = coords(k).map(([x, v]) => `${x}% ${v}%`);
      const area = [...edge, "100% 100%", "0% 100%"].join(",");
      return edge.length === 0 || k === dash
        ? ""
        : `<i class="shade tone-${t}" style="clip-path:polygon(${area})"></i>`;
    })
    .join("");
  const polylines = tones
    .map((t, k) => {
      const path = coords(k)
        .map(([x, v]) => `${x},${v}`)
        .join(" ");
      return `<polyline class="tone-${t}${k === dash ? " dash" : ""}" points="${path}" vector-effect="non-scaling-stroke"/>`;
    })
    .join("");
  const pad = points.length === 1 ? 0 : round(-step / 2);
  const hits = points
    .map((p) => {
      const dots = tones.map((t, k) => `<i class="tone-${t}" style="top:${y(p.values[k] ?? 0)}%"></i>`).join("");
      return `<span data-tip="${esc(p.tip)}">${dots}</span>`;
    })
    .join("");
  const first = points[0]?.label ?? "";
  return `<div class="area lines"><div class="plot">${shades}<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${polylines}</svg><div class="hits" style="left:${pad}%;right:${pad}%">${hits}</div></div><div class="axis"><span>${esc(first)}</span><span>${esc(end)}</span></div></div>`;
}
