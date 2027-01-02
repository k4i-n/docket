#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type Args, COMMAND_KEYS, params, ROUTES } from "./api.ts";
import { readUsage, type UsageInput } from "./claude.ts";
import type { Ctx, Result } from "./commands.ts";
import * as commands from "./commands.ts";
import { DEFAULTS, dbPath, loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { KINDS, VERBS } from "./entity.ts";
import { filesRoot } from "./files.ts";
import { gate, type StopInput } from "./gate.ts";
import { itemByRef } from "./items.ts";
import { LEVELS } from "./plate.ts";
import { record } from "./record.ts";
import { addScript, removeScript, setScript } from "./scripts.ts";
import { serve } from "./serve.ts";
import * as service from "./service.ts";
import { tokenPath } from "./token.ts";
import { concernsTickets, type PostToolInput, touch } from "./touch.ts";
import { RUN_ENV } from "./usage.ts";
import { DocketError } from "./util.ts";
import { addWorkspace, removeWorkspace } from "./workspaces.ts";
import { yaml } from "./yaml.ts";

export type Io = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => string;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  system?: service.System;
};

export const HELP = `docket <kind> <verb> [key | parent] [field value]... [--json]

ask     what needs me now        item list
        where a ticket stands    ticket show FR-9
        what is next on it       step list FR-9
        one row in full          item show FR-9#15
        what happened lately     log list FR-9 [--since 7d]
        where something is       item find "<words>" [FR-9]
        done and dropped rows    <kind> list FR-9 --all

kinds   ticket step gate wait draft note file link log
verbs   list [<parent>] [field value]... [-n 50] [--offset 0] [--all]   open rows, one line each
        show <key>
        add [<parent>] field value...
        set <key> field value... [rev <n>]
        remove <key> [rev <n>]

keys    FR-9          a ticket
        FR-9#4        #4 of the command's kind on FR-9; each kind counts on its own, steps 1..N in order
        owner/repo#12 or a url   a link
        d#2440        any entity, as the plate shows it

values  text as one argument ("two words"), @path reads a file, - reads stdin, null clears
        a list field given twice matches either value

item    item show <key>              any kind
        item find "<words>" [<ticket>]
        item list [--new | --open | --all] [--as <session>]   the plate
        item list --sync             what a sync judges: tickets, drafts, waits, sent messages, Unplaced

usage   usage list [<key>] [--since 7d]   tokens and API price by ticket, or of one ticket or item
        usage list unassigned             sessions that found no ticket; pending: those still open
        usage set <ticket> [session <id>]   puts a session's loose cost on a ticket, or on triage
        usage add -                       one JSON object per model call on stdin: id agent session at model
                                          input cache_write cache_write_1h cache_read output [speed cost item]

output  lists one line per row; --full every row and field as YAML; --json JSON

fields  ticket  add id title [state]; set state id title summary owner repo worktree branch
                priority updated after into
        step    add title [after <n>] [date] [description]; set state title after date description evidence
                states open started done dropped; closing one returns next
        gate    add question; set state dropped, or yes|no said "<a whole sentence the human typed>"
        wait    add who url [until 1d]; set state until; states open later answered dropped
        draft   add <ticket | link> label [text channel at link verdict comments internal]
                set state label text channel at link verdict comments internal sent ref match match_ref
                states open sent dropped
        note    add title text; set title text
        file    list and show only
        link    add - (JSON lines on stdin); set state parent question until; states open later done dropped
        log     list <ticket> | list date <day> | list --since 7d [kind <kind>]; add <ticket> text [kind ref question step <n>]

setup   config show [key] | config set <key> <json>
        config source list | add slack <workspace> | add script <name> every <5m> -- <program> [args]
        config source set <name> [on true|false] [every 5m] [cursor <c>] [error <text>]
        config source remove <name> | run [<name>]
        config backup list | add | restore <name>
        service add [--port 7420] [--lan-host <name>.local] | show | remove | run [--port] [--lan-host]
        hook run plate | record | gate | usage      (Claude Code hooks; JSON on stdin)

Errors are YAML on stderr (error, try, field, allowed) with exit code 1.`;

