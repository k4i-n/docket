import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Ctx, Result } from "./commands.ts";
import { type Config, type GithubQueryKey, githubQuery, MAX_ASK, REVIEW_ASK, repoTerms } from "./config.ts";
import {
  all,
  type DraftRow,
  FINISHED_STATES,
  getTicket,
  type ItemRow,
  NEXT_ITEM_ID,
  one,
  type ReplyRow,
  transaction,
} from "./db.ts";
import { didText, findDid, isDid, rowDid } from "./did.ts";
import { span } from "./horizon.ts";
import { placedOn } from "./placement.ts";
import { SOURCE_NAME } from "./sources.ts";
import { cut, DocketError, githubName, githubRef, laterTime, linkKind, linkSource, nowIso, nowTs } from "./util.ts";

export const ITEM_KINDS = [
  "pr",
  "issue",
  "review_request",
  "thread",
  "message",
  "mail",
  "alert",
  "doc",
  "run",
  "other",
] as const;

export type ItemInput = {
  source: string;
  ref: string;
  kind: string;
  title: string | null;
  url: string | null;
  state: string | null;
  author: string | null;
  avatar: string | null;
  ticket_id: string | null;
  needs_me: boolean | null;
  context: string | null;
  body: string | null;
  detail: string | null;
  handled: string | null;
  asked_at: string | null;
  judge: boolean;
};

export type Upsert = "new" | "changed" | "unchanged";

const MAX_TITLE = 240;
const MAX_DETAIL = 240;
const ANSWERS = ["yes", "no"];
const MAX_LENGTH: Record<string, number> = {
  ref: 2048,
  url: 2048,
  state: 60,
  author: 120,
  avatar: 2048,
  context: 8000,
  body: 8000,
  handled: 120,
};
const INPUT_KEYS = [
  "source",
  "ref",
  "kind",
  "title",
  "url",
  "state",
  "author",
  "avatar",
  "ticket",
  "needs_me",
  "context",
  "body",
  "detail",
  "handled",
  "asked_at",
  "judge",
];

function rowDidText(db: DatabaseSync, kind: "item" | "draft", row: number): string {
  const id = rowDid(db, kind, row);
  return id === null ? "d#?" : didText(id);
}

export function itemDid(db: DatabaseSync, i: Pick<ItemRow, "id">): string {
  return rowDidText(db, "item", i.id);
}

export function itemByRef(db: DatabaseSync, ref: string): ItemRow | undefined {
  return one<ItemRow>(db, "SELECT * FROM item WHERE ref = ?", ref);
}

const GITHUB_REF = /^([\w.-]+\/[\w.-]+)#(\d+)$/;

export function itemName(i: Pick<ItemRow, "title" | "url" | "ref">): string {
  return i.title ?? githubName(i.url ?? i.ref) ?? i.url ?? i.ref;
}

export function itemLabel(i: Pick<ItemRow, "title" | "url" | "ref">, max: number): string {
  if (i.title === null) return cut(itemName(i), max);
  const title = cut(i.title, max);
  const ref = githubRef(i.url);
  return ref === null ? title : `${ref} ${title}`;
}

export function itemByGithubRef(db: DatabaseSync, ref: string): ItemRow | undefined {
  const m = GITHUB_REF.exec(ref);
  if (m === null) return undefined;
  const base = `https://github.com/${m[1]}`;
  return itemByRef(db, `${base}/pull/${m[2]}`) ?? itemByRef(db, `${base}/issues/${m[2]}`);
}

export function queued(i: Pick<ItemRow, "ask_answer" | "ask_at" | "changed_at">): boolean {
  return i.ask_answer === "yes" && i.ask_at !== null && i.changed_at <= i.ask_at;
}

export function findItem(db: DatabaseSync, given: string): ItemRow {
  if (isDid(given)) {
    const d = findDid(db, given);
    if (d.kind !== "item") throw new DocketError(`${didText(d.id)} is a ${d.kind}, not an item`);
    if (d.gone_at !== null) throw new DocketError(`${didText(d.id)} is gone: its item was deleted`);
    return findItem(db, String(d.row));
  }
  const key = given.replace(/^item\s+/i, "").trim();
  const item = /^\d+$/.test(key)
    ? one<ItemRow>(db, "SELECT * FROM item WHERE id = ?", Number(key))
    : (itemByRef(db, key) ?? itemByGithubRef(db, key));
  if (!item) throw new DocketError(`no item ${key} (plate lists open items by d#)`);
  return item;
}

