import type { Ctx, Result } from "./commands.ts";
import * as commands from "./commands.ts";
import { asks } from "./commands.ts";
import {
  all,
  type DraftRow,
  draftOwner,
  type EventRow,
  getTicket,
  type ItemRow,
  type NoteRow,
  one,
  type StepRow,
  type WaitRow,
} from "./db.ts";
import { type DidRow, dids, didText, findDid, goneError, isDid, ticketDid } from "./did.ts";
import * as items from "./items.ts";
import { findItem } from "./items.ts";
import { rowLine, shown } from "./plate.ts";
import * as steps from "./steps.ts";
import { DocketError, nowIso, nowTs } from "./util.ts";
import * as waits from "./waits.ts";

export type Row =
  | { kind: "item"; item: ItemRow }
  | { kind: "wait"; wait: WaitRow }
  | { kind: "gate"; ticket: string }
  | { kind: "step"; ticket: string; n: number }
  | { kind: "draft"; draft: DraftRow }
  | { kind: "ticket"; ticket: string };

const ITEM = /^(?:item\s+#?|#)(.+)$/i;
const WAIT = /^wait\s+#?(\d+)$/i;
const GATE = /^gate\s+(\S+)$/i;
const STEP = /^(\S+)#(\d+)$/;
const IDS = "d#2047 as plate shows it, an item's url or owner/repo#12, or a ticket id";
const MAX_TEXT = 120;
const ACTION_KINDS = "items, waits, drafts, steps and gates";

function ticketId(ctx: Ctx, id: string): string | null {
  return one<{ id: string }>(ctx.db, "SELECT id FROM ticket WHERE id = ? COLLATE NOCASE", id)?.id ?? null;
}

function gateRow(ctx: Ctx, d: DidRow): Row {
  const t = getTicket(ctx.db, d.ticket ?? "");
  const open = asks(t.gate) ? ticketDid(ctx.db, "gate", t.id) : null;
  if (open === d.id) return { kind: "gate", ticket: t.id };
  const now = open === null ? `${t.id} has no open gate` : `the open gate is ${didText(open)}`;
  throw new DocketError(`${didText(d.id)} was a gate on ${t.id} that has been answered or replaced: ${now}`);
}

function fromDid(ctx: Ctx, d: DidRow): Row {
  if (d.gone_at !== null) throw goneError(ctx.db, d);
  const id = d.row ?? 0;
  if (d.kind === "ticket") return { kind: "ticket", ticket: d.ticket ?? "" };
  if (d.kind === "gate") return gateRow(ctx, d);
  if (d.kind === "item") return { kind: "item", item: findItem(ctx.db, String(id)) };
  if (d.kind === "wait")
    return { kind: "wait", wait: one<WaitRow>(ctx.db, "SELECT * FROM wait WHERE id = ?", id) as WaitRow };
  if (d.kind === "draft")
    return { kind: "draft", draft: one<DraftRow>(ctx.db, "SELECT * FROM draft WHERE id = ?", id) as DraftRow };
  if (d.kind === "step") {
    const s = one<StepRow>(ctx.db, "SELECT * FROM step WHERE id = ?", id) as StepRow;
    return { kind: "step", ticket: s.ticket_id, n: s.n };
  }
  throw new DocketError(`${didText(d.id)} is a ${d.kind}; row actions take ${ACTION_KINDS}`);
}

function oldForm(ctx: Ctx, id: string): Row | null {
  const wait = WAIT.exec(id);
  if (wait) {
    const w = one<WaitRow>(ctx.db, "SELECT * FROM wait WHERE id = ?", Number(wait[1]));
    if (w === undefined) throw new DocketError(`no wait ${wait[1]} (plate lists open rows by d#)`);
    return { kind: "wait", wait: w };
  }
  const gate = GATE.exec(id);
  if (gate) {
    const t = getTicket(ctx.db, gate[1] as string);
    if (!asks(t.gate)) throw new DocketError(`${t.id} has no open gate`);
    return { kind: "gate", ticket: t.id };
  }
  const step = STEP.exec(id);
  const stepTicket = step === null ? null : ticketId(ctx, step[1] as string);
  if (step && stepTicket !== null) {
    steps.getStep(ctx, stepTicket, Number(step[2]));
    return { kind: "step", ticket: stepTicket, n: Number(step[2]) };
  }
  const draft = one<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE ticket_id || '/' || label = ?1 OR (ticket_id IS NULL AND item || '/' || label = ?1)",
    id,
  );
  return draft === undefined ? null : { kind: "draft", draft };
}

