import { statSync } from "node:fs";
import { join } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import type { Hooks } from "./api.ts";
import type { Ctx, Result } from "./commands.ts";
import * as commands from "./commands.ts";
import {
  all,
  type DraftRow,
  type EventRow,
  getTicket,
  type ItemRow,
  itemFinished,
  numberSteps,
  one,
  PRIORITIES,
  prOpen,
  type StepRow,
  type Ticket,
  transaction,
  type WaitRow,
} from "./db.ts";
import { type DidKind, type DidRow, didRow, didText, goneError, isDid } from "./did.ts";
import { listFiles, reindex, ticketFolder } from "./files.ts";
import * as items from "./items.ts";
import { type Level, plate } from "./plate.ts";
import { namedDate } from "./stalled.ts";
import * as steps from "./steps.ts";
import { itemSum, mark, markRead, pair, ticketSum } from "./usage.ts";
import { cut, DocketError, nowIso, sendTime, today } from "./util.ts";
import * as waits from "./waits.ts";
import { yaml } from "./yaml.ts";

export const KINDS = ["ticket", "step", "gate", "wait", "draft", "note", "file", "link", "log"] as const;
export type Kind = (typeof KINDS)[number];
export const VERBS = ["list", "show", "add", "set", "remove"] as const;
export type Verb = (typeof VERBS)[number];
export type Values = Record<string, string | null>;
export type EntityCall = {
  kind: string;
  verb: string;
  key?: string | null;
  parent?: string | null;
  fields?: Values;
  n?: number;
  offset?: number;
  all?: boolean;
  full?: boolean;
  since?: string;
  session?: string;
};
export type Entity = Record<string, unknown>;

const DB_KIND: Record<Exclude<Kind, "log">, DidKind> = {
  ticket: "ticket",
  step: "step",
  gate: "gate",
  wait: "wait",
  draft: "draft",
  note: "note",
  file: "file",
  link: "item",
};
const KIND_OF: Record<DidKind, Kind> = {
  ticket: "ticket",
  step: "step",
  gate: "gate",
  wait: "wait",
  draft: "draft",
  note: "note",
  file: "file",
  item: "link",
  answer: "log",
};

type Type = "text" | "bool" | "number" | "date" | "key" | "json" | "duration";
type Spec = {
  verbs: Verb[];
  states: string[] | null;
  add: Record<string, Type>;
  set: Record<string, Type>;
  required: string[];
};

const STEP_STATES = ["open", "started", "done", "dropped"];
const SPECS: Record<Kind, Spec> = {
  ticket: {
    verbs: ["list", "show", "add", "set", "remove"],
    states: null,
    add: { id: "text", title: "text", state: "text" },
    set: {
      state: "text",
      id: "text",
      title: "text",
      summary: "text",
      owner: "text",
      repo: "text",
      worktree: "text",
      branch: "text",
      priority: "text",
      updated: "date",
      after: "key",
      into: "key",
    },
    required: ["id", "title"],
  },
  step: {
    verbs: ["list", "show", "add", "set", "remove"],
    states: STEP_STATES,
    add: { title: "text", after: "number", date: "date", description: "text" },
    set: { state: "text", title: "text", after: "number", date: "date", description: "text", evidence: "text" },
    required: ["title"],
  },
  gate: {
    verbs: ["list", "show", "add", "set"],
    states: ["open", "yes", "no", "dropped"],
    add: { question: "text" },
    set: { state: "text", said: "text" },
    required: ["question"],
  },
  wait: {
    verbs: ["list", "show", "add", "set", "remove"],
    states: ["open", "later", "answered", "dropped"],
    add: { who: "text", url: "text", until: "duration" },
    set: { state: "text", until: "duration" },
    required: ["who", "url"],
  },
  draft: {
    verbs: ["list", "show", "add", "set", "remove"],
    states: ["open", "sent", "dropped"],
    add: {
      label: "text",
      text: "text",
      channel: "text",
      at: "text",
      link: "key",
      verdict: "text",
      comments: "json",
      internal: "bool",
    },
    set: {
      state: "text",
      label: "text",
      text: "text",
      channel: "text",
      at: "text",
      link: "key",
      verdict: "text",
      comments: "json",
      internal: "bool",
      sent: "text",
      ref: "text",
      match: "text",
      match_ref: "text",
    },
    required: ["label"],
  },
  note: {
    verbs: ["list", "show", "add", "set", "remove"],
    states: null,
    add: { title: "text", text: "text" },
    set: { title: "text", text: "text" },
    required: ["title", "text"],
  },
  file: { verbs: ["list", "show"], states: ["present", "gone"], add: {}, set: {}, required: [] },
  link: {
    verbs: ["list", "show", "add", "set"],
    states: ["open", "later", "handled", "done", "dropped"],
    add: {},
    set: { state: "text", parent: "key", question: "text", until: "duration", needs_me: "bool" },
    required: [],
  },
  log: {
    verbs: ["list", "add"],
    states: null,
    add: { text: "text", kind: "text", ref: "text", question: "text", step: "number" },
    set: {},
    required: ["text"],
  },
};

const CHILD = /^(.+)#(\d+)$/;
const KEY_FORMS = "FR-9, FR-9#15, a link's url or owner/repo#12, or d#2440";
const DEFAULT_PAGE = 50;
const MAX_PAGE = 500;
const LOG_PAGE = 10;
const LOG_FULL_PAGE = 20;
const FILES_SHOWN = 20;
const MAX_LINE = 160;

function fail(message: string, data: Record<string, unknown> = {}): never {
  throw new DocketError(message, data);
}

function isKind(kind: string): kind is Kind {
  return (KINDS as readonly string[]).includes(kind);
}

function ticketIdOf(ctx: Ctx, given: string): string | null {
  return one<{ id: string }>(ctx.db, "SELECT id FROM ticket WHERE id = ? COLLATE NOCASE", given)?.id ?? null;
}

function movedTo(ctx: Ctx, given: string): string | null {
  return one<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key = ?", `moved-id:${given}`)?.value ?? null;
}

function liveTicket(ctx: Ctx, given: string): string {
  const id = ticketIdOf(ctx, given);
  if (id !== null) return id;
  const to = movedTo(ctx, given);
  if (to !== null) fail(`${given} is now ${to}`, { try: `docket ticket show ${to}` });
  return fail(`no ticket ${given}`, { try: "docket ticket list" });
}

export function ticketDidRow(ctx: Ctx, ticket: string, kind: "ticket" | "gate"): DidRow | undefined {
  return one<DidRow>(
    ctx.db,
    "SELECT * FROM did WHERE kind = ? AND ticket = ? AND gone_at IS NULL ORDER BY id DESC LIMIT 1",
    kind,
    ticket,
  );
}

function openGate(ctx: Ctx, ticket: string): DidRow | null {
  const t = getTicket(ctx.db, ticket);
  if (!commands.asks(t.gate)) return null;
  return ticketDidRow(ctx, ticket, "gate") ?? null;
}

function liveAt(ctx: Ctx, ticket: string, n: number): DidRow[] {
  const step = stepAt(ctx, ticket, n);
  const others = all<DidRow>(
    ctx.db,
    "SELECT * FROM did WHERE ticket = ? AND n = ? AND gone_at IS NULL ORDER BY id",
    ticket,
    n,
  );
  return step === undefined ? others : [step, ...others];
}

function which(found: DidRow[], given: string, ticket: string): never {
  const kinds = found.map((d) => KIND_OF[d.kind]);
  if (kinds.length === 1) fail(`${given} is a ${kinds[0]}`, { try: `docket ${kinds[0]} show ${given}` });
  return fail(`${given} names a ${kinds.join(" and a ")} on ${ticket}`, {
    try: kinds.map((k) => `docket ${k} show ${given}`).join("  or  "),
  });
}

function child(ctx: Ctx, ticket: string, n: number, given: string, kind: DidKind | null): DidRow {
  const of = kind === null ? "" : " AND kind = ?";
  const at: SQLInputValue[] = kind === null ? [ticket, n] : [ticket, n, kind];
  const live = one<DidRow>(ctx.db, `SELECT * FROM did WHERE ticket = ? AND n = ?${of} AND gone_at IS NULL`, ...at);
  if (live !== undefined) return live;
  const moved = one<{ did: number }>(ctx.db, `SELECT did FROM did_key WHERE ticket = ? AND n = ?${of}`, ...at);
  const now = moved === undefined ? undefined : didRow(ctx.db, moved.did);
  if (now !== undefined && now.gone_at === null) {
    const to = keyOf(ctx, now);
    fail(`${given} is now ${to} (${didText(now.id)})`, { try: `docket ${KIND_OF[now.kind]} show ${to}` });
  }
  const gone = one<DidRow>(ctx.db, `SELECT * FROM did WHERE ticket = ? AND n = ?${of} ORDER BY id DESC LIMIT 1`, ...at);
  if (gone !== undefined) fail(`${given} is gone: its ${KIND_OF[gone.kind]} was removed (${didText(gone.id)})`);
  const elsewhere = liveAt(ctx, ticket, n);
  if (elsewhere.length > 0) which(elsewhere, given, ticket);
  return fail(`no ${given}: ${ticket} lists what it holds`, { try: `docket ticket show ${ticket}` });
}

