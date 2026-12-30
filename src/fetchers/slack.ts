import { mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ctx } from "../commands.ts";
import { SLACK_CHANNEL_KEYS, type SlackChannel, type SlackChannelKey, slackSources } from "../config.ts";
import { all, type ItemRow, one, type WaitRow } from "../db.ts";
import type { Fetched, Fetcher } from "../fetch.ts";
import { sizeText } from "../files.ts";
import { findWay, HttpError, type KeySpec, keyedCall, keyedDownload, type System, type Way } from "../keys.ts";
import { workspaceOf } from "../slackteam.ts";
import { clip, cut, DocketError } from "../util.ts";
import { keyCheck, keyWay } from "./keyed.ts";

const FIRST_LOOK_S = 2 * 86_400;
const DAY_S = 86_400;
const THREAD_LOOK_S = 3 * DAY_S;
const THREADS = 20;
const SEARCH_COUNT = 100;
const SEARCH_PAGES = 5;
const SEARCH_LAG_S = 600;
const DONE_REACTIONS = new Set(["white_check_mark", "heavy_check_mark", "ballot_box_with_check", "done"]);
const RECHECK = 30;
const MAX_BODY = 4000;
const MAX_WITH_FILES = 8000;
const NO_SCOPE = new Set(["missing_scope", "no_permission", "not_allowed_token_type"]);
const SLACKBOT = "USLACKBOT";
const LIST_PAGES = 20;
const FILES_SCOPE = "files:read";
const FILE_HOST = "files.slack.com";
const MAX_FILES = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_NAME = 80;

export const SLACK_KEY: KeySpec = {
  source: "slack",
  host: "slack.com",
  header: "Authorization: Bearer {key}",
  allow: [
    "GET /api/auth.test",
    "GET /api/search.messages",
    "GET /api/conversations.replies",
    "GET /api/conversations.info",
    "GET /api/conversations.list",
    "GET /api/users.info",
    "GET /api/users.list",
    "GET /api/files.info",
    "GET /api/usergroups.list",
    "GET /api/reactions.get",
  ],
};

type Channel = { id: string; name?: string; is_im?: boolean; is_mpim?: boolean; is_private?: boolean; user?: string };
type Attachment = {
  fallback?: string;
  pretext?: string;
  title?: string;
  title_link?: string;
  text?: string;
  blocks?: unknown[];
};
type SlackFile = {
  id: string;
  name?: string;
  title?: string;
  pretty_type?: string;
  size?: number;
  mode?: string;
  permalink?: string;
  is_external?: boolean;
  url_private_download?: string;
};
type Match = {
  ts: string;
  text: string;
  attachments?: Attachment[];
  files?: SlackFile[];
  blocks?: unknown[];
  permalink: string;
  user?: string;
  username?: string;
  bot_id?: string;
  channel?: Channel;
};
type Reaction = { name: string; users: string[] };
type User = {
  id: string;
  name?: string;
  real_name?: string;
  is_bot?: boolean;
  deleted?: boolean;
  profile?: { display_name?: string; real_name?: string; image_48?: string };
};
type Group = { id: string; handle: string; users?: string[] };
type Answer = { ok: boolean; error?: string; needed?: string };

class SlackError extends DocketError {
  readonly code: string;
  readonly needed: string | null;
  constructor(method: string, code: string, needed: string | null) {
    super(`slack ${method}: ${code}`);
    this.code = code;
    this.needed = needed;
  }
}

async function slackGet<T extends Answer>(
  sys: System,
  way: Way,
  method: string,
  args: Record<string, string>,
): Promise<T> {
  const query = new URLSearchParams(args).toString();
  const text = await keyedCall(sys, way, SLACK_KEY, "GET", `/api/${method}${query ? `?${query}` : ""}`);
  const answer = JSON.parse(text) as T;
  if (!answer.ok) throw new SlackError(method, answer.error ?? "not ok", answer.needed ?? null);
  return answer;
}

export function threadOf(url: string): { channel: string; ts: string } | null {
  const m = /slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?(.*))?$/.exec(url);
  if (m === null) return null;
  const thread = new URLSearchParams(m[4] ?? "").get("thread_ts");
  return { channel: m[1] as string, ts: thread ?? `${m[2]}.${m[3]}` };
}

export function messageOf(url: string): { channel: string; ts: string } | null {
  const m = /slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(url);
  return m === null ? null : { channel: m[1] as string, ts: `${m[2]}.${m[3]}` };
}

function conversationScope(channel: Channel | string): string {
  const c = typeof channel === "string" ? { id: channel } : channel;
  if (c.is_im === true || c.id.startsWith("D")) return "im:read";
  if (c.is_mpim === true) return "mpim:read";
  if (c.is_private === true || c.id.startsWith("G")) return "groups:read";
  return "channels:read";
}

function transient(error: unknown): string | null {
  if (error instanceof SlackError) return NO_SCOPE.has(error.code) ? null : error.code;
  if (error instanceof HttpError && (error.status === 429 || error.status >= 500)) return error.message;
  return null;
}

