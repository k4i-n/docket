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
export type Point = { label: string; values: number[]; tip: TipLine[] };

function tipBox(head: string, rows: TipLine[], side: string): string {
  const lines = rows
    .map((r) =>
      r === null
        ? `<span class="tip-sep"></span>`
        : `<span class="tip-row"><i class="tip-dot tone-${r.tone}"></i><span>${esc(r.label)}</span><b class="tip-n">${esc(r.value)}</b></span>`,
    )
    .join("");
  return `<span class="tip tip-${side}"><span class="tip-head">${esc(head)}</span>${lines}</span>`;
}

export function lines(points: Point[], tones: string[], end: string, top: number | null = null): string {
  const max = top ?? Math.max(1, ...points.flatMap((p) => p.values));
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
      return edge.length === 0 ? "" : `<i class="shade tone-${t}" style="clip-path:polygon(${area})"></i>`;
    })
    .join("");
  const polylines = tones
    .map((t, k) => {
      const path = coords(k)
        .map(([x, v]) => `${x},${v}`)
        .join(" ");
      return `<polyline class="tone-${t}" points="${path}" vector-effect="non-scaling-stroke"/>`;
    })
    .join("");
  const pad = points.length === 1 ? 0 : round(-step / 2);
  const hits = points
    .map((p, i) => {
      const dots = tones.map((t, k) => `<i class="tone-${t}" style="top:${y(p.values[k] ?? 0)}%"></i>`).join("");
      return `<span>${dots}${tipBox(p.label, p.tip, i < points.length / 2 ? "right" : "left")}</span>`;
    })
    .join("");
  const first = points[0]?.label ?? "";
  return `<div class="area lines"><div class="plot">${shades}<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${polylines}</svg><div class="hits" style="left:${pad}%;right:${pad}%">${hits}</div></div><div class="axis"><span>${esc(first)}</span><span>${esc(end)}</span></div></div>`;
}
