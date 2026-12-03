#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type Args, COMMAND_KEYS, params, ROUTES } from "./api.ts";
import type { Ctx, Result } from "./commands.ts";
import * as commands from "./commands.ts";
import { DEFAULTS, dbPath, loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { filesRoot } from "./files.ts";
import { gate, type StopInput } from "./gate.ts";
import { itemByRef } from "./items.ts";
import { type PostToolInput, record } from "./record.ts";
import { addScript, removeScript, setScript } from "./scripts.ts";
import { serve } from "./serve.ts";
import * as service from "./service.ts";
import { tokenPath } from "./token.ts";
import { DocketError } from "./util.ts";
import { addWorkspace, removeWorkspace } from "./workspaces.ts";

export type Io = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => string;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  system?: service.System;
};

const USAGE = `usage: docket <command> [args] [--json] [--db <path>]
read:   plate [--all] | ticket <id> [-n <log lines>] [--full] [--draft <label>] | item <item> | note <id> <title>
        search <words> [-n 10] | day [YYYY-MM-DD|yesterday] [--show work|attention|auto|all] | sources
rows:   done <row id> [--file <sent text> | --stdin] [--ref <permalink>] [--channel <c>] [--at <when>] [--evidence <url>] [--answer <reply>]
        later <row id> [--for 1d] | drop <row id> [--why <text>] | reopen <row id> | start <row id>
        (row ids as plate shows them: item 1913, wait 13, ENG-42#3, ENG-42/<draft label>)
write:  ticket-new <id> <title> [--dir todo] | set <id> <field> <value> [<field> <value> ...]
        (fields: title status repo worktree branch gate next owner priority updated dir order rename)
        step add <id> <title> [--after <n>] [--date <day>] [--description <text>] | step edit <id> <n> [title] [...]
        log <id> [text] [--kind log] [--ref <url>] [--question <q>] | note-save <id> <title> (--file <path> | --stdin)
        draft <id | item url> <label> (--file <path> | --stdin) [--channel <c>] [--send-at <when>] [--item <url>]
        [--verdict approve|request_changes|comment] [--comments <json file of [{path, line, body}]>] [--internal]
        wait <id> <who> <url> [--ping-after 1d] | ask <item> <question> | attach <item> [ticket]
sync:   item put --stdin | fetch [source] | source <name> [--cursor <c>] [--error <text>]
        match <id> <label> --ref <url> (--file | --stdin) | backup
setup:  config [key] [json] | source add <name> --every 5m -- <program> [args] | source remove <name>
        source set <name> [--on | --off] [--every 5m] [--section <title>] | slack add|remove <workspace>
        backups | restore <name> | import --root <dir> [--apply] | file import-refs --from <root> [--apply]
serve:  serve [--port 7420] [--lan-host <name>.local] | service install [--port 7420] [--lan-host <name>.local, kept on reinstall, "" removes it] | service status | service uninstall
hooks:  plate --hook | record-gate --hook | record --hook | mcp-headers`;

const OPTIONS = {
  json: { type: "boolean" },
  apply: { type: "boolean" },
  full: { type: "boolean" },
  stdin: { type: "boolean" },
  db: { type: "string" },
  root: { type: "string" },
  kind: { type: "string" },
  source: { type: "string" },
  ref: { type: "string" },
  file: { type: "string" },
  channel: { type: "string" },
  item: { type: "string" },
  verdict: { type: "string" },
  comments: { type: "string" },
  at: { type: "string" },
  question: { type: "string" },
  internal: { type: "boolean" },
  all: { type: "boolean" },
  "ping-after": { type: "string" },
  "send-at": { type: "string" },
  every: { type: "string" },
  on: { type: "boolean" },
  off: { type: "boolean" },
  section: { type: "string" },
  as: { type: "string" },
  from: { type: "string" },
  hook: { type: "boolean" },
  cursor: { type: "string" },
  error: { type: "string" },
  evidence: { type: "string" },
  for: { type: "string" },
  port: { type: "string" },
  "lan-host": { type: "string" },
  dir: { type: "string" },
  date: { type: "string" },
  after: { type: "string" },
  description: { type: "string" },
  show: { type: "string" },
  why: { type: "string" },
  answer: { type: "string" },
  draft: { type: "string" },
  n: { type: "string", short: "n" },
} as const;

