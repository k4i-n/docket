import type { DatabaseSync } from "node:sqlite";
import type { Ctx, Result } from "./commands.ts";
import { all, getTicket, one, type StepRow, transaction } from "./db.ts";
import { DocketError, nowIso, nowTs } from "./util.ts";

const MAX_TITLE = 240;
const MAX_EVIDENCE = 2048;

export type Progress = { done: number; total: number; doing: StepRow[] };

export function isDoing(s: StepRow): boolean {
  return s.started_at !== null && s.done_at === null && s.dropped_at === null;
}

export function listSteps(db: DatabaseSync, id: string, withDropped = false): StepRow[] {
  const rows = all<StepRow>(db, "SELECT * FROM step WHERE ticket_id = ? ORDER BY pos, n", id);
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

export function stepLine(s: StepRow): string {
  const box = s.dropped_at !== null ? "-" : s.done_at !== null ? "x" : isDoing(s) ? ">" : " ";
  return `${s.n} [${box}] ${s.title}${s.evidence ? ` | ${s.evidence}` : ""}`;
}

function stepEvent(ctx: Ctx, id: string, text: string): void {
  ctx.db
    .prepare("INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES (?, ?, 'step', ?, 'agent', ?)")
    .run(id, nowTs(ctx.now, ctx.config.timezone), text, nowIso(ctx.now));
}

function checkTitle(title: string): void {
  if (!title.trim()) throw new DocketError("step title is empty");
  if (title.length > MAX_TITLE) throw new DocketError(`step title is ${title.length} chars (max ${MAX_TITLE})`);
}

export function getStep(ctx: Ctx, id: string, n: string | number): StepRow {
  getTicket(ctx.db, id);
  const step = one<StepRow>(ctx.db, "SELECT * FROM step WHERE ticket_id = ? AND n = ?", id, Number(n));
  if (!step) throw new DocketError(`no step ${n} on ${id} (ticket ${id} lists its steps)`);
  return step;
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
    throw new DocketError("after takes a step number, or 0 for the top");
}

export function add(ctx: Ctx, id: string, title: string, after: number | null = null): Result {
  checkTitle(title);
  checkAfter(after);
  getTicket(ctx.db, id);
  const n = (one<{ n: number | null }>(ctx.db, "SELECT max(n) AS n FROM step WHERE ticket_id = ?", id)?.n ?? 0) + 1;
  transaction(ctx.db, () => {
    const pos = placeAfter(ctx, id, after, null);
    ctx.db
      .prepare("INSERT INTO step(ticket_id, n, title, created_at, pos) VALUES (?, ?, ?, ?, ?)")
      .run(id, n, title, nowIso(ctx.now), pos);
    touch(ctx, id);
  });
  return { text: `${id} step ${n} added`, json: { ticket_id: id, n, title } };
}

export function edit(ctx: Ctx, id: string, n: string, title: string | null, after: number | null = null): Result {
  if (title !== null) checkTitle(title);
  checkAfter(after);
  if (title === null && after === null) throw new DocketError("give title or after");
  const step = getStep(ctx, id, n);
  transaction(ctx.db, () => {
    if (title !== null) ctx.db.prepare("UPDATE step SET title = ? WHERE id = ?").run(title, step.id);
    if (after !== null) {
      const pos = placeAfter(ctx, id, after, step.id);
      ctx.db.prepare("UPDATE step SET pos = ? WHERE id = ?").run(pos, step.id);
    }
    touch(ctx, id);
  });
  return { text: `${id} step ${step.n} changed`, json: { ticket_id: id, n: step.n, title: title ?? step.title } };
}

export function start(ctx: Ctx, id: string, n: string): Result {
  const step = getStep(ctx, id, n);
  if (step.dropped_at !== null) throw new DocketError(`step ${n} on ${id} is dropped: reopen ${id}#${n} first`);
  if (step.done_at !== null) throw new DocketError(`step ${n} on ${id} is done: reopen ${id}#${n} first`);
  if (step.started_at !== null)
    return { text: `${id} step ${step.n} was already started`, json: { ticket_id: id, n: step.n } };
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE step SET started_at = ? WHERE id = ?").run(nowIso(ctx.now), step.id);
    stepEvent(ctx, id, `step ${step.n} started: ${step.title}`);
    touch(ctx, id);
  });
  return { text: `${id} step ${step.n} started`, json: { ticket_id: id, n: step.n } };
}

