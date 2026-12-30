import type { DatabaseSync } from "node:sqlite";
import type { Ctx, Result } from "./commands.ts";
import { all, getTicket, numberSteps, one, type StepRow, transaction } from "./db.ts";
import { didText, findLiveDid, isDid, rowDid } from "./did.ts";
import { namedDate } from "./stalled.ts";
import { DocketError, isDate, nowIso, nowTs, shiftDate, today } from "./util.ts";

const MAX_NAME = 80;
const MAX_DESCRIPTION = 4000;
const MAX_EVIDENCE = 2048;

export type Progress = { done: number; total: number; doing: StepRow[] };

export function isDoing(s: StepRow): boolean {
  return s.started_at !== null && s.done_at === null && s.dropped_at === null;
}

export function listSteps(db: DatabaseSync, id: string, withDropped = false): StepRow[] {
  const rows = all<StepRow>(db, "SELECT * FROM step WHERE ticket_id = ? ORDER BY pos, id", id);
  return withDropped ? rows : rows.filter((s) => s.dropped_at === null);
}

export function progress(db: DatabaseSync, id: string): Progress {
  const rows = listSteps(db, id);
  return { done: rows.filter((s) => s.done_at !== null).length, total: rows.length, doing: rows.filter(isDoing) };
}

export function stepState(s: StepRow): string {
  if (s.dropped_at !== null) return "dropped";
  if (s.done_at !== null) return "done";
  return isDoing(s) ? "doing" : "open";
}

export function stepTotal(db: DatabaseSync, id: string): number {
  return (
    one<{ total: number }>(db, "SELECT count(*) AS total FROM step WHERE ticket_id = ? AND dropped_at IS NULL", id)
      ?.total ?? 0
  );
}

export function stepDid(db: DatabaseSync, s: Pick<StepRow, "id">): string {
  const id = rowDid(db, "step", s.id);
  return id === null ? "d#?" : didText(id);
}

export function stepLine(s: StepRow, place: number | null, id: string): string {
  const box = s.dropped_at !== null ? "-" : s.done_at !== null ? "x" : isDoing(s) ? ">" : " ";
  return `${place ?? "-"}. ${id} [${box}] ${s.title}${s.on_date ? ` · on ${s.on_date}` : ""}${s.evidence ? ` | ${s.evidence}` : ""}`;
}

export function firstLine(text: string | null): string | null {
  const first = (text ?? "")
    .split("\n")
    .find((l) => l.trim() !== "")
    ?.trim();
  return first === undefined ? null : first;
}

export function onDate(ctx: Ctx, value: string): string | null {
  const v = value.trim();
  if (v === "" || v === "-") return null;
  const now = today(ctx.now, ctx.config.timezone);
  if (v === "today") return now;
  if (v === "tomorrow") return shiftDate(now, 1);
  const days = /^(\d+)d$/.exec(v);
  if (days) return shiftDate(now, Number(days[1]));
  if (isDate(v)) return v;
  throw new DocketError(`on takes YYYY-MM-DD, today, tomorrow or 2d (empty clears it), not ${value}`);
}

function stepEvent(ctx: Ctx, id: string, text: string): void {
  ctx.db
    .prepare("INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES (?, ?, 'step', ?, 'agent', ?)")
    .run(id, nowTs(ctx.now, ctx.config.timezone), text, nowIso(ctx.now));
}

function checkTitle(title: string): void {
  if (!title.trim()) throw new DocketError("step title is empty");
  if (title.length > MAX_NAME)
    throw new DocketError(
      `a step title is a short name: ${title.length} chars (max ${MAX_NAME}); put the rest in description`,
    );
}

function descriptionOf(given: string | null): string | null {
  if (given === null) return null;
  const text = given.trim();
  if (text.length > MAX_DESCRIPTION)
    throw new DocketError(`description is ${text.length} chars (max ${MAX_DESCRIPTION})`);
  return text;
}

export function getStep(ctx: Ctx, id: string, n: string | number): StepRow {
  getTicket(ctx.db, id);
  if (typeof n === "string" && isDid(n)) return stepByDid(ctx, id, n);
  const step = one<StepRow>(ctx.db, "SELECT * FROM step WHERE ticket_id = ? AND n = ?", id, Number(n));
  if (!step) throw new DocketError(`no step ${n} on ${id} (ticket ${id} lists its steps)`);
  return step;
}

function stepByDid(ctx: Ctx, id: string, given: string): StepRow {
  const d = findLiveDid(ctx.db, given);
  const step = d.kind === "step" ? one<StepRow>(ctx.db, "SELECT * FROM step WHERE id = ?", d.row ?? 0) : undefined;
  if (step === undefined) throw new DocketError(`${didText(d.id)} is a ${d.kind}, not a step`);
  if (step.ticket_id !== id) throw new DocketError(`${didText(d.id)} is a step on ${step.ticket_id}, not on ${id}`);
  return step;
}

