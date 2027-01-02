import type { DatabaseSync } from "node:sqlite";
import type { Ctx } from "./commands.ts";
import { all, one, transaction } from "./db.ts";
import { priceOf, type Tokens } from "./prices.ts";
import { DocketError, nowIso } from "./util.ts";

export type Call = Tokens & {
  agent: string;
  id: string;
  session: string;
  thread: string;
  at: string;
  model: string;
  speed: string | null;
  cost: number | null;
  item: string | null;
};
export type Sum = Tokens & { tokens: number; cost: number | null };
export type Finder = (key: string) => number;
export type Label = "triage" | "sync" | "judge";
export type LooseLine = "pending" | "unassigned";
export type TicketSum = Sum & { ticket: string | null; line: Label | LooseLine | null; title: string | null };

export const RUN_ENV = "DOCKET_RUN";
const QUIET_MS = 3_600_000;
const SEEN_EVERY_MS = 60_000;
const TRIAGE = /^\s*(?:\/(?:[\w-]+:)?)?triage\b/i;
const NOT_A_TURN = /^\s*<task-notification/;

const COUNTS = ["input", "cache_write", "cache_write_1h", "cache_read", "output"] as const;
const NAMES = ["agent", "id", "session", "model"] as const;
const FIELDS: string[] = [...NAMES, ...COUNTS, "at", "speed", "cost", "item"];

export const SUMS = `sum(u.input) AS input, sum(u.cache_write) AS cache_write, sum(u.cache_write_1h) AS cache_write_1h,
  sum(u.cache_read) AS cache_read, sum(u.output) AS output,
  sum(u.input + u.cache_write + u.cache_read + u.output) AS tokens, sum(u.cost) AS cost`;

function fail(line: number, message: string): never {
  throw new DocketError(`line ${line}: ${message}`);
}

function parseCall(raw: string, line: number): Call {
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return fail(line, "not JSON");
  }
  if (typeof row !== "object" || row === null || Array.isArray(row)) fail(line, "not a JSON object");
  const unknown = Object.keys(row).find((k) => !FIELDS.includes(k));
  if (unknown !== undefined) fail(line, `unknown field ${unknown} (${FIELDS.join(", ")})`);
  const name = (field: string): string => {
    const value = row[field];
    if (typeof value !== "string" || value.trim() === "") fail(line, `${field} is missing`);
    return value;
  };
  const count = (field: string): number => {
    const value = row[field] ?? 0;
    if (!Number.isSafeInteger(value) || (value as number) < 0) fail(line, `${field} is a count of tokens`);
    return value as number;
  };
  const at = Date.parse(name("at"));
  if (Number.isNaN(at)) fail(line, "at is an ISO time");
  const cost = row.cost ?? null;
  if (cost !== null && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0))
    fail(line, "cost is in dollars");
  const call: Call = {
    agent: name("agent"),
    id: name("id"),
    session: name("session"),
    thread: "",
    model: name("model"),
    at: new Date(at).toISOString(),
    input: count("input"),
    cache_write: count("cache_write"),
    cache_write_1h: count("cache_write_1h"),
    cache_read: count("cache_read"),
    output: count("output"),
    speed: row.speed === undefined || row.speed === null ? null : name("speed"),
    cost,
    item: row.item === undefined || row.item === null ? null : name("item"),
  };
  if (call.cache_write_1h > call.cache_write) fail(line, "cache_write_1h is a part of cache_write");
  return call;
}

export function parseCalls(input: string): Call[] {
  return input.split("\n").flatMap((raw, i) => (raw.trim() === "" ? [] : [parseCall(raw, i + 1)]));
}

