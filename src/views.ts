import { readFileSync } from "node:fs";
import type { AwayState } from "./away.ts";
import type { Backup, BackupState } from "./backup.ts";
import { bar, bars, half, legend, lines, percent, ring, type Slice, stack } from "./charts.ts";
import { asks, byOrder, type Ctx, draftHref, getDraft, letters, openTickets, recentlyDone } from "./commands.ts";
import {
  BLOCKS,
  type Config,
  DEFAULT_LAYOUT,
  DEFAULTS,
  type GithubQueryKey,
  type Layout,
  REPO,
  repoTerms,
  type SlackChannel,
  type SlackChannelKey,
  sectionId,
  slackSources,
} from "./config.ts";
import {
  all,
  type CommentRow,
  type DraftRow,
  draftOwner,
  type EventRow,
  getTicket,
  type ItemRow,
  itemFinished,
  type NoteRow,
  one,
  type SourceRow,
  type StepRow,
  type Ticket,
  type WaitRow,
} from "./db.ts";
import { type FileEntry, fileHref, insideFolder, listFiles, separator, show, sizeText, ticketFolder } from "./files.ts";
import { groupTickets, isGrouped, type TicketGroup } from "./groups.ts";
import { span } from "./horizon.ts";
import { type IntervalKey, intervalText, KEEP_RANGE, ladder, minutes } from "./intervals.ts";
import { folds, KIND_NAME, queued, replies } from "./items.ts";
import { esc, renderLine, renderMarkdown } from "./markdown.ts";
import { firstHandled, flow, HANDLED, handled, handledCount, stuck } from "./overview.ts";
import type { Phone } from "./phones.ts";
import { pins } from "./pins.ts";
import {
  buildPlate,
  doneGroup,
  type GroupKey,
  NEED_GROUPS,
  nextUp,
  GROUPS as PLATE_GROUPS,
  type PlateRow,
} from "./plate.ts";
import { neighbours } from "./reflect.ts";
import { sections } from "./scripts.ts";
import { teamOf, workspaceOf, workspacesByTeam } from "./slackteam.ts";
import { firstLine, isDoing, listSteps, places, progress } from "./steps.ts";
import { parseTable } from "./table.ts";
import { cut, githubRef, isDate, nowIso, nowTs, shiftDate, sinceDate, startOfDayIso, today } from "./util.ts";

export const BRAND = "Docket";

export type SyncState = {
  status: "idle" | "running" | "finished" | "failed";
  at: string | null;
  detail: string | null;
};
export type Live = {
  sync: SyncState;
  agent: SyncState;
  agentNext: string | null;
  agentBusy: boolean;
  sources: { name: string; running: boolean }[];
};
export type DbInfo = {
  path: string;
  size: number;
  schema: string;
  backupFolder: string;
  backups: Backup[];
  phones: Phone[] | null;
};

type Tone = "red" | "orange" | "amber" | "green" | "teal" | "blue" | "violet" | "grey";
type Data = Record<string, string | number>;
type Later = { act: "item-snooze" | "wait-pinged" | "draft-later" | "row-later"; data: Data };
type Need = {
  key: string;
  rank: number;
  since: string;
  verb: string;
  tone: Tone;
  title: string;
  fold?: true;
  sub: string;
  oneLine?: string;
  body?: string;
  drafts?: string;
  ask: string;
  ticket: string | null;
  href: string | null;
  dim: string | null;
  ok: { label: string; data: Data } | null;
  undo: Data | null;
  later: Later | null;
  drop?: Data;
  stamps?: string;
  showStamps?: true;
  detach?: { id: number; ticket: string };
  id?: { shown: string | null; token: string };
  fyi?: boolean;
  pin?: false;
  section?: string;
  panel?: string;
  ws?: string;
};

const NO_TEXT = "(no text)";
const MAX_TIMELINE = 200;
const MAX_PR_CHIPS = 3;
const STALE_MS = 6 * 3_600_000;
const DIR_LABEL: Record<string, string> = {
  inprogress: "In progress",
  todo: "To do",
  triage: "Triage",
  backlog: "Backlog",
  done: "Done",
  unfiled: "Unfiled",
};
const DIR_TONE: Record<string, Tone> = {
  inprogress: "blue",
  todo: "grey",
  triage: "amber",
  backlog: "grey",
  done: "green",
};
const PRIORITY_TONE: Record<string, Tone> = { urgent: "red", high: "orange", medium: "amber", low: "grey" };
const PRIORITY_BARS: Record<string, number> = { low: 1, medium: 2, high: 3 };
const EVENT_TONE: Record<string, Tone> = {
  step: "green",
  decision: "amber",
  answer: "teal",
  sync: "blue",
  slack: "teal",
  pr: "violet",
  tracker: "violet",
  reading: "grey",
  log: "grey",
};

function startOfToday(ctx: Ctx): string {
  return startOfDayIso(today(ctx.now, ctx.config.timezone), ctx.config.timezone);
}

function when(ctx: Ctx, iso: string): string {
  const shown = iso.includes("T") ? nowTs(new Date(iso), ctx.config.timezone) : iso;
  const day = shown.slice(0, 10);
  const todayDate = today(ctx.now, ctx.config.timezone);
  const offset = (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${todayDate}T00:00:00Z`)) / 86_400_000;
  if (offset === 0) return shown.slice(11);
  if (offset === 1) return `tomorrow ${shown.slice(11)}`;
  if (offset === -1) return `yesterday ${shown.slice(11)}`;
  return shown.slice(5);
}

function stamps(ctx: Ctx, times: [string, string | null | undefined][]): string {
  return times.flatMap(([what, at]) => (at ? [`${what} ${when(ctx, at)}`] : [])).join(" · ");
}

function stampSpan(text: string): string {
  return text === "" ? "" : `<span class="stamps">${esc(text)}</span>`;
}

function ago(ctx: Ctx, iso: string): string {
  const minutes = Math.max(0, Math.round((ctx.now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

export function appHref(ctx: Ctx, url: string): { href: string; app: boolean } {
  if (ctx.config.openLinearIn === "app" && url.startsWith("https://linear.app/")) {
    return { href: `linear://${url.slice("https://linear.app/".length)}`, app: true };
  }
  const slack =
    ctx.config.openSlackIn === "app" ? /^https:\/\/([^/]+\.slack\.com)\/archives\/([A-Z0-9]+)\/?$/.exec(url) : null;
  const team = slack === null ? null : teamOf(ctx.db, slack[1] ?? "");
  if (slack !== null && team !== null) return { href: `slack://channel?team=${team}&id=${slack[2]}`, app: true };
  return { href: url, app: false };
}

