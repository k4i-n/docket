import { esc } from "./markdown.ts";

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

export type Segment = { name: string; label: string; count: number; tone: string; grow?: number };

export function stack(parts: Segment[], tabs: string | null = null): string {
  const shown = parts
    .map((p) => {
      const body = `<span class="stack-bar"></span><span class="stack-label">${esc(p.label)} <span class="stack-n">${p.count}</span></span>`;
      const style = ` style="flex-grow:${p.grow ?? p.count}"`;
      return tabs === null
        ? `<span class="stack-part tone-${p.tone}"${style}>${body}</span>`
        : `<button type="button" role="tab" class="stack-part tone-${p.tone}" data-tab="${esc(p.name)}"${style}>${body}</button>`;
    })
    .join("");
  return tabs === null
    ? `<div class="stack">${shown}</div>`
    : `<div class="stack" role="tablist" data-tabs="${esc(tabs)}">${shown}</div>`;
}

export type TipLine = { tone: string; label: string; value: string } | null;
export type Bar = { tone: string; n: number };
export type Point = { label: string; rate: number; bars: Bar[]; tip: TipLine[] };

function tipBox(head: string, rows: TipLine[], side: string): string {
  const lines = rows
    .map((r) =>
      r === null
        ? `<span class="tip-sep"></span>`
        : `<span class="tip-row">${r.tone === "" ? `<i class="tip-dot is-blank"></i>` : `<i class="tip-dot tone-${r.tone}"></i>`}<span>${esc(r.label)}</span><b class="tip-n">${esc(r.value)}</b></span>`,
    )
    .join("");
  return `<span class="tip tip-${side}"><span class="tip-head">${esc(head)}</span>${lines}</span>`;
}

function niceMax(n: number): number {
  if (n <= 0) return 1;
  const unit = 10 ** Math.floor(Math.log10(n));
  return ([1, 2, 5, 10].find((m) => m * unit >= n) ?? 10) * unit;
}

export function combo(points: Point[], lineTone: string): string {
  const n = points.length;
  const top = niceMax(Math.max(0, ...points.map((p) => p.bars.reduce((t, b) => t + b.n, 0))));
  const x = (i: number) => round(((i + 0.5) / n) * 100);
  const y = (rate: number) => round(100 - rate);
  const cols = points
    .map((p) => {
      const total = p.bars.reduce((t, b) => t + b.n, 0);
      const parts = p.bars
        .filter((b) => b.n > 0)
        .map((b) => `<i class="combo-part tone-${b.tone}" style="flex-grow:${b.n}"></i>`)
        .join("");
      return `<span class="combo-slot"><span class="combo-col" style="height:${round((total / top) * 100)}%">${parts}</span></span>`;
    })
    .join("");
  const path = points.map((p, i) => `${x(i)},${y(p.rate)}`).join(" ");
  const hits = points
    .map(
      (p, i) =>
        `<span class="combo-hit"><i class="combo-dot tone-${lineTone}" style="top:${y(p.rate)}%"></i>${tipBox(p.label, p.tip, i < n / 2 ? "right" : "left")}</span>`,
    )
    .join("");
  const every = Math.max(1, Math.ceil(n / 8));
  const xs = points
    .map(
      (p, i) =>
        `<span class="combo-xl">${i % every === 0 || i === n - 1 ? esc(i === n - 1 ? "today" : p.label) : ""}</span>`,
    )
    .join("");
  const grid = [0, 50, 100].map((v) => `<i class="combo-grid" style="bottom:${v}%"></i>`).join("");
  const left = [100, 50, 0].map((v) => `<span class="combo-tick" style="bottom:${v}%">${v}%</span>`).join("");
  const right = [top, top / 2, 0]
    .map((v, k) => `<span class="combo-tick" style="bottom:${100 - k * 50}%">${round(v)}</span>`)
    .join("");
  return `<div class="combo"><div class="combo-y combo-left">${left}</div><div class="combo-plot">${grid}<div class="combo-cols">${cols}</div><svg class="combo-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline class="tone-${lineTone}" points="${path}" vector-effect="non-scaling-stroke"/></svg><div class="combo-hits">${hits}</div></div><div class="combo-y combo-right">${right}</div><div class="combo-x">${xs}</div></div>`;
}