type Values = {
  json?: boolean;
  apply?: boolean;
  full?: boolean;
  stdin?: boolean;
  db?: string;
  root?: string;
  kind?: string;
  source?: string;
  ref?: string;
  file?: string;
  channel?: string;
  item?: string;
  verdict?: string;
  comments?: string;
  at?: string;
  question?: string;
  internal?: boolean;
  all?: boolean;
  "ping-after"?: string;
  "send-at"?: string;
  every?: string;
  on?: boolean;
  off?: boolean;
  section?: string;
  as?: string;
  from?: string;
  hook?: boolean;
  cursor?: string;
  error?: string;
  evidence?: string;
  for?: string;
  port?: string;
  "lan-host"?: string;
  dir?: string;
  date?: string;
  after?: string;
  description?: string;
  show?: string;
  why?: string;
  answer?: string;
  draft?: string;
  n?: string;
};

type Call = { route: string; args: Args };
type Handler = (args: string[], values: Values, io: Io) => Call;

const c = (route: string, args: Args = {}): Call => ({ route, args });

function arg(args: string[], index: number, usage: string): string {
  const value = args[index];
  if (value === undefined) throw new DocketError(`usage: docket ${usage}`);
  return value;
}

function rowArg(args: string[], usage: string): string {
  const row = args.join(" ").trim();
  if (row === "") throw new DocketError(`usage: docket ${usage}`);
  return row;
}

function count(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new DocketError(`-n takes a positive integer, not ${value}`);
  return n;
}

function body(values: Values, io: Io): string {
  if (values.file !== undefined) {
    if (!existsSync(values.file)) throw new DocketError(`--file ${values.file} does not exist`);
    return readFileSync(values.file, "utf8");
  }
  if (values.stdin) return io.readStdin();
  throw new DocketError("give the text with --file <path> or --stdin");
}

function jsonFile(path: string): unknown {
  if (!existsSync(path)) throw new DocketError(`--comments ${path} does not exist`);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new DocketError(`--comments ${path} is not JSON`);
  }
}

function root(values: Values): string {
  if (values.root === undefined) throw new DocketError("give the markdown folder with --root <dir>");
  return values.root;
}

function lines(text: string): unknown[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        throw new DocketError(`line ${index + 1}: not JSON`);
      }
    });
}

function configValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new DocketError(`config value must be JSON, e.g. '"Europe/Berlin"' or '["a","b"]'`);
  }
}

const SET_NUMBERS = ["order"];

function setArgs(args: string[], usage: string): Args {
  const [id, ...pairs] = args;
  if (id === undefined || pairs.length === 0 || pairs.length % 2 !== 0) throw new DocketError(`usage: docket ${usage}`);
  const fields: Args = { id };
  for (let i = 0; i < pairs.length; i += 2) {
    const field = pairs[i] as string;
    const value = pairs[i + 1] as string;
    if (!SET_NUMBERS.includes(field)) {
      fields[field] = value;
      continue;
    }
    const place = value === "-" ? 0 : Number(value);
    if (!Number.isInteger(place) || place < 0)
      throw new DocketError(`${field} is a place from 1, or 0 or - to take it out`);
    fields[field] = place;
  }
  return fields;
}