export const KIND_NAME: Record<string, string> = {
  pr: "PR",
  issue: "Issue",
  review_request: "Review request",
  thread: "Thread",
  message: "Message",
  mail: "Mail",
  alert: "Alert",
  doc: "Doc",
  run: "Run",
  other: "Link",
};

function describe(i: Pick<ItemRow, "kind" | "title" | "url" | "ref">): string {
  return `${KIND_NAME[i.kind] ?? i.kind} ${cut(itemName(i), 120)}`;
}

function event(ctx: Ctx, ticketId: string, text: string, ref: string): void {
  ctx.db
    .prepare(
      "INSERT INTO event(ticket_id, ts, kind, text, source, ref, created_at) VALUES (?, ?, 'sync', ?, 'sync', ?, ?)",
    )
    .run(ticketId, nowTs(ctx.now, ctx.config.timezone), text, ref, nowIso(ctx.now));
  ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(nowIso(ctx.now), ticketId);
}

export const UNPLACED = "unplaced";
export const UNPLACED_HINT = "attach to a ticket, ticket_new then attach, or drop with why (not mine)";
const THREAD_KINDS = ["thread", "message", "mail"];

export function unplacedItems(ctx: Ctx): ItemRow[] {
  const { from } = span(ctx.config.horizon, ctx.now, ctx.config.timezone);
  return all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE ticket_id IS NULL AND needs_me = 1 AND ignored IS NULL AND detached = 0
       AND (closed_at IS NULL OR closed_at >= ?)
     ORDER BY closed_at IS NOT NULL, coalesce(closed_at, first_seen) DESC, id DESC`,
    from,
  );
}

export function unplacedWhy(ctx: Ctx, i: Pick<ItemRow, "kind" | "title" | "url" | "ref">): string {
  const pattern = new RegExp(ctx.config.ticketIdPattern, "gi");
  const key = [i.title, i.url, i.ref].flatMap((t) => [...(t ?? "").matchAll(pattern)].map((m) => m[0]))[0];
  if (key !== undefined) return `no ticket ${key.toUpperCase()}`;
  return THREAD_KINDS.includes(i.kind) ? "new thread" : "no ticket id";
}

function matchTicket(ctx: Ctx, texts: (string | null)[]): string | null {
  const pattern = new RegExp(ctx.config.ticketIdPattern, "gi");
  for (const text of texts) {
    for (const [found] of (text ?? "").matchAll(pattern)) {
      const ticket = one<{ id: string }>(ctx.db, "SELECT id FROM ticket WHERE id = ? COLLATE NOCASE", found);
      if (ticket) return ticket.id;
    }
  }
  return null;
}

const SLACK_REPLY = /^(https:\/\/[^/]+\/archives\/[A-Z0-9]+\/)p\d+\?(?:.*&)?thread_ts=(\d+)\.(\d+)/;

function byThread(ctx: Ctx, url: string | null): string | null {
  const m = SLACK_REPLY.exec(url ?? "");
  if (m === null) return null;
  const [, channel, sec, frac] = m as unknown as [string, string, string, string];
  return (
    one<{ ticket_id: string }>(
      ctx.db,
      `SELECT ticket_id FROM item WHERE ticket_id IS NOT NULL
         AND (ref = ?1 OR url = ?1 OR (instr(url, ?2) = 1 AND instr(url, ?3) > 0))
       ORDER BY changed_at DESC LIMIT 1`,
      `${channel}p${sec}${frac}`,
      channel,
      `thread_ts=${sec}.${frac}`,
    )?.ticket_id ?? null
  );
}

function byRule(ctx: Ctx, i: Pick<ItemInput, "source" | "kind" | "title" | "author">): string | null {
  const id = placedOn(ctx.config.placement, i);
  if (id === null) return null;
  return one<{ id: string }>(ctx.db, "SELECT id FROM ticket WHERE id = ? COLLATE NOCASE", id)?.id ?? null;
}

const REPO_KINDS = ["review_request", "pr"];

function repoOf(i: { source: string; kind: string; url: string | null; ref: string }): string | null {
  if (i.source !== "github" || !REPO_KINDS.includes(i.kind)) return null;
  return /github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(i.url ?? i.ref)?.[1] ?? null;
}

const QUERY_KEY: Record<string, GithubQueryKey> = {
  review_request: "githubReviewQuery",
  pr: "githubPrQuery",
};

function repoExcluded(config: Config, i: { source: string; kind: string; url: string | null; ref: string }): boolean {
  const repo = repoOf(i);
  const key = QUERY_KEY[i.kind];
  if (repo === null || key === undefined) return false;
  return repoTerms(githubQuery(config, key)).some((r) => r.toLowerCase() === repo.toLowerCase());
}

export function applyExcludedRepos(ctx: Ctx): void {
  const at = nowIso(ctx.now);
  const github = all<ItemRow>(
    ctx.db,
    "SELECT * FROM item WHERE source = 'github' AND coalesce(ignored, 'repo') = 'repo'",
  );
  transaction(ctx.db, () => {
    for (const i of github) {
      const excluded = repoExcluded(ctx.config, i);
      if (excluded && i.ignored === null)
        ctx.db
          .prepare("UPDATE item SET ignored = 'repo', closed_at = coalesce(closed_at, ?) WHERE id = ?")
          .run(at, i.id);
      if (!excluded && i.ignored === "repo")
        ctx.db
          .prepare(
            `UPDATE item SET ignored = NULL, snoozed_until = NULL,
               closed_at = CASE WHEN coalesce(state, '') IN ('done', 'merged', 'closed') THEN closed_at END WHERE id = ?`,
          )
          .run(i.id);
    }
  });
}

const PR_TITLE = /^Title:\s*(.+)$/i;

export function prBodyTitle(body: string): string | null {
  return PR_TITLE.exec(body.split("\n", 1)[0]?.trim() ?? "")?.[1]?.trim() ?? null;
}

function postPrDraft(ctx: Ctx, ref: string): void {
  const item = itemByRef(ctx.db, ref);
  if (item === undefined || item.kind !== "pr" || item.ticket_id === null || item.title === null) return;
  const title = item.title.trim();
  const url = item.url ?? item.ref;
  const drafts = all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE ticket_id = ? AND status = 'draft' AND match_ref IS NULL",
    item.ticket_id,
  ).filter((d) => prBodyTitle(d.body) === title);
  const at = nowIso(ctx.now);
  const [only] = drafts;
  if (only !== undefined && drafts.length === 1) {
    ctx.db
      .prepare(
        "UPDATE draft SET status = 'posted', posted_at = ?, sent_text = ?, sent_ref = ?, updated_at = ? WHERE id = ?",
      )
      .run(nowTs(ctx.now, ctx.config.timezone), item.body, url, at, only.id);
    return;
  }
  const ask = ctx.db.prepare("UPDATE draft SET match_text = ?, match_ref = ?, updated_at = ? WHERE id = ?");
  for (const d of drafts) ask.run(item.body ?? title, url, at, d.id);
}

export function upsertItem(ctx: Ctx, input: ItemInput, withEvents: boolean): Upsert {
  const result = writeItem(ctx, input, withEvents);
  if (result !== "unchanged") postPrDraft(ctx, input.ref);
  return result;
}

const FOLD_WINDOW_MS = 3_600_000;

export type Folds = { count: number; last: string; url: string | null };

export function folds(db: DatabaseSync, item: ItemRow): Folds | null {
  const latest = one<{ n: number; seen_at: string; url: string | null }>(
    db,
    `SELECT (SELECT count(*) FROM item_fold WHERE item_id = ?) AS n, seen_at, url FROM item_fold
     WHERE item_id = ? ORDER BY seen_at DESC, rowid DESC LIMIT 1`,
    item.id,
    item.id,
  );
  return latest === undefined ? null : { count: latest.n + 1, last: latest.seen_at, url: latest.url };
}

function foldInto(ctx: Ctx, input: ItemInput, at: string): ItemRow | undefined {
  if (input.kind !== "alert") return undefined;
  return one<ItemRow>(
    ctx.db,
    `SELECT * FROM item i WHERE source = ? AND kind = 'alert' AND closed_at IS NULL AND ignored IS NULL
       AND title IS ? AND body IS ?
       AND max(first_seen, coalesce((SELECT max(seen_at) FROM item_fold f WHERE f.item_id = i.id), '')) >= ?
     ORDER BY id DESC LIMIT 1`,
    input.source,
    input.title,
    input.body,
    nowIso(new Date(Date.parse(at) - FOLD_WINDOW_MS)),
  );
}

const RECOVERY =
  /\b(?:resolved|recovered|recovery|works again|back to normal|cancell?ed)\b|\[ok\]|^ok\b|:white_check_mark:/i;
const ALERT_WORDS =
  /\[[^\]]*\]|:[a-z0-9_+-]+:|\b(?:resolved|recovered|recovery|works again|back to normal|cancell?ed|ok|firing|triggered|alerting|alert|problem)\b/gi;

const RESOLVED = "resolved";
const ALERT_ONLY = "alert that needs nobody";

export function recovers(title: string | null): boolean {
  return RECOVERY.test(title ?? "");
}

export function alertSubject(title: string | null): string {
  return (title ?? "")
    .replace(ALERT_WORDS, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function closeRecovered(ctx: Ctx, input: ItemInput, at: string): void {
  const subject = alertSubject(input.title);
  if (subject === "") return;
  const open = all<ItemRow>(
    ctx.db,
    "SELECT * FROM item WHERE source = ? AND kind = 'alert' AND needs_me = 1 AND closed_at IS NULL AND ignored IS NULL",
    input.source,
  ).filter((i) => alertSubject(i.title) === subject);
  const close = ctx.db.prepare(
    `UPDATE item SET needs_me = 0, closed_at = ?, changed_at = ?, auto = '${RESOLVED}' WHERE id = ?`,
  );
  for (const i of open) close.run(at, at, i.id);
}

const REPLY_KINDS = ["thread"];

function keepReply(ctx: Ctx, id: number, input: ItemInput, at: string): void {
  if (!REPLY_KINDS.includes(input.kind)) return;
  const text = input.body ?? input.title;
  if (text === null) return;
  const last = one<{ text: string }>(
    ctx.db,
    "SELECT text FROM item_reply WHERE item_id = ? ORDER BY id DESC LIMIT 1",
    id,
  );
  if (last?.text === text) return;
  ctx.db
    .prepare("INSERT INTO item_reply(item_id, at, author, text) VALUES (?, ?, ?, ?)")
    .run(id, at, input.author, text);
}

export function replies(db: DatabaseSync, id: number): ReplyRow[] {
  return all<ReplyRow>(db, "SELECT * FROM item_reply WHERE item_id = ? ORDER BY at, id", id);
}

function writeItem(ctx: Ctx, given: ItemInput, withEvents: boolean): Upsert {
  const { db } = ctx;
  const at = nowIso(ctx.now);
  const existing = itemByRef(db, given.ref);
  const recovered = given.kind === "alert" && recovers(given.title);
  if (recovered) closeRecovered(ctx, given, at);
  const handled = given.handled ?? (recovered && existing === undefined ? RESOLVED : null);
  const input = handled === null ? given : { ...given, needs_me: false, handled };
  const ref = input.url ?? input.ref;
  if (!existing && one(db, "SELECT 1 FROM item_fold WHERE ref = ?", input.ref) !== undefined) return "unchanged";
  const head = existing ? undefined : foldInto(ctx, input, at);
  if (head !== undefined) {
    db.prepare("INSERT INTO item_fold(ref, item_id, url, seen_at) VALUES (?, ?, ?, ?)").run(
      input.ref,
      head.id,
      input.url,
      at,
    );
    return "changed";
  }
  if (!existing) {
    const ignored = repoExcluded(ctx.config, input) ? "repo" : null;
    const ticketId =
      input.ticket_id ??
      matchTicket(ctx, [input.title, input.url, input.ref, input.context]) ??
      byThread(ctx, input.url) ??
      byRule(ctx, input);
    const reviewAsk = input.kind === "review_request" && ignored === null;
    if (withEvents && ticketId !== null && ignored === null) event(ctx, ticketId, `New ${describe(input)}`, ref);
    const made = db
      .prepare(
        `INSERT INTO item(id, source, ref, kind, title, url, state, author, avatar, ticket_id, needs_me, first_seen, changed_at, closed_at, ignored, body, detail, ask, review_ask, auto, judge)
       VALUES (${NEXT_ITEM_ID}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.source,
        input.ref,
        input.kind,
        input.title,
        input.url,
        input.state,
        input.author,
        input.avatar,
        ticketId,
        input.needs_me ? 1 : 0,
        at,
        at,
        ignored === null ? null : at,
        ignored,
        input.body,
        input.detail,
        reviewAsk ? REVIEW_ASK : null,
        reviewAsk ? 1 : 0,
        input.handled ?? (input.kind === "alert" && input.needs_me === false ? ALERT_ONLY : null),
        input.judge && ignored === null && input.handled === null ? 1 : 0,
      );
    keepReply(ctx, Number(made.lastInsertRowid), input, at);
    return "new";
  }
  const reworded =
    (input.title !== null && input.title !== existing.title) || (input.body !== null && input.body !== existing.body);
  const next = {
    kind: input.kind,
    title: input.title ?? existing.title,
    url: input.url ?? existing.url,
    state: input.state ?? existing.state,
    author: input.author ?? existing.author,
    avatar: input.avatar ?? existing.avatar,
    body: input.body ?? existing.body,
    detail: input.detail ?? existing.detail,
    ticket_id:
      input.ticket_id ??
      existing.ticket_id ??
      (existing.detached
        ? null
        : (matchTicket(ctx, [input.title, input.url, existing.title, existing.ref, input.context]) ??
          byThread(ctx, input.url ?? existing.url) ??
          byRule(ctx, {
            ...existing,
            ...input,
            title: input.title ?? existing.title,
            author: input.author ?? existing.author,
          }))),
    detached: input.ticket_id === null ? existing.detached : 0,
    needs_me: input.needs_me === null ? existing.needs_me : input.needs_me ? 1 : 0,
    auto: input.handled ?? (input.needs_me === true ? null : existing.auto),
    judge: input.judge && reworded ? 1 : existing.judge,
  };
  const fields = Object.keys(next) as (keyof typeof next)[];
  const askedSince =
    next.needs_me === 1 &&
    existing.ignored === null &&
    existing.closed_at !== null &&
    input.asked_at !== null &&
    input.asked_at > existing.closed_at;
  if (!askedSince && fields.every((f) => next[f] === existing[f])) return "unchanged";
  const stateChanged = next.state !== existing.state;
  const ignored = existing.ignored ?? (repoExcluded(ctx.config, { ...existing, ...next }) ? "repo" : null);
  const needsAgain = next.needs_me === 1 && existing.needs_me === 0;
  const isReview = next.kind === "review_request";
  const requestedAgain = needsAgain || (next.needs_me === 1 && FINISHED_STATES.includes(existing.state ?? ""));
  const reopen = ignored === null && (askedSince || (isReview ? requestedAgain : stateChanged || needsAgain));
  const closedAt = reopen ? null : ignored === null ? existing.closed_at : (existing.closed_at ?? at);
  const snoozedUntil = reopen ? null : existing.snoozed_until;
  const askAgain = reopen && isReview;
  const ask = askAgain ? REVIEW_ASK : existing.ask;
  const reviewAsk = askAgain ? 1 : existing.review_ask;
  const askAnswer = askAgain ? null : existing.ask_answer;
  const askAt = askAgain ? null : existing.ask_at;
  const values: SQLInputValue[] = fields.map((f) => next[f]);
  db.prepare(
    `UPDATE item SET ${fields.map((f) => `${f} = ?`).join(", ")}, closed_at = ?, snoozed_until = ?, ignored = ?, changed_at = ?,
       ask = ?, ask_answer = ?, ask_at = ?, review_ask = ?
     WHERE id = ?`,
  ).run(...values, closedAt, snoozedUntil, ignored, at, ask, askAnswer, askAt, reviewAsk, existing.id);
  keepReply(ctx, existing.id, input, at);
  if (!withEvents || next.ticket_id === null || ignored !== null) return "changed";
  const merged = { ...existing, ...next };
  if (next.ticket_id !== existing.ticket_id) event(ctx, next.ticket_id, `Attached ${describe(merged)}`, ref);
  if (stateChanged) {
    const change = existing.state === null ? `${next.state}` : `${existing.state} → ${next.state ?? "-"}`;
    event(ctx, next.ticket_id, `${describe(merged)}: ${change}`, ref);
  }
  return "changed";
}

