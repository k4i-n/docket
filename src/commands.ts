import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type Config, DEFAULTS, loadConfig, setConfig } from "./config.ts";
import {
  all,
  type CommentRow,
  checkLimit,
  type DraftRow,
  draftOwner,
  type EventRow,
  ftsQuery,
  getTicket,
  type ItemRow,
  NEXT_GONE,
  type NoteRow,
  numberSteps,
  one,
  PRIORITIES,
  SETTABLE_FIELDS,
  type StepRow,
  type Ticket,
  transaction,
  UNFINISHED_ITEM,
  type WaitRow,
} from "./db.ts";
import { DID_PATTERN, type DidRow, didRow, dids, didText } from "./did.ts";
import * as files from "./files.ts";
import { span } from "./horizon.ts";
import { itemByGithubRef, itemLabel, itemName, prBodyTitle } from "./items.ts";
import { fileTitle } from "./parse.ts";
import { checkSaid } from "./said.ts";
import { listSteps, progress, stepLine } from "./steps.ts";
import { keepRemoved } from "./usage.ts";
import { cut, DocketError, nowIso, nowTs, pastTime, sendTime, today } from "./util.ts";

export type Ctx = { db: DatabaseSync; config: Config; now: Date; files: string };
export type Result = { text: string; json: unknown; exitCode?: number };

const EVENT_KINDS = ["log", "reading", "decision", "answer", "tracker", "pr", "slack", "sync", "step", "import"];
const EVENT_SOURCES = ["agent", "human", "sync", "import"];
const NOTE_KINDS = ["ticket_body", "detail", "state_notes", "other"];
const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
const CLOSED_TRACKER_STATES = ["done", "canceled", "cancelled", "duplicate"];

function oneOf(name: string, value: string, allowed: readonly string[]): void {
  if (!allowed.includes(value)) throw new DocketError(`${name} must be one of ${allowed.join(", ")}, not ${value}`);
}

export function has(value: string | null): value is string {
  return value !== null && value.trim() !== "" && value.trim() !== "-";
}

export function asks(value: string | null): value is string {
  return has(value) && /[?？]$/.test(value.trim());
}

export function priorityRank(priority: string | null): number {
  return PRIORITY_RANK[(priority ?? "").trim().toLowerCase()] ?? 4;
}

export function letters(value: string): string {
  return value.toLowerCase().replace(/[^a-z]/g, "");
}

function place(t: Ticket): number {
  return t.position ?? Number.MAX_SAFE_INTEGER;
}

export function byOrder(a: Ticket, b: Ticket): number {
  return (
    place(a) - place(b) ||
    priorityRank(a.tracker_priority) - priorityRank(b.tracker_priority) ||
    (b.updated_at ?? "").localeCompare(a.updated_at ?? "")
  );
}

function touch(ctx: Ctx, id: string | null): void {
  ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(nowIso(ctx.now), id);
}

const URL_START = /^https?:\/\//;