export function parseRow(ctx: Ctx, raw: string): Row {
  const id = raw.trim();
  if (isDid(id)) return fromDid(ctx, findDid(ctx.db, id));
  const item = ITEM.exec(id);
  if (item) return { kind: "item", item: findItem(ctx.db, (item[1] as string).trim()) };
  const old = oldForm(ctx, id);
  if (old !== null) throw new DocketError(`${id} is an old row id; use the d#: ${describeRow(ctx, old)}`);
  const ticket = ticketId(ctx, id);
  if (ticket !== null) return { kind: "ticket", ticket };
  const byRef = items.itemByRef(ctx.db, id) ?? items.itemByGithubRef(ctx.db, id);
  if (byRef !== undefined) return { kind: "item", item: byRef };
  throw new DocketError(`no row ${id}: ids look like ${IDS}`);
}

function itemState(ctx: Ctx, i: ItemRow): string {
  if (i.ignored !== null) return "dropped";
  if (i.closed_at !== null) return "done";
  if (i.snoozed_until !== null && i.snoozed_until > nowIso(ctx.now)) return `until ${shown(ctx, i.snoozed_until)}`;
  return "open";
}

function waitState(ctx: Ctx, w: WaitRow): string {
  if (w.dropped_at !== null) return "dropped";
  if (w.closed_at !== null) return "answered";
  if (w.ping_after !== null && w.ping_after > nowIso(ctx.now)) return `ping ${shown(ctx, w.ping_after)}`;
  return w.ping_after === null ? "open" : "ping now";
}

function draftState(ctx: Ctx, d: DraftRow): string {
  if (d.status === "dropped") return "dropped";
  if (d.status !== "draft") return d.sent_text === null ? `${d.status}, wording pending` : d.status;
  if (d.send_at !== null && d.send_at > nowIso(ctx.now)) return `send ${shown(ctx, d.send_at)}`;
  return "not sent";
}

export function rowDidText(ctx: Ctx, row: Row): string {
  const d = dids(ctx.db);
  if (row.kind === "item") return d.row("item", row.item.id);
  if (row.kind === "wait") return d.row("wait", row.wait.id);
  if (row.kind === "draft") return d.row("draft", row.draft.id);
  if (row.kind === "step") return d.row("step", steps.getStep(ctx, row.ticket, row.n).id);
  return d.ticket(row.kind, row.ticket);
}

export function describeRow(ctx: Ctx, row: Row): string {
  const id = rowDidText(ctx, row);
  if (row.kind === "item") {
    const i = row.item;
    const text = `${items.itemLabel(i, MAX_TEXT)} · ${itemState(ctx, i)}`;
    return rowLine({ id, ticket: i.ticket_id, text });
  }
  if (row.kind === "wait") {
    const w = row.wait;
    return rowLine({ id, ticket: w.ticket_id, text: `${w.who} · ${waitState(ctx, w)}` });
  }
  if (row.kind === "draft") {
    const d = row.draft;
    return rowLine({ id, ticket: d.ticket_id, text: `"${d.label}" · ${draftState(ctx, d)}` });
  }
  if (row.kind === "step") {
    const s = steps.getStep(ctx, row.ticket, row.n);
    return rowLine({
      id,
      ticket: s.ticket_id,
      text: `${s.title}${s.on_date === null ? "" : ` · on ${s.on_date}`} · ${steps.stepState(s)}`,
    });
  }
  const t = getTicket(ctx.db, row.ticket);
  if (row.kind === "gate") return rowLine({ id, ticket: t.id, text: asks(t.gate) ? t.gate : "no open gate" });
  return rowLine({ id, ticket: t.id, text: `${t.title ?? ""} · ${t.dir ?? ""}` });
}