export function undo(ctx: Ctx, id: string, n: string): Result {
  const step = getStep(ctx, id, n);
  if (step.done_at === null && step.started_at === null)
    return { text: `${id} step ${step.n} is already open`, json: { ticket_id: id, n: step.n } };
  const what = step.done_at === null ? "not started" : "not done";
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE step SET done_at = NULL, started_at = NULL, evidence = NULL WHERE id = ?").run(step.id);
    stepEvent(ctx, id, `step ${step.n} ${what}: ${step.title}`);
    touch(ctx, id);
  });
  return { text: `${id} step ${step.n} ${what}`, json: { ticket_id: id, n: step.n } };
}

export function drop(ctx: Ctx, id: string, n: string): Result {
  const step = getStep(ctx, id, n);
  if (step.dropped_at !== null)
    return { text: `${id} step ${step.n} was already dropped`, json: { ticket_id: id, n: step.n } };
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE step SET dropped_at = ? WHERE id = ?").run(nowIso(ctx.now), step.id);
    stepEvent(ctx, id, `step ${step.n} dropped: ${step.title}`);
    touch(ctx, id);
  });
  return { text: `${id} step ${step.n} dropped`, json: { ticket_id: id, n: step.n } };
}

export function reopen(ctx: Ctx, id: string, n: string): Result {
  const step = getStep(ctx, id, n);
  if (step.dropped_at === null) return undo(ctx, id, n);
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE step SET dropped_at = NULL WHERE id = ?").run(step.id);
    stepEvent(ctx, id, `step ${step.n} back: ${step.title}`);
    touch(ctx, id);
  });
  return { text: `${id} step ${step.n} back`, json: { ticket_id: id, n: step.n } };
}

export function done(ctx: Ctx, id: string, n: string, evidence: string | null): Result {
  if (evidence !== null && evidence.length > MAX_EVIDENCE) {
    throw new DocketError(`--evidence is ${evidence.length} chars (max ${MAX_EVIDENCE})`);
  }
  const step = getStep(ctx, id, n);
  if (step.dropped_at !== null) throw new DocketError(`step ${n} on ${id} is dropped: reopen ${id}#${n} first`);
  if (step.done_at !== null)
    return { text: `${id} step ${step.n} was already done`, json: { ticket_id: id, n: step.n } };
  const at = nowIso(ctx.now);
  transaction(ctx.db, () => {
    ctx.db
      .prepare("UPDATE step SET done_at = ?, started_at = coalesce(started_at, ?), evidence = ? WHERE id = ?")
      .run(at, at, evidence, step.id);
    ctx.db
      .prepare(
        "INSERT INTO event(ticket_id, ts, kind, text, source, ref, created_at) VALUES (?, ?, 'step', ?, 'agent', ?, ?)",
      )
      .run(id, nowTs(ctx.now, ctx.config.timezone), `step ${step.n} done: ${step.title}`, evidence, at);
    ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(at, id);
  });
  const p = progress(ctx.db, id);
  return {
    text: `${id} step ${step.n} done (${p.done}/${p.total})${p.doing.length > 0 ? `, still doing: ${p.doing.map((s) => s.n).join(", ")}` : ""}`,
    json: { ticket_id: id, n: step.n, done: p.done, total: p.total },
  };
}

export function steps(ctx: Ctx, id: string): Result {
  getTicket(ctx.db, id);
  const rows = listSteps(ctx.db, id);
  return { text: rows.map(stepLine).join("\n") || "no steps", json: rows };
}