const COMMANDS: Record<string, Handler> = {
  plate: (_a, v) => c("plate", { all: v.all === true, ...(v.as === undefined ? {} : { agent: v.as }) }),
  ticket: (a, v) =>
    c("ticket", {
      id: arg(a, 0, "ticket <id> [-n <log lines>] [--full] [--draft <label>]"),
      ...(v.n === undefined ? {} : { log: count(v.n, 5) }),
      full: v.full === true,
      ...(v.draft === undefined ? {} : { draft: v.draft }),
    }),
  note: (a) => c("note", { id: arg(a, 0, "note <id> <title>"), title: arg(a, 1, "note <id> <title>") }),
  search: (a, v) => c("search", { q: a.join(" "), n: count(v.n, 10) }),
  day: (a, v) =>
    c("day", { ...(a[0] === undefined ? {} : { date: a[0] }), ...(v.show === undefined ? {} : { show: v.show }) }),
  sources: () => c("sources"),
  done: (a, v, io) =>
    c("done", {
      row: rowArg(a, "done <row id>"),
      ...(v.file !== undefined || v.stdin ? { sent_text: body(v, io) } : {}),
      ...(v.ref === undefined ? {} : { sent_ref: v.ref }),
      ...(v.channel === undefined ? {} : { channel: v.channel }),
      ...(v.at === undefined ? {} : { at: v.at }),
      ...(v.evidence === undefined ? {} : { evidence: v.evidence }),
      ...(v.answer === undefined ? {} : { answer: v.answer }),
    }),
  later: (a, v) =>
    c("later", { row: rowArg(a, "later <row id> [--for 1d]"), ...(v.for === undefined ? {} : { for: v.for }) }),
  drop: (a, v) =>
    c("drop", { row: rowArg(a, "drop <row id> [--why <text>]"), ...(v.why === undefined ? {} : { why: v.why }) }),
  reopen: (a) => c("reopen", { row: rowArg(a, "reopen <row id>") }),
  start: (a) => c("start", { row: rowArg(a, "start <row id>") }),
  "ticket-new": (a, v) => {
    const usage = "ticket-new <id> <title>";
    return c("ticket_new", {
      id: arg(a, 0, usage),
      title: a.slice(1).join(" ") || arg(a, 1, usage),
      dir: v.dir ?? "todo",
    });
  },
  set: (a) => c("ticket_set", setArgs(a, "set <id> <field> <value> [<field> <value> ...]")),
  step: (a, v) => {
    const usage =
      "step add <id> <title> [--after <n>] [--date <day>] [--description <text>] | step edit <id> <n> [title] [--after <n>] [--date <day>] [--description <text>]";
    const sub = arg(a, 0, usage);
    const extra = {
      ...(v.after === undefined ? {} : { after: Number(v.after) }),
      ...(v.date === undefined ? {} : { on: v.date }),
      ...(v.description === undefined ? {} : { description: v.description }),
    };
    if (sub === "add")
      return c("step", { id: arg(a, 1, usage), title: a.slice(2).join(" ") || arg(a, 2, usage), ...extra });
    if (sub !== "edit") throw new DocketError(`usage: docket ${usage}`);
    const title = a.slice(3).join(" ");
    return c("step", {
      id: arg(a, 1, usage),
      n: Number(arg(a, 2, usage)),
      ...(title === "" ? {} : { title }),
      ...extra,
    });
  },
  log: (a, v) => {
    const text = a.slice(1).join(" ");
    return c("log", {
      id: arg(a, 0, "log <id> <text>"),
      ...(text === "" && v.ref !== undefined ? {} : { text }),
      ...(v.kind === undefined ? {} : { kind: v.kind }),
      source: v.source ?? "agent",
      ...(v.ref === undefined ? {} : { url: v.ref }),
      ...(v.question === undefined ? {} : { question: v.question }),
    });
  },
  "note-save": (a, v, io) => {
    const usage = "note-save <id> <title> (--file <path> | --stdin)";
    return c("note_save", {
      id: arg(a, 0, usage),
      title: arg(a, 1, usage),
      body: body(v, io),
      kind: v.kind ?? "detail",
    });
  },
  draft: (a, v, io) => {
    const usage = "draft <id> <label> (--file <path> | --stdin)";
    return c("draft_save", {
      id: arg(a, 0, usage),
      label: arg(a, 1, usage),
      body: body(v, io),
      ...(v.channel === undefined ? {} : { channel: v.channel }),
      ...(v["send-at"] === undefined ? {} : { send_at: v["send-at"] }),
      ...(v.item === undefined ? {} : { item: v.item }),
      ...(v.verdict === undefined ? {} : { verdict: v.verdict }),
      ...(v.comments === undefined ? {} : { comments: jsonFile(v.comments) }),
      ...(v.internal === undefined ? {} : { internal: true }),
    });
  },
  wait: (a, v) => {
    const usage = "wait <id> <who> <url> [--ping-after 1d]";
    return c("wait_add", {
      ticket: arg(a, 0, usage),
      who: arg(a, 1, usage),
      url: arg(a, 2, usage),
      ping_after: v["ping-after"],
    });
  },
  ask: (a) => c("ask", { item: arg(a, 0, "ask <item> <question>"), question: a.slice(1).join(" ") }),
  attach: (a) =>
    c("attach", { item: arg(a, 0, "attach <item> [ticket]"), ...(a[1] === undefined ? {} : { ticket: a[1] }) }),
  item: (a, v, io) => {
    if (a[0] === "put") return c("item_put", { items: lines(body(v, io)) });
    return c("item", { key: arg(a, 0, "item <item> | item put --stdin") });
  },
  fetch: (a) => c("fetch", a[0] === undefined ? {} : { source: a[0] }),
  source: (a, v) =>
    c("source_status", {
      name: arg(a, 0, "source <name> [--cursor <c>] [--error <text>]"),
      cursor: v.cursor,
      error: v.error,
    }),
  match: (a, v, io) => {
    const usage = "match <id> <label> --ref <url> (--file | --stdin)";
    if (v.ref === undefined) throw new DocketError("give the sent message's permalink with --ref <url>");
    return c("match", { id: arg(a, 0, usage), label: arg(a, 1, usage), sent_text: body(v, io), sent_ref: v.ref });
  },
  backup: () => c("backup"),
  config: (a) => {
    if (a[0] === undefined) return c("config");
    if (a[1] === undefined) return c("config", { key: a[0] });
    return c("config_set", { key: a[0], value: configValue(a[1]) });
  },
  slack: () => {
    throw new DocketError("usage: docket slack add <workspace> | docket slack remove <workspace>");
  },
  backups: () => c("backups"),
  restore: (a) => c("restore", { name: arg(a, 0, "restore <backup name>") }),
  import: (_a, v) => c("import", { root: root(v), apply: v.apply === true }),
  file: (a, v) => {
    if (a[0] !== "import-refs") throw new DocketError("usage: docket file import-refs --from <root> [--apply]");
    if (v.from === undefined)
      throw new DocketError("give the folder the notes' paths are relative to with --from <root>");
    return c("file_import_refs", { from: resolve(v.from), apply: v.apply === true });
  },
};