function text(line: number, key: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new DocketError(`line ${line}: ${key} must be a string`);
  const max = MAX_LENGTH[key];
  if (max !== undefined && value.length > max) {
    throw new DocketError(`line ${line}: ${key} is ${value.length} chars (max ${max})`);
  }
  return value;
}

function avatarUrl(line: number, value: unknown): string | null {
  const url = text(line, "avatar", value);
  if (url !== null && !url.startsWith("https://")) throw new DocketError(`line ${line}: avatar must be an https URL`);
  return url;
}

function askedAt(line: number, value: unknown): string | null {
  const at = text(line, "asked_at", value);
  if (at === null) return null;
  if (Number.isNaN(Date.parse(at))) throw new DocketError(`line ${line}: asked_at must be an ISO time`);
  return new Date(at).toISOString();
}

function detailText(line: number, value: unknown): string | null {
  const detail = text(line, "detail", value);
  return detail === null ? null : cut(detail, MAX_DETAIL);
}

export function parseItems(ctx: Ctx, input: string): ItemInput[] {
  const lines = input.split("\n");
  const parsed: ItemInput[] = [];
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    if (raw.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new DocketError(`line ${line}: not JSON`);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new DocketError(`line ${line}: must be a JSON object`);
    }
    const o = value as Record<string, unknown>;
    const unknown = Object.keys(o).find((k) => !INPUT_KEYS.includes(k));
    if (unknown !== undefined) throw new DocketError(`line ${line}: unknown key ${unknown} (${INPUT_KEYS.join(", ")})`);
    const source = text(line, "source", o.source);
    if (source === null || !SOURCE_NAME.test(source)) {
      throw new DocketError(`line ${line}: source must be a lowercase name such as github or slack`);
    }
    const kind = text(line, "kind", o.kind);
    if (kind === null || !(ITEM_KINDS as readonly string[]).includes(kind)) {
      throw new DocketError(`line ${line}: kind must be one of ${ITEM_KINDS.join(", ")}`);
    }
    const url = text(line, "url", o.url);
    const ref = text(line, "ref", o.ref) ?? url;
    if (ref === null) throw new DocketError(`line ${line}: give ref or url`);
    const ticket = text(line, "ticket", o.ticket);
    if (ticket !== null && !one(ctx.db, "SELECT 1 FROM ticket WHERE id = ?", ticket)) {
      throw new DocketError(`line ${line}: no ticket ${ticket}`);
    }
    if (o.needs_me !== undefined && typeof o.needs_me !== "boolean") {
      throw new DocketError(`line ${line}: needs_me must be true or false`);
    }
    if (o.judge !== undefined && typeof o.judge !== "boolean")
      throw new DocketError(`line ${line}: judge must be true or false`);
    if (o.judge === true && o.needs_me !== undefined) {
      throw new DocketError(`line ${line}: judge is for an item whose need the source cannot tell: leave needs_me out`);
    }
    const title = text(line, "title", o.title);
    parsed.push({
      source,
      ref,
      kind,
      title: title === null ? null : cut(title, MAX_TITLE),
      url,
      state: text(line, "state", o.state),
      author: text(line, "author", o.author),
      avatar: avatarUrl(line, o.avatar),
      ticket_id: ticket,
      needs_me: o.needs_me === undefined ? null : o.needs_me,
      context: text(line, "context", o.context),
      body: text(line, "body", o.body),
      detail: detailText(line, o.detail),
      handled: text(line, "handled", o.handled),
      asked_at: askedAt(line, o.asked_at),
      judge: o.judge === true,
    });
  }
  if (parsed.length === 0) throw new DocketError("no items on stdin (one JSON object per line)");
  return parsed;
}

