import type { Ctx } from "./commands.ts";
import { all, type StepRow, type Ticket, type WaitRow } from "./db.ts";
import { bucketStarts } from "./horizon.ts";
import { groupOf, rangeLines } from "./reflect.ts";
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
const QUIET_DAYS = 7;
const QUIET_TODO = 30;

export type Bucket = { day: string; label: string; counts: Record<string, number> };
export type Day = { day: string; label: string; in: number; out: number; open: number; counts: Record<string, number> };
export type StuckTicket = { id: string; title: string; days: number; why: string };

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

export function cleared(t: { days: Day[]; start: number }): number | null {
  const came = t.start + t.days.reduce((n, d) => n + d.in, 0);
  const out = t.days.reduce((n, d) => n + d.out, 0);
  return came === 0 ? null : Math.min(100, Math.round((out / came) * 100));
}

function daysSince(ctx: Ctx, date: string): number {
  return Math.round((Date.parse(today(ctx.now, ctx.config.timezone)) - Date.parse(date)) / 86_400_000);
}

export function stuck(ctx: Ctx): StuckTicket[] {
  const tickets = all<Ticket & { last_event: string | null }>(
    ctx.db,
    `SELECT t.*, (SELECT max(ts) FROM event e WHERE e.ticket_id = t.id) AS last_event FROM ticket t
     WHERE dir IN ('inprogress', 'todo') AND recurring = 0`,
  );
  const out: StuckTicket[] = [];
  for (const t of tickets) {
    const moved = t.last_event?.slice(0, 10) ?? (t.updated_at === null ? null : localDay(ctx, t.updated_at));
    const days = moved === null ? QUIET_TODO : daysSince(ctx, moved);
    if (days < (t.dir === "inprogress" ? QUIET_DAYS : QUIET_TODO)) continue;
    out.push({ id: t.id, title: t.title ?? "", days, why: why(ctx, t) });
  }
  return out.sort((a, b) => b.days - a.days || a.id.localeCompare(b.id));
}

function why(ctx: Ctx, t: Ticket): string {
  const wait = all<WaitRow>(
    ctx.db,
    "SELECT * FROM wait WHERE ticket_id = ? AND closed_at IS NULL AND dropped_at IS NULL ORDER BY asked_at LIMIT 1",
    t.id,
  )[0];
  if (wait !== undefined) return `waiting on ${wait.who} · ${daysSince(ctx, localDay(ctx, wait.asked_at))}d`;
  if ((t.gate ?? "") !== "") return `gate: ${t.gate}`;
  const step = all<StepRow>(
    ctx.db,
    "SELECT * FROM step WHERE ticket_id = ? AND done_at IS NULL AND dropped_at IS NULL ORDER BY started_at IS NULL, coalesce(pos, n), n LIMIT 1",
    t.id,
  )[0];
  if (step === undefined) return "no next step";
  return `${step.started_at === null ? "next" : "doing"}: ${step.title}`;
}