function linker(ctx: Ctx) {
  return (url: string | null, text: string, cls = "", title = ""): string => {
    const label = title ? ` title="${esc(title)}" aria-label="${esc(title)}"` : "";
    if (url === null || !/^https?:\/\//.test(url)) return `<span class="${cls}"${label}>${esc(text)}</span>`;
    const { href, app } = appHref(ctx, url);
    const target = app ? "" : ` target="_blank" rel="noreferrer"`;
    return `<a class="${cls}" href="${esc(href)}"${target}${label}>${esc(text)}</a>`;
  };
}

function ticketLink(id: string | null): string {
  if (id === null) return "";
  return `<a class="tid" href="/t/${encodeURIComponent(id)}" title="${esc(id)}">${esc(id)}</a>`;
}

function line(ctx: Ctx, text: string, max = Number.POSITIVE_INFINITY): string {
  const link = linker(ctx);
  return renderLine(text, (url, label) => link(url, label), max);
}

function markdown(ctx: Ctx, text: string): string {
  const link = linker(ctx);
  return renderMarkdown(text, (url, label) => link(url, label));
}

function codeBlock(text: string): string {
  return `<div class="md code-block"><pre><code>${esc(text)}</code></pre></div>`;
}

function fold(key: string, label: string, commands: string[]): string {
  return `<details class="replace-fold" data-key="${esc(key)}"><summary class="chip-btn">${esc(label)}</summary>${commands.map(codeBlock).join("")}</details>`;
}

function button(
  label: string,
  data: Record<string, string | number>,
  opts: { cls?: string; disabled?: boolean } = {},
): string {
  const attrs = Object.entries(data)
    .map(([k, v]) => ` data-${k}="${esc(v)}"`)
    .join("");
  return `<button type="button" class="${opts.cls ?? ""}"${attrs}${opts.disabled ? " disabled" : ""}>${esc(label)}</button>`;
}

const ICON: Record<string, string> = {
  ok: '<path d="M20 6 9 17l-5-5"/>',
  later: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
  pin: '<path d="M12 17v5"/><path d="M9 10.8V4h6v6.8l3 3.2v2H6v-2z"/>',
  open: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  sync: '<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/>',
  grip: '<circle cx="9" cy="6" r="1.2"/><circle cx="15" cy="6" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="18" r="1.2"/><circle cx="15" cy="18" r="1.2"/>',
  ignore:
    '<path d="m3 3 18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c5 0 9 4.5 10 7a13 13 0 0 1-3 4.2"/><path d="M6.6 6.6A13 13 0 0 0 2 12c1 2.5 5 7 10 7a9.6 9.6 0 0 0 5.4-1.6"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/>',
  merge:
    '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="12" r="2"/><path d="M6 7v10"/><path d="M8 5c5 0 8 2.5 8 7"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
  issue: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="1.5"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  left: '<path d="m15 18-6-6 6-6"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  logo: '<path d="M12 9.4V6.8M14.24 13.31l2.71 1.58M9.76 13.31l-2.71 1.58"/><circle cx="12" cy="12" r="2.6" class="core"/><circle cx="12" cy="5" r="1.8"/><circle cx="18.5" cy="15.8" r="1.8"/><circle cx="5.5" cy="15.8" r="1.8"/>',
  gear: '<path d="M12.2 2h-.4a2 2 0 0 0-2 2v.2a2 2 0 0 1-1 1.7l-.4.3a2 2 0 0 1-2 0l-.2-.1a2 2 0 0 0-2.7.7l-.2.4a2 2 0 0 0 .7 2.7l.2.1a2 2 0 0 1 1 1.7v.5a2 2 0 0 1-1 1.8l-.2.1a2 2 0 0 0-.7 2.7l.2.4a2 2 0 0 0 2.7.7l.2-.1a2 2 0 0 1 2 0l.4.3a2 2 0 0 1 1 1.7v.2a2 2 0 0 0 2 2h.4a2 2 0 0 0 2-2v-.2a2 2 0 0 1 1-1.7l.4-.3a2 2 0 0 1 2 0l.2.1a2 2 0 0 0 2.7-.7l.2-.4a2 2 0 0 0-.7-2.7l-.2-.1a2 2 0 0 1-1-1.7v-.5a2 2 0 0 1 1-1.8l.2-.1a2 2 0 0 0 .7-2.7l-.2-.4a2 2 0 0 0-2.7-.7l-.2.1a2 2 0 0 1-2 0l-.4-.3a2 2 0 0 1-1-1.7V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
};

const LATER_TEXT: Record<Later["act"], Record<string, string>> = {
  "item-snooze": { "1h": "Snooze 1 hour", "4h": "Snooze 4 hours", tomorrow: "Snooze until tomorrow" },
  "wait-pinged": {
    "1h": "Pinged, remind in 1 hour",
    "4h": "Pinged, remind in 4 hours",
    tomorrow: "Pinged, remind tomorrow",
  },
  "draft-later": { "1h": "Send in 1 hour", "4h": "Send in 4 hours", tomorrow: "Send tomorrow" },
  "row-later": { tomorrow: "Move to tomorrow", "7d": "Move a week on" },
};
const LATER_CHOICES: Record<Later["act"], string[]> = {
  "item-snooze": ["1h", "4h", "tomorrow"],
  "wait-pinged": ["1h", "4h", "tomorrow"],
  "draft-later": ["1h", "4h", "tomorrow"],
  "row-later": ["tomorrow", "7d"],
};

function svg(name: string): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[name] ?? ""}</svg>`;
}

function dataAttrs(data: Data): string {
  return Object.entries(data)
    .map(([k, v]) => ` data-${k}="${esc(v)}"`)
    .join("");
}

function iconButton(name: string, label: string, key: string, data: Data | null): string {
  if (data === null)
    return `<button type="button" class="ic ic-${name}" aria-label="${esc(label)}" disabled>${svg(name)}</button>`;
  return `<button type="button" class="ic ic-${name}" title="${esc(label)} · ${key}" aria-label="${esc(label)}"${dataAttrs({ ...data, hotkey: key })}>${svg(name)}</button>`;
}

function menuItem(icon: string, label: string, data: Data, key = ""): string {
  return `<button type="button"${dataAttrs(data)}>${svg(icon)}<span>${esc(label)}</span>${key ? `<span class="key">${esc(key)}</span>` : ""}</button>`;
}

function copyId(token: string): string {
  return menuItem("copy", `Copy id (${token})`, { copy: token, hotkey: "c" }, "c");
}

function moreMenu(key: string, items: string[]): string {
  return `<details class="menu" data-key="${esc(key)}"><summary class="ic ic-more" title="More" aria-label="More">${svg("more")}</summary><div class="menu-pop">${items.join("")}</div></details>`;
}

function rail(n: Need, pinned: boolean, target: string | null, scope: string): string {
  const first =
    n.undo === null
      ? iconButton("ok", n.ok?.label ?? "Done", "e", n.ok?.data ?? null)
      : iconButton("undo", "Undo", "u", n.undo);
  const later = n.later;
  const clock = iconButton(
    "later",
    later === null ? "Later" : (LATER_TEXT[later.act].tomorrow ?? ""),
    "s",
    later === null ? null : { act: later.act, ...later.data, for: "tomorrow" },
  );
  const items = [
    ...(n.pin === false
      ? []
      : [
          menuItem(
            "pin",
            pinned ? "Unpin" : "Pin to top",
            { act: "pin", row: n.key, on: pinned ? "0" : "1", hotkey: "p" },
            "p",
          ),
        ]),
    ...(later === null
      ? []
      : LATER_CHOICES[later.act].map((f) =>
          menuItem("later", LATER_TEXT[later.act][f] ?? f, { act: later.act, ...later.data, for: f }),
        )),
    ...(target === null ? [] : [menuItem("open", "Open", { open: target }, "↵")]),
    ...(n.href !== null && /^https?:/.test(n.href)
      ? [menuItem("link", "Copy link", { copy: n.href, hotkey: "C" }, "C")]
      : []),
    ...(n.id === undefined ? [] : [copyId(n.id.token)]),
    ...(n.drop === undefined ? [] : [menuItem("ignore", "Drop", n.drop)]),
    ...(n.detach === undefined ? [] : [menuItem("ignore", "Detach", { act: "item-detach", ...n.detach })]),
  ];
  return `<span class="rail">${first}${clock}<details class="menu" data-key="menu-${esc(scope + n.key)}"><summary class="ic ic-more" title="More" aria-label="More">${svg("more")}</summary><div class="menu-pop">${items.join("")}</div></details></span>`;
}

function askChips(prompt: string, chips: string[]): string {
  return `<span class="ask">${prompt === "" ? "" : `<span>${prompt}</span>`}${chips.join("")}</span>`;
}

function answerChip(label: string, data: Data, key: string): string {
  return `<button type="button" class="chip-btn ans-${label.toLowerCase()}" title="${esc(label)} · ${key}"${dataAttrs({ ...data, hotkey: key })}>${esc(label)}</button>`;
}

function pill(text: string, tone: Tone): string {
  return `<span class="pill tone-${tone}">${esc(text)}</span>`;
}

function priorityMark(priority: string | null): string {
  const name = (priority ?? "").trim();
  const key = name.toLowerCase();
  const label = name === "" ? ' aria-hidden="true"' : ` title="${esc(name)}" aria-label="${esc(name)} priority"`;
  const cls = `prio tone-${PRIORITY_TONE[key] ?? "grey"}`;
  if (key === "urgent")
    return `<span class="${cls} prio-urgent"${label}><svg viewBox="0 0 16 16"><rect x="1" y="1" width="14" height="14" rx="3.5"/><path d="M8 4.5v4.2M8 11.4v.1"/></svg></span>`;
  const bars = PRIORITY_BARS[key] ?? 0;
  const bar = (n: number, x: number, y: number) =>
    `<rect${n <= bars ? ' class="on"' : ""} x="${x}" y="${y}" width="3" height="${14 - y}" rx="1"/>`;
  return `<span class="${cls}"${label}><svg viewBox="0 0 16 16">${bar(1, 1.5, 9)}${bar(2, 6.5, 5.5)}${bar(3, 11.5, 2)}</svg></span>`;
}

function heading(title: string, label = title): string {
  return `<h2><button type="button" class="fold" data-fold="${esc(title)}" aria-expanded="true">${esc(label)}</button></h2>`;
}

function section(title: string, count: number | null, body: string, cls: string, extra = "", label = title): string {
  const badge = count === null ? "" : `<span class="count">${count}</span>`;
  return `<section class="${cls}"><div class="sec-head">${heading(title, label)}${badge}${extra}</div>${body}</section>`;
}

function empty(): string {
  return `<p class="empty">—</p>`;
}

function prTone(state: string | null): { verb: string; tone: Tone } {
  if (state === null) return { verb: "Linked", tone: "grey" };
  const s = state.toLowerCase();
  if (s.includes("change") || s.includes("fail")) return { verb: "Fix PR", tone: "orange" };
  if (s.includes("approved")) return { verb: "Approved", tone: "green" };
  if (s.includes("comment")) return { verb: "Comments", tone: "teal" };
  if (s.includes("draft")) return { verb: "Draft", tone: "grey" };
  if (s.includes("merged")) return { verb: "Merged", tone: "violet" };
  if (s.includes("closed")) return { verb: "Closed", tone: "grey" };
  return { verb: "In review", tone: "blue" };
}

function itemVerb(i: ItemRow): { verb: string; tone: Tone; rank: number } {
  if (i.kind === "alert") return { verb: "Alert", tone: "red", rank: 0 };
  if (i.kind === "review_request") return { verb: "Review", tone: "violet", rank: 1 };
  if (i.kind === "message" || i.kind === "thread" || i.kind === "mail") return { verb: "Reply", tone: "teal", rank: 2 };
  if (i.kind === "pr") return { ...prTone(i.state), rank: 4 };
  if (i.kind === "issue") return { verb: i.ticket_id === null ? "Unplaced" : "Issue", tone: "blue", rank: 5 };
  return { verb: KIND_NAME[i.kind] ?? i.kind, tone: "grey", rank: 9 };
}

function flat(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function threadText(ctx: Ctx, i: ItemRow): { body?: string; fold?: true } {
  const thread = replies(ctx.db, i.id);
  if (thread.length < 2) return moreText(i);
  const said = thread.map((r) => `**${r.author ?? "someone"}** · ${when(ctx, r.at)}\n\n${r.text}`);
  return { body: said.join("\n\n") };
}

function moreText(i: ItemRow): { body?: string; fold?: true } {
  if (i.body !== null && !flat(i.title ?? "").includes(flat(i.body))) return { body: i.body };
  return i.detail === null ? {} : { fold: true };
}

const TRACKER_NAME: [RegExp, string][] = [
  [/(^|\.)linear\.app$/, "Linear"],
  [/(^|\.)atlassian\.net$/, "Jira"],
  [/(^|\.)github\.com$/, "GitHub"],
];

function trackerName(url: string | null): string {
  const host = URL.parse(url ?? "")?.hostname ?? "";
  return TRACKER_NAME.find(([pattern]) => pattern.test(host))?.[1] ?? "Tracker";
}

function trackerPill(t: Ticket): string {
  const state = t.tracker_state?.trim() ?? "";
  if (state === "" || letters(state) === letters(t.dir ?? "")) return "";
  return pill(`${trackerName(t.tracker_url)}: ${state}`, "violet");
}

function itemTitle(i: ItemRow): string {
  const title = i.title?.trim() ?? "";
  if (title.endsWith(":")) return `${title} ${flat(i.body ?? "").slice(0, 200) || NO_TEXT}`;
  if (title !== "") return title;
  if (!/^https?:/.test(i.ref)) return i.ref;
  return githubRef(i.ref) ?? [NO_TEXT, i.author].filter(Boolean).join(" · ");
}

function withoutTicket(title: string, ticket: string | null): string {
  if (ticket === null || !title.startsWith(ticket)) return title;
  const rest = title.slice(ticket.length).replace(/^[\s:–-]+/, "");
  return rest === "" ? title : rest;
}

function avatar(url: string | null): string {
  if (url === null) return "";
  return `<img class="avatar" src="${esc(url)}" alt="" width="16" height="16" loading="lazy" referrerpolicy="no-referrer">`;
}

function workspace(ctx: Ctx, url: string | null): string | null {
  return ctx.config.slackWorkspaces.length < 2 ? null : workspaceOf(url);
}

type Part = string | { html: string; text: string } | null;

function sourceLine(parts: Part[]): string {
  return parts
    .filter((p) => p !== null && p !== "")
    .map((p) => (typeof p === "string" ? esc(p) : (p as { html: string }).html))
    .join(" · ");
}

function sourceText(parts: Part[]): string {
  return parts
    .map((p) => (p === null || typeof p === "string" ? p : p.text))
    .filter((p) => p !== null && p !== "")
    .join(" · ");
}

function wsFilter(name: string | null): Part {
  if (name === null) return null;
  return {
    html: `<button type="button" class="ws-filter" data-ws-filter="${esc(name)}" title="Show only ${esc(name)} in Slack rows">${esc(name)}</button>`,
    text: name,
  };
}

function needs(ctx: Ctx, tickets: Ticket[]): Need[] {
  const now = nowIso(ctx.now);
  const dayStart = startOfToday(ctx);
  const { from } = span(ctx.config.horizon, ctx.now, ctx.config.timezone);
  const items = all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE (needs_me = 1 OR (kind = 'pr' AND (coalesce(state, '') NOT IN ('merged', 'closed') OR (state = 'merged' AND changed_at >= ?))))
       AND ignored IS NULL AND (closed_at IS NULL OR closed_at >= ?)
       OR ignored = 'item' AND coalesce(state, '') NOT IN ('merged', 'closed', 'done')`,
    from,
    dayStart,
  );
  const waits = all<WaitRow>(
    ctx.db,
    `SELECT * FROM wait WHERE (closed_at IS NULL AND (ping_after <= ? OR pinged_at >= ?)) OR closed_at >= ?`,
    now,
    dayStart,
    dayStart,
  );
  const matches = all<DraftRow>(ctx.db, "SELECT * FROM draft WHERE match_ref IS NOT NULL");
  const unsent = all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE status = 'draft' AND match_ref IS NULL AND internal = 0 ORDER BY id",
  );
  const answered = all<EventRow & { created_at: string }>(
    ctx.db,
    "SELECT * FROM event WHERE kind = 'decision' AND source = 'human' AND created_at >= ?",
    dayStart,
  );
  const cards = sections(ctx);
  const list: Need[] = [];
  const rowKeys = new Set(items.filter((i) => itemOpen(ctx, i) && !queued(i)).flatMap((i) => [i.ref, i.url ?? i.ref]));
  for (const i of items) {
    const section = cards.get(i.source);
    list.push({ ...itemNeed(ctx, i), ...(section === undefined ? {} : { section: sectionId(section) }) });
  }
  for (const d of matches) list.push(matchNeed(ctx, d));
  for (const d of unsent) {
    if (d.item === null || !rowKeys.has(d.item)) list.push(sendNeed(ctx, d));
  }
  for (const w of waits) list.push(waitNeed(ctx, w));
  for (const t of tickets) {
    const page = `/t/${encodeURIComponent(t.id)}`;
    if (asks(t.gate)) {
      list.push({
        key: `gate-${t.id}`,
        rank: 7,
        since: t.updated_at ?? now,
        verb: "Approve?",
        tone: "amber",
        title: `<span class="need-title">${line(ctx, t.gate ?? "")}</span>`,
        fold: true,
        sub: line(ctx, t.title ?? "", 80),
        ask: askChips("", [
          answerChip("Yes", { act: "gate", ticket: t.id, answer: "yes" }, "y"),
          answerChip("No", { act: "gate", ticket: t.id, answer: "no" }, "n"),
        ]),
        ticket: t.id,
        id: { shown: null, token: `gate ${t.id}` },
        href: page,
        dim: null,
        ok: null,
        undo: null,
        later: null,
      });
    }
  }
  for (const e of answered) {
    list.push({
      key: `answered-${e.id}`,
      rank: 7,
      since: e.created_at,
      verb: "Approve?",
      tone: "amber",
      title: `<span class="need-title">${line(ctx, e.text.replace(/^(Yes|No): /, ""))}</span>`,
      sub: "",
      ask: "",
      ticket: e.ticket_id,
      href: e.ticket_id === null ? null : `/t/${encodeURIComponent(e.ticket_id)}`,
      dim: e.text.startsWith("Yes") ? "yes" : "no",
      ok: null,
      undo: e.ticket_id === null ? null : { act: "gate-reopen", ticket: e.ticket_id },
      later: null,
    });
  }
  const pinned = pins(ctx.db);
  const byPin = (a: Need, b: Need) => {
    const pa = pinned.get(a.key);
    const pb = pinned.get(b.key);
    if (pa === pb) return 0;
    if (pa === undefined) return 1;
    if (pb === undefined) return -1;
    return pa < pb ? -1 : 1;
  };
  return list.sort(
    (a, b) => byPin(a, b) || a.rank - b.rank || a.since.localeCompare(b.since) || a.key.localeCompare(b.key),
  );
}

function draftUrl(ctx: Ctx, d: DraftRow): string | null {
  if (d.item === null) return null;
  const item = one<ItemRow>(ctx.db, "SELECT * FROM item WHERE ref = ? OR url = ? ORDER BY id LIMIT 1", d.item, d.item);
  const url = item?.url ?? d.item;
  return /^https?:/.test(url) ? url : null;
}

function sendNeed(ctx: Ctx, d: DraftRow): Need {
  const now = nowIso(ctx.now);
  const later = d.send_at !== null && d.send_at > now;
  const url = draftUrl(ctx, d);
  const noLink =
    url === null ? `<span class="chip tone-grey" title="this draft names no thread or PR">no link</span>` : "";
  const source = [d.channel, d.ticket_id === null ? itemName(d.item) : null];
  const sub = sourceLine(source);
  const more = draftMore(ctx, [d], false);
  const oneLine = d.verdict === null && more.drafts === undefined;
  const title =
    url === null ? `<span class="need-title">${line(ctx, d.label)}</span>` : linker(ctx)(url, d.label, "need-title");
  return {
    key: `send-${draftOwner(d)}-${d.label}`,
    id: { shown: null, token: `${draftOwner(d)}/${d.label}` },
    rank: 2,
    since: d.send_at ?? d.created_at ?? now,
    verb: "Send",
    tone: "teal",
    title: oneLine ? title + noLink : title,
    sub,
    ...(oneLine ? { oneLine: sourceText(source) } : {}),
    body: d.body,
    ...more,
    ask: askChips("", [verdictPill(d), draftButtons(ctx, d, "chip-btn", url), oneLine ? "" : noLink]),
    ticket: d.ticket_id,
    href: url,
    dim: later ? `send ${when(ctx, d.send_at ?? now)}` : null,
    ok: { label: "Sent", data: { act: "sent", ticket: draftOwner(d), label: d.label } },
    undo: null,
    later: { act: "draft-later", data: { ticket: draftOwner(d), label: d.label } },
    drop: { act: "draft-drop", ticket: draftOwner(d), label: d.label },
    stamps: draftStamps(ctx, d),
  };
}

const REVIEW_URL = /#pullrequestreview-\d+$/;

function matchNeed(ctx: Ctx, d: DraftRow): Need {
  const text = line(ctx, d.match_text ?? "");
  const pr = REVIEW_URL.test(d.match_ref ?? "") ? githubRef(d.item) : null;
  const where = d.channel ? ` in ${d.channel}` : "";
  const proposal = {
    act: "match",
    ticket: draftOwner(d),
    label: d.label,
    text: d.match_text ?? "",
    ref: d.match_ref ?? "",
  };
  return {
    key: `match-${draftOwner(d)}-${d.label}`,
    id: { shown: null, token: `${draftOwner(d)}/${d.label}` },
    rank: 3,
    since: d.posted_at ?? nowIso(ctx.now),
    verb: pr === null ? "Sent?" : "Reviewed?",
    tone: pr === null ? "blue" : "violet",
    title: pr === null ? `<span class="need-title">“${text}”</span>` : linker(ctx)(d.match_ref, pr, "need-title"),
    fold: true,
    sub: pr === null ? "" : `“${text}”`,
    ...(pr === null ? { oneLine: "" } : {}),
    ask: askChips(`Your draft ${line(ctx, d.label)}${esc(where)}?${verdictClash(d)}`, [
      answerChip("Yes", { ...proposal, answer: "yes" }, "y"),
      answerChip("No", { ...proposal, answer: "no" }, "n"),
    ]),
    ticket: d.ticket_id,
    href: d.match_ref,
    dim: null,
    ok: null,
    undo: null,
    later: null,
  };
}

function itemOpen(ctx: Ctx, i: ItemRow): boolean {
  return i.ignored === null && i.closed_at === null && (i.snoozed_until === null || i.snoozed_until <= nowIso(ctx.now));
}

function itemUndo(i: ItemRow): string {
  if (i.ignored !== null) return "item-unignore";
  return i.closed_at !== null && i.closed_at === i.ask_at ? "item-unanswer" : "item-reopen";
}