function answer(ctx: Ctx, raw: string, said: string): Result {
  const row = parseRow(ctx, raw);
  const line = describeRow(ctx, row);
  return { text: said === "" ? line : `${said}\n${line}`, json: { row: rowDidText(ctx, row), line } };
}

const GATE_FIX = 'a gate is answered by the human on the dashboard; to clear it: ticket_set gate ""';
const TICKET_FIX = "a ticket moves with ticket_set dir (done, todo, ...)";

export type DoneOptions = {
  sentText: string | null;
  sentRef: string | null;
  channel: string | null;
  at: string | null;
  evidence: string | null;
  answer: string | null;
};

export function done(ctx: Ctx, raw: string, o: DoneOptions): Result {
  const row = parseRow(ctx, raw);
  if (row.kind === "gate") throw new DocketError(GATE_FIX);
  if (row.kind === "ticket") throw new DocketError(TICKET_FIX);
  if (row.kind === "step") {
    const r = steps.done(ctx, row.ticket, String(row.n), o.evidence);
    return answer(ctx, raw, r.text.includes("already") ? "already done" : "");
  }
  if (row.kind === "item") {
    if (row.item.closed_at !== null) return answer(ctx, raw, "already done");
    items.close(ctx, [String(row.item.id)]);
    return answer(ctx, raw, "");
  }
  if (row.kind === "wait") {
    if (row.wait.closed_at !== null) return answer(ctx, raw, "already closed");
    waits.closeWait(ctx, String(row.wait.id));
    return answer(ctx, raw, "");
  }
  const d = row.draft;
  if (d.status === "dropped") throw new DocketError(`draft "${d.label}" is dropped: reopen ${raw} first`);
  const filled = d.sent_text !== null || o.sentText === null;
  if (d.status !== "draft" && filled && o.sentRef === null && o.answer === null)
    return answer(ctx, raw, "already sent");
  commands.posted(ctx, draftOwner(d), d.label, {
    at: o.at,
    channel: o.channel,
    answer: o.answer,
    sentText: o.sentText,
    sentRef: o.sentRef,
  });
  return answer(ctx, raw, "");
}

export function later(ctx: Ctx, raw: string, duration: string | null): Result {
  const row = parseRow(ctx, raw);
  if (row.kind === "item") {
    items.snooze(ctx, String(row.item.id), duration ?? "1d");
    return answer(ctx, raw, "");
  }
  if (row.kind === "wait") {
    waits.pinged(ctx, String(row.wait.id), duration ?? "1d");
    return answer(ctx, raw, "");
  }
  if (row.kind === "draft") {
    commands.draftLater(ctx, draftOwner(row.draft), row.draft.label, duration ?? "tomorrow");
    return answer(ctx, raw, "");
  }
  if (row.kind === "gate") throw new DocketError(GATE_FIX);
  if (row.kind === "ticket") throw new DocketError(TICKET_FIX);
  steps.later(ctx, row.ticket, String(row.n), duration ?? "1d");
  return answer(ctx, raw, "");
}

function logWhy(ctx: Ctx, ticket: string | null, row: Row, why: string | null): void {
  if (why === null || why.trim() === "") return;
  if (ticket === null) {
    ctx.db
      .prepare(
        "INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES (NULL, ?, 'log', ?, 'agent', ?)",
      )
      .run(nowTs(ctx.now, ctx.config.timezone), `dropped ${rowDidText(ctx, row)}: ${why.trim()}`, nowIso(ctx.now));
    return;
  }
  commands.log(ctx, ticket, `dropped ${rowDidText(ctx, row)}: ${why.trim()}`, {
    kind: "log",
    source: "agent",
    ref: null,
    question: null,
  });
}