const OPTIONS = {
  json: { type: "boolean" },
  db: { type: "string" },
  n: { type: "string", short: "n" },
  offset: { type: "string" },
  new: { type: "boolean" },
  open: { type: "boolean" },
  all: { type: "boolean" },
  full: { type: "boolean" },
  since: { type: "string" },
  sync: { type: "boolean" },
  as: { type: "string" },
  port: { type: "string" },
  "lan-host": { type: "string" },
} as const;

type Values = {
  json?: boolean;
  db?: string;
  n?: string;
  offset?: string;
  new?: boolean;
  open?: boolean;
  all?: boolean;
  full?: boolean;
  since?: string;
  sync?: boolean;
  as?: string;
  port?: string;
  "lan-host"?: string;
};

type Call = { route: string; args: Args };

const c = (route: string, args: Args = {}): Call => ({ route, args });

const OLD: Record<string, string> = {
  plate: "docket item list [--new | --open | --all]",
  search: 'docket item find "<words>" [<ticket>]',
  sources: "docket config source list",
  done: "docket <kind> set <key> state done (state sent for a draft, answered for a wait)",
  later: "docket <kind> set <key> until 1d",
  drop: "docket <kind> set <key> state dropped",
  reopen: "docket <kind> set <key> state open",
  start: "docket step set <key> state started",
  "ticket-new": 'docket ticket add id <id> title "<title>"',
  set: "docket ticket set <id> <field> <value>",
  "note-save": 'docket note add <ticket> title "<title>" text @file  (or note set <key> text @file)',
  ask: 'docket link set <key> question "<question>"',
  attach: "docket link set <key> parent <ticket>",
  fetch: "docket config source run [<name>]",
  source: "docket config source list | add | set | remove | run",
  slack: "docket config source add slack <workspace> | config source remove slack-<workspace>",
  match: "docket draft set <key> match @file match_ref <url>",
  backup: "docket config backup add",
  backups: "docket config backup list",
  restore: "docket config backup restore <name>",
  serve: "docket service run [--port 7420] [--lan-host <name>.local]",
  config: "docket config show [key] | config set <key> <json>",
  record: "docket hook run record",
  "record-gate": "docket hook run gate",
};

const OLD_VERBS: Record<string, string> = {
  edit: "set <key> field value...",
  put: "add -",
  save: "add | set",
};

function fail(message: string, data: Record<string, unknown> = {}): never {
  throw new DocketError(message, data);
}

function refuseOld(command: string, rest: string[]): never {
  if (command === "ticket" && rest[0] !== undefined)
    fail(`docket ticket ${rest[0]} is now docket ticket show ${rest[0]}`, { try: `docket ticket show ${rest[0]}` });
  if (command === "item" && rest[0] === "put")
    fail("docket item put is now docket link add -", { try: "docket link add -" });
  if (command === "item" && rest[0] !== undefined)
    fail(`docket item ${rest[0]} is now docket item show ${rest[0]}`, { try: `docket item show ${rest[0]}` });
  if (command === "note" && rest[0] !== undefined)
    fail(`docket note <id> <title> is now docket note show <key>`, { try: `docket note list ${rest[0]}` });
  if ((command === "log" || command === "wait" || command === "draft") && rest[0] !== undefined)
    fail(`docket ${command} <ticket> ... is now docket ${command} add <ticket> field value...`, {
      try: `docket help`,
    });
  const now = OLD[command];
  if (now !== undefined) fail(`docket ${command} is now ${now}`, { try: now });
  return fail(`no command ${command}: docket <kind> <verb>`, {
    allowed: [...KINDS, "item", "usage", "config", "service", "hook", "help"],
  });
}

function readValue(raw: string, io: Io): string | null {
  if (raw === "null") return null;
  if (raw === "-") return io.readStdin();
  if (raw.startsWith("@@")) return raw.slice(1);
  if (!raw.startsWith("@")) return raw;
  const path = raw.slice(1);
  if (!existsSync(path)) fail(`no file ${path}: @path reads a file; start with @@ for a literal @`);
  return readFileSync(path, "utf8");
}

