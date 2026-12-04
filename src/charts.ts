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

export function half(pct: number, width: number, stroke: number, complete: boolean): string {
  const r = round((width - stroke) / 2);
  const y = round(width / 2);
  const h = round(width / 2 + stroke / 2);
  const d = `M ${stroke / 2} ${y} A ${r} ${r} 0 0 1 ${round(width - stroke / 2)} ${y}`;
  const arc = pct === 0 ? "" : `<path class="arc" d="${d}" pathLength="100" stroke-dasharray="${pct} 100"/>`;
  return `<svg class="half${complete ? " complete" : ""}" width="${width}" height="${h}" viewBox="0 0 ${width} ${h}" stroke-width="${stroke}" aria-hidden="true"><path class="track" d="${d}"/>${arc}</svg>`;
}

export function bar(pct: number): string {
  return `<span class="bar"><span style="width:${pct}%"></span></span>`;
}

export function stack(slices: Slice[]): string {
  const total = slices.reduce((sum, s) => sum + s.value, 0);
  const parts = slices
    .filter((s) => s.value > 0)
    .map(
      (s) =>
        `<span class="seg-part tone-${s.tone}" style="flex-grow:${s.value}" title="${esc(`${s.label} ${s.value}`)}"></span>`,
    )
    .join("");
  return `<div class="stack${total === 0 ? " is-empty" : ""}">${parts}</div>`;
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

export type Part = { label: string; tone: string; n: number };
export type Stacked = { label: string; parts: Part[] };

export function bars(cols: Stacked[]): string {
  const total = (c: Stacked) => c.parts.reduce((sum, p) => sum + p.n, 0);
  const max = Math.max(1, ...cols.map(total));
  const body = cols
    .map((c) => {
      const tip = [c.label, ...c.parts.filter((p) => p.n > 0).map((p) => `${p.label} ${p.n}`)].join(" · ");
      const segs = c.parts
        .filter((p) => p.n > 0)
        .map((p) => `<i class="tone-${p.tone}" style="height:${round((p.n / max) * 100)}%"></i>`)
        .join("");
      return `<span data-tip="${esc(total(c) === 0 ? `${c.label} · none` : tip)}">${segs}</span>`;
    })
    .join("");
  const first = cols[0]?.label ?? "";
  return `<div class="area bars"><div class="plot">${body}</div><div class="axis"><span>${esc(first)}</span><span>today</span></div></div>`;
}

export type Pair = { label: string; a: number; b: number };

export function lines(points: Pair[], names: [string, string]): string {
  const max = Math.max(1, ...points.flatMap((p) => [p.a, p.b]));
  const step = points.length > 1 ? 100 / (points.length - 1) : 100;
  const y = (n: number) => round(100 - (5 + (n / max) * 85));
  const path = (pick: (p: Pair) => number) =>
    points.length === 1 && points[0] !== undefined
      ? `0,${y(pick(points[0]))} 100,${y(pick(points[0]))}`
      : points.map((p, i) => `${round(i * step)},${y(pick(p))}`).join(" ");
  const pad = points.length === 1 ? 0 : round(-step / 2);
  const hits = points
    .map((p) => `<span data-tip="${esc(`${p.label} · ${names[0]} ${p.a} · ${names[1]} ${p.b}`)}"></span>`)
    .join("");
  const first = points[0]?.label ?? "";
  return `<div class="area lines"><div class="plot"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline class="line-a" points="${path((p) => p.a)}" vector-effect="non-scaling-stroke"/><polyline class="line-b" points="${path((p) => p.b)}" vector-effect="non-scaling-stroke"/></svg><div class="hits" style="left:${pad}%;right:${pad}%">${hits}</div></div><div class="axis"><span>${esc(first)}</span><span>today</span></div></div>`;
}
