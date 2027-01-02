import type { Ctx, Result } from "./commands.ts";
import * as commands from "./commands.ts";
import {
  channelList,
  GITHUB_QUERY_KEYS,
  type GithubQueryKey,
  isChannelKey,
  loadConfig,
  moveRepoTerms,
  type SlackChannel,
  type SlackChannelKey,
  sameChannel,
} from "./config.ts";
import { usageAdd, usageList, usageSet } from "./costs.ts";
import { getTicket, NEXT_GONE, one, SETTABLE_FIELDS, transaction, type WaitRow } from "./db.ts";
import { isDid, resolveDids } from "./did.ts";
import * as entity from "./entity.ts";
import type { Resolved } from "./fetchers/slack.ts";
import * as items from "./items.ts";
import * as pins from "./pins.ts";
import { freshText, LEVELS, type Level, plate } from "./plate.ts";
import * as rows from "./rows.ts";
import { hear } from "./said.ts";
import * as scripts from "./scripts.ts";
import { workspacesByTeam } from "./slackteam.ts";
import * as sources from "./sources.ts";
import * as steps from "./steps.ts";
import { sourceBrief, syncContext } from "./sync.ts";
import { pendingQuestion, startTurn } from "./usage.ts";
import { cut, DocketError, githubRef, nowIso, nowTs } from "./util.ts";
import * as waits from "./waits.ts";
import { addWorkspace, removeWorkspace } from "./workspaces.ts";

export type FieldType = "string" | "integer" | "boolean" | "object" | "array" | "any";
export type Field = { type: FieldType; required?: boolean; of?: "string" | "object" };
export type Fields = Record<string, Field>;
export type Args = Record<string, unknown>;
export type Method = "GET" | "POST" | "PUT" | "PATCH";
export type Hooks = {
  version: string;
  syncStatus: () => unknown;
  startSync: (what: string) => { started: boolean; status: unknown };
  fetchNow: (source: string | null) => Promise<Result>;
  awayTest: () => Promise<Result>;
  awayRemove: () => Promise<Result>;
  slackChannels: (list: SlackChannel[]) => Promise<Resolved>;
  backupNow: () => Result;
  backupBefore: (what: "delete" | "merge") => string;
  backups: () => Result;
  restore: (name: string) => Result;
  pairLink: () => Result;
  unpairAll: () => Result;
};

export type Route = {
  name: string;
  method: Method;
  path: string;
  query?: Fields;
  body?: Fields;
  run: (ctx: Ctx, a: Args, hooks: Hooks) => Result | Promise<Result>;
  status?: (result: Result) => number;
};

export const MAX_COUNT = 200;

export const COMMAND_KEYS = ["syncCommand", "judgeCommand"];
const REPO_KEYS: string[] = [...GITHUB_QUERY_KEYS, "skipRepos"];

async function channelsToStore(ctx: Ctx, key: SlackChannelKey, value: unknown, hooks: Hooks): Promise<SlackChannel[]> {
  const teams = workspacesByTeam(ctx.db);
  const stored = (c: SlackChannel) =>
    ctx.config[key].find(
      (o) => sameChannel(o, c) && (c.where === undefined || (o.team !== undefined && teams.get(o.team) === c.where)),
    );
  const given = channelList(key, value).map((c) => stored(c) ?? c);
  if (given.every((c) => c.id !== "" && c.name !== "" && c.where === undefined)) return given;
  const r = await hooks.slackChannels(given);
  const twice = r.ambiguous ?? [];
  if (twice.length > 0)
    throw new DocketError(
      twice
        .map(
          (a) =>
            `${a.entry} is in ${a.workspaces.join(" and ")}: write ${a.workspaces.map((w) => `${w}:${a.entry}`).join(" or ")}`,
        )
        .join("; "),
    );
  if (r.unknown.length > 0) throw new DocketError(`no Slack channel ${r.unknown.join(", ")}`);
  if (r.unresolved.length > 0) throw new DocketError(`could not look up ${r.unresolved.join(", ")} in Slack: ${r.why}`);
  return r.channels.map(({ where: _, ...c }) => c);
}

function str(a: Args, key: string): string {
  return a[key] as string;
}

function opt(a: Args, key: string): string | null {
  const value = a[key];
  return value === undefined ? null : (value as string);
}

const STEP_REF: Field = { type: "any" };

function stepRef(a: Args, key: string): number | null {
  const value = a[key];
  if (value === undefined) return null;
  if (!Number.isInteger(value)) throw new DocketError(`${key} takes a step's d#, or 0 for the top`);
  return value as number;
}

function stepKey(a: Args, key: string): string | null {
  const value = a[key];
  if (value === undefined) return null;
  if (typeof value === "string" && isDid(value)) return value;
  return String(stepRef(a, key));
}

function count(a: Args, key: string, fallback: number): number {
  const value = a[key];
  if (value === undefined) return fallback;
  const n = value as number;
  if (n < 1 || n > MAX_COUNT) throw new DocketError(`${key} takes 1 to ${MAX_COUNT}, not ${n}`);
  return n;
}

const ticket: Field = { type: "string", required: true };
const ROW: Field = {
  type: "string",
  required: true,
};