class Directory {
  readonly missing = new Set<string>();
  readonly failed = new Set<string>();
  private readonly users = new Map<string, string | null>();
  private readonly bots = new Map<string, boolean>();
  private readonly avatars = new Map<string, string | null>();
  private readonly channels = new Map<string, Channel | null>();
  private groups: Group[] | null = null;
  private named: Map<string, string> | null | undefined;
  private people: User[] | null | undefined;
  private readonly sys: System;
  private readonly way: Way;

  constructor(sys: System, way: Way, known: Match[]) {
    this.sys = sys;
    this.way = way;
    this.learn(known);
  }

  learn(known: Match[]): void {
    for (const m of known) if (m.user && m.username && !this.users.has(m.user)) this.users.set(m.user, m.username);
  }

  private async soft<T extends Answer>(method: string, args: Record<string, string>, scope: string): Promise<T | null> {
    try {
      return await slackGet<T>(this.sys, this.way, method, args);
    } catch (error) {
      const failure = transient(error);
      if (failure !== null) this.failed.add(`${method} ${failure}`);
      else this.missing.add(error instanceof SlackError ? (error.needed ?? scope) : scope);
      return null;
    }
  }

  private async lookup(id: string): Promise<void> {
    const r = await this.soft<Answer & { user: User }>("users.info", { user: id }, "users:read");
    const u = r?.user;
    const name = u?.profile?.display_name || u?.profile?.real_name || u?.real_name || u?.name || null;
    this.users.set(id, name ?? this.users.get(id) ?? null);
    this.avatars.set(id, u?.profile?.image_48 ?? null);
    if (r !== null || this.missing.has("users:read")) this.bots.set(id, u?.is_bot === true);
  }

  async user(id: string): Promise<string> {
    if (!this.users.has(id) || this.users.get(id) === null) await this.lookup(id);
    return this.users.get(id) ?? id;
  }

  async avatar(id: string): Promise<string | null> {
    if (!this.avatars.has(id)) await this.lookup(id);
    return this.avatars.get(id) ?? null;
  }

  async fromApp(m: Match): Promise<boolean | null> {
    if (m.bot_id !== undefined || m.user === undefined || m.user === SLACKBOT) return true;
    if (!this.bots.has(m.user)) await this.lookup(m.user);
    return this.bots.get(m.user) ?? null;
  }

  async channel(id: string, hint: Channel = { id }): Promise<Channel> {
    if (!this.channels.has(id)) {
      const r = await this.soft<Answer & { channel: Channel }>(
        "conversations.info",
        { channel: id },
        conversationScope(hint),
      );
      this.channels.set(id, r?.channel ?? null);
    }
    return { ...hint, ...(this.channels.get(id) ?? {}) };
  }

  async idsByName(): Promise<Map<string, string> | null> {
    if (this.named !== undefined) return this.named;
    const named = new Map<string, string>();
    let cursor = "";
    for (let page = 0; page < LIST_PAGES; page++) {
      const r = await this.soft<Answer & { channels: Channel[]; response_metadata?: { next_cursor?: string } }>(
        "conversations.list",
        { types: "public_channel,private_channel", exclude_archived: "true", limit: "1000", cursor },
        "channels:read",
      );
      if (r === null) {
        this.named = null;
        return null;
      }
      for (const c of r.channels) if (c.name) named.set(c.name, c.id);
      cursor = r.response_metadata?.next_cursor ?? "";
      if (cursor === "") break;
    }
    this.named = named;
    return named;
  }

  private async allPeople(): Promise<User[] | null> {
    if (this.people !== undefined) return this.people;
    const people: User[] = [];
    let cursor = "";
    for (let page = 0; page < LIST_PAGES; page++) {
      const r = await this.soft<Answer & { members: User[]; response_metadata?: { next_cursor?: string } }>(
        "users.list",
        { limit: "1000", cursor },
        "users:read",
      );
      if (r === null) {
        this.people = null;
        return null;
      }
      people.push(...r.members.filter((u) => u.deleted !== true));
      cursor = r.response_metadata?.next_cursor ?? "";
      if (cursor === "") break;
    }
    this.people = people;
    return people;
  }

  async idsOf(who: string): Promise<Set<string> | null> {
    const want = who.trim().replace(/^@/, "").toLowerCase();
    const people = await this.allPeople();
    if (people === null) return null;
    const called = (u: User) =>
      [u.name, u.real_name, u.profile?.display_name, u.profile?.real_name]
        .map((n) => (n ?? "").toLowerCase())
        .filter((n) => n !== "")
        .flatMap((n) => [n, n.split(/\s+/)[0]]);
    return new Set(people.filter((u) => u.id.toLowerCase() === want || called(u).includes(want)).map((u) => u.id));
  }

  private async allGroups(): Promise<Group[]> {
    if (this.groups === null) {
      const r = await this.soft<Answer & { usergroups: Group[] }>(
        "usergroups.list",
        { include_users: "true" },
        "usergroups:read",
      );
      this.groups = r?.usergroups ?? [];
    }
    return this.groups;
  }

  async group(id: string): Promise<string> {
    return (await this.allGroups()).find((g) => g.id === id)?.handle ?? id;
  }

  async groupsOf(user: string): Promise<Group[]> {
    return (await this.allGroups()).filter((g) => g.users?.includes(user) === true);
  }

  async replies(channel: string, ts: string, oldest: string): Promise<Match[]> {
    const r = await this.soft<Answer & { messages: Match[] }>(
      "conversations.replies",
      { channel, ts, oldest, limit: "100" },
      "channels:history",
    );
    return r?.messages ?? [];
  }