function pairs(rest: string[], io: Io, joinRepeats: boolean): Record<string, string | null> {
  if (rest.length % 2 !== 0) fail(`fields come in pairs: field value; ${rest.at(-1)} has no value`);
  if (rest.filter((v, i) => i % 2 === 1 && v === "-").length > 1)
    fail("stdin is read once: give one field as -, the others as @path");
  const fields: Record<string, string | null> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const field = rest[i] as string;
    const value = readValue(rest[i + 1] as string, io);
    if (fields[field] === undefined) {
      fields[field] = value;
      continue;
    }
    if (!joinRepeats) fail(`${field} is given twice`, { field });
    fields[field] = `${fields[field]}\u0000${value}`;
  }
  return fields;
}

function count(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) fail(`${name} takes a count, not ${value}`);
  return n;
}

function entityCall(kind: string, rest: string[], values: Values, io: Io): Call {
  const [verb, ...args] = rest;
  if (verb === undefined) fail(`docket ${kind} <verb>`, { allowed: [...VERBS] });
  if (!(VERBS as readonly string[]).includes(verb)) {
    const now = OLD_VERBS[verb];
    if (now !== undefined)
      fail(`docket ${kind} ${verb} is now docket ${kind} ${now}`, { try: `docket ${kind} ${now}` });
    if (kind === "ticket") refuseOld(kind, rest);
    fail(`a ${kind} takes ${VERBS.join(", ")}, not ${verb}`, { allowed: [...VERBS] });
  }
  const page = {
    ...(values.n === undefined ? {} : { n: count(values.n, "-n") }),
    ...(values.offset === undefined ? {} : { offset: count(values.offset, "--offset") }),
    ...(values.all === true ? { all: true } : {}),
    ...(values.since === undefined ? {} : { since: values.since }),
  };
  const full = values.full === true ? { full: true } : {};
  const session = sessionOf(io);
  const agent = session === undefined ? {} : { agent: session };
  if (kind === "link" && verb === "add") {
    if (args.length !== 1 || args[0] !== "-") fail("docket link add - with one JSON object per line on stdin");
    return c("entity", { kind, verb, stdin: io.readStdin(), ...agent });
  }
  if (verb === "list" || verb === "add") {
    const parent = args.length % 2 === 1 ? (args[0] as string) : null;
    const fields = pairs(parent === null ? args : args.slice(1), io, verb === "list");
    return c("entity", { kind, verb, ...(parent === null ? {} : { parent }), fields, ...page, ...full, ...agent });
  }
  const [key, ...fieldArgs] = args;
  if (key === undefined) fail(`docket ${kind} ${verb} <key>: a key is FR-9, FR-9#15, a link or d#2440`);
  return c("entity", {
    kind,
    verb,
    key,
    fields: pairs(fieldArgs, io, false),
    ...agent,
    ...full,
  });
}

function sessionOf(io: Io): string | undefined {
  return io.env.CLAUDE_CODE_SESSION_ID ?? io.env.DOCKET_SESSION;
}

function usageCall(rest: string[], values: Values, io: Io): Call {
  const [verb, key, ...more] = rest;
  if (verb === "add") {
    if (key !== "-" || more.length > 0) fail("docket usage add - with one JSON object per model call on stdin");
    return c("usage_add", { stdin: io.readStdin() });
  }
  if (verb === "set") {
    const [field, given] = more;
    if (key === undefined || (more.length > 0 && (more.length !== 2 || field !== "session")))
      fail("docket usage set <ticket> | triage [session <id>]");
    const session = given ?? sessionOf(io);
    if (session === undefined) fail("docket usage set <ticket> session <id>: this shell has no session of its own");
    return c("usage_set", { target: key, session, named: given !== undefined });
  }
  if (verb !== "list" || more.length > 0)
    fail("docket usage list [<key>] | set <ticket> | add -", { allowed: ["list", "set", "add"] });
  if (key !== undefined && values.since !== undefined) fail("--since goes with usage list for all tickets");
  return c("usage_list", { key, since: values.since });
}

