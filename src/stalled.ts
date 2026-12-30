import type { Ctx } from "./commands.ts";
import { asks } from "./commands.ts";
import { all, one, type StepRow, type Ticket } from "./db.ts";
import { isDate, startOfDayIso, today } from "./util.ts";

const DAY_MS = 86_400_000;
const NAMED_DATE = /\b(?:before|by|until|due)\s+(\d{4}-\d{2}-\d{2})\b/i;

export function namedDate(title: string): string | null {
  const date = NAMED_DATE.exec(title)?.[1];
  return date !== undefined && isDate(date) ? date : null;
}

export function pastDue(ctx: Ctx, s: StepRow): string | null {
  const day = today(ctx.now, ctx.config.timezone);
  if (s.on_date !== null && s.on_date > day) return null;
  const date = namedDate(s.title);
  return date !== null && date <= day ? date : null;
}

// Fetched updates are not progress, except a PR of the ticket that opened or merged.
function lastProgress(ctx: Ctx, t: Ticket): string {
  const at = one<{ at: string | null }>(
    ctx.db,
    `SELECT max(at) AS at FROM (
       SELECT max(created_at) AS at FROM event WHERE ticket_id = ?1 AND source IN ('agent', 'human') AND kind != 'sync'
       UNION ALL SELECT max(created_at) FROM event WHERE ticket_id = ?1 AND kind = 'sync'
         AND (text LIKE 'New PR %' OR text LIKE 'PR %→ merged')
       UNION ALL SELECT max(max(created_at, coalesce(started_at, ''), coalesce(done_at, ''))) FROM step WHERE ticket_id = ?1)`,
    t.id,
  )?.at;
  return at ?? t.created_at ?? t.updated_at ?? "";
}

export function stalled(ctx: Ctx, t: Ticket): { step: StepRow; since: string } | null {
  if (asks(t.gate)) return null;
  const open = all<StepRow>(
    ctx.db,
    "SELECT * FROM step WHERE ticket_id = ? AND done_at IS NULL AND dropped_at IS NULL ORDER BY pos, n",
    t.id,
  );
  const step = open[0];
  if (step === undefined) return null;
  const day = today(ctx.now, ctx.config.timezone);
  if (open.some((s) => (s.on_date ?? "") > day || (namedDate(s.title) ?? "") > day)) return null;
  if (one(ctx.db, "SELECT 1 FROM wait WHERE ticket_id = ? AND closed_at IS NULL", t.id) !== undefined) return null;
  const reached = open.flatMap((s) => (s.on_date === null ? [] : [startOfDayIso(s.on_date, ctx.config.timezone)]));
  const since = [lastProgress(ctx, t), ...reached].sort().at(-1) ?? "";
  const limit = new Date(ctx.now.getTime() - ctx.config.stalledDays * DAY_MS).toISOString();
  return since !== "" && since < limit ? { step, since } : null;
}