function stepAt(ctx: Ctx, ticket: string, n: number): DidRow | undefined {
  return one<DidRow>(
    ctx.db,
    `SELECT did.* FROM step JOIN did ON did.kind = 'step' AND did.row = step.id AND did.gone_at IS NULL
     WHERE step.ticket_id = ? AND step.n = ?`,
    ticket,
    n,
  );
}

function numbered(
  ctx: Ctx,
  ticket: string | null,
  owner: string,
  n: number,
  given: string,
  kind: Kind | "item",
): DidRow {
  const moved = ticket === null ? movedTo(ctx, owner) : null;
  if (kind === "step" && moved !== null)
    fail(`${given}: ${owner} is now ${moved}, and its steps are numbered there`, { try: `docket step list ${moved}` });
  if (kind === "step" && ticket !== null) {
    const step = stepAt(ctx, ticket, n);
    if (step !== undefined) return step;
    const elsewhere = liveAt(ctx, ticket, n);
    if (elsewhere.length > 0) which(elsewhere, given, ticket);
    return fail(`no ${given}: ${ticket} lists its steps`, { try: `docket ticket show ${ticket}` });
  }
  if (kind !== "item" && kind !== "log") return child(ctx, owner, n, given, DB_KIND[kind]);
  const found = ticket === null ? [] : liveAt(ctx, ticket, n);
  if (found.length === 1) return found[0] as DidRow;
  if (found.length > 1) which(found, given, ticket ?? owner);
  return child(ctx, owner, n, given, null);
}

function linkDid(ctx: Ctx, given: string): DidRow | undefined {
  const i =
    items.itemByRef(ctx.db, given) ??
    items.itemByGithubRef(ctx.db, given) ??
    one<ItemRow>(ctx.db, "SELECT * FROM item WHERE url = ? ORDER BY id LIMIT 1", given);
  if (i === undefined) return undefined;
  return one<DidRow>(ctx.db, "SELECT * FROM did WHERE kind = 'item' AND row = ? AND gone_at IS NULL", i.id);
}

export function resolveKey(ctx: Ctx, raw: string, kind: Kind | "item"): DidRow {
  const key = raw.trim();
  if (key === "") fail(`give a key: ${KEY_FORMS}`);
  if (isDid(key)) {
    const d = didRow(ctx.db, Number(key.slice(2)));
    if (d === undefined) fail(`no ${key}`);
    if (d.gone_at !== null && d.kind !== "ticket") throw goneError(ctx.db, d);
    if (d.gone_at !== null) {
      const to = d.ticket === null ? null : movedTo(ctx, d.ticket);
      if (to !== null) fail(`${key} was ${d.ticket}, now ${to}`, { try: `docket ticket show ${to}` });
      throw goneError(ctx.db, d);
    }
    return d;
  }
  const childKey = CHILD.exec(key);
  if (childKey !== null) {
    const ticket = ticketIdOf(ctx, childKey[1] as string);
    const moved = ticket === null ? movedTo(ctx, childKey[1] as string) : null;
    if (ticket !== null || moved !== null)
      return numbered(ctx, ticket, ticket ?? (childKey[1] as string), Number(childKey[2]), key, kind);
  }
  const link = linkDid(ctx, key);
  if (link !== undefined) return link;
  if (ticketIdOf(ctx, key) !== null || movedTo(ctx, key) !== null) {
    const ticket = liveTicket(ctx, key);
    if (kind === "gate") {
      const gate = openGate(ctx, ticket);
      if (gate === null) fail(`${ticket} has no open gate`, { try: `docket gate list ${ticket}` });
      return gate;
    }
    return ticketDidRow(ctx, ticket, "ticket") as DidRow;
  }
  return fail(`no ${kind === "item" ? "entity" : kind} ${key}: a key is ${KEY_FORMS}`);
}

function checkKind(ctx: Ctx, d: DidRow, kind: Kind | "item", verb: string, given: string): void {
  if (kind === "item") return;
  const actual = KIND_OF[d.kind];
  if (actual === kind) return;
  fail(`${given} is a ${actual}`, { try: `docket ${actual} ${verb} ${keyOf(ctx, d)}` });
}

function itemRow(ctx: Ctx, d: DidRow): ItemRow {
  return one<ItemRow>(ctx.db, "SELECT * FROM item WHERE id = ?", d.row) as ItemRow;
}

export function keyOf(ctx: Ctx, d: DidRow): string {
  if (d.kind === "ticket") return d.ticket ?? didText(d.id);
  if (d.kind === "step") {
    const n = one<{ n: number | null }>(ctx.db, "SELECT n FROM step WHERE id = ?", d.row)?.n ?? null;
    return d.ticket === null || n === null ? didText(d.id) : `${d.ticket}#${n}`;
  }
  if (d.ticket !== null && d.n !== null) return `${d.ticket}#${d.n}`;
  if (d.kind === "item") return itemRow(ctx, d).ref;
  return didText(d.id);
}

function stepState(s: StepRow): string {
  if (s.dropped_at !== null) return "dropped";
  if (s.done_at !== null) return "done";
  return s.started_at !== null ? "started" : "open";
}

function waitState(ctx: Ctx, w: WaitRow): string {
  if (w.dropped_at !== null) return "dropped";
  if (w.closed_at !== null) return "answered";
  return w.ping_after !== null && w.ping_after > nowIso(ctx.now) ? "later" : "open";
}

function draftState(d: DraftRow): string {
  if (d.status === "dropped") return "dropped";
  return d.status === "draft" ? "open" : "sent";
}

function linkState(ctx: Ctx, i: ItemRow): string {
  if (i.ignored !== null) return "dropped";
  if (i.closed_at !== null && prOpen(i)) return "handled";
  if (itemFinished(i)) return "done";
  return i.snoozed_until !== null && i.snoozed_until > nowIso(ctx.now) ? "later" : "open";
}

function gateState(ctx: Ctx, d: DidRow): string {
  if (d.ticket !== null && openGate(ctx, d.ticket)?.id === d.id) return "open";
  if (d.label === null) return "closed";
  const answer = one<{ text: string }>(
    ctx.db,
    `SELECT text FROM event WHERE ticket_id = ? AND kind = 'decision' AND source = 'human' AND text IN (?, ?)
     ORDER BY id DESC LIMIT 1`,
    d.ticket,
    `Yes: ${d.label}`,
    `No: ${d.label}`,
  );
  if (answer === undefined) return "dropped";
  return answer.text.startsWith("Yes: ") ? "yes" : "no";
}

function identity(ctx: Ctx, d: DidRow, state: string | null, title: string | null): Entity {
  const kind = KIND_OF[d.kind];
  const parent = kind === "ticket" ? null : d.ticket;
  return { did: didText(d.id), kind, key: keyOf(ctx, d), parent, state, title };
}

function stepPlace(ctx: Ctx, s: StepRow): string | null {
  return s.n === null ? null : `${s.n} of ${steps.stepTotal(ctx.db, s.ticket_id)}`;
}

function filled(value: string | null): string | null {
  return value === null || value === "" ? null : value;
}

function ticketEntity(ctx: Ctx, d: DidRow): Entity {
  const t = getTicket(ctx.db, d.ticket ?? "");
  const gate = openGate(ctx, t.id);
  return {
    ...identity(ctx, d, t.dir, t.title),
    summary: commands.has(t.status) ? t.status : null,
    gate: gate === null ? null : `${keyOf(ctx, gate)} ${t.gate}`,
    owner: filled(t.owner),
    repo: filled(t.repo),
    worktree: filled(t.worktree),
    branch: filled(t.branch),
    priority: filled(t.tracker_priority),
    updated: filled(t.updated),
    tracker: t.tracker_url,
    folder: ticketFolder(ctx.files, t.id),
    rev: d.rev,
  };
}