function itemCall(rest: string[], values: Values): Call {
  const [verb, ...args] = rest;
  const full = values.full === true ? { full: true } : {};
  if (verb === "show") {
    if (args.length !== 1) fail("docket item show <key>");
    return c("entity", { kind: "item", verb, key: args[0] as string, ...full });
  }
  if (verb === "find") {
    if (args.length < 1 || args.length > 2) fail('docket item find "<words>" [<ticket>]: quote the words');
    return c("entity", {
      kind: "item",
      verb,
      words: args[0] as string,
      ...(args[1] === undefined ? {} : { parent: args[1] }),
      ...(values.n === undefined ? {} : { n: count(values.n, "-n") }),
      ...full,
    });
  }
  if (verb === "list" && values.sync === true) {
    if (LEVELS.some((l) => values[l] === true) || values.as !== undefined) fail("item list --sync takes only --full");
    return c("sync_context", full);
  }
  if (verb === "list") {
    const levels = LEVELS.filter((l) => values[l] === true);
    if (levels.length > 1) fail("item list takes one of --new, --open, --all");
    return c("entity", {
      kind: "item",
      verb,
      ...(levels[0] === undefined ? {} : { level: levels[0] }),
      ...(values.as === undefined ? {} : { agent: values.as }),
      ...full,
    });
  }
  return refuseOld("item", rest);
}

function configValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return fail(`a config value is JSON, e.g. '"Europe/Berlin"' or '["a","b"]'`);
  }
}

type Local = (ctx: Ctx) => Result;
type Planned = { call: Call } | { local: Local } | { locals: Local[]; call?: Call };

function sourceCall(rest: string[], io: Io): Planned {
  const [verb, ...args] = rest;
  const usage =
    "docket config source list | add slack <workspace> | add script <name> every 5m -- <program> | set <name> ... | remove <name> | run [<name>]";
  if (verb === "list") return { call: c("sources") };
  if (verb === "run") return { call: c("fetch", args[0] === undefined ? {} : { source: args[0] }) };
  if (verb === "add" && args[0] === "slack") {
    if (args.length !== 2) fail("docket config source add slack <workspace>");
    return { local: (ctx) => addWorkspace(ctx, args[1] as string) };
  }
  if (verb === "add" && args[0] === "script") {
    const dash = args.indexOf("--");
    const name = args[1];
    if (name === undefined || dash !== 4 || args[2] !== "every" || args.length < 6)
      fail("docket config source add script <name> every 5m -- <program> [args]");
    return { local: (ctx) => addScript(ctx, name, args[3] as string, args.slice(5)) };
  }
  if (verb === "set") {
    const [name, ...rest2] = args;
    if (name === undefined)
      fail("docket config source set <name> [on true|false] [every 5m] [cursor <c>] [error <text>]");
    const f = pairs(rest2, io, false);
    const unknown = Object.keys(f).filter((k) => !["on", "every", "cursor", "error"].includes(k));
    if (unknown.length > 0)
      fail(`${unknown[0]} is not a source field; fields: on, every, cursor, error`, {
        field: unknown[0],
        allowed: ["on", "every", "cursor", "error"],
      });
    if (Object.keys(f).length === 0) fail("give at least one field: on, every, cursor, error");
    if (f.on !== undefined && f.on !== "true" && f.on !== "false")
      fail("on is true or false", { field: "on", allowed: ["true", "false"] });
    const locals: Local[] =
      f.on === undefined && f.every === undefined
        ? []
        : [(ctx) => setScript(ctx, name, { on: f.on === undefined ? null : f.on === "true", every: f.every ?? null })];
    const status = f.cursor !== undefined || f.error !== undefined;
    return {
      locals,
      ...(status
        ? {
            call: c("source_status", {
              name,
              ...(f.cursor === undefined ? {} : { cursor: f.cursor }),
              ...(f.error === undefined ? {} : { error: f.error }),
            }),
          }
        : {}),
    };
  }
  if (verb === "remove") {
    const name = args[0];
    if (name === undefined || args.length !== 1) fail("docket config source remove <name>");
    if (name.startsWith("slack-")) return { local: (ctx) => removeWorkspace(ctx, name.slice("slack-".length)) };
    return { local: (ctx) => removeScript(ctx, name) };
  }
  return fail(usage, { allowed: ["list", "add", "set", "remove", "run"] });
}

