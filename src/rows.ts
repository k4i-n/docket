import type { Ctx, Result } from "./commands.ts";
import * as commands from "./commands.ts";
import { asks } from "./commands.ts";
import { type DraftRow, draftOwner, getTicket, type ItemRow, one, type WaitRow } from "./db.ts";
import * as items from "./items.ts";
import { findItem } from "./items.ts";
import { draftId, rowLine, shown } from "./plate.ts";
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
const IDS =
  "item 1913 (or the item's url, or owner/repo#12), wait 13, gate ENG-42, ENG-42#3, ENG-42/<draft label> or ENG-42";
const MAX_TEXT = 120;

function ticketId(ctx: Ctx, id: string): string | null {
  return one<{ id: string }>(ctx.db, "SELECT id FROM ticket WHERE id = ? COLLATE NOCASE", id)?.id ?? null;
}

export function parseRow(ctx: Ctx, raw: string): Row {
  const id = raw.trim();
  const item = ITEM.exec(id);
  if (item) return { kind: "item", item: findItem(ctx.db, (item[1] as string).trim()) };
  const wait = WAIT.exec(id);
  if (wait) {
    const w = one<WaitRow>(ctx.db, "SELECT * FROM wait WHERE id = ?", Number(wait[1]));
    if (w === undefined) throw new DocketError(`no wait ${wait[1]} (plate lists open rows)`);
    return { kind: "wait", wait: w };
  }
  const gate = GATE.exec(id);
  if (gate) return { kind: "gate", ticket: getTicket(ctx.db, gate[1] as string).id };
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
  if (draft !== undefined) return { kind: "draft", draft };
  const ticket = ticketId(ctx, id);
  if (ticket !== null) return { kind: "ticket", ticket };
  const byRef = items.itemByRef(ctx.db, id) ?? items.itemByGithubRef(ctx.db, id);
  if (byRef !== undefined) return { kind: "item", item: byRef };
  throw new DocketError(`no row ${id}: ids look like ${IDS}, as plate shows them`);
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

export function describeRow(ctx: Ctx, raw: string): string {
  const row = parseRow(ctx, raw);
  if (row.kind === "item") {
    const i = row.item;
    const text = `${items.itemLabel(i, MAX_TEXT)} · ${itemState(ctx, i)}`;
    return rowLine({ id: `item ${i.id}`, kind: "item", ticket: i.ticket_id, text });
  }
  if (row.kind === "wait") {
    const w = row.wait;
    return rowLine({ id: `wait ${w.id}`, kind: "wait", ticket: w.ticket_id, text: `${w.who} · ${waitState(ctx, w)}` });
  }
  if (row.kind === "draft") {
    const d = row.draft;
    return rowLine({
      id: draftId(d),
      kind: "draft",
      ticket: d.ticket_id,
      text: `"${d.label}" · ${draftState(ctx, d)}`,
    });
  }
  if (row.kind === "step") {
    const s = steps.getStep(ctx, row.ticket, row.n);
    return rowLine({
      id: `${s.ticket_id}#${s.n}`,
      kind: "step",
      ticket: s.ticket_id,
      text: `${s.title}${s.on_date === null ? "" : ` · on ${s.on_date}`} · ${steps.stepState(s)}`,
    });
  }
  const t = getTicket(ctx.db, row.ticket);
  if (row.kind === "gate") {
    const text = asks(t.gate) ? t.gate : "no open gate";
    return rowLine({ id: `gate ${t.id}`, kind: "gate", ticket: t.id, text });
  }
  return rowLine({ id: t.id, kind: "ticket", ticket: t.id, text: `${t.title ?? ""} · ${t.dir ?? ""}` });
}

function answer(ctx: Ctx, raw: string, said: string): Result {
  const line = describeRow(ctx, raw);
  return { text: said === "" ? line : `${said}\n${line}`, json: { row: raw, line } };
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

function logWhy(ctx: Ctx, ticket: string | null, raw: string, why: string | null): void {
  if (why === null || why.trim() === "") return;
  if (ticket === null) {
    ctx.db
      .prepare(
        "INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES (NULL, ?, 'log', ?, 'agent', ?)",
      )
      .run(nowTs(ctx.now, ctx.config.timezone), `dropped ${raw}: ${why.trim()}`, nowIso(ctx.now));
    return;
  }
  commands.log(ctx, ticket, `dropped ${raw}: ${why.trim()}`, {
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
    if (!r.text.includes("already")) logWhy(ctx, row.ticket, raw, why);
    return answer(ctx, raw, r.text.includes("already") ? "already dropped" : "");
  }
  if (row.kind === "item") {
    if (row.item.ignored !== null) return answer(ctx, raw, "already dropped");
    items.ignore(ctx, String(row.item.id));
    logWhy(ctx, row.item.ticket_id, raw, why);
    return answer(ctx, raw, "");
  }
  if (row.kind === "wait") {
    if (row.wait.dropped_at !== null) return answer(ctx, raw, "already dropped");
    if (row.wait.closed_at !== null) throw new DocketError(`wait ${row.wait.id} is answered: reopen it first`);
    waits.dropWait(ctx, String(row.wait.id));
    logWhy(ctx, row.wait.ticket_id, raw, why);
    return answer(ctx, raw, "");
  }
  const d = row.draft;
  if (d.status === "dropped") return answer(ctx, raw, "already dropped");
  if (d.status !== "draft") throw new DocketError(`draft "${d.label}" was sent; it stays as the record`);
  commands.draftDrop(ctx, draftOwner(d), d.label);
  logWhy(ctx, d.ticket_id, raw, why);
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

export function start(ctx: Ctx, raw: string): Result {
  const row = parseRow(ctx, raw);
  if (row.kind !== "step") throw new DocketError(`only a step starts; ${raw} is a ${row.kind}`);
  const r = steps.start(ctx, row.ticket, String(row.n));
  return answer(ctx, raw, r.text.includes("already") ? "already started" : "");
}
