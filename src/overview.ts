import type { Ctx } from "./commands.ts";
import { all, type DraftRow, type StepRow, type Ticket, type WaitRow } from "./db.ts";
import { bucketStarts } from "./horizon.ts";
import { groupOf, rangeLines } from "./reflect.ts";
import { nowIso, nowTs, shiftDate, today } from "./util.ts";

export type Kind = { key: string; label: string; tone: string };

export const HANDLED: Kind[] = [
  { key: "Steps done", label: "Steps", tone: "blue" },
  { key: "PRs", label: "PRs merged", tone: "orange" },
  { key: "Sent", label: "Sent", tone: "green" },
  { key: "Reply", label: "Replies", tone: "teal" },
  { key: "Review", label: "Reviews", tone: "violet" },
  { key: "Fix now", label: "Fixes", tone: "red" },
];

const OUT_KINDS = new Set(["Fix now", "Review", "Reply", "Sent"]);
const IN_ITEMS = "('alert', 'message', 'thread', 'mail', 'review_request')";
const DRAFT_DAYS = 1;
const DOING_DAYS = 3;
const QUIET_DAYS = 7;

export type Bucket = { day: string; label: string; counts: Record<string, number> };
export type Flow = { day: string; label: string; in: number; out: number };
export type Stuck = { label: string; n: number; names: string[]; href: string | null };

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

export function handledCount(ctx: Ctx, first: string, last: string): number {
  return rangeLines(ctx, first, last).filter((l) => handledKind(l) !== null).length;
}

function localDay(ctx: Ctx, iso: string): string {
  return today(new Date(iso), ctx.config.timezone);
}

export function flow(ctx: Ctx, first: string, last: string): Flow[] {
  const b = bucketed<Flow>(first, last, (day, label) => ({ day, label, in: 0, out: 0 }));
  const from = first === "" ? "" : shiftDate(first, -1);
  const arrived = [
    ...all<{ at: string }>(
      ctx.db,
      `SELECT first_seen AS at FROM item WHERE needs_me = 1 AND kind IN ${IN_ITEMS} AND first_seen >= ?`,
      from,
    ),
    ...all<{ at: string }>(ctx.db, "SELECT created_at AS at FROM draft WHERE internal = 0 AND created_at >= ?", from),
  ];
  for (const { at } of arrived) {
    const day = localDay(ctx, at);
    const bucket = day >= first && day <= last ? b.at(day) : undefined;
    if (bucket !== undefined) bucket.in++;
  }
  for (const l of rangeLines(ctx, first, last)) {
    const kind = handledKind(l);
    const bucket = b.at(l.date);
    if (kind !== null && OUT_KINDS.has(kind) && bucket !== undefined) bucket.out++;
  }
  return b.rows;
}

function ago(ctx: Ctx, days: number): string {
  return nowIso(new Date(ctx.now.getTime() - days * 86_400_000));
}

function page(ticket: string | null | undefined): string | null {
  return ticket === null || ticket === undefined ? null : `/t/${encodeURIComponent(ticket)}`;
}

export function stuck(ctx: Ctx): Stuck[] {
  const drafts = all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE status = 'draft' AND internal = 0 AND created_at < ? ORDER BY created_at",
    ago(ctx, DRAFT_DAYS),
  );
  const steps = all<StepRow>(
    ctx.db,
    "SELECT * FROM step WHERE started_at IS NOT NULL AND done_at IS NULL AND dropped_at IS NULL AND started_at < ? ORDER BY started_at",
    ago(ctx, DOING_DAYS),
  );
  const waits = all<WaitRow>(
    ctx.db,
    "SELECT * FROM wait WHERE closed_at IS NULL AND dropped_at IS NULL AND ping_after < ? ORDER BY ping_after",
    nowIso(ctx.now),
  );
  const quiet = all<Ticket>(
    ctx.db,
    `SELECT * FROM ticket t WHERE dir = 'inprogress' AND coalesce(updated_at, '') < ?
       AND NOT EXISTS (SELECT 1 FROM event e WHERE e.ticket_id = t.id AND e.ts >= ?) ORDER BY id`,
    ago(ctx, QUIET_DAYS),
    nowTs(new Date(ctx.now.getTime() - QUIET_DAYS * 86_400_000), ctx.config.timezone),
  );
  return [
    {
      label: `Drafts unsent over ${DRAFT_DAYS} day`,
      n: drafts.length,
      names: drafts.map((d) => d.label),
      href: page(drafts[0]?.ticket_id),
    },
    {
      label: `Doing over ${DOING_DAYS} days`,
      n: steps.length,
      names: steps.map((s) => `${s.ticket_id}#${s.n} ${s.title}`),
      href: page(steps[0]?.ticket_id),
    },
    {
      label: "Waits past their ping",
      n: waits.length,
      names: waits.map((w) => `${w.who} (${w.ticket_id})`),
      href: page(waits[0]?.ticket_id),
    },
    {
      label: `In progress, quiet ${QUIET_DAYS} days`,
      n: quiet.length,
      names: quiet.map((t) => `${t.id} ${t.title ?? ""}`.trim()),
      href: page(quiet[0]?.id),
    },
  ];
}
