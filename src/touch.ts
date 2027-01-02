import { existsSync, readdirSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import type { Ctx } from "./commands.ts";
import { ticketDidRow } from "./entity.ts";
import { withoutHeredocs } from "./gate.ts";
import { giveToThread, mark, markRead, seen } from "./usage.ts";

export type PostToolInput = {
  session_id?: unknown;
  agent_id?: unknown;
  tool_name?: unknown;
  tool_input?: { command?: unknown; file_path?: unknown; notebook_path?: unknown };
  tool_response?: { stdout?: unknown; stderr?: unknown };
  duration_ms?: unknown;
  cwd?: unknown;
};

const WRITES = ["Edit", "Write", "NotebookEdit"];
// The hook starts this long after the command ended, at most.
const HOOK_LAG_MS = 2_000;

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function ticketOfFile(root: string, path: string): string | null {
  const [id = "", ...inside] = normalize(path)
    .slice(root.length + 1)
    .split(sep);
  return normalize(path).startsWith(root + sep) && inside.length > 0 ? id : null;
}

function toolFile(input: PostToolInput): string {
  return text(input.tool_input?.file_path) || text(input.tool_input?.notebook_path);
}

export function concernsTickets(root: string, input: PostToolInput): boolean {
  return input.tool_name === "Bash" || ticketOfFile(root, toolFile(input)) !== null;
}

function namedTickets(root: string, home: string, command: string): string[] {
  const full = command.replace(/(^|[\s"'=:(])~(?=\/)/g, `$1${home}`).replace(/\$HOME\b|\$\{HOME\}/g, home);
  const parts = full.split(root + sep).slice(1);
  return [...new Set(parts.map((p) => /^[^/\s"'`;|&()<>*?$\\]+/.exec(p)?.[0] ?? "").filter((id) => id !== ""))];
}

function lastChange(path: string): number {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.ctimeMs;
  const inside = readdirSync(path)
    .filter((name) => !name.startsWith("."))
    .map((name) => lastChange(join(path, name)));
  return Math.max(stat.ctimeMs, ...inside);
}

function touchedByCommand(
  ctx: Ctx,
  command: string,
  home: string,
  from: number,
): { changed: string[]; read: string[] } {
  const changes = namedTickets(ctx.files, home, command)
    .filter((id) => existsSync(join(ctx.files, id)))
    .map((id) => ({ id, at: lastChange(join(ctx.files, id)) }))
    .filter((c) => c.at >= from)
    .sort((a, b) => a.at - b.at);
  return { changed: changes.map((c) => c.id), read: namedTickets(ctx.files, home, withoutHeredocs(command)) };
}

export function touch(ctx: Ctx, input: PostToolInput, home: string): void {
  const session = text(input.session_id);
  if (session === "") return;
  const thread = text(input.agent_id);
  const didOf = (id: string) => ticketDidRow(ctx, id, "ticket")?.id;
  const change = (id: string) => {
    const did = didOf(id);
    if (did !== undefined) mark(ctx, session, did, thread);
  };
  const read = (id: string) => {
    const did = didOf(id);
    if (did !== undefined) markRead(ctx, session, did);
  };
  seen(ctx.db, session, ctx.now);
  if (input.tool_name !== "Bash") {
    const id = ticketOfFile(ctx.files, toolFile(input));
    if (id === null) return;
    if (WRITES.includes(text(input.tool_name))) change(id);
    else read(id);
    return;
  }
  const command = text(input.tool_input?.command);
  const ran = typeof input.duration_ms === "number" ? input.duration_ms : 0;
  const from = ctx.now.getTime() - ran - HOOK_LAG_MS;
  // A subagent's docket commands carry only the session's id, so their marks are moved to it here.
  if (thread !== "" && /\bdocket\b/.test(command)) giveToThread(ctx.db, session, thread, new Date(from));
  const touched = touchedByCommand(ctx, command, home, from);
  for (const id of touched.changed) change(id);
  for (const id of touched.read) if (!touched.changed.includes(id)) read(id);
}