function port(values: Values): number {
  const value = values.port === undefined ? 7420 : Number(values.port);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new DocketError(`--port takes a port number, not ${values.port}`);
  }
  return value;
}

function report(io: Io, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  io.stderr(error instanceof DocketError ? message : `error: ${message.split("\n")[0]}`);
}

function lanHost(values: Values): string | null | undefined {
  const value = values["lan-host"];
  if (value === undefined) return undefined;
  if (value === "") return null;
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(value)) throw new DocketError(`--lan-host takes a host name, not ${value}`);
  return value.toLowerCase();
}

function startServer(values: Values, io: Io): number {
  const fail = (error: unknown) => {
    report(io, error);
    process.exitCode = 1;
  };
  try {
    const lan = lanHost(values) ?? null;
    serve({ dbPath: dbPath(values.db, io.env), port: port(values), lanHost: lan, now: io.now, env: io.env }).then(
      (server) =>
        io.stdout(
          `docket on ${server.url}${lan === null ? "" : `, and http://${lan}:${new URL(server.url).port} for paired phones`}`,
        ),
      fail,
    );
  } catch (error) {
    report(io, error);
    return 1;
  }
  return 0;
}

function runService(args: string[], values: Values, io: Io): number {
  const sys = io.system ?? service.system(io.env);
  const sub = args[0];
  try {
    let result: Result;
    if (sub === "install") {
      const lan = lanHost(values);
      result = service.install(sys, {
        node: process.execPath,
        cli: fileURLToPath(import.meta.url),
        dbFile: dbPath(values.db, io.env),
        port: port(values),
        lanHost: lan === undefined ? service.installedLanHost(sys) : lan,
        path: io.env.PATH ?? "",
      });
    } else if (sub === "status") result = service.status(sys);
    else if (sub === "uninstall") result = service.uninstall(sys);
    else throw new DocketError("usage: docket service install [--port 7420] | service status | service uninstall");
    io.stdout(values.json ? JSON.stringify(result.json) : result.text);
    return result.exitCode ?? 0;
  } catch (error) {
    report(io, error);
    return 1;
  }
}