function rowEntity(ctx: Ctx, d: DidRow, full: boolean): Entity {
  if (d.kind === "ticket") return ticketEntity(ctx, d);
  if (d.kind === "gate") {
    const t = getTicket(ctx.db, d.ticket ?? "");
    const state = gateState(ctx, d);
    return { ...identity(ctx, d, state, state === "open" ? t.gate : d.label), rev: d.rev };
  }
  if (d.kind === "step") {
    const s = one<StepRow>(ctx.db, "SELECT * FROM step WHERE id = ?", d.row) as StepRow;
    return {
      ...identity(ctx, d, stepState(s), s.title),
      place: stepPlace(ctx, s),
      date: s.on_date,
      evidence: s.evidence,
      ...(full ? { added: s.created_at, started: s.started_at, done: s.done_at, dropped: s.dropped_at } : {}),
      description: full ? s.description : steps.firstLine(s.description),
      rev: d.rev,
    };
  }
  if (d.kind === "wait") {
    const w = one<WaitRow>(ctx.db, "SELECT * FROM wait WHERE id = ?", d.row) as WaitRow;
    return {
      ...identity(ctx, d, waitState(ctx, w), w.who),
      url: w.url,
      until: w.ping_after,
      ...(full
        ? { asked: w.asked_at, answered: w.dropped_at === null ? w.closed_at : null, dropped: w.dropped_at }
        : {}),
      rev: d.rev,
    };
  }
  if (d.kind === "draft") {
    const r = one<DraftRow>(ctx.db, "SELECT * FROM draft WHERE id = ?", d.row) as DraftRow;
    const comments = full
      ? commands.draftComments(ctx.db, r.id).map((c) => ({ path: c.path, line: c.line, body: c.body }))
      : [];
    return {
      ...identity(ctx, d, draftState(r), r.label),
      ...(d.ticket === null ? { parent: r.item } : {}),
      channel: r.channel,
      at: r.send_at,
      link: r.ticket_id === null ? null : r.item,
      verdict: r.verdict,
      internal: r.internal === 1 ? true : null,
      sent_at: r.posted_at,
      ...(full
        ? {
            text: r.body,
            comments: comments.length === 0 ? null : comments,
            sent: r.sent_text,
            ref: r.sent_ref,
            match: r.match_text,
            match_ref: r.match_ref,
          }
        : {}),
      rev: d.rev,
    };
  }
  if (d.kind === "note") {
    const r = one<{ title: string; body: string; kind: string; created_at: string | null }>(
      ctx.db,
      "SELECT title, body, kind, created_at FROM note WHERE id = ?",
      d.row,
    );
    return {
      ...identity(ctx, d, null, r?.title ?? null),
      added: r?.created_at ?? null,
      ...(full ? { text: r?.body ?? null } : {}),
      rev: d.rev,
    };
  }
  if (d.kind === "answer") {
    const e = one<EventRow>(ctx.db, "SELECT * FROM event WHERE id = ?", d.row) as EventRow;
    const [question = "", ...answer] = e.text.split("\n");
    return {
      did: didText(d.id),
      kind: "log",
      key: didText(d.id),
      parent: e.ticket_id,
      title: question,
      at: e.ts,
      type: "answer",
      text: answer.join("\n"),
      ref: e.ref,
    };
  }
  if (d.kind === "file") {
    const f = one<{ ticket_id: string; path: string; size: number; modified: string }>(
      ctx.db,
      "SELECT ticket_id, path, size, modified FROM file WHERE id = ?",
      d.row,
    );
    const path = f === undefined ? null : join(ticketFolder(ctx.files, f.ticket_id), f.path);
    const present = path !== null && exists(path);
    return {
      ...identity(ctx, d, present ? "present" : "gone", f?.path ?? null),
      path,
      size: f?.size ?? null,
      modified: f?.modified ?? null,
      rev: d.rev,
    };
  }
  const i = itemRow(ctx, d);
  return {
    ...identity(ctx, d, linkState(ctx, i), i.title ?? i.ref),
    ...(d.ticket === null ? { parent: null } : {}),
    type: i.kind,
    source: i.source,
    url: i.url,
    ref: i.ref,
    author: i.author,
    status: i.state,
    question: i.ask,
    answer: i.ask_answer,
    until: i.snoozed_until,
    ...(full ? { body: i.body, detail: i.detail } : {}),
    rev: d.rev,
  };
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

export function entity(ctx: Ctx, d: DidRow, full = false): Entity {
  return rowEntity(ctx, d, full);
}

function summary(e: Entity): Entity {
  const { did, kind, key, state, title } = e;
  return { did, kind, key, state, title };
}

const EXTRA: Partial<Record<Kind, string>> = { step: "date", wait: "url", draft: "channel", link: "url" };

function joined(parts: unknown[]): string {
  return parts
    .filter((p) => p !== null && p !== undefined && p !== "")
    .map(String)
    .join("  ");
}

export function rowLine(e: Entity): string {
  const field = EXTRA[e.kind as Kind];
  const extra = field === undefined || e[field] === e.key ? null : e[field];
  return cut(joined([e.did, e.key, e.state, extra, e.title]), MAX_LINE);
}

function logText(e: Entity): string {
  const text = String(e.text ?? "").replace(/\s*\n\s*/g, " ");
  return joined([e.at, e.ticket, e.kind === "log" ? null : e.kind, text, e.ref]);
}

function rowsText(name: string, rows: unknown, format: (e: Entity) => string): string[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return [`${name}:`, ...(rows as Entity[]).map((e) => `- ${format(e)}`)];
}

function pageText(data: Entity, field: string, format: (e: Entity) => string): string {
  const rows = (data[field] as Entity[]).map(format);
  const notes = [
    data.more ? `+${data.more} more: ${data.try}` : null,
    data.closed ? `+${data.closed} closed: ${data.closed_try}` : null,
  ].filter((n): n is string => n !== null);
  return [...(rows.length === 0 ? ["none"] : rows), ...notes].join("\n");
}

function childrenOf(ctx: Ctx, ticket: string, kind: DidKind): DidRow[] {
  if (kind === "step")
    return all<DidRow>(
      ctx.db,
      `SELECT did.* FROM step JOIN did ON did.kind = 'step' AND did.row = step.id AND did.gone_at IS NULL
       WHERE step.ticket_id = ? ORDER BY step.pos, step.id`,
      ticket,
    );
  return all<DidRow>(
    ctx.db,
    "SELECT * FROM did WHERE ticket = ? AND kind = ? AND gone_at IS NULL AND n IS NOT NULL ORDER BY n",
    ticket,
    kind,
  );
}

const CLOSED = ["done", "dropped", "sent", "answered", "gone", "yes", "no", "closed"];
const TICKET_PARTS: [string, DidKind][] = [
  ["steps", "step"],
  ["gates", "gate"],
  ["waits", "wait"],
  ["drafts", "draft"],
  ["notes", "note"],
  ["files", "file"],
  ["links", "item"],
];

function logLine(e: EventRow): Entity {
  return { at: e.ts, ticket: e.ticket_id, kind: e.kind, source: e.source, text: e.text, ref: e.ref };
}

function newestFiles(ctx: Ctx, ticket: string, files: Entity[]): Entity[] {
  if (files.length <= FILES_SHOWN) return files;
  const newest = new Set(
    listFiles(ctx.files, ticket)
      .sort((a, b) => b.modified.localeCompare(a.modified))
      .slice(0, FILES_SHOWN)
      .map((f) => f.path),
  );
  return files.filter((f) => newest.has(String(f.title)));
}

function ticketShow(ctx: Ctx, d: DidRow, full: boolean): Entity {
  const t = getTicket(ctx.db, d.ticket ?? "");
  reindex(ctx.db, ctx.files);
  const out: Entity = ticketEntity(ctx, d);
  const closed: string[] = [];
  for (const [name, kind] of TICKET_PARTS) {
    const list = childrenOf(ctx, t.id, kind).map((c) => summary(rowEntity(ctx, c, false)));
    const open = full ? list : list.filter((e) => !CLOSED.includes(String(e.state)));
    const shut = list.length - open.length;
    if (shut > 0) closed.push(`${shut} ${name} (docket ${KIND_OF[kind]} list ${t.id} --all)`);
    const shown = kind === "file" && !full ? newestFiles(ctx, t.id, open) : open;
    if (shown.length < open.length) closed.push(`${open.length - shown.length} more files (docket file list ${t.id})`);
    out[name] = shown.length === 0 ? null : shown;
  }
  out.closed = closed.length === 0 ? null : closed;
  const log = all<EventRow>(
    ctx.db,
    "SELECT * FROM event WHERE ticket_id = ? ORDER BY id DESC LIMIT ?",
    t.id,
    full ? LOG_FULL_PAGE : 5,
  );
  out.log = log.length === 0 ? null : log.map(logLine);
  return out;
}

function ticketText(data: Entity): string {
  const parts = new Set([...TICKET_PARTS.map(([name]) => name), "closed", "log"]);
  const head = Object.fromEntries(Object.entries(data).filter(([k]) => !parts.has(k)));
  return [
    yaml(head),
    ...TICKET_PARTS.flatMap(([name]) => rowsText(name, data[name], rowLine)),
    ...rowsText("closed", data.closed, String),
    ...rowsText("log", data.log, (e) => logText({ ...e, ticket: null })),
  ].join("\n");
}

function show(ctx: Ctx, d: DidRow, full = false): Entity {
  return d.kind === "ticket" ? ticketShow(ctx, d, full) : rowEntity(ctx, d, true);
}

function quoted(value: string): string {
  return /^[\w.:/#@-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function page(list: Entity[], call: EntityCall, kind: string, parent: string | null): Entity {
  const n = call.n ?? DEFAULT_PAGE;
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE) fail(`n is a count from 1 to ${MAX_PAGE}`);
  const offset = call.offset ?? 0;
  const shown = list.slice(offset, offset + n);
  const more = list.length - offset - shown.length;
  const all = call.all === true ? " --all" : "";
  const where = Object.entries(call.fields ?? {}).flatMap(([field, wanted]) =>
    field === "parent" ? [] : (wanted ?? "null").split("\u0000").map((w) => ` ${field} ${quoted(w)}`),
  );
  return {
    items: shown,
    total: list.length,
    more: more > 0 ? more : null,
    try:
      more > 0
        ? `docket ${kind} list${parent === null ? "" : ` ${parent}`}${where.join("")} -n ${n} --offset ${offset + n}${all}`
        : null,
  };
}

function matches(e: Entity, filters: Values): boolean {
  return Object.entries(filters).every(([field, wanted]) => {
    const values = wanted === null ? [null] : wanted.split("\u0000");
    const v = e[field];
    return values.some((w) => (w === null ? v === null || v === undefined : String(v ?? "") === w));
  });
}

function checkFilters(ctx: Ctx, kind: Kind, rows: Entity[], filters: Values): void {
  for (const [field, wanted] of Object.entries(filters)) {
    const first = rows[0];
    if (first !== undefined && !rows.some((e) => field in e))
      fail(`a ${kind} has no field ${field}`, { field, allowed: Object.keys(first) });
    const states = field === "state" && wanted !== null ? statesOf(ctx, kind) : null;
    if (states === null || wanted === null) continue;
    const bad = wanted.split("\u0000").find((w) => !states.includes(w));
    if (bad !== undefined) fail(`${bad} is not a ${kind} state`, { field, allowed: states });
  }
}

function isOpen(ctx: Ctx, kind: Kind, e: Entity): boolean {
  if (kind === "ticket") return ctx.config.openDirs.includes(String(e.state));
  return !CLOSED.includes(String(e.state));
}

function listTickets(ctx: Ctx): Entity[] {
  const dirs = ctx.config.taskDirs;
  const order = (t: Ticket) => {
    const i = dirs.indexOf(t.dir ?? "");
    return i === -1 ? dirs.length : i;
  };
  return all<Ticket>(ctx.db, "SELECT * FROM ticket")
    .sort(commands.byOrder)
    .sort((a, b) => order(a) - order(b))
    .map((t) => ticketDidRow(ctx, t.id, "ticket"))
    .filter((d): d is DidRow => d !== undefined)
    .map((d) => ticketEntity(ctx, d));
}

function unplacedLinks(ctx: Ctx): Entity[] {
  return all<DidRow>(
    ctx.db,
    "SELECT d.* FROM did d JOIN item i ON i.id = d.row WHERE d.kind = 'item' AND d.gone_at IS NULL AND i.ticket_id IS NULL ORDER BY i.changed_at DESC",
  ).map((d) => rowEntity(ctx, d, false));
}

function candidates(
  ctx: Ctx,
  kind: Exclude<Kind, "log">,
  given: string | null,
): { rows: Entity[]; parent: string | null } {
  if (kind === "ticket") {
    if (given !== null) fail("a ticket has no parent: docket ticket list [state <state>] [--all]");
    return { rows: listTickets(ctx), parent: null };
  }
  if (kind === "link" && given === null) return { rows: unplacedLinks(ctx), parent: null };
  if (given === null) fail(`give the ticket: docket ${kind} list FR-9`);
  const ticket = liveTicket(ctx, given);
  if (kind === "file") reindex(ctx.db, ctx.files);
  return { rows: childrenOf(ctx, ticket, DB_KIND[kind]).map((d) => rowEntity(ctx, d, false)), parent: ticket };
}

function list(ctx: Ctx, kind: Kind, call: EntityCall): Entity {
  const { parent: parentField, ...rest } = call.fields ?? {};
  const byField = !call.parent && typeof parentField === "string" && !parentField.includes("\u0000");
  const filters: Values = byField || parentField === undefined ? rest : { ...rest, parent: parentField };
  const given = byField ? (parentField as string) : (call.parent ?? null);
  if (kind === "log") return logList(ctx, { ...call, parent: given, fields: filters });
  const { rows, parent } = candidates(ctx, kind, given);
  checkFilters(ctx, kind, rows, filters);
  const matched = rows.filter((e) => matches(e, filters));
  const keepAll = call.all === true || filters.state !== undefined;
  const shown = keepAll ? matched : matched.filter((e) => isOpen(ctx, kind, e));
  const closed = matched.length - shown.length;
  return {
    ...page(shown, call, kind, parent),
    closed: closed > 0 ? closed : null,
    closed_try: closed > 0 ? `docket ${kind} list${parent === null ? "" : ` ${parent}`} --all` : null,
  };
}

export function sinceDay(ctx: Ctx, since: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(since)) return since;
  const days = /^(\d+)d$/.exec(since);
  if (days === null) return fail(`--since takes days like 7d or a date like 2026-12-01, not ${since}`);
  return today(new Date(ctx.now.getTime() - Number(days[1]) * 86_400_000), ctx.config.timezone);
}

