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