function itemNeed(ctx: Ctx, i: ItemRow): Need {
  const now = nowIso(ctx.now);
  const v = itemVerb(i);
  const snoozed = i.snoozed_until !== null && i.snoozed_until > now;
  const dim =
    i.ignored !== null
      ? "dropped"
      : i.closed_at !== null
        ? "done"
        : snoozed
          ? `until ${when(ctx, i.snoozed_until ?? now)}`
          : queued(i)
            ? "Yes · queued"
            : null;
  const folded = i.kind === "alert" ? folds(ctx.db, i) : null;
  const url = folded?.url ?? i.url ?? (/^https?:/.test(i.ref) ? i.ref : null);
  const drafts = itemDrafts(ctx, i, dim === null);
  const ws = i.source === "slack" ? workspace(ctx, url) : null;
  const source = [
    githubRef(url) ?? i.source,
    folded === null ? null : `×${folded.count}, last ${when(ctx, folded.last)}`,
    wsFilter(ws),
    i.author,
    i.state,
    i.detail,
  ];
  const plain = drafts.every((d) => d.verdict === null && draftComments(ctx, d).length === 0);
  const oneLine = plain && (i.ask === null ? 0 : 1) + drafts.length === 1;
  return {
    key: `item-${i.id}`,
    id: { shown: `#${i.id}`, token: `item ${i.id}` },
    rank: v.rank,
    since: i.first_seen,
    verb: v.verb,
    tone: v.tone,
    title: (oneLine ? avatar(i.avatar) : "") + linker(ctx)(url, withoutTicket(itemTitle(i), i.ticket_id), "need-title"),
    sub: avatar(i.avatar) + sourceLine(source),
    ...(oneLine ? { oneLine: sourceText([...source, ...drafts.map((d) => `draft ${d.label}`)]) } : {}),
    ...threadText(ctx, i),
    ...draftMore(ctx, drafts, true),
    ask: itemAsk(ctx, i) + draftChips(ctx, drafts, url, !oneLine),
    ticket: i.ticket_id,
    href: url,
    dim,
    ok: { label: "Done", data: { act: "item-done", id: i.id } },
    undo: dim === null ? null : { act: itemUndo(i), id: i.id },
    later: dim === null ? { act: "item-snooze", data: { id: i.id } } : null,
    ...(i.ignored === null ? { drop: { act: "item-ignore", id: i.id } } : {}),
    stamps: stamps(ctx, [
      ["seen", i.first_seen],
      [i.ignored !== null ? "dropped" : "done", i.closed_at],
    ]),
    ...(i.needs_me === 0 ? { fyi: true } : {}),
    ...(ws === null ? {} : { ws }),
  };
}

function waitNeed(ctx: Ctx, w: WaitRow): Need {
  const now = nowIso(ctx.now);
  const closed = w.closed_at !== null;
  const pinged = !closed && w.ping_after !== null && w.ping_after > now;
  const ws = workspace(ctx, w.url);
  return {
    key: `wait-${w.id}`,
    id: { shown: `wait ${w.id}`, token: `wait ${w.id}` },
    rank: 6,
    since: w.asked_at,
    verb: "Ping",
    tone: "orange",
    title: linker(ctx)(w.url, w.who, "need-title"),
    sub: sourceLine([wsFilter(ws), pinged ? `next ${when(ctx, w.ping_after ?? now)}` : "no reply yet"]),
    ask: "",
    ticket: w.ticket_id,
    href: w.url,
    dim: closed ? (w.dropped_at === null ? "answered" : "dropped") : pinged ? "pinged" : null,
    ok: { label: "Answered", data: { act: "wait-close", id: w.id } },
    undo: closed ? { act: "wait-reopen", id: w.id } : null,
    later: closed ? null : { act: "wait-pinged", data: { id: w.id } },
    ...(closed ? {} : { drop: { act: "wait-drop", id: w.id } }),
    stamps: stamps(ctx, [
      ["asked", w.asked_at],
      ["pinged", w.pinged_at],
      [w.dropped_at === null ? "answered" : "dropped", w.closed_at],
    ]),
    ...(ws === null ? {} : { ws }),
  };
}

function needRow(ctx: Ctx, n: Need, pinned: boolean, showVerb: boolean | "inline" = true, scope = ""): string {
  const target = n.href === null ? null : appHref(ctx, n.href).href;
  const href = target === null ? "" : ` data-href="${esc(target)}"`;
  const oneLine = n.oneLine !== undefined;
  const dimLabel = n.dim === null ? "" : `<span class="dim-label">${esc(n.dim)}</span>`;
  const finished = n.dim !== null && ["done", "answered", "dropped", "yes", "no"].includes(n.dim);
  const pin = pinned ? `<span class="pinmark" title="Pinned">${svg("pin")}</span>` : "";
  const cls = `need tone-${n.tone}${oneLine ? " one-line" : ""}${n.dim === null ? "" : " is-dim"}${finished ? " is-done" : ""}${pinned ? " pinned" : ""}`;
  const panel =
    n.panel === undefined ? "" : ` data-tab-panel="${n.panel}"${n.panel.split(" ").includes("open") ? "" : " hidden"}`;
  const folds = n.fold === true || n.body !== undefined || n.drafts !== undefined;
  const fold = folds ? ` data-fold-key="nfold-${esc(scope + n.key)}"` : "";
  const caret = folds
    ? `<button type="button" class="n-caret" data-fold-toggle aria-expanded="false" title="Show more · space" aria-label="Show more">${svg("down")}</button>`
    : `<span class="n-caret"></span>`;
  const verb = showVerb === "inline" ? `<span class="verb verb-inline">${esc(n.verb)}</span>` : "";
  const hover = n.oneLine ? ` title="${esc(n.oneLine)}"` : "";
  const shownStamps = n.showStamps === true ? stampSpan(n.stamps ?? "") : "";
  const subText = [dimLabel, n.sub, shownStamps].filter((part) => part !== "").join(" · ");
  const subBody = n.id?.shown
    ? `<span class="sub-text">${subText}</span><span class="row-id">${esc(n.id.shown)}</span>`
    : subText;
  const sub = oneLine ? "" : `<span class="need-sub">${subBody}</span>`;
  const main = `<span class="need-main"${hover}><span class="need-line">${pin}${verb}${n.title}${oneLine ? dimLabel + shownStamps : ""}</span>${sub}</span>`;
  const ask = n.ask === "" ? "" : `<div class="n-ask">${n.ask}</div>`;
  const body = n.body === undefined ? "" : `<div class="n-body md">${markdown(ctx, n.body)}</div>`;
  const more = folds && body + (n.drafts ?? "") !== "" ? `<div class="n-more">${body}${n.drafts ?? ""}</div>` : "";
  const ws = n.ws === undefined ? "" : ` data-ws="${esc(n.ws)}"`;
  return `<li class="${cls}" data-key="${esc(scope + n.key)}"${href}${panel}${fold}${ws}>
${caret}
${showVerb === true ? `<span class="verb">${esc(n.verb)}</span>` : ""}
${main}
<span class="need-ticket">${ticketLink(n.ticket)}</span>
<span class="need-age"${n.stamps ? ` title="${esc(n.stamps)}"` : ""}>${esc(ago(ctx, n.since))}</span>
${rail(n, pinned, target, scope)}
${ask}${more}
</li>`;
}

type Group = { key: string; label: string; tone: Tone; verbs: string[] };

const GROUPS: Group[] = [
  { key: "alerts", label: "Alerts", tone: "red", verbs: ["Alert"] },
  { key: "review", label: "Review", tone: "violet", verbs: ["Review", "Reviewed?"] },
  { key: "reply", label: "Reply", tone: "teal", verbs: ["Reply", "Send", "Sent?"] },
  {
    key: "prs",
    label: "My PRs",
    tone: "orange",
    verbs: ["Fix PR", "Approved", "Comments", "In review", "Draft", "Merged", "Closed", "Linked"],
  },
  { key: "unplaced", label: "Unplaced", tone: "blue", verbs: ["Unplaced"] },
  { key: "waiting", label: "Waiting on", tone: "orange", verbs: ["Ping"] },
  { key: "decide", label: "Decide", tone: "amber", verbs: ["Approve?"] },
];
const ON_PLATE = new Set(["alerts", "review", "reply", "unplaced", "decide"]);
const PINNED_GROUP: Group = { key: "pinned", label: "Pinned", tone: "violet", verbs: [] };
const OTHER_GROUP: Group = { key: "other", label: "Other", tone: "grey", verbs: [] };

const PR_TABS: Record<string, string> = {
  "Fix PR": "fix",
  "In review": "review",
  Comments: "review",
  Draft: "draft",
  Merged: "",
  Closed: "",
  Linked: "",
};
const PR_TAB_LABEL: Record<string, string> = { open: "Approved", fix: "Fix PR", review: "In review", draft: "Draft" };

function needPanel(n: Need, prs: boolean): string | undefined {
  if (n.dim !== null) return undefined;
  const tab = PR_TABS[n.verb];
  if (tab === "") return "all";
  if (tab !== undefined) return `${tab} all`;
  return prs ? "open all" : undefined;
}

function needTabs(g: Group, rows: Need[]): Tab[] {
  const active = rows.filter((n) => n.dim === null);
  const tabOf = (n: Need) => PR_TABS[n.verb] ?? "open";
  const names = g.key === "prs" ? Object.keys(PR_TAB_LABEL) : ["open"];
  const tabs = names.map((name) => ({
    name,
    label: g.key === "prs" ? (PR_TAB_LABEL[name] ?? name) : "Open",
    count: active.filter((n) => tabOf(n) === name).length,
  }));
  return [...tabs, { name: "all", label: "All", count: rows.length }];
}

const ACK_ALL_GROUPS = ["alerts", "review", "reply"];

function ackAll(g: Group, rows: Need[]): string {
  if (!ACK_ALL_GROUPS.includes(g.key)) return "";
  const ids = rows.filter((n) => n.dim === null && n.ok?.data.act === "item-done").map((n) => String(n.ok?.data.id));
  const [first, ...more] = ids;
  const data =
    first === undefined
      ? null
      : { act: "item-done", id: first, ...(more.length === 0 ? {} : { more: more.join(",") }) };
  const label = `Ack all ${esc(g.label)}`;
  const attrs = data === null ? " disabled" : dataAttrs(data);
  return `<button type="button" class="ic ic-ok ack-all" title="${label}" aria-label="${label}"${attrs}>${svg("ok")}</button>`;
}

function needsCard(ctx: Ctx, g: Group, rows: Need[], pinned: Set<string>): string {
  const tabs = needTabs(g, rows);
  const prs = g.key === "prs";
  const list = (prs ? rows.toSorted((a, b) => b.since.localeCompare(a.since) || b.key.localeCompare(a.key)) : rows)
    .map((n) => {
      const panel = needPanel(n, prs);
      return needRow(
        ctx,
        { ...n, ...(panel === undefined ? {} : { panel }) },
        pinned.has(n.key),
        prs ? "inline" : false,
      );
    })
    .join("");
  return `<section class="ncard tone-${g.tone}"><details class="ngroup" data-key="group-${g.key}" data-group="${g.key}" open><summary><span class="g-label">${esc(g.label)}</span>${tabBar(`needs-${g.key}`, tabs)}${ackAll(g, rows)}</summary><ul class="rows needs-list">${list}</ul></details></section>`;
}

function needsYou(n: Need): boolean {
  return n.dim === null && n.fyi !== true;
}

function sectionGroups(ctx: Ctx): Group[] {
  const byId = new Map<string, Group>();
  for (const title of sections(ctx).values()) {
    const key = sectionId(title);
    if (!byId.has(key)) byId.set(key, { key, label: title, tone: "grey", verbs: [] });
  }
  return [...byId.values()];
}

function groupFor(n: Need, extra: Group[]): Group {
  if (n.section !== undefined) {
    const own = extra.find((g) => g.key === n.section);
    if (own !== undefined) return own;
  }
  return GROUPS.find((g) => g.verbs.includes(n.verb)) ?? OTHER_GROUP;
}

function needsCards(ctx: Ctx, list: Need[], extra: Group[]): Record<string, string> {
  const pinned = new Set(pins(ctx.db).keys());
  const groupOf = (n: Need) => (pinned.has(n.key) ? PINNED_GROUP : groupFor(n, extra));
  const cards: Record<string, string> = {};
  for (const g of [PINNED_GROUP, ...GROUPS, ...extra, OTHER_GROUP]) {
    if (ON_PLATE.has(g.key)) continue;
    const rows = list.filter((n) => groupOf(n) === g);
    cards[g.key] = rows.length === 0 ? "" : needsCard(ctx, g, rows, pinned);
  }
  return cards;
}

function needCounts(list: Need[]): Map<string, Need[]> {
  const byTicket = new Map<string, Need[]>();
  for (const n of list) {
    if (!needsYou(n) || n.ticket === null) continue;
    byTicket.set(n.ticket, [...(byTicket.get(n.ticket) ?? []), n]);
  }
  return byTicket;
}

const BLOCK_NAME: Record<string, string> = {
  overview: "Overview",
  pinned: "Pinned",
  prs: "My PRs",
  waiting: "Waiting on",
  other: "Other",
  tickets: "Tickets",
  activity: "Activity",
};

type Col = keyof Layout;

const COL_MOVE: Record<Col, string> = {
  top: "Move to top row",
  left: "Move to left column",
  right: "Move to right column",
};

function block(id: string, name: string, html: string, col: Col, hidden: string[]): string {
  if (html === "" || hidden.includes(id)) return `<div class="block" data-block="${id}" id="b-${id}" hidden></div>`;
  const move = (dir: string, label: string) => `<button type="button" data-move="${dir}">${esc(label)}</button>`;
  const others = (Object.keys(COL_MOVE) as Col[]).filter((c) => c !== col).map((c) => move(c, COL_MOVE[c]));
  const hide = `<button type="button" data-config="hiddenBlocks" data-value="${esc(JSON.stringify([...hidden, id]))}">Hide</button>`;
  const grip = `<details class="menu grip-menu" data-key="grip-${id}"><summary class="grip" draggable="true" title="Drag to move" aria-label="Move ${esc(name)}">${svg("grip")}</summary><div class="menu-pop">${move("up", "Move up")}${move("down", "Move down")}${others.join("")}${hide}</div></details>`;
  return `<div class="block" data-block="${id}" id="b-${id}">${grip}${html}</div>`;
}

function columns(layout: Layout, extra: string[]): Record<Col, string[]> {
  const known = [...BLOCKS, ...extra];
  const placed = new Set<string>();
  const take = (ids: string[] | undefined) =>
    (ids ?? [])
      .map((id) => (id === "today" ? "activity" : id))
      .filter((id) => {
        if (!known.includes(id) || placed.has(id)) return false;
        placed.add(id);
        return true;
      });
  const cols: Record<Col, string[]> = { top: take(layout.top), left: take(layout.left), right: take(layout.right) };
  for (const id of known) {
    if (placed.has(id)) continue;
    const home =
      (Object.keys(cols) as Col[]).find((c) => DEFAULT_LAYOUT[c].includes(id)) ??
      (extra.includes(id) ? "right" : "left");
    cols[home].push(id);
  }
  return cols;
}

function progressView(style: string, done: number, total: number, big: boolean): string {
  const pct = percent(done, total);
  const complete = total > 0 && done === total;
  const graphic =
    style === "bar"
      ? bar(pct)
      : style === "half"
        ? big
          ? half(pct, 112, 10, complete)
          : half(pct, 30, 4, complete)
        : big
          ? ring(pct, 56, 6, complete)
          : ring(pct, 20, 3.5, complete);
  const text =
    total === 0
      ? `<span class="frac">–</span>`
      : `<span class="pct">${pct}%</span><span class="frac">${done}/${total}</span>`;
  return `<span class="t-progress style-${esc(style)}${big ? " big" : ""}${complete ? " complete" : ""}">${graphic}<span class="p-text">${text}</span></span>`;
}

function delta(now: number, before: number): string {
  if (before === 0 || now === before) return "";
  const change = Math.round(((now - before) / before) * 100);
  const up = change > 0;
  return `<span class="delta ${up ? "up" : "down"}" title="vs previous ${before}">${up ? "↑" : "↓"} ${Math.abs(change)}%</span>`;
}