function numberOf(ctx: Ctx, step: Pick<StepRow, "id">): number | null {
  return one<{ n: number | null }>(ctx.db, "SELECT n FROM step WHERE id = ?", step.id)?.n ?? null;
}

function placeAfter(ctx: Ctx, id: string, after: number | null, moving: number | null): number {
  if (after === null) {
    const last = one<{ pos: number | null }>(ctx.db, "SELECT max(pos) AS pos FROM step WHERE ticket_id = ?", id)?.pos;
    return (last ?? 0) + 1;
  }
  if (after === 0) {
    ctx.db.prepare("UPDATE step SET pos = pos + 1 WHERE ticket_id = ? AND id IS NOT ?").run(id, moving);
    return 1;
  }
  const anchor = getStep(ctx, id, after);
  if (anchor.id === moving) throw new DocketError(`step ${after} cannot go after itself`);
  ctx.db
    .prepare("UPDATE step SET pos = pos + 1 WHERE ticket_id = ? AND pos > ? AND id IS NOT ?")
    .run(id, anchor.pos, moving);
  return anchor.pos + 1;
}

function touch(ctx: Ctx, id: string): void {
  ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(nowIso(ctx.now), id);
}

function checkAfter(after: number | null): void {
  if (after !== null && !(Number.isInteger(after) && after >= 0))
    throw new DocketError("after takes a step's d#, or 0 for the top");
}

export function add(
  ctx: Ctx,
  id: string,
  title: string,
  after: number | null = null,
  on: string | null = null,
  description: string | null = null,
): Result {
  checkTitle(title);
  checkAfter(after);
  getTicket(ctx.db, id);
  const date = on === null ? null : onDate(ctx, on);
  const about = descriptionOf(description) || null;
  const made = transaction(ctx.db, () => {
    const pos = placeAfter(ctx, id, after, null);
    const row = ctx.db
      .prepare("INSERT INTO step(ticket_id, title, created_at, pos, on_date, description) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, title, nowIso(ctx.now), pos, date, about);
    numberSteps(ctx.db, id);
    touch(ctx, id);
    return { id: Number(row.lastInsertRowid) };
  });
  const n = numberOf(ctx, made);
  const did = stepDid(ctx.db, made);
  const named = date === null ? namedDate(title) : null;
  const hint = named === null ? "" : `\nthe title names ${named}: docket step set ${did} date ${named}`;
  return {
    text: `${did}  ${id}  ${title}${date === null ? "" : ` · on ${date}`} · added${hint}`,
    json: { did, ticket_id: id, n, title, on: date, description: about },
  };
}

export function edit(
  ctx: Ctx,
  id: string,
  n: string,
  title: string | null,
  after: number | null = null,
  on: string | null = null,
  description: string | null = null,
): Result {
  if (title !== null) checkTitle(title);
  checkAfter(after);
  if (title === null && after === null && on === null && description === null)
    throw new DocketError("give title, description, after or on");
  const step = getStep(ctx, id, n);
  const date = on === null ? step.on_date : onDate(ctx, on);
  const about = description === null ? step.description : descriptionOf(description) || null;
  transaction(ctx.db, () => {
    if (title !== null) ctx.db.prepare("UPDATE step SET title = ? WHERE id = ?").run(title, step.id);
    if (description !== null) ctx.db.prepare("UPDATE step SET description = ? WHERE id = ?").run(about, step.id);
    if (after !== null) {
      const pos = placeAfter(ctx, id, after, step.id);
      ctx.db.prepare("UPDATE step SET pos = ? WHERE id = ?").run(pos, step.id);
      numberSteps(ctx.db, id);
    }
    if (on !== null) ctx.db.prepare("UPDATE step SET on_date = ? WHERE id = ?").run(date, step.id);
    touch(ctx, id);
  });
  return {
    text: `${id} step ${stepDid(ctx.db, step)} changed${on === null ? "" : date === null ? ", no date" : ` to ${date}`}`,
    json: { ticket_id: id, n: numberOf(ctx, step), title: title ?? step.title, on: date, description: about },
  };
}

export function later(ctx: Ctx, id: string, n: string, when: string): Result {
  const step = getStep(ctx, id, n);
  const date = onDate(ctx, when);
  if (date === null) throw new DocketError("later takes a date: tomorrow, 2d or YYYY-MM-DD");
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE step SET on_date = ? WHERE id = ?").run(date, step.id);
    touch(ctx, id);
  });
  return { text: `${id} step ${stepDid(ctx.db, step)} on ${date}`, json: { ticket_id: id, n: step.n, on: date } };
}