function configCall(rest: string[], io: Io): Planned {
  const [noun, ...args] = rest;
  if (noun === "show") {
    if (args.length > 1) fail("docket config show [key]");
    return { call: c("config", args[0] === undefined ? {} : { key: args[0] }) };
  }
  if (noun === "set") {
    const [key, value] = args;
    if (key === undefined || value === undefined || args.length !== 2) fail("docket config set <key> <json>");
    if (COMMAND_KEYS.includes(key)) return { local: (ctx) => commands.config(ctx, key, value) };
    return { call: c("config_set", { key, value: configValue(value) }) };
  }
  if (noun === "source") return sourceCall(args, io);
  if (noun === "backup") {
    const [verb, name] = args;
    if (verb === "list") return { call: c("backups") };
    if (verb === "add") return { call: c("backup") };
    if (verb === "restore" && name !== undefined) return { call: c("restore", { name }) };
    return fail("docket config backup list | add | restore <name>", { allowed: ["list", "add", "restore"] });
  }
  return refuseOld("config", rest);
}

function port(values: Values): number {
  const value = values.port === undefined ? 7420 : Number(values.port);
  if (!Number.isInteger(value) || value < 0 || value > 65535) fail(`--port takes a port number, not ${values.port}`);
  return value;
}

function errorData(error: unknown): Record<string, unknown> {
  if (error instanceof DocketError) return { error: error.message, ...error.data };
  const message = error instanceof Error ? error.message : String(error);
  return { error: message.split("\n")[0] };
}

function report(io: Io, values: Values, error: unknown): void {
  const data = errorData(error);
  io.stderr(values.json ? JSON.stringify(data) : yaml(data));
}

function lanHost(values: Values): string | null | undefined {
  const value = values["lan-host"];
  if (value === undefined) return undefined;
  if (value === "") return null;
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(value)) fail(`--lan-host takes a host name, not ${value}`);
  return value.toLowerCase();
}

function startServer(values: Values, io: Io): number {
  const lan = lanHost(values) ?? null;
  serve({ dbPath: dbPath(values.db, io.env), port: port(values), lanHost: lan, now: io.now, env: io.env }).then(
    (server) =>
      io.stdout(
        `docket on ${server.url}${lan === null ? "" : `, and http://${lan}:${new URL(server.url).port} for paired phones`}`,
      ),
    (error) => {
      report(io, values, error);
      process.exitCode = 1;
    },
  );
  return 0;
}

function runService(args: string[], values: Values, io: Io): number {
  const sys = io.system ?? service.system(io.env);
  const [verb] = args;
  if (args.length !== 1)
    fail("docket service add | show | remove | run", { allowed: ["add", "show", "remove", "run"] });
  if (verb === "run") return startServer(values, io);
  let result: Result;
  if (verb === "add") {
    const lan = lanHost(values);
    result = service.install(sys, {
      node: process.execPath,
      cli: fileURLToPath(import.meta.url),
      dbFile: dbPath(values.db, io.env),
      port: port(values),
      lanHost: lan === undefined ? service.installedLanHost(sys) : lan,
      path: io.env.PATH ?? "",
    });
  } else if (verb === "show") result = service.status(sys);
  else if (verb === "remove") result = service.uninstall(sys);
  else {
    const old = { install: "add", status: "show", uninstall: "remove" }[verb as string];
    if (old !== undefined)
      fail(`docket service ${verb} is now docket service ${old}`, { try: `docket service ${old}` });
    return fail("docket service add | show | remove | run", { allowed: ["add", "show", "remove", "run"] });
  }
  io.stdout(values.json ? JSON.stringify(result.json) : result.text);
  return result.exitCode ?? 0;
}

const DEFAULT_URL = "http://127.0.0.1:7420";

function notRunning(base: string): DocketError {
  return new DocketError(`docket is not running at ${base}`, { try: "docket service add, or docket service run" });
}

function readToken(file: string, base: string): string {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    throw notRunning(base);
  }
}

function local(values: Values, io: Io, work: Local): Result {
  const path = dbPath(values.db, io.env);
  const db = openDb(path);
  try {
    return work({ db, config: loadConfig(db), now: io.now(), files: filesRoot(path) });
  } finally {
    db.close();
  }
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
    let data: Record<string, unknown> = { error: text || `${response.status} from ${base}` };
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {}
    const { error, ...more } = data;
    throw new DocketError(String(error), more);
  }
  io.stdout(text);
  return Number(response.headers.get("x-docket-exit") ?? "0");
}