function rangeControl(c: Config): string {
  return segmented(
    "horizon",
    c.horizon,
    [
      ["7d", "7d"],
      ["14d", "14d"],
      ["30d", "30d"],
      ["week", "Week"],
      ["month", "Month"],
      ["all", "All"],
    ],
    "compact",
  );
}

const NEED_TONE: Record<string, string> = {
  alerts: "red",
  ship: "green",
  fixpr: "orange",
  unplaced: "blue",
  review: "violet",
  reply: "teal",
  due: "green",
  decide: "amber",
};

function needsTile(ctx: Ctx, list: Need[], extra: Group[]): string {
  const p = buildPlate(ctx, { agent: null });
  const rows = p.rows.filter((r) => NEED_GROUPS.includes(r.group));
  const sectionOf = new Map(list.flatMap((n) => (n.section === undefined ? [] : [[n.key, n.section] as const])));
  const fresh = rows.filter((r) => r.since >= startOfToday(ctx)).length;
  const slices: Slice[] = [
    ...PLATE_GROUPS.filter((g) => NEED_GROUPS.includes(g.key)).map((g) => ({
      label: g.label,
      value: rows.filter((r) => r.group === g.key && !sectionOf.has(r.key)).length,
      tone: NEED_TONE[g.key] ?? "grey",
      href: "#b-activity",
    })),
    ...extra.map((g) => ({
      label: g.label,
      value: rows.filter((r) => sectionOf.get(r.key) === g.key).length,
      tone: g.tone,
      href: `#b-${g.key}`,
    })),
  ];
  const oldest = rows.toSorted((a, b) => a.since.localeCompare(b.since))[0];
  const note =
    oldest === undefined
      ? ""
      : `<a class="tile-note" href="${esc(oldest.ticket === null ? "#b-activity" : `/t/${encodeURIComponent(oldest.ticket)}`)}">oldest ${esc(ago(ctx, oldest.since))} · ${esc(cut(oldest.text, 80))}</a>`;
  return `<div class="tile"><div class="tile-head"><span class="tile-title">Needs you</span>${fresh > 0 ? `<span class="delta new">+${fresh} today</span>` : ""}</div><div class="hero">${p.need}</div>${stack(slices)}${legend(slices)}${note}</div>`;
}

function periodDays(ctx: Ctx): { first: string; last: string; before: { first: string; last: string } | null } {
  const c = ctx.config;
  const last = today(ctx.now, c.timezone);
  const period = span(c.horizon, ctx.now, c.timezone);
  const first = period.first ?? firstHandled(ctx, last);
  const local = (iso: string) => today(new Date(iso), c.timezone);
  const before =
    period.previous === null
      ? null
      : { first: local(period.previous.from), last: shiftDate(local(period.previous.to), -1) };
  return { first, last, before };
}

function flowTile(ctx: Ctx, first: string, last: string): string {
  const points = flow(ctx, first, last);
  const got = points.reduce((n, p) => n + p.in, 0);
  const gone = points.reduce((n, p) => n + p.out, 0);
  const pairs = points.map((p) => ({ label: p.label, a: p.in, b: p.out }));
  const key = `<ul class="legend"><li><i class="tone-orange"></i><span>In</span><b>${got}</b></li><li><i class="tone-green"></i><span>Out</span><b>${gone}</b></li></ul>`;
  return `<div class="tile"><div class="tile-head"><span class="tile-title">In / out</span></div>${key}${lines(pairs, ["in", "out"])}</div>`;
}

function stuckTile(ctx: Ctx): string {
  const rows = stuck(ctx);
  const total = rows.reduce((n, r) => n + r.n, 0);
  const items = rows
    .map((r) => {
      const body = `<span class="stuck-label">${esc(r.label)}</span><b>${r.n}</b>`;
      const tip = r.names.length === 0 ? "" : ` title="${esc(r.names.join("\n"))}"`;
      return r.n === 0 || r.href === null
        ? `<li class="${r.n === 0 ? "is-zero" : ""}"${tip}>${body}</li>`
        : `<li${tip}><a href="${esc(r.href)}">${body}</a></li>`;
    })
    .join("");
  return `<div class="tile"><div class="tile-head"><span class="tile-title">Stuck</span></div><div class="hero${total === 0 ? " is-clear" : ""}">${total}</div><ul class="stuck-list">${items}</ul></div>`;
}

function handledTile(ctx: Ctx, first: string, last: string, before: { first: string; last: string } | null): string {
  const buckets = handled(ctx, first, last);
  const totals = HANDLED.map((k) => ({ ...k, n: buckets.reduce((n, b) => n + (b.counts[k.key] ?? 0), 0) }));
  const total = totals.reduce((n, k) => n + k.n, 0);
  const previous = before === null ? 0 : handledCount(ctx, before.first, before.last);
  const cols = buckets.map((b) => ({
    label: b.label,
    parts: HANDLED.map((k) => ({ label: k.label, tone: k.tone, n: b.counts[k.key] ?? 0 })),
  }));
  const slices: Slice[] = totals.toReversed().map((k) => ({ label: k.label, value: k.n, tone: k.tone }));
  return `<div class="tile"><div class="tile-head"><span class="tile-title">Handled</span>${delta(total, previous)}</div><div class="hero">${total}</div>${legend(slices)}${bars(cols)}</div>`;
}

function overviewSection(ctx: Ctx, list: Need[], extra: Group[]): string {
  const { first, last, before } = periodDays(ctx);
  const tiles =
    needsTile(ctx, list, extra) + flowTile(ctx, first, last) + stuckTile(ctx) + handledTile(ctx, first, last, before);
  return `<section class="overview"><div class="sec-head">${heading("Overview")}${rangeControl(ctx.config)}</div><div class="tiles">${tiles}</div></section>`;
}

function prChip(ctx: Ctx, i: ItemRow): string {
  const ref = githubRef(i.url);
  const label = ref ? `#${ref.split("#")[1]}` : "PR";
  return linker(ctx)(i.url, label, `chip tone-${prTone(i.state).tone}`, i.state ? `${label} ${i.state}` : "");
}

function prChips(ctx: Ctx, ticketId: string, prs: ItemRow[]): string {
  const shown = prs
    .slice(0, MAX_PR_CHIPS)
    .map((i) => prChip(ctx, i))
    .join("");
  const rest = prs.slice(MAX_PR_CHIPS);
  if (rest.length === 0) return shown;
  return `${shown}<details class="menu chip-more" data-key="prs-${esc(ticketId)}"><summary class="chip" title="${rest.length} more PRs">+${rest.length}</summary><div class="menu-pop chip-pop">${rest.map((i) => prChip(ctx, i)).join("")}</div></details>`;
}

function doneDay(ctx: Ctx, iso: string): string {
  const day = today(new Date(iso), ctx.config.timezone);
  const now = today(ctx.now, ctx.config.timezone);
  if (day === now) return "today";
  if (day === sinceDate("yesterday", ctx.now, ctx.config.timezone)) return "yesterday";
  return day.slice(5);
}

function needPill(list: Need[]): string {
  if (list.length === 0) return "";
  const kinds = [...new Set(list.map((n) => n.verb))].join(", ");
  return `<span class="pill tone-red need-pill" title="${esc(kinds)}">${list.length} need${list.length === 1 ? "s" : ""} you</span>`;
}

function ticketRow(ctx: Ctx, t: Ticket, done = false, needing: Need[] = [], place?: number): string {
  const p = progress(ctx.db, t.id);
  const items = all<ItemRow>(ctx.db, "SELECT * FROM item WHERE ticket_id = ? AND closed_at IS NULL ORDER BY id", t.id);
  const waiting =
    one<{ n: number }>(ctx.db, "SELECT count(*) AS n FROM wait WHERE ticket_id = ? AND closed_at IS NULL", t.id)?.n ??
    0;
  const threads = items.filter((i) => i.kind === "thread" && !itemFinished(i)).length;
  const chips = [
    prChips(
      ctx,
      t.id,
      items.filter((i) => i.kind === "pr"),
    ),
    threads > 0 ? `<span class="chip tone-teal">Slack ${threads}</span>` : "",
    waiting > 0 ? `<span class="chip tone-orange">waiting ${waiting}</span>` : "",
    asks(t.gate) ? `<span class="chip tone-amber">approve?</span>` : "",
  ].join("");
  const next = done
    ? `done ${doneDay(ctx, t.updated_at ?? nowIso(ctx.now))}`
    : p.doing.length > 0
      ? `${p.doing.map((s) => s.n).join(", ")}: ${p.doing[0]?.title ?? ""}`
      : (nextUp(ctx, t)?.text ?? "");
  const drag = done
    ? ""
    : ` draggable="true" data-dir="${esc(t.dir ?? "")}"${place === undefined ? "" : ` data-place="${place}"`}`;
  return `<li class="ticket${done ? " is-closed" : ""}" data-key="t-${esc(t.id)}" data-id="${esc(t.id)}" data-href="/t/${encodeURIComponent(t.id)}"${drag}>
<div class="t-top">${priorityMark(t.tracker_priority)}${ticketLink(t.id)}<span class="t-title">${line(ctx, t.title ?? "")}</span>${needPill(needing)}${pill(DIR_LABEL[t.dir ?? ""] ?? t.dir ?? "", DIR_TONE[t.dir ?? ""] ?? "grey")}</div>
<div class="t-meta">${progressView(ctx.config.progressStyle, p.done, p.total, false)}<span class="t-next">${line(ctx, next || "–", 160)}</span><span class="chips">${chips}</span></div>
</li>`;
}

type Tab = { name: string; label: string; count: number };

function tabBar(group: string, tabs: Tab[], first = tabs[0]?.name, off: string[] = []): string {
  const buttons = tabs.map((t) => {
    const on = t.name === first;
    const disabled = off.includes(t.name) ? " disabled" : "";
    return `<button type="button" role="tab" class="tab${on ? " on" : ""}" data-tab="${esc(t.name)}" aria-selected="${on}"${disabled}>${esc(t.label)} <b>${t.count}</b></button>`;
  });
  return `<span class="tabs" role="tablist" data-tabs="${group}">${buttons.join("")}</span>`;
}

function openDrafts(drafts: DraftRow[]): number {
  return drafts.filter((d) => d.status === "draft").length;
}

function openTabs(group: string, open: number, total: number): string {
  return tabBar(group, [
    { name: "open", label: "Open", count: open },
    { name: "all", label: "All", count: total },
  ]);
}

function openRows(open: number): string {
  return open === 0 ? `<li class="empty" data-tab-panel="open">—</li>` : "";
}

function draftTabs(drafts: DraftRow[]): string {
  return openTabs("drafts", openDrafts(drafts), drafts.length);
}

function draftButtons(ctx: Ctx, d: DraftRow, cls = "", open: string | null = null): string {
  const which = { ticket: draftOwner(d), label: d.label };
  const mark =
    d.status === "draft"
      ? button("Sent", { act: "sent", ...which }, { cls: `${cls} primary`.trim(), disabled: d.match_ref !== null })
      : d.status === "dropped"
        ? ""
        : button("Not sent", { act: "draft-unsent", ...which }, { cls });
  const copyOpen =
    open === null || d.status !== "draft"
      ? ""
      : button("Copy & open", { copy: d.body, open: appHref(ctx, open).href }, { cls });
  return `${button("Copy", { copy: d.sent_text ?? d.body }, { cls })}${copyOpen}${mark}`;
}

const VERDICT: Record<string, { word: string; tone: Tone }> = {
  approve: { word: "approve", tone: "green" },
  request_changes: { word: "request changes", tone: "orange" },
  comment: { word: "comment", tone: "blue" },
};

function verdictClash(d: DraftRow): string {
  if (d.verdict === null || d.match_verdict === null || d.verdict === d.match_verdict) return "";
  return ` ${esc(`Draft says ${verdictWord(d.verdict)}, GitHub says ${verdictWord(d.match_verdict)}`)}`;
}

function verdictWord(verdict: string | null): string {
  return verdict === null ? "" : (VERDICT[verdict]?.word ?? verdict);
}

function verdictPill(d: DraftRow): string {
  const v = d.verdict === null ? undefined : VERDICT[d.verdict];
  return v === undefined ? "" : pill(v.word, v.tone);
}

function draftComments(ctx: Ctx, d: DraftRow): CommentRow[] {
  return all<CommentRow>(ctx.db, "SELECT * FROM draft_comment WHERE draft_id = ? ORDER BY pos", d.id);
}

function commentList(ctx: Ctx, comments: CommentRow[]): string {
  if (comments.length === 0) return "";
  const rows = comments.map(
    (c) =>
      `<li><code class="d-path" title="${esc(c.path)}:${c.line}"><bdi dir="ltr">${esc(c.path)}:${c.line}</bdi></code><div class="d-cbody md">${markdown(ctx, c.body)}</div>${button("Copy", { copy: c.body }, { cls: "chip-btn" })}</li>`,
  );
  return `<ul class="d-comments">${rows.join("")}</ul>`;
}

function ticketDraftKey(d: DraftRow): string {
  return d.ticket_id === null ? `${d.item}-${d.label}` : d.label;
}

function itemName(item: string | null): string | null {
  return githubRef(item) ?? item;
}

function itemLink(ctx: Ctx, item: string | null): string {
  if (item === null) return "";
  const name = itemName(item) ?? item;
  return /^https?:/.test(item) ? linker(ctx)(item, name, "d-item") : `<span class="d-item">${esc(name)}</span>`;
}

function itemDrafts(ctx: Ctx, i: ItemRow, open: boolean): DraftRow[] {
  return all<DraftRow>(
    ctx.db,
    `SELECT * FROM draft WHERE item IN (?, ?) AND internal = 0 AND sent_text IS NULL AND status != 'dropped' AND (status != 'draft' OR ?) ORDER BY id`,
    i.ref,
    i.url ?? i.ref,
    open ? 1 : 0,
  );
}

function itemAsk(ctx: Ctx, i: ItemRow): string {
  if (i.ask === null) return "";
  if (i.ask_answer !== null) return askChips(`${line(ctx, i.ask)} ${i.ask_answer === "yes" ? "Yes" : "No"}`, []);
  return askChips(line(ctx, i.ask), [
    answerChip("Yes", { act: "item-answer", id: i.id, answer: "yes" }, "y"),
    answerChip("No", { act: "item-answer", id: i.id, answer: "no" }, "n"),
  ]);
}

function draftMore(ctx: Ctx, drafts: DraftRow[], withBody: boolean): { drafts?: string } {
  const html = drafts
    .map(
      (d) =>
        `${withBody ? `<div class="n-body n-draft md">${markdown(ctx, d.sent_text ?? d.body)}</div>` : ""}${commentList(ctx, draftComments(ctx, d))}`,
    )
    .join("");
  return html === "" ? {} : { drafts: html };
}

function draftChips(ctx: Ctx, drafts: DraftRow[], open: string | null, labels: boolean): string {
  if (drafts.length === 0) return "";
  return drafts
    .map((d) =>
      askChips("", [
        labels
          ? `<a class="chip tone-${d.status === "draft" ? "teal" : "grey"}" href="${esc(draftHref(d))}" title="draft">${line(ctx, d.label, 40)}</a>`
          : "",
        verdictPill(d),
        draftButtons(ctx, d, "chip-btn", open),
      ]),
    )
    .join("");
}

function draftPanel(d: DraftRow): string {
  return d.status === "draft" ? ` data-tab-panel="open all"` : ` data-tab-panel="all" hidden`;
}