export function start(ctx: Ctx, id: string, n: string): Result {
  const step = getStep(ctx, id, n);
  if (step.dropped_at !== null)
    throw new DocketError(`step ${stepDid(ctx.db, step)} on ${id} is dropped: reopen ${stepDid(ctx.db, step)} first`);
  if (step.done_at !== null)
    throw new DocketError(`step ${stepDid(ctx.db, step)} on ${id} is done: reopen ${stepDid(ctx.db, step)} first`);
  if (step.started_at !== null)
    return { text: `${id} step ${stepDid(ctx.db, step)} was already started`, json: { ticket_id: id, n: step.n } };
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE step SET started_at = ? WHERE id = ?").run(nowIso(ctx.now), step.id);
    stepEvent(ctx, id, `step ${stepDid(ctx.db, step)} started: ${step.title}`);
    touch(ctx, id);
  });
  return { text: `${id} step ${stepDid(ctx.db, step)} started`, json: { ticket_id: id, n: step.n } };
}

export function undo(ctx: Ctx, id: string, n: string): Result {
  const step = getStep(ctx, id, n);
  if (step.done_at === null && step.started_at === null)
    return { text: `${id} step ${stepDid(ctx.db, step)} is already open`, json: { ticket_id: id, n: step.n } };
  const what = step.done_at === null ? "not started" : "not done";
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE step SET done_at = NULL, started_at = NULL, evidence = NULL WHERE id = ?").run(step.id);
    stepEvent(ctx, id, `step ${stepDid(ctx.db, step)} ${what}: ${step.title}`);
    touch(ctx, id);
  });
  return { text: `${id} step ${stepDid(ctx.db, step)} ${what}`, json: { ticket_id: id, n: step.n } };
}

export function drop(ctx: Ctx, id: string, n: string): Result {
  const step = getStep(ctx, id, n);
  if (step.dropped_at !== null)
    return { text: `${id} step ${stepDid(ctx.db, step)} was already dropped`, json: { ticket_id: id, n: step.n } };
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE step SET dropped_at = ? WHERE id = ?").run(nowIso(ctx.now), step.id);
    numberSteps(ctx.db, id);
    stepEvent(ctx, id, `step ${stepDid(ctx.db, step)} dropped: ${step.title}`);
    touch(ctx, id);
  });
  return { text: `${id} step ${stepDid(ctx.db, step)} dropped`, json: { ticket_id: id, n: null } };
}

export function reopen(ctx: Ctx, id: string, n: string): Result {
  const step = getStep(ctx, id, n);
  if (step.dropped_at === null) return undo(ctx, id, n);
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE step SET dropped_at = NULL WHERE id = ?").run(step.id);
    numberSteps(ctx.db, id);
    stepEvent(ctx, id, `step ${stepDid(ctx.db, step)} back: ${step.title}`);
    touch(ctx, id);
  });
  return { text: `${id} step ${stepDid(ctx.db, step)} back`, json: { ticket_id: id, n: numberOf(ctx, step) } };
}

export function done(ctx: Ctx, id: string, n: string, evidence: string | null): Result {
  if (evidence !== null && evidence.length > MAX_EVIDENCE) {
    throw new DocketError(`--evidence is ${evidence.length} chars (max ${MAX_EVIDENCE})`);
  }
  const step = getStep(ctx, id, n);
  if (step.dropped_at !== null)
    throw new DocketError(`step ${stepDid(ctx.db, step)} on ${id} is dropped: reopen ${stepDid(ctx.db, step)} first`);
  if (step.done_at !== null)
    return { text: `${id} step ${stepDid(ctx.db, step)} was already done`, json: { ticket_id: id, n: step.n } };
  const at = nowIso(ctx.now);
  transaction(ctx.db, () => {
    ctx.db
      .prepare("UPDATE step SET done_at = ?, started_at = coalesce(started_at, ?), evidence = ? WHERE id = ?")
      .run(at, at, evidence, step.id);
    ctx.db
      .prepare(
        "INSERT INTO event(ticket_id, ts, kind, text, source, ref, created_at) VALUES (?, ?, 'step', ?, 'agent', ?, ?)",
      )
      .run(id, nowTs(ctx.now, ctx.config.timezone), `step ${stepDid(ctx.db, step)} done: ${step.title}`, evidence, at);
    ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(at, id);
  });
  const p = progress(ctx.db, id);
  return {
    text: `${id} step ${stepDid(ctx.db, step)} done (${p.done}/${p.total})${p.doing.length > 0 ? `, still doing: ${p.doing.map((s) => stepDid(ctx.db, s)).join(", ")}` : ""}`,
    json: { ticket_id: id, n: step.n, done: p.done, total: p.total },
  };
}
