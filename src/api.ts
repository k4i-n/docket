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
import { getTicket, NEXT_GONE, one, SETTABLE_FIELDS, transaction, type WaitRow } from "./db.ts";
import type { Resolved } from "./fetchers/slack.ts";
import { importRefs } from "./filerefs.ts";
import { applyImport, collectImport, countPlan, formatSummary } from "./importer.ts";
import * as items from "./items.ts";
import * as pins from "./pins.ts";
import { freshText, plate } from "./plate.ts";
import * as reflect from "./reflect.ts";
import * as rows from "./rows.ts";
import * as scripts from "./scripts.ts";
import { workspacesByTeam } from "./slackteam.ts";
import * as sources from "./sources.ts";
import * as steps from "./steps.ts";
import { syncContext } from "./sync.ts";
import { cut, DocketError, githubRef, nowIso, nowTs } from "./util.ts";
import * as waits from "./waits.ts";
import { addWorkspace, removeWorkspace } from "./workspaces.ts";

export type FieldType = "string" | "integer" | "boolean" | "object" | "array" | "any";
export type Field = { type: FieldType; required?: boolean; about: string; of?: "string" | "object" };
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
  about: string;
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

function int(a: Args, key: string): number | null {
  return a[key] === undefined ? null : (a[key] as number);
}

function count(a: Args, key: string, fallback: number): number {
  const value = a[key];
  if (value === undefined) return fallback;
  const n = value as number;
  if (n < 1 || n > MAX_COUNT) throw new DocketError(`${key} takes 1 to ${MAX_COUNT}, not ${n}`);
  return n;
}