export function itemKey(input: string): string {
  if (!URL_START.test(input)) return input;
  return input.replace(/#.*$/, "").replace(/\/+$/, "");
}

type Owner = { ticket: string; item: null } | { ticket: null; item: string };

function draftOwnerOf(ctx: Ctx, id: string): Owner {
  if (one(ctx.db, "SELECT 1 FROM ticket WHERE id = ?", id)) return { ticket: id, item: null };
  const key = itemKey(id);
  const known =
    URL_START.test(key) ||
    one(ctx.db, "SELECT 1 FROM item WHERE ref = ?", key) !== undefined ||
    one(ctx.db, "SELECT 1 FROM draft WHERE item = ?", key) !== undefined;
  if (known) return { ticket: null, item: key };
  return { ticket: getTicket(ctx.db, id).id, item: null };
}

export function findDraftRow(ctx: Ctx, id: string, label: string): DraftRow | undefined {
  return findDraft(ctx, draftOwnerOf(ctx, id), label);
}

function findDraft(ctx: Ctx, owner: Owner, label: string): DraftRow | undefined {
  if (owner.ticket !== null) {
    return one<DraftRow>(ctx.db, "SELECT * FROM draft WHERE ticket_id = ? AND label = ?", owner.ticket, label);
  }
  const rows = all<DraftRow>(ctx.db, "SELECT * FROM draft WHERE item = ? AND label = ?", owner.item, label);
  const own = rows.find((d) => d.ticket_id === null);
  if (own !== undefined) return own;
  if (rows.length > 1) {
    throw new DocketError(
      `${rows.length} drafts "${label}" on ${owner.item}: name the ticket (${rows.map(draftOwner).join(", ")})`,
    );
  }
  return rows[0];
}

function adoptable(ctx: Ctx, owner: Owner, item: string | null, label: string): DraftRow | undefined {
  if (owner.ticket === null || !item) return undefined;
  return one<DraftRow>(ctx.db, "SELECT * FROM draft WHERE ticket_id IS NULL AND item = ? AND label = ?", item, label);
}

export function getDraft(ctx: Ctx, id: string, label: string): DraftRow {
  const draft = findDraft(ctx, draftOwnerOf(ctx, id), label);
  if (!draft) throw new DocketError(`no draft "${label}" on ${id} (ticket ${id} lists its drafts)`);
  return draft;
}

export function draftHref(d: Pick<DraftRow, "ticket_id" | "item" | "label">): string {
  if (d.ticket_id !== null) return `/t/${encodeURIComponent(d.ticket_id)}`;
  return `/d/${encodeURIComponent(d.item ?? "")}/${encodeURIComponent(d.label)}`;
}

export function draftTicket(ctx: Ctx, id: string, label: string): { ticket: string | null; on: string } {
  const draft = getDraft(ctx, id, label);
  return { ticket: draft.ticket_id, on: draft.ticket_id === null ? ` on ${draft.item}` : "" };
}

export function openTickets(ctx: Ctx): Ticket[] {
  const dirs = ctx.config.openDirs;
  const tickets = all<Ticket>(ctx.db, `SELECT * FROM ticket WHERE dir IN (${dirs.map(() => "?").join(", ")})`, ...dirs);
  return tickets.filter(
    (t) => !(t.dir === "unfiled" && CLOSED_TRACKER_STATES.includes((t.tracker_state ?? "").trim().toLowerCase())),
  );
}

export function recentlyDone(ctx: Ctx): Ticket[] {
  const open = new Set(openTickets(ctx).map((t) => t.id));
  const { from } = span(ctx.config.horizon, ctx.now, ctx.config.timezone);
  return all<Ticket>(ctx.db, "SELECT * FROM ticket WHERE updated_at >= ? ORDER BY updated_at DESC, id", from).filter(
    (t) => !open.has(t.id),
  );
}

export function pullItems(ctx: Ctx, id: string): ItemRow[] {
  return all<ItemRow>(
    ctx.db,
    "SELECT * FROM item WHERE ticket_id = ? AND kind = 'pr' AND closed_at IS NULL ORDER BY id",
    id,
  );
}

export function pullLabel(i: ItemRow): string {
  const number = /\/pull\/(\d+)/.exec(i.url ?? "")?.[1];
  return `${number ? `#${number}` : "PR"}${i.state ? ` ${i.state}` : ""}`;
}

function lastEvents(ctx: Ctx, id: string, limit: number): EventRow[] {
  return all<EventRow>(ctx.db, "SELECT * FROM event WHERE ticket_id = ? ORDER BY ts DESC, id DESC LIMIT ?", id, limit);
}

export type TicketOptions = { log?: number; full?: boolean; all?: boolean; draft?: string };

function itemRowLine(ctx: Ctx, i: ItemRow): string {
  const snoozed = i.snoozed_until !== null && i.snoozed_until > nowIso(ctx.now);
  const state = [i.state, i.needs_me === 1 ? "needs you" : null, snoozed ? "snoozed" : null].filter(Boolean);
  return `${dids(ctx.db).row("item", i.id)}  ${cut(itemName(i), 100)}${state.length > 0 ? ` · ${state.join(" · ")}` : ""}`;
}

function waitRowLine(ctx: Ctx, w: WaitRow): string {
  const due = w.ping_after !== null && w.ping_after <= nowIso(ctx.now);
  const ping =
    w.ping_after === null ? "" : due ? " · ping now" : ` · ping ${nowTs(new Date(w.ping_after), ctx.config.timezone)}`;
  return `${dids(ctx.db).row("wait", w.id)}  ${w.who}${ping} · ${w.url}`;
}

function draftRowLine(ctx: Ctx, d: DraftRow): string {
  const comments = draftComments(ctx.db, d.id).length;
  return [
    `${dids(ctx.db).row("draft", d.id)}  ${d.label}`,
    d.internal === 1 ? "internal" : null,
    d.channel,
    d.ticket_id !== null && d.item !== null ? `for ${d.item}` : null,
    d.verdict,
    comments === 0 ? null : `${comments} comment${comments === 1 ? "" : "s"}`,
    d.send_at === null ? null : `send ${nowTs(new Date(d.send_at), ctx.config.timezone)}`,
    d.match_ref === null ? null : "match proposed",
    cut(d.body.split("\n").find((l) => l.trim() !== "") ?? "", 80),
  ]
    .filter((part) => part !== null && part !== "")
    .join(" · ");
}

function eventLine(e: EventRow, full: boolean): string {
  const text = e.kind === "answer" ? e.text.replace("\n", " → ") : e.text;
  return `${e.ts} [${e.kind}] ${full ? text : cut(text, 160)}`;
}

export function ticket(ctx: Ctx, id: string, options: TicketOptions = {}): Result {
  if (options.draft !== undefined) return draftShow(ctx, id, options.draft);
  const t = getTicket(ctx.db, id);
  const v = (value: string | null) => value ?? "";
  const events = lastEvents(ctx, t.id, options.log ?? 5);
  const eventCount = one<{ n: number }>(ctx.db, "SELECT count(*) AS n FROM event WHERE ticket_id = ?", t.id)?.n ?? 0;
  const drafts = all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE ticket_id = ? AND status = 'draft' ORDER BY internal, label",
    t.id,
  );
  const openItems = all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE ticket_id = ? AND ${UNFINISHED_ITEM} ORDER BY needs_me DESC, id`,
    t.id,
  );
  const waits = all<WaitRow>(ctx.db, "SELECT * FROM wait WHERE ticket_id = ? AND closed_at IS NULL ORDER BY id", t.id);
  const stepRows = listSteps(ctx.db, t.id);
  const doneSteps = stepRows.filter((s) => s.done_at !== null);
  const shownSteps = options.all === true ? stepRows : stepRows.filter((s) => s.done_at === null);
  const lastDone = doneSteps
    .map((s) => s.done_at ?? "")
    .sort()
    .at(-1);
  const doneFold =
    options.all === true || lastDone === undefined
      ? []
      : [`  ${doneSteps.length} done, last ${today(new Date(lastDone), ctx.config.timezone)} (--all lists them)`];
  const steps = progress(ctx.db, t.id);
  const d = dids(ctx.db);
  const notes = all<{ title: string }>(
    ctx.db,
    "SELECT title FROM note WHERE ticket_id = ? ORDER BY position, id",
    t.id,
  );
  const pulls = pullItems(ctx, t.id);
  const fileCount = files.fileCount(ctx.files, t.id);
  const folder = files.ticketFolder(ctx.files, t.id);
  const rows = [
    ...openItems.map((i) => itemRowLine(ctx, i)),
    ...waits.map((w) => waitRowLine(ctx, w)),
    ...drafts.map((d) => draftRowLine(ctx, d)),
  ];
  const lines = [
    `${t.id} ${d.ticket("ticket", t.id)} | ${v(t.dir)} | ${v(t.title)}`,
    `status: ${v(t.status)}`,
    `repo: ${v(t.repo)} | worktree: ${v(t.worktree)} | branch: ${v(t.branch)}`,
    `pulls: ${pulls.length > 0 ? cut(pulls.map(pullLabel).join(", "), 150) : "-"}`,
    `gate: ${asks(t.gate) ? `${d.ticket("gate", t.id)} ${t.gate}` : v(t.gate)}`,
    `owner: ${v(t.owner)} | updated: ${v(t.updated)} | order: ${t.position ?? "-"}`,
    `tracker: ${v(t.tracker_state)} | ${v(t.tracker_priority)} | ${v(t.tracker_url)}`,
    `path: ${v(t.path)}`,
    `steps: ${steps.done}/${steps.total}`,
    ...doneFold,
    ...shownSteps.flatMap((s) => [
      `  ${stepLine(s, s.n, d.row("step", s.id))}`,
      ...(s.description === null ? [] : s.description.split("\n").map((l) => `      ${l}`)),
    ]),
    `open rows: ${rows.length}`,
    ...rows.map((r) => `  ${r}`),
    `notes: ${cut(notes.map((n) => n.title).join("; "), 200)}`,
    `files: ${fileCount}${fileCount > 0 ? ` in ${folder}` : ""}`,
    `log: ${events.length} of ${eventCount}${events.length < eventCount ? " (log: n for more)" : ""}`,
    ...events.map((e) => `  ${eventLine(e, options.full === true)}`),
  ];
  return {
    text: lines.join("\n"),
    json: {
      ticket: t,
      events,
      eventCount,
      steps: stepRows,
      progress: steps,
      items: openItems,
      waits,
      drafts,
      notes: notes.map((n) => n.title),
      pulls,
      files: { count: fileCount, folder },
    },
  };
}

type Hit = { tbl: string; ticket_id: string; label: string; snip: string; score: number; row?: number | null };

export function search(ctx: Ctx, query: string | undefined, limit: number): Result {
  const match = ftsQuery(query ?? "");
  files.reindex(ctx.db, ctx.files);
  const snippet = (fts: string) => `snippet(${fts}, -1, '[', ']', '...', 10)`;
  const hits = all<Hit>(
    ctx.db,
    `SELECT 'ticket' AS tbl, id AS ticket_id, title AS label, ${snippet("ticket_fts")} AS snip, bm25(ticket_fts) AS score,
       NULL AS row
       FROM ticket_fts WHERE ticket_fts MATCH ?1
     UNION ALL
     SELECT 'note', ticket_id, title, ${snippet("note_fts")}, bm25(note_fts), rowid FROM note_fts WHERE note_fts MATCH ?1
     UNION ALL
     SELECT 'event', e.ticket_id, e.ts, ${snippet("event_fts")}, bm25(event_fts), NULL
       FROM event_fts JOIN event e ON e.id = event_fts.rowid WHERE event_fts MATCH ?1
     UNION ALL
     SELECT 'draft', ticket_id, label, ${snippet("draft_fts")}, bm25(draft_fts), rowid FROM draft_fts WHERE draft_fts MATCH ?1
     UNION ALL
     SELECT 'file', ticket_id, path, ${snippet("file_fts")}, bm25(file_fts), NULL FROM file_fts WHERE file_fts MATCH ?1
     ORDER BY score LIMIT ?2`,
    match,
    limit,
  );
  const d = dids(ctx.db);
  const hitDid = (h: Hit): string => {
    if (h.tbl === "ticket") return `${d.ticket("ticket", h.ticket_id)} `;
    if ((h.tbl === "note" || h.tbl === "draft") && h.row != null) return `${d.row(h.tbl, h.row)} `;
    return "";
  };
  const lines = hits.map((h) => `${h.tbl} ${hitDid(h)}${h.ticket_id} ${h.label ?? ""}: ${cut(h.snip, 160)}`);
  const found = itemHits(ctx, query ?? "", limit);
  const itemLines = found.map(
    (i) =>
      `${d.row("item", i.id)} ${i.ticket_id ?? "-"} ${itemLabel(i, 160)}${i.closed_at === null ? "" : " · closed"}`,
  );
  return {
    text: [...itemLines, ...lines].join("\n") || "no matches",
    json: [...found.map((i) => ({ tbl: "item", ...i })), ...hits],
  };
}

function itemHits(ctx: Ctx, query: string, limit: number): ItemRow[] {
  const q = query.trim();
  if (q === "") return [];
  const exact = itemByGithubRef(ctx.db, q);
  const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const rows = all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE title LIKE ?1 ESCAPE '\\' OR ref LIKE ?1 ESCAPE '\\' OR url LIKE ?1 ESCAPE '\\' OR body LIKE ?1 ESCAPE '\\'
      ORDER BY url LIKE ?3 ESCAPE '\\' DESC, closed_at IS NOT NULL, changed_at DESC LIMIT ?2`,
    like,
    limit,
    `%/${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}`,
  );
  return exact === undefined ? rows : [exact, ...rows.filter((i) => i.id !== exact.id)].slice(0, limit);
}