function logList(ctx: Ctx, call: EntityCall): Entity {
  const filters = call.fields ?? {};
  const n = call.n ?? LOG_PAGE;
  const offset = call.offset ?? 0;
  const date = filters.date ?? null;
  const since = call.since === undefined ? null : sinceDay(ctx, call.since);
  const unknown = Object.keys(filters).filter((f) => f !== "date" && f !== "kind");
  if (unknown.length > 0) fail(`log list filters by date or kind, not ${unknown.join(", ")}`);
  if (!call.parent && date === null && since === null)
    fail("give a ticket or a day: docket log list FR-9, docket log list date 2026-12-04, docket log list --since 7d");
  const ticket = call.parent ? liveTicket(ctx, call.parent) : null;
  const where = [
    ...(ticket === null ? [] : ["ticket_id = ?"]),
    ...(date === null ? [] : ["substr(ts, 1, 10) = ?"]),
    ...(since === null ? [] : ["substr(ts, 1, 10) >= ?"]),
    ...(filters.kind === undefined ? [] : ["kind = ?"]),
  ];
  const args = [
    ...(ticket === null ? [] : [ticket]),
    ...(date === null ? [] : [date]),
    ...(since === null ? [] : [since]),
    ...(filters.kind === undefined || filters.kind === null ? [] : [filters.kind]),
  ];
  const lines = all<EventRow>(ctx.db, `SELECT * FROM event WHERE ${where.join(" AND ")} ORDER BY id DESC`, ...args).map(
    logLine,
  );
  const shown = lines.slice(offset, offset + n);
  const more = lines.length - offset - shown.length;
  const query = [
    ticket === null ? "" : ` ${ticket}`,
    date === null ? "" : ` date ${date}`,
    filters.kind ? ` kind ${filters.kind}` : "",
    since === null ? "" : ` --since ${since}`,
  ].join("");
  return {
    lines: shown,
    total: lines.length,
    more: more > 0 ? more : null,
    try: more > 0 ? `docket log list${query} -n ${n} --offset ${offset + n}` : null,
  };
}

function listText(kind: Kind, data: Entity): string {
  return kind === "log" ? pageText(data, "lines", logText) : pageText(data, "items", rowLine);
}

function rendered(call: EntityCall, data: Entity): string {
  if (call.full === true) return yaml(data);
  if (call.verb === "list" && isKind(call.kind)) return listText(call.kind, data);
  if (call.verb === "show" && data.kind === "ticket") return ticketText(data);
  return yaml(data);
}