const DEFAULT_URL = "http://127.0.0.1:7420";

function notRunning(base: string): DocketError {
  return new DocketError(`docket is not running at ${base}: docket service install, or docket serve`);
}

function readToken(file: string, base: string): string {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    throw notRunning(base);
  }
}

function local(values: Values, io: Io, work: (ctx: Ctx) => Result): Result {
  const path = dbPath(values.db, io.env);
  const db = openDb(path);
  try {
    return work({ db, config: loadConfig(db), now: io.now(), files: filesRoot(path) });
  } finally {
    db.close();
  }
}

function localWrite(command: string, args: string[], values: Values, io: Io): Result | null {
  const [first, second, third] = args;
  if (command === "config" && first !== undefined && second !== undefined && COMMAND_KEYS.includes(first)) {
    return local(values, io, (ctx) => commands.config(ctx, first, second));
  }
  if (command === "source" && first === "add") {
    const usage = "usage: docket source add <name> --every 5m -- <program> [args]";
    if (second === undefined || values.every === undefined) throw new DocketError(usage);
    return local(values, io, (ctx) => addScript(ctx, second, values.every as string, args.slice(2)));
  }
  if (command === "source" && first === "set") {
    const usage = "usage: docket source set <name> [--on | --off] [--every 5m] [--section <title>]";
    if (second === undefined || third !== undefined || (values.on === true && values.off === true)) {
      throw new DocketError(usage);
    }
    const on = values.on === true ? true : values.off === true ? false : null;
    const every = values.every ?? null;
    const section = values.section ?? null;
    if (on === null && every === null && section === null) throw new DocketError(usage);
    return local(values, io, (ctx) => setScript(ctx, second, { on, every, section }));
  }
  if (command === "slack" && (first === "add" || first === "remove")) {
    if (second === undefined || third !== undefined) throw new DocketError(`usage: docket slack ${first} <workspace>`);
    return local(values, io, (ctx) => (first === "add" ? addWorkspace(ctx, second) : removeWorkspace(ctx, second)));
  }
  if (command === "source" && first === "remove") {
    if (second === undefined || third !== undefined) throw new DocketError("usage: docket source remove <name>");
    return local(values, io, (ctx) => removeScript(ctx, second));
  }
  return null;
}

async function request(call: Call, values: Values, io: Io): Promise<number> {
  const route = ROUTES.find((r) => r.name === call.route);
  if (route === undefined) throw new Error(`no route ${call.route}`);
  const base = io.env.DOCKET_URL ?? DEFAULT_URL;
  const db = dbPath(values.db, io.env);
  const rest: Args = { ...call.args };
  let path = route.path;
  for (const name of params(route.path)) {
    path = path.replace(`{${name}}`, encodeURIComponent(String(rest[name])));
    delete rest[name];
  }
  const url = new URL(`/api/v1${path}`, base);
  const init: RequestInit = {
    method: route.method,
    headers: {
      authorization: `Bearer ${readToken(tokenPath(db), base)}`,
      accept: values.json ? "application/json" : "text/plain",
      "content-type": "application/json",
      "x-docket-db": db,
    },
  };
  if (route.method === "GET") {
    for (const [k, v] of Object.entries(rest)) if (v !== undefined && v !== false) url.searchParams.set(k, String(v));
  } else init.body = JSON.stringify(rest);
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw notRunning(base);
  }
  const text = await response.text();
  if (!response.ok) {
    let message = text;
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {}
    throw new DocketError(message || `${response.status} from ${base}`);
  }
  io.stdout(text);
  return Number(response.headers.get("x-docket-exit") ?? "0");
}