function rowList(rows: string[], open: number): string {
  return rows.length === 0 ? empty() : `<ul class="rows">${rows.join("")}${openRows(open)}</ul>`;
}

function draftStamps(ctx: Ctx, d: DraftRow): string {
  return stamps(ctx, [
    ["added", d.created_at],
    ["sent", d.posted_at],
    ["dropped", d.dropped_at],
  ]);
}

const DRAFT_TONE: Record<string, Tone> = { draft: "blue", dropped: "grey" };

function draftEnd(d: DraftRow): string[] {
  const draft = { ticket: draftOwner(d), label: d.label };
  const remove = menuItem("trash", "Remove", {
    act: "draft-remove",
    ...draft,
    confirm: `Remove draft "${d.label}"?`,
  });
  if (d.status === "draft") return [menuItem("ignore", "Drop", { act: "draft-drop", ...draft }), remove];
  if (d.status === "dropped") return [menuItem("undo", "Restore", { act: "draft-restore", ...draft }), remove];
  return [];
}

function draftRow(ctx: Ctx, d: DraftRow): string {
  return `<li class="draft${d.status === "dropped" ? " is-dropped" : ""}" data-key="td-${esc(ticketDraftKey(d))}"${draftPanel(d)}><div class="d-head">${itemLink(ctx, d.item)}<span class="d-label">${line(ctx, d.label)}</span>${verdictPill(d)}${pill(d.status, DRAFT_TONE[d.status] ?? "green")}${d.channel ? pill(d.channel, "teal") : ""}${stampSpan(draftStamps(ctx, d))}<span class="d-actions">${draftButtons(ctx, d, "", draftUrl(ctx, d))}${moreMenu(
    `menu-td-${ticketDraftKey(d)}`,
    [
      copyId(`${draftOwner(d)}/${d.label}`),
      menuItem("edit", "Rename", {
        act: "draft-rename",
        ticket: draftOwner(d),
        label: d.label,
        ask: "Label",
        "ask-value": d.label,
      }),
      ...draftEnd(d),
    ],
  )}</span></div><div class="d-body md">${markdown(ctx, d.sent_text ?? d.body)}</div>${commentList(ctx, draftComments(ctx, d))}</li>`;
}

function draftList(drafts: DraftRow[], rows: string[]): string {
  return rowList(rows, openDrafts(drafts));
}

type TicketTab = { name: string; label: string; tickets: Ticket[] };

function ticketGroup(g: TicketGroup<Ticket>, row: (t: Ticket) => string, needing: Map<string, Need[]>): string {
  const need = needPill(g.tickets.flatMap((t) => needing.get(t.id) ?? []));
  return `<details class="tgroup" data-group="${esc(g.name)}" open><summary><span class="g-label">${esc(g.name)}</span><span class="count">${g.tickets.length}</span>${need}</summary><ul class="rows ticket-list">${g.tickets.map(row).join("")}</ul></details>`;
}

function ticketList(ctx: Ctx, tab: TicketTab, on: boolean, needing: Map<string, Need[]>, grouped: boolean): string {
  const done = tab.name === "done";
  const hidden = on ? "" : " hidden";
  const places = new Map(tab.tickets.map((t, i) => [t.id, i + 1]));
  const row = (t: Ticket) => ticketRow(ctx, t, done, needing.get(t.id) ?? [], places.get(t.id));
  if (tab.tickets.length === 0)
    return `<ul class="rows ticket-list" data-tab-panel="${esc(tab.name)}"${hidden}><li class="empty">—</li></ul>`;
  if (!grouped)
    return `<ul class="rows ticket-list" data-tab-panel="${esc(tab.name)}"${hidden}>${tab.tickets.map(row).join("")}</ul>`;
  const groups = groupTickets(ctx.config.ticketGroups, tab.tickets).map((g) => ticketGroup(g, row, needing));
  return `<div class="ticket-groups" data-tab-panel="${esc(tab.name)}"${hidden}>${groups.join("")}</div>`;
}

function ticketsSection(ctx: Ctx, tickets: Ticket[], needing: Map<string, Need[]>): string {
  const groups: TicketTab[] = [
    ...ctx.config.openDirs.map((dir) => ({
      name: dir,
      label: DIR_LABEL[dir] ?? dir,
      tickets: tickets.filter((t) => t.dir === dir),
    })),
    { name: "done", label: "Done", tickets: recentlyDone(ctx) },
  ];
  const tabs = tabBar(
    "tickets",
    groups.map((g) => ({ name: g.name, label: g.label, count: g.tickets.length })),
  );
  const grouped = isGrouped(ctx.config.ticketGroups, tickets);
  const lists = groups.map((g, i) => ticketList(ctx, g, i === 0, needing, grouped)).join("");
  return `<section class="tickets"><div class="sec-head">${heading("Tickets")}${tabs}</div>${lists}</section>`;
}

function dayLabel(date: string): string {
  const weekday = new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  return `${weekday} ${date}`;
}

function dayStep(icon: string, label: string, date: string | undefined, now: string): string {
  const target = date === undefined ? " disabled" : ` data-day="${date === now ? "" : esc(date)}"`;
  return `<button type="button" class="ic" title="${label}" aria-label="${label}"${target}>${svg(icon)}</button>`;
}

function dayNav(ctx: Ctx, shown: string, now: string): string {
  const near = neighbours(ctx, shown);
  const prev = near.prev;
  const next = shown === now ? undefined : (near.next ?? now);
  const pick = `<input type="date" data-day-pick value="${esc(shown)}" max="${esc(now)}" aria-label="Open a day">`;
  return `<span class="day-nav">${dayStep("left", "Previous day", prev, now)}${pick}${dayStep("right", "Next day", next, now)}</span>`;
}

const PLATE_VERB: Record<string, { verb: string; tone: Tone }> = {
  doing: { verb: "Doing", tone: "blue" },
  dated: { verb: "Dated", tone: "teal" },
  later: { verb: "Later", tone: "grey" },
  next: { verb: "Next", tone: "grey" },
  tidy: { verb: "Fix ticket", tone: "amber" },
  todo: { verb: "To do", tone: "grey" },
};

function plateNeed(ctx: Ctx, r: PlateRow): Need {
  const page = r.ticket === null ? null : `/t/${encodeURIComponent(r.ticket)}`;
  const look = PLATE_VERB[r.group] ?? { verb: r.group, tone: "grey" };
  const n = r.kind === "step" ? Number(r.id.slice(r.id.lastIndexOf("#") + 1)) : null;
  const step = n === null || r.ticket === null ? null : { ticket: r.ticket, n };
  return {
    key: r.key,
    rank: 0,
    since: r.since,
    verb: look.verb,
    tone: look.tone,
    title: `<span class="need-title">${line(ctx, r.text)}</span>`,
    sub: r.more === undefined ? "" : line(ctx, r.more),
    ...(r.more === undefined ? { oneLine: r.text } : {}),
    ask: "",
    ticket: r.ticket,
    href: page,
    dim: null,
    ok: step === null ? null : { label: "Done", data: { act: "step-done", ...step } },
    undo: null,
    later: r.group === "dated" || r.group === "later" ? { act: "row-later", data: { row: r.id } } : null,
    ...(step === null ? {} : { drop: { act: "step-remove", ...step } }),
    id: { shown: null, token: r.id },
    pin: false,
  };
}

type DoneRow = { group: GroupKey; need: Need };

const DONE_KINDS = "('alert', 'review_request', 'message', 'thread', 'mail', 'issue', 'pr')";
const ANSWERED_STATES = "('replied', 'answered', 'in thread')";

function sentDrafts(ctx: Ctx, i: ItemRow, from: string, to: string): DraftRow[] {
  return all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE item IN (?, ?) AND internal = 0 AND status = 'posted' ORDER BY posted_at, id",
    i.ref,
    i.url ?? i.ref,
  ).filter((d) => (d.updated_at ?? "") >= from && (d.updated_at ?? "") < to);
}

function sentText(d: DraftRow): string {
  const at = d.posted_at === null ? "" : ` · ${d.posted_at.slice(11)}`;
  const where = d.sent_ref === null ? "" : ` · ${d.sent_ref}`;
  return `**Sent "${d.label}"**${at}${where}\n\n${d.sent_text ?? d.body}`;
}

function doneItem(ctx: Ctx, i: ItemRow, from: string, to: string): Need {
  const n = itemNeed(ctx, i);
  const sent = sentDrafts(ctx, i, from, to);
  const said = [n.body, ...sent.map((d) => sentText(d))].filter((b) => b !== undefined);
  const auto = i.auto === null ? "" : `<span class="chip tone-grey" title="${esc(i.auto)}">auto</span>`;
  const answered = i.closed_at === null;
  return {
    ...n,
    key: `done-${n.key}`,
    sub: [auto, n.sub].filter((p) => p !== "").join(" · "),
    ...(said.length === 0 ? {} : { body: said.join("\n\n") }),
    dim: i.auto !== null ? "handled" : answered ? "answered" : n.dim,
    undo: answered ? null : n.undo,
    later: null,
  };
}

function doneSent(ctx: Ctx, d: DraftRow): Need {
  const url = d.sent_ref;
  const title =
    url === null ? `<span class="need-title">${line(ctx, d.label)}</span>` : linker(ctx)(url, d.label, "need-title");
  return {
    key: `done-sent-${draftOwner(d)}-${d.label}`,
    rank: 2,
    since: d.updated_at ?? d.created_at ?? nowIso(ctx.now),
    verb: "Sent",
    tone: "green",
    title,
    sub: sourceLine([d.channel]),
    body: d.sent_text ?? d.body,
    ask: "",
    ticket: d.ticket_id,
    href: url,
    dim: `sent ${(d.posted_at ?? "").slice(11)}`,
    ok: null,
    undo: null,
    later: null,
    id: { shown: null, token: `${draftOwner(d)}/${d.label}` },
  };
}

function doneStep(ctx: Ctx, s: StepRow): DoneRow {
  const place = places(ctx.db, s.ticket_id);
  const started = s.started_at !== null && s.started_at < (s.done_at ?? "");
  const group: GroupKey = started ? "doing" : s.on_date !== null ? "dated" : "next";
  const about = firstLine(s.description);
  return {
    group,
    need: {
      key: `done-step-${s.ticket_id}-${s.n}`,
      rank: 0,
      since: s.done_at ?? s.created_at,
      verb: "Done",
      tone: "blue",
      title: `<span class="need-title">${line(ctx, `(${place.at.get(s.n) ?? "-"}/${place.total}) ${s.title}`)}</span>`,
      sub: about === null ? "" : line(ctx, about),
      ...(about === null ? { oneLine: s.title } : {}),
      ask: "",
      ticket: s.ticket_id,
      href: `/t/${encodeURIComponent(s.ticket_id)}`,
      dim: "done",
      ok: null,
      undo: { act: "step-undo", ticket: s.ticket_id, n: s.n },
      later: null,
      id: { shown: null, token: `${s.ticket_id}#${s.n}` },
    },
  };
}

