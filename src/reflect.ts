import type { Ctx } from "./commands.ts";
import { all, type DraftRow, draftOwner, type EventRow, type ItemRow, one } from "./db.ts";
import { itemLabel } from "./items.ts";
import { shiftDate, startOfDayIso, today } from "./util.ts";

export type DayLine = {
  ticket: string | null;
  date: string;
  time: string;
  kind: string;
  text: string;
  ref: string | null;
};

const HAPPENED = `(
  (kind = 'step' AND text LIKE 'step % done:%')
  OR kind IN ('decision', 'answer', 'pr')
  OR (kind = 'action' AND source = 'human' AND text NOT LIKE 'sent draft %')
  OR (kind = 'sync' AND (text LIKE '%→ merged' OR text LIKE '%→ done' OR text LIKE '%→ closed'))
  OR (kind = 'log' AND text LIKE 'moved to %'))`;
const MAX_TEXT = 160;

export function rangeLines(ctx: Ctx, first: string, last: string): DayLine[] {
  const events = all<EventRow>(
    ctx.db,
    `SELECT * FROM event WHERE substr(ts, 1, 10) BETWEEN ? AND ? AND ${HAPPENED} ORDER BY ts, id`,
    first,
    last,
  ).map((e) => ({
    ticket: e.ticket_id,
    date: e.ts.slice(0, 10),
    time: e.ts.slice(11, 16),
    kind: e.kind,
    text: e.text,
    ref: e.ref,
  }));
  const sentDrafts = all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE substr(posted_at, 1, 10) BETWEEN ? AND ? AND internal = 0 ORDER BY posted_at",
    first,
    last,
  );
  const sent = sentDrafts.map((d) => ({
    ticket: d.ticket_id,
    date: (d.posted_at ?? "").slice(0, 10),
    time: (d.posted_at ?? "").slice(11, 16),
    kind: "sent",
    text: `sent draft "${d.label}"${d.channel ? ` · ${d.channel}` : ""}${d.ticket_id === null ? ` on ${draftOwner(d)}` : ""}`,
    ref: d.sent_ref,
  }));
  return [...events, ...sent].sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
}

function eventDates(ctx: Ctx, where: string, date: string, order: "ASC" | "DESC"): string[] {
  return all<{ d: string }>(
    ctx.db,
    `SELECT DISTINCT substr(ts, 1, 10) AS d FROM event WHERE substr(ts, 1, 10) ${where} ? AND ${HAPPENED} ORDER BY d ${order} LIMIT 1`,
    date,
  ).map((r) => r.d);
}

function postedDate(ctx: Ctx, date: string, before: boolean): string | undefined {
  const row = one<{ d: string | null }>(
    ctx.db,
    before
      ? "SELECT max(substr(posted_at, 1, 10)) AS d FROM draft WHERE substr(posted_at, 1, 10) < ? AND internal = 0"
      : "SELECT min(substr(posted_at, 1, 10)) AS d FROM draft WHERE substr(posted_at, 1, 10) > ? AND internal = 0",
    date,
  );
  return row?.d ?? undefined;
}

export function neighbours(ctx: Ctx, date: string): { prev: string | undefined; next: string | undefined } {
  const now = today(ctx.now, ctx.config.timezone);
  const prevs = [...eventDates(ctx, "<", date, "DESC"), postedDate(ctx, date, true)].filter(
    (d): d is string => d !== undefined,
  );
  const nexts = [...eventDates(ctx, ">", date, "ASC"), postedDate(ctx, date, false)].filter(
    (d): d is string => d !== undefined && d <= now,
  );
  return { prev: prevs.sort().at(-1), next: nexts.sort()[0] };
}

const ITEM_GROUP: [RegExp, string][] = [
  [/^(?:done|dropped): alert |^Alert /, "Alerts"],
  [/^(?:done|dropped): review_request |^answered: .*Review(?: this)?\?|^Review request /, "Review"],
];

export function groupOf(l: Pick<DayLine, "kind" | "text">): string {
  if (l.kind === "sent" || (l.kind === "action" && /^draft ".*" match: yes$/.test(l.text))) return "Sent";
  if (l.kind === "decision" || l.kind === "answer") return "Decided";
  if (l.kind === "step") return "Steps done";
  if (l.kind === "pr" || (l.kind === "sync" && l.text.startsWith("PR "))) return "PRs";
  if (l.kind === "log") return "Tickets moved";
  if (l.kind !== "action" && l.kind !== "sync") return "Other";
  const item = ITEM_GROUP.find(([re]) => re.test(l.text));
  if (item !== undefined) return item[1];
  return /^(?:done|dropped): /.test(l.text) || l.kind === "sync" ? "Reply" : "Other";
}

export type Handled = {
  key: string;
  at: string;
  ticket: string | null;
  kind: "reply" | "sent";
  text: string;
  ref: string | null;
  item: ItemRow | null;
  draft: DraftRow | null;
};

const REPLY_KINDS = "('message', 'thread', 'mail')";
const ANSWERED = "('replied', 'answered', 'in thread')";

export function handledOn(ctx: Ctx, date: string): Handled[] {
  const zone = ctx.config.timezone;
  const from = startOfDayIso(date, zone);
  const to = startOfDayIso(shiftDate(date, 1), zone);
  const replies = all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE kind IN ${REPLY_KINDS} AND auto IS NULL AND ignored IS NULL AND coalesce(state, '') <> 'sent'
       AND ((closed_at >= ? AND closed_at < ?) OR (closed_at IS NULL AND needs_me = 0 AND state IN ${ANSWERED} AND changed_at >= ? AND changed_at < ?))
     ORDER BY coalesce(closed_at, changed_at), id`,
    from,
    to,
    from,
    to,
  ).map(
    (i): Handled => ({
      key: `item-${i.id}`,
      at: i.closed_at ?? i.changed_at,
      ticket: i.ticket_id,
      kind: "reply",
      text: itemLabel(i, MAX_TEXT),
      ref: i.url ?? i.ref,
      item: i,
      draft: null,
    }),
  );
  const sent = all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE substr(posted_at, 1, 10) = ? AND internal = 0 ORDER BY posted_at, id",
    date,
  ).map(
    (d): Handled => ({
      key: `sent-${draftOwner(d)}-${d.label}`,
      at: d.updated_at ?? d.posted_at ?? from,
      ticket: d.ticket_id,
      kind: "sent",
      text: `sent "${d.label}"${d.channel ? ` · ${d.channel}` : ""}`,
      ref: d.sent_ref,
      item: null,
      draft: d,
    }),
  );
  return [...replies, ...sent].sort((a, b) => b.at.localeCompare(a.at));
}