function mcpHeaders(values: Values, io: Io): number {
  const base = io.env.DOCKET_URL ?? DEFAULT_URL;
  try {
    io.stdout(JSON.stringify({ Authorization: `Bearer ${readToken(tokenPath(dbPath(values.db, io.env)), base)}` }));
    return 0;
  } catch (error) {
    report(io, error);
    return 1;
  }
}

async function hook(values: Values, io: Io): Promise<number> {
  try {
    const input = JSON.parse(io.readStdin()) as { session_id?: unknown; hook_event_name?: unknown };
    if (typeof input.session_id !== "string") return 0;
    const call = c("plate", {
      agent: input.session_id,
      hook: input.hook_event_name === "SessionStart" ? "start" : "prompt",
    });
    const quiet: Io = {
      ...io,
      stdout: (text) => {
        if (text.trim() !== "") io.stdout(text);
      },
      stderr: () => {},
    };
    await request(call, values, quiet);
  } catch {}
  return 0;
}

function recordGate(values: Values, io: Io): number {
  try {
    const input = JSON.parse(io.readStdin()) as StopInput;
    const path = dbPath(values.db, io.env);
    if (!existsSync(path)) {
      const result = gate(input, DEFAULTS.recordActions);
      if (result !== "") io.stdout(result);
      return 0;
    }
    const db = openDb(path);
    try {
      const linked = (url: string) => (itemByRef(db, url)?.ticket_id ?? null) !== null;
      const result = gate(input, loadConfig(db).recordActions, linked);
      if (result !== "") io.stdout(result);
    } finally {
      db.close();
    }
  } catch {}
  return 0;
}

function branchOf(cwd: string): string | null {
  const git = spawnSync("git", ["-C", cwd, "branch", "--show-current"], { encoding: "utf8", timeout: 3000 });
  return git.status === 0 ? git.stdout.trim() : null;
}

function recordHook(values: Values, io: Io): number {
  try {
    const input = JSON.parse(io.readStdin()) as PostToolInput;
    const path = dbPath(values.db, io.env);
    if (!existsSync(path)) return 0;
    const db = openDb(path);
    try {
      const result = record({ db, config: loadConfig(db), now: io.now(), files: filesRoot(path) }, input, branchOf);
      if (result !== "") io.stdout(result);
    } finally {
      db.close();
    }
  } catch {}
  return 0;
}

export async function run(argv: string[], io: Io): Promise<number> {
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const [command, ...args] = parsed.positionals;
  if (command === "serve") return startServer(parsed.values, io);
  if (command === "service") return runService(args, parsed.values, io);
  if (command === "mcp-headers") return mcpHeaders(parsed.values, io);
  if (command === "plate" && parsed.values.hook) return hook(parsed.values, io);
  if (command === "record-gate" && parsed.values.hook) return recordGate(parsed.values, io);
  if (command === "record" && parsed.values.hook) return recordHook(parsed.values, io);
  const handler = command === undefined ? undefined : COMMANDS[command];
  if (command === undefined || handler === undefined) {
    io.stderr(USAGE);
    return 2;
  }
  try {
    const written = localWrite(command, args, parsed.values, io);
    if (written !== null) {
      io.stdout(parsed.values.json ? JSON.stringify(written.json) : written.text);
      return 0;
    }
    return await request(handler(args, parsed.values, io), parsed.values, io);
  } catch (error) {
    report(io, error);
    return 1;
  }
}

if (import.meta.main) {
  run(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
    readStdin: () => readFileSync(0, "utf8"),
    env: process.env,
    now: () => new Date(),
  }).then((code) => {
    process.exitCode = code;
  });
}