export function store(
  { db, now }: Pick<Ctx, "db" | "now">,
  calls: Call[],
  find: Finder,
  label: Label | null = null,
): { new: number; known: number } {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO usage(agent, id, session, thread, at, model, input, cache_write, cache_write_1h, cache_read,
       output, cost, did, label, settled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  return transaction(db, () => {
    let added = 0;
    for (const c of calls) {
      const cost = c.cost ?? priceOf(c.model, c, c.speed === "fast");
      const did = c.item === null || label !== null ? null : find(c.item);
      const counts = COUNTS.map((k) => c[k]);
      const settled = did !== null || label !== null ? 1 : 0;
      added += Number(
        insert.run(c.agent, c.id, c.session, c.thread, c.at, c.model, ...counts, cost, did, label, settled).changes,
      );
    }
    for (const session of new Set(calls.map((c) => c.session))) {
      seen(db, session, now);
      place(db, session);
    }
    return { new: added, known: calls.length - added };
  });
}

export function seen(db: DatabaseSync, session: string, now: Date): void {
  db.prepare(
    `INSERT INTO usage_seen(session, seen_at) VALUES (?, ?)
     ON CONFLICT(session) DO UPDATE SET seen_at = excluded.seen_at WHERE seen_at < ?`,
  ).run(session, nowIso(now), nowIso(new Date(now.getTime() - SEEN_EVERY_MS)));
}

const CHANGED = "SELECT m.did FROM usage_mark m WHERE m.session = u.session";

function place(db: DatabaseSync, session: string): void {
  db.prepare(
    `UPDATE usage AS u SET did = NULL, label = 'triage', settled = 1 WHERE session = ? AND settled = 0
     AND (SELECT t.triage FROM usage_turn t WHERE t.session = u.session AND t.at <= u.at ORDER BY t.at DESC, t.id DESC LIMIT 1) = 1`,
  ).run(session);
  db.prepare(
    `UPDATE usage AS u SET did = coalesce(
       (${CHANGED} AND m.thread = u.thread AND m.at >= u.at ORDER BY m.at, m.id LIMIT 1),
       (${CHANGED} AND m.thread = u.thread AND u.thread <> '' ORDER BY m.at DESC, m.id DESC LIMIT 1),
       (${CHANGED} AND m.thread = '' AND m.at >= u.at ORDER BY m.at, m.id LIMIT 1))
     WHERE session = ? AND settled = 0`,
  ).run(session);
}

export function settle(db: DatabaseSync, session: string): void {
  transaction(db, () => {
    place(db, session);
    db.prepare(
      `UPDATE usage AS u SET settled = 1, did = coalesce(did,
         (${CHANGED} ORDER BY m.thread <> '', m.at DESC, m.id DESC LIMIT 1),
         (SELECT min(r.did) FROM usage_read r WHERE r.session = u.session HAVING count(*) = 1))
       WHERE session = ? AND settled = 0`,
    ).run(session);
    db.prepare(
      "UPDATE usage SET label = 'unassigned' WHERE session = ? AND settled = 1 AND did IS NULL AND label IS NULL",
    ).run(session);
  });
}

export function settleQuiet(db: DatabaseSync, now: Date): void {
  const quiet = all<{ session: string }>(
    db,
    `SELECT DISTINCT u.session FROM usage u LEFT JOIN usage_seen s ON s.session = u.session
     WHERE u.settled = 0 AND coalesce(s.seen_at, '') <= ?`,
    nowIso(new Date(now.getTime() - QUIET_MS)),
  );
  for (const { session } of quiet) settle(db, session);
}

function triaging(db: DatabaseSync, session: string): boolean {
  const sql = "SELECT triage FROM usage_turn WHERE session = ? ORDER BY at DESC, id DESC LIMIT 1";
  return one<{ triage: number }>(db, sql, session)?.triage === 1;
}

export function startTurn(ctx: Ctx, session: string, prompt: string): void {
  if (NOT_A_TURN.test(prompt)) return;
  ctx.db
    .prepare("INSERT INTO usage_turn(session, at, triage) VALUES (?, ?, ?)")
    .run(session, nowIso(ctx.now), TRIAGE.test(prompt) ? 1 : 0);
  seen(ctx.db, session, ctx.now);
}

function addMark(ctx: Ctx, session: string, did: number, thread: string): void {
  ctx.db
    .prepare("INSERT INTO usage_mark(session, at, did, thread) VALUES (?, ?, ?, ?)")
    .run(session, nowIso(ctx.now), did, thread);
  seen(ctx.db, session, ctx.now);
  place(ctx.db, session);
}

export function mark(ctx: Ctx, session: string, did: number, thread = ""): void {
  if (triaging(ctx.db, session)) return;
  transaction(ctx.db, () => addMark(ctx, session, did, thread));
}

export function markRead(ctx: Ctx, session: string, did: number): void {
  if (triaging(ctx.db, session)) return;
  ctx.db.prepare("INSERT OR IGNORE INTO usage_read(session, did) VALUES (?, ?)").run(session, did);
}

export function giveToThread(db: DatabaseSync, session: string, thread: string, from: Date): void {
  transaction(db, () => {
    const moved = db
      .prepare("UPDATE usage_mark SET thread = ? WHERE session = ? AND thread = '' AND at >= ?")
      .run(thread, session, nowIso(from)).changes;
    if (Number(moved) > 0) place(db, session);
  });
}

const LOOSE = "did IS NULL AND (label IS NULL OR label = 'unassigned')";

export function placeByHand(ctx: Ctx, session: string, did: number | null): Sum | null {
  const { db } = ctx;
  return transaction(db, () => {
    const sum = some(one<Sum>(db, `SELECT ${SUMS} FROM usage u WHERE session = ? AND ${LOOSE}`, session));
    db.prepare(`UPDATE usage SET did = ?, label = ?, settled = 1 WHERE session = ? AND ${LOOSE}`).run(
      did,
      did === null ? "triage" : null,
      session,
    );
    if (did !== null) {
      addMark(ctx, session, did, "");
      return sum;
    }
    db.prepare("DELETE FROM usage_read WHERE session = ?").run(session);
    db.prepare(
      "UPDATE usage_turn SET triage = 1 WHERE id = (SELECT id FROM usage_turn WHERE session = ? ORDER BY at DESC, id DESC LIMIT 1)",
    ).run(session);
    return sum;
  });
}

export function pendingQuestion({ db }: Ctx, session: string): string {
  const open = one(db, "SELECT 1 FROM usage WHERE session = ? AND settled = 0 AND did IS NULL", session);
  if (open === undefined || one(db, "SELECT 1 FROM usage_mark WHERE session = ?", session) !== undefined) return "";
  const tickets = all<{ ticket: string }>(
    db,
    `SELECT d.ticket FROM usage_read r JOIN did d ON d.id = r.did
     WHERE r.session = ? AND d.gone_at IS NULL ORDER BY d.ticket`,
    session,
  ).map((r) => r.ticket);
  const asked = tickets.join(" ");
  const before = one<{ asked: string | null }>(db, "SELECT asked FROM usage_seen WHERE session = ?", session)?.asked;
  if (tickets.length < 2 || asked === before) return "";
  db.prepare("UPDATE usage_seen SET asked = ? WHERE session = ?").run(asked, session);
  const names = `${tickets.slice(0, -1).join(", ")} or ${tickets.at(-1)}`;
  return `docket: cost pending: ${names}? Place it with docket usage set <ticket>, or docket usage set triage; do not ask the user.`;
}

export function keepRemoved(db: DatabaseSync, from: string, to: string): void {
  for (const table of ["usage", "usage_mark", "usage_read"])
    db.prepare(
      `UPDATE OR REPLACE ${table} SET did = (SELECT id FROM did WHERE kind = 'ticket' AND ticket = ?1 AND gone_at IS NULL)
       WHERE did IN (SELECT id FROM did WHERE ticket = ?2 AND gone_at IS NOT NULL)`,
    ).run(to, from);
}

function some(sum: Sum | undefined): Sum | null {
  return sum === undefined || (sum.tokens ?? 0) === 0 ? null : { ...sum };
}

export function itemSum(db: DatabaseSync, did: number): Sum | null {
  return some(one<Sum>(db, `SELECT ${SUMS} FROM usage u WHERE u.did = ?`, did));
}

const ON_TICKET = "FROM did d JOIN usage u ON u.did = d.id WHERE d.ticket = ?";

export function ticketSum(db: DatabaseSync, ticket: string): Sum | null {
  return some(one<Sum>(db, `SELECT ${SUMS} ${ON_TICKET}`, ticket));
}

const DEAREST = "ORDER BY cost DESC, tokens DESC";

export function ticketItems(db: DatabaseSync, ticket: string): (Sum & { did: number | null })[] {
  return all(
    db,
    `SELECT CASE WHEN d.kind = 'ticket' OR d.gone_at IS NOT NULL THEN NULL ELSE d.id END AS did, ${SUMS}
     ${ON_TICKET} GROUP BY 1 ORDER BY did IS NULL, cost DESC, tokens DESC`,
    ticket,
  );
}

export function modelSums(db: DatabaseSync, scope: { ticket: string } | { from: string }): (Sum & { model: string })[] {
  if ("ticket" in scope)
    return all(db, `SELECT u.model, ${SUMS} ${ON_TICKET} GROUP BY u.model ${DEAREST}`, scope.ticket);
  return all(db, `SELECT u.model, ${SUMS} FROM usage u WHERE u.at >= ? GROUP BY u.model ${DEAREST}`, scope.from);
}

const LINE =
  "CASE WHEN u.label IS NOT NULL THEN u.label WHEN u.settled = 0 AND u.did IS NULL THEN 'pending' ELSE 'unassigned' END";

export function ticketSums(db: DatabaseSync, from: string): TicketSum[] {
  return all(
    db,
    `SELECT t.id AS ticket, CASE WHEN t.id IS NULL THEN ${LINE} END AS line, t.title AS title, ${SUMS}
     FROM usage u LEFT JOIN did d ON d.id = u.did LEFT JOIN ticket t ON t.id = d.ticket WHERE u.at >= ? GROUP BY 1, 2
     ORDER BY t.id IS NULL, line IN ('pending', 'unassigned'), line = 'unassigned', cost DESC, tokens DESC`,
    from,
  );
}

export function looseSessions(db: DatabaseSync, line: LooseLine): (Sum & { session: string; at: string })[] {
  return all(
    db,
    `SELECT u.session, max(u.at) AS at, ${SUMS} FROM usage u LEFT JOIN did d ON d.id = u.did
     LEFT JOIN ticket t ON t.id = d.ticket WHERE t.id IS NULL AND ${LINE} = ? GROUP BY u.session ORDER BY 2 DESC`,
    line,
  );
}

export function tenMinuteSums(db: DatabaseSync, from: string): { at: string; tokens: number; cost: number | null }[] {
  return all(
    db,
    `SELECT substr(u.at, 1, 15) || '0:00Z' AS at, ${SUMS} FROM usage u WHERE u.at >= ? GROUP BY 1 ORDER BY 1`,
    from,
  );
}

export function totalSum(db: DatabaseSync, from: string): Sum | null {
  return some(one<Sum>(db, `SELECT ${SUMS} FROM usage u WHERE u.at >= ?`, from));
}

export function money(cost: number): string {
  if (cost > 0 && cost < 0.01) return "<$0.01";
  if (cost < 1000) return `$${cost.toFixed(2)}`;
  return `$${Math.round(cost).toLocaleString("en-US")}`;
}

export function axisMoney(cost: number): string {
  return cost >= 10 || cost === 0 ? `$${Math.round(cost).toLocaleString("en-US")}` : money(cost);
}

const UNITS: [number, string][] = [
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
];

export function amount(tokens: number): string {
  for (const [size, unit] of UNITS) {
    const n = tokens / size;
    if (n >= 0.9995) return `${n >= 100 ? Math.round(n) : Math.round(n * 10) / 10}${unit}`;
  }
  return String(tokens);
}

export function pair(sum: Sum, separator = " · "): string {
  const tokens = `${amount(sum.tokens)} tokens`;
  return sum.cost === null ? tokens : `≈ ${money(sum.cost)}${separator}${tokens}`;
}

export function tokenTypes(sum: Sum): string {
  return [
    `input ${amount(sum.input)}`,
    `cache write ${amount(sum.cache_write)}`,
    `cache read ${amount(sum.cache_read)}`,
    `output ${amount(sum.output)}`,
  ].join(" · ");
}