export function put(ctx: Ctx, input: string): Result {
  const parsed = parseItems(ctx, input);
  const counts: Record<Upsert, number> = { new: 0, changed: 0, unchanged: 0 };
  transaction(ctx.db, () => {
    for (const item of parsed) counts[upsertItem(ctx, item, true)]++;
  });
  return { text: `items: ${counts.new} new, ${counts.changed} changed, ${counts.unchanged} unchanged`, json: counts };
}

export function judged(ctx: Ctx, key: string, needsMe: boolean): void {
  const i = findItem(ctx.db, key);
  ctx.db
    .prepare(
      "UPDATE item SET needs_me = ?, judge = 0, closed_at = CASE WHEN ? THEN NULL ELSE closed_at END, changed_at = ? WHERE id = ?",
    )
    .run(needsMe ? 1 : 0, needsMe ? 1 : 0, nowIso(ctx.now), i.id);
}

export function close(ctx: Ctx, keys: string[]): Result {
  if (keys.length === 0) throw new DocketError("usage: docket item close <item>...");
  const found = keys.map((k) => findItem(ctx.db, k));
  const at = nowIso(ctx.now);
  transaction(ctx.db, () => {
    for (const i of found) {
      ctx.db.prepare("UPDATE item SET closed_at = coalesce(closed_at, ?) WHERE id = ?").run(at, i.id);
    }
  });
  return { text: `closed ${found.map((i) => itemDid(ctx.db, i)).join(", ")}`, json: found.map((i) => i.id) };
}

