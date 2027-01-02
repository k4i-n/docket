import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { type Args, checkFields, findRoute, queryArgs, runRoute } from "./api.ts";
import { Away, awayState, webhookCommand } from "./away.ts";
import { type Backup, backup, backupDir, checkRestorable, listBackups, replaceDb } from "./backup.ts";
import type { Ctx, Result } from "./commands.ts";
import { loadConfig, type SlackChannel, slackSources } from "./config.ts";
import { getTicket, one, openDb, SCHEMA_VERSION, type SourceRow } from "./db.ts";
import { type Fetcher, isOn, Runner } from "./fetch.ts";
import { FETCHERS } from "./fetchers/index.ts";
import { resolveChannels, workspaceFetchers } from "./fetchers/slack.ts";
import { fileHref, filesRoot, insideFolder, looksText, reindex, show } from "./files.ts";
import { type System, system } from "./keys.ts";
import { isPaired, loadPhones, newPhone, phoneName, phonesPath, savePhones } from "./phones.ts";
import { qrSvg } from "./qr.ts";
import { type RunResult, runResult, storeRun } from "./result.ts";
import { forget } from "./said.ts";
import { loadToken, tokenPath } from "./token.ts";
import { RUN_ENV, settleQuiet } from "./usage.ts";
import { afterDuration, DocketError, nowIso } from "./util.ts";
import {
  BRAND,
  draftBody,
  type Fetching,
  fileBody,
  indexBody,
  type Live,
  MORE_PARTS,
  page,
  type SyncState,
  settingsMain,
  ticketBody,
  ticketMore,
} from "./views.ts";

export type ServeOptions = {
  dbPath: string;
  port: number;
  lanHost?: string | null;
  now: () => Date;
  env: NodeJS.ProcessEnv;
  autoSyncCheckMs?: number;
  fetchCheckMs?: number;
  backupCheckMs?: number;
  awayCheckMs?: number;
  settleCheckMs?: number;
  system?: System;
  fetchers?: Fetcher[];
};
export type Server = { url: string; token: string; close: () => Promise<void> };
type SyncEnd = { ok: boolean; detail: string };
type AgentEnd = SyncEnd & { result: RunResult | null };
type SyncWhat = "sources" | "agent" | "all";

const SYNC_WHAT: SyncWhat[] = ["sources", "agent", "all"];
const IDLE: SyncState = { status: "idle", at: null, detail: null };

const WATCH_MS = 250;
const KEEPALIVE_MS = 20_000;
const SYNC_TIMEOUT_MS = 10 * 60_000;
const MAX_BODY = 1_048_576;
const API = "/api/v1";
const OUTPUT_TAIL = 2_000;
const AUTO_SYNC_CHECK_MS = 60_000;
const FETCH_CHECK_MS = 15_000;
const BACKUP_CHECK_MS = 10 * 60_000;
const AWAY_CHECK_MS = 60_000;
const SETTLE_CHECK_MS = 60_000;
const MAX_RESULT = 8_000_000;

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string })
  .version;

const STATIC: Record<string, { type: string; body: string }> = {
  "/app.css": { type: "text/css", body: readFileSync(new URL("./web/app.css", import.meta.url), "utf8") },
  "/app.js": { type: "text/javascript", body: readFileSync(new URL("./web/app.js", import.meta.url), "utf8") },
};

const ZIP_FROM = 1024;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const PAIR_COOKIE = "docket_pair";
const PAIR_AGE_S = 365 * 86_400;
const PAIR_LINK_MS = 60_000;

