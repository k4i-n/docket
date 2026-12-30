import type { Ctx } from "./commands.ts";
import { all } from "./db.ts";
import { bucketStarts } from "./horizon.ts";
import { groupOf, rangeLines } from "./reflect.ts";
import { tenMinuteSums } from "./usage.ts";
import { nowIso, startOfDayIso, today } from "./util.ts";

export type Kind = { key: string; label: string; tone: string };

export const HANDLED: Kind[] = [
  { key: "Steps done", label: "Steps", tone: "blue" },
  { key: "PRs", label: "PRs merged", tone: "orange" },
  { key: "Sent", label: "Sent", tone: "green" },
  { key: "Reply", label: "Replies", tone: "teal" },
  { key: "Review", label: "Reviews", tone: "violet" },
  { key: "Alerts", label: "Alerts", tone: "red" },
];

const IN_ITEMS = "('alert', 'message', 'thread', 'mail', 'review_request')";

export type Bucket = { day: string; label: string; counts: Record<string, number> };
export type Day = { day: string; label: string; in: number; out: number; open: number; counts: Record<string, number> };

function handledKind(l: { kind: string; text: string }): string | null {
  if (l.kind === "pr") return null;
  const group = groupOf(l);
  if (group === "PRs") return l.text.endsWith("→ merged") ? "PRs" : null;
  return HANDLED.some((k) => k.key === group) ? group : null;
}

function bucketed<T>(
  first: string,
  last: string,
  make: (day: string, label: string) => T,
): { at: (d: string) => T | undefined; rows: T[] } {
  const { starts, label } = bucketStarts(first, last);
  const rows = starts.map((d) => make(d, label(d)));
  return { rows, at: (d) => rows[starts.findLastIndex((s) => s <= d)] };
}

export function handled(ctx: Ctx, first: string, last: string): Bucket[] {
  const b = bucketed<Bucket>(first, last, (day, label) => ({ day, label, counts: {} }));
  for (const l of rangeLines(ctx, first, last)) {
    const kind = handledKind(l);
    const bucket = b.at(l.date);
    if (kind === null || bucket === undefined) continue;
    bucket.counts[kind] = (bucket.counts[kind] ?? 0) + 1;
  }
  return b.rows;
}

export function firstHandled(ctx: Ctx, last: string): string {
  return rangeLines(ctx, "0000-01-01", last).find((l) => handledKind(l) !== null)?.date ?? last;
}

function localDay(ctx: Ctx, iso: string): string {
  return today(new Date(iso), ctx.config.timezone);
}

type Span = { from: string; to: string | null };

function spans(ctx: Ctx): Span[] {
  return all<Span>(
    ctx.db,
    `SELECT first_seen AS "from", closed_at AS "to" FROM item WHERE needs_me = 1 AND kind IN ${IN_ITEMS}
     UNION ALL
     SELECT created_at, CASE WHEN status = 'draft' THEN NULL ELSE coalesce(posted_at, dropped_at, updated_at) END
       FROM draft WHERE internal = 0 AND created_at IS NOT NULL`,
  );
}

function openAt(rows: Span[], at: string): number {
  return rows.filter((r) => r.from < at && (r.to === null || r.to >= at)).length;
}

export function throughput(ctx: Ctx, first: string, last: string): { days: Day[]; start: number } {
  const tz = ctx.config.timezone;
  const b = bucketed<Day>(first, last, (day, label) => ({ day, label, in: 0, out: 0, open: 0, counts: {} }));
  const rows = spans(ctx);
  const at = (iso: string): Day | undefined => {
    const day = localDay(ctx, iso);
    return day >= first && day <= last ? b.at(day) : undefined;
  };
  for (const r of rows) {
    const came = at(r.from);
    if (came !== undefined) came.in++;
    const went = r.to === null ? undefined : at(r.to);
    if (went !== undefined) went.out++;
  }
  for (const l of rangeLines(ctx, first, last)) {
    const kind = handledKind(l);
    const bucket = b.at(l.date);
    if (kind !== null && bucket !== undefined) bucket.counts[kind] = (bucket.counts[kind] ?? 0) + 1;
  }
  const now = nowIso(ctx.now);
  b.rows.forEach((d, i) => {
    const next = b.rows[i + 1];
    d.open = openAt(rows, next === undefined ? now : startOfDayIso(next.day, tz));
  });
  return { days: b.rows, start: openAt(rows, startOfDayIso(first, tz)) };
}

export type CostDay = { label: string; tokens: number; cost: number };

export function costDays(ctx: Ctx, first: string, last: string): CostDay[] {
  const b = bucketed<CostDay>(first, last, (_, label) => ({ label, tokens: 0, cost: 0 }));
  for (const r of tenMinuteSums(ctx.db, startOfDayIso(first, ctx.config.timezone))) {
    const bucket = b.at(localDay(ctx, r.at));
    if (bucket === undefined) continue;
    bucket.tokens += r.tokens;
    bucket.cost += r.cost ?? 0;
  }
  return b.rows;
}

export function worked(days: Day[]): boolean[] {
  return days.map((d, i) => i === days.length - 1 || d.out > 0 || Object.values(d.counts).some((n) => n > 0));
}

export function cleared(t: { days: Day[]; start: number }): number | null {
  const came = t.start + t.days.reduce((n, d) => n + d.in, 0);
  const out = t.days.reduce((n, d) => n + d.out, 0);
  return came === 0 ? null : Math.min(100, Math.round((out / came) * 100));
}