function checkFields(kind: Kind, verb: "add" | "set", fields: Values, states: string[] | null): void {
  const spec = SPECS[kind];
  const allowed = spec[verb];
  for (const [field, value] of Object.entries(fields)) {
    if (field === "rev") continue;
    const type = allowed[field];
    if (type === undefined) {
      const names = Object.keys(allowed);
      fail(
        names.length === 0
          ? `a ${kind} has no fields to ${verb}`
          : `${field} is not a ${kind} field you can ${verb}; fields: ${names.join(", ")}`,
        { field, allowed: names },
      );
    }
    if (value === null) continue;
    if (field === "state" && states !== null && !states.includes(value))
      fail(`state "${value}" is not a ${kind} state`, { field, allowed: states });
    if (type === "bool" && !["true", "false"].includes(value))
      fail(`${field} is true or false, not ${value}`, { field, allowed: ["true", "false"] });
    if (type === "number" && !/^\d+$/.test(value)) fail(`${field} is a number, not ${value}`, { field });
    if (type === "json") {
      try {
        JSON.parse(value);
      } catch {
        fail(`${field} is JSON (give it with @file.json)`, { field });
      }
    }
  }
  if (verb === "add")
    for (const field of spec.required)
      if (fields[field] === undefined || fields[field] === null) fail(`a new ${kind} needs ${field}`, { field });
}

function checkRev(d: DidRow, fields: Values): void {
  const rev = fields.rev;
  if (rev === undefined || rev === null) return;
  if (Number(rev) !== d.rev) fail(`rev ${rev} is stale: the ${KIND_OF[d.kind]} is at rev ${d.rev}; read it again`);
}

function statesOf(ctx: Ctx, kind: Kind): string[] | null {
  return kind === "ticket" ? [...ctx.config.taskDirs, "unfiled"] : SPECS[kind].states;
}

function text(fields: Values, name: string): string | null {
  const v = fields[name];
  return v === undefined ? null : v;
}

function has(fields: Values, name: string): boolean {
  return fields[name] !== undefined;
}

function stepAfter(ctx: Ctx, ticket: string, value: string | null): number | null {
  if (value === null) return null;
  if (value.trim() === "0") return 0;
  const step = isDid(value)
    ? one<StepRow>(
        ctx.db,
        "SELECT step.* FROM did JOIN step ON step.id = did.row WHERE did.id = ? AND did.kind = 'step' AND did.gone_at IS NULL",
        Number(value.trim().slice(2)),
      )
    : one<StepRow>(ctx.db, "SELECT * FROM step WHERE ticket_id = ? AND n = ?", ticket, Number(value));
  if (step === undefined || step.ticket_id !== ticket || step.n === null)
    fail(`after ${value}: no open or done step ${value} on ${ticket}`);
  return step.n;
}

function setTicket(ctx: Ctx, d: DidRow, fields: Values): DidRow {
  let id = d.ticket ?? "";
  const plain: [string, string][] = [
    ["title", "title"],
    ["summary", "status"],
    ["owner", "owner"],
    ["repo", "repo"],
    ["worktree", "worktree"],
    ["branch", "branch"],
    ["priority", "priority"],
    ["updated", "updated"],
  ];
  for (const [field, column] of plain) {
    if (!has(fields, field)) continue;
    const value = text(fields, field) ?? "";
    if (field === "priority" && value !== "" && !PRIORITIES.some((p) => p.toLowerCase() === value.toLowerCase()))
      fail(`priority is one of ${PRIORITIES.join(", ")}`, { field, allowed: PRIORITIES });
    commands.set(ctx, id, column, value);
  }
  if (has(fields, "state")) commands.move(ctx, id, text(fields, "state") ?? "");
  if (has(fields, "after")) commands.order(ctx, id, ticketPlace(ctx, id, text(fields, "after")));
  if (has(fields, "id")) {
    const to = text(fields, "id") ?? "";
    commands.rename(ctx, id, to);
    id = to;
  }
  if (has(fields, "into")) {
    const into = liveTicket(ctx, text(fields, "into") ?? "");
    commands.mergeTicket(ctx, id, into);
    return ticketDidRow(ctx, into, "ticket") as DidRow;
  }
  return ticketDidRow(ctx, id, "ticket") as DidRow;
}

function ticketPlace(ctx: Ctx, id: string, after: string | null): number {
  if (after === null || after === "0") return 1;
  const t = getTicket(ctx.db, id);
  const anchor = getTicket(ctx.db, liveTicket(ctx, after));
  if (anchor.id === t.id) fail(`${id} cannot go after itself`);
  if (anchor.dir !== t.dir)
    fail(`${anchor.id} is in ${anchor.dir}, ${id} in ${t.dir}: after takes a ticket in the same folder`);
  const list = all<Ticket>(ctx.db, "SELECT * FROM ticket WHERE dir IS ? AND id != ?", t.dir, id).sort(commands.byOrder);
  return list.findIndex((x) => x.id === anchor.id) + 2;
}

function setStep(ctx: Ctx, d: DidRow, fields: Values): void {
  const s = one<StepRow>(ctx.db, "SELECT * FROM step WHERE id = ?", d.row) as StepRow;
  const n = didText(d.id);
  const edits = ["title", "after", "date", "description"].filter((f) => has(fields, f));
  if (edits.length > 0)
    steps.edit(
      ctx,
      s.ticket_id,
      n,
      text(fields, "title"),
      has(fields, "after") ? stepAfter(ctx, s.ticket_id, text(fields, "after")) : null,
      has(fields, "date") ? (text(fields, "date") ?? "") : null,
      has(fields, "description") ? (text(fields, "description") ?? "") : null,
    );
  const state = text(fields, "state");
  if (has(fields, "evidence") && state !== "done") fail("evidence goes with state done", { field: "evidence" });
  if (state === null) return;
  const now = stepState(s);
  if (state === now) return;
  if (state === "done") steps.done(ctx, s.ticket_id, n, text(fields, "evidence"));
  if (state === "dropped") steps.drop(ctx, s.ticket_id, n);
  if (state === "open" || state === "started") reopenStep(ctx, s, n);
  if (state === "started") steps.start(ctx, s.ticket_id, n);
}

function finishStep(ctx: Ctx, ticket: string, given: string, evidence: string | null): void {
  const d = resolveKey(ctx, isDid(given) ? given : `${ticket}#${given}`, "step");
  if (d.kind !== "step" || d.ticket !== ticket) fail(`no step ${given} on ${ticket}`, { field: "step" });
  steps.done(ctx, ticket, didText(d.id), evidence);
}

function reopenStep(ctx: Ctx, s: StepRow, did: string): void {
  for (let i = 0; i < 2; i++) {
    const now = one<StepRow>(ctx.db, "SELECT * FROM step WHERE id = ?", s.id) as StepRow;
    if (stepState(now) === "open") return;
    steps.reopen(ctx, s.ticket_id, did);
  }
}

function setGate(ctx: Ctx, d: DidRow, fields: Values, session: string | null): void {
  const state = text(fields, "state");
  const said = text(fields, "said");
  const answer = state === "yes" || state === "no" ? state : null;
  if (said !== null && answer === null) fail("said goes with state yes or no", { field: "said" });
  if (answer !== null && said === null)
    fail("a gate is the human's to answer: quote the words they typed", {
      try: `docket gate set ${keyOf(ctx, d)} state ${answer} said "<a whole sentence they typed>"`,
    });
  if (state === null || state === "open") return;
  if (openGate(ctx, d.ticket ?? "")?.id !== d.id) fail(`${keyOf(ctx, d)} is not the open gate`);
  if (answer !== null && said !== null) {
    commands.answerGateFromChat(ctx, d.ticket ?? "", answer, said, session);
    return;
  }
  commands.set(ctx, d.ticket ?? "", "gate", "");
}

function setWait(ctx: Ctx, d: DidRow, fields: Values): void {
  const w = one<WaitRow>(ctx.db, "SELECT * FROM wait WHERE id = ?", d.row) as WaitRow;
  const key = String(w.id);
  const state = text(fields, "state");
  const now = waitState(ctx, w);
  if (state === "open" && now !== "open") {
    if (now === "later") waits.remind(ctx, key, null);
    else waits.reopenWait(ctx, key);
  }
  if (state === "answered" && now !== "answered") {
    if (now === "dropped") waits.reopenWait(ctx, key);
    waits.closeWait(ctx, key);
  }
  if (state === "dropped" && now !== "dropped") {
    if (now === "answered") waits.reopenWait(ctx, key);
    waits.dropWait(ctx, key);
  }
  if (state === "later" || has(fields, "until")) {
    if (now === "answered" || now === "dropped") waits.reopenWait(ctx, key);
    waits.remind(ctx, key, text(fields, "until") ?? "1d");
  }
}

function draftOwner(r: DraftRow): string {
  return r.ticket_id ?? r.item ?? "";
}

function linkUrl(ctx: Ctx, value: string | null): string | null {
  if (value === null) return "";
  const d = resolveKey(ctx, value, "link");
  checkKind(ctx, d, "link", "show", value);
  const i = itemRow(ctx, d);
  return i.url ?? i.ref;
}

