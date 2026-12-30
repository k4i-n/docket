import type { DatabaseSync } from "node:sqlite";
import type { Ctx } from "./commands.ts";
import { all, one, transaction } from "./db.ts";
import { priceOf, type Tokens } from "./prices.ts";
import { DocketError, nowIso } from "./util.ts";

export type Call = Tokens & {
  agent: string;
  id: string;
  session: string;
  at: string;
  model: string;
  speed: string | null;
  cost: number | null;
  item: string | null;
};
export type Sum = Tokens & { tokens: number; cost: number | null };
export type Finder = (key: string) => number;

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

export function store(db: DatabaseSync, calls: Call[], find: Finder): { new: number; known: number } {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO usage(agent, id, session, at, model, input, cache_write, cache_write_1h, cache_read, output, cost, did)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, coalesce(?,
       (SELECT did FROM usage_mark WHERE session = ? AND at >= ? ORDER BY at, id LIMIT 1)))`,
  );
  return transaction(db, () => {
    let added = 0;
    for (const c of calls) {
      const cost = c.cost ?? priceOf(c.model, c, c.speed === "fast");
      const did = c.item === null ? null : find(c.item);
      const counts = COUNTS.map((k) => c[k]);
      added += Number(
        insert.run(c.agent, c.id, c.session, c.at, c.model, ...counts, cost, did, c.session, c.at).changes,
      );
    }
    return { new: added, known: calls.length - added };
  });
}

export function mark(ctx: Ctx, session: string, did: number): void {
  const at = nowIso(ctx.now);
  transaction(ctx.db, () => {
    ctx.db.prepare("INSERT INTO usage_mark(session, at, did) VALUES (?, ?, ?)").run(session, at, did);
    ctx.db.prepare("UPDATE usage SET did = ? WHERE session = ? AND did IS NULL AND at <= ?").run(did, session, at);
  });
}

export function keepRemoved(db: DatabaseSync, from: string, to: string): void {
  for (const table of ["usage", "usage_mark"])
    db.prepare(
      `UPDATE ${table} SET did = (SELECT id FROM did WHERE kind = 'ticket' AND ticket = ?1 AND gone_at IS NULL)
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

export function ticketSums(db: DatabaseSync, from: string): (Sum & { ticket: string | null; title: string | null })[] {
  return all(
    db,
    `SELECT t.id AS ticket, t.title AS title, ${SUMS} FROM usage u LEFT JOIN did d ON d.id = u.did
     LEFT JOIN ticket t ON t.id = d.ticket WHERE u.at >= ? GROUP BY t.id ORDER BY t.id IS NULL, cost DESC, tokens DESC`,
    from,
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
