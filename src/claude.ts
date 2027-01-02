import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { one, transaction } from "./db.ts";
import { type Call, type Label, settle, store } from "./usage.ts";

export type UsageInput = { transcript_path?: unknown; hook_event_name?: unknown; session_id?: unknown };

type Entry = {
  type?: unknown;
  sessionId?: unknown;
  agentId?: unknown;
  timestamp?: unknown;
  message?: {
    id?: unknown;
    model?: unknown;
    usage?: {
      input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      output_tokens?: number;
      cache_creation?: { ephemeral_1h_input_tokens?: number } | null;
      speed?: string | null;
    };
  };
};

const NEWLINE = 10;

function newLines(path: string, offset: number): { lines: string[]; end: number } {
  const file = openSync(path, "r");
  try {
    const size = fstatSync(file).size;
    const from = offset > size ? 0 : offset;
    const bytes = Buffer.alloc(size - from);
    const read = readSync(file, bytes, 0, bytes.length, from);
    const end = bytes.subarray(0, read).lastIndexOf(NEWLINE) + 1;
    return { lines: bytes.toString("utf8", 0, end).split("\n"), end: from + end };
  } finally {
    closeSync(file);
  }
}

function callOf(line: string, since: string): Call | null {
  if (!line.includes('"usage"')) return null;
  let entry: Entry;
  try {
    entry = JSON.parse(line) as Entry;
  } catch {
    return null;
  }
  const { message, sessionId, agentId, timestamp } = entry;
  const usage = message?.usage;
  if (entry.type !== "assistant" || !usage) return null;
  if (typeof message.id !== "string" || typeof message.model !== "string") return null;
  if (typeof sessionId !== "string" || typeof timestamp !== "string" || timestamp < since) return null;
  const call: Call = {
    agent: "claude-code",
    id: message.id,
    session: sessionId,
    thread: typeof agentId === "string" ? agentId : "",
    at: timestamp,
    model: message.model,
    input: usage.input_tokens ?? 0,
    cache_write: usage.cache_creation_input_tokens ?? 0,
    cache_write_1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    cache_read: usage.cache_read_input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    speed: usage.speed ?? null,
    cost: null,
    item: null,
  };
  return call.input + call.cache_write + call.cache_read + call.output === 0 ? null : call;
}

function transcripts(path: string): string[] {
  const folder = join(path.replace(/\.jsonl$/, ""), "subagents");
  if (!existsSync(folder)) return [path];
  const nested = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".jsonl"));
  return [path, ...nested.map((f) => join(folder, f))];
}

function readTranscripts(db: DatabaseSync, path: string, now: Date, label: Label | null): void {
  const since = one<{ value: string }>(db, "SELECT value FROM meta WHERE key = 'usage_since'")?.value ?? "";
  for (const file of transcripts(path)) {
    const offset = one<{ offset: number }>(db, "SELECT offset FROM usage_log WHERE path = ?", file)?.offset ?? 0;
    const { lines, end } = newLines(file, offset);
    if (end === offset) continue;
    const calls = lines.map((l) => callOf(l, since)).filter((c) => c !== null);
    transaction(db, () => {
      store({ db, now }, calls, () => 0, label);
      db.prepare("INSERT OR REPLACE INTO usage_log(path, offset) VALUES (?, ?)").run(file, end);
    });
  }
}

export function readUsage(db: DatabaseSync, input: UsageInput, now: Date, label: Label | null = null): void {
  const path = input.transcript_path;
  if (typeof path === "string" && existsSync(path)) readTranscripts(db, path, now, label);
  if (input.hook_event_name === "SessionEnd" && typeof input.session_id === "string") settle(db, input.session_id);
}