export function drop(ctx: Ctx, raw: string, why: string | null): Result {
  const row = parseRow(ctx, raw);
  if (row.kind === "gate") throw new DocketError(GATE_FIX);
  if (row.kind === "ticket") throw new DocketError(TICKET_FIX);
  if (row.kind === "step") {
    const r = steps.drop(ctx, row.ticket, String(row.n));
    if (!r.text.includes("already")) logWhy(ctx, row.ticket, row, why);
    return answer(ctx, raw, r.text.includes("already") ? "already dropped" : "");
  }
  if (row.kind === "item") {
    if (row.item.ignored !== null) return answer(ctx, raw, "already dropped");
    items.ignore(ctx, String(row.item.id));
    logWhy(ctx, row.item.ticket_id, row, why);
    return answer(ctx, raw, "");
  }
  if (row.kind === "wait") {
    if (row.wait.dropped_at !== null) return answer(ctx, raw, "already dropped");
    if (row.wait.closed_at !== null) throw new DocketError(`${rowDidText(ctx, row)} is answered: reopen it first`);
    waits.dropWait(ctx, String(row.wait.id));
    logWhy(ctx, row.wait.ticket_id, row, why);
    return answer(ctx, raw, "");
  }
  const d = row.draft;
  if (d.status === "dropped") return answer(ctx, raw, "already dropped");
  if (d.status !== "draft") throw new DocketError(`draft "${d.label}" was sent; it stays as the record`);
  commands.draftDrop(ctx, draftOwner(d), d.label);
  logWhy(ctx, d.ticket_id, row, why);
  return answer(ctx, raw, "");
}

export function reopen(ctx: Ctx, raw: string): Result {
  const row = parseRow(ctx, raw);
  if (row.kind === "gate") throw new DocketError("a gate answer is taken back by the human on the dashboard");
  if (row.kind === "ticket") throw new DocketError(TICKET_FIX);
  if (row.kind === "step") {
    const r = steps.reopen(ctx, row.ticket, String(row.n));
    return answer(ctx, raw, r.text.includes("already") ? "already open" : "");
  }
  if (row.kind === "item") {
    const i = row.item;
    const open = i.ignored === null && i.closed_at === null && i.snoozed_until === null;
    if (open) return answer(ctx, raw, "already open");
    if (i.ignored !== null) items.unignore(ctx, String(i.id));
    else items.reopen(ctx, String(i.id));
    return answer(ctx, raw, "");
  }
  if (row.kind === "wait") {
    if (row.wait.closed_at === null) return answer(ctx, raw, "already open");
    waits.reopenWait(ctx, String(row.wait.id));
    return answer(ctx, raw, "");
  }
  const d = row.draft;
  const owner = draftOwner(d);
  if (d.status === "dropped") commands.draftRestore(ctx, owner, d.label);
  else if (d.status !== "draft") commands.unposted(ctx, owner, d.label);
  else if (d.send_at !== null) commands.draftSendAt(ctx, owner, d.label, null);
  else return answer(ctx, raw, "already open");
  return answer(ctx, raw, "");
}

function at(ctx: Ctx, iso: string | null, label: string): string | null {
  return iso === null ? null : `${label} ${nowTs(new Date(iso), ctx.config.timezone)}`;
}

function facts(parts: (string | null)[]): string[] {
  const shownParts = parts.filter((p) => p !== null);
  return shownParts.length === 0 ? [] : [shownParts.join(" · ")];
}

function rowDetail(ctx: Ctx, row: Row): { lines: string[]; json: unknown } {
  if (row.kind === "step") {
    const s = steps.getStep(ctx, row.ticket, row.n);
    const place = steps.places(ctx.db, s.ticket_id);
    const where = `step ${place.at.get(s.n) ?? "-"} of ${place.total}`;
    const lines = [
      ...facts([where, at(ctx, s.started_at, "started"), at(ctx, s.done_at, "done"), at(ctx, s.dropped_at, "dropped")]),
      ...(s.evidence === null ? [] : [`evidence: ${s.evidence}`]),
      ...(s.description === null ? [] : ["", s.description]),
    ];
    return { lines, json: s };
  }
  if (row.kind === "wait") {
    const w = row.wait;
    const lines = [
      w.url,
      ...facts([
        at(ctx, w.asked_at, "asked"),
        at(ctx, w.pinged_at, "pinged"),
        at(ctx, w.ping_after, "ping"),
        at(ctx, w.closed_at, "answered"),
        at(ctx, w.dropped_at, "dropped"),
      ]),
    ];
    return { lines, json: w };
  }
  if (row.kind === "draft") {
    const d = row.draft;
    const body = commands.draftText(ctx, d);
    return {
      lines: [
        ...facts([d.item === null ? null : `on ${d.item}`, d.channel === null ? null : `to ${d.channel}`]),
        "",
        body.text,
      ],
      json: body.json,
    };
  }
  if (row.kind === "gate") return { lines: [], json: { ticket: row.ticket, gate: getTicket(ctx.db, row.ticket).gate } };
  return { lines: [], json: null };
}