function cookie(req: IncomingMessage, name: string): string {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

function same(given: string, want: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(
  res: ServerResponse,
  status: number,
  type: string,
  body: string,
  extra: Record<string, string> = {},
): void {
  const zip = body.length > ZIP_FROM && /\bgzip\b/.test(String(res.req.headers["accept-encoding"] ?? ""));
  res.writeHead(status, {
    ...extra,
    ...(zip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}),
    "content-type": `${type}; charset=utf-8`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://avatars.githubusercontent.com https://*.slack-edge.com https://secure.gravatar.com; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(zip ? gzipSync(body) : body);
}

const RAW_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
};
function sendRaw(res: ServerResponse, full: string, path: string): void {
  const ext = extname(path).toLowerCase();
  const plain = RAW_TYPES[ext] === undefined && looksText(full);
  const type = RAW_TYPES[ext] ?? (plain ? "text/plain; charset=utf-8" : "application/octet-stream");
  const html = ext === ".html" || ext === ".htm";
  const headers: Record<string, string> = {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  if (html) headers["content-security-policy"] = "sandbox allow-scripts; frame-ancestors 'self'";
  else if (ext !== ".pdf")
    headers["content-security-policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  if (RAW_TYPES[ext] === undefined && !plain) {
    headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(path.split("/").at(-1) ?? "")}`;
  }
  res.writeHead(200, headers);
  res.end(readFileSync(full));
}

function readText(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
      if (raw.length > MAX_BODY) reject(new DocketError("request too large"));
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

async function readBody(req: IncomingMessage): Promise<Args> {
  const raw = await readText(req);
  let value: unknown;
  try {
    value = raw === "" ? {} : JSON.parse(raw);
  } catch {
    throw new DocketError("body must be a JSON object");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new DocketError("body must be a JSON object");
  return value as Args;
}

function fetching(c: Ctx, runner: Runner): Fetching[] {
  return runner.fetchers(c).map((f) => {
    const row = one<SourceRow>(c.db, "SELECT * FROM source WHERE name = ?", f.name);
    const state = runner.status.get(f.name);
    return {
      name: f.name,
      on: isOn(c, f),
      argv: f.argv ?? null,
      every: f.every ?? null,
      how: state?.check?.how ?? null,
      ok: state?.check?.ok ?? null,
      fixes: runner.fixes(f),
      last: row?.last_sync ?? null,
      error: row?.last_error ?? null,
      warning: row?.warning ?? null,
    };
  });
}

function storedAgentRun(db: DatabaseSync): SyncState {
  const value = one<{ value: string }>(db, "SELECT value FROM meta WHERE key = 'agent'")?.value;
  return value === undefined ? IDLE : (JSON.parse(value) as SyncState);
}

function storeAgentRun(db: DatabaseSync, run: SyncState): void {
  db.prepare(
    "INSERT INTO meta(key, value) VALUES ('agent', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(JSON.stringify(run));
}

function homeCookie(q: URLSearchParams): Record<string, string> {
  const kept = new URLSearchParams();
  for (const key of ["tab", "t"]) {
    const v = q.get(key);
    if (v !== null && v !== "") kept.set(key, v);
  }
  if (kept.size === 0) return {};
  return {
    "set-cookie": `docket_home=${encodeURIComponent(kept.toString())}; Path=/; Max-Age=31536000; SameSite=Strict; HttpOnly`,
  };
}

function lastHome(cookie: string | undefined): URLSearchParams {
  const raw = /(?:^|;\s*)docket_home=([^;]*)/.exec(cookie ?? "")?.[1] ?? "";
  try {
    return new URLSearchParams(decodeURIComponent(raw));
  } catch {
    return new URLSearchParams();
  }
}

export function serve(options: ServeOptions): Promise<Server> {
  const token = loadToken(tokenPath(options.dbPath));
  let db = openDb(options.dbPath);
  let watch = openDb(options.dbPath);
  const clients = new Set<ServerResponse>();
  let sync: SyncState = IDLE;
  let syncWhat: SyncWhat | null = null;
  let agent: SyncState = storedAgentRun(db);
  let child: ChildProcess | null = null;
  let port = options.port;

  const files = filesRoot(options.dbPath);
  const ctx = (): Ctx => ({ db, config: loadConfig(db), now: options.now(), files });
  const broadcast = () => {
    for (const client of clients) client.write("event: change\ndata: \n\n");
  };
  const dataVersion = () => (watch.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
  let lastVersion = dataVersion();
  const watcher = setInterval(() => {
    const version = dataVersion();
    if (version === lastVersion) return;
    lastVersion = version;
    broadcast();
  }, WATCH_MS);
  const startedAt = options.now().getTime();
  const agentDue = (c: Ctx): number | null => {
    if (!c.config.autoSync || agent.status === "running") return null;
    const every = Date.parse(afterDuration(new Date(0), c.config.syncEvery, "syncEvery"));
    return (agent.at === null ? startedAt : Date.parse(agent.at)) + every;
  };
  const autoSync = setInterval(() => {
    const due = agentDue(ctx());
    if (due === null || sync.status === "running") return;
    if (options.now().getTime() >= due) startSync("agent");
  }, options.autoSyncCheckMs ?? AUTO_SYNC_CHECK_MS);
  autoSync.unref();
  const sys = options.system ?? system(options.env);
  const builtIns = options.fetchers ?? FETCHERS;
  const runner = new Runner((c) => [...builtIns, ...workspaceFetchers(c)], sys, ctx, broadcast);
  const fetchTimer = setInterval(() => {
    runner.tick().catch(() => {});
  }, options.fetchCheckMs ?? FETCH_CHECK_MS);
  fetchTimer.unref();
  const away = new Away(sys, ctx, join(dirname(options.dbPath), "judge"));
  const awayTimer = setInterval(() => {
    away.check().catch(() => {});
  }, options.awayCheckMs ?? AWAY_CHECK_MS);
  awayTimer.unref();
  const settleTimer = setInterval(() => {
    try {
      settleQuiet(db, options.now());
    } catch {}
  }, options.settleCheckMs ?? SETTLE_CHECK_MS);
  settleTimer.unref();
  const folder = () => backupDir(ctx().config.backupDir, options.dbPath);
  const saveBackupState = (name: string | null, error: string | null) => {
    const state = JSON.stringify({ at: nowIso(options.now()), name, error });
    db.prepare(
      "INSERT INTO meta(key, value) VALUES ('backup', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(state);
  };
  function backupNow(): Backup {
    try {
      const made = backup(db, folder(), files, options.now(), ctx().config.backupKeep);
      saveBackupState(made.name, null);
      return made;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      saveBackupState(null, message);
      throw new DocketError(`backup failed: ${message}`);
    }
  }
  const backupIfDue = () => {
    try {
      const c = ctx();
      forget(db, c.now);
      if (!c.config.autoBackup) return;
      const every = Date.parse(afterDuration(new Date(0), c.config.backupEvery, "backupEvery"));
      const newest = listBackups(folder())[0];
      if (newest !== undefined && options.now().getTime() - Date.parse(newest.at) < every) return;
      backupNow();
    } catch {}
  };
  backupIfDue();
  const backupTimer = setInterval(backupIfDue, options.backupCheckMs ?? BACKUP_CHECK_MS);
  backupTimer.unref();
  function restore(name: string): Result {
    const source = checkRestorable(folder(), name);
    const saved = backup(db, folder(), files, options.now(), Number.POSITIVE_INFINITY, "-before-restore");
    runner.forget();
    db.close();
    watch.close();
    try {
      replaceDb(options.dbPath, files, source);
      db = openDb(options.dbPath);
    } catch (error) {
      replaceDb(options.dbPath, files, saved.path);
      db = openDb(options.dbPath);
      watch = openDb(options.dbPath);
      throw error;
    }
    watch = openDb(options.dbPath);
    lastVersion = dataVersion();
    broadcast();
    return {
      text: `restored ${name}; the database before it is ${saved.name}`,
      json: { restored: name, saved: saved.name },
    };
  }

  const keepalive = setInterval(() => {
    for (const client of clients) client.write(": keepalive\n\n");
  }, KEEPALIVE_MS);

  function runCommand(program: string, args: string[]): Promise<AgentEnd> {
    return new Promise((done) => {
      let output = "";
      let printed = "";
      const keep = (chunk: string) => {
        output = (output + chunk).slice(-OUTPUT_TAIL);
      };
      const proc = spawn(program, args, {
        cwd: dirname(options.dbPath),
        env: {
          ...options.env,
          DOCKET_DB: options.dbPath,
          DOCKET_URL: `http://127.0.0.1:${port}`,
          [RUN_ENV]: "sync",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = proc;
      const timeout = setTimeout(() => proc.kill("SIGTERM"), SYNC_TIMEOUT_MS);
      const end = (ok: boolean, detail: string, result: RunResult | null = null) => {
        clearTimeout(timeout);
        child = null;
        done({ ok, detail, result });
      };
      proc.stderr?.setEncoding("utf8");
      proc.stdout?.setEncoding("utf8");
      proc.stdout?.on("data", keep);
      proc.stdout?.on("data", (chunk: string) => {
        printed = (printed + chunk).slice(-MAX_RESULT);
      });
      proc.stderr?.on("data", keep);
      proc.on("error", (error) => end(false, error.message));
      proc.on("close", (code) => {
        const result = runResult(program, printed);
        const last = (result?.text || output).trim().split("\n").at(-1) ?? "";
        end(code === 0, code === 0 ? last : `exit ${code ?? "signal"}: ${last}`, result);
      });
    });
  }

  async function fetchSources(): Promise<SyncEnd> {
    const lines = (await runner.now(null)).json as string[];
    return { ok: true, detail: lines.join("; ") };
  }

  async function runAgent(command: string[]): Promise<SyncEnd> {
    agent = { status: "running", at: nowIso(options.now()), detail: null };
    broadcast();
    const [program = "", ...args] = command;
    const { result, ...end } = await runCommand(program, args);
    if (result !== null) storeRun(ctx(), program, result, "sync");
    agent = { status: end.ok ? "finished" : "failed", at: nowIso(options.now()), detail: end.detail };
    storeAgentRun(db, agent);
    await away.check();
    return end;
  }

  async function runSync(what: SyncWhat, command: string[]): Promise<SyncEnd> {
    if (what === "sources") return fetchSources();
    if (what === "all" && runner.enabled(ctx()).length > 0) await fetchSources();
    return runAgent(command);
  }

  function startSync(asked: string): boolean {
    const what = SYNC_WHAT.find((w) => w === asked);
    if (what === undefined) throw new DocketError(`what must be one of ${SYNC_WHAT.join(", ")}`);
    if (sync.status === "running") return false;
    const command = ctx().config.syncCommand;
    if (what !== "sources" && command.length === 0)
      throw new DocketError("syncCommand is empty (docket config set syncCommand <json>)");
    reindex(db, files);
    sync = { status: "running", at: nowIso(options.now()), detail: null };
    syncWhat = what;
    broadcast();
    runSync(what, command)
      .catch(
        (error: unknown): SyncEnd => ({ ok: false, detail: error instanceof Error ? error.message : String(error) }),
      )
      .then(({ ok, detail }) => {
        sync = { status: ok ? "finished" : "failed", at: nowIso(options.now()), detail };
        broadcast();
      });
    return true;
  }

  function live(c: Ctx): Live {
    return {
      sync,
      agent,
      agentBusy: sync.status === "running" && syncWhat !== "sources",
      sources: runner.enabled(c).map((f) => ({ name: f.name, running: runner.state(f.name).running })),
    };
  }

  function authorized(req: IncomingMessage): boolean {
    return same(req.headers.authorization ?? "", `Bearer ${token}`);
  }

  const lanHost = options.lanHost ?? null;
  const phonesFile = phonesPath(options.dbPath);
  let phones = lanHost === null ? [] : loadPhones(phonesFile);
  let pairing: { code: string; until: number } | null = null;
  let pairTimer: NodeJS.Timeout | undefined;
  const pairUrl = (code: string) => `http://${lanHost}:${port}/pair?code=${code}`;

  function endPairing(): void {
    clearTimeout(pairTimer);
    pairing = null;
    broadcast();
  }

  function pairLink(): Result {
    if (lanHost === null) throw new DocketError("pairing needs docket service add --lan-host <name>.local");
    const code = randomBytes(16).toString("hex");
    pairing = { code, until: options.now().getTime() + PAIR_LINK_MS };
    clearTimeout(pairTimer);
    pairTimer = setTimeout(endPairing, PAIR_LINK_MS);
    pairTimer.unref();
    broadcast();
    const link = pairUrl(code);
    const until = new Date(pairing.until).toISOString();
    return { text: `${link} (until ${until})`, json: { link, until, seconds: PAIR_LINK_MS / 1000, qr: qrSvg(link) } };
  }

  function unpairAll(): Result {
    if (lanHost === null) throw new DocketError("pairing needs docket service add --lan-host <name>.local");
    phones = [];
    savePhones(phonesFile, phones);
    endPairing();
    return { text: "every paired phone is signed out", json: { signedOut: true } };
  }

  function pair(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const code = url.searchParams.get("code") ?? "";
    const open = pairing !== null && options.now().getTime() < pairing.until && same(code, pairing.code);
    if (!open) {
      send(res, 401, "text/plain", "QR used or expired: make a new one in docket Settings");
      return;
    }
    const { key, phone } = newPhone(phoneName(req.headers["user-agent"] ?? ""), nowIso(options.now()));
    phones = [...phones, phone];
    savePhones(phonesFile, phones);
    endPairing();
    const set = `${PAIR_COOKIE}=${key}; Path=/; Max-Age=${PAIR_AGE_S}; HttpOnly; SameSite=Lax`;
    res.writeHead(303, { location: "/", "set-cookie": set, "cache-control": "no-store" }).end();
  }

  function admitted(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    const host = req.headers.host ?? "";
    if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) {
      if (LOOPBACK.has(req.socket.remoteAddress ?? "")) return true;
    } else if (lanHost !== null && host === `${lanHost}:${port}`) {
      if (url.pathname === "/pair") {
        pair(req, res, url);
        return false;
      }
      if (isPaired(phones, cookie(req, PAIR_COOKIE))) return true;
      send(res, 401, "text/plain", "not paired: scan the QR in docket Settings on the Mac");
      return false;
    }
    send(res, 403, "text/plain", "forbidden host");
    return false;
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const json = (status: number, value: unknown, extra: Record<string, string> = {}) =>
      send(res, status, "application/json", JSON.stringify(value), extra);
    if (!authorized(req)) {
      json(401, { error: "missing or wrong token: send Authorization: Bearer <the token file next to the database>" });
      return;
    }
    const want = req.headers["x-docket-db"];
    if (typeof want === "string" && resolve(want) !== resolve(options.dbPath)) {
      json(409, {
        error: `docket at 127.0.0.1:${port} serves ${options.dbPath}, not ${want}: point DOCKET_DB or --db at it, or DOCKET_URL at the docket that serves ${want}`,
      });
      return;
    }
    const found = findRoute(req.method ?? "", url.pathname.slice(API.length));
    if (found === undefined) {
      json(404, { error: `no route ${url.pathname}` });
      return;
    }
    if (found === "no-method") {
      json(405, { error: `${req.method} is not allowed on ${url.pathname}` });
      return;
    }
    const { route, args } = found;
    try {
      let input: Args;
      if (route.method === "GET") input = queryArgs(route.query ?? {}, url.searchParams);
      else {
        if (url.search !== "") throw new DocketError("send fields in the JSON body, not the query");
        input = checkFields(route.body ?? {}, await readBody(req), "body");
      }
      const result = await runRoute(
        ctx(),
        route,
        { ...input, ...args },
        hooks,
        req.headers["x-docket-actor"] === "human",
      );
      const status = route.status?.(result) ?? 200;
      const exit = { "x-docket-exit": String(result.exitCode ?? 0) };
      if (req.headers.accept === "text/plain") send(res, status, "text/plain", result.text, exit);
      else json(status, result.json, exit);
    } catch (error) {
      if (!(error instanceof DocketError)) throw error;
      json(400, { error: error.message, ...error.data });
    }
  }

  const hooks = {
    version: VERSION,
    syncStatus: () => sync,
    startSync: (what: string) => ({ started: startSync(what), status: sync }),
    fetchNow: (source: string | null) => runner.now(source),
    slackChannels: (list: SlackChannel[]) => resolveChannels(sys, list, slackSources(ctx().config)),
    awayTest: async (): Promise<Result> => {
      const text = await away.test();
      return { text, json: { posted: true } };
    },
    awayRemove: async (): Promise<Result> => ({ text: await away.remove(), json: { removed: true } }),
    backupBefore: (what: "delete" | "merge") =>
      backup(db, folder(), files, options.now(), Number.POSITIVE_INFINITY, `-before-${what}`).name,
    backupNow: (): Result => {
      const made = backupNow();
      return { text: `backed up to ${made.path}`, json: made };
    },
    backups: (): Result => {
      const list = listBackups(folder());
      return {
        text: list.map((b) => `${b.name}  ${Math.ceil(b.size / 1024)} KB`).join("\n") || `no backups in ${folder()}`,
        json: list,
      };
    },
    restore,
    pairLink,
    unpairAll,
  };

  function serveFile(res: ServerResponse, rawId: string, raw: boolean, rawPath: string, part: boolean): void {
    const c = ctx();
    try {
      const id = decodeURIComponent(rawId);
      const path = rawPath.split("/").map(decodeURIComponent).join("/");
      getTicket(c.db, id);
      const full = insideFolder(c.files, id, path);
      if (statSync(full).isDirectory()) throw new DocketError(`${path} is a folder`);
      if (raw) {
        sendRaw(res, full, path);
        return;
      }
      if (show(full, path) === "raw") {
        res.writeHead(302, { location: fileHref(id, path, true) }).end();
        return;
      }
      const body = fileBody(c, id, path, live(c));
      send(res, 200, "text/html", part ? body : page(c, `${path} · ${id} · ${BRAND}`, body, token));
    } catch (error) {
      if (!(error instanceof DocketError) && !(error instanceof URIError)) throw error;
      send(res, 404, "text/plain", error.message);
    }
  }

  function serveMore(res: ServerResponse, rawId: string, name: string, dir: string): void {
    try {
      const part = MORE_PARTS.find((p) => p === name);
      if (part === undefined) throw new DocketError(`no part ${name}`);
      send(res, 200, "text/html", ticketMore(ctx(), decodeURIComponent(rawId), part, dir));
    } catch (error) {
      if (!(error instanceof DocketError) && !(error instanceof URIError)) throw error;
      send(res, 404, "text/plain", error.message);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://docket");
    if (!admitted(req, res, url)) return;
    const part = url.searchParams.has("part");

    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    const asset = STATIC[url.pathname];
    if (req.method === "GET" && asset !== undefined) {
      send(res, 200, asset.type, asset.body);
      return;
    }
    const more = /^\/t\/([^/]+)\/more\/([a-z]+)$/.exec(url.pathname);
    if (req.method === "GET" && more !== null) {
      serveMore(res, more[1] ?? "", more[2] ?? "", url.searchParams.get("dir") ?? "");
      return;
    }
    const file = /^\/t\/([^/]+)\/(files|raw)\/(.+)$/.exec(url.pathname);
    if (req.method === "GET" && file !== null) {
      serveFile(res, file[1] ?? "", file[2] === "raw", file[3] ?? "", part);
      return;
    }
    const draft = /^\/d\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && url.pathname === "/settings") {
      const q = new URLSearchParams(url.search);
      q.set("panel", "settings");
      send(res, 302, "text/plain", "", { location: `/?${q}` });
      return;
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname.startsWith("/t/") || draft !== null)) {
      const c = ctx();
      let body: string;
      let title = BRAND;
      let remembered: Record<string, string> = {};
      try {
        if (url.pathname === "/") {
          const asked = ["tab", "t", "item"].some((k) => url.searchParams.has(k));
          const q = asked ? url.searchParams : lastHome(req.headers.cookie);
          remembered = homeCookie(q);
          const item = Number(q.get("item") ?? "");
          const asks = url.searchParams.get("panel");
          const panel =
            asks === "settings" || asks === "log"
              ? asks
              : url.searchParams.has("day") || url.searchParams.get("tab") === "log"
                ? "log"
                : null;
          const settings = () => {
            const schema = one<{ value: string }>(db, "SELECT value FROM meta WHERE key = 'schema_version'")?.value;
            return settingsMain(
              c,
              {
                path: options.dbPath,
                size: statSync(options.dbPath).size,
                backupFolder: folder(),
                backups: listBackups(folder()),
                schema: schema ?? SCHEMA_VERSION,
                phones: lanHost === null ? null : phones,
              },
              fetching(c, runner),
              { ...awayState(c), hasUrl: away.hasUrl, command: webhookCommand(sys.platform) },
            );
          };
          body = indexBody(
            c,
            live(c),
            {
              tab: q.get("tab") ?? "inbox",
              ticket: q.get("t"),
              item: Number.isInteger(item) && item > 0 ? item : null,
              day: url.searchParams.get("day"),
              panel,
            },
            settings,
          );
        } else if (draft !== null) {
          const label = decodeURIComponent(draft[2] ?? "");
          title = `${label} · ${BRAND}`;
          body = draftBody(c, decodeURIComponent(draft[1] ?? ""), label, live(c));
        } else {
          const id = decodeURIComponent(url.pathname.slice(3));
          title = `${id} · ${BRAND}`;
          body = ticketBody(c, id, live(c));
        }
      } catch (error) {
        if (!(error instanceof DocketError) && !(error instanceof URIError)) throw error;
        send(res, 404, "text/plain", error.message);
        return;
      }
      send(res, 200, "text/html", part ? body : page(c, title, body, token), remembered);
      return;
    }
    if (url.pathname.startsWith(`${API}/`)) {
      await api(req, res, url);
      return;
    }
    send(res, 404, "text/plain", "not found");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) send(res, 500, "text/plain", error instanceof Error ? error.message : String(error));
    });
  });

  const close = async () => {
    clearTimeout(pairTimer);
    clearInterval(watcher);
    clearInterval(keepalive);
    clearInterval(autoSync);
    clearInterval(fetchTimer);
    clearInterval(backupTimer);
    clearInterval(awayTimer);
    clearInterval(settleTimer);
    child?.kill("SIGTERM");
    for (const client of clients) client.end();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    watch.close();
  };

  return new Promise((resolve, reject) => {
    server.once("error", (error) => {
      clearInterval(watcher);
      clearInterval(keepalive);
      clearInterval(autoSync);
      clearInterval(fetchTimer);
      clearInterval(backupTimer);
      clearInterval(awayTimer);
      clearInterval(settleTimer);
      db.close();
      watch.close();
      reject(error);
    });
    server.listen(options.port, lanHost === null ? "127.0.0.1" : "::", () => {
      port = (server.address() as AddressInfo).port;
      resolve({ url: `http://127.0.0.1:${port}`, token, close });
    });
  });
}