function setDraft(ctx: Ctx, d: DidRow, fields: Values): void {
  let r = one<DraftRow>(ctx.db, "SELECT * FROM draft WHERE id = ?", d.row) as DraftRow;
  const owner = draftOwner(r);
  const reread = () => {
    r = one<DraftRow>(ctx.db, "SELECT * FROM draft WHERE id = ?", d.row) as DraftRow;
  };
  if (has(fields, "label")) {
    commands.draftRename(ctx, owner, r.label, text(fields, "label") ?? "");
    reread();
  }
  const content = ["text", "channel", "link", "verdict", "comments", "internal"].filter((f) => has(fields, f));
  if (content.length > 0) {
    if (draftState(r) === "sent") fail(`draft "${r.label}" was sent; it stays as the record`);
    const sendAt = r.send_at;
    commands.draft(ctx, owner, r.label, text(fields, "text") ?? r.body, text(fields, "channel"), null, {
      ...(has(fields, "link") ? { item: linkUrl(ctx, text(fields, "link")) } : {}),
      ...(has(fields, "verdict") ? { verdict: text(fields, "verdict") ?? "" } : {}),
      ...(has(fields, "comments") ? { comments: JSON.parse(text(fields, "comments") ?? "[]") } : {}),
      ...(has(fields, "internal") ? { internal: text(fields, "internal") === "true" } : {}),
    });
    if (sendAt !== null && !has(fields, "at"))
      ctx.db.prepare("UPDATE draft SET send_at = ? WHERE id = ?").run(sendAt, r.id);
    reread();
  }
  if (has(fields, "at")) {
    const at = text(fields, "at");
    const send = at === null ? null : sendTime(ctx.now, at, ctx.config.timezone, ctx.config.laterHour, "at");
    commands.draftSendAt(ctx, owner, r.label, send);
  }
  if (has(fields, "match") || has(fields, "match_ref")) {
    const match = text(fields, "match");
    const ref = text(fields, "match_ref");
    if (match === null || ref === null) fail("a proposed match needs match and match_ref together");
    commands.match(ctx, owner, r.label, match, ref);
  }
  const state = text(fields, "state");
  const now = draftState(r);
  if ((has(fields, "sent") || has(fields, "ref")) && state !== "sent" && now !== "sent")
    fail("sent and ref go with state sent", { field: has(fields, "sent") ? "sent" : "ref" });
  if (state === "sent" || (now === "sent" && (has(fields, "sent") || has(fields, "ref")))) {
    if (now === "dropped") commands.draftRestore(ctx, owner, r.label);
    commands.posted(ctx, owner, r.label, {
      at: null,
      channel: null,
      answer: null,
      sentText: text(fields, "sent"),
      sentRef: text(fields, "ref"),
    });
  }
  if (state === "dropped" && now !== "dropped") {
    if (now === "sent") fail(`draft "${r.label}" was sent; it stays as the record`);
    commands.draftDrop(ctx, owner, r.label);
  }
  if (state === "open" && now !== "open") {
    if (now === "dropped") commands.draftRestore(ctx, owner, r.label);
    else commands.unposted(ctx, owner, r.label);
  }
}

function setNote(ctx: Ctx, d: DidRow, fields: Values): void {
  const r = one<{ ticket_id: string; title: string; kind: string }>(
    ctx.db,
    "SELECT ticket_id, title, kind FROM note WHERE id = ?",
    d.row,
  );
  if (r === undefined) fail(`${keyOf(ctx, d)} is gone`);
  let title = r.title;
  if (has(fields, "title")) {
    commands.noteRename(ctx, r.ticket_id, title, text(fields, "title") ?? "");
    title = text(fields, "title") ?? "";
  }
  if (has(fields, "text")) commands.note(ctx, r.ticket_id, title, text(fields, "text") ?? "", r.kind);
}

function setLink(ctx: Ctx, d: DidRow, fields: Values): DidRow {
  const i = itemRow(ctx, d);
  const key = String(i.id);
  if (has(fields, "parent")) {
    const parent = text(fields, "parent");
    if (parent === null) items.detach(ctx, key);
    else items.attach(ctx, key, liveTicket(ctx, parent));
  }
  if (has(fields, "question")) items.ask(ctx, key, text(fields, "question") ?? "");
  if (has(fields, "needs_me")) items.judged(ctx, key, text(fields, "needs_me") === "true");
  const handled = (s: string | null) => (s === "handled" ? "done" : s);
  const state = handled(text(fields, "state"));
  const now = handled(linkState(ctx, i));
  if (state !== null && state !== now && now !== "open") {
    if (now === "dropped") items.unignore(ctx, key);
    else items.reopen(ctx, key);
  }
  if (state === "done") items.close(ctx, [key]);
  if (state === "dropped" && now !== "dropped") items.ignore(ctx, key);
  if (state === "later" || has(fields, "until")) items.snooze(ctx, key, text(fields, "until") ?? "1d");
  return didRow(ctx.db, d.id) as DidRow;
}

function nextStep(ctx: Ctx, ticket: string): Entity | null {
  const open = steps.listSteps(ctx.db, ticket).find((s) => s.done_at === null && s.dropped_at === null);
  if (open === undefined) return null;
  const d = one<DidRow>(ctx.db, "SELECT * FROM did WHERE kind = 'step' AND row = ? AND gone_at IS NULL", open.id);
  return d === undefined ? null : summary(rowEntity(ctx, d, false));
}

function set(ctx: Ctx, kind: Kind, d: DidRow, fields: Values, hooks: Hooks | null, session: string | null): Entity {
  checkFields(kind, "set", fields, statesOf(ctx, kind));
  checkRev(d, fields);
  const changes = Object.keys(fields).filter((f) => f !== "rev");
  if (changes.length === 0) fail(`give at least one field to set: ${Object.keys(SPECS[kind].set).join(", ")}`);
  if (kind === "ticket" && has(fields, "into")) {
    commands.checkMerge(ctx, d.ticket ?? "", liveTicket(ctx, text(fields, "into") ?? ""));
    hooks?.backupBefore("merge");
  }
  const after = transaction(ctx.db, () => {
    if (kind === "ticket") return setTicket(ctx, d, fields);
    if (kind === "step") setStep(ctx, d, fields);
    if (kind === "gate") setGate(ctx, d, fields, session);
    if (kind === "wait") setWait(ctx, d, fields);
    if (kind === "draft") setDraft(ctx, d, fields);
    if (kind === "note") setNote(ctx, d, fields);
    if (kind === "link") return setLink(ctx, d, fields);
    return didRow(ctx.db, d.id) as DidRow;
  });
  const result = show(ctx, after);
  const closed = kind === "step" && (fields.state === "done" || fields.state === "dropped");
  return closed ? { ...result, next: nextStep(ctx, d.ticket ?? "") } : result;
}

function didFor(ctx: Ctx, kind: DidKind, row: number): DidRow {
  return one<DidRow>(ctx.db, "SELECT * FROM did WHERE kind = ? AND row = ? AND gone_at IS NULL", kind, row) as DidRow;
}

