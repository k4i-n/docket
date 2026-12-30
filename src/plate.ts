import { createHash } from "node:crypto";
import { awayTrouble } from "./away.ts";
import type { Ctx, Result } from "./commands.ts";
import { asks, has, openTickets, priorityRank } from "./commands.ts";
import {
  all,
  type DraftRow,
  draftOwner,
  type EventRow,
  type ItemRow,
  one,
  type SourceRow,
  type StepRow,
  type Ticket,
  type WaitRow,
} from "./db.ts";
import { type Dids, dids } from "./did.ts";
import { folds, itemLabel, queued, UNPLACED, UNPLACED_HINT, unplacedItems } from "./items.ts";
import { handledOn } from "./reflect.ts";
import { pastDue, stalled } from "./stalled.ts";
import { firstLine, stepTotal } from "./steps.ts";
import { cut, DocketError, nowIso, nowTs, shiftDate, startOfDayIso, today } from "./util.ts";

export type GroupKey =
  | "alerts"
  | "ship"
  | "fixpr"
  | "review"
  | "reply"
  | "unplaced"
  | "due"
  | "stalled"
  | "scheduled"
  | "decide"
  | "doing"
  | "dated"
  | "next"
  | "tidy"
  | "later"
  | "todo";
export type RowKind = "item" | "draft" | "match" | "wait" | "gate" | "step" | "ticket";

export const GROUPS: { key: GroupKey; label: string }[] = [
  { key: "alerts", label: "Alerts" },
  { key: "ship", label: "Ready to ship" },
  { key: "fixpr", label: "Fix PR" },
  { key: "review", label: "Review" },
  { key: "reply", label: "Reply" },
  { key: "unplaced", label: "Unplaced" },
  { key: "due", label: "Due" },
  { key: "stalled", label: "Stalled" },
  { key: "scheduled", label: "Send later" },
  { key: "decide", label: "Decide" },
  { key: "doing", label: "Doing" },
  { key: "dated", label: "Dated" },
  { key: "next", label: "Next" },
  { key: "tidy", label: "Fix ticket" },
  { key: "later", label: "Later" },
  { key: "todo", label: "To do" },
];
export const NEED_GROUPS: GroupKey[] = [
  "alerts",
  "ship",
  "fixpr",
  "review",
  "reply",
  "unplaced",
  "due",
  "stalled",
  "decide",
];
const GROUP_HINT: Partial<Record<GroupKey, string>> = { unplaced: UNPLACED_HINT };
const MOVED_FIRST: GroupKey[] = ["doing", "next"];
const NEXT_PRIORITIES = ["urgent", "high"];
const TIDY_FIELDS = ["status", "owner"] as const;
export const PLANNING = "Planning";
const FINISHED_PR = ["merged", "closed"];
const BROKEN_PR = /change|fail/i;
const APPROVED_PR = /approved/i;
const COMMENTED_PR = /comment/i;
const STALE_MS = 6 * 3_600_000;
const MAX_TITLE = 120;
const MAX_FROM_YOU = 8;
const MARK_DAYS = 7;
const AGENT = /^[A-Za-z0-9._:-]{1,120}$/;
const ANY_AGENT = "any";

export type PlateRow = {
  key: string;
  id: string;
  group: GroupKey;
  kind: RowKind;
  ticket: string | null;
  text: string;
  since: string;
  fresh: boolean;
  more?: string;
  handled?: true;
};

export type Plate = {
  at: string;
  need: number;
  rows: PlateRow[];
  also: string[];
  fromYou: EventRow[];
  agent: string | null;
  look: LookRow[];
};

type LookRow = { key: string; printed: string; fresh: boolean };

type Mark = { at: string; event: number; rows: Record<string, string> };
type Draft = Omit<PlateRow, "fresh">;
export type PlateOptions = { all?: boolean; open?: boolean; agent?: string | null; mark?: Mark | null };
export const LEVELS = ["new", "open", "all"] as const;
export type Level = (typeof LEVELS)[number];

function plural(n: number, word: string): string {
  if (n === 1) return `${n} ${word}`;
  return `${n} ${word.endsWith("y") ? `${word.slice(0, -1)}ies` : `${word}s`}`;
}

