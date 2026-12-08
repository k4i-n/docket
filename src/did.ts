import type { DatabaseSync } from "node:sqlite";
import { one } from "./db.ts";
import { DocketError } from "./util.ts";

export const DID_KINDS = ["ticket", "gate", "item", "wait", "draft", "step", "note", "file", "answer"] as const;
export type DidKind = (typeof DID_KINDS)[number];
export type RowKind = Exclude<DidKind, "ticket" | "gate">;
export type DidRow = {
  id: number;
  kind: DidKind;
  row: number | null;
  ticket: string | null;
  gone_at: string | null;
  n: number | null;
  rev: number;
  label: string | null;
};

export const DID_PATTERN = /^d#(\d+)$/i;

export function isDid(given: string): boolean {
  return DID_PATTERN.test(given.trim());
}

export function didText(id: number): string {
  return `d#${id}`;
}

export function didRow(db: DatabaseSync, id: number): DidRow | undefined {
  return one<DidRow>(db, "SELECT * FROM did WHERE id = ?", id);
}

export function findDid(db: DatabaseSync, given: string): DidRow {
  const m = DID_PATTERN.exec(given.trim());
  if (m === null) throw new DocketError(`${given} is not a d# id (d#2047)`);
  const found = didRow(db, Number(m[1]));
  if (found === undefined) throw new DocketError(`no d#${m[1]} (plate lists open rows by d#)`);
  return found;
}

export function rowDid(db: DatabaseSync, kind: RowKind, row: number): number | null {
  return (
    one<{ id: number }>(db, "SELECT id FROM did WHERE kind = ? AND row = ? AND gone_at IS NULL", kind, row)?.id ?? null
  );
}

export function ticketDid(db: DatabaseSync, kind: "ticket" | "gate", ticket: string): number | null {
  return (
    one<{ id: number }>(
      db,
      "SELECT max(id) AS id FROM did WHERE kind = ? AND ticket = ? AND gone_at IS NULL",
      kind,
      ticket,
    )?.id ?? null
  );
}

export type Dids = {
  row: (kind: RowKind, row: number) => string;
  ticket: (kind: "ticket" | "gate", ticket: string) => string;
};

export function dids(db: DatabaseSync): Dids {
  const seen = new Map<string, number | null>();
  const cached = (key: string, look: () => number | null): string => {
    if (!seen.has(key)) seen.set(key, look());
    const id = seen.get(key) ?? null;
    return id === null ? "d#?" : didText(id);
  };
  return {
    row: (kind, row) => cached(`${kind}:${row}`, () => rowDid(db, kind, row)),
    ticket: (kind, ticket) => cached(`${kind}:${ticket}`, () => ticketDid(db, kind, ticket)),
  };
}

type Args = Record<string, unknown>;
const TICKET_ARGS = ["id", "ticket", "into"];
const STEP_ARGS = ["after"];
const DRAFT_ARGS = ["label", "draft"];

export function goneError(db: DatabaseSync, d: DidRow): DocketError {
  const moved =
    d.kind === "ticket" && d.ticket !== null
      ? one<{ value: string }>(db, "SELECT value FROM meta WHERE key = ?", `moved-id:${d.ticket}`)?.value
      : undefined;
  if (moved !== undefined) return new DocketError(`${didText(d.id)} was ${d.ticket}, now ${moved}`);
  return new DocketError(`${didText(d.id)} is gone: its ${d.kind} was deleted`);
}

export function findLiveDid(db: DatabaseSync, given: string): DidRow {
  const d = findDid(db, given);
  if (d.gone_at !== null) throw goneError(db, d);
  return d;
}

function sameOwner(a: string, b: string): boolean {
  const plain = (v: string) => v.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
  return plain(a) === plain(b);
}

function stepOf(db: DatabaseSync, d: DidRow): { ticket_id: string; n: number | null } {
  const s = one<{ ticket_id: string; n: number | null }>(db, "SELECT ticket_id, n FROM step WHERE id = ?", d.row ?? 0);
  if (s === undefined) throw new DocketError(`${didText(d.id)} is gone: its step was deleted`);
  return s;
}

function draftOf(db: DatabaseSync, d: DidRow): { owner: string; label: string } {
  const dr = one<{ owner: string; label: string }>(
    db,
    "SELECT coalesce(ticket_id, item) AS owner, label FROM draft WHERE id = ?",
    d.row ?? 0,
  );
  if (dr === undefined) throw new DocketError(`${didText(d.id)} is gone: its draft was deleted`);
  return dr;
}

function rowTicket(db: DatabaseSync, d: DidRow): string | null {
  if (d.ticket !== null) return d.ticket;
  const table = d.kind === "answer" ? "event" : d.kind;
  return one<{ t: string | null }>(db, `SELECT ticket_id AS t FROM ${table} WHERE id = ?`, d.row ?? 0)?.t ?? null;
}

function ticketOf(db: DatabaseSync, d: DidRow, path: string, args: Args): string {
  if (d.kind === "ticket") return d.ticket ?? "";
  if (d.kind === "step" && (path.includes("{n}") || args.n !== undefined)) return stepOf(db, d).ticket_id;
  if (d.kind === "draft" && (path.includes("{label}") || args.label !== undefined)) {
    const dr = draftOf(db, d);
    if (isDid(String(args.label ?? ""))) args.label = dr.label;
    return dr.owner;
  }
  const on = rowTicket(db, d);
  throw new DocketError(
    `${didText(d.id)} is a ${d.kind}${on === null ? "" : ` on ${on}`}: give a ticket id or a ticket's d#${on === null ? "" : ` (${on})`}; docket item show ${didText(d.id)} reads the ${d.kind}`,
  );
}

function stepNumber(db: DatabaseSync, given: string, ticket: unknown): number {
  const d = findLiveDid(db, given);
  if (d.kind !== "step") throw new DocketError(`${didText(d.id)} is a ${d.kind}, not a step`);
  const s = stepOf(db, d);
  if (typeof ticket === "string" && ticket !== s.ticket_id)
    throw new DocketError(`${didText(d.id)} is a step on ${s.ticket_id}, not on ${ticket}`);
  if (s.n === null) throw new DocketError(`${didText(d.id)} is a dropped step: bring it back first`);
  return s.n;
}

export function resolveDids(db: DatabaseSync, path: string, args: Args): void {
  for (const name of TICKET_ARGS) {
    const value = args[name];
    if (typeof value !== "string" || !isDid(value)) continue;
    args[name] = ticketOf(db, findLiveDid(db, value), path, args);
  }
  for (const name of STEP_ARGS) {
    const value = args[name];
    if (typeof value === "string" && isDid(value)) args[name] = stepNumber(db, value, args.id);
  }
  for (const name of DRAFT_ARGS) {
    const value = args[name];
    if (typeof value !== "string" || !isDid(value)) continue;
    const d = findLiveDid(db, value);
    if (d.kind !== "draft") throw new DocketError(`${didText(d.id)} is a ${d.kind}, not a draft`);
    const dr = draftOf(db, d);
    if (typeof args.id === "string" && !sameOwner(args.id, dr.owner))
      throw new DocketError(`${didText(d.id)} is a draft on ${dr.owner}, not on ${args.id}`);
    args[name] = dr.label;
  }
}