  async saveFile(folder: string, file: SlackFile): Promise<string | null> {
    if (this.way.kind !== "docket" || file.is_external === true || !/^F[A-Z0-9]+$/.test(file.id)) return null;
    if (file.size === undefined || file.size > MAX_FILE_BYTES) return null;
    const path = join(folder, file.id, safeName(file));
    if (statSync(path, { throwIfNoEntry: false })?.size === file.size) return path;
    if (this.missing.has(FILES_SCOPE)) return null;
    const r = await this.soft<Answer & { file: SlackFile }>("files.info", { file: file.id }, FILES_SCOPE);
    const url = r?.file.url_private_download;
    if (url === undefined || !url.startsWith(`https://${FILE_HOST}/`)) return null;
    try {
      const bytes = await keyedDownload(this.sys, this.way.key, SLACK_KEY, url);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(`${path}.part`, bytes, { mode: 0o600 });
      renameSync(`${path}.part`, path);
      return path;
    } catch (error) {
      this.failed.add(`file ${file.id} ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async reactions(channel: string, ts: string): Promise<{ user: string | null; reactions: Reaction[] } | null> {
    const r = await this.soft<Answer & { message?: { user?: string; reactions?: Reaction[] } }>(
      "reactions.get",
      { channel, timestamp: ts, full: "true" },
      "reactions:read",
    );
    return r === null ? null : { user: r.message?.user ?? null, reactions: r.message?.reactions ?? [] };
  }
}

export type Ambiguous = { entry: string; workspaces: string[] };
export type Resolved = {
  channels: SlackChannel[];
  unknown: string[];
  unresolved: string[];
  ambiguous?: Ambiguous[];
  why: string;
};

function lookupFailure(dir: Directory): string {
  const parts = [
    dir.missing.size === 0 ? "" : `missing ${[...dir.missing].sort().join(", ")}`,
    dir.failed.size === 0 ? "" : `failed ${[...dir.failed].sort().join(", ")}`,
  ].filter((p) => p !== "");
  return parts.join("; ") || "Slack returned no name";
}

async function resolveWith(dir: Directory, list: SlackChannel[], team: string): Promise<Resolved> {
  const channels: SlackChannel[] = [];
  const unknown: string[] = [];
  const unresolved: string[] = [];
  for (const c of list) {
    if (c.id !== "") {
      const found = (await dir.channel(c.id)).name;
      const name = found ?? c.name;
      const byName = name === "" ? (await dir.idsByName())?.get(c.id.toLowerCase()) : undefined;
      if (name === "" && byName === undefined) unresolved.push(c.id);
      if (byName !== undefined) channels.push({ id: byName, name: c.id.toLowerCase(), team });
      else channels.push(found === undefined ? { ...c, name } : { id: c.id, name, team });
      continue;
    }
    const named = await dir.idsByName();
    const id = named?.get(c.name);
    if (named === null) unresolved.push(`#${c.name}`);
    else if (id === undefined) unknown.push(c.name);
    channels.push(id === undefined ? c : { id, name: c.name, team });
  }
  return { channels, unknown, unresolved, why: unresolved.length === 0 ? "" : lookupFailure(dir) };
}

const label = (c: SlackChannel) => (c.id !== "" ? c.id : `#${c.name}`);

type Workspace = { name: string; team: string; dir: Directory };

async function workspaces(sys: System, sources: string[], whys: Set<string>): Promise<Workspace[] | null> {
  const found: Workspace[] = [];
  let looked = false;
  for (const source of sources) {
    const way = await findWay(sys, source);
    if (way.kind === "missing") continue;
    looked = true;
    try {
      const auth = await slackGet<Answer & { team_id: string; url?: string }>(sys, way, "auth.test", {});
      const name = workspaceOf(auth.url ?? "") ?? source.replace(/^slack-/, "");
      found.push({ name, team: auth.team_id, dir: new Directory(sys, way, []) });
    } catch (error) {
      whys.add(`${source}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return looked ? found : null;
}

export async function resolveChannels(sys: System, list: SlackChannel[], sources: string[]): Promise<Resolved> {
  const whys = new Set<string>();
  const known = await workspaces(sys, sources, whys);
  if (known === null) return { channels: list, unknown: [], unresolved: [], ambiguous: [], why: "" };
  const channels: SlackChannel[] = [];
  const unknown: string[] = [];
  const unresolved: string[] = [];
  const ambiguous: Ambiguous[] = [];
  for (const c of list) {
    const { where, ...entry } = c;
    if (entry.team !== undefined && entry.id !== "" && entry.name !== "") {
      channels.push(entry);
      continue;
    }
    const places = where === undefined ? known : known.filter((w) => w.name === where);
    if (where !== undefined && places.length === 0) {
      unknown.push(`${where}:${label(entry)} (no workspace ${where})`);
      continue;
    }
    const hits: { w: Workspace; c: SlackChannel }[] = [];
    let failed = known.length < sources.length && where === undefined;
    for (const w of places) {
      const r = await resolveWith(w.dir, [entry], w.team);
      const got = r.channels[0] as SlackChannel;
      if (got.team !== undefined) hits.push({ w, c: got });
      if (r.unresolved.length > 0) {
        failed = true;
        whys.add(r.why);
      }
    }
    if (hits.length > 1) ambiguous.push({ entry: label(entry), workspaces: hits.map((h) => h.w.name) });
    else if (hits.length === 1) channels.push((hits[0] as { c: SlackChannel }).c);
    else if (failed) unresolved.push(label(entry));
    else unknown.push(label(entry));
  }
  return { channels, unknown, unresolved, ambiguous, why: unresolved.length === 0 ? "" : [...whys].join("; ") };
}

function inChannels(list: SlackChannel[]): (m: Match) => boolean {
  return (m) =>
    m.channel !== undefined && list.some((c) => (c.id === "" ? c.name === m.channel?.name : c.id === m.channel?.id));
}

async function nameOf(dir: Directory, m: Match, fallback: string): Promise<string> {
  return m.user ? await dir.user(m.user) : (m.username ?? fallback);
}

function isCalled(name: string, who: string): boolean {
  const want = who.trim().replace(/^@/, "").toLowerCase();
  const full = name.toLowerCase();
  return want !== "" && (full === want || full.split(/\s+/)[0] === want);
}

async function byline(dir: Directory, m: Match): Promise<{ author: string | null; avatar: string | null }> {
  if (!m.user) return { author: m.username ?? null, avatar: null };
  return { author: await dir.user(m.user), avatar: await dir.avatar(m.user) };
}

const TOKEN = /<([^<>]+)>/g;

function link(label: string, url: string): string {
  const bare = (s: string) => s.replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (!/^https?:/.test(url)) return label;
  if (label === "" || bare(label) === bare(url)) return url;
  if (/[[\]]/.test(label)) return `${label} ${url}`;
  return `[${label}](${url.replaceAll(")", "%29")})`;
}

async function token(dir: Directory, inner: string, urls: boolean): Promise<string> {
  const [target = "", label] = inner.split("|", 2);
  if (target.startsWith("@")) return `@${label || (await dir.user(target.slice(1)))}`;
  if (target.startsWith("#")) return `#${label || (await dir.channel(target.slice(1))).name || target.slice(1)}`;
  if (target.startsWith("!subteam^")) return label || `@${await dir.group(target.slice("!subteam^".length))}`;
  if (target.startsWith("!")) return label || `@${target.slice(1).split("^")[0]}`;
  if (urls && /^https?:/.test(target)) return link(label ?? "", target);
  return label || target.replace(/^mailto:/, "");
}

async function readable(dir: Directory, text: string, urls = false): Promise<string> {
  const parts: string[] = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    parts.push(text.slice(last, m.index), await token(dir, m[1] ?? "", urls));
    last = m.index + m[0].length;
  }
  parts.push(text.slice(last));
  return parts.join("").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function inDm(c: Channel): boolean {
  return c.is_im === true || c.is_mpim === true || c.id.startsWith("D") || (c.name ?? "").startsWith("mpdm-");
}

function spot(m: Match): string {
  const where = messageOf(m.permalink);
  return where === null ? m.permalink : `${where.channel}/${where.ts}`;
}

type Thread = { where: Channel; ts: string; origin: string; after: string };

function threadsOf(found: { url: string; channel?: Channel; after: string }[], limit: number): Thread[] {
  const threads = new Map<string, Thread>();
  for (const f of found) {
    const thread = threadOf(f.url);
    if (thread === null) continue;
    const where = f.channel ?? { id: thread.channel };
    const key = `${thread.channel}/${thread.ts}`;
    if (inDm(where) || (threads.size >= limit && !threads.has(key))) continue;
    const after = threads.get(key)?.after ?? f.after;
    const earliest = Number(f.after) < Number(after) ? f.after : after;
    threads.set(key, { where, ts: thread.ts, origin: new URL(f.url).origin, after: earliest });
  }
  return [...threads.values()];
}

async function threadReplies(
  dir: Directory,
  me: string,
  threads: Thread[],
  known: (message: string) => boolean,
): Promise<Match[]> {
  const found: Match[] = [];
  for (const t of threads) {
    for (const m of await dir.replies(t.where.id, t.ts, t.after)) {
      if (m.ts === t.ts || m.user === me || Number(m.ts) <= Number(t.after)) continue;
      const message = `${t.origin}/archives/${t.where.id}/p${m.ts.replace(".", "")}`;
      if (known(message)) continue;
      found.push({ ...m, channel: t.where, permalink: `${message}?thread_ts=${t.ts}&cid=${t.where.id}` });
    }
  }
  return found;
}

async function place(dir: Directory, me: string, c: Channel | undefined, fromMe: boolean): Promise<string> {
  if (c === undefined) return "";
  const full = c.is_im || c.is_mpim || !c.name ? await dir.channel(c.id, c) : c;
  if (full.is_im === true || c.id.startsWith("D")) {
    const other = full.user ?? (/^U[A-Z0-9]+$/.test(c.name ?? "") ? c.name : undefined);
    return fromMe && other !== undefined ? `DM @${await dir.user(other)}` : "DM";
  }
  if (full.is_mpim === true || full.name?.startsWith("mpdm-")) {
    const names = (full.name ?? "")
      .replace(/^mpdm-/, "")
      .replace(/-\d+$/, "")
      .split("--")
      .filter((n) => n !== "" && n !== me);
    return names.length === 0 ? "group DM" : `group DM ${names.map((n) => `@${n}`).join(", ")}`;
  }
  return full.name ? `#${full.name}` : "";
}

async function line(dir: Directory, me: string, myName: string, m: Match): Promise<string> {
  const where = await place(dir, myName, m.channel, m.user === me);
  const who = m.user === me ? "me" : m.user ? await dir.user(m.user) : (m.username ?? "someone");
  const attachments = m.attachments ?? [];
  const raw =
    m.text ||
    attachments
      .flatMap((a) => [a.title, a.pretext, a.text, a.fallback])
      .find((t) => t !== undefined && t.trim() !== "") ||
    blockText([m.blocks, attachments.map((a) => a.blocks)]) ||
    filesOf(m).map(fileName).join(", ");
  const text = (await readable(dir, raw)).replaceAll("\n", " ").trim();
  return cut(`${where ? `${where} · ` : ""}${who}: ${text || "(no text)"}`, 200);
}

function blockText(node: unknown): string {
  return blockParts(node).join(" ").replace(/\s+/g, " ").trim();
}

function blockParts(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(blockParts);
  if (node === null || typeof node !== "object") return [];
  const o = node as Record<string, unknown>;
  const own = typeof o.text === "string" ? [o.text] : blockParts(o.text);
  return [...own, ...blockParts(o.elements), ...blockParts(o.fields)];
}

function filesOf(m: Match): SlackFile[] {
  return (m.files ?? []).filter((f) => f.mode !== "tombstone" && f.mode !== "hidden_by_limit");
}

function fileName(f: SlackFile): string {
  return f.name || f.title || f.id;
}

function safeName(f: SlackFile): string {
  const name = fileName(f).replace(/[^\p{L}\p{N} ._-]/gu, "_");
  return name.slice(-MAX_FILE_NAME).replace(/^[. ]+/, "") || f.id;
}

async function fileLine(dir: Directory, folder: string, f: SlackFile): Promise<string> {
  const path = await dir.saveFile(folder, f);
  const facts = [
    f.permalink === undefined ? fileName(f) : link(fileName(f), f.permalink),
    ...(f.pretty_type ? [f.pretty_type] : []),
    ...(f.size === undefined ? [] : [sizeText(f.size)]),
    ...(path === null ? [] : [`\`${path}\``]),
  ];
  return `File: ${facts.join(", ")}`;
}

async function withFiles(dir: Directory, folder: string, m: Match): Promise<string | undefined> {
  const said = await full(dir, m, true);
  const lines: string[] = [];
  for (const f of filesOf(m).slice(0, MAX_FILES)) lines.push(await fileLine(dir, folder, f));
  const parts = [...(said === undefined ? [] : [said]), ...(lines.length === 0 ? [] : [lines.join("\n")])];
  return parts.length === 0 ? undefined : clip(parts.join("\n\n"), MAX_WITH_FILES);
}

async function said(dir: Directory, m: Match): Promise<string> {
  const text = (await full(dir, m)) ?? filesOf(m).map(fileName).join(", ");
  return text.replaceAll("\n", " ");
}

function attachmentTitle(a: Attachment, urls: boolean): string | undefined {
  return urls && a.title && a.title_link && !/[<>|]/.test(a.title) ? `<${a.title_link}|${a.title}>` : a.title;
}

async function full(dir: Directory, m: Match, urls = false): Promise<string | undefined> {
  const parts = [m.text, ...(m.attachments ?? []).flatMap((a) => [a.pretext, attachmentTitle(a, urls), a.text])];
  const said = [...new Set(parts.filter((p) => p !== undefined && p.trim() !== ""))].join("\n\n");
  const raw = said || m.attachments?.[0]?.fallback || blockText([m.blocks, m.attachments?.map((a) => a.blocks)]);
  return raw === "" ? undefined : clip(await readable(dir, raw, urls), MAX_BODY);
}

async function search(sys: System, way: Way, query: string, floor: number): Promise<{ found: Match[]; cut: boolean }> {
  const found: Match[] = [];
  for (let page = 1; page <= SEARCH_PAGES; page++) {
    const r = await slackGet<Answer & { messages?: { matches: Match[] } }>(sys, way, "search.messages", {
      query,
      sort: "timestamp",
      sort_dir: "desc",
      count: String(SEARCH_COUNT),
      page: String(page),
    }).catch((error: unknown) => {
      if (page === 1) throw error;
      return null;
    });
    if (r === null) return { found, cut: true };
    const matches = r.messages?.matches ?? [];
    found.push(...matches);
    if (matches.length < SEARCH_COUNT || Number(matches.at(-1)?.ts) <= floor) return { found, cut: false };
  }
  return { found, cut: true };
}

function reactionState(reactions: Reaction[], me: string): { state: string; done: boolean } | null {
  const mine = reactions.filter((r) => r.users.includes(me));
  if (mine.length === 0) return null;
  const done = mine.some((r) => DONE_REACTIONS.has(r.name));
  return { state: `reacted ${mine.map((r) => `:${r.name}:`).join(" ")}`, done };
}

async function fetchSlack(sys: System, ctx: Ctx, cursor: string | null, spec: KeySpec): Promise<Fetched> {
  const way = await keyWay(sys, spec);
  const auth = await slackGet<Answer & { user_id: string; user?: string; url: string; team_id: string }>(
    sys,
    way,
    "auth.test",
    {},
  );
  const me = auth.user_id;
  const host = new URL(auth.url).host;
  const ours = (url: string) => url.startsWith(`https://${host}/`);
  const dir = new Directory(sys, way, []);
  const folder = join(dirname(ctx.files), "slack");
  const lists = {} as Record<SlackChannelKey, SlackChannel[]>;
  const unknown: string[] = [];
  const inTeam = (c: SlackChannel) => c.team === undefined || c.team === auth.team_id;
  const alone = ctx.config.slackWorkspaces.length === 1;
  for (const key of SLACK_CHANNEL_KEYS) {
    const r = await resolveWith(dir, ctx.config[key].filter(inTeam), auth.team_id);
    lists[key] = r.channels;
    const mine = new Set(ctx.config[key].filter((c) => alone || c.team === auth.team_id).map(label));
    const lost = [
      ...r.unknown.map((name) => `#${name}`),
      ...r.unresolved.filter((u) => mine.has(u) && !u.startsWith("#")),
    ];
    unknown.push(...lost.map((l) => `${l} (${key})`));
  }
  const ignored = inChannels(lists.slackIgnoreChannels);
  const kept = (m: Match) => !ignored(m);
  const since = cursor ?? String(Math.floor(ctx.now.getTime() / 1000) - FIRST_LOOK_S);
  const day = (s: number) => new Date((s - DAY_S) * 1000).toISOString().slice(0, 10);
  // Search can list a message minutes late, so look back past the cursor for ones not stored yet.
  const floor = cursor === null ? Number(since) : Math.min(Number(since), ctx.now.getTime() / 1000 - SEARCH_LAG_S);
  const after = day(floor);
  const threadsAfter = day(Math.min(Number(since), Math.floor(ctx.now.getTime() / 1000) - THREAD_LOOK_S));
  const known = (message: string) =>
    one(
      ctx.db,
      "SELECT 1 FROM item WHERE instr(url, ?1) = 1 UNION ALL SELECT 1 FROM item_fold WHERE instr(url, ?1) = 1 LIMIT 1",
      message,
    ) !== undefined;
  const answers = all<ItemRow>(ctx.db, "SELECT * FROM item WHERE source = 'slack' AND kind = 'thread'").flatMap((i) => {
    const thread = threadOf(i.url ?? "");
    return thread === null ? [] : [{ ...thread, at: Date.parse(i.changed_at) / 1000 }];
  });
  const inAnswer = (m: Match): boolean => {
    const thread = threadOf(m.permalink);
    return (
      thread !== null && answers.some((a) => a.channel === thread.channel && a.ts === thread.ts && a.at >= Number(m.ts))
    );
  };
  const newer = (m: Match) =>
    Number(m.ts) > Number(since) ||
    (Number(m.ts) > floor && !known(m.permalink.split("?")[0] ?? m.permalink) && !inAnswer(m));
  let cutShort = 0;
  const find = async (query: string): Promise<Match[]> => {
    const r = await search(sys, way, query, floor);
    if (r.cut) cutShort++;
    return r.found;
  };
  const mentions = (await find(`<@${me}> after:${after}`)).filter(newer).filter(kept);
  const recent = await find(`from:<@${me}> after:${threadsAfter}`);
  const sent = recent.filter(newer).filter(kept);
  const dms = (await find(`to:<@${me}> after:${after}`)).filter(
    (m) => newer(m) && m.user !== me && m.channel !== undefined && inDm(m.channel),
  );
  const inList = async (list: SlackChannel[]): Promise<Match[]> => {
    const found: Match[] = [];
    for (const c of list) {
      if (c.name === "" || (c.team === undefined && !alone)) continue;
      const got = await find(`in:#${c.name} after:${after}`);
      found.push(...got.filter((m) => newer(m) && m.user !== me && kept(m)));
    }
    return found;
  };
  const alerts = await inList(lists.slackAlertChannels);
  const watched = await inList(lists.slackWatchChannels);
  dir.learn([...mentions, ...recent, ...dms, ...alerts, ...watched]);
  const pinged: [Match, string][] = mentions.map((m) => [m, "mention"]);
  const inGroupChannels = inChannels(lists.slackGroupChannels);
  const groups = lists.slackGroupChannels.length === 0 ? [] : await dir.groupsOf(me);
  for (const g of groups) {
    const found = (await find(`<!subteam^${g.id}> after:${after}`)).filter(newer).filter(kept).filter(inGroupChannels);
    dir.learn(found);
    pinged.push(...found.map((m): [Match, string] => [m, `mention @${g.handle}`]));
  }
  const myName = auth.user ?? me;
  const following = all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE source = 'slack' AND kind = 'message' AND needs_me = 1 AND closed_at IS NULL
       AND ignored IS NULL AND instr(url, ?) = 1 ORDER BY first_seen DESC LIMIT ?`,
    `https://${host}/`,
    THREADS,
  );
  const openDirs = ctx.config.openDirs;
  const linked = all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE source = 'slack' AND kind = 'thread' AND closed_at IS NULL AND ignored IS NULL
       AND instr(url, ?) = 1 AND NOT EXISTS (SELECT 1 FROM wait WHERE wait.url = item.url)
       AND ticket_id IN (SELECT id FROM ticket WHERE dir IN (${openDirs.map(() => "?").join(", ")}))
     ORDER BY first_seen DESC LIMIT ?`,
    `https://${host}/`,
    ...openDirs,
    THREADS,
  );
  const threads = threadsOf(
    [
      ...recent.filter(kept).map((m) => ({ url: m.permalink, channel: m.channel, after: since })),
      ...pinged.map(([m]) => ({ url: m.permalink, channel: m.channel, after: m.ts })),
      ...following.flatMap((i) => {
        const at = messageOf(i.url ?? "");
        return at === null ? [] : [{ url: i.url ?? "", after: at.ts }];
      }),
      ...linked.map((i) => ({ url: i.url ?? "", after: since })),
    ],
    2 * THREADS,
  );
  const inThreads = await threadReplies(dir, me, threads, known);
  let newest = Number(since);
  for (const m of [...pinged.map(([m]) => m), ...sent, ...dms, ...alerts, ...watched, ...inThreads])
    newest = Math.max(newest, Number(m.ts));

  const out: Record<string, unknown>[] = [];
  const held = new Set<string>();
  const seen = new Set(alerts.map(spot));
  for (const m of alerts) {
    out.push({
      source: "slack",
      kind: "alert",
      url: m.permalink,
      title: await line(dir, me, myName, m),
      body: await full(dir, m),
      ...(await byline(dir, m)),
      state: "alert",
      needs_me: true,
    });
  }
  for (const [m, state] of pinged) {
    if (m.user === me || seen.has(spot(m))) continue;
    const app = m.channel !== undefined && inDm(m.channel) ? await dir.fromApp(m) : false;
    if (app === null) held.add(spot(m));
    if (app !== false) continue;
    seen.add(spot(m));
    out.push({
      source: "slack",
      kind: "message",
      url: m.permalink,
      title: await line(dir, me, myName, m),
      body: await withFiles(dir, folder, m),
      ...(await byline(dir, m)),
      state,
      needs_me: true,
    });
  }
  const fromPeople: Match[] = [];
  for (const m of dms) {
    const app = await dir.fromApp(m);
    if (app === null) held.add(spot(m));
    if (app === false) fromPeople.push(m);
  }
  for (const [m, state] of [
    ...fromPeople.map((d) => [d, "dm"] as const),
    ...inThreads.map((r) => [r, "reply"] as const),
    ...watched.map((w) => [w, "channel"] as const),
  ]) {
    if (seen.has(spot(m))) continue;
    seen.add(spot(m));
    out.push({
      source: "slack",
      kind: "message",
      url: m.permalink,
      title: await line(dir, me, myName, m),
      body: await withFiles(dir, folder, m),
      ...(await byline(dir, m)),
      state,
      needs_me: true,
    });
  }
  for (const m of sent) {
    out.push({
      source: "slack",
      kind: "message",
      url: m.permalink,
      title: await line(dir, me, myName, m),
      body: await full(dir, m, true),
      author: "me",
      state: "sent",
      needs_me: false,
    });
  }

  const open = all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE source = 'slack' AND kind IN ('message', 'alert', 'thread') AND needs_me = 1 AND closed_at IS NULL
       AND ignored IS NULL AND instr(url, ?) = 1 ORDER BY first_seen DESC LIMIT ?`,
    `https://${host}/`,
    RECHECK,
  );
  const toCheck = new Map<string, Record<string, unknown>>();
  const answeredAt = new Map<string, number>();
  for (const i of open) {
    if (!i.url) continue;
    toCheck.set(i.url, { source: "slack", kind: i.kind, url: i.url });
    if (i.kind === "thread") answeredAt.set(i.url, Date.parse(i.changed_at) / 1000);
  }
  for (const item of out) if (item.needs_me === true) toCheck.set(item.url as string, item);
  for (const [url, item] of toCheck) {
    if (item.kind === "thread") continue;
    const at = messageOf(url);
    if (at === null) continue;
    const got = await dir.reactions(at.channel, at.ts);
    if (got === null && dir.missing.has("reactions:read")) break;
    const reacted = got === null ? null : reactionState(got.reactions, me);
    if (reacted === null) continue;
    if (!out.includes(item)) out.push(item);
    item.state = reacted.state;
    item.needs_me = !reacted.done;
  }
  const replies = recent.flatMap((m) => {
    const thread = threadOf(m.permalink);
    const dm = m.channel !== undefined && inDm(m.channel);
    return thread === null ? [] : [{ ...thread, at: Number(m.ts), dm }];
  });
  for (const [url, item] of toCheck) {
    if (item.needs_me === false || item.kind === "alert") continue;
    const thread = threadOf(url);
    const at = messageOf(url);
    if (thread === null || at === null) continue;
    const after = answeredAt.get(url) ?? Number(at.ts);
    const replied = replies.some((r) => r.channel === thread.channel && r.at > after && (r.dm || r.ts === thread.ts));
    if (!replied) continue;
    if (!out.includes(item)) out.push(item);
    item.state = "replied";
    item.needs_me = false;
  }

  const answered: string[] = [];
  const unread: string[] = [];
  const tracked: { channel: string; ts: string; after: number }[] = [];
  const waits = all<WaitRow>(ctx.db, "SELECT * FROM wait WHERE closed_at IS NULL");
  for (const w of waits) {
    const thread = threadOf(w.url);
    if (thread === null || !ours(w.url)) continue;
    const askedAt = String(Math.max(Date.parse(w.asked_at), Date.parse(w.reopened_at ?? w.asked_at)) / 1000);
    const messages = await slackGet<Answer & { messages: Match[] }>(sys, way, "conversations.replies", {
      channel: thread.channel,
      ts: thread.ts,
      oldest: askedAt,
      limit: "100",
    }).then(
      (r) => r.messages,
      (error: unknown) => {
        unread.push(`${w.who} (${error instanceof Error ? error.message : String(error)})`);
        return null;
      },
    );
    if (messages === null) continue;
    const after = messages.filter((m) => m.user !== me && Number(m.ts) > Number(askedAt) && m.ts !== thread.ts);
    const waitedOn = after.length === 0 ? new Set<string>() : await dir.idsOf(w.who);
    let reply = after.find(
      (m) => waitedOn !== null && (waitedOn.size === 0 || (m.user !== undefined && waitedOn.has(m.user))),
    );
    if (waitedOn === null)
      for (const m of after) if (reply === undefined && isCalled(await nameOf(dir, m, ""), w.who)) reply = m;
    const aside = after.at(-1);
    let title: string | null = null;
    let body: string | undefined;
    let author = w.who;
    let state = "answered";
    let reacted = false;
    if (reply !== undefined) {
      body = await withFiles(dir, folder, reply);
      author = await nameOf(dir, reply, w.who);
      title = `${author} answered: ${await said(dir, reply)}`;
    } else if (w.reopened_at === null && aside === undefined) {
      const asked = messageOf(w.url);
      const got = asked === null ? null : await dir.reactions(asked.channel, asked.ts);
      const mine = got !== null && got.user === me;
      const theirs = mine ? got.reactions.find((x) => x.users.some((u) => u !== me)) : undefined;
      const by = theirs?.users.find((u) => u !== me);
      if (theirs !== undefined && by !== undefined) {
        author = await dir.user(by);
        title = `${author} reacted :${theirs.name}:`;
        reacted = true;
      }
    }
    if (title === null && aside !== undefined) {
      body = await withFiles(dir, folder, aside);
      author = await nameOf(dir, aside, w.who);
      title = `${author} replied: ${await said(dir, aside)}`;
      state = "replied";
    }
    if (title === null) continue;
    tracked.push({ ...thread, after: Number(askedAt) });
    if (state === "answered") answered.push(w.url);
    out.push({
      source: "slack",
      kind: "thread",
      url: w.url,
      title: cut(title, 200),
      body,
      author,
      ticket: w.ticket_id,
      state,
      needs_me: !reacted,
    });
  }
  const notes = [
    dir.missing.size === 0
      ? ""
      : `missing ${[...dir.missing].sort().join(", ")}: names, DMs, group mentions, reactions or files are left out`,
    dir.failed.size === 0 ? "" : `failed ${[...dir.failed].sort().join(", ")}`,
    held.size === 0 ? "" : `${held.size} DMs from unchecked senders wait for the next sync`,
    unread.length === 0 ? "" : `could not read the thread waited on for ${unread.join(", ")}`,
    cutShort === 0 ? "" : `more than ${SEARCH_COUNT * SEARCH_PAGES} new messages in a search: the oldest are left out`,
    unknown.length === 0 ? "" : `no channel ${unknown.join(", ")}`,
  ].filter((n) => n !== "");
  const next = held.size === 0 ? newest.toFixed(6) : since;
  const inTracked = (url: unknown): boolean => {
    const thread = typeof url === "string" ? threadOf(url) : null;
    const at = typeof url === "string" ? messageOf(url) : null;
    if (thread === null || at === null) return false;
    return tracked.some((t) => t.channel === thread.channel && t.ts === thread.ts && Number(at.ts) > t.after);
  };
  const folded = all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE source = 'slack' AND kind = 'message' AND needs_me = 1 AND closed_at IS NULL
       AND instr(url, ?) = 1`,
    `https://${host}/`,
  )
    .filter((i) => inTracked(i.url))
    .map((i) => ({ source: "slack", kind: "message", url: i.url, state: "in thread", needs_me: false }));
  const shown = out.filter((i) => !(i.kind === "message" && i.state !== "sent" && inTracked(i.url)));
  return {
    items: [...shown, ...folded],
    cursor: next,
    answered,
    warning: notes.length === 0 ? null : notes.join("; "),
    channels: SLACK_CHANNEL_KEYS.flatMap((key) => lists[key]).filter((c) => c.team === auth.team_id),
    team: { host, id: auth.team_id },
  };
}

function slackFetcher(name: string): Fetcher {
  const spec = { ...SLACK_KEY, source: name };
  return {
    name,
    key: spec,
    check: (sys) => keyCheck(sys, spec),
    fetch: (sys, ctx, cursor) => fetchSlack(sys, ctx, cursor, spec),
  };
}

export function workspaceFetchers(ctx: Ctx): Fetcher[] {
  return slackSources(ctx.config).map(slackFetcher);
}