function doneRows(ctx: Ctx, date: string, list: Need[]): DoneRow[] {
  const zone = ctx.config.timezone;
  const from = startOfDayIso(date, zone);
  const to = startOfDayIso(shiftDate(date, 1), zone);
  const items = all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE kind IN ${DONE_KINDS} AND coalesce(state, '') <> 'sent'
       AND (needs_me = 1 OR auto IS NOT NULL OR state IN ${ANSWERED_STATES} OR kind = 'pr')
       AND ((closed_at >= ? AND closed_at < ?)
         OR (closed_at IS NULL AND needs_me = 0 AND (state IN ${ANSWERED_STATES} OR auto IS NOT NULL) AND changed_at >= ? AND changed_at < ?)
         OR (kind = 'pr' AND closed_at IS NULL AND state IN ('merged', 'closed') AND changed_at >= ? AND changed_at < ?))
     ORDER BY coalesce(closed_at, changed_at), id`,
    from,
    to,
    from,
    to,
    from,
    to,
  );
  const rows: DoneRow[] = items.map((i) => ({ group: doneGroup(i), need: doneItem(ctx, i, from, to) }));
  const own = all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE substr(posted_at, 1, 10) = ? AND internal = 0 AND status = 'posted' ORDER BY posted_at, id",
    date,
  ).filter(
    (d) => d.item === null || one(ctx.db, "SELECT 1 FROM item WHERE ref = ? OR url = ?", d.item, d.item) === undefined,
  );
  rows.push(...own.map((d): DoneRow => ({ group: "due", need: doneSent(ctx, d) })));
  const waits = all<WaitRow>(
    ctx.db,
    "SELECT * FROM wait WHERE closed_at >= ? AND closed_at < ? ORDER BY closed_at",
    from,
    to,
  );
  rows.push(...waits.map((w): DoneRow => ({ group: "due", need: { ...waitNeed(ctx, w), key: `done-wait-${w.id}` } })));
  const gates = list.filter((n) => n.key.startsWith("answered-"));
  const pastGates =
    date === today(ctx.now, zone)
      ? gates
      : all<EventRow & { created_at: string }>(
          ctx.db,
          "SELECT * FROM event WHERE kind = 'decision' AND source = 'human' AND substr(ts, 1, 10) = ? ORDER BY id",
          date,
        ).map(
          (e): Need => ({
            key: `answered-${e.id}`,
            rank: 7,
            since: e.created_at,
            verb: "Approve?",
            tone: "amber",
            title: `<span class="need-title">${line(ctx, e.text.replace(/^(Yes|No): /, ""))}</span>`,
            sub: "",
            ask: "",
            ticket: e.ticket_id,
            href: e.ticket_id === null ? null : `/t/${encodeURIComponent(e.ticket_id)}`,
            dim: e.text.startsWith("Yes") ? "yes" : "no",
            ok: null,
            undo: null,
            later: null,
          }),
        );
  rows.push(...pastGates.map((n): DoneRow => ({ group: "decide", need: { ...n, key: `done-${n.key}` } })));
  const steps = all<StepRow>(
    ctx.db,
    "SELECT * FROM step WHERE done_at >= ? AND done_at < ? AND dropped_at IS NULL ORDER BY done_at, id",
    from,
    to,
  );
  rows.push(...steps.map((s) => doneStep(ctx, s)));
  const moved = all<EventRow & { created_at: string }>(
    ctx.db,
    "SELECT * FROM event WHERE kind = 'log' AND text = 'moved to done' AND substr(ts, 1, 10) = ? ORDER BY id",
    date,
  );
  for (const e of moved) {
    if (e.ticket_id === null) continue;
    const t = one<Ticket>(ctx.db, "SELECT * FROM ticket WHERE id = ?", e.ticket_id);
    rows.push({
      group: "next",
      need: {
        key: `done-moved-${e.id}`,
        rank: 0,
        since: e.created_at,
        verb: "Done",
        tone: "grey",
        title: `<span class="need-title">${line(ctx, t?.title ?? e.ticket_id)}</span>`,
        sub: "",
        oneLine: t?.title ?? e.ticket_id,
        ask: "",
        ticket: e.ticket_id,
        href: `/t/${encodeURIComponent(e.ticket_id)}`,
        dim: "ticket done",
        ok: null,
        undo: null,
        later: null,
      },
    });
  }
  return rows;
}

function panelAttr(views: string[], shown: string): string {
  return ` data-tab-panel="${views.join(" ")}"${views.includes(shown) ? "" : " hidden"}`;
}

function viewGroup(label: string, open: string[], done: string[], shown: string): string {
  const has = [...(open.length > 0 ? ["open"] : []), ...(done.length > 0 ? ["done"] : []), "all"];
  const count = (view: string, n: number) => `<span class="count"${panelAttr([view], shown)}>${n}</span>`;
  const counts = count("open", open.length) + count("done", done.length) + count("all", open.length + done.length);
  const openList =
    open.length === 0 ? "" : `<ul class="rows plate-list"${panelAttr(["open", "all"], shown)}>${open.join("")}</ul>`;
  const doneList =
    done.length === 0 ? "" : `<ul class="rows plate-done"${panelAttr(["done", "all"], shown)}>${done.join("")}</ul>`;
  return `<details class="tgroup" data-group="plate:${esc(label)}"${panelAttr(has, shown)} open><summary><span class="g-label">${esc(label)}</span>${counts}</summary>${openList}${doneList}</details>`;
}

function plateCard(ctx: Ctx, list: Need[], date: string, past: boolean): { html: string; open: number; done: number } {
  const p = buildPlate(ctx, { agent: null });
  const byKey = new Map(list.map((n) => [n.key, n]));
  const pinned = pins(ctx.db);
  const twoLines = (n: Need): Need => {
    const { oneLine: _, ...rest } = n;
    return rest;
  };
  const row = (r: PlateRow) => {
    const listed = byKey.get(r.key);
    if (listed === undefined) return needRow(ctx, plateNeed(ctx, r), false, false, "today-");
    return needRow(ctx, twoLines(listed), pinned.has(listed.key), false, "today-");
  };
  const done = doneRows(ctx, date, list);
  const shown = past ? "done" : "open";
  let openCount = 0;
  const groups = PLATE_GROUPS.flatMap((g) => {
    const open = past ? [] : p.rows.filter((r) => r.group === g.key && byKey.get(r.key)?.section === undefined);
    const closed = done
      .filter((d) => d.group === g.key && d.need.section === undefined)
      .toSorted((a, b) => b.need.since.localeCompare(a.need.since));
    if (open.length === 0 && closed.length === 0) return [];
    openCount += open.length;
    const doneHtml = closed.map((d) => needRow(ctx, twoLines(d.need), false, false, "today-"));
    return [viewGroup(g.label, open.map(row), doneHtml, shown)];
  });
  const doneCount = done.length;
  const also =
    past || p.also.length === 0
      ? ""
      : `<p class="also"${panelAttr(["open", "all"], shown)}>${p.also.map((a) => esc(a)).join(" · ")}</p>`;
  const none = (view: string, text: string) => `<p class="empty"${panelAttr([view], shown)}>${esc(text)}</p>`;
  const html = [
    past || openCount > 0 ? "" : none("open", "Nothing open"),
    doneCount > 0 ? "" : none("done", past ? `Nothing done on ${date}` : "Nothing done yet today"),
    openCount + doneCount > 0 ? "" : none("all", past ? `Nothing done on ${date}` : "Nothing open or done today"),
    groups.join(""),
    also,
  ].join("");
  return { html, open: openCount, done: doneCount };
}

function eventRow(ctx: Ctx, e: EventRow, showTicket: boolean, max: number | null = null): string {
  const link = linker(ctx);
  const tone = EVENT_TONE[e.kind] ?? "grey";
  const whole = e.kind === "answer" ? e.text.replace("\n", " → ") : e.text;
  const text = max === null ? whole : cut(whole, max);
  const hover = text === whole ? "" : ` title="${esc(whole)}"`;
  return `<li class="event"${hover}><span class="dot tone-${tone}"></span><span class="ts">${esc(e.ts.length > 10 && e.ts.startsWith(today(ctx.now, ctx.config.timezone)) ? e.ts.slice(11) : e.ts.slice(5))}</span>${showTicket ? ticketLink(e.ticket_id) : ""}<span class="e-text">${line(ctx, text)}</span>${e.ref ? link(e.ref, "↗", "e-ref") : ""}</li>`;
}

const WORK_EVENTS = new Set(["step", "decision", "answer", "pr", "tracker", "slack", "action"]);

function eventTabs(group: string, events: EventRow[]): { tabs: string; work: EventRow[] } {
  const work = events.filter((e) => WORK_EVENTS.has(e.kind));
  const tabs = tabBar(group, [
    { name: "work", label: "Work", count: work.length },
    { name: "all", label: "All", count: events.length },
  ]);
  return { tabs, work };
}

function activitySection(ctx: Ctx, asked: string | null, list: Need[]): string {
  const now = today(ctx.now, ctx.config.timezone);
  const shown = asked !== null && isDate(asked) && asked < now ? asked : now;
  const past = shown !== now;
  const plate = plateCard(ctx, list, shown, past);
  const head = tabBar(
    "activity",
    [
      { name: "open", label: "Open", count: plate.open },
      { name: "done", label: "Done", count: plate.done },
      { name: "all", label: "All", count: plate.open + plate.done },
    ],
    past ? "done" : "open",
    past ? ["open"] : [],
  );
  const body = `<div data-keep-scroll data-key="today">${plate.html}</div>`;
  const back = past ? `<a class="day-back" href="/" data-day="">Back to today</a>` : "";
  return section(
    "Activity",
    null,
    body,
    "activity",
    head + back + dayNav(ctx, shown, now),
    past ? dayLabel(shown) : "Activity",
  );
}

type ChipState = "ok" | "warn" | "bad" | "busy" | "idle";

const AGENT_STATE: Record<SyncState["status"], ChipState> = {
  idle: "idle",
  running: "busy",
  finished: "ok",
  failed: "bad",
};

function sourceState(ctx: Ctx, s: SourceRow | undefined, running: boolean): ChipState {
  if (running) return "busy";
  if (s === undefined) return "idle";
  if (s.last_error !== null) return "bad";
  if (ctx.now.getTime() - new Date(s.last_sync).getTime() > STALE_MS || s.warning !== null) return "warn";
  return "ok";
}

function agoText(ctx: Ctx, iso: string): string {
  const age = ago(ctx, iso);
  return age === "now" ? "just now" : `${age} ago`;
}

function backupState(ctx: Ctx): BackupState | null {
  const value = one<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key = 'backup'")?.value;
  return value === undefined ? null : (JSON.parse(value) as BackupState);
}

function backupProblem(ctx: Ctx): string {
  const state = backupState(ctx);
  if (state?.error == null) return "";
  return `<a class="src src-bad" href="/settings" title="${esc(state.error)}"><i></i>Backup</a>`;
}

function chip(name: string, state: ChipState, title: string): string {
  return `<span class="src src-${state}" title="${esc(title)}"><i></i>${esc(name)}</span>`;
}

function sourceChip(ctx: Ctx, name: string, running: boolean): string {
  const s = one<SourceRow>(ctx.db, "SELECT * FROM source WHERE name = ?", name);
  const title = [
    running ? "syncing" : null,
    s === undefined ? "not synced yet" : `last sync ${when(ctx, s.last_sync)}`,
    s?.last_error,
    s?.warning,
  ]
    .filter(Boolean)
    .join("\n");
  return chip(sourceLabel(name), sourceState(ctx, s, running), title);
}

function agentChip(ctx: Ctx, live: Live): string {
  const a = live.agent;
  const title = [
    a.at === null ? "not run yet" : `${a.status === "running" ? "started" : "last run"} ${when(ctx, a.at)}`,
    ctx.config.autoSync ? `auto sync every ${ctx.config.syncEvery}` : "auto sync off",
    live.agentNext === null ? null : `next ${when(ctx, live.agentNext)}`,
    a.status === "failed" ? a.detail : null,
  ]
    .filter(Boolean)
    .join("\n");
  return chip("Agent", live.agentBusy ? "busy" : AGENT_STATE[a.status], title);
}

function statusChips(ctx: Ctx, live: Live): string {
  return `${live.sources.map((s) => sourceChip(ctx, s.name, s.running)).join("")}${agentChip(ctx, live)}${backupProblem(ctx)}`;
}

function syncControl(sync: SyncState): string {
  const running = sync.status === "running";
  const failed = sync.status === "failed";
  const last = failed ? `Failed: ${sync.detail ?? ""}` : sync.status === "finished" ? sync.detail : null;
  const title = running ? "Syncing" : ["Sync sources", last].filter(Boolean).join("\n");
  const started = running && sync.at ? ` data-started="${esc(sync.at)}"` : "";
  const off = running ? " disabled" : "";
  const item = (what: string, label: string) =>
    `<button type="button" data-act="sync" data-what="${what}"${off}><span>${label}</span></button>`;
  return `<div class="sync"${started}><button type="button" class="ic ic-sync sync-btn${failed ? " bad" : ""}" data-act="sync" data-what="sources" title="${esc(title)}" aria-label="${running ? "Syncing" : "Sync sources"}"${off}>${svg("sync")}</button><details class="menu sync-menu" data-key="sync-menu"><summary class="ic sync-more" title="Sync" aria-label="Sync options">${svg("down")}</summary><div class="menu-pop">${item("sources", "Sources")}${item("agent", "Agent")}${item("all", "All")}</div></details></div>`;
}

function header(ctx: Ctx, live: Live, active: "home" | "settings" | "ticket", needCount = 0): string {
  return `<header class="top">
<a class="brand" href="/"><span class="logo">${svg("logo")}</span>${BRAND}${needCount > 0 ? `<span class="count hot" title="needs you">${needCount}</span>` : ""}</a>
<div class="sources">${statusChips(ctx, live)}</div>
<div class="search" role="search"><input type="search" data-search-box placeholder="Search" aria-label="Search everything" autocomplete="off" spellcheck="false"><div class="search-pop" role="listbox" hidden></div></div>
${syncControl(live.sync)}
<a class="gear${active === "settings" ? " on" : ""}" href="${active === "settings" ? "/" : "/settings"}" title="Settings" aria-label="Settings">${svg("gear")}</a>
</header>`;
}

export function indexBody(ctx: Ctx, live: Live, day: string | null): string {
  const order = ctx.config.openDirs;
  const tickets = openTickets(ctx).sort(
    (a, b) => order.indexOf(a.dir ?? "") - order.indexOf(b.dir ?? "") || byOrder(a, b),
  );
  const list = needs(ctx, tickets);
  const active = list.filter(needsYou).length;
  const extra = sectionGroups(ctx);
  const names = blockNames(extra);
  const blocks: Record<string, string> = {
    overview: overviewSection(ctx, list, extra),
    ...needsCards(ctx, list, extra),
    tickets: ticketsSection(ctx, tickets, needCounts(list)),
    activity: activitySection(ctx, day, list),
  };
  const cols = columns(
    ctx.config.layout,
    extra.map((g) => g.key),
  );
  const col = (name: Col) =>
    `<div class="col" data-col="${name}">${cols[name].map((id) => block(id, names[id] ?? id, blocks[id] ?? "", name, ctx.config.hiddenBlocks)).join("")}</div>`;
  return `${header(ctx, live, "home", active)}
<main class="grid" data-needs-count="${active}">
${col("top")}
${col("left")}
${col("right")}
</main>`;
}

function field(ctx: Ctx, label: string, value: string | null, tone: Tone | null = null): string {
  const v = (value ?? "").trim();
  if (v === "" || v === "-") return "";
  return `<dt>${esc(label)}</dt><dd class="md${tone ? ` tone-text-${tone}` : ""}">${markdown(ctx, v)}</dd>`;
}

const MAX_ISSUE_URL = 8000;

function issueItem(ctx: Ctx, t: Ticket, n: NoteRow): string[] {
  const own = (t.repo ?? "").trim();
  const repo = REPO.test(own) ? own : ctx.config.issueRepo;
  if (repo === "") return [];
  const base = `https://github.com/${repo}/issues/new?title=${encodeURIComponent(`${t.id}: ${n.title}`)}`;
  const full = `${base}&body=${encodeURIComponent(n.body)}`;
  if (full.length <= MAX_ISSUE_URL) return [menuItem("issue", "Open as GitHub issue", { open: full })];
  return [menuItem("issue", "Open as GitHub issue (body copied, too long for a link)", { copy: n.body, open: base })];
}

function stepMenu(ticket: string, s: StepRow): string {
  const step = { ticket, n: s.n };
  if (s.dropped_at !== null)
    return moreMenu(`menu-step-${s.n}`, [
      copyId(`${ticket}#${s.n}`),
      menuItem("undo", "Bring back", { act: "row-reopen", row: `${ticket}#${s.n}` }),
    ]);
  const state =
    s.done_at !== null
      ? menuItem("undo", "Not done", { act: "step-undo", ...step })
      : isDoing(s)
        ? menuItem("undo", "Not started", { act: "step-unstart", ...step })
        : menuItem("right", "Start", { act: "step-start", ...step });
  return moreMenu(`menu-step-${s.n}`, [
    copyId(`${ticket}#${s.n}`),
    menuItem("edit", "Edit", { act: "step-edit", ...step, ask: "Step", "ask-value": s.title }),
    state,
    menuItem("ignore", "Drop", { act: "step-remove", ...step }),
  ]);
}

function stepRow(ctx: Ctx, ticket: string, s: StepRow, place: number | undefined): string {
  const cls = s.dropped_at !== null ? "dropped" : s.done_at !== null ? "done" : isDoing(s) ? "doing" : "";
  const hidden = s.done_at === null && s.dropped_at === null ? "" : ' data-tab-panel="all" hidden';
  const doing = isDoing(s) ? pill("doing", "blue") : "";
  const on = s.on_date === null || s.done_at !== null ? "" : pill(`on ${s.on_date}`, "teal");
  const evidence = s.evidence ? linker(ctx)(s.evidence, "↗", "e-ref") : "";
  const times = stampSpan(
    stamps(ctx, [
      ["added", s.created_at],
      ["started", s.started_at === s.done_at ? null : s.started_at],
      ["done", s.done_at],
      ["dropped", s.dropped_at],
    ]),
  );
  const about = firstLine(s.description);
  const desc = about === null ? "" : `<span class="s-desc">${line(ctx, about)}</span>`;
  const hover = s.description === null ? "" : ` title="${esc(s.description)}"`;
  return `<li class="${cls}" data-key="s-${s.n}"${hidden}><span class="check" data-n="${place ?? "–"}"></span><span class="s-title"${hover}><span class="s-name">${line(ctx, s.title)} <span class="s-id">#${s.n}</span></span>${desc}</span>${doing}${on}${evidence}${times}${stepMenu(ticket, s)}</li>`;
}

type Folder = { name: string; path: string; files: FileEntry[]; folders: Folder[] };

function fileTree(files: FileEntry[]): Folder {
  const root: Folder = { name: "", path: "", files: [], folders: [] };
  for (const f of files) {
    let at = root;
    for (const name of f.path.split("/").slice(0, -1)) {
      let next = at.folders.find((d) => d.name === name);
      if (next === undefined) {
        next = { name, path: at.path === "" ? name : `${at.path}/${name}`, files: [], folders: [] };
        at.folders.push(next);
      }
      at = next;
    }
    at.files.push(f);
  }
  return root;
}