export type Found = {
  kind: string;
  title: string;
  sub: string;
  href: string | null;
  out: string | null;
  ticket: string | null;
};

const FOUND_KIND: Record<string, string> = {
  ticket: "Ticket",
  note: "Note",
  event: "Log",
  draft: "Draft",
  file: "File",
};

const ITEM_ID = /^(?:item\s*[:#]?\s*|#)?(\d+)$/i;

const WAIT_TOKEN = /^wait\s*[:#]?\s*(\d+)$/i;
const STEP_TOKEN = /^(?:step\s*:?\s*)?(\S+)#(\d+)$/i;
const DRAFT_TOKEN = /^(?:draft\s*:?\s*)?(\S+\/[^/\s]+)$/i;
const GATE_TOKEN = /^gate\s*:?\s*(\S+)$/i;

function foundPage(id: string | null): string | null {
  return id === null ? null : `/t/${encodeURIComponent(id)}`;
}

function waitFound(ctx: Ctx, w: WaitRow): Found {
  return {
    kind: "Wait",
    title: w.who,
    sub: `${dids(ctx.db).row("wait", w.id)} · ${w.closed_at === null ? "open" : "answered"}`,
    href: foundPage(w.ticket_id),
    out: w.url,
    ticket: w.ticket_id,
  };
}

function gateFound(ctx: Ctx, t: Ticket): Found {
  return {
    kind: "Gate",
    title: `${t.id} ${t.gate}`,
    sub: dids(ctx.db).ticket("gate", t.id),
    href: foundPage(t.id),
    out: null,
    ticket: t.id,
  };
}

function stepFound(ctx: Ctx, s: StepRow): Found {
  return {
    kind: s.done_at === null ? "Step" : "Step done",
    title: s.title,
    sub: dids(ctx.db).row("step", s.id),
    href: foundPage(s.ticket_id),
    out: null,
    ticket: s.ticket_id,
  };
}

function draftFound(ctx: Ctx, d: DraftRow): Found {
  return {
    kind: "Draft",
    title: d.label,
    sub: `${dids(ctx.db).row("draft", d.id)} · ${d.status}`,
    href: draftHref(d),
    out: null,
    ticket: d.ticket_id,
  };
}

function itemFound(ctx: Ctx, i: ItemRow): Found {
  return {
    kind: i.closed_at === null ? "Item" : "Closed item",
    title: i.title ?? i.ref,
    sub: [dids(ctx.db).row("item", i.id), i.source, i.author, i.state].filter(Boolean).join(" · "),
    href: foundPage(i.ticket_id) ?? `/?item=${i.id}`,
    out: i.url ?? (/^https?:/.test(i.ref) ? i.ref : null),
    ticket: i.ticket_id,
  };
}

function didFound(ctx: Ctx, d: DidRow): Found[] {
  if (d.gone_at !== null) return [];
  const byId = <T>(table: string) => one<T>(ctx.db, `SELECT * FROM ${table} WHERE id = ?`, d.row ?? 0);
  if (d.kind === "ticket" || d.kind === "gate") {
    const t = one<Ticket>(ctx.db, "SELECT * FROM ticket WHERE id = ?", d.ticket ?? "");
    if (t === undefined) return [];
    if (d.kind === "gate") return t.gate === null ? [] : [gateFound(ctx, t)];
    return [
      {
        kind: "Ticket",
        title: `${t.id} ${t.title ?? ""}`,
        sub: didText(d.id),
        href: foundPage(t.id),
        out: null,
        ticket: t.id,
      },
    ];
  }
  if (d.kind === "item") return [byId<ItemRow>("item")].flatMap((i) => (i === undefined ? [] : [itemFound(ctx, i)]));
  if (d.kind === "wait") return [byId<WaitRow>("wait")].flatMap((w) => (w === undefined ? [] : [waitFound(ctx, w)]));
  if (d.kind === "step") return [byId<StepRow>("step")].flatMap((s) => (s === undefined ? [] : [stepFound(ctx, s)]));
  if (d.kind === "draft")
    return [byId<DraftRow>("draft")].flatMap((dr) => (dr === undefined ? [] : [draftFound(ctx, dr)]));
  if (d.kind === "answer") {
    const e = byId<{ ticket_id: string | null; text: string }>("event");
    if (e === undefined || e.ticket_id === null) return [];
    const title = e.text.split("\n")[0] ?? "";
    return [
      { kind: "Answer", title, sub: didText(d.id), href: foundPage(e.ticket_id), out: null, ticket: e.ticket_id },
    ];
  }
  const n = byId<{ ticket_id: string; title: string }>("note");
  if (n === undefined) return [];
  return [
    { kind: "Note", title: n.title, sub: didText(d.id), href: foundPage(n.ticket_id), out: null, ticket: n.ticket_id },
  ];
}

function byToken(ctx: Ctx, q: string): Found[] {
  const did = DID_PATTERN.exec(q);
  if (did !== null) {
    const d = didRow(ctx.db, Number(did[1]));
    return d === undefined ? [] : didFound(ctx, d);
  }
  const wait = WAIT_TOKEN.exec(q);
  if (wait !== null) {
    const w = one<WaitRow>(ctx.db, "SELECT * FROM wait WHERE id = ?", Number(wait[1]));
    return w === undefined ? [] : [waitFound(ctx, w)];
  }
  const gate = GATE_TOKEN.exec(q);
  if (gate !== null) {
    const t = one<Ticket>(ctx.db, "SELECT * FROM ticket WHERE id = ? COLLATE NOCASE", gate[1] ?? "");
    return t === undefined || t.gate === null ? [] : [gateFound(ctx, t)];
  }
  const step = STEP_TOKEN.exec(q);
  if (step !== null) {
    const s = one<StepRow>(
      ctx.db,
      "SELECT * FROM step WHERE ticket_id = ? COLLATE NOCASE AND n = ?",
      step[1] ?? "",
      Number(step[2]),
    );
    return s === undefined ? [] : [stepFound(ctx, s)];
  }
  const draft = DRAFT_TOKEN.exec(q);
  if (draft === null) return [];
  const d = one<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE coalesce(ticket_id, item) || '/' || label = ?",
    draft[1] ?? "",
  );
  return d === undefined ? [] : [draftFound(ctx, d)];
}

const SCOPED_LIMIT = 500;

export function searchAll(ctx: Ctx, query: string, limit: number, ticket: string | null = null): Found[] {
  if (ticket !== null) {
    return searchAll(ctx, query, SCOPED_LIMIT)
      .filter((f) => f.ticket === ticket)
      .slice(0, limit);
  }
  const q = query.trim();
  if (q === "") return [];
  const exact = byToken(ctx, q);
  const snip = (fts: string) => `snippet(${fts}, -1, char(57344), char(57345), '…', 12)`;
  const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const starts = `${escaped}%`;
  const like = `%${escaped}%`;
  const opens = (column: string) => `${column} LIKE ?3 ESCAPE '\\'`;
  const words = q.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  if (words.length > 0) files.reindex(ctx.db, ctx.files);
  const hits =
    words.length === 0
      ? []
      : all<Hit & { head: number; item: string | null }>(
          ctx.db,
          `SELECT 'ticket' AS tbl, id AS ticket_id, title AS label, ${snip("ticket_fts")} AS snip, bm25(ticket_fts) AS score,
            CASE WHEN id = ?4 COLLATE NOCASE THEN 0 WHEN ${opens("id")} THEN 1 WHEN ${opens("title")} THEN 2 ELSE 3 END AS head, NULL AS item
       FROM ticket_fts WHERE ticket_fts MATCH ?1
     UNION ALL
     SELECT 'note', ticket_id, title, ${snip("note_fts")}, bm25(note_fts), CASE WHEN ${opens("title")} THEN 2 ELSE 3 END, NULL
       FROM note_fts WHERE note_fts MATCH ?1
     UNION ALL
     SELECT 'event', e.ticket_id, e.ts, ${snip("event_fts")}, bm25(event_fts), 3, NULL
       FROM event_fts JOIN event e ON e.id = event_fts.rowid WHERE event_fts MATCH ?1
     UNION ALL
     SELECT 'draft', d.ticket_id, d.label, ${snip("draft_fts")}, bm25(draft_fts), CASE WHEN ${opens("d.label")} THEN 2 ELSE 3 END, d.item
       FROM draft_fts JOIN draft d ON d.id = draft_fts.rowid WHERE draft_fts MATCH ?1
     UNION ALL
     SELECT 'file', ticket_id, path, ${snip("file_fts")}, bm25(file_fts), CASE WHEN ${opens("path")} THEN 2 ELSE 3 END, NULL
       FROM file_fts WHERE file_fts MATCH ?1
     ORDER BY head, score LIMIT ?2`,
          ftsQuery(words.join(" ")),
          limit,
          starts,
          q,
        );
  const itemId = Number(ITEM_ID.exec(q)?.[1] ?? 0);
  const items = all<ItemRow & { head: number }>(
    ctx.db,
    `SELECT *, CASE WHEN id = ?4 THEN 0 WHEN ${opens("title")} THEN 2 ELSE 3 END AS head FROM item
      WHERE id = ?4 OR title LIKE ?1 ESCAPE '\\' OR ref LIKE ?1 ESCAPE '\\' OR author LIKE ?1 ESCAPE '\\'
      ORDER BY head, closed_at IS NOT NULL, changed_at DESC LIMIT ?2`,
    like,
    limit,
    starts,
    itemId,
  );
  const steps = all<StepRow & { head: number }>(
    ctx.db,
    `SELECT *, CASE WHEN ${opens("title")} THEN 2 ELSE 3 END AS head FROM step
      WHERE title LIKE ?1 ESCAPE '\\' ORDER BY head, done_at IS NOT NULL, ticket_id, n LIMIT ?2`,
    like,
    limit,
    starts,
  );
  const page = foundPage;
  const hitHref = (h: Hit & { item: string | null }) => {
    if (h.tbl === "file") return files.fileHref(h.ticket_id, h.label);
    if (h.tbl === "draft") return draftHref({ ticket_id: h.ticket_id, item: h.item, label: h.label });
    return page(h.ticket_id);
  };
  const found: (Found & { head: number })[] = [
    ...hits
      .filter((h) => h.tbl === "ticket")
      .map((h) => ({
        kind: "Ticket",
        title: `${h.ticket_id} ${h.label ?? ""}`,
        sub: h.snip.replace(/[\uE000\uE001]/g, "") === h.label ? "" : h.snip,
        href: page(h.ticket_id),
        out: null,
        ticket: h.ticket_id,
        head: h.head,
      })),
    ...items.map((i) => ({ ...itemFound(ctx, i), head: i.head })),
    ...steps.map((s) => ({ ...stepFound(ctx, s), head: s.head })),
    ...hits
      .filter((h) => h.tbl !== "ticket")
      .map((h) => ({
        kind: FOUND_KIND[h.tbl] ?? h.tbl,
        title: h.label ?? "",
        sub: h.snip,
        href: hitHref(h),
        out: null,
        ticket: h.ticket_id,
        head: h.head,
      })),
  ];
  const same = (x: Found, y: Found) => x.kind === y.kind && x.title === y.title && x.href === y.href;
  const rest = found
    .sort((x, y) => x.head - y.head)
    .map(({ head, ...f }) => f)
    .filter((f) => !exact.some((e) => same(e, f)));
  return [...exact, ...rest].slice(0, limit);
}

export function noteShow(ctx: Ctx, id: string, title: string): Result {
  const note = one<NoteRow>(ctx.db, "SELECT * FROM note WHERE ticket_id = ? AND title = ?", id, title);
  if (!note) throw new DocketError(`no note "${title}" on ${id} (docket notes ${id} lists them)`);
  return { text: note.body, json: note };
}

export function draftShow(ctx: Ctx, id: string, label: string): Result {
  return draftText(ctx, getDraft(ctx, id, label));
}

export function draftText(ctx: Ctx, draft: DraftRow): Result {
  const comments = draftComments(ctx.db, draft.id);
  const review = [
    ...(draft.verdict === null ? [] : [`verdict: ${draft.verdict}`]),
    ...comments.map((c) => `${c.path}:${c.line} ${c.body}`),
  ];
  const sent =
    draft.sent_text === null ? [] : [`--- sent${draft.sent_ref ? ` ${draft.sent_ref}` : ""}\n${draft.sent_text}`];
  return {
    text: [draft.body, ...(review.length === 0 ? [] : [review.join("\n")]), ...sent].join("\n\n"),
    json: { ...draft, comments },
  };
}

function priorityLabel(value: string): string | null {
  if (!value.trim()) return null;
  const label = PRIORITIES.find((p) => p.toLowerCase() === value.trim().toLowerCase());
  if (!label) throw new DocketError(`priority must be one of ${PRIORITIES.join(", ")} or empty, not ${value}`);
  return label;
}

function setUpdated(ctx: Ctx, id: string, value: string): Result {
  getTicket(ctx.db, id);
  const at = pastTime(ctx.now, value, ctx.config.timezone, "updated");
  const updated = today(new Date(at), ctx.config.timezone);
  ctx.db.prepare("UPDATE ticket SET updated = ?, updated_at = ? WHERE id = ?").run(updated, at, id);
  return { text: `${id} updated set to ${updated}`, json: { id, field: "updated", value: at, updated } };
}

export function set(ctx: Ctx, id: string, field: string, value: string): Result {
  if (field === "next") throw new DocketError(NEXT_GONE);
  oneOf("field", field, SETTABLE_FIELDS);
  if (field === "updated") return setUpdated(ctx, id, value);
  if (field === "title" && !value.trim()) throw new DocketError("title is empty");
  checkLimit(field, value, ctx.config.limits);
  getTicket(ctx.db, id);
  const updated = today(ctx.now, ctx.config.timezone);
  const column = field === "priority" ? "tracker_priority" : field;
  const cleared = field === "gate" && !has(value);
  const stored = field === "priority" ? priorityLabel(value) : cleared ? null : value;
  ctx.db
    .prepare(`UPDATE ticket SET ${column} = ?, updated = ?, updated_at = ? WHERE id = ?`)
    .run(stored, updated, nowIso(ctx.now), id);
  if (field === "gate") ctx.db.prepare("UPDATE ticket SET gate_at = ? WHERE id = ?").run(nowIso(ctx.now), id);
  return { text: `${id} ${field} ${cleared ? "cleared" : "set"}`, json: { id, field, value: stored, updated } };
}

function judged(ctx: Ctx, ref: string): void {
  ctx.db
    .prepare("UPDATE item SET closed_at = ? WHERE state = 'sent' AND closed_at IS NULL AND (ref = ? OR url = ?)")
    .run(nowIso(ctx.now), ref, ref);
}

export function match(ctx: Ctx, id: string, label: string, sentText: string, sentRef: string): Result {
  const existing = getDraft(ctx, id, label);
  if (existing.sent_text !== null) throw new DocketError(`draft "${label}" on ${id} already has its sent wording`);
  ctx.db
    .prepare("UPDATE draft SET match_text = ?, match_ref = ?, updated_at = ? WHERE id = ?")
    .run(sentText, sentRef, nowIso(ctx.now), existing.id);
  judged(ctx, sentRef);
  return {
    text: `${id} draft "${label}": match proposed, waiting for yes or no`,
    json: { ticket_id: id, label, match_ref: sentRef },
  };
}

export function resolveMatch(ctx: Ctx, id: string, label: string, answer: string): Result {
  oneOf("answer", answer, ["yes", "no"]);
  const existing = getDraft(ctx, id, label);
  if (!existing.match_text) throw new DocketError(`no proposed match on draft "${label}" of ${id}`);
  const clear = () =>
    ctx.db
      .prepare(
        "UPDATE draft SET match_text = NULL, match_ref = NULL, match_verdict = NULL, updated_at = ? WHERE id = ?",
      )
      .run(nowIso(ctx.now), existing.id);
  if (answer === "no") {
    ctx.db.prepare("UPDATE draft SET match_no = match_ref WHERE id = ?").run(existing.id);
    clear();
    return { text: `${id} draft "${label}": match dropped`, json: { ticket_id: id, label, status: existing.status } };
  }
  const result = posted(ctx, id, label, {
    at: null,
    channel: null,
    answer: null,
    sentText: existing.match_text,
    sentRef: existing.match_ref,
  });
  clear();
  return result;
}

export function answerGate(ctx: Ctx, id: string, answer: string, asked: string | null = null): Result {
  oneOf("answer", answer, ["yes", "no"]);
  const t = getTicket(ctx.db, id);
  if (!has(t.gate)) throw new DocketError(`${id} has no gate`);
  const open = dids(ctx.db).ticket("gate", t.id);
  if (asked !== null && asked !== open)
    throw new DocketError(`${asked} was replaced: ${id} now asks ${open} ${t.gate}`);
  const at = nowIso(ctx.now);
  ctx.db
    .prepare(
      "INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES (?, ?, 'decision', ?, 'human', ?)",
    )
    .run(id, nowTs(ctx.now, ctx.config.timezone), `${answer === "yes" ? "Yes" : "No"}: ${t.gate}`, at);
  ctx.db
    .prepare("UPDATE ticket SET gate = '-', updated = ?, updated_at = ? WHERE id = ?")
    .run(today(ctx.now, ctx.config.timezone), at, id);
  return { text: `${id} gate answered ${answer}`, json: { id, gate: t.gate, answer } };
}

export function answerGateFromChat(ctx: Ctx, id: string, answer: string, said: string, session: string | null): void {
  const since = one<{ gate_at: string | null }>(ctx.db, "SELECT gate_at FROM ticket WHERE id = ?", id)?.gate_at ?? null;
  checkSaid(ctx, said, since, session);
  transaction(ctx.db, () => {
    answerGate(ctx, id, answer);
    log(ctx, id, `gate answered ${answer} from chat: "${said.replace(/\s+/g, " ").trim()}"`, {
      kind: "log",
      source: "agent",
      ref: null,
    });
  });
}

export function reopenGate(ctx: Ctx, id: string): Result {
  const t = getTicket(ctx.db, id);
  if (has(t.gate)) throw new DocketError(`${id} has an open gate`);
  const answer = one<EventRow>(
    ctx.db,
    `SELECT * FROM event WHERE ticket_id = ? AND kind = 'decision' AND source = 'human'
       AND (text LIKE 'Yes: %' OR text LIKE 'No: %') ORDER BY id DESC LIMIT 1`,
    id,
  );
  if (answer === undefined) throw new DocketError(`${id} has no answered gate`);
  const gate = answer.text.replace(/^(Yes|No): /, "");
  const at = nowIso(ctx.now);
  transaction(ctx.db, () => {
    ctx.db.prepare("DELETE FROM event WHERE id = ?").run(answer.id);
    ctx.db
      .prepare("UPDATE ticket SET gate = ?, gate_at = ?, updated = ?, updated_at = ? WHERE id = ?")
      .run(gate, at, today(ctx.now, ctx.config.timezone), at, id);
  });
  return { text: `${id} gate open again`, json: { id, gate } };
}

export type LogOptions = { kind: string; source: string; ref: string | null; question?: string | null };

export function log(ctx: Ctx, id: string, text: string, options: LogOptions): Result {
  oneOf("--kind", options.kind, EVENT_KINDS);
  oneOf("--source", options.source, EVENT_SOURCES);
  if (!text.trim()) throw new DocketError("log text is empty");
  const question = options.question?.trim() ?? "";
  if (options.kind === "answer" && question === "") throw new DocketError("an answer needs --question");
  if (options.kind !== "answer" && question !== "") throw new DocketError("--question goes with --kind answer");
  if (question.includes("\n")) throw new DocketError("the question is one line");
  getTicket(ctx.db, id);
  const ts = nowTs(ctx.now, ctx.config.timezone);
  const body = question === "" ? text : `${question}\n${text.trim()}`;
  const result = ctx.db
    .prepare("INSERT INTO event(ticket_id, ts, kind, text, source, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, ts, options.kind, body, options.source, options.ref, nowIso(ctx.now));
  if (options.ref !== null) judged(ctx, options.ref);
  touch(ctx, id);
  return { text: `${id} logged ${ts}`, json: { id: Number(result.lastInsertRowid), ticket_id: id, ts } };
}

export function note(ctx: Ctx, id: string, title: string, body: string, kind: string): Result {
  oneOf("--kind", kind, NOTE_KINDS);
  if (!title.trim()) throw new DocketError("note title is empty");
  getTicket(ctx.db, id);
  const position =
    one<{ p: number | null }>(ctx.db, "SELECT max(position) AS p FROM note WHERE ticket_id = ?", id)?.p ?? -1;
  ctx.db
    .prepare(
      `INSERT INTO note(ticket_id, title, body, kind, position, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ticket_id, title) DO UPDATE SET body = excluded.body, kind = excluded.kind, updated_at = excluded.updated_at`,
    )
    .run(id, title, body, kind, position + 1, nowIso(ctx.now), nowIso(ctx.now));
  touch(ctx, id);
  return { text: `${id} note "${title}" saved (${body.length} chars)`, json: { ticket_id: id, title, kind } };
}

function getNote(ctx: Ctx, id: string, title: string): NoteRow {
  getTicket(ctx.db, id);
  const note = one<NoteRow>(ctx.db, "SELECT * FROM note WHERE ticket_id = ? AND title = ?", id, title);
  if (!note) throw new DocketError(`no note "${title}" on ${id} (docket notes ${id} lists them)`);
  return note;
}

export function noteRemove(ctx: Ctx, id: string, title: string): Result {
  getNote(ctx, id, title);
  ctx.db.prepare("DELETE FROM note WHERE ticket_id = ? AND title = ?").run(id, title);
  touch(ctx, id);
  return { text: `${id} note "${title}" removed`, json: { ticket_id: id, title } };
}

export function noteRename(ctx: Ctx, id: string, title: string, to: string): Result {
  if (!to.trim()) throw new DocketError("note title is empty");
  getNote(ctx, id, title);
  if (one(ctx.db, "SELECT 1 FROM note WHERE ticket_id = ? AND title = ?", id, to)) {
    throw new DocketError(`${id} already has a note "${to}"`);
  }
  ctx.db
    .prepare("UPDATE note SET title = ?, updated_at = ? WHERE ticket_id = ? AND title = ?")
    .run(to, nowIso(ctx.now), id, title);
  touch(ctx, id);
  return { text: `${id} note "${title}" is now "${to}"`, json: { ticket_id: id, title: to, from: title } };
}

export function draftRemove(ctx: Ctx, id: string, label: string): Result {
  const draft = getDraft(ctx, id, label);
  if (draft.status !== "draft" && draft.status !== "dropped")
    throw new DocketError(`draft "${label}" on ${id} was sent; it stays as the record`);
  transaction(ctx.db, () => {
    ctx.db.prepare("DELETE FROM draft_comment WHERE draft_id = ?").run(draft.id);
    ctx.db.prepare("DELETE FROM draft WHERE id = ?").run(draft.id);
    ctx.db.prepare("DELETE FROM pin WHERE key = ?").run(`match-${draftOwner(draft)}-${label}`);
    touch(ctx, draft.ticket_id);
  });
  return { text: `${id} draft "${label}" removed`, json: { ticket_id: id, label } };
}

export function draftDrop(ctx: Ctx, id: string, label: string): Result {
  const draft = getDraft(ctx, id, label);
  if (draft.status !== "draft") throw new DocketError(`draft "${label}" on ${id} is already ${draft.status}`);
  const at = nowIso(ctx.now);
  ctx.db
    .prepare("UPDATE draft SET status = 'dropped', dropped_at = ?, updated_at = ? WHERE id = ?")
    .run(at, at, draft.id);
  touch(ctx, draft.ticket_id);
  return { text: `${id} draft "${label}" dropped`, json: { ticket_id: id, label, status: "dropped" } };
}

export function draftRestore(ctx: Ctx, id: string, label: string): Result {
  const draft = getDraft(ctx, id, label);
  if (draft.status !== "dropped") throw new DocketError(`draft "${label}" on ${id} is not dropped`);
  ctx.db
    .prepare("UPDATE draft SET status = 'draft', dropped_at = NULL, updated_at = ? WHERE id = ?")
    .run(nowIso(ctx.now), draft.id);
  touch(ctx, draft.ticket_id);
  return { text: `${id} draft "${label}" restored`, json: { ticket_id: id, label, status: "draft" } };
}

export function unposted(ctx: Ctx, id: string, label: string): Result {
  const draft = getDraft(ctx, id, label);
  if (draft.status === "draft" || draft.status === "dropped")
    throw new DocketError(`draft "${label}" on ${id} is not sent`);
  transaction(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE draft SET status = 'draft', posted_at = NULL, answer = NULL, sent_text = NULL, sent_ref = NULL,
           closed_item = NULL, match_no = coalesce(sent_ref, match_no), updated_at = ? WHERE id = ?`,
      )
      .run(nowIso(ctx.now), draft.id);
    if (draft.closed_item !== null) {
      ctx.db.prepare("UPDATE item SET closed_at = NULL WHERE id = ?").run(draft.closed_item);
    }
    touch(ctx, draft.ticket_id);
  });
  return { text: `${id} draft "${label}" not sent`, json: { ticket_id: id, label, status: "draft" } };
}

export function draftRename(ctx: Ctx, id: string, label: string, to: string): Result {
  if (!to.trim()) throw new DocketError("draft label is empty");
  const draft = getDraft(ctx, id, label);
  const owner = draftOwner(draft);
  const clash =
    draft.ticket_id === null
      ? one(ctx.db, "SELECT 1 FROM draft WHERE ticket_id IS NULL AND item = ? AND label = ?", draft.item, to)
      : one(ctx.db, "SELECT 1 FROM draft WHERE ticket_id = ? AND label = ?", draft.ticket_id, to);
  if (clash) throw new DocketError(`${owner} already has a draft "${to}"`);
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE draft SET label = ?, updated_at = ? WHERE id = ?").run(to, nowIso(ctx.now), draft.id);
    ctx.db.prepare("UPDATE pin SET key = ? WHERE key = ?").run(`match-${owner}-${to}`, `match-${owner}-${label}`);
    touch(ctx, draft.ticket_id);
  });
  return { text: `${id} draft "${label}" is now "${to}"`, json: { ticket_id: id, label: to, from: label } };
}

export type DraftExtra = {
  item?: string | null;
  verdict?: string | null;
  comments?: unknown;
  internal?: boolean | null;
};

const VERDICTS = ["approve", "request_changes", "comment"];
const MAX_COMMENTS = 50;
const MAX_COMMENT = 8000;
const MAX_PATH = 500;

type CommentInput = { path: string; line: number; body: string };

function parseComments(raw: unknown): CommentInput[] {
  if (!Array.isArray(raw)) throw new DocketError("comments must be a list of {path, line, body}");
  if (raw.length > MAX_COMMENTS) throw new DocketError(`at most ${MAX_COMMENTS} comments on one draft`);
  return raw.map((c: { path?: unknown; line?: unknown; body?: unknown }, n) => {
    const where = `comment ${n + 1}`;
    if (typeof c?.path !== "string" || c.path.trim() === "" || c.path.length > MAX_PATH)
      throw new DocketError(`${where}: path is a file path of at most ${MAX_PATH} chars`);
    if (!Number.isInteger(c.line) || (c.line as number) < 1)
      throw new DocketError(`${where}: line is a positive integer`);
    if (typeof c.body !== "string" || c.body.trim() === "" || c.body.length > MAX_COMMENT)
      throw new DocketError(`${where}: body is text of at most ${MAX_COMMENT} chars`);
    return { path: c.path.trim(), line: c.line as number, body: c.body };
  });
}

export function draftComments(db: DatabaseSync, draftId: number): CommentRow[] {
  return all<CommentRow>(db, "SELECT * FROM draft_comment WHERE draft_id = ? ORDER BY pos", draftId);
}

const PR_CHANNEL = /\b(pr|pull request|branch)\b/i;

function prBody(body: string, channel: string | null): number {
  return prBodyTitle(body) !== null || PR_CHANNEL.test(channel ?? "") ? 1 : 0;
}

export function draft(
  ctx: Ctx,
  id: string,
  label: string,
  body: string,
  channel: string | null,
  sendAt: string | null,
  extra: DraftExtra = {},
): Result {
  if (!label.trim()) throw new DocketError("draft label is empty");
  if (!body.trim() && !extra.verdict && extra.comments == null)
    throw new DocketError(`draft "${label}" is empty: give its text: text @file or text -`);
  const owner = draftOwnerOf(ctx, id);
  const given = extra.item == null ? null : itemKey(extra.item.trim());
  const existing = findDraft(ctx, owner, label) ?? adoptable(ctx, owner, given, label);
  const link = owner.item ?? (given === null ? (existing?.item ?? null) : given || null);
  if (existing?.ticket_id === null && given === "")
    throw new DocketError(`draft "${label}" has no ticket, so it keeps its item`);
  if (extra.verdict != null && extra.verdict !== "") oneOf("verdict", extra.verdict, VERDICTS);
  const verdict = extra.verdict == null ? (existing?.verdict ?? null) : extra.verdict || null;
  const comments = extra.comments == null ? null : parseComments(extra.comments);
  const internal = extra.internal == null ? (existing?.internal ?? prBody(body, channel)) : Number(extra.internal);
  const at = nowIso(ctx.now);
  const send = sendAt === null ? null : sendTime(ctx.now, sendAt, ctx.config.timezone, ctx.config.laterHour, "send_at");
  transaction(ctx.db, () => {
    let draftId = existing?.id;
    if (existing === undefined) {
      draftId = Number(
        ctx.db
          .prepare(
            `INSERT INTO draft(ticket_id, item, label, body, status, channel, send_at, verdict, internal, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
          )
          .run(owner.ticket, link, label, body, channel, send, verdict, internal, at, at).lastInsertRowid,
      );
    } else {
      ctx.db
        .prepare(
          `UPDATE draft SET ticket_id = coalesce(ticket_id, ?), body = ?, status = 'draft', item = ?, channel = coalesce(?, channel), send_at = ?, verdict = ?,
             internal = ?, posted_at = NULL, sent_text = NULL, sent_ref = NULL, answer = NULL, match_text = NULL, match_ref = NULL,
             match_verdict = NULL, closed_item = NULL, dropped_at = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(
          owner.ticket,
          body,
          existing.ticket_id === null ? existing.item : link,
          channel,
          send,
          verdict,
          internal,
          at,
          existing.id,
        );
    }
    if (comments !== null) {
      ctx.db.prepare("DELETE FROM draft_comment WHERE draft_id = ?").run(draftId ?? null);
      const insert = ctx.db.prepare(
        "INSERT INTO draft_comment(draft_id, pos, path, line, body) VALUES (?, ?, ?, ?, ?)",
      );
      for (const [pos, c] of comments.entries()) insert.run(draftId ?? null, pos + 1, c.path, c.line, c.body);
    }
    touch(ctx, owner.ticket ?? existing?.ticket_id ?? null);
  });
  const ticket = existing?.ticket_id ?? owner.ticket;
  const name = ticket ?? owner.item ?? id;
  const when = send === null ? "" : `, send at ${nowTs(new Date(send), ctx.config.timezone)}`;
  return {
    text: `${name} draft "${label}" saved${when}`,
    json: {
      ticket_id: ticket,
      item: existing?.ticket_id === null ? existing.item : link,
      label,
      status: "draft",
      send_at: send,
      verdict,
      internal: internal === 1,
    },
  };
}

export function draftLater(ctx: Ctx, id: string, label: string, duration: string): Result {
  const d = getDraft(ctx, id, label);
  if (d.status !== "draft") throw new DocketError(`draft "${label}" on ${id} is already ${d.status}`);
  const send = sendTime(ctx.now, duration, ctx.config.timezone, ctx.config.laterHour, "for");
  ctx.db.prepare("UPDATE draft SET send_at = ?, updated_at = ? WHERE id = ?").run(send, nowIso(ctx.now), d.id);
  return {
    text: `${id} draft "${label}" send at ${nowTs(new Date(send), ctx.config.timezone)}`,
    json: { ticket_id: id, label, send_at: send, before: { send_at: d.send_at } },
  };
}

export function draftSendAt(ctx: Ctx, id: string, label: string, sendAt: string | null): Result {
  const d = getDraft(ctx, id, label);
  if (d.status !== "draft") throw new DocketError(`draft "${label}" on ${id} is already ${d.status}`);
  if (sendAt !== null && Number.isNaN(Date.parse(sendAt))) throw new DocketError(`not a time: ${sendAt}`);
  ctx.db.prepare("UPDATE draft SET send_at = ?, updated_at = ? WHERE id = ?").run(sendAt, nowIso(ctx.now), d.id);
  return { text: `${id} draft "${label}" send time set back`, json: { ticket_id: id, label, send_at: sendAt } };
}

export type PostedOptions = {
  at: string | null;
  channel: string | null;
  answer: string | null;
  sentText: string | null;
  sentRef: string | null;
};

export type Review = { item: string; url: string; body: string; state: string; at: string };

const REVIEW_VERDICT: Record<string, string> = {
  APPROVED: "approve",
  CHANGES_REQUESTED: "request_changes",
  COMMENTED: "comment",
};

const REVIEW_STATE: Record<string, string> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

export type Proposed = { sent: number; asked: number };

export function proposeReview(ctx: Ctx, review: Review): Proposed {
  const text = review.body.trim() || REVIEW_STATE[review.state] || review.state.toLowerCase();
  const verdict = REVIEW_VERDICT[review.state] ?? null;
  const drafts = all<DraftRow>(
    ctx.db,
    `SELECT * FROM draft WHERE item = ? AND status = 'draft' AND match_ref IS NULL AND coalesce(match_no, '') != ?
       AND coalesce(created_at, '') <= ?`,
    review.item,
    review.url,
    review.at,
  );
  const [only] = drafts;
  if (only !== undefined && drafts.length === 1 && reviewIsDraft(ctx, only, verdict)) {
    posted(ctx, draftOwner(only), only.label, {
      at: nowTs(new Date(review.at), ctx.config.timezone),
      channel: null,
      answer: null,
      sentText: text,
      sentRef: review.url,
    });
    return { sent: 1, asked: 0 };
  }
  const ask = ctx.db.prepare(
    "UPDATE draft SET match_text = ?, match_ref = ?, match_verdict = ?, updated_at = ? WHERE id = ?",
  );
  for (const d of drafts) ask.run(text, review.url, verdict, nowIso(ctx.now), d.id);
  return { sent: 0, asked: drafts.length };
}

function reviewIsDraft(ctx: Ctx, d: DraftRow, verdict: string | null): boolean {
  return verdict !== null && d.verdict === verdict && draftComments(ctx.db, d.id).length === 0;
}

function openAnsweredItem(ctx: Ctx, item: string | null): ItemRow | undefined {
  if (item === null) return undefined;
  return one<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE kind NOT IN ('pr', 'alert') AND closed_at IS NULL AND ignored IS NULL AND (ref = ?1 OR url = ?1)`,
    item,
  );
}

function prText(ctx: Ctx, ref: string | null): string | null {
  if (ref === null) return null;
  const pr = one<ItemRow>(ctx.db, "SELECT * FROM item WHERE kind = 'pr' AND (ref = ?1 OR url = ?1)", ref);
  return pr?.body ?? null;
}

export function posted(ctx: Ctx, id: string, label: string, options: PostedOptions): Result {
  const existing = getDraft(ctx, id, label);
  const answer = options.answer ?? existing.answer;
  const status = answer === null ? "posted" : "answered";
  const at = options.at ?? existing.posted_at ?? nowTs(ctx.now, ctx.config.timezone);
  const answered = openAnsweredItem(ctx, existing.item);
  const fromPr = existing.sent_text === null && prBody(existing.body, existing.channel) === 1;
  const sentText = options.sentText ?? (fromPr ? prText(ctx, options.sentRef ?? existing.item) : null);
  transaction(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE draft SET status = ?, posted_at = ?, channel = coalesce(?, channel), answer = ?,
           sent_text = coalesce(?, sent_text), sent_ref = coalesce(?, sent_ref), closed_item = coalesce(?, closed_item),
           updated_at = ? WHERE id = ?`,
      )
      .run(
        status,
        at,
        options.channel,
        answer,
        sentText,
        options.sentRef,
        answered?.id ?? null,
        nowIso(ctx.now),
        existing.id,
      );
    if (answered !== undefined)
      ctx.db.prepare("UPDATE item SET closed_at = ? WHERE id = ?").run(nowIso(ctx.now), answered.id);
    if (options.sentRef !== null) judged(ctx, options.sentRef);
    touch(ctx, existing.ticket_id);
  });
  const pending = sentText === null && existing.sent_text === null ? ", wording pending" : "";
  return {
    text: `${id} draft "${label}" ${status}${pending}`,
    json: { ticket_id: existing.ticket_id, item: existing.item, label, status, posted_at: at },
  };
}

function checkDir(ctx: Ctx, dir: string): void {
  oneOf("dir", dir, [...ctx.config.taskDirs, "unfiled"]);
}

function checkNewId(ctx: Ctx, id: string): void {
  const tracker = new RegExp(`^(?:${ctx.config.ticketIdPattern})$`);
  if (!tracker.test(id) && !ctx.config.localIdPrefixes.some((p) => id.startsWith(p) && id.length > p.length)) {
    throw new DocketError(
      `id ${id} matches neither ${ctx.config.ticketIdPattern} nor a local prefix (${ctx.config.localIdPrefixes.join(", ")})`,
    );
  }
  files.ticketFolder(ctx.files, id);
  if (one(ctx.db, "SELECT 1 FROM ticket WHERE id = ?", id)) throw new DocketError(`ticket ${id} already exists`);
}

export function ticketNew(ctx: Ctx, id: string, title: string, dir: string): Result {
  checkDir(ctx, dir);
  checkNewId(ctx, id);
  const at = nowIso(ctx.now);
  ctx.db
    .prepare("INSERT INTO ticket(id, title, dir, updated, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, title, dir, today(ctx.now, ctx.config.timezone), at, at);
  return { text: `${id} created in ${dir}`, json: { id, title, dir } };
}

const TICKET_ROWS = ["event", "note", "draft", "item", "wait", "step", "file"];

function exec(ctx: Ctx, sql: string, ...params: (string | number)[]): void {
  ctx.db.prepare(sql).run(...params);
}

function pointIdAt(ctx: Ctx, id: string, to: string): void {
  exec(ctx, "UPDATE meta SET value = ? WHERE key LIKE 'moved-id:%' AND value = ?", to, id);
  exec(ctx, "DELETE FROM meta WHERE key = ?", `moved-id:${to}`);
  exec(
    ctx,
    "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    `moved-id:${id}`,
    to,
  );
}

function dropPins(ctx: Ctx, id: string): void {
  const match = `match-${id}-`;
  exec(ctx, "DELETE FROM pin WHERE key = ? OR substr(key, 1, ?) = ?", `gate-${id}`, match.length, match);
}

export function event(ctx: Ctx, id: string, text: string): void {
  exec(
    ctx,
    "INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES (?, ?, 'log', ?, 'agent', ?)",
    id,
    nowTs(ctx.now, ctx.config.timezone),
    text,
    nowIso(ctx.now),
  );
}

export function rename(ctx: Ctx, id: string, to: string): Result {
  getTicket(ctx.db, id);
  checkNewId(ctx, to);
  files.checkFolderFree(ctx.files, to);
  exec(ctx, "UPDATE ticket SET id = ?, updated_at = ? WHERE id = ?", to, nowIso(ctx.now), id);
  for (const table of TICKET_ROWS) exec(ctx, `UPDATE ${table} SET ticket_id = ? WHERE ticket_id = ?`, to, id);
  exec(ctx, "UPDATE pin SET key = ? WHERE key = ?", `gate-${to}`, `gate-${id}`);
  const match = `match-${id}-`;
  exec(
    ctx,
    "UPDATE pin SET key = ? || substr(key, ?) WHERE substr(key, 1, ?) = ?",
    `match-${to}-`,
    match.length + 1,
    match.length,
    match,
  );
  keepRemoved(ctx.db, id, to);
  pointIdAt(ctx, id, to);
  event(ctx, to, `renamed from ${id}`);
  files.moveFolder(ctx.files, id, to);
  return { text: `${id} is now ${to}`, json: { id: to, from: id } };
}

export function deleteTicket(ctx: Ctx, id: string): Result {
  getTicket(ctx.db, id);
  exec(ctx, "DELETE FROM draft_comment WHERE draft_id IN (SELECT id FROM draft WHERE ticket_id = ?)", id);
  for (const table of TICKET_ROWS.filter((t) => t !== "item")) {
    exec(ctx, `DELETE FROM ${table} WHERE ticket_id = ?`, id);
  }
  exec(ctx, "UPDATE item SET ticket_id = NULL WHERE ticket_id = ?", id);
  dropPins(ctx, id);
  exec(ctx, "DELETE FROM meta WHERE key LIKE 'moved-id:%' AND value = ?", id);
  exec(ctx, "DELETE FROM ticket WHERE id = ?", id);
  files.removeFolder(ctx.files, id);
  return { text: `${id} deleted`, json: { id } };
}

export function checkMerge(ctx: Ctx, id: string, into: string): Ticket {
  if (id === into) throw new DocketError("a ticket cannot merge into itself");
  const target = getTicket(ctx.db, into);
  const from = getTicket(ctx.db, id);
  if (asks(from.gate) && asks(target.gate))
    throw new DocketError(`${id} and ${into} both have an open gate: answer or drop one before merging`);
  return from;
}

export function mergeTicket(ctx: Ctx, id: string, into: string): Result {
  const from = checkMerge(ctx, id, into);
  const suffix = ` (from ${id})`;
  const offset = (table: string, column: string) =>
    one<{ m: number }>(ctx.db, `SELECT coalesce(max(${column}), 0) AS m FROM ${table} WHERE ticket_id = ?`, into)?.m ??
    0;
  exec(
    ctx,
    "UPDATE step SET ticket_id = ?, n = n + ?, pos = pos + ? WHERE ticket_id = ?",
    into,
    offset("step", "n"),
    offset("step", "pos"),
    id,
  );
  numberSteps(ctx.db, into);
  exec(
    ctx,
    `UPDATE note SET ticket_id = ?1, position = position + ?2,
       title = CASE WHEN title IN (SELECT title FROM note WHERE ticket_id = ?1) THEN title || ?3 ELSE title END
     WHERE ticket_id = ?4`,
    into,
    offset("note", "position") + 1,
    suffix,
    id,
  );
  exec(
    ctx,
    `UPDATE draft SET ticket_id = ?1,
       label = CASE WHEN label IN (SELECT label FROM draft WHERE ticket_id = ?1) THEN label || ?2 ELSE label END
     WHERE ticket_id = ?3`,
    into,
    suffix,
    id,
  );
  for (const table of ["event", "item", "wait"]) {
    exec(ctx, `UPDATE ${table} SET ticket_id = ? WHERE ticket_id = ?`, into, id);
  }
  exec(ctx, "UPDATE OR IGNORE file SET ticket_id = ? WHERE ticket_id = ?", into, id);
  if (asks(from.gate))
    ctx.db.prepare("UPDATE ticket SET gate = ?, gate_at = ? WHERE id = ?").run(from.gate, from.gate_at, into);
  dropPins(ctx, id);
  pointIdAt(ctx, id, into);
  exec(ctx, "DELETE FROM ticket WHERE id = ?", id);
  keepRemoved(ctx.db, id, into);
  exec(ctx, "UPDATE ticket SET updated_at = ? WHERE id = ?", nowIso(ctx.now), into);
  const said = [
    from.title ?? "",
    has(from.status) ? `summary: ${from.status}` : "",
    has(from.gate) && !asks(from.gate) ? `gate: ${from.gate}` : "",
  ]
    .filter((x) => x !== "")
    .join(" · ");
  event(ctx, into, `merged ${id}${said === "" ? "" : `: ${said}`}`);
  files.mergeFolder(ctx.files, id, into);
  return { text: `${id} merged into ${into}`, json: { id: into, from: id } };
}

export type TrackerFields = {
  id: string;
  title: string | null;
  state: string | null;
  priority: string | null;
  assignee: string | null;
  url: string | null;
  updated: string | null;
};

export function setTracker(ctx: Ctx, t: TrackerFields): boolean {
  const result = ctx.db
    .prepare(
      `UPDATE ticket SET tracker_state = ?1, tracker_priority = ?2, tracker_assignee = ?3, tracker_url = ?4, tracker_updated = ?5
       WHERE id = ?6 AND (tracker_state, tracker_priority, tracker_assignee, tracker_url, tracker_updated)
         IS NOT (?1, ?2, ?3, ?4, ?5)`,
    )
    .run(t.state, t.priority, t.assignee, t.url, t.updated, t.id);
  const retitled = retitle(ctx, t);
  return result.changes > 0 || retitled;
}

function startsWithId(t: Ticket): boolean {
  return (t.title ?? "").toLowerCase().startsWith(t.id.toLowerCase());
}

function retitle(ctx: Ctx, t: TrackerFields): boolean {
  const ticket = one<Ticket>(ctx.db, "SELECT * FROM ticket WHERE id = ?", t.id);
  if (!t.title || ticket === undefined || ticket.title === t.title) return false;
  const stem = basename(ticket.path ?? "").replace(/\.md$/, "");
  const fromFile = ticket.path !== null && ticket.title === fileTitle(stem, t.id);
  if (!fromFile && !startsWithId(ticket)) return false;
  ctx.db.prepare("UPDATE ticket SET title = ?, updated_at = ? WHERE id = ?").run(t.title, nowIso(ctx.now), t.id);
  return true;
}

export function move(ctx: Ctx, id: string, dir: string): Result {
  checkDir(ctx, dir);
  const before = getTicket(ctx.db, id).dir;
  if (before !== dir) event(ctx, id, `moved to ${dir}`);
  ctx.db
    .prepare(
      "UPDATE ticket SET dir = ?1, position = CASE WHEN dir = ?1 THEN position END, updated = ?2, updated_at = ?3 WHERE id = ?4",
    )
    .run(dir, today(ctx.now, ctx.config.timezone), nowIso(ctx.now), id);
  return { text: `${id} moved to ${dir}`, json: { id, dir } };
}

export function order(ctx: Ctx, id: string, at: number): Result {
  if (!Number.isInteger(at) || at < 0)
    throw new DocketError(`place is 1 for the top, or 0 to take ${id} out, not ${at}`);
  const t = getTicket(ctx.db, id);
  const list = all<Ticket>(ctx.db, "SELECT * FROM ticket WHERE dir IS ? AND id != ?", t.dir, id).sort(byOrder);
  if (at > 0) list.splice(Math.min(at, list.length + 1) - 1, 0, t);
  const ordered = list.findLastIndex((x) => x.id === id || x.position !== null) + 1;
  const write = ctx.db.prepare("UPDATE ticket SET position = ? WHERE id = ?");
  for (const [i, x] of list.entries()) write.run(i < ordered ? i + 1 : null, x.id);
  if (at === 0) write.run(null, id);
  const position = at === 0 ? null : list.findIndex((x) => x.id === id) + 1;
  const text = position === null ? `${id} taken out of the order` : `${id} is #${position} in ${t.dir}`;
  return { text, json: { id, dir: t.dir, order: position } };
}

export function config(ctx: Ctx, key: string | undefined, value: string | undefined): Result {
  if (key !== undefined && value !== undefined) {
    setConfig(ctx.db, key, value, ctx.now);
    const updated = loadConfig(ctx.db);
    return { text: `${key} = ${JSON.stringify(updated[key as keyof Config])}`, json: updated };
  }
  const current = ctx.config;
  if (key === undefined) {
    const lines = Object.entries(current).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
    return { text: lines.join("\n"), json: current };
  }
  if (!Object.hasOwn(DEFAULTS, key)) {
    throw new DocketError(`unknown config key ${key} (${Object.keys(DEFAULTS).join(", ")})`);
  }
  const v = current[key as keyof Config];
  return { text: `${key} = ${JSON.stringify(v)}`, json: v };
}