export function snooze(ctx: Ctx, key: string, duration: string): Result {
  const item = findItem(ctx.db, key);
  const until = laterTime(ctx.now, duration, ctx.config.timezone, ctx.config.laterHour, "--for");
  ctx.db.prepare("UPDATE item SET snoozed_until = ? WHERE id = ?").run(until, item.id);
  return {
    text: `${itemDid(ctx.db, item)} snoozed until ${nowTs(new Date(until), ctx.config.timezone)}`,
    json: { id: item.id, snoozed_until: until },
  };
}

export function reopen(ctx: Ctx, key: string): Result {
  const item = findItem(ctx.db, key);
  ctx.db.prepare("UPDATE item SET closed_at = NULL, snoozed_until = NULL WHERE id = ?").run(item.id);
  return { text: `${itemDid(ctx.db, item)} reopened`, json: { id: item.id } };
}

export function ignore(ctx: Ctx, key: string): Result {
  const item = findItem(ctx.db, key);
  ctx.db
    .prepare("UPDATE item SET ignored = 'item', closed_at = coalesce(closed_at, ?) WHERE id = ?")
    .run(nowIso(ctx.now), item.id);
  return { text: `${itemDid(ctx.db, item)} ignored`, json: { id: item.id } };
}

export function unignore(ctx: Ctx, key: string): Result {
  const item = findItem(ctx.db, key);
  if (item.ignored === null) throw new DocketError(`${itemDid(ctx.db, item)} is not ignored`);
  if (item.ignored === "repo")
    throw new DocketError(
      `${itemDid(ctx.db, item)} is left out by Skip repos or -repo: in ${QUERY_KEY[item.kind] ?? "its search"}`,
    );
  ctx.db.prepare("UPDATE item SET ignored = NULL, closed_at = NULL, snoozed_until = NULL WHERE id = ?").run(item.id);
  return { text: `${itemDid(ctx.db, item)} shown again`, json: { id: item.id } };
}