function filesIn(d: Folder): FileEntry[] {
  return [...d.files, ...d.folders.flatMap(filesIn)];
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function readmeFirst(a: FileEntry, b: FileEntry): number {
  const readme = (f: FileEntry) => Number(/^readme(\.|$)/i.test(baseName(f.path)));
  return readme(b) - readme(a) || a.path.localeCompare(b.path);
}

function fileRow(ctx: Ctx, id: string, f: FileEntry): string {
  return `<li class="file"><a class="f-path" href="${esc(fileHref(id, f.path))}">${esc(baseName(f.path))}</a><span class="f-size">${sizeText(f.size)}</span><span class="ts" title="${esc(f.modified)}">${ago(ctx, f.modified)}</span></li>`;
}

function folderRow(ctx: Ctx, id: string, d: Folder): string {
  const inside = filesIn(d);
  const size = inside.reduce((n, f) => n + f.size, 0);
  const latest =
    inside
      .map((f) => f.modified)
      .sort()
      .at(-1) ?? "";
  const count = `${inside.length} file${inside.length === 1 ? "" : "s"}`;
  return `<li class="folder"><details data-key="folder-${esc(id)}/${esc(d.path)}"><summary class="file"><span class="f-path">${esc(d.name)}/</span><span class="f-count">${count}</span><span class="f-size">${sizeText(size)}</span><span class="ts" title="${esc(latest)}">${ago(ctx, latest)}</span></summary>${fileList(ctx, id, d)}</details></li>`;
}

function fileList(ctx: Ctx, id: string, d: Folder): string {
  const rows = [
    ...d.files.sort(readmeFirst).map((f) => fileRow(ctx, id, f)),
    ...d.folders.sort((a, b) => a.name.localeCompare(b.name)).map((x) => folderRow(ctx, id, x)),
  ];
  return `<ul class="rows files">${rows.join("")}</ul>`;
}

function filesSection(ctx: Ctx, id: string, files: FileEntry[]): string {
  const menu = moreMenu("menu-files", [menuItem("copy", "Copy folder path", { copy: ticketFolder(ctx.files, id) })]);
  return section("Files", files.length, fileList(ctx, id, fileTree(files)), "files-sec", menu);
}

function fileTable(rows: string[][]): string {
  const [head = [], ...body] = rows;
  const th = head.map((c) => `<th><button type="button" class="sort" data-sort>${esc(c)}</button></th>`).join("");
  const tr = body.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="file-table"><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`;
}

export function fileBody(ctx: Ctx, id: string, path: string, live: Live): string {
  const t = getTicket(ctx.db, id);
  const full = insideFolder(ctx.files, id, path);
  const raw = fileHref(t.id, path, true);
  const kind = show(full, path);
  let content = `<a href="${esc(raw)}">${esc(path)}</a>`;
  if (kind === "table") content = fileTable(parseTable(readFileSync(full, "utf8"), separator(path)));
  if (kind === "text") content = `<pre class="file-text">${esc(readFileSync(full, "utf8"))}</pre>`;
  if (kind === "markdown")
    content = `<section class="file-doc md">${markdown(ctx, readFileSync(full, "utf8"))}</section>`;
  if (kind === "html") {
    content = `<iframe class="file-frame" sandbox="allow-scripts" src="${esc(raw)}" title="${esc(path)}"></iframe>`;
  }
  if (kind === "image") content = `<img class="file-img" src="${esc(raw)}" alt="${esc(path)}">`;
  const head = `<div class="page-head">${ticketLink(t.id)}<h1>${esc(path)}</h1><a class="head-link" href="${esc(raw)}" target="_blank" rel="noreferrer">raw ↗</a></div>`;
  return `${header(ctx, live, "ticket")}
${head}
<main class="file-view" data-still>${content}</main>`;
}

export function draftBody(ctx: Ctx, owner: string, label: string, live: Live): string {
  const d = getDraft(ctx, owner, label);
  const item =
    d.item === null
      ? undefined
      : one<ItemRow>(ctx.db, "SELECT * FROM item WHERE ref = ? OR url = ? ORDER BY id LIMIT 1", d.item, d.item);
  const ticket = d.ticket_id ?? item?.ticket_id ?? null;
  const head = `<div class="page-head">${ticketLink(ticket)}<h1>${line(ctx, d.label)}</h1></div>`;
  return `${header(ctx, live, "ticket")}
${head}
<main class="draft-view"><ul class="rows">${draftRow(ctx, d)}</ul></main>`;
}

export function ticketBody(ctx: Ctx, id: string, live: Live): string {
  const link = linker(ctx);
  const t = getTicket(ctx.db, id);
  const steps = listSteps(ctx.db, id, true);
  const place = places(ctx.db, id);
  const items = all<ItemRow>(ctx.db, "SELECT * FROM item WHERE ticket_id = ? ORDER BY needs_me DESC, id DESC", id).sort(
    (a, b) => Number(itemFinished(a)) - Number(itemFinished(b)),
  );
  const waits = all<WaitRow>(
    ctx.db,
    "SELECT * FROM wait WHERE ticket_id = ? ORDER BY closed_at IS NOT NULL, asked_at",
    id,
  );
  const drafts = all<DraftRow>(
    ctx.db,
    `SELECT * FROM draft WHERE ticket_id = ?1 OR (ticket_id IS NULL AND item IN
       (SELECT ref FROM item WHERE ticket_id = ?1 UNION SELECT url FROM item WHERE ticket_id = ?1)) ORDER BY id`,
    id,
  );
  const events = all<EventRow>(
    ctx.db,
    "SELECT * FROM event WHERE ticket_id = ? ORDER BY ts DESC, id DESC LIMIT ?",
    id,
    MAX_TIMELINE,
  );
  const notes = all<NoteRow>(ctx.db, "SELECT * FROM note WHERE ticket_id = ? ORDER BY position, id", id);
  const answers = all<EventRow>(
    ctx.db,
    "SELECT * FROM event WHERE ticket_id = ? AND kind = 'answer' ORDER BY ts DESC, id DESC",
    id,
  );
  const files = listFiles(ctx.files, id);
  const p = progress(ctx.db, id);

  const ticketMenu = moreMenu("menu-ticket", [
    menuItem("edit", "Edit title", { act: "ticket-title", ticket: t.id, ask: "Title", "ask-value": t.title ?? "" }),
    menuItem("edit", "Change id", {
      act: "ticket-rename",
      ticket: t.id,
      ask: "New id",
      "ask-value": t.id,
      go: "/t/{value}",
    }),
    menuItem("merge", "Merge into…", { act: "ticket-merge", ticket: t.id, ask: "Merge into", go: "/t/{value}" }),
    menuItem("trash", "Delete", { act: "ticket-delete", ticket: t.id, confirm: `Delete ${t.id}?`, go: "/" }),
  ]);
  const head = `<div class="page-head">${priorityMark(t.tracker_priority)}${ticketLink(t.id)}<h1>${line(ctx, t.title ?? "")}</h1>${ticketMenu}${pill(DIR_LABEL[t.dir ?? ""] ?? t.dir ?? "", DIR_TONE[t.dir ?? ""] ?? "grey")}${trackerPill(t)}${t.tracker_url === null ? "" : link(t.tracker_url, "tracker ↗", "head-link")}</div>`;
  const fields = `${field(ctx, "Status", t.status)}${asks(t.gate) ? field(ctx, "Approve?", t.gate, "amber") : field(ctx, "Rule", t.gate)}${field(ctx, "Repo", [t.repo, t.branch].filter(Boolean).join(" · "))}${field(ctx, "Owner", t.owner)}`;
  const state = fields === "" ? empty() : `<dl class="state">${fields}</dl>`;
  const openSteps = steps.filter((s) => s.done_at === null && s.dropped_at === null).length;
  const openItems = items.filter((i) => !itemFinished(i)).length;
  const openWaits = waits.filter((w) => w.closed_at === null).length;
  const { tabs: timelineTabs, work } = eventTabs("timeline", events);
  const timelinePanel = (list: EventRow[], name: string, on: boolean) =>
    `<ul class="rows events" data-keep-scroll data-key="timeline-${name}" data-tab-panel="${name}"${on ? "" : " hidden"}>${list.length === 0 ? `<li class="empty">—</li>` : list.map((e) => eventRow(ctx, e, false)).join("")}</ul>`;
  const timeline =
    events.length === 0 ? empty() : timelinePanel(work, "work", true) + timelinePanel(events, "all", false);
  const stepList =
    steps.length === 0
      ? empty()
      : `${progressView(ctx.config.progressStyle, p.done, p.total, true)}<ol class="steps">${steps
          .map((s) => stepRow(ctx, t.id, s, place.at.get(s.n)))
          .join("")}${openRows(openSteps)}</ol>`;
  const pinned = pins(ctx.db);
  const itemRows = items.map((i) => {
    const n = itemNeed(ctx, i);
    const panel = itemFinished(i) ? { panel: "all" } : {};
    return needRow(
      ctx,
      { ...n, ticket: null, detach: { id: i.id, ticket: t.id }, showStamps: true, ...panel },
      pinned.has(n.key),
    );
  });
  const waitRows = waits.map((w) => {
    const n = waitNeed(ctx, w);
    return needRow(
      ctx,
      { ...n, ticket: null, showStamps: true, ...(w.closed_at === null ? {} : { panel: "all" }) },
      pinned.has(n.key),
    );
  });
  const draftRows = drafts.map((d) => draftRow(ctx, d));
  const own = needs(ctx, [t]).filter(
    (n) => n.ticket === t.id && needsYou(n) && !n.key.startsWith("wait-") && !n.key.startsWith("item-"),
  );
  const ticketNeeds =
    own.length === 0
      ? ""
      : section(
          "Needs you",
          own.length,
          `<ul class="rows needs-list">${own.map((n) => needRow(ctx, { ...n, ticket: null }, pinned.has(n.key))).join("")}</ul>`,
          "needs",
        );
  const noteRows = notes.map(
    (n) =>
      `<details data-key="note-${esc(n.title)}"${notes.length === 1 ? " open" : ""}><summary>${line(ctx, n.title)}${n.created_at === null ? "" : ` <span class="ts">added ${esc(when(ctx, n.created_at))}</span>`}</summary><div class="note-actions">${moreMenu(
        `menu-note-${n.title}`,
        [
          menuItem("copy", "Copy markdown", { copy: n.body }),
          ...issueItem(ctx, t, n),
          menuItem("edit", "Rename", {
            act: "note-rename",
            ticket: t.id,
            title: n.title,
            ask: "Title",
            "ask-value": n.title,
          }),
          menuItem("trash", "Remove", {
            act: "note-remove",
            ticket: t.id,
            title: n.title,
            confirm: `Remove "${n.title}"?`,
          }),
        ],
      )}</div><div class="md">${markdown(ctx, n.body)}</div></details>`,
  );
  const answerRows = answers.map((e, i) => {
    const cut = e.text.indexOf("\n");
    const question = cut < 0 ? e.text : e.text.slice(0, cut);
    const answer = cut < 0 ? "" : e.text.slice(cut + 1);
    return `<details data-key="answer-${e.id}"${i === 0 ? " open" : ""}><summary>${line(ctx, question)} <span class="ts">${esc(e.ts.slice(5, 10))}</span></summary><div class="md">${markdown(ctx, answer)}</div></details>`;
  });
  const answerSection =
    answers.length === 0 ? "" : section("Answers", answers.length, answerRows.join(""), "notes answers");
  const parts = [
    {
      name: "steps",
      html: section("Steps", null, stepList, "steps-sec", openTabs("steps", openSteps, steps.length)),
      n: steps.length,
    },
    {
      name: "items",
      html: section(
        "Items",
        null,
        rowList(itemRows, openItems),
        "items-sec",
        openTabs("items", openItems, items.length),
      ),
      n: items.length,
    },
    {
      name: "waits",
      html: section(
        "Waiting on",
        null,
        rowList(waitRows, openWaits),
        "waits-sec",
        openTabs("waits", openWaits, waits.length),
      ),
      n: waits.length,
    },
    {
      name: "drafts",
      html: section("Drafts", null, draftList(drafts, draftRows), "drafts", draftTabs(drafts)),
      n: drafts.length,
    },
    { name: "files", html: filesSection(ctx, t.id, files), n: files.length },
  ];
  const shown = (names: string[]) =>
    parts
      .filter((s) => names.includes(s.name) && s.n > 0)
      .map((s) => s.html)
      .join("");
  const none = parts.filter((s) => s.n === 0).map((s) => s.name);
  const noneLine =
    none.length === 0
      ? ""
      : `<p class="none-line">No ${none.length === 1 ? none[0] : `${none.slice(0, -1).join(", ")} or ${none.at(-1)}`}</p>`;
  return `${header(ctx, live, "ticket")}
${head}
<main class="grid">
<div class="col">${ticketNeeds}${section("State", null, state, "state-sec")}${shown(["steps"])}${section("Timeline", null, timeline, "timeline", timelineTabs)}</div>
<div class="col">${shown(["items", "waits", "drafts"])}${answerSection}${section("Notes", notes.length, noteRows.length === 0 ? empty() : noteRows.join(""), "notes")}${shown(["files"])}${noneLine}</div>
</main>`;
}

type Option = [string | number, string, string?];

function segmented(key: string, value: string | number, options: Option[], cls = ""): string {
  return `<div class="seg${cls ? ` ${cls}` : ""}" role="radiogroup">${options
    .map(
      ([v, label, icon]) =>
        `<button type="button" role="radio" aria-checked="${v === value}" class="${v === value ? "on" : ""}${icon ? " has-icon" : ""}" data-config="${esc(key)}" data-value="${esc(JSON.stringify(v))}">${icon ?? ""}${esc(label)}</button>`,
    )
    .join("")}</div>`;
}

function slider<T extends string | number>(key: string, value: T, steps: T[], text: (v: T) => string): string {
  const near = (v: T) => (typeof v === "number" ? v : minutes(v, key));
  const at = near(value);
  const index = steps.reduce(
    (best, v, i) => (Math.abs(near(v) - at) < Math.abs(near(steps[best] as T) - at) ? i : best),
    0,
  );
  return `<input type="range" class="slider" min="0" max="${steps.length - 1}" value="${index}" data-config-slider="${esc(key)}" data-steps="${esc(JSON.stringify(steps))}" data-texts="${esc(JSON.stringify(steps.map(text)))}" aria-label="${esc(key)}"><span class="slider-text">${esc(text(value))}</span>`;
}

function intervalSlider(key: IntervalKey, value: string): string {
  return slider(key, value, ladder(key), intervalText);
}

function range(low: number, high: number): number[] {
  return Array.from({ length: high - low + 1 }, (_, i) => low + i);
}

function blockNames(extra: Group[]): Record<string, string> {
  return { ...BLOCK_NAME, ...Object.fromEntries(extra.map((g) => [g.key, g.label])) };
}

function blockChips(hidden: string[], extra: Group[]): string {
  const names = blockNames(extra);
  return `<div class="block-chips">${[...BLOCKS, ...extra.map((g) => g.key)]
    .map((id) => {
      const on = !hidden.includes(id);
      const next = on ? [...hidden, id] : hidden.filter((h) => h !== id);
      return `<button type="button" class="chip-toggle${on ? " on" : ""}" aria-pressed="${on}" data-config="hiddenBlocks" data-value="${esc(JSON.stringify(next))}">${esc(names[id] ?? id)}</button>`;
    })
    .join("")}</div>`;
}

function toggle(key: string, on: boolean): string {
  return `<button type="button" role="switch" aria-checked="${on}" class="switch${on ? " on" : ""}" data-config="${esc(key)}" data-value="${esc(JSON.stringify(!on))}"><span class="knob"></span></button>`;
}

function channelInput(key: SlackChannelKey, list: SlackChannel[], teams: Map<string, string> | null): string {
  const shared = (c: SlackChannel) => list.filter((o) => o.name === c.name).length > 1;
  const whereOf = (c: SlackChannel) => (teams === null || c.team === undefined ? null : (teams.get(c.team) ?? null));
  const typed = (c: SlackChannel) => {
    if (c.name === "") return c.id;
    if (!shared(c)) return `#${c.name}`;
    const where = whereOf(c);
    return where === null ? c.id : `${where}:#${c.name}`;
  };
  const value = list.map(typed).join(", ");
  const chips = list
    .map((c) => {
      const where = whereOf(c);
      const text = sourceLine([c.name === "" ? "?" : `#${c.name}`, c.id === "" ? "?" : c.id, where]);
      if (teams === null || where !== null) return `<span class="chip tone-grey">${text}</span>`;
      const why =
        c.team === undefined
          ? "Not read: not tied to a workspace. Save the list again, or write workspace:#name."
          : "Not read: its workspace is not one docket reads.";
      return `<span class="chip tone-red" title="${esc(why)}">${text}</span>`;
    })
    .join("");
  return `<input class="text" data-config-input="${key}" data-list value="${esc(value)}" spellcheck="false"><div class="set-chips">${chips}</div>`;
}