const LINK_KINDS = ["pr", "issue", "thread", "doc", "run", "other"];

function logLine(ctx: Ctx, id: string, a: Args): Result {
  const url = opt(a, "url");
  const text = opt(a, "text");
  const kind = opt(a, "kind");
  if (url === null && text === null) throw new DocketError("give text, url or both");
  if (text === null && kind !== null && !LINK_KINDS.includes(kind))
    throw new DocketError(`with url alone, kind must be one of ${LINK_KINDS.join(", ")}, not ${kind}`);
  const linkKind = kind !== null && LINK_KINDS.includes(kind) ? kind : null;
  const lineKind = kind !== null && linkKind === null ? kind : kind === "pr" ? "pr" : "log";
  return transaction(ctx.db, () => {
    const linked = url === null ? null : items.link(ctx, id, url, { kind: linkKind, title: text });
    if (text === null) return linked as Result;
    const line = commands.log(ctx, id, text, {
      kind: lineKind,
      source: opt(a, "source") ?? "agent",
      ref: url,
      question: opt(a, "question"),
    });
    return linked === null ? line : { text: `${line.text}\n${linked.text}`, json: line.json };
  });
}

function itemKeyOf(raw: string): string {
  return raw.trim().replace(/^(?:item\s+#?|#)/i, "");
}
const later: Field = { type: "string" };

const TICKET_FIELDS: Fields = Object.fromEntries([
  ...SETTABLE_FIELDS.map((f) => [f, { type: "string" } satisfies Field]),
  ["dir", { type: "string" } satisfies Field],
  ["order", { type: "integer" } satisfies Field],
  ["rename", { type: "string" } satisfies Field],
]);

function entityCall(ctx: Ctx, a: Args, hooks: Hooks): Result {
  const kind = str(a, "kind");
  const verb = str(a, "verb");
  const fields = (a.fields ?? {}) as entity.Values;
  if (kind !== "item") {
    return entity.run(
      ctx,
      {
        kind,
        verb,
        key: opt(a, "key"),
        parent: opt(a, "parent"),
        fields,
        ...(a.n === undefined ? {} : { n: a.n as number }),
        ...(a.offset === undefined ? {} : { offset: a.offset as number }),
        ...(a.all === true ? { all: true } : {}),
        ...(a.full === true ? { full: true } : {}),
        ...(a.since === undefined ? {} : { since: str(a, "since") }),
        ...(a.agent === undefined ? {} : { session: str(a, "agent") }),
      },
      hooks,
      opt(a, "stdin"),
    );
  }
  const full = a.full === true;
  if (verb === "show") return entity.itemShow(ctx, str(a, "key"), full);
  if (verb === "find")
    return entity.itemFind(ctx, opt(a, "words") ?? "", opt(a, "parent"), (a.n as number) ?? 10, full);
  if (verb === "list") {
    const level = opt(a, "level");
    if (level !== null && !(LEVELS as readonly string[]).includes(level))
      throw new DocketError(`level is one of ${LEVELS.join(", ")}`);
    return entity.itemList(ctx, level as Level | null, opt(a, "agent"), full);
  }
  throw new DocketError(`item takes show, find or list, not ${verb}`, { allowed: ["show", "find", "list"] });
}

export const ROUTES: Route[] = [
  {
    name: "entity",
    method: "POST",
    path: "/entity/{kind}/{verb}",
    body: {
      key: { type: "string" },
      parent: { type: "string" },
      fields: { type: "object" },
      n: { type: "integer" },
      offset: { type: "integer" },
      stdin: { type: "string" },
      words: { type: "string" },
      level: { type: "string" },
      agent: { type: "string" },
      all: { type: "boolean" },
      full: { type: "boolean" },
      since: { type: "string" },
    },
    run: (ctx, a, hooks) => entityCall(ctx, a, hooks),
  },
  {
    name: "usage_add",
    method: "POST",
    path: "/usage",
    body: { stdin: { type: "string", required: true } },
    run: (ctx, a) => usageAdd(ctx, str(a, "stdin")),
  },
  {
    name: "usage_list",
    method: "GET",
    path: "/usage",
    query: { key: { type: "string" }, since: { type: "string" } },
    run: (ctx, a) => usageList(ctx, opt(a, "key"), opt(a, "since")),
  },
  {
    name: "usage_set",
    method: "POST",
    path: "/usage/set",
    body: {
      target: { type: "string", required: true },
      session: { type: "string", required: true },
      named: { type: "boolean" },
    },
    run: (ctx, a) => usageSet(ctx, str(a, "target"), str(a, "session"), a.named === true),
  },
  {
    name: "ticket",
    method: "GET",
    path: "/tickets/{id}",
    query: {
      log: { type: "integer" },
      full: { type: "boolean" },
      all: { type: "boolean" },
      draft: {
        type: "string",
      },
    },
    run: (ctx, a) =>
      commands.ticket(ctx, str(a, "id"), {
        ...(a.log === undefined ? {} : { log: count(a, "log", 5) }),
        full: a.full === true,
        all: a.all === true,
        ...(a.draft === undefined ? {} : { draft: str(a, "draft") }),
      }),
  },
  {
    name: "ticket_list",
    method: "GET",
    path: "/tickets",
    run: (ctx) => {
      const order = ctx.config.openDirs;
      const open = commands
        .openTickets(ctx)
        .sort((a, b) => order.indexOf(a.dir ?? "") - order.indexOf(b.dir ?? "") || commands.byOrder(a, b));
      return { text: "", json: open.map((t) => ({ id: t.id, title: t.title })) };
    },
  },
  {
    name: "ticket_new",
    method: "POST",
    path: "/tickets",
    body: {
      id: ticket,
      title: { type: "string", required: true },
      dir: { type: "string" },
    },
    run: (ctx, a) => commands.ticketNew(ctx, str(a, "id"), str(a, "title"), opt(a, "dir") ?? "todo"),
  },
  {
    name: "ticket_set",
    method: "PATCH",
    path: "/tickets/{id}",
    body: TICKET_FIELDS,
    run: (ctx, a) => {
      const id = str(a, "id");
      const fields = SETTABLE_FIELDS.filter((f) => a[f] !== undefined);
      const rest = ["dir", "order", "rename"].filter((f) => a[f] !== undefined);
      if (fields.length === 0 && rest.length === 0)
        throw new DocketError(`give at least one of ${Object.keys(TICKET_FIELDS).join(", ")}`);
      const to = opt(a, "rename") ?? id;
      const done = transaction(ctx.db, () => [
        ...fields.map((f) => commands.set(ctx, id, f, str(a, f))),
        ...(a.dir === undefined ? [] : [commands.move(ctx, id, str(a, "dir"))]),
        ...(a.order === undefined ? [] : [commands.order(ctx, id, a.order as number)]),
        ...(a.rename === undefined ? [] : [commands.rename(ctx, id, to)]),
      ]);
      return { text: done.map((r) => r.text).join("\n"), json: commands.ticket(ctx, to).json };
    },
  },
  {
    name: "ticket_rename",
    method: "POST",
    path: "/tickets/{id}/rename",
    body: { to: { type: "string", required: true } },
    run: (ctx, a) => transaction(ctx.db, () => commands.rename(ctx, str(a, "id"), str(a, "to"))),
  },
  {
    name: "ticket_delete",
    method: "POST",
    path: "/tickets/{id}/delete",
    run: (ctx, a, hooks) => {
      getTicket(ctx.db, str(a, "id"));
      const saved = hooks.backupBefore("delete");
      const done = transaction(ctx.db, () => commands.deleteTicket(ctx, str(a, "id")));
      return {
        text: `${done.text} (backup ${saved})`,
        json: { ...(done.json as object), backup: saved },
      };
    },
  },
  {
    name: "ticket_merge",
    method: "POST",
    path: "/tickets/{id}/merge",
    body: { into: { type: "string", required: true } },
    run: (ctx, a, hooks) => {
      commands.checkMerge(ctx, str(a, "id"), str(a, "into"));
      const saved = hooks.backupBefore("merge");
      const done = transaction(ctx.db, () => commands.mergeTicket(ctx, str(a, "id"), str(a, "into")));
      return {
        text: `${done.text} (backup ${saved})`,
        json: { ...(done.json as object), backup: saved },
      };
    },
  },
  {
    name: "ticket_order",
    method: "PUT",
    path: "/tickets/{id}/order",
    body: { place: { type: "integer", required: true } },
    run: (ctx, a) => transaction(ctx.db, () => commands.order(ctx, str(a, "id"), a.place as number)),
  },
  {
    name: "gate",
    method: "POST",
    path: "/tickets/{id}/gate",
    body: { answer: { type: "string", required: true }, did: { type: "string" } },
    run: (ctx, a) => commands.answerGate(ctx, str(a, "id"), str(a, "answer"), opt(a, "did")),
  },
  {
    name: "gate_reopen",
    method: "POST",
    path: "/tickets/{id}/gate/reopen",
    run: (ctx, a) => commands.reopenGate(ctx, str(a, "id")),
  },
  {
    name: "log",
    method: "POST",
    path: "/tickets/{id}/events",
    body: {
      text: { type: "string" },
      kind: {
        type: "string",
      },
      question: { type: "string" },
      source: { type: "string" },
      url: { type: "string" },
    },
    run: (ctx, a) => logLine(ctx, str(a, "id"), a),
  },
  {
    name: "note",
    method: "GET",
    path: "/tickets/{id}/notes/{title}",
    run: (ctx, a) => commands.noteShow(ctx, str(a, "id"), str(a, "title")),
  },
  {
    name: "note_save",
    method: "PUT",
    path: "/tickets/{id}/notes/{title}",
    body: {
      body: { type: "string", required: true },
      kind: { type: "string" },
    },
    run: (ctx, a) => commands.note(ctx, str(a, "id"), str(a, "title"), str(a, "body"), opt(a, "kind") ?? "detail"),
  },
  {
    name: "note_remove",
    method: "POST",
    path: "/tickets/{id}/notes/{title}/remove",
    run: (ctx, a) => commands.noteRemove(ctx, str(a, "id"), str(a, "title")),
  },
  {
    name: "note_rename",
    method: "POST",
    path: "/tickets/{id}/notes/{title}/rename",
    body: { to: { type: "string", required: true } },
    run: (ctx, a) => commands.noteRename(ctx, str(a, "id"), str(a, "title"), str(a, "to")),
  },
  {
    name: "draft_save",
    method: "PUT",
    path: "/tickets/{id}/drafts/{label}",
    body: {
      body: { type: "string", required: true },
      channel: { type: "string" },
      item: {
        type: "string",
      },
      verdict: { type: "string" },
      comments: {
        type: "array",
      },
      send_at: {
        type: "string",
      },
      internal: {
        type: "boolean",
      },
    },
    run: (ctx, a) =>
      commands.draft(ctx, str(a, "id"), str(a, "label"), str(a, "body"), opt(a, "channel"), opt(a, "send_at"), {
        item: opt(a, "item"),
        verdict: opt(a, "verdict"),
        comments: a.comments,
        internal: a.internal === undefined ? null : a.internal === true,
      }),
  },
  {
    name: "posted",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/posted",
    body: {
      at: { type: "string" },
      channel: { type: "string" },
      answer: { type: "string" },
      sent_text: { type: "string" },
      sent_ref: { type: "string" },
    },
    run: (ctx, a) =>
      commands.posted(ctx, str(a, "id"), str(a, "label"), {
        at: opt(a, "at"),
        channel: opt(a, "channel"),
        answer: opt(a, "answer"),
        sentText: opt(a, "sent_text"),
        sentRef: opt(a, "sent_ref"),
      }),
  },
  {
    name: "unposted",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/unposted",
    run: (ctx, a) => commands.unposted(ctx, str(a, "id"), str(a, "label")),
  },
  {
    name: "draft_remove",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/remove",
    run: (ctx, a) => commands.draftRemove(ctx, str(a, "id"), str(a, "label")),
  },
  {
    name: "draft_drop",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/drop",
    run: (ctx, a) => commands.draftDrop(ctx, str(a, "id"), str(a, "label")),
  },
  {
    name: "draft_restore",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/restore",
    run: (ctx, a) => commands.draftRestore(ctx, str(a, "id"), str(a, "label")),
  },
  {
    name: "draft_rename",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/rename",
    body: { to: { type: "string", required: true } },
    run: (ctx, a) => commands.draftRename(ctx, str(a, "id"), str(a, "label"), str(a, "to")),
  },
  {
    name: "draft_later",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/later",
    body: { for: { type: "string" } },
    run: (ctx, a) => commands.draftLater(ctx, str(a, "id"), str(a, "label"), opt(a, "for") ?? "tomorrow"),
  },
  {
    name: "draft_send_at",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/send-at",
    body: { send_at: { type: "string" } },
    run: (ctx, a) => commands.draftSendAt(ctx, str(a, "id"), str(a, "label"), opt(a, "send_at")),
  },
  {
    name: "match",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/match",
    body: {
      sent_text: { type: "string" },
      sent_ref: { type: "string" },
      answer: { type: "string" },
    },
    run: (ctx, a) => {
      if (a.answer !== undefined) return commands.resolveMatch(ctx, str(a, "id"), str(a, "label"), str(a, "answer"));
      if (a.sent_text === undefined || a.sent_ref === undefined)
        throw new DocketError("give sent_text and sent_ref, or answer");
      return commands.match(ctx, str(a, "id"), str(a, "label"), str(a, "sent_text"), str(a, "sent_ref"));
    },
  },
  {
    name: "step_edit",
    method: "PATCH",
    path: "/tickets/{id}/steps/{n}",
    body: {
      title: { type: "string" },
      after: STEP_REF,
    },
    run: (ctx, a) => steps.edit(ctx, str(a, "id"), str(a, "n"), opt(a, "title"), stepRef(a, "after")),
  },
  {
    name: "step_start",
    method: "POST",
    path: "/tickets/{id}/steps/{n}/start",
    run: (ctx, a) => steps.start(ctx, str(a, "id"), str(a, "n")),
  },
  {
    name: "step_undo",
    method: "POST",
    path: "/tickets/{id}/steps/{n}/undo",
    run: (ctx, a) => steps.undo(ctx, str(a, "id"), str(a, "n")),
  },
  {
    name: "step_remove",
    method: "POST",
    path: "/tickets/{id}/steps/{n}/remove",
    run: (ctx, a) => steps.drop(ctx, str(a, "id"), str(a, "n")),
  },
  {
    name: "step_done",
    method: "POST",
    path: "/tickets/{id}/steps/{n}/done",
    body: { evidence: { type: "string" } },
    run: (ctx, a) => steps.done(ctx, str(a, "id"), str(a, "n"), opt(a, "evidence")),
  },
  {
    name: "search",
    method: "GET",
    path: "/search",
    query: {
      q: { type: "string", required: true },
      n: { type: "integer" },
    },
    run: (ctx, a) => commands.search(ctx, str(a, "q"), count(a, "n", 10)),
  },
  {
    name: "find",
    method: "GET",
    path: "/find",
    query: {
      q: { type: "string", required: true },
      ticket: { type: "string" },
    },
    run: (ctx, a) => ({ text: "", json: commands.searchAll(ctx, str(a, "q"), 30, opt(a, "ticket") ?? null) }),
  },
  {
    name: "item_put",
    method: "POST",
    path: "/items",
    body: {
      items: {
        type: "array",
        required: true,
      },
    },
    run: (ctx, a) => items.put(ctx, (a.items as unknown[]).map((i) => JSON.stringify(i)).join("\n")),
  },
  {
    name: "item",
    method: "GET",
    path: "/items/{key}",
    run: (ctx, a) => rows.show(ctx, str(a, "key")),
  },
  {
    name: "item_close",
    method: "POST",
    path: "/items/{key}/close",
    body: { more: { type: "array", of: "string" } },
    run: (ctx, a) => items.close(ctx, [str(a, "key"), ...((a.more as string[] | undefined) ?? [])]),
  },
  {
    name: "item_snooze",
    method: "POST",
    path: "/items/{key}/snooze",
    body: { for: later },
    run: (ctx, a) => items.snooze(ctx, str(a, "key"), opt(a, "for") ?? "1d"),
  },
  {
    name: "item_reopen",
    method: "POST",
    path: "/items/{key}/reopen",
    run: (ctx, a) => items.reopen(ctx, str(a, "key")),
  },
  {
    name: "item_ignore",
    method: "POST",
    path: "/items/{key}/ignore",
    run: (ctx, a) => items.ignore(ctx, str(a, "key")),
  },
  {
    name: "item_unignore",
    method: "POST",
    path: "/items/{key}/unignore",
    run: (ctx, a) => items.unignore(ctx, str(a, "key")),
  },
  {
    name: "item_attach",
    method: "POST",
    path: "/items/{key}/attach",
    body: { ticket },
    run: (ctx, a) => items.attach(ctx, str(a, "key"), str(a, "ticket")),
  },
  {
    name: "item_detach",
    method: "POST",
    path: "/items/{key}/detach",
    run: (ctx, a) => items.detach(ctx, str(a, "key")),
  },
  {
    name: "item_answer",
    method: "POST",
    path: "/items/{key}/answer",
    body: { answer: { type: "string", required: true } },
    run: (ctx, a) => items.answer(ctx, str(a, "key"), str(a, "answer")),
  },
  {
    name: "item_unanswer",
    method: "POST",
    path: "/items/{key}/unanswer",
    run: (ctx, a) => items.unanswer(ctx, str(a, "key")),
  },
  {
    name: "wait_add",
    method: "POST",
    path: "/waits",
    body: {
      ticket,
      who: { type: "string", required: true },
      url: { type: "string", required: true },
      ping_after: { type: "string" },
    },
    run: (ctx, a) => waits.wait(ctx, str(a, "ticket"), str(a, "who"), str(a, "url"), opt(a, "ping_after")),
  },
  {
    name: "wait_close",
    method: "POST",
    path: "/waits/{wait}/close",
    run: (ctx, a) => waits.closeWait(ctx, str(a, "wait")),
  },
  {
    name: "wait_drop",
    method: "POST",
    path: "/waits/{wait}/drop",
    run: (ctx, a) => waits.dropWait(ctx, str(a, "wait")),
  },
  {
    name: "wait_pinged",
    method: "POST",
    path: "/waits/{wait}/pinged",
    body: { for: later },
    run: (ctx, a) => waits.pinged(ctx, str(a, "wait"), opt(a, "for") ?? "1d"),
  },
  {
    name: "wait_unpinged",
    method: "POST",
    path: "/waits/{wait}/unpinged",
    body: {
      ping_after: { type: "string" },
      pinged_at: { type: "string" },
    },
    run: (ctx, a) => waits.unpinged(ctx, str(a, "wait"), opt(a, "ping_after"), opt(a, "pinged_at")),
  },
  {
    name: "wait_reopen",
    method: "POST",
    path: "/waits/{wait}/reopen",
    run: (ctx, a) => waits.reopenWait(ctx, str(a, "wait")),
  },
  {
    name: "sources",
    method: "GET",
    path: "/sources",
    run: (ctx) => sourceBrief(ctx),
  },
  {
    name: "sync_context",
    method: "GET",
    path: "/sync/context",
    query: {
      full: { type: "boolean" },
    },
    run: (ctx, a) => syncContext(ctx, a.full === true),
  },
  {
    name: "source_status",
    method: "PUT",
    path: "/sources/{name}",
    body: {
      cursor: { type: "string" },
      error: { type: "string" },
    },
    run: (ctx, a) => sources.synced(ctx, str(a, "name"), { cursor: opt(a, "cursor"), error: opt(a, "error") }),
  },
  {
    name: "source_set",
    method: "PATCH",
    path: "/sources/{name}",
    body: {
      on: { type: "boolean" },
      every: { type: "string" },
    },
    run: (ctx, a) =>
      scripts.setScript(ctx, str(a, "name"), {
        on: a.on === undefined ? null : a.on === true,
        every: opt(a, "every"),
      }),
  },
  {
    name: "source_remove",
    method: "POST",
    path: "/sources/{name}/remove",
    run: (ctx, a) => {
      const name = str(a, "name");
      return name.startsWith("slack-")
        ? removeWorkspace(ctx, name.slice("slack-".length))
        : scripts.removeScript(ctx, name);
    },
  },
  {
    name: "slack_add",
    method: "POST",
    path: "/slack/workspaces",
    body: { name: { type: "string", required: true } },
    run: (ctx, a) => addWorkspace(ctx, str(a, "name")),
  },
  {
    name: "said",
    method: "POST",
    path: "/said",
    body: { agent: { type: "string", required: true }, text: { type: "string", required: true } },
    run: (ctx, a) => {
      hear(ctx, str(a, "agent"), str(a, "text"));
      startTurn(ctx, str(a, "agent"), str(a, "text"));
      return { text: "", json: null };
    },
  },
  {
    name: "plate",
    method: "GET",
    path: "/plate",
    query: {
      level: { type: "string" },
      all: { type: "boolean" },
      agent: { type: "string" },
      hook: { type: "string" },
    },
    run: (ctx, a) => {
      const agent = opt(a, "agent") ?? undefined;
      const hook = opt(a, "hook");
      const level = opt(a, "level") ?? (a.all === true ? "all" : null);
      if (level !== null && !(LEVELS as readonly string[]).includes(level))
        throw new DocketError(`level is ${LEVELS.join(", ")}`);
      if (hook === null)
        return plate(ctx, {
          ...(level === null ? {} : { level: level as Level }),
          ...(agent === undefined ? {} : { agent }),
        });
      if (hook !== "start" && hook !== "prompt") throw new DocketError("hook is start or prompt");
      if (agent === undefined) throw new DocketError("a hook names its agent");
      const question = hook === "prompt" ? pendingQuestion(ctx, agent) : "";
      const lines = [freshText(ctx, agent, hook === "start"), question].filter((t) => t !== "");
      return { text: lines.join("\n"), json: null };
    },
  },
  {
    name: "done",
    method: "POST",
    path: "/rows/done",
    body: {
      row: ROW,
      sent_text: { type: "string" },
      sent_ref: { type: "string" },
      channel: { type: "string" },
      at: { type: "string" },
      evidence: { type: "string" },
      answer: { type: "string" },
    },
    run: (ctx, a) =>
      rows.done(ctx, str(a, "row"), {
        sentText: opt(a, "sent_text"),
        sentRef: opt(a, "sent_ref"),
        channel: opt(a, "channel"),
        at: opt(a, "at"),
        evidence: opt(a, "evidence"),
        answer: opt(a, "answer"),
      }),
  },
  {
    name: "later",
    method: "POST",
    path: "/rows/later",
    body: {
      row: ROW,
      for: { type: "string" },
    },
    run: (ctx, a) => rows.later(ctx, str(a, "row"), opt(a, "for")),
  },
  {
    name: "drop",
    method: "POST",
    path: "/rows/drop",
    body: { row: ROW, why: { type: "string" } },
    run: (ctx, a) => rows.drop(ctx, str(a, "row"), opt(a, "why")),
  },
  {
    name: "reopen",
    method: "POST",
    path: "/rows/reopen",
    body: { row: ROW },
    run: (ctx, a) => rows.reopen(ctx, str(a, "row")),
  },
  {
    name: "start",
    method: "POST",
    path: "/rows/start",
    body: { row: ROW },
    run: (ctx, a) => rows.start(ctx, str(a, "row")),
  },
  {
    name: "step",
    method: "POST",
    path: "/tickets/{id}/step",
    body: {
      n: STEP_REF,
      title: { type: "string" },
      description: { type: "string" },
      after: STEP_REF,
      on: { type: "string" },
    },
    run: (ctx, a) => {
      const n = stepKey(a, "n");
      const on = opt(a, "on");
      const description = opt(a, "description");
      if (n !== null) return steps.edit(ctx, str(a, "id"), n, opt(a, "title"), stepRef(a, "after"), on, description);
      const title = opt(a, "title");
      if (title === null) throw new DocketError("give title to add a step, or n to change one");
      return steps.add(ctx, str(a, "id"), title, stepRef(a, "after"), on, description);
    },
  },
  {
    name: "ask",
    method: "POST",
    path: "/ask",
    body: {
      item: { type: "string", required: true },
      question: { type: "string", required: true },
    },
    run: (ctx, a) => items.ask(ctx, itemKeyOf(str(a, "item")), str(a, "question")),
  },
  {
    name: "attach",
    method: "POST",
    path: "/attach",
    body: {
      item: { type: "string", required: true },
      ticket: { type: "string" },
    },
    run: (ctx, a) => {
      const key = itemKeyOf(str(a, "item"));
      const to = opt(a, "ticket");
      return to === null ? items.detach(ctx, key) : items.attach(ctx, key, to);
    },
  },
  {
    name: "config",
    method: "GET",
    path: "/config",
    query: { key: { type: "string" } },
    run: (ctx, a) => commands.config(ctx, opt(a, "key") ?? undefined, undefined),
  },
  {
    name: "config_set",
    method: "PUT",
    path: "/config/{key}",
    body: { value: { type: "any", required: true } },
    run: async (ctx, a, hooks) => {
      const k = str(a, "key");
      if (COMMAND_KEYS.includes(k))
        throw new DocketError(`${k} is set from the terminal: docket config set ${k} <json>`);
      const value = isChannelKey(k) ? await channelsToStore(ctx, k, a.value, hooks) : a.value;
      const result = commands.config(ctx, k, JSON.stringify(value));
      if (REPO_KEYS.includes(k)) items.applyExcludedRepos({ ...ctx, config: loadConfig(ctx.db) });
      return result;
    },
  },
  {
    name: "skip_repos_from_query",
    method: "POST",
    path: "/config/{key}/skip-repos",
    run: (ctx, a) => {
      const k = str(a, "key");
      if (!(GITHUB_QUERY_KEYS as string[]).includes(k)) throw new DocketError(`${k} is not a GitHub search key`);
      const moved = moveRepoTerms(ctx.db, k as GithubQueryKey, ctx.now);
      items.applyExcludedRepos({ ...ctx, config: loadConfig(ctx.db) });
      return { text: `skipRepos += ${moved.join(", ")}`, json: { moved } };
    },
  },
  {
    name: "pin",
    method: "PUT",
    path: "/pins/{row}",
    body: { on: { type: "boolean", required: true } },
    run: (ctx, a) => pins.setPin(ctx, str(a, "row"), a.on === true),
  },
  {
    name: "fetch",
    method: "POST",
    path: "/fetch",
    body: { source: { type: "string" } },
    run: (_ctx, a, hooks) => hooks.fetchNow(opt(a, "source")),
  },
  {
    name: "sync_status",
    method: "GET",
    path: "/sync",
    run: (_ctx, _a, hooks) => ({ text: "", json: hooks.syncStatus() }),
  },
  {
    name: "sync",
    method: "POST",
    path: "/sync",
    body: { what: { type: "string" } },
    run: (_ctx, a, hooks) => {
      const r = hooks.startSync(typeof a.what === "string" ? a.what : "sources");
      return { text: r.started ? "sync started" : "a sync is running", json: r.status, exitCode: r.started ? 0 : 1 };
    },
    status: (result) => (result.exitCode === 1 ? 409 : 202),
  },
  {
    name: "away_test",
    method: "POST",
    path: "/away/test",
    run: (_ctx, _a, hooks) => hooks.awayTest(),
  },
  {
    name: "away_remove",
    method: "POST",
    path: "/away/remove",
    run: (_ctx, _a, hooks) => hooks.awayRemove(),
  },
  {
    name: "backup",
    method: "POST",
    path: "/backups",
    run: (_ctx, _a, hooks) => hooks.backupNow(),
  },
  {
    name: "pair",
    method: "POST",
    path: "/pair",
    run: (_ctx, _a, hooks) => hooks.pairLink(),
  },
  {
    name: "unpair",
    method: "POST",
    path: "/pair/reset",
    run: (_ctx, _a, hooks) => hooks.unpairAll(),
  },
  {
    name: "backups",
    method: "GET",
    path: "/backups",
    run: (_ctx, _a, hooks) => hooks.backups(),
  },
  {
    name: "restore",
    method: "POST",
    path: "/backups/restore",
    body: { name: { type: "string", required: true } },
    run: (_ctx, a, hooks) => hooks.restore(str(a, "name")),
  },
];

export function params(pattern: string): string[] {
  return [...pattern.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1] as string);
}

export function findRoute(method: string, path: string): { route: Route; args: Args } | "no-method" | undefined {
  const parts = path.split("/");
  let pathMatched = false;
  for (const route of ROUTES) {
    const want = route.path.split("/");
    if (want.length !== parts.length) continue;
    const args: Args = {};
    const ok = want.every((w, i) => {
      const got = parts[i] as string;
      if (!w.startsWith("{")) return w === got;
      if (got === "") return false;
      args[w.slice(1, -1)] = decodeURIComponent(got);
      return true;
    });
    if (!ok) continue;
    pathMatched = true;
    if (route.method === method) return { route, args };
  }
  return pathMatched ? "no-method" : undefined;
}

function typeOk(type: FieldType, value: unknown): boolean {
  if (type === "any") return true;
  if (type === "integer") return Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
  return typeof value === type;
}

export function checkFields(fields: Fields, input: Args, where: string): Args {
  for (const name of Object.keys(input)) {
    if (name === "next" && !(name in fields)) throw new DocketError(NEXT_GONE);
    if (!(name in fields))
      throw new DocketError(`unknown ${where} field ${name} (${Object.keys(fields).join(", ") || "none"})`);
  }
  for (const [name, f] of Object.entries(fields)) {
    const value = input[name];
    if (value === undefined || value === null) {
      if (f.required) throw new DocketError(`missing ${name}`);
      delete input[name];
      continue;
    }
    if (!typeOk(f.type, value)) throw new DocketError(`${name} must be ${f.type === "any" ? "JSON" : `a ${f.type}`}`);
    if (f.of === "string" && !(value as unknown[]).every((v) => typeof v === "string")) {
      throw new DocketError(`${name} must be an array of strings`);
    }
  }
  return input;
}

export function queryArgs(fields: Fields, search: URLSearchParams): Args {
  const out: Args = {};
  for (const [name, raw] of search) {
    const f = fields[name];
    if (f === undefined)
      throw new DocketError(`unknown query field ${name} (${Object.keys(fields).join(", ") || "none"})`);
    if (f.type === "boolean") out[name] = raw === "" || raw === "1" || raw === "true";
    else if (f.type === "integer") {
      const n = Number(raw);
      if (!Number.isInteger(n)) throw new DocketError(`${name} must be an integer`);
      out[name] = n;
    } else out[name] = raw;
  }
  return checkFields(fields, out, "query");
}

type Note = { ticket: string | null; text: string };

function itemNote(ctx: Ctx, key: string, verb: string): Note {
  const i = items.findItem(ctx.db, key);
  return { ticket: i.ticket_id, text: `${verb}: ${i.kind} ${i.title ?? i.ref}` };
}

function waitNote(ctx: Ctx, key: string, verb: string): Note | null {
  const w = one<WaitRow>(
    ctx.db,
    /^\d+$/.test(key) ? "SELECT * FROM wait WHERE id = ?" : "SELECT * FROM wait WHERE url = ?",
    key,
  );
  return w === undefined ? null : { ticket: w.ticket_id, text: `${verb}: ${w.who} ${w.url}` };
}

function draftNote(ctx: Ctx, a: Args, text: string): Note {
  const { ticket, on } = commands.draftTicket(ctx, str(a, "id"), str(a, "label"));
  return { ticket, text: `${text}${on}` };
}

const HUMAN_NOTES: Record<string, (ctx: Ctx, a: Args) => Note | Note[] | null> = {
  item_close: (ctx, a) =>
    [str(a, "key"), ...((a.more as string[] | undefined) ?? [])].map((key) => itemNote(ctx, key, "done")),
  item_snooze: (ctx, a) => itemNote(ctx, str(a, "key"), `later (${opt(a, "for") ?? "1d"})`),
  item_reopen: (ctx, a) => itemNote(ctx, str(a, "key"), "back in the list"),
  item_ignore: (ctx, a) => itemNote(ctx, str(a, "key"), "dropped"),
  item_unignore: (ctx, a) => itemNote(ctx, str(a, "key"), "shown again"),
  item_answer: (ctx, a) => {
    const i = items.findItem(ctx.db, str(a, "key"));
    const named = githubRef(i.url ?? i.ref) ?? cut(i.title ?? i.ref, 80);
    return {
      ticket: i.ticket_id,
      text: `answered: ${items.itemDid(ctx.db, i)} ${i.ask ?? ""} ${str(a, "answer")} (${named})`,
    };
  },
  item_unanswer: (ctx, a) => itemNote(ctx, str(a, "key"), "answer taken back"),
  wait_close: (ctx, a) => waitNote(ctx, str(a, "wait"), "answered"),
  wait_reopen: (ctx, a) => waitNote(ctx, str(a, "wait"), "waiting again"),
  wait_drop: (ctx, a) => waitNote(ctx, str(a, "wait"), "dropped"),
  posted: (ctx, a) => draftNote(ctx, a, `sent draft "${str(a, "label")}"`),
  gate_reopen: (_ctx, a) => ({ ticket: str(a, "id"), text: "gate answer taken back" }),
  wait_unpinged: (ctx, a) => waitNote(ctx, str(a, "wait"), "ping taken back"),
  draft_send_at: (ctx, a) => draftNote(ctx, a, `draft "${str(a, "label")}" send time set back`),
  unposted: (ctx, a) => draftNote(ctx, a, `draft "${str(a, "label")}" not sent`),
  draft_drop: (ctx, a) => draftNote(ctx, a, `dropped draft "${str(a, "label")}"`),
  draft_restore: (ctx, a) => draftNote(ctx, a, `draft "${str(a, "label")}" back`),
  draft_later: (ctx, a) => draftNote(ctx, a, `send draft "${str(a, "label")}" later (${opt(a, "for") ?? "tomorrow"})`),
  ticket_order: (_ctx, a) => ({
    ticket: str(a, "id"),
    text: a.place === 0 ? "taken out of the order" : `put at #${a.place as number} in its folder`,
  }),
  match: (ctx, a) =>
    a.answer === undefined ? null : draftNote(ctx, a, `draft "${str(a, "label")}" match: ${str(a, "answer")}`),
};

export async function runRoute(ctx: Ctx, route: Route, args: Args, hooks: Hooks, human: boolean): Promise<Result> {
  resolveDids(ctx.db, route.path, args);
  const describe = human ? HUMAN_NOTES[route.name] : undefined;
  const notes = describe === undefined ? [] : [describe(ctx, args) ?? []].flat();
  const result = await route.run(ctx, args, hooks);
  for (const note of notes) {
    ctx.db
      .prepare(
        "INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES (?, ?, 'action', ?, 'human', ?)",
      )
      .run(note.ticket, nowTs(ctx.now, ctx.config.timezone), note.text, nowIso(ctx.now));
  }
  return result;
}
