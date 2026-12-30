import type { DatabaseSync } from "node:sqlite";
import type { Ctx } from "./commands.ts";
import { all } from "./db.ts";
import { DocketError, nowIso } from "./util.ts";

const KEEP_MS = 24 * 3_600_000;
const MAX_MESSAGE = 20_000;
const NOT_TYPED = /^\s*<(task-notification|command-name|command-message|local-command)/;

function flat(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
}

function holds(message: string, words: string): boolean {
  const wordy = (ch: string | undefined) => ch !== undefined && /[a-z0-9]/.test(ch);
  for (let at = message.indexOf(words); at !== -1; at = message.indexOf(words, at + 1)) {
    const before = wordy(message[at - 1]) && wordy(words[0]);
    const after = wordy(message[at + words.length]) && wordy(words.at(-1));
    if (!before && !after) return true;
  }
  return false;
}

function forget(db: DatabaseSync, now: Date): void {
  db.prepare("DELETE FROM said WHERE at < ?").run(new Date(now.getTime() - KEEP_MS).toISOString());
}

export function hear(ctx: Ctx, session: string, text: string): void {
  forget(ctx.db, ctx.now);
  if (text.trim() === "" || NOT_TYPED.test(text)) return;
  ctx.db
    .prepare("INSERT INTO said(session, at, text) VALUES (?, ?, ?)")
    .run(session, nowIso(ctx.now), text.slice(0, MAX_MESSAGE));
}

export function checkSaid(ctx: Ctx, words: string, since: string | null): void {
  const wanted = flat(words);
  if (wanted === "") throw new DocketError("said is empty: quote the human's own words");
  forget(ctx.db, ctx.now);
  const messages = all<{ text: string }>(ctx.db, "SELECT text FROM said WHERE at >= ?", since ?? "");
  if (messages.some((m) => holds(flat(m.text), wanted))) return;
  throw new DocketError(
    "no message typed since the gate opened holds those words: quote the human exactly, or leave the gate to them on the dashboard",
  );
}