async function platehook(values: Values, io: Io): Promise<number> {
  try {
    const input = JSON.parse(io.readStdin()) as {
      session_id?: unknown;
      hook_event_name?: unknown;
      prompt?: unknown;
    };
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
    if (typeof input.prompt === "string" && input.prompt.trim() !== "")
      await request(c("said", { agent: input.session_id, text: input.prompt }), values, quiet).catch(() => {});
    await request(call, values, quiet);
  } catch {}
  return 0;
}

function gateHook(values: Values, io: Io): number {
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

function usageHook(values: Values, io: Io): number {
  try {
    const input = JSON.parse(io.readStdin()) as UsageInput;
    const path = dbPath(values.db, io.env);
    if (!existsSync(path)) return 0;
    const db = openDb(path);
    try {
      readUsage(db, input, io.now(), io.env[RUN_ENV] === "sync" ? "sync" : null);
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
    const files = filesRoot(path);
    if (!existsSync(path) || !concernsTickets(files, input)) return 0;
    const db = openDb(path);
    try {
      const ctx = { db, config: loadConfig(db), now: io.now(), files };
      touch(ctx, input, homedir());
      const result = record(ctx, input, branchOf);
      if (result !== "") io.stdout(result);
    } finally {
      db.close();
    }
  } catch {}
  return 0;
}

const HOOKS = ["plate", "record", "gate", "usage"];

function runHook(args: string[], values: Values, io: Io): Promise<number> | number {
  const [verb, name] = args;
  if (verb !== "run" || args.length !== 2) fail("docket hook run plate | record | gate | usage", { allowed: HOOKS });
  if (name === "plate") return platehook(values, io);
  if (name === "record") return recordHook(values, io);
  if (name === "gate") return gateHook(values, io);
  if (name === "usage") return usageHook(values, io);
  return fail(`no hook ${name}`, { allowed: HOOKS });
}

function plan(command: string, rest: string[], values: Values, io: Io): Planned {
  if ((KINDS as readonly string[]).includes(command)) return { call: entityCall(command, rest, values, io) };
  if (command === "item") return { call: itemCall(rest, values) };
  if (command === "usage") return { call: usageCall(rest, values, io) };
  if (command === "config") return configCall(rest, io);
  return refuseOld(command, rest);
}

async function execute(planned: Planned, values: Values, io: Io): Promise<number> {
  const print = (r: Result) => io.stdout(values.json ? JSON.stringify(r.json) : r.text);
  if ("local" in planned) {
    print(local(values, io, planned.local));
    return 0;
  }
  if ("locals" in planned) {
    for (const work of planned.locals) print(local(values, io, work));
    return planned.call === undefined ? 0 : await request(planned.call, values, io);
  }
  return await request(planned.call, values, io);
}

const HOOK_FORMS: Record<string, string> = { plate: "plate", record: "record", "record-gate": "gate" };

export async function run(argv: string[], io: Io): Promise<number> {
  const [first, flag, ...more] = argv;
  const hookForm = first === undefined ? undefined : HOOK_FORMS[first];
  if (hookForm !== undefined && flag === "--hook" && more.length === 0) return await runHook(["run", hookForm], {}, io);
  let parsed: { values: Values; positionals: string[] };
  const dash = argv.indexOf("--");
  try {
    parsed = parseArgs({
      args: dash === -1 ? argv : argv.slice(0, dash),
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    io.stderr(yaml({ error: message, try: "docket help" }));
    return 2;
  }
  const { values } = parsed;
  const [command, ...rest] = [...parsed.positionals, ...(dash === -1 ? [] : ["--", ...argv.slice(dash + 1)])];
  if (command === undefined || command === "help") {
    io.stdout(HELP);
    return command === undefined ? 2 : 0;
  }
  try {
    if (command === "service") return runService(rest, values, io);
    if (command === "hook") return await runHook(rest, values, io);
    return await execute(plan(command, rest, values, io), values, io);
  } catch (error) {
    report(io, values, error);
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