export function ask(ctx: Ctx, key: string, question: string): Result {
  const item = findItem(ctx.db, key);
  const text = question.trim();
  if (text.includes("\n") || text.length > MAX_ASK)
    throw new DocketError(`a question is one line of at most ${MAX_ASK} chars`);
  ctx.db
    .prepare("UPDATE item SET ask = ?, ask_answer = NULL, ask_at = NULL, review_ask = 0 WHERE id = ?")
    .run(text || null, item.id);
  return {
    text: text === "" ? `${itemDid(ctx.db, item)} has no question` : `${itemDid(ctx.db, item)} asks: ${text}`,
    json: { id: item.id, ask: text || null },
  };
}

export function answer(ctx: Ctx, key: string, given: string): Result {
  if (!ANSWERS.includes(given)) throw new DocketError(`answer must be yes or no, not ${given}`);
  const item = findItem(ctx.db, key);
  if (item.ask === null) throw new DocketError(`${itemDid(ctx.db, item)} has no question`);
  const at = nowIso(ctx.now);
  const closes = given === "no" && item.review_ask === 1;
  ctx.db
    .prepare(
      "UPDATE item SET ask_answer = ?, ask_at = ?, closed_at = CASE WHEN ? THEN coalesce(closed_at, ?) ELSE closed_at END WHERE id = ?",
    )
    .run(given, at, closes ? 1 : 0, at, item.id);
  return { text: `${itemDid(ctx.db, item)} ${item.ask} ${given}`, json: { id: item.id, ask: item.ask, answer: given } };
}