function prGroup(i: ItemRow): GroupKey | null {
  const state = i.state ?? "";
  if (BROKEN_PR.test(state)) return "fixpr";
  if (APPROVED_PR.test(state)) return "ship";
  return COMMENTED_PR.test(state) || i.needs_me === 1 ? "fixpr" : null;
}

function itemGroup(i: ItemRow): GroupKey | null {
  if (i.kind === "alert") return i.needs_me === 1 ? "alerts" : null;
  if (i.kind === "pr") return prGroup(i);
  if (i.kind === "review_request") return "review";
  if (i.needs_me !== 1) return null;
  return i.kind === "issue" && i.ticket_id === null ? "unplaced" : "reply";
}

function itemText(ctx: Ctx, i: ItemRow, drafts: DraftRow[]): string {
  const plain = i.state === null || i.state === "open" || i.state === "mention";
  const folded = i.kind === "alert" ? folds(ctx.db, i) : null;
  return [
    itemLabel(i, MAX_TITLE),
    i.paged_at === null ? null : `paged ${shown(ctx, i.paged_at)}`,
    folded === null ? null : `×${folded.count}, last ${shown(ctx, folded.last)}`,
    plain ? null : i.state,
    i.kind === "issue" ? i.detail : null,
    i.ask === null ? null : `${i.ask} ${i.ask_answer ?? "(no answer yet)"}`,
    ...drafts.map((d) => `draft "${d.label}"${d.send_at === null ? "" : ` send ${shown(ctx, d.send_at)}`}`),
  ]
    .filter((p) => p !== null)
    .join(" · ");
}

export function shown(ctx: Ctx, iso: string): string {
  const ts = nowTs(new Date(iso), ctx.config.timezone);
  const day =
    ts.slice(0, 10) === today(ctx.now, ctx.config.timezone)
      ? ""
      : `${Number(ts.slice(5, 7))}/${Number(ts.slice(8, 10))} `;
  return `${day}${ts.slice(11)}`;
}