function noteShow(ctx: Ctx, d: DidRow): Result {
  const n = one<NoteRow>(ctx.db, "SELECT * FROM note WHERE id = ?", d.row ?? 0) as NoteRow;
  const line = rowLine({ id: didText(d.id), ticket: n.ticket_id, text: `note "${n.title}"` });
  return { text: [line, "", n.body].join("\n"), json: { did: didText(d.id), kind: "note", line, row: n } };
}

function answerShow(ctx: Ctx, d: DidRow): Result {
  const e = one<EventRow>(ctx.db, "SELECT * FROM event WHERE id = ?", d.row ?? 0) as EventRow;
  const cut = e.text.indexOf("\n");
  const question = cut < 0 ? e.text : e.text.slice(0, cut);
  const line = rowLine({ id: didText(d.id), ticket: e.ticket_id, text: `answer "${question}"` });
  return {
    text: [line, "", cut < 0 ? "" : e.text.slice(cut + 1)].join("\n"),
    json: { did: didText(d.id), kind: "answer", line, row: e },
  };
}

function openGate(ctx: Ctx, ticket: string): number | null {
  return asks(getTicket(ctx.db, ticket).gate) ? ticketDid(ctx.db, "gate", ticket) : null;
}

function staleGate(ctx: Ctx, d: DidRow): Result {
  const ticket = d.ticket ?? "";
  const open = openGate(ctx, ticket);
  const now = open === null ? "no open gate" : `the open gate is ${didText(open)}`;
  const line = rowLine({ id: didText(d.id), ticket, text: `gate answered or replaced · ${now}` });
  const answers = all<{ ts: string; text: string }>(
    ctx.db,
    `SELECT ts, text FROM event WHERE ticket_id = ? AND kind = 'decision' AND source = 'human'
       AND (text LIKE 'Yes: %' OR text LIKE 'No: %') ORDER BY id DESC`,
    ticket,
  );
  const lines =
    answers.length === 0 ? [] : [`gate answers on ${ticket}:`, ...answers.map((e) => `  ${e.ts} ${e.text}`)];
  return { text: [line, ...lines].join("\n"), json: { did: didText(d.id), kind: "gate", line, row: null, answers } };
}

export function show(ctx: Ctx, raw: string): Result {
  const key = raw.trim();
  if (!isDid(key)) return items.show(ctx, key);
  const d = findDid(ctx.db, key);
  if (d.kind === "item") return items.show(ctx, key);
  if (d.gone_at !== null) throw goneError(ctx.db, d);
  if (d.kind === "ticket") return commands.ticket(ctx, d.ticket ?? "", {});
  if (d.kind === "note") return noteShow(ctx, d);
  if (d.kind === "answer") return answerShow(ctx, d);
  if (d.kind === "gate" && d.id !== openGate(ctx, d.ticket ?? "")) return staleGate(ctx, d);
  const row = fromDid(ctx, d);
  const line = describeRow(ctx, row);
  const detail = rowDetail(ctx, row);
  return {
    text: [line, ...detail.lines].join("\n"),
    json: { did: didText(d.id), kind: d.kind, line, row: detail.json },
  };
}

export function start(ctx: Ctx, raw: string): Result {
  const row = parseRow(ctx, raw);
  if (row.kind !== "step") throw new DocketError(`only a step starts; ${raw} is a ${row.kind}`);
  const r = steps.start(ctx, row.ticket, String(row.n));
  return answer(ctx, raw, r.text.includes("already") ? "already started" : "");
}