export function unanswer(ctx: Ctx, key: string): Result {
  const item = findItem(ctx.db, key);
  if (item.ask_answer === null) throw new DocketError(`${itemDid(ctx.db, item)} has no answer`);
  ctx.db
    .prepare(
      "UPDATE item SET ask_answer = NULL, ask_at = NULL, closed_at = CASE WHEN closed_at = ask_at THEN NULL ELSE closed_at END WHERE id = ?",
    )
    .run(item.id);
  return {
    text: `${itemDid(ctx.db, item)} asks again: ${item.ask}`,
    json: { id: item.id, ask: item.ask, answer: null },
  };
}

export function attach(ctx: Ctx, key: string, ticketId: string): Result {
  getTicket(ctx.db, ticketId);
  const item = findItem(ctx.db, key);
  if (item.ticket_id === ticketId) return { text: `${itemDid(ctx.db, item)} already on ${ticketId}`, json: item };
  transaction(ctx.db, () => {
    ctx.db
      .prepare("UPDATE item SET ticket_id = ?, detached = 0, changed_at = ? WHERE id = ?")
      .run(ticketId, nowIso(ctx.now), item.id);
    event(ctx, ticketId, `Attached ${describe(item)}`, item.url ?? item.ref);
    postPrDraft(ctx, item.ref);
  });
  return { text: `${itemDid(ctx.db, item)} attached to ${ticketId}`, json: { id: item.id, ticket_id: ticketId } };
}

export function detach(ctx: Ctx, key: string): Result {
  const item = findItem(ctx.db, key);
  const from = item.ticket_id;
  transaction(ctx.db, () => {
    ctx.db
      .prepare("UPDATE item SET ticket_id = NULL, detached = 1, changed_at = ? WHERE id = ?")
      .run(nowIso(ctx.now), item.id);
    if (from !== null) event(ctx, from, `Detached ${describe(item)}`, item.url ?? item.ref);
  });
  return {
    text:
      from === null ? `${itemDid(ctx.db, item)} stays on no ticket` : `${itemDid(ctx.db, item)} detached from ${from}`,
    json: { id: item.id, ticket_id: null },
  };
}