const ticket: Field = { type: "string", required: true, about: "ticket id, e.g. ENG-42" };
const ROW: Field = {
  type: "string",
  required: true,
  about:
    "the row id plate shows: item 1913 (or its url, or owner/repo#12), wait 13, ENG-42#3 (step), ENG-42/<label> (draft)",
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
    const linked = url === null ? null : items.link(ctx, id, url, { kind: linkKind, title: null });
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
export const PATH_ABOUT: Record<string, string> = {
  id: "ticket id, e.g. ENG-42",
  title: "note title",
  label: "draft label",
  n: "step number",
  key: "item number or ref (url)",
  wait: "wait number, or the thread url to close every open wait on it",
  name: "source name",
  row: "dashboard row key",
};
const later: Field = { type: "string", about: "30m, 4h, 2d or tomorrow (default 1d)" };

const FIELD_ABOUT: Partial<Record<(typeof SETTABLE_FIELDS)[number], string>> = {
  priority: "Urgent, High, Medium or Low; empty clears it",
  recurring: "yes for standing work (alerts, reviews, admin) whose items config recurring places; no ends it",
  updated: "when the ticket last moved, YYYY-MM-DD or YYYY-MM-DD HH:MM, not in the future; for backfilled history",
};

const TICKET_FIELDS: Fields = Object.fromEntries([
  ...SETTABLE_FIELDS.map((f) => [f, { type: "string", about: FIELD_ABOUT[f] ?? `${f}, one line` } satisfies Field]),
  ["dir", { type: "string", about: "move to this folder (taskDirs or unfiled)" } satisfies Field],
  [
    "order",
    { type: "integer", about: "place in its folder: 1 is the top, 0 takes it out of the order" } satisfies Field,
  ],
  [
    "rename",
    { type: "string", about: "the new id, e.g. a NEW- ticket's tracker id; everything follows" } satisfies Field,
  ],
]);

export const ROUTES: Route[] = [
  {
    name: "ticket",
    method: "GET",
    path: "/tickets/{id}",
    about:
      "One ticket: state, steps, open rows (items, waits, drafts) with their ids, notes, files folder and the last log lines; draft gives one draft in full.",
    query: {
      log: { type: "integer", about: "how many log lines (default 5)" },
      full: { type: "boolean", about: "log lines in full" },
      draft: {
        type: "string",
        about: "a draft label: that draft's text, review comments and sent wording (id may be the item url it answers)",
      },
    },
    run: (ctx, a) =>
      commands.ticket(ctx, str(a, "id"), {
        ...(a.log === undefined ? {} : { log: count(a, "log", 5) }),
        full: a.full === true,
        ...(a.draft === undefined ? {} : { draft: str(a, "draft") }),
      }),
  },
  {
    name: "ticket_new",
    method: "POST",
    path: "/tickets",
    about: "Create a ticket.",
    body: {
      id: ticket,
      title: { type: "string", required: true, about: "title" },
      dir: { type: "string", about: "folder (default todo)" },
    },
    run: (ctx, a) => commands.ticketNew(ctx, str(a, "id"), str(a, "title"), opt(a, "dir") ?? "todo"),
  },
  {
    name: "ticket_set",
    method: "PATCH",
    path: "/tickets/{id}",
    about:
      'Set state fields (one line each), move, order or rename the ticket, all or nothing. gate "" clears the gate; a gate is a yes/no question ending in ?.',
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
    about:
      "Change the ticket's id, e.g. a NEW- ticket to its tracker id once filed; its timeline, notes, drafts, steps, items, waits and files follow.",
    body: { to: { type: "string", required: true, about: "the new id" } },
    run: (ctx, a) => transaction(ctx.db, () => commands.rename(ctx, str(a, "id"), str(a, "to"))),
  },
  {
    name: "ticket_delete",
    method: "POST",
    path: "/tickets/{id}/delete",
    about:
      "Delete the ticket with its timeline, notes, drafts, steps, waits and files; its items stay, unattached. Backs up first.",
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
    about:
      "Move everything on the ticket into another one, then delete it; a clashing note title, draft label or file name gets (from <id>). Backs up first.",
    body: { into: { type: "string", required: true, about: "the ticket that keeps everything" } },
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
    about: "Put the ticket at a place in its folder's list, renumbering the others; 0 takes it out of the order.",
    body: { place: { type: "integer", required: true, about: "1 is the top of the folder; 0 takes it out" } },
    run: (ctx, a) => transaction(ctx.db, () => commands.order(ctx, str(a, "id"), a.place as number)),
  },
  {
    name: "gate",
    method: "POST",
    path: "/tickets/{id}/gate",
    about: "Answer the ticket's approve? gate.",
    body: { answer: { type: "string", required: true, about: "yes or no" } },
    run: (ctx, a) => commands.answerGate(ctx, str(a, "id"), str(a, "answer")),
  },
  {
    name: "gate_reopen",
    method: "POST",
    path: "/tickets/{id}/gate/reopen",
    about: "Take back the last gate answer: the gate is open again and the decision is dropped.",
    run: (ctx, a) => commands.reopenGate(ctx, str(a, "id")),
  },
  {
    name: "log",
    method: "POST",
    path: "/tickets/{id}/events",
    about:
      "Add a log line: what changed, readings, decisions; with url, the PR, issue, thread or doc is linked to the ticket too (url alone only links it). An answer to the human's question that they will want again: kind answer with the question.",
    body: {
      text: { type: "string", about: "the line, or the answer" },
      kind: {
        type: "string",
        about:
          "log, reading, decision, answer, pr, slack, sync (default log); for the link: pr, issue, thread, doc, run",
      },
      question: { type: "string", about: "with kind answer: the question, one line" },
      source: { type: "string", about: "agent, human, sync (default agent)" },
      url: { type: "string", about: "the PR, issue, thread or doc this line is about" },
    },
    run: (ctx, a) => logLine(ctx, str(a, "id"), a),
  },
  {
    name: "note",
    method: "GET",
    path: "/tickets/{id}/notes/{title}",
    about: "One note's markdown.",
    run: (ctx, a) => commands.noteShow(ctx, str(a, "id"), str(a, "title")),
  },
  {
    name: "note_save",
    method: "PUT",
    path: "/tickets/{id}/notes/{title}",
    about: "Write a note (replaces it).",
    body: {
      body: { type: "string", required: true, about: "markdown" },
      kind: { type: "string", about: "detail (default) or other" },
    },
    run: (ctx, a) => commands.note(ctx, str(a, "id"), str(a, "title"), str(a, "body"), opt(a, "kind") ?? "detail"),
  },
  {
    name: "note_remove",
    method: "POST",
    path: "/tickets/{id}/notes/{title}/remove",
    about: "Remove a note.",
    run: (ctx, a) => commands.noteRemove(ctx, str(a, "id"), str(a, "title")),
  },
  {
    name: "note_rename",
    method: "POST",
    path: "/tickets/{id}/notes/{title}/rename",
    about: "Give a note a new title.",
    body: { to: { type: "string", required: true, about: "the new title" } },
    run: (ctx, a) => commands.noteRename(ctx, str(a, "id"), str(a, "title"), str(a, "to")),
  },
  {
    name: "file_import_refs",
    method: "POST",
    path: "/files/import-refs",
    about:
      'Move the files a note lists under "Plan files (source of truth stays in …)" into its ticket\'s folder and drop the block; apply writes, else a dry run.',
    body: {
      from: { type: "string", required: true, about: "folder the listed paths are relative to" },
      apply: { type: "boolean", about: "move the files and edit the notes" },
    },
    run: (ctx, a) => {
      const from = str(a, "from");
      if (a.apply !== true) return importRefs(ctx, from, false);
      return transaction(ctx.db, () => importRefs(ctx, from, true));
    },
  },
  {
    name: "draft_save",
    method: "PUT",
    path: "/tickets/{id}/drafts/{label}",
    about:
      "Write a draft for the human to post. id is the ticket, or the item's url or ref when the draft answers an item with no ticket.",
    body: {
      body: { type: "string", required: true, about: "text" },
      channel: { type: "string", about: "where it goes" },
      item: {
        type: "string",
        about:
          "url or ref of the item it answers (a PR, review request, or the permalink of the Slack thread or message it replies to); its row shows the draft and opens it; empty clears it",
      },
      verdict: { type: "string", about: "for a PR review: approve, request_changes or comment; empty clears it" },
      comments: {
        type: "array",
        about:
          "for a PR review: [{path, line, body}], one per file:line comment; replaces the draft's comments, [] clears them",
      },
      send_at: {
        type: "string",
        about: "when the human should send it: 30m, 4h, tomorrow, 12:00, tomorrow 12:00 or YYYY-MM-DD HH:MM",
      },
      internal: {
        type: "boolean",
        about:
          "true for text an agent uses itself (PR bodies: internal: true), not for the human to post: shown on the ticket page only; a body starting with Title: or a channel naming a PR or branch is internal unless false is given",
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
    about: "Mark a draft sent, with the wording actually sent (the user often rewrites it) and its permalink.",
    body: {
      at: { type: "string", about: "when (default now)" },
      channel: { type: "string", about: "where" },
      answer: { type: "string", about: "the reply; marks it answered" },
      sent_text: { type: "string", about: "wording actually sent" },
      sent_ref: { type: "string", about: "permalink" },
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
    about: "Mark a sent draft not sent, dropping its sent wording, permalink and answer.",
    run: (ctx, a) => commands.unposted(ctx, str(a, "id"), str(a, "label")),
  },
  {
    name: "draft_remove",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/remove",
    about: "Remove a draft that was never sent; a sent one stays as the record.",
    run: (ctx, a) => commands.draftRemove(ctx, str(a, "id"), str(a, "label")),
  },
  {
    name: "draft_drop",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/drop",
    about: "Drop a draft that will not be sent; it stays on the ticket as dropped.",
    run: (ctx, a) => commands.draftDrop(ctx, str(a, "id"), str(a, "label")),
  },
  {
    name: "draft_restore",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/restore",
    about: "Bring a dropped draft back.",
    run: (ctx, a) => commands.draftRestore(ctx, str(a, "id"), str(a, "label")),
  },
  {
    name: "draft_rename",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/rename",
    about: "Give a draft a new label.",
    body: { to: { type: "string", required: true, about: "the new label" } },
    run: (ctx, a) => commands.draftRename(ctx, str(a, "id"), str(a, "label"), str(a, "to")),
  },
  {
    name: "draft_later",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/later",
    about: "Move a draft's send time later.",
    body: { for: { type: "string", about: "30m, 4h, tomorrow, 12:00 or tomorrow 12:00 (default tomorrow)" } },
    run: (ctx, a) => commands.draftLater(ctx, str(a, "id"), str(a, "label"), opt(a, "for") ?? "tomorrow"),
  },
  {
    name: "draft_send_at",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/send-at",
    about: "Set a draft's send time back to a given time, or none.",
    body: { send_at: { type: "string", about: "ISO time; absent for none" } },
    run: (ctx, a) => commands.draftSendAt(ctx, str(a, "id"), str(a, "label"), opt(a, "send_at")),
  },
  {
    name: "match",
    method: "POST",
    path: "/tickets/{id}/drafts/{label}/match",
    about:
      "Propose a sent message as this draft (sent_text and sent_ref) when unsure, or answer a proposal (answer). Match by meaning: same channel or thread, same person, same ask; never by exact text.",
    body: {
      sent_text: { type: "string", about: "the sent message" },
      sent_ref: { type: "string", about: "its permalink" },
      answer: { type: "string", about: "yes or no" },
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
    about: "Change step n's title, or move it after another step.",
    body: {
      title: { type: "string", about: "the step" },
      after: { type: "integer", about: "the step it comes after (0: first)" },
    },
    run: (ctx, a) => steps.edit(ctx, str(a, "id"), str(a, "n"), opt(a, "title"), int(a, "after")),
  },
  {
    name: "step_start",
    method: "POST",
    path: "/tickets/{id}/steps/{n}/start",
    about:
      "Mark step n as being worked on, when work on it begins; a step waiting on review or merge is still doing. Several steps can be doing at once.",
    run: (ctx, a) => steps.start(ctx, str(a, "id"), str(a, "n")),
  },
  {
    name: "step_undo",
    method: "POST",
    path: "/tickets/{id}/steps/{n}/undo",
    about: "Mark step n not done (a done step) or not started (a doing step) again.",
    run: (ctx, a) => steps.undo(ctx, str(a, "id"), str(a, "n")),
  },
  {
    name: "step_remove",
    method: "POST",
    path: "/tickets/{id}/steps/{n}/remove",
    about: "Drop step n; it keeps its number and reopen brings it back.",
    run: (ctx, a) => steps.drop(ctx, str(a, "id"), str(a, "n")),
  },
  {
    name: "step_done",
    method: "POST",
    path: "/tickets/{id}/steps/{n}/done",
    about: "Mark step n done.",
    body: { evidence: { type: "string", about: "url that shows it is done" } },
    run: (ctx, a) => steps.done(ctx, str(a, "id"), str(a, "n"), opt(a, "evidence")),
  },
  {
    name: "search",
    method: "GET",
    path: "/search",
    about:
      "Search tickets, notes, log, drafts, the text in ticket files, and items (title, url, text, or owner/repo#12).",
    query: {
      q: { type: "string", required: true, about: "words" },
      n: { type: "integer", about: "how many (default 10)" },
    },
    run: (ctx, a) => commands.search(ctx, str(a, "q"), count(a, "n", 10)),
  },
  {
    name: "find",
    method: "GET",
    path: "/find",
    about: "Search everything for the dashboard's search box.",
    query: { q: { type: "string", required: true, about: "words" } },
    run: (ctx, a) => ({ text: "", json: commands.searchAll(ctx, str(a, "q"), 30) }),
  },
  {
    name: "day",
    method: "GET",
    path: "/day",
    about: "What happened on a day, by ticket (default today).",
    query: {
      date: { type: "string", about: "YYYY-MM-DD, today or yesterday" },
      show: {
        type: "string",
        about:
          "work (default: steps, PRs, sent, decisions, moves; the rest counted), attention (what you handled), auto (handled automatically), all",
      },
    },
    run: (ctx, a) => reflect.day(ctx, opt(a, "date") ?? undefined, opt(a, "show") ?? "work"),
  },
  {
    name: "item_put",
    method: "POST",
    path: "/items",
    about: "Add or update items (the same objects as docket item put).",
    body: {
      items: {
        type: "array",
        required: true,
        about:
          "item objects: source, kind, url or ref, title, body, state, author, avatar, ticket, needs_me, handled (why it needs no one)",
      },
    },
    run: (ctx, a) => items.put(ctx, (a.items as unknown[]).map((i) => JSON.stringify(i)).join("\n")),
  },
  {
    name: "item",
    method: "GET",
    path: "/items/{key}",
    about: "One item in full: its text, author, state, url, ticket, question, drafts and replies.",
    run: (ctx, a) => items.show(ctx, str(a, "key")),
  },
  {
    name: "item_close",
    method: "POST",
    path: "/items/{key}/close",
    about: "Close an item, and any more given.",
    body: { more: { type: "array", of: "string", about: "more item numbers or refs to close in the same call" } },
    run: (ctx, a) => items.close(ctx, [str(a, "key"), ...((a.more as string[] | undefined) ?? [])]),
  },
  {
    name: "item_snooze",
    method: "POST",
    path: "/items/{key}/snooze",
    about: "Hide an item until later.",
    body: { for: later },
    run: (ctx, a) => items.snooze(ctx, str(a, "key"), opt(a, "for") ?? "1d"),
  },
  {
    name: "item_reopen",
    method: "POST",
    path: "/items/{key}/reopen",
    about: "Reopen a closed or snoozed item.",
    run: (ctx, a) => items.reopen(ctx, str(a, "key")),
  },
  {
    name: "item_ignore",
    method: "POST",
    path: "/items/{key}/ignore",
    about: "Never show this item again, whatever changes.",
    run: (ctx, a) => items.ignore(ctx, str(a, "key")),
  },
  {
    name: "item_unignore",
    method: "POST",
    path: "/items/{key}/unignore",
    about: "Show an ignored item again.",
    run: (ctx, a) => items.unignore(ctx, str(a, "key")),
  },
  {
    name: "item_attach",
    method: "POST",
    path: "/items/{key}/attach",
    about: "Attach an item to a ticket.",
    body: { ticket },
    run: (ctx, a) => items.attach(ctx, str(a, "key"), str(a, "ticket")),
  },
  {
    name: "item_detach",
    method: "POST",
    path: "/items/{key}/detach",
    about: "Take an item off its ticket; matching by id no longer puts it back (attach does).",
    run: (ctx, a) => items.detach(ctx, str(a, "key")),
  },
  {
    name: "item_answer",
    method: "POST",
    path: "/items/{key}/answer",
    about: "The human answers an item's question.",
    body: { answer: { type: "string", required: true, about: "yes or no" } },
    run: (ctx, a) => items.answer(ctx, str(a, "key"), str(a, "answer")),
  },
  {
    name: "item_unanswer",
    method: "POST",
    path: "/items/{key}/unanswer",
    about: "Take back the answer to an item's question.",
    run: (ctx, a) => items.unanswer(ctx, str(a, "key")),
  },
  {
    name: "wait_add",
    method: "POST",
    path: "/waits",
    about: "Record that someone was asked something.",
    body: {
      ticket,
      who: { type: "string", required: true, about: "person" },
      url: { type: "string", required: true, about: "thread" },
      ping_after: { type: "string", about: "30m, 4h, 2d" },
    },
    run: (ctx, a) => waits.wait(ctx, str(a, "ticket"), str(a, "who"), str(a, "url"), opt(a, "ping_after")),
  },
  {
    name: "wait_close",
    method: "POST",
    path: "/waits/{wait}/close",
    about: "Close a wait: the person answered.",
    run: (ctx, a) => waits.closeWait(ctx, str(a, "wait")),
  },
  {
    name: "wait_drop",
    method: "POST",
    path: "/waits/{wait}/drop",
    about: "Stop waiting without an answer.",
    run: (ctx, a) => waits.dropWait(ctx, str(a, "wait")),
  },
  {
    name: "wait_pinged",
    method: "POST",
    path: "/waits/{wait}/pinged",
    about: "Pinged again; remind later.",
    body: { for: later },
    run: (ctx, a) => waits.pinged(ctx, str(a, "wait"), opt(a, "for") ?? "1d"),
  },
  {
    name: "wait_unpinged",
    method: "POST",
    path: "/waits/{wait}/unpinged",
    about: "Take back a ping: the ping times go back to the given ones and the ping log line is dropped.",
    body: {
      ping_after: { type: "string", about: "ISO time; absent for none" },
      pinged_at: { type: "string", about: "ISO time; absent for none" },
    },
    run: (ctx, a) => waits.unpinged(ctx, str(a, "wait"), opt(a, "ping_after"), opt(a, "pinged_at")),
  },
  {
    name: "wait_reopen",
    method: "POST",
    path: "/waits/{wait}/reopen",
    about: "Reopen a closed wait.",
    run: (ctx, a) => waits.reopenWait(ctx, str(a, "wait")),
  },
  {
    name: "sources",
    method: "GET",
    path: "/sources",
    about:
      "What a sync needs: the sources docket fetches itself (never read those), each source's cursor and error, open tickets, drafts to match, the user's sent messages to judge, and items with no ticket.",
    run: (ctx) => syncContext(ctx),
  },
  {
    name: "source_status",
    method: "PUT",
    path: "/sources/{name}",
    about: "Record a sync of a source: new cursor, or the error.",
    body: {
      cursor: { type: "string", about: "opaque cursor; omitted keeps the old one" },
      error: { type: "string", about: "what failed" },
    },
    run: (ctx, a) => sources.synced(ctx, str(a, "name"), { cursor: opt(a, "cursor"), error: opt(a, "error") }),
  },
  {
    name: "source_set",
    method: "PATCH",
    path: "/sources/{name}",
    about:
      "Turn a script source on or off, change how often it runs, or name the dashboard card its items go to. Its command is set from the terminal only.",
    body: {
      on: { type: "boolean", about: "run it on its timer" },
      every: { type: "string", about: "30m, 4h or 2d" },
      section: { type: "string", about: "card title for its items; empty puts them back in the cards by kind" },
    },
    run: (ctx, a) =>
      scripts.setScript(ctx, str(a, "name"), {
        on: a.on === undefined ? null : a.on === true,
        every: opt(a, "every"),
        section: opt(a, "section"),
      }),
  },
  {
    name: "source_remove",
    method: "POST",
    path: "/sources/{name}/remove",
    about: "Remove a script source, or a Slack workspace's source (slack-<name>).",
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
    about: "Add a Slack workspace: source slack-<name>, on, reading the key slack-<name> (docket slack add).",
    body: { name: { type: "string", required: true, about: "workspace name, lowercase letters, digits and -" } },
    run: (ctx, a) => addWorkspace(ctx, str(a, "name")),
  },
  {
    name: "plate",
    method: "GET",
    path: "/plate",
    about:
      "Everything open now, in one read, by group: Alerts, Ready to ship, Fix PR, Review, Reply, Triage, Due, Decide, Doing, Next, Fix ticket; an Also line counts the rest. Each row starts with the id done, later, drop and reopen take; rows new since your last look say new.",
    query: {
      all: { type: "boolean", about: "also every To do ticket and what waits for later" },
      agent: { type: "string", about: "session id whose last look marks rows new" },
      hook: { type: "string", about: "start or prompt: the short text a session hook prints" },
    },
    run: (ctx, a) => {
      const agent = opt(a, "agent") ?? undefined;
      const hook = opt(a, "hook");
      if (hook === null) return plate(ctx, { all: a.all === true, ...(agent === undefined ? {} : { agent }) });
      if (hook !== "start" && hook !== "prompt") throw new DocketError("hook is start or prompt");
      if (agent === undefined) throw new DocketError("a hook names its agent");
      return { text: freshText(ctx, agent, hook === "start"), json: null };
    },
  },
  {
    name: "done",
    method: "POST",
    path: "/rows/done",
    about:
      "Mark a row done by its plate id: a step done, an item handled, a wait answered, a draft sent (with the wording actually sent and its permalink). Done twice changes nothing.",
    body: {
      row: ROW,
      sent_text: { type: "string", about: "draft: the wording actually sent" },
      sent_ref: { type: "string", about: "draft: its permalink" },
      channel: { type: "string", about: "draft: where it went" },
      at: { type: "string", about: "draft: when it went (default now)" },
      evidence: { type: "string", about: "step: url that shows it is done" },
      answer: { type: "string", about: "draft: the reply it got; marks it answered" },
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
    about:
      "Put a row off: an item snoozed, a wait pinged again, a draft sent later, a dated step moved to a later day.",
    body: {
      row: ROW,
      for: { type: "string", about: "30m, 4h, 2d, tomorrow or 12:00 (default 1d; a draft: tomorrow)" },
    },
    run: (ctx, a) => rows.later(ctx, str(a, "row"), opt(a, "for")),
  },
  {
    name: "drop",
    method: "POST",
    path: "/rows/drop",
    about: "Drop a row that will not be done: an item, a draft never sent, a wait, a step. reopen brings it back.",
    body: { row: ROW, why: { type: "string", about: "why, short; logged on its ticket" } },
    run: (ctx, a) => rows.drop(ctx, str(a, "row"), opt(a, "why")),
  },
  {
    name: "reopen",
    method: "POST",
    path: "/rows/reopen",
    about: "Undo done, later or drop on a row.",
    body: { row: ROW },
    run: (ctx, a) => rows.reopen(ctx, str(a, "row")),
  },
  {
    name: "start",
    method: "POST",
    path: "/rows/start",
    about: "Start a step (ENG-42#3) when work on it begins; a step waiting on review or merge is still started.",
    body: { row: ROW },
    run: (ctx, a) => rows.start(ctx, str(a, "row")),
  },
  {
    name: "step",
    method: "POST",
    path: "/tickets/{id}/step",
    about:
      "Add a step (title), or change step n (title, description, after, on). A step keeps its number for life; after only changes the order. A step with on shows on the plate from that day: a meeting, a reminder, anything with no other row.",
    body: {
      n: { type: "integer", about: "the step to change; absent adds one" },
      title: { type: "string", about: "a short name, at most 80 characters" },
      description: { type: "string", about: "the details, shown on expand and by ticket; empty clears it" },
      after: { type: "integer", about: "the step it comes after (0: first)" },
      on: { type: "string", about: "the day it is for: YYYY-MM-DD, today, tomorrow or 2d; empty clears it" },
    },
    run: (ctx, a) => {
      const n = int(a, "n");
      const on = opt(a, "on");
      const description = opt(a, "description");
      if (n !== null)
        return steps.edit(ctx, str(a, "id"), String(n), opt(a, "title"), int(a, "after"), on, description);
      const title = opt(a, "title");
      if (title === null) throw new DocketError("give title to add a step, or n to change one");
      return steps.add(ctx, str(a, "id"), title, int(a, "after"), on, description);
    },
  },
  {
    name: "ask",
    method: "POST",
    path: "/ask",
    about:
      "Put a yes/no question to the human on an item; the answer shows on the plate. Review requests already ask Review this?. An empty question removes it.",
    body: {
      item: { type: "string", required: true, about: "item 1913, its number or its url" },
      question: { type: "string", required: true, about: "one line, ending in ?" },
    },
    run: (ctx, a) => items.ask(ctx, itemKeyOf(str(a, "item")), str(a, "question")),
  },
  {
    name: "attach",
    method: "POST",
    path: "/attach",
    about: "Attach an item to a ticket; without ticket, take it off its ticket.",
    body: {
      item: { type: "string", required: true, about: "item 1913, its number or its url" },
      ticket: { type: "string", about: "ticket id; absent detaches" },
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
    about: "Effective config, or one key.",
    query: { key: { type: "string", about: "one key" } },
    run: (ctx, a) => commands.config(ctx, opt(a, "key") ?? undefined, undefined),
  },
  {
    name: "config_set",
    method: "PUT",
    path: "/config/{key}",
    about: "Set a config key. Keys that run commands are set from the terminal only.",
    body: { value: { type: "any", required: true, about: "JSON value of the key's type" } },
    run: async (ctx, a, hooks) => {
      const k = str(a, "key");
      if (COMMAND_KEYS.includes(k)) throw new DocketError(`${k} is set from the terminal: docket config ${k}`);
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
    about:
      "Move the -repo: terms of a GitHub search key into skipRepos; the search goes back to its default when nothing else was changed.",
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
    about: "Pin or unpin a dashboard row.",
    body: { on: { type: "boolean", required: true, about: "pinned" } },
    run: (ctx, a) => pins.setPin(ctx, str(a, "row"), a.on === true),
  },
  {
    name: "import",
    method: "POST",
    path: "/import",
    about: "Read a markdown ticket folder on this machine; apply writes it, else a dry run.",
    body: {
      root: { type: "string", required: true, about: "folder holding tasks/ and plan/" },
      apply: { type: "boolean", about: "write the database" },
    },
    run: (ctx, a) => {
      const plan = collectImport(ctx.db, str(a, "root"), ctx.config, ctx.now);
      const changes = a.apply === true ? applyImport(ctx.db, plan, ctx.now) : null;
      return { text: formatSummary(plan, changes), json: { counts: countPlan(plan), report: plan.report, changes } };
    },
  },
  {
    name: "fetch",
    method: "POST",
    path: "/fetch",
    about: "Fetch the sources that are on (or one) now, without waiting for the timer.",
    body: { source: { type: "string", about: "a source name: github, linear, slack or a script source" } },
    run: (_ctx, a, hooks) => hooks.fetchNow(opt(a, "source")),
  },
  {
    name: "sync_status",
    method: "GET",
    path: "/sync",
    about: "The last or running Sync.",
    run: (_ctx, _a, hooks) => ({ text: "", json: hooks.syncStatus() }),
  },
  {
    name: "sync",
    method: "POST",
    path: "/sync",
    about:
      "Start a Sync unless one is running: sources fetches the sources docket fetches itself, agent runs syncCommand, all does both in that order.",
    body: { what: { type: "string", about: "sources (default), agent or all" } },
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
    about: "Post a test message to the webhook that away pings use.",
    run: (_ctx, _a, hooks) => hooks.awayTest(),
  },
  {
    name: "away_remove",
    method: "POST",
    path: "/away/remove",
    about: "Remove the stored webhook URL that away pings use.",
    run: (_ctx, _a, hooks) => hooks.awayRemove(),
  },
  {
    name: "backup",
    method: "POST",
    path: "/backups",
    about: "Back up the database now into the backup folder.",
    run: (_ctx, _a, hooks) => hooks.backupNow(),
  },
  {
    name: "pair",
    method: "POST",
    path: "/pair",
    about: "Make a one-time link for a phone to pair on the LAN host name; it expires in 60 s.",
    run: (_ctx, _a, hooks) => hooks.pairLink(),
  },
  {
    name: "unpair",
    method: "POST",
    path: "/pair/reset",
    about: "Sign out every paired phone.",
    run: (_ctx, _a, hooks) => hooks.unpairAll(),
  },
  {
    name: "backups",
    method: "GET",
    path: "/backups",
    about: "Backups in the backup folder, newest first.",
    run: (_ctx, _a, hooks) => hooks.backups(),
  },
  {
    name: "restore",
    method: "POST",
    path: "/backups/restore",
    about: "Replace the database with a backup, after backing up the current one.",
    body: { name: { type: "string", required: true, about: "backup file name, from docket backups" } },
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

export function schema(fields: Fields): unknown {
  const properties = Object.fromEntries(
    Object.entries(fields).map(([name, f]) => [
      name,
      f.type === "any"
        ? { description: f.about }
        : f.type === "array"
          ? { type: "array", items: { type: f.of ?? "object" }, description: f.about }
          : { type: f.type, description: f.about },
    ]),
  );
  const required = Object.entries(fields)
    .filter(([, f]) => f.required)
    .map(([name]) => name);
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false };
}

export function openapi(version: string): unknown {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of ROUTES) {
    const parameters = [
      ...params(r.path).map((name) => ({
        name,
        in: "path",
        required: true,
        description: PATH_ABOUT[name],
        schema: { type: "string" },
      })),
      ...Object.entries(r.query ?? {}).map(([name, f]) => ({
        name,
        in: "query",
        required: f.required === true,
        description: f.about,
        schema: { type: f.type },
      })),
    ];
    const op: Record<string, unknown> = {
      operationId: r.name,
      summary: r.about,
      ...(parameters.length > 0 ? { parameters } : {}),
      responses: {
        "200": { description: "JSON result; send Accept: text/plain for the CLI's text" },
        "400": { description: "refused: { error }" },
      },
    };
    if (r.method !== "GET") {
      op.requestBody = { required: true, content: { "application/json": { schema: schema(r.body ?? {}) } } };
    }
    paths[r.path] = { ...paths[r.path], [r.method.toLowerCase()]: op };
  }
  return {
    openapi: "3.1.0",
    info: { title: "docket", version },
    servers: [{ url: "/api/v1" }],
    security: [{ bearer: [] }],
    components: {
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer", description: "the token file next to the database" },
      },
    },
    paths,
  };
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
    return { ticket: i.ticket_id, text: `answered: #${i.id} ${i.ask ?? ""} ${str(a, "answer")} (${named})` };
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