function shortDate(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

function draftText(ctx: Ctx, d: DraftRow): string {
  return [`Send "${d.label}"`, d.channel, d.verdict, d.send_at === null ? null : `send ${shown(ctx, d.send_at)}`]
    .filter((p) => p !== null && p !== "")
    .join(" · ");
}

function openItems(ctx: Ctx): ItemRow[] {
  return all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE closed_at IS NULL AND ignored IS NULL
       AND (needs_me = 1 OR (kind = 'pr' AND coalesce(state, '') NOT IN (${FINISHED_PR.map(() => "?").join(", ")})))
     ORDER BY first_seen, id`,
    ...FINISHED_PR,
  );
}

function sourcesOn(ctx: Ctx): string[] {
  const fetched = Object.keys(ctx.config.fetch).filter((k) => ctx.config.fetch[k] === true);
  const scripts = all<{ name: string }>(ctx.db, "SELECT name FROM script_source WHERE enabled = 1").map((r) => r.name);
  return [...fetched, ...scripts];
}

function sourceTrouble(ctx: Ctx): string[] {
  const on = new Set(sourcesOn(ctx));
  const rows = all<SourceRow>(ctx.db, "SELECT * FROM source ORDER BY name");
  const stale = ctx.now.getTime() - STALE_MS;
  return rows
    .filter((s) => on.has(s.name))
    .flatMap((s) => {
      if (s.last_error !== null) return [];
      if (Date.parse(s.last_sync) < stale) return [`source ${s.name} stale since ${shown(ctx, s.last_sync)}`];
      return [];
    });
}

function readMark(ctx: Ctx, agent: string): Mark | null {
  const own = one<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key = ?", `plate:${agent}`)?.value;
  const latest =
    own ??
    one<{ value: string }>(
      ctx.db,
      "SELECT value FROM meta WHERE key LIKE 'plate:%' ORDER BY json_extract(value, '$.at') DESC LIMIT 1",
    )?.value;
  return latest === undefined ? null : (JSON.parse(latest) as Mark);
}

function saveMark(ctx: Ctx, agent: string, rows: Record<string, string>): void {
  const top = one<{ id: number | null }>(ctx.db, "SELECT max(id) AS id FROM event")?.id ?? 0;
  const mark: Mark = { at: nowIso(ctx.now), event: top, rows };
  const stale = new Date(ctx.now.getTime() - MARK_DAYS * 86_400_000).toISOString();
  ctx.db
    .prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(`plate:${agent}`, JSON.stringify(mark));
  ctx.db.prepare("DELETE FROM meta WHERE key LIKE 'plate:%' AND json_extract(value, '$.at') < ?").run(stale);
}

function print(group: GroupKey, text: string): string {
  return createHash("sha1").update(`${group} ${text}`).digest("hex").slice(0, 10);
}

function fresh(mark: Mark | null, r: Draft, printed: string): boolean {
  if (mark === null) return false;
  if (mark.rows[r.key] !== printed) return true;
  return r.kind === "item" && r.since > mark.at;
}

function ticketOrder(ctx: Ctx, tickets: Ticket[]): (id: string | null) => number {
  const dirs = ctx.config.openDirs;
  const sorted = [...tickets].sort(
    (a, b) =>
      priorityRank(a.tracker_priority) - priorityRank(b.tracker_priority) ||
      dirs.indexOf(a.dir ?? "") - dirs.indexOf(b.dir ?? "") ||
      (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) ||
      a.id.localeCompare(b.id),
  );
  const place = new Map(sorted.map((t, n) => [t.id, n]));
  return (id) => (id === null ? sorted.length : (place.get(id) ?? sorted.length));
}

function about(s: StepRow): { more?: string } {
  const first = firstLine(s.description);
  return first === null ? {} : { more: first };
}

export type NextUp = { step: StepRow | null; text: string } | null;

export function nextUp(ctx: Ctx, t: Ticket): NextUp {
  const open = all<StepRow>(
    ctx.db,
    "SELECT * FROM step WHERE ticket_id = ? AND done_at IS NULL AND dropped_at IS NULL ORDER BY pos, n",
    t.id,
  );
  const step = open.find((s) => s.started_at === null && s.on_date === null);
  if (step !== undefined) return { step, text: step.title };
  if (open.length > 0) return null;
  return { step: null, text: has(t.status) ? (t.status as string) : PLANNING };
}

function itemDrafts(drafts: DraftRow[], i: ItemRow): DraftRow[] {
  return drafts.filter((d) => d.match_ref === null && d.item !== null && (d.item === i.ref || d.item === i.url));
}

function unplacedExtra(ctx: Ctx, i: ItemRow, now: string): string | null {
  if (i.closed_at !== null) return `handled ${shown(ctx, i.closed_at)}`;
  if (i.snoozed_until !== null && i.snoozed_until > now) return `until ${shown(ctx, i.snoozed_until)}`;
  return queued(i) ? "queued" : null;
}

export function buildPlate(ctx: Ctx, options: PlateOptions = {}): Plate {
  const now = nowIso(ctx.now);
  const endOfToday = startOfDayIso(shiftDate(today(ctx.now, ctx.config.timezone), 1), ctx.config.timezone);
  const tickets = openTickets(ctx);
  const open = new Set(tickets.map((t) => t.id));
  const [doingDir, todoDir] = ctx.config.taskDirs;
  const rows: Draft[] = [];
  const later = { items: 0, waits: 0, steps: 0, today: 0 };
  const day = today(ctx.now, ctx.config.timezone);
  const d = dids(ctx.db);

  const drafts = all<DraftRow>(ctx.db, "SELECT * FROM draft WHERE status = 'draft' AND internal = 0 ORDER BY id");
  const items = openItems(ctx);
  const unplaced = options.all ? unplacedItems(ctx) : [];
  const inUnplaced = new Set(unplaced.map((i) => i.id));
  const regrouped = new Map<string, boolean>();
  const plainGroup = new Map<string, GroupKey>();
  const listedItems = new Set<string>();
  const listed = (i: ItemRow): DraftRow[] => {
    for (const key of [i.ref, i.url]) if (key !== null) listedItems.add(key);
    return itemDrafts(drafts, i);
  };
  for (const i of items) {
    const base = itemGroup(i);
    if (base === null) continue;
    const waiting = queued(i);
    const group = waiting ? "doing" : base;
    const snoozed = i.snoozed_until !== null && i.snoozed_until > now;
    if (snoozed) {
      later.items++;
      if ((i.snoozed_until ?? "") < endOfToday) later.today++;
    }
    if (inUnplaced.has(i.id)) continue;
    if (snoozed) {
      if (options.all) rows.push(itemRow(ctx, d, i, "later", [], `until ${shown(ctx, i.snoozed_until ?? now)}`));
      continue;
    }
    if (waiting) {
      rows.push(itemRow(ctx, d, i, group, [], "queued"));
      continue;
    }
    rows.push(itemRow(ctx, d, i, group, listed(i), null));
  }
  for (const i of unplaced) {
    const extra = unplacedExtra(ctx, i, now);
    const row = itemRow(ctx, d, i, "unplaced", extra === null ? listed(i) : [], extra);
    const base = itemGroup(i);
    regrouped.set(row.key, extra === null && base !== null && NEED_GROUPS.includes(base));
    plainGroup.set(row.key, extra === null ? (base ?? "unplaced") : extra === "queued" ? "doing" : "unplaced");
    rows.push(i.closed_at === null ? row : { ...row, handled: true });
  }

  for (const dr of drafts) {
    if (dr.match_ref !== null) {
      rows.push({
        key: `match-${draftOwner(dr)}-${dr.label}`,
        id: d.row("draft", dr.id),
        group: "decide",
        kind: "match",
        ticket: dr.ticket_id,
        text: `Sent? "${cut(dr.match_text ?? "", 80)}" as draft "${dr.label}"`,
        since: dr.posted_at ?? dr.updated_at ?? now,
      });
      continue;
    }
    if (dr.item !== null && listedItems.has(dr.item)) continue;
    const waiting = dr.send_at !== null && dr.send_at > now;
    rows.push({
      key: `send-${draftOwner(dr)}-${dr.label}`,
      id: d.row("draft", dr.id),
      group: waiting ? "scheduled" : "due",
      kind: "draft",
      ticket: dr.ticket_id,
      text: draftText(ctx, dr),
      since: dr.send_at !== null && !waiting ? dr.send_at : (dr.updated_at ?? dr.created_at ?? now),
    });
  }

  for (const w of all<WaitRow>(ctx.db, "SELECT * FROM wait WHERE closed_at IS NULL ORDER BY asked_at, id")) {
    const due = w.ping_after !== null && w.ping_after <= now;
    if (!due) later.waits++;
    if (!due && !options.all) continue;
    rows.push({
      key: `wait-${w.id}`,
      id: d.row("wait", w.id),
      group: due ? "due" : "later",
      kind: "wait",
      ticket: w.ticket_id,
      text: [
        `Ping ${w.who}`,
        `asked ${shown(ctx, w.asked_at)}`,
        due || w.ping_after === null ? null : `ping ${shown(ctx, w.ping_after)}`,
        w.url,
      ]
        .filter((p) => p !== null)
        .join(" · "),
      since: due ? (w.ping_after ?? w.asked_at) : w.asked_at,
    });
  }

  for (const t of tickets) {
    if (!asks(t.gate)) continue;
    rows.push({
      key: `gate-${t.id}`,
      id: d.ticket("gate", t.id),
      group: "decide",
      kind: "gate",
      ticket: t.id,
      text: t.gate,
      since: t.updated_at ?? now,
    });
  }

  const totals = new Map<string, number>();
  const placed = (s: StepRow): string => {
    const total = totals.get(s.ticket_id) ?? stepTotal(ctx.db, s.ticket_id);
    totals.set(s.ticket_id, total);
    return `(${s.n ?? "-"}/${total}) ${s.title}`;
  };

  const raised = new Set<number>();
  for (const s of all<StepRow>(
    ctx.db,
    "SELECT * FROM step WHERE done_at IS NULL AND dropped_at IS NULL ORDER BY ticket_id, pos",
  )) {
    const date = open.has(s.ticket_id) ? pastDue(ctx, s) : null;
    if (date === null) continue;
    raised.add(s.id);
    rows.push({
      key: `due-${s.id}`,
      id: d.row("step", s.id),
      group: "due",
      kind: "step",
      ticket: s.ticket_id,
      text: placed(s),
      ...about(s),
      since: date,
    });
  }
  for (const t of tickets) {
    const quiet = t.dir === doingDir ? stalled(ctx, t) : null;
    if (quiet === null || raised.has(quiet.step.id)) continue;
    raised.add(quiet.step.id);
    const since = nowTs(new Date(quiet.since), ctx.config.timezone).slice(0, 10);
    rows.push({
      key: `stalled-${t.id}`,
      id: d.row("step", quiet.step.id),
      group: "stalled",
      kind: "step",
      ticket: t.id,
      text: `${placed(quiet.step)} · quiet since ${shortDate(since)}`,
      ...about(quiet.step),
      since: quiet.since,
    });
  }

  for (const s of all<StepRow>(
    ctx.db,
    "SELECT * FROM step WHERE started_at IS NOT NULL AND done_at IS NULL AND dropped_at IS NULL ORDER BY ticket_id, pos",
  )) {
    if (!open.has(s.ticket_id) || raised.has(s.id) || (s.on_date ?? "") > day) continue;
    rows.push({
      key: `step-${s.id}`,
      id: d.row("step", s.id),
      group: "doing",
      kind: "step",
      ticket: s.ticket_id,
      text: placed(s),
      ...about(s),
      since: s.started_at ?? now,
    });
  }

  for (const s of all<StepRow>(
    ctx.db,
    `SELECT * FROM step WHERE on_date IS NOT NULL AND done_at IS NULL AND dropped_at IS NULL
       AND (started_at IS NULL OR on_date > ?)
     ORDER BY on_date, ticket_id, pos`,
    day,
  )) {
    if (!open.has(s.ticket_id) || raised.has(s.id)) continue;
    const due = (s.on_date ?? "") <= day;
    if (!due) later.steps++;
    if (!due && !options.all) continue;
    const when = s.on_date === day ? "" : ` · ${shortDate(s.on_date ?? "")}`;
    rows.push({
      key: `step-${s.id}`,
      id: d.row("step", s.id),
      group: due ? "dated" : "later",
      kind: "step",
      ticket: s.ticket_id,
      text: `${placed(s)}${when}`,
      ...about(s),
      since: s.on_date ?? s.created_at,
    });
  }

  let todoHidden = 0;
  for (const t of tickets) {
    const missing = TIDY_FIELDS.filter((f) => !has(t[f]));
    const inScope = t.dir === doingDir || t.dir === todoDir;
    if (inScope && missing.length > 0) {
      rows.push({
        key: `tidy-${t.id}`,
        id: d.ticket("ticket", t.id),
        group: "tidy",
        kind: "ticket",
        ticket: t.id,
        text: `missing ${missing.join(", ")} · ${cut(t.title ?? "", 80)}`,
        since: t.updated_at ?? now,
      });
    }
    const listed =
      t.dir === doingDir || (t.dir === todoDir && NEXT_PRIORITIES.includes((t.tracker_priority ?? "").toLowerCase()));
    if (t.dir === todoDir && !listed) todoHidden++;
    if (t.dir === todoDir && !listed && !options.all) continue;
    if (t.dir !== doingDir && t.dir !== todoDir) continue;
    const up = nextUp(ctx, t);
    if (up === null || (up.step !== null && raised.has(up.step.id))) continue;
    rows.push({
      key: `next-${t.id}`,
      id: up.step === null ? d.ticket("ticket", t.id) : d.row("step", up.step.id),
      group: listed ? "next" : "todo",
      kind: up.step === null ? "ticket" : "step",
      ticket: t.id,
      text: up.step === null ? up.text : placed(up.step),
      ...(up.step === null ? {} : about(up.step)),
      since: t.updated_at ?? now,
    });
  }

  const order = ticketOrder(ctx, tickets);
  const groupIndex = (g: GroupKey) => GROUPS.findIndex((x) => x.key === g);
  const within = (a: Draft, b: Draft): number => {
    if (NEED_GROUPS.includes(a.group) || MOVED_FIRST.includes(a.group)) return b.since.localeCompare(a.since);
    return order(a.ticket) - order(b.ticket) || a.since.localeCompare(b.since);
  };
  rows.sort((a, b) => groupIndex(a.group) - groupIndex(b.group) || within(a, b) || a.key.localeCompare(b.key));

  const agent = options.agent === undefined ? ANY_AGENT : options.agent;
  if (agent !== null && !AGENT.test(agent))
    throw new DocketError("agent must be a session id: letters, digits, . _ : -");
  const mark = options.mark !== undefined ? options.mark : agent === null ? null : readMark(ctx, agent);
  const own = rows.map((r) => {
    const printed = print(plainGroup.get(r.key) ?? r.group, r.text);
    return { key: r.key, printed, fresh: fresh(mark, r, printed) };
  });
  const marked = rows.map((r, n) => ({ ...r, fresh: own[n]?.fresh ?? false }));
  const fromYou =
    mark === null
      ? []
      : all<EventRow>(ctx.db, "SELECT * FROM event WHERE source = 'human' AND id > ? ORDER BY id", mark.event);
  const partial = options.all === true || options.open === true;
  const ownKeys = new Set(own.map((l) => l.key));
  const rest =
    agent === null || options.all === true
      ? []
      : buildPlate(ctx, { all: true, agent: null, mark }).look.filter((l) => !ownKeys.has(l.key));

  const handled = handledOn(ctx, day);
  const answered = handled.filter((h) => h.kind === "reply").length;
  const sentToday = handled.length - answered;
  const handledParts = [
    answered > 0 ? `${plural(answered, "reply")} answered` : null,
    sentToday > 0 ? `${plural(sentToday, "draft")} sent` : null,
  ].filter((p) => p !== null);
  const toMatch =
    one<{ n: number }>(ctx.db, "SELECT count(*) AS n FROM item WHERE state = 'sent' AND closed_at IS NULL")?.n ?? 0;
  const laterParts = [
    later.items > 0 ? plural(later.items, "snoozed item") : null,
    later.waits > 0 ? plural(later.waits, "wait") : null,
    later.steps > 0 ? plural(later.steps, "dated step") : null,
  ].filter((p) => p !== null);
  const also = [
    ...(partial || todoHidden === 0 ? [] : [`${plural(todoHidden, "To do ticket")} not listed (item list --all)`]),
    ...(partial || laterParts.length === 0 ? [] : [`later: ${laterParts.join(", ")} (item list --all)`]),
    ...(later.today > 0 ? [`${later.today} snoozed back today`] : []),
    ...sourceTrouble(ctx),
    ...awayTrouble(ctx),
    ...(toMatch > 0 ? [`${plural(toMatch, "sent message")} to match (sources)`] : []),
    ...(handledParts.length === 0 ? [] : [`handled today: ${handledParts.join(", ")}`]),
  ];
  return {
    at: now,
    need: marked.filter((r) => regrouped.get(r.key) ?? NEED_GROUPS.includes(r.group)).length,
    rows: options.open ? marked.filter((r) => NEED_GROUPS.includes(r.group)) : marked,
    also,
    fromYou,
    agent,
    look: [...own, ...rest],
  };
}

function remember(ctx: Ctx, p: Plate, shown: Iterable<string>): void {
  if (p.agent === null) return;
  const seen = new Set(shown);
  const rows: Record<string, string> = {};
  for (const l of p.look) if (seen.has(l.key) || !l.fresh) rows[l.key] = l.printed;
  saveMark(ctx, p.agent, rows);
}

function itemRow(ctx: Ctx, d: Dids, i: ItemRow, group: GroupKey, drafts: DraftRow[], extra: string | null): Draft {
  const text = itemText(ctx, i, drafts);
  return {
    key: `item-${i.id}`,
    id: d.row("item", i.id),
    group,
    kind: "item",
    ticket: i.ticket_id,
    text: extra === null ? text : `${text} · ${extra}`,
    since: i.changed_at,
  };
}

export function rowLine(r: Pick<PlateRow, "id" | "ticket" | "text"> & { fresh?: boolean }): string {
  return `${r.id}${r.fresh ? "  new" : ""}  ${r.ticket ?? UNPLACED}  ${r.text}`;
}

export function plateText(ctx: Ctx, p: Plate): string {
  const fresh = p.rows.filter((r) => r.fresh).length;
  const head = [`plate ${shown(ctx, p.at)}`, `${p.need} need you`, ...(fresh > 0 ? [`${fresh} new`] : [])].join(" · ");
  const lines = [head];
  if (p.fromYou.length > 0) {
    lines.push("From you:");
    lines.push(...p.fromYou.slice(-MAX_FROM_YOU).map((e) => `  ${e.ts.slice(11)} ${e.ticket_id ?? "-"} ${e.text}`));
  }
  for (const g of GROUPS) {
    const mine = p.rows.filter((r) => r.group === g.key);
    if (mine.length === 0) continue;
    const hint = GROUP_HINT[g.key];
    lines.push(
      `${g.label} ${mine.length}${hint === undefined ? "" : ` · ${hint}`}`,
      ...mine.map((r) => `  ${rowLine(r)}`),
    );
  }
  if (p.rows.length === 0) lines.push("Nothing open.");
  if (p.also.length > 0) lines.push(`Also: ${p.also.join(" · ")}`);
  return lines.join("\n");
}

function looked(ctx: Ctx, agent: string): boolean {
  return one(ctx.db, "SELECT 1 FROM meta WHERE key = ?", `plate:${agent}`) !== undefined;
}

export function plate(ctx: Ctx, options: { level?: Level; agent?: string } = {}): Result {
  const agent = options.agent ?? ANY_AGENT;
  if (options.level === "new" && looked(ctx, agent)) return newSince(ctx, agent);
  const first = options.level === "new";
  const p = buildPlate(ctx, {
    all: options.level === "all",
    open: options.level === "open",
    ...(options.agent === undefined && !first ? {} : { agent }),
  });
  remember(
    ctx,
    p,
    p.rows.map((r) => r.key),
  );
  return {
    text: first ? `${FIRST_LOOK}\n${plateText(ctx, p)}` : plateText(ctx, p),
    json: {
      at: p.at,
      need: p.need,
      ...(first ? { first_look: true } : {}),
      groups: GROUPS.map((g) => ({ ...g, rows: p.rows.filter((r) => r.group === g.key) })).filter(
        (g) => g.rows.length > 0,
      ),
      also: p.also,
      from_you: p.fromYou,
    },
  };
}

const NEW_HEAD = "docket, new since your last look:";
const FIRST_LOOK = "No earlier look in this session, so this is the whole plate.";

function newLook(ctx: Ctx, agent: string): { p: Plate; fresh: PlateRow[] } {
  const p = buildPlate(ctx, { agent });
  const fresh = p.rows.filter((r) => r.fresh);
  remember(
    ctx,
    p,
    fresh.slice(0, MAX_FROM_YOU).map((r) => r.key),
  );
  return { p, fresh };
}

function newSince(ctx: Ctx, agent: string): Result {
  const { p, fresh } = newLook(ctx, agent);
  const body = freshBody(p, fresh);
  return {
    text: body.length === 0 ? "Nothing new since your last look." : [NEW_HEAD, ...body].join("\n"),
    json: {
      at: p.at,
      need: p.need,
      rows: fresh.slice(0, MAX_FROM_YOU),
      more: Math.max(0, fresh.length - MAX_FROM_YOU),
      from_you: p.fromYou,
    },
  };
}

function freshBody(p: Plate, fresh: PlateRow[]): string[] {
  const you = p.fromYou.slice(-MAX_FROM_YOU).map((e) => `  you: ${e.text}${e.ticket_id ? ` ${e.ticket_id}` : ""}`);
  const rows = fresh.slice(0, MAX_FROM_YOU).map((r) => `  ${rowLine({ ...r, fresh: false })}`);
  const more = fresh.length > MAX_FROM_YOU ? [`  (+${fresh.length - MAX_FROM_YOU} more)`] : [];
  return [...you, ...rows, ...more];
}

export function freshText(ctx: Ctx, agent: string, start: boolean): string {
  const { p, fresh } = newLook(ctx, agent);
  const body = freshBody(p, fresh);
  if (!start) return body.length === 0 ? "" : [NEW_HEAD, ...body].join("\n");
  const quiet = p.rows.filter((r) => r.group === "stalled").length;
  const head = `docket plate: ${p.need} need you${quiet > 0 ? ` (${quiet} stalled)` : ""}${fresh.length > 0 ? `, ${fresh.length} new` : ""}. docket item list has the rest.`;
  return [head, ...body].join("\n");
}