function itemDrafts(ctx: Ctx, i: ItemRow): DraftRow[] {
  return all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE item IN (?, ?) AND internal = 0 AND status != 'dropped' ORDER BY id",
    i.ref,
    i.url ?? i.ref,
  );
}

function draftState(ctx: Ctx, d: DraftRow): string {
  if (d.status === "draft")
    return d.send_at === null ? "not sent" : `send ${nowTs(new Date(d.send_at), ctx.config.timezone)}`;
  return `sent ${d.posted_at ?? ""}`.trim();
}

export function show(ctx: Ctx, key: string): Result {
  const i = findItem(ctx.db, key);
  const at = (iso: string | null) => (iso === null ? null : nowTs(new Date(iso), ctx.config.timezone));
  const folded = i.kind === "alert" ? folds(ctx.db, i) : null;
  const drafts = itemDrafts(ctx, i);
  const thread = replies(ctx.db, i.id);
  const state = i.ignored !== null ? "dropped" : i.closed_at !== null ? "handled" : i.needs_me ? "needs you" : "open";
  const head = [itemDid(ctx.db, i), `${i.source}/${i.kind}`, state, i.ticket_id ?? "no ticket"].join(" · ");
  const facts = [
    i.author === null ? null : `from ${i.author}`,
    i.state === null ? null : `state ${i.state}`,
    `seen ${at(i.first_seen)}`,
    i.changed_at === i.first_seen ? null : `changed ${at(i.changed_at)}`,
    i.closed_at === null ? null : `${i.ignored === null ? "handled" : "dropped"} ${at(i.closed_at)}`,
    i.snoozed_until === null ? null : `later until ${at(i.snoozed_until)}`,
    i.auto === null ? null : `handled automatically: ${i.auto}`,
    folded === null ? null : `×${folded.count}, last ${at(folded.last)}`,
  ].filter((p) => p !== null);
  const lines = [
    head,
    itemName(i),
    ...(i.url === null ? [] : [i.url]),
    facts.join(" · "),
    ...(i.detail === null ? [] : [`detail: ${i.detail}`]),
    ...(i.ask === null ? [] : [`question: ${i.ask} ${i.ask_answer ?? "(no answer yet)"}`]),
    ...drafts.map(
      (d) =>
        `draft ${rowDidText(ctx.db, "draft", d.id)} ${d.label} (${draftState(ctx, d)}): ${cut(d.sent_text ?? d.body, 200)}`,
    ),
    ...(thread.length < 2 && i.body !== null ? ["", i.body] : []),
    ...(thread.length < 2
      ? []
      : [
          "",
          `replies ${thread.length}:`,
          ...thread.map((r) => `  ${at(r.at)} ${r.author ?? "someone"}: ${r.text.replaceAll("\n", "\n    ")}`),
        ]),
  ];
  return { text: lines.join("\n"), json: { ...i, drafts, folds: folded, replies: thread } };
}

export function itemLine(db: DatabaseSync, i: ItemRow): string {
  return [
    `${itemDid(db, i)} ${i.source}/${i.kind}`,
    i.needs_me ? "needs you" : null,
    i.title,
    i.state,
    i.ticket_id,
    i.url ?? i.ref,
    i.ask === null ? null : `ask: ${i.ask} ${i.ask_answer ?? "(no answer yet)"}`,
    i.ignored ? "ignored" : i.closed_at ? "closed" : null,
  ]
    .filter((part) => part !== null && part !== "")
    .join(" | ");
}

const LINK_TITLE = 200;

export type LinkOptions = { kind: string | null; title: string | null };

export function link(ctx: Ctx, id: string, url: string, options: LinkOptions): Result {
  if (options.kind !== null && !(ITEM_KINDS as readonly string[]).includes(options.kind)) {
    throw new DocketError(`--kind must be one of ${ITEM_KINDS.join(", ")}, not ${options.kind}`);
  }
  getTicket(ctx.db, id);
  const existing = itemByRef(ctx.db, url);
  const source = existing?.source ?? linkSource(url, ctx.config.trackerHosts);
  const kind = options.kind ?? existing?.kind ?? linkKind(url, source);
  upsertItem(
    ctx,
    {
      source,
      ref: url,
      kind,
      title: existing?.title ?? (options.title === null ? null : cut(options.title, LINK_TITLE)),
      url,
      state: null,
      author: null,
      avatar: null,
      ticket_id: id,
      needs_me: null,
      judge: false,
      context: null,
      body: null,
      detail: null,
      handled: null,
      asked_at: null,
    },
    false,
  );
  ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(nowIso(ctx.now), id);
  return { text: `${id} link ${source}/${kind} ${url}`, json: { ticket_id: id, url, source, kind } };
}
