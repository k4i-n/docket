import type { DatabaseSync } from "node:sqlite";
import type { Ctx } from "./commands.ts";
import { all } from "./db.ts";
import { DocketError, nowIso } from "./util.ts";

const KEEP_MS = 24 * 3_600_000;
const MAX_MESSAGE = 20_000;
const NOT_TYPED = /^\s*(?:\/[\w:-]+(?:\s|$)|<(?:task-notification|command-name|command-message|local-command))/;

function flat(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
}

function bare(text: string): string {
  return flat(text)
    .replace(/^\d+[.)]\s+/, "")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function sentences(text: string): string[] {
  return text
    .split(/\n|(?<=[.!?])\s+|(?<=[。！？])/)
    .map(bare)
    .filter((part) => part !== "");
}

function holds(message: string, said: string): boolean {
  if (bare(message) === bare(said)) return true;
  const words = sentences(said);
  const parts = sentences(message);
  return parts.some((_, at) => words.every((w, i) => parts[at + i] === w));
}

export function forget(db: DatabaseSync, now: Date): void {
  db.prepare("DELETE FROM said WHERE at < ?").run(new Date(now.getTime() - KEEP_MS).toISOString());
}

export function hear(ctx: Ctx, session: string, text: string): void {
  forget(ctx.db, ctx.now);
  if (text.trim() === "" || NOT_TYPED.test(text)) return;
  ctx.db
    .prepare("INSERT INTO said(session, at, text) VALUES (?, ?, ?)")
    .run(session, nowIso(ctx.now), text.slice(0, MAX_MESSAGE));
}

export function checkSaid(ctx: Ctx, words: string, since: string | null, session: string | null): void {
  if (bare(words) === "") throw new DocketError("said is empty: quote the human's own words");
  forget(ctx.db, ctx.now);
  const messages = all<{ text: string }>(
    ctx.db,
    "SELECT text FROM said WHERE at >= ?1 AND (?2 IS NULL OR session = ?2) ORDER BY id DESC",
    since ?? "",
    session,
  );
  if (messages.some((m) => holds(m.text, words))) return;
  throw new DocketError(
    "no message typed in this session since the gate opened has that sentence: quote a whole sentence the human typed, or leave the gate to them on the dashboard",
  );
}