function customQueryRow(c: Config, label: string, key: GithubQueryKey): string {
  if (c[key] === DEFAULTS[key]) return "";
  const move =
    repoTerms(c[key]).length === 0
      ? ""
      : button("Move -repo: to Skip repos", { act: "skip-from-query", key }, { cls: "chip-btn" });
  return row(
    label,
    `<span class="src-state">custom search</span><code class="src-script">${esc(c[key])}</code>${move}`,
    c.fetch.github !== true,
  );
}

function row(label: string, control: string, off = false): string {
  return `<div class="set-row${off ? " off" : ""}"${off ? " inert" : ""}><span class="set-label">${esc(label)}</span><div class="set-control">${control}</div></div>`;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export type Fetching = {
  name: string;
  on: boolean;
  argv: string[] | null;
  every: string | null;
  section: string | null;
  how: string | null;
  ok: boolean | null;
  fixes: string[];
  last: string | null;
  error: string | null;
  warning: string | null;
};

const SOURCE_NAME: Record<string, string> = { github: "GitHub", linear: "Linear" };

function sourceLabel(name: string): string {
  return SOURCE_NAME[name] ?? (name.startsWith("slack-") ? `Slack ${name.slice("slack-".length)}` : name);
}

function fetchStatus(ctx: Ctx, f: Fetching): string {
  const status = (tone: string, text: string) =>
    `<span class="src-status tone-${tone}"><span class="dot"></span>${esc(text)}</span>`;
  if (f.error !== null) return status("red", f.error);
  if (f.last !== null) {
    const stale = ctx.now.getTime() - new Date(f.last).getTime() > STALE_MS;
    return status(stale || f.warning !== null ? "amber" : "green", `Synced ${agoText(ctx, f.last)}`);
  }
  return status("grey", f.on ? "Not synced yet" : "Off");
}

function shortCommand(argv: string[]): string {
  return argv.map((a) => (a.startsWith("/") ? a.slice(a.lastIndexOf("/") + 1) : a)).join(" ");
}

function sourceSwitch(ctx: Ctx, f: Fetching): string {
  const data =
    f.argv !== null
      ? `data-act="source-set" data-name="${esc(f.name)}" data-on="${f.on ? "0" : "1"}"`
      : `data-config="fetch" data-value="${esc(JSON.stringify({ ...ctx.config.fetch, [f.name]: !f.on }))}"`;
  return `<button type="button" role="switch" aria-checked="${f.on}" class="switch${f.on ? " on" : ""}" ${data}><span class="knob"></span></button>`;
}

function sourceActions(f: Fetching): string {
  const removable = f.argv !== null || f.name.startsWith("slack-");
  const remove = removable
    ? button("Remove", { act: "source-remove", name: f.name, confirm: `Remove ${sourceLabel(f.name)}?` })
    : "";
  return `<div class="src-actions">${button("Fetch now", { act: "source-fetch", name: f.name }, { disabled: !f.on })}${remove}</div>`;
}

function sourceDetail(f: Fetching): string {
  if (f.argv !== null) {
    return `<code class="src-script" title="${esc(f.argv.join(" "))}">${esc(shortCommand(f.argv))}</code>`;
  }
  return f.how === null ? "" : `<span class="src-how">${esc(f.how)}</span>`;
}

function scriptFields(f: Fetching): string {
  if (f.argv === null) return "";
  const off = f.on ? "" : " disabled";
  return `<div class="src-fields"><label class="src-field">Every<input class="text src-every" data-source="${esc(f.name)}" data-field="every" value="${esc(f.every ?? "")}" spellcheck="false"${off}></label><label class="src-field">Section<input class="text src-section" data-source="${esc(f.name)}" data-field="section" value="${esc(f.section ?? "")}" spellcheck="false"${off}></label></div>`;
}

function sourceFixes(f: Fetching): string {
  if (f.fixes.length === 0) return "";
  if (!f.on) return fold(`setup-key-${f.name}`, "Set up", f.fixes);
  if (f.ok !== false && f.error === null && f.warning === null)
    return fold(`replace-key-${f.name}`, "Replace", f.fixes);
  return f.fixes.map(codeBlock).join("");
}

function sourceRows(ctx: Ctx, list: Fetching[]): string {
  return list
    .map((f) => {
      const warning = f.warning === null ? "" : `<span class="src-how tone-text-amber">${esc(f.warning)}</span>`;
      return `<div class="set-row"><span class="set-label">${esc(sourceLabel(f.name))}</span><div class="set-control src-grid">${sourceSwitch(ctx, f)}${fetchStatus(ctx, f)}${sourceActions(f)}${sourceDetail(f)}${warning}${scriptFields(f)}${sourceFixes(f)}</div></div>`;
    })
    .join("");
}

function addSourceRow(): string {
  return row(
    "Add",
    button("Slack workspace", { act: "slack-add", ask: "Slack workspace name, e.g. acme" }) +
      codeBlock("docket source add <name> --every 5m -- <program>"),
  );
}

function phoneRow(ctx: Ctx, phones: Phone[]): string {
  const list = phones.map((p) => `<li>${esc(p.name)}${stampSpan(`paired ${when(ctx, p.paired_at)}`)}</li>`).join("");
  const signOut = button(
    "Sign out all phones",
    { act: "unpair", confirm: "Sign out every paired phone?" },
    { disabled: phones.length === 0 },
  );
  return `<div class="phones" data-phones="${phones.length}">${list === "" ? "" : `<ul>${list}</ul>`}<div class="pair-actions">${button("Pair a phone", { act: "pair" })}${signOut}</div></div>`;
}

function lastBackup(ctx: Ctx, newest: Backup | undefined): string {
  const state = backupState(ctx);
  if (state?.error != null) return `<span class="src-state tone-red">${esc(state.error)}</span>`;
  if (newest === undefined) return `<span class="src-state">none yet</span>`;
  return `<span class="src-state" title="${esc(newest.path)}">${esc(newest.name)} · ${esc(agoText(ctx, newest.at))}</span>`;
}

export type AwayView = AwayState & { hasUrl: boolean | null; command: string };

function awayRows(ctx: Ctx, away: AwayView): string {
  const c = ctx.config;
  const stored = away.hasUrl === null ? "–" : away.hasUrl ? "stored" : "not stored";
  const last =
    away.error !== null
      ? `<span class="src-state tone-red">${esc(away.error)}</span>`
      : away.lastPing === null
        ? `<span class="src-state">none yet</span>`
        : `<span class="src-state" title="${esc(away.lastText ?? "")}">${esc(agoText(ctx, away.lastPing))}</span>`;
  const judged =
    away.judgeError !== null
      ? `<span class="src-state tone-red">${esc(away.judgeError)}</span>`
      : away.lastJudge === null
        ? ""
        : `<span class="src-state">${esc(agoText(ctx, away.lastJudge))}</span>`;
  return (
    row("Ping when away", toggle("awayPing", c.awayPing)) +
    row("Away after", intervalSlider("awayAfter", c.awayAfter), !c.awayPing) +
    row("At most every", intervalSlider("awayEvery", c.awayEvery), !c.awayPing) +
    row(
      "Webhook",
      `<span class="src-state">${esc(stored)}</span>${button("Test", { act: "away-test" })}${
        away.hasUrl === true
          ? `${button("Remove", { act: "away-remove", confirm: "Remove the webhook URL?" })}${fold("replace-webhook", "Replace", [away.command])}`
          : codeBlock(away.command)
      }`,
    ) +
    row("Last ping", last, !c.awayPing) +
    row("Judge", `${codeBlock(JSON.stringify(c.judgeCommand))}${judged}`, !c.awayPing) +
    row(
      "Judge rules",
      `<textarea class="text" data-config-input="judgePrompt" rows="4" spellcheck="false">${esc(c.judgePrompt)}</textarea>`,
      !c.awayPing || c.judgeCommand.length === 0,
    ) +
    row("Merged PRs", intervalSlider("watchFor", c.watchFor), !c.awayPing || c.judgeCommand.length === 0)
  );
}

const NO_AWAY: AwayView = {
  lastPing: null,
  lastText: null,
  error: null,
  lastJudge: null,
  judgeError: null,
  hasUrl: null,
  command: "",
};

export function settingsBody(
  ctx: Ctx,
  live: Live,
  db: DbInfo,
  fetching: Fetching[] = [],
  away: AwayView = NO_AWAY,
): string {
  const c = ctx.config;
  const slackOn = slackSources(c).some((name) => c.fetch[name] === true);
  const teams = c.slackWorkspaces.length < 2 ? null : workspacesByTeam(ctx.db);
  const shortcuts: [string, string][] = [
    ["j / k", "next / previous row"],
    ["Enter", "open"],
    ["e", "done, answered"],
    ["s", "later: snooze or remind tomorrow"],
    ["y / n", "yes / no"],
    ["p", "pin to top"],
    ["c / C", "copy id / link"],
    ["u", "undo"],
    ["/", "search"],
    [",", "settings"],
    ["Esc", "back"],
  ];
  return `${header(ctx, live, "settings")}
<div class="page-head set-head"><h1>Settings</h1></div>
<main class="grid settings">
<div class="col">
${section(
  "Sources",
  null,
  sourceRows(ctx, fetching) +
    addSourceRow() +
    row(
      "Skip repos",
      `<input class="text" data-config-input="skipRepos" data-list value="${esc(c.skipRepos.join(", "))}" placeholder="owner/repo" spellcheck="false">`,
      c.fetch.github !== true,
    ) +
    customQueryRow(c, "Review requests", "githubReviewQuery") +
    customQueryRow(c, "My PRs", "githubPrQuery") +
    row("Alert channels", channelInput("slackAlertChannels", c.slackAlertChannels, teams), !slackOn) +
    row("Ignore channels", channelInput("slackIgnoreChannels", c.slackIgnoreChannels, teams), !slackOn) +
    row("Group channels", channelInput("slackGroupChannels", c.slackGroupChannels, teams), !slackOn) +
    row("Watch channels", channelInput("slackWatchChannels", c.slackWatchChannels, teams), !slackOn) +
    row("Every", intervalSlider("fetchEvery", c.fetchEvery), !fetching.some((f) => f.argv === null && f.on)),
  "set-sec",
)}
${section(
  "Agent",
  null,
  row("Auto sync", toggle("autoSync", c.autoSync)) +
    row("Every", intervalSlider("syncEvery", c.syncEvery), !c.autoSync) +
    row("Command", codeBlock(JSON.stringify(c.syncCommand))),
  "set-sec",
)}
${section("Away", null, awayRows(ctx, away), "set-sec")}
${section(
  "Database",
  null,
  row("Path", `<code class="path">${esc(db.path)}</code>${button("Copy", { copy: db.path })}`) +
    row("Size", esc(size(db.size))) +
    row("Schema", `v${esc(db.schema)}`) +
    (db.phones === null ? "" : row("Phone", phoneRow(ctx, db.phones))) +
    row("Backup", toggle("autoBackup", c.autoBackup)) +
    row("Every", intervalSlider("backupEvery", c.backupEvery), !c.autoBackup) +
    row(
      "Keep",
      slider("backupKeep", c.backupKeep, range(KEEP_RANGE[0], KEEP_RANGE[1]), (n) => `${n} backups`),
      !c.autoBackup,
    ) +
    row(
      "Folder",
      `<input class="text" data-config-input="backupDir" value="${esc(c.backupDir)}" placeholder="${esc(db.backupFolder)}" spellcheck="false">`,
    ) +
    row("Last", `${lastBackup(ctx, db.backups[0])}${button("Back up now", { act: "backup" })}`),
  "set-sec",
)}
${section(
  "Behavior",
  null,
  row("Notifications", toggle("notifyNew", c.notifyNew)) +
    row("Sound", toggle("notifySound", c.notifySound)) +
    row(
      "Slack",
      segmented("openSlackIn", c.openSlackIn, [
        ["browser", "Browser"],
        ["app", "Slack app"],
      ]),
    ) +
    row(
      "Linear",
      segmented("openLinearIn", c.openLinearIn, [
        ["browser", "Browser"],
        ["app", "Linear app"],
      ]),
    ),
  "set-sec",
)}
${section(
  "Dashboard",
  null,
  row(
    "Theme",
    segmented("theme", c.theme, [
      ["system", "System"],
      ["light", "Light"],
      ["dark", "Dark"],
    ]),
  ) +
    row(
      "Time zone",
      `<input class="text" data-config-input="timezone" value="${esc(c.timezone)}" spellcheck="false">`,
    ) +
    row(
      "Progress",
      segmented("progressStyle", c.progressStyle, [
        ["ring", "Ring", ring(65, 16, 3, false)],
        ["half", "Half", half(65, 22, 3.5, false)],
        ["bar", "Bar", bar(65)],
      ]),
    ) +
    row("Period", rangeControl(c)) +
    row(
      "Later until",
      segmented(
        "laterHour",
        c.laterHour,
        [7, 8, 9, 10].map((h) => [h, `${h}:00`]),
      ),
    ) +
    row("Blocks", blockChips(c.hiddenBlocks, sectionGroups(ctx))) +
    row(
      "Layout",
      button("Reset", { config: "layout", value: JSON.stringify(DEFAULT_LAYOUT) }) +
        button("Show all", { config: "hiddenBlocks", value: "[]" }, { disabled: c.hiddenBlocks.length === 0 }),
    ),
  "set-sec",
)}
${section("Keyboard", null, `<dl class="keys">${shortcuts.map(([k, v]) => `<dt><kbd>${esc(k)}</kbd></dt><dd>${esc(v)}</dd>`).join("")}</dl>`, "set-sec")}
</div>
</main>`;
}

export function page(ctx: Ctx, title: string, body: string, token: string): string {
  const theme = ctx.config.theme === "system" ? "" : ` data-theme="${esc(ctx.config.theme)}"`;
  return `<!doctype html>
<html lang="en"${theme}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="docket-token" content="${esc(token)}">
<title>${esc(title)}</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body data-notify="${ctx.config.notifyNew}" data-sound="${ctx.config.notifySound}">
<div id="app">${body}</div>
<div class="news" aria-live="polite" hidden></div>
<div class="toasts" aria-live="polite"></div>
</body>
</html>`;
}