function add(ctx: Ctx, kind: Kind, call: EntityCall, stdin: string | null): Entity {
  const fields = call.fields ?? {};
  if (kind === "link") {
    if (stdin === null) fail("links come from sources: docket link add - with one JSON object per line on stdin");
    return items.put(ctx, stdin).json as Entity;
  }
  checkFields(kind, "add", fields, statesOf(ctx, kind));
  if (kind === "ticket") {
    if (call.parent) fail('a ticket has no parent: docket ticket add id KN-44 title "..."');
    const id = text(fields, "id") ?? "";
    transaction(ctx.db, () =>
      commands.ticketNew(ctx, id, text(fields, "title") ?? "", text(fields, "state") ?? "todo"),
    );
    return show(ctx, ticketDidRow(ctx, id, "ticket") as DidRow);
  }
  if (!call.parent) fail(`give the ticket: docket ${kind} add FR-9 ...`);
  if (kind === "draft") return addDraft(ctx, call.parent, fields);
  const ticket = liveTicket(ctx, call.parent);
  if (kind === "log") {
    const r = transaction(ctx.db, () => {
      const step = text(fields, "step");
      if (step !== null) finishStep(ctx, ticket, step, text(fields, "ref"));
      return commands.log(ctx, ticket, text(fields, "text") ?? "", {
        kind: text(fields, "kind") ?? "log",
        source: "agent",
        ref: text(fields, "ref"),
        question: text(fields, "question"),
      });
    });
    const e = one<EventRow>(ctx.db, "SELECT * FROM event WHERE id = ?", (r.json as { id: number }).id) as EventRow;
    return logLine(e);
  }
  const made = transaction(ctx.db, (): DidRow => {
    if (kind === "step") {
      steps.add(
        ctx,
        ticket,
        text(fields, "title") ?? "",
        stepAfter(ctx, ticket, text(fields, "after")),
        text(fields, "date"),
        text(fields, "description"),
      );
      const s = one<{ id: number }>(ctx.db, "SELECT id FROM step WHERE ticket_id = ? ORDER BY id DESC LIMIT 1", ticket);
      return didFor(ctx, "step", s?.id ?? 0);
    }
    if (kind === "gate") {
      if (openGate(ctx, ticket) !== null)
        fail(`${ticket} already has an open gate`, { try: `docket gate set ${ticket} state dropped` });
      const question = text(fields, "question") ?? "";
      if (!commands.asks(question)) fail('a gate is a yes/no question: end it with "?"', { field: "question" });
      commands.set(ctx, ticket, "gate", question);
      return openGate(ctx, ticket) as DidRow;
    }
    if (kind === "wait") {
      const r = waits.wait(ctx, ticket, text(fields, "who") ?? "", text(fields, "url") ?? "", text(fields, "until"));
      return didFor(ctx, "wait", (r.json as { id: number }).id);
    }
    if (kind === "note") {
      const title = text(fields, "title") ?? "";
      if (one(ctx.db, "SELECT 1 FROM note WHERE ticket_id = ? AND title = ?", ticket, title))
        fail(`${ticket} already has a note "${title}"`, { try: `docket note list ${ticket}` });
      commands.note(ctx, ticket, title, text(fields, "text") ?? "", "detail");
      const n = one<{ id: number }>(ctx.db, "SELECT id FROM note WHERE ticket_id = ? AND title = ?", ticket, title);
      return didFor(ctx, "note", n?.id ?? 0);
    }
    return fail(`a ${kind} is not added by hand`);
  });
  const named = kind === "step" && text(fields, "date") === null ? namedDate(text(fields, "title") ?? "") : null;
  if (named === null) return show(ctx, made);
  return { ...show(ctx, made), hint: `the title names ${named}: docket step set ${didText(made.id)} date ${named}` };
}

function addDraft(ctx: Ctx, parent: string, fields: Values): Entity {
  const target = resolveKey(ctx, parent, "item");
  if (target.kind !== "ticket" && target.kind !== "item")
    fail(`a draft goes on a ticket or a link, and ${parent} is a ${KIND_OF[target.kind]}`);
  const owner =
    target.kind === "ticket" ? (target.ticket ?? "") : (itemRow(ctx, target).url ?? itemRow(ctx, target).ref);
  const label = text(fields, "label") ?? "";
  const existing = commands.findDraftRow(ctx, owner, label);
  if (existing !== undefined)
    fail(`${parent} already has a draft "${label}"`, {
      try: `docket draft set ${keyOf(ctx, didFor(ctx, "draft", existing.id))} text @file`,
    });
  const made = transaction(ctx.db, () => {
    commands.draft(ctx, owner, label, text(fields, "text") ?? "", text(fields, "channel"), text(fields, "at"), {
      ...(has(fields, "link") ? { item: linkUrl(ctx, text(fields, "link")) } : {}),
      ...(has(fields, "verdict") ? { verdict: text(fields, "verdict") } : {}),
      ...(has(fields, "comments") ? { comments: JSON.parse(text(fields, "comments") ?? "[]") } : {}),
      ...(has(fields, "internal") ? { internal: text(fields, "internal") === "true" } : {}),
    });
    const r = commands.findDraftRow(ctx, owner, label) as DraftRow;
    return didFor(ctx, "draft", r.id);
  });
  return show(ctx, made);
}

function checkEmpty(ctx: Ctx, d: DidRow): void {
  const id = d.ticket ?? "";
  const held = all<DidRow>(
    ctx.db,
    "SELECT * FROM did WHERE ticket = ? AND kind <> 'ticket' AND gone_at IS NULL",
    id,
  ).filter((c) => c.kind !== "gate" || gateState(ctx, c) !== "dropped");
  const events = one<{ n: number }>(ctx.db, "SELECT count(*) AS n FROM event WHERE ticket_id = ?", id)?.n ?? 0;
  if (held.length > 0 || events > 0)
    fail(`${id} holds ${held.length} entities and ${events} log lines; only an empty ticket is removed`, {
      try: `docket ticket set ${id} state done`,
    });
}

function remove(ctx: Ctx, kind: Kind, d: DidRow, fields: Values, hooks: Hooks | null): Entity {
  checkRev(d, fields);
  const before = { ...show(ctx, d), state: "removed" };
  if (kind === "ticket") {
    checkEmpty(ctx, d);
    hooks?.backupBefore("delete");
  }
  transaction(ctx.db, () => {
    if (kind === "ticket") {
      commands.deleteTicket(ctx, d.ticket ?? "");
      return;
    }
    if (kind === "step") {
      ctx.db.prepare("DELETE FROM step WHERE id = ?").run(d.row);
      numberSteps(ctx.db, d.ticket ?? "");
      return;
    }
    if (kind === "gate") {
      if (openGate(ctx, d.ticket ?? "")?.id !== d.id) fail(`${keyOf(ctx, d)} is closed; it stays as the record`);
      commands.set(ctx, d.ticket ?? "", "gate", "");
      return;
    }
    if (kind === "wait") {
      const w = one<WaitRow>(ctx.db, "SELECT * FROM wait WHERE id = ?", d.row) as WaitRow;
      if (w.closed_at !== null) fail(`${keyOf(ctx, d)} is ${waitState(ctx, w)}; it stays as the record`);
      ctx.db.prepare("DELETE FROM wait WHERE id = ?").run(w.id);
      return;
    }
    if (kind === "draft") {
      const r = one<DraftRow>(ctx.db, "SELECT * FROM draft WHERE id = ?", d.row) as DraftRow;
      if (draftState(r) === "sent") fail(`draft "${r.label}" was sent; it stays as the record`);
      commands.draftRemove(ctx, draftOwner(r), r.label);
      return;
    }
    if (kind === "note") {
      const r = one<{ ticket_id: string; title: string }>(
        ctx.db,
        "SELECT ticket_id, title FROM note WHERE id = ?",
        d.row,
      );
      commands.noteRemove(ctx, r?.ticket_id ?? "", r?.title ?? "");
      return;
    }
    fail(`a ${kind} is not removed`);
  });
  return before;
}

function withCost(ctx: Ctx, d: DidRow, data: Entity): Entity {
  const sum = d.kind === "ticket" ? ticketSum(ctx.db, d.ticket ?? "") : itemSum(ctx.db, d.id);
  return sum === null ? data : { ...data, cost: pair(sum, ", ") };
}

function addedLink(ctx: Ctx, stdin: string | null): DidRow | undefined {
  const lines = (stdin ?? "").trim().split("\n");
  if (lines.length !== 1) return undefined;
  const { ref, url } = JSON.parse(lines[0] ?? "") as { ref?: string; url?: string };
  return linkDid(ctx, ref ?? url ?? "");
}

function planned(call: EntityCall): boolean {
  if (call.verb === "add") return call.kind !== "draft" && call.kind !== "note";
  return call.kind === "step" && call.fields?.state === "started";
}

function worked(ctx: Ctx, call: EntityCall, data: Entity, stdin: string | null): DidRow | undefined {
  if (call.kind === "link" && call.verb === "add") return addedLink(ctx, stdin);
  const step = call.kind === "log" ? (call.fields?.step ?? null) : null;
  if (step !== null) return resolveKey(ctx, isDid(step) ? step : `${data.ticket}#${step}`, "step");
  const ticket = (data.kind === "ticket" ? data.key : (data.parent ?? data.ticket)) as string | null | undefined;
  if (planned(call) || call.verb === "remove" || call.kind === "log") return ticketDidRow(ctx, ticket ?? "", "ticket");
  return didRow(ctx.db, Number(String(data.did).slice(2)));
}

export function run(ctx: Ctx, call: EntityCall, hooks: Hooks | null = null, stdin: string | null = null): Result {
  const data = dispatch(ctx, call, hooks, stdin);
  if (call.session !== undefined && ["add", "set", "remove"].includes(call.verb)) {
    const d = worked(ctx, call, data, stdin);
    if (d !== undefined) mark(ctx, call.session, d.id);
  }
  if (call.session !== undefined && call.kind === "ticket" && call.verb === "show")
    markRead(ctx, call.session, Number(String(data.did).slice(2)));
  return { text: rendered(call, data), json: data };
}

function dispatch(ctx: Ctx, call: EntityCall, hooks: Hooks | null, stdin: string | null): Entity {
  const { kind, verb } = call;
  if (!isKind(kind)) fail(`no kind ${kind}: ${KINDS.join(", ")}`, { allowed: [...KINDS] });
  const spec = SPECS[kind];
  if (!(spec.verbs as string[]).includes(verb))
    fail(`a ${kind} takes ${spec.verbs.join(", ")}, not ${verb}`, { allowed: spec.verbs });
  if (verb === "list") return list(ctx, kind, call);
  if (verb === "add") return add(ctx, kind, call, stdin);
  const key = call.key ?? "";
  const d = resolveKey(ctx, key, kind);
  checkKind(ctx, d, kind, verb, key);
  if (verb === "show") return withCost(ctx, d, show(ctx, d, call.full === true));
  if (verb === "set") return set(ctx, kind, d, call.fields ?? {}, hooks, call.session ?? null);
  return remove(ctx, kind, d, call.fields ?? {}, hooks);
}

export function itemShow(ctx: Ctx, key: string, full = false): Result {
  const d = resolveKey(ctx, key, "item");
  const data = withCost(ctx, d, show(ctx, d, full));
  return { text: rendered({ kind: "item", verb: "show", full }, data), json: data };
}

function plateText(data: Entity): string {
  const head = Object.fromEntries(Object.entries(data).filter(([k]) => k !== "groups" && k !== "items"));
  const line = (e: Entity) => cut(joined([e.did, e.key, e.new === true ? "new" : null, e.note]), MAX_LINE);
  const groups = (data.groups ?? []) as { label: string; items: Entity[] }[];
  return [
    yaml(head),
    ...groups.flatMap((g) => rowsText(g.label, g.items, line)),
    ...rowsText("items", data.items, line),
  ].join("\n");
}

function findText(data: Entity): string {
  const line = (e: Entity) =>
    e.kind === "log"
      ? joined(["log", e.ticket, e.at, e.match])
      : cut(joined([rowLine(e), e.match === e.title || e.match === "key" ? null : `· ${e.match}`]), MAX_LINE);
  const rows = (data.items as Entity[]).map(line);
  return rows.length === 0 ? "none" : rows.join("\n");
}

export function itemList(ctx: Ctx, level: Level | null, agent: string | null, full = false): Result {
  const r = plate(ctx, { ...(level === null ? {} : { level }), ...(agent === null ? {} : { agent }) });
  const j = r.json as {
    at: string;
    need: number;
    groups?: { key: string; label: string; rows: { id: string; text: string; fresh?: boolean }[] }[];
    rows?: { id: string; text: string; group?: string }[];
    more?: number;
    also?: string[];
    from_you?: EventRow[];
    first_look?: boolean;
  };
  const row = (p: { id: string; text: string; fresh?: boolean }): Entity => {
    const d = isDid(p.id) ? didRow(ctx.db, Number(p.id.slice(2))) : undefined;
    const base = d === undefined || d.gone_at !== null ? { did: p.id } : summary(rowEntity(ctx, d, false));
    return { ...base, note: p.text, new: p.fresh === true ? true : null };
  };
  const data: Entity = {
    at: j.at,
    need_you: j.need,
    first_look: j.first_look === true ? true : null,
    from_you:
      (j.from_you ?? []).length === 0
        ? null
        : (j.from_you ?? []).map((e) => (e.ticket_id === null ? e.text : `${e.ticket_id} ${e.text}`)),
    groups:
      j.groups === undefined ? null : j.groups.map((g) => ({ group: g.key, label: g.label, items: g.rows.map(row) })),
    items: j.rows === undefined ? null : j.rows.map(row),
    more: j.more === undefined || j.more === 0 ? null : j.more,
    also: j.also === undefined || j.also.length === 0 ? null : j.also,
  };
  return { text: full ? yaml(data) : plateText(data), json: data };
}

export function itemFind(ctx: Ctx, words: string, ticket: string | null, n: number, full = false): Result {
  const q = words.trim();
  if (q === "") fail("give words to find");
  const scope = ticket === null ? null : liveTicket(ctx, ticket);
  const hits = findHits(ctx, q, scope).slice(0, n);
  const data: Entity = { items: hits, total: hits.length };
  return { text: full ? yaml(data) : findText(data), json: data };
}

const FIND_IN: { kind: DidKind; table: string; columns: string[]; title: string; body: string }[] = [
  { kind: "ticket", table: "ticket", columns: ["id", "title", "status"], title: "title", body: "title" },
  { kind: "step", table: "step", columns: ["title", "description"], title: "title", body: "title" },
  { kind: "draft", table: "draft", columns: ["label", "body", "sent_text"], title: "label", body: "body" },
  { kind: "note", table: "note", columns: ["title", "body"], title: "title", body: "body" },
  { kind: "wait", table: "wait", columns: ["who", "url"], title: "who", body: "who" },
  { kind: "file", table: "file", columns: ["path", "body"], title: "path", body: "body" },
  { kind: "item", table: "item", columns: ["title", "ref", "url", "body"], title: "title", body: "title" },
];
const FIND_LOGS = 50;

export function findTerms(q: string): string[] {
  return [...q.matchAll(/"([^"]+)"|(\S+)/g)].map((m) => (m[1] ?? m[2] ?? "").trim()).filter((t) => t !== "");
}

function hasTerms(columns: string[], count: number): string {
  return Array.from(
    { length: count },
    (_, i) => `(${columns.map((c) => `${c} LIKE ?${i + 1} ESCAPE '\\'`).join(" OR ")})`,
  ).join(" AND ");
}

function findHits(ctx: Ctx, q: string, ticket: string | null): Entity[] {
  reindex(ctx.db, ctx.files);
  const terms = findTerms(q);
  const likes = terms.map((t) => `%${t.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
  const inTicket = (id: string | null) => ticket === null || id === ticket;
  const seen = new Set<number>();
  const entry = (d: DidRow | undefined, match: string | null): Entity[] => {
    if (d === undefined || d.gone_at !== null || seen.has(d.id)) return [];
    seen.add(d.id);
    return [{ ...summary(rowEntity(ctx, d, false)), match }];
  };
  const exact = (() => {
    try {
      return resolveKey(ctx, q, "item");
    } catch {
      return undefined;
    }
  })();
  const first = exact !== undefined && inTicket(exact.ticket) ? entry(exact, "key") : [];
  const titled: Entity[] = [];
  const rest: Entity[] = [];
  const add = (d: DidRow | undefined, title: string, match: string) => {
    const lower = title.toLowerCase();
    (terms.every((t) => lower.includes(t.toLowerCase())) ? titled : rest).push(...entry(d, match));
  };
  for (const f of FIND_IN) {
    const parent = f.kind === "ticket" ? "id AS ticket_id" : "ticket_id";
    const rows = all<Record<string, unknown> & { id: number | string; ticket_id: string | null }>(
      ctx.db,
      `SELECT *, ${parent} FROM ${f.table} WHERE ${hasTerms(f.columns, terms.length)} ORDER BY rowid DESC`,
      ...likes,
    );
    for (const r of rows) {
      if (!inTicket(r.ticket_id)) continue;
      const title = String(r[f.title] ?? r.ref ?? "");
      const body = String(r[f.body] ?? "");
      add(didRowFor(ctx, f.kind, r), title, f.body === f.title ? title : snippet(body === "" ? title : body, terms));
    }
  }
  for (const g of all<DidRow>(
    ctx.db,
    `SELECT * FROM did WHERE kind = 'gate' AND ${hasTerms(["label"], terms.length)} ORDER BY id DESC`,
    ...likes,
  ))
    if (inTicket(g.ticket)) add(g, g.label ?? "", g.label ?? "");
  const logs = all<EventRow>(
    ctx.db,
    `SELECT * FROM event WHERE ${hasTerms(["text"], terms.length)}${ticket === null ? "" : ` AND ticket_id = ?${terms.length + 1}`}
     ORDER BY id DESC LIMIT ${FIND_LOGS}`,
    ...likes,
    ...(ticket === null ? [] : [ticket]),
  ).map((e): Entity => ({ kind: "log", ticket: e.ticket_id, at: e.ts, match: snippet(e.text, terms) }));
  return [...first, ...titled, ...rest, ...logs];
}

function didRowFor(ctx: Ctx, kind: DidKind, r: { id: number | string }): DidRow | undefined {
  if (kind === "ticket") return ticketDidRow(ctx, String(r.id), "ticket");
  return one<DidRow>(ctx.db, "SELECT * FROM did WHERE kind = ? AND row = ? AND gone_at IS NULL", kind, Number(r.id));
}

function snippet(text: string, terms: string[]): string {
  const flat = text.replace(/\s+/g, " ");
  const lower = flat.toLowerCase();
  const found = terms.map((t) => ({ at: lower.indexOf(t.toLowerCase()), length: t.length })).filter((f) => f.at !== -1);
  const f = found.sort((a, b) => a.at - b.at)[0];
  if (f === undefined) return flat.slice(0, 120);
  const start = Math.max(0, f.at - 50);
  const end = f.at + f.length + 70;
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}
