import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AwayState } from "./away.ts";
import type { Backup, BackupState } from "./backup.ts";
import { bar, columns, combo, percent, ring, type Segment, stack, type TipLine } from "./charts.ts";
import { asks, byOrder, type Ctx, draftHref, getDraft, letters, openTickets, recentlyDone } from "./commands.ts";
import {
  type Config,
  DEFAULTS,
  type GithubQueryKey,
  REPO,
  repoTerms,
  type SlackChannel,
  type SlackChannelKey,
  slackSources,
} from "./config.ts";
import { costRows } from "./costs.ts";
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
  prOpen,
  type SourceRow,
  type StepRow,
  type Ticket,
  type WaitRow,
} from "./db.ts";
import { dids } from "./did.ts";
import { type FileEntry, fileHref, insideFolder, listFiles, separator, show, sizeText, ticketFolder } from "./files.ts";
import { groupTickets, isGrouped, type TicketGroup } from "./groups.ts";
import { span } from "./horizon.ts";
import { type IntervalKey, intervalText, KEEP_RANGE, ladder, minutes } from "./intervals.ts";
import { folds, itemDid, KIND_NAME, queued, replies, unplacedItems, unplacedWhy } from "./items.ts";
import { esc, renderLine, renderMarkdown } from "./markdown.ts";
import { type CostDay, cleared, costDays, firstHandled, HANDLED, throughput, worked } from "./overview.ts";
import type { Phone } from "./phones.ts";
import { pins } from "./pins.ts";
import type { PlacementRule } from "./placement.ts";
import { buildPlate, NEED_GROUPS, nextUp, GROUPS as PLATE_GROUPS, type PlateRow } from "./plate.ts";
import { modelName } from "./prices.ts";
import { neighbours } from "./reflect.ts";
import { teamOf, workspaceOf, workspacesByTeam } from "./slackteam.ts";
import { firstLine, isDoing, listSteps, progress } from "./steps.ts";
import { parseTable } from "./table.ts";
import * as usage from "./usage.ts";
import {
  cut,
  DocketError,
  githubName,
  githubRef,
  isDate,
  nowIso,
  nowTs,
  sinceDate,
  startOfDayIso,
  today,
} from "./util.ts";

export const BRAND = "Docket";

export type SyncState = {
  status: "idle" | "running" | "finished" | "failed";
  at: string | null;
  detail: string | null;
};
export type Live = {
  sync: SyncState;
  agent: SyncState;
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
type Stamp = [what: string, at: string];

type Need = {
  key: string;
  rank: number;
  since: string;
  verb: string;
  tone: Tone;
  title: string;
  sub: string;
  lead?: string;
  state?: string;
  oneLine?: string;
  body?: string;
  drafts?: string;
  ask: string;
  ticket: string | null;
  href: string | null;
  dim: string | null;
  group?: string;
  ok: { label: string; data: Data } | null;
  undo: Data | null;
  later: Later | null;
  drop?: Data;
  attach?: Data;
  question?: string;
  menu?: string[];
  opened?: true;
  text?: string;
  stamp: Stamp | null;
  stamps?: string;
  detach?: { id: number; ticket: string };
  id?: { shown: string | null; token: string };
  fyi?: boolean;
  pin?: false;
  panel?: string;
  ws?: string;
};

const NO_TEXT = "(no text)";
const MAX_TIMELINE = 200;
const LOG_SHOWN = 50;
const HANDLED_FLAT = 50;
export const MORE_PARTS = ["handled", "files", "log"] as const;
export type MorePart = (typeof MORE_PARTS)[number];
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
  todo: "violet",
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
  return times.flatMap(([what, at]) => (at ? [stampText(what, when(ctx, at))] : [])).join(" · ");
}

function stampText(what: string, at: string): string {
  return what === "" ? at : `${what} ${at}`;
}

function stampSpan(text: string): string {
  return text === "" ? "" : `<span class="stamps">${esc(text)}</span>`;
}

function rowSide(ctx: Ctx, stamp: Stamp | null, id: string | null, history = "", question = ""): string {
  const tip = history === "" ? "" : ` title="${esc(history)}"`;
  const time =
    stamp === null
      ? ""
      : `<span class="st-long">${esc(stampText(stamp[0], when(ctx, stamp[1])))}</span><span class="st-short">${esc(ago(ctx, stamp[1]))}</span>`;
  return `<span class="row-side"><span class="row-meta"><span class="row-stamp"${tip}>${time}</span><span class="row-id">${id === null ? "" : esc(id)}</span></span>${question}</span>`;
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

function revealButton(key: string, label: string): string {
  return `<button type="button" data-reveal="${esc(key)}" aria-expanded="false">${esc(label)}</button>`;
}

function revealBody(key: string, commands: string[]): string {
  return `<div class="reveal-body" data-reveal-body="${esc(key)}" hidden>${commands.map(codeBlock).join("")}</div>`;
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
  log: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  unlink:
    '<path d="m18.8 12.3 1.7-1.7a5 5 0 0 0-7.1-7.1l-1.7 1.7"/><path d="m5.2 11.7-1.7 1.7a5 5 0 0 0 7.1 7.1l1.7-1.7"/><path d="M8 2v3"/><path d="M2 8h3"/><path d="M16 19v3"/><path d="M19 16h3"/>',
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

function copyButton(text: string | null | undefined, key: string | null = "t"): string {
  if (!text?.trim()) return `<span class="ic ic-copy" aria-hidden="true"></span>`;
  return `<button type="button" class="ic ic-copy" title="Copy" aria-label="Copy"${dataAttrs({ copy: text, ...(key === null ? {} : { hotkey: key }) })}>${svg("copy")}</button>`;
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
    n.undo !== null
      ? iconButton("undo", "Undo", "u", n.undo)
      : n.ok === null
        ? `<span class="ic ic-ok" aria-hidden="true"></span>`
        : iconButton("ok", n.ok.label, "e", n.ok.data);
  const later = n.later;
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
    ...(later === null ? [] : [laterMenu(later)]),
    ...(target === null ? [] : [menuItem("open", "Open", { open: target }, "↵")]),
    ...(n.href !== null && /^https?:/.test(n.href)
      ? [menuItem("link", "Copy link", { copy: n.href, hotkey: "C" }, "C")]
      : []),
    ...(n.id === undefined ? [] : [copyId(n.id.token)]),
    ...(n.attach === undefined ? [] : [menuItem("link", "Attach to…", n.attach)]),
    ...(n.drop === undefined ? [] : [menuItem("ignore", "Drop", n.drop)]),
    ...(n.detach === undefined ? [] : [menuItem("unlink", "Detach", { act: "item-detach", ...n.detach })]),
    ...(n.menu ?? []),
  ];
  const more =
    items.length === 0
      ? `<span class="ic ic-more" aria-hidden="true"></span>`
      : `<details class="menu" data-key="menu-${esc(scope + n.key)}"><summary class="ic ic-more" title="More" aria-label="More">${svg("more")}</summary><div class="menu-pop">${items.join("")}</div></details>`;
  return `<span class="rail">${first}${copyButton(n.text)}${more}</span>`;
}

function laterMenu(later: Later): string {
  const choices = LATER_CHOICES[later.act].map((f) =>
    menuItem("later", LATER_TEXT[later.act][f] ?? f, { act: later.act, ...later.data, for: f }),
  );
  return `<details class="submenu"><summary>${svg("later")}<span>Later</span></summary><div class="submenu-items">${choices.join("")}</div></details>`;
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

function threadText(ctx: Ctx, i: ItemRow): { body?: string } {
  const thread = replies(ctx.db, i.id);
  if (thread.length < 2) return moreText(i);
  const said = thread.map((r) => `**${r.author ?? "someone"}** · ${when(ctx, r.at)}\n\n${r.text}`);
  return { body: said.join("\n\n") };
}

function moreText(i: ItemRow): { body?: string } {
  return i.body !== null && !flat(i.title ?? "").includes(flat(i.body)) ? { body: i.body } : {};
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

function slackParts(i: ItemRow): { where: string | null; text: string } | null {
  if (i.source !== "slack" || i.title === null || i.author === null) return null;
  const who = `${i.author}: `;
  if (i.title.startsWith(who)) return { where: null, text: i.title.slice(who.length) };
  const at = i.title.indexOf(` · ${who}`);
  if (at <= 0) return null;
  return { where: i.title.slice(0, at), text: i.title.slice(at + 3 + who.length) };
}

function itemTitle(i: ItemRow): string {
  const slack = slackParts(i);
  if (slack !== null) return slack.text;
  const title = i.title?.trim() ?? "";
  if (title.endsWith(":")) return `${title} ${flat(i.body ?? "").slice(0, 200) || NO_TEXT}`;
  if (title !== "") return title;
  if (!/^https?:/.test(i.ref)) return i.ref;
  return githubName(i.ref) ?? [NO_TEXT, i.author].filter(Boolean).join(" · ");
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
  const list: Need[] = items.map((i) => itemNeed(ctx, i));
  const rowKeys = new Set(items.filter((i) => itemOpen(ctx, i) && !queued(i)).flatMap((i) => [i.ref, i.url ?? i.ref]));
  for (const d of matches) list.push(matchNeed(ctx, d));
  for (const d of unsent) {
    if (d.item === null || !rowKeys.has(d.item)) list.push(sendNeed(ctx, d));
  }
  for (const w of waits) list.push(waitNeed(ctx, w));
  for (const t of tickets) {
    const page = `/t/${encodeURIComponent(t.id)}`;
    if (asks(t.gate)) {
      const gateDid = dids(ctx.db).ticket("gate", t.id);
      list.push({
        key: `gate-${t.id}`,
        rank: 7,
        since: t.updated_at ?? now,
        stamp: ["", t.updated_at ?? now],
        verb: "Approve",
        tone: "amber",
        title: `<span class="need-title">${line(ctx, t.gate ?? "")}</span>`,
        text: t.gate ?? "",
        sub: line(ctx, t.title ?? "", 80),
        question: askChips("Approve?", [
          answerChip("Yes", { act: "gate", ticket: t.id, answer: "yes", did: gateDid }, "y"),
          answerChip("No", { act: "gate", ticket: t.id, answer: "no", did: gateDid }, "n"),
        ]),
        ask: "",
        ticket: t.id,
        id: { shown: gateDid, token: gateDid },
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
      stamp: ["answered", e.created_at],
      verb: "Approve",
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
  const byPin = pinOrder(pins(ctx.db));
  return list.sort(
    (a, b) => byPin(a, b) || a.rank - b.rank || a.since.localeCompare(b.since) || a.key.localeCompare(b.key),
  );
}

function pinOrder(pinned: Map<string, string>): (a: Need, b: Need) => number {
  return (a, b) => {
    const pa = pinned.get(a.key);
    const pb = pinned.get(b.key);
    if (pa === pb) return 0;
    if (pa === undefined) return 1;
    if (pb === undefined) return -1;
    return pa < pb ? -1 : 1;
  };
}

function pinnedFirst(pinned: Map<string, string>, rows: Need[]): Need[] {
  return rows.toSorted(pinOrder(pinned));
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
    id: draftIdShown(ctx, d),
    rank: 2,
    since: d.send_at ?? d.created_at ?? now,
    stamp: ["", d.created_at ?? now],
    verb: "Send",
    tone: "teal",
    title: oneLine ? title + noLink : title,
    sub,
    ...(oneLine ? { oneLine: sourceText(source) } : {}),
    body: d.body,
    text: d.sent_text ?? d.body,
    ...more,
    ask: askChips("", [verdictPill(d), oneLine ? "" : noLink]),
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
    id: draftIdShown(ctx, d),
    rank: 3,
    since: d.posted_at ?? nowIso(ctx.now),
    stamp: ["sent", d.posted_at ?? nowIso(ctx.now)],
    verb: pr === null ? "Sent?" : "Reviewed?",
    tone: pr === null ? "blue" : "violet",
    title: pr === null ? `<span class="need-title">“${text}”</span>` : linker(ctx)(d.match_ref, pr, "need-title"),
    sub: pr === null ? "" : `“${text}”`,
    ...(pr === null ? { oneLine: "" } : {}),
    question: askChips(`Your draft ${line(ctx, d.label)}${esc(where)}?${verdictClash(d)}`, [
      answerChip("Yes", { ...proposal, answer: "yes" }, "y"),
      answerChip("No", { ...proposal, answer: "no" }, "n"),
    ]),
    ask: "",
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
  const draft = drafts.length === 1 ? drafts[0] : undefined;
  const sendable = draft?.status === "draft" && draft.match_ref === null ? draft : undefined;
  const ws = i.source === "slack" ? workspace(ctx, url) : null;
  const source = [
    slackParts(i)?.where ?? githubRef(url) ?? i.source,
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
    id: { shown: itemDid(ctx.db, i), token: itemDid(ctx.db, i) },
    rank: v.rank,
    since: i.first_seen,
    stamp: i.closed_at === null ? ["", i.first_seen] : [i.ignored !== null ? "dropped" : "done", i.closed_at],
    verb: v.verb,
    tone: v.tone,
    title: (oneLine ? avatar(i.avatar) : "") + linker(ctx)(url, withoutTicket(itemTitle(i), i.ticket_id), "need-title"),
    sub: avatar(i.avatar) + sourceLine(source),
    ...(oneLine ? { oneLine: sourceText([...source, ...drafts.map((d) => `draft ${d.label}`)]) } : {}),
    ...threadText(ctx, i),
    ...draftMore(ctx, drafts, true),
    question: itemAsk(ctx, i),
    ask: draftChips(ctx, drafts, !oneLine, sendable === undefined),
    ticket: i.ticket_id,
    href: url,
    dim,
    ok:
      sendable !== undefined
        ? { label: "Sent", data: { act: "sent", ticket: draftOwner(sendable), label: sendable.label } }
        : { label: "Done", data: { act: "item-done", id: i.id } },
    undo: dim === null ? null : { act: itemUndo(i), id: i.id },
    later: dim === null ? { act: "item-snooze", data: { id: i.id } } : null,
    text: draft === undefined ? i.body?.trim() || itemTitle(i) : (draft.sent_text ?? draft.body),
    ...(i.ignored === null ? { drop: { act: "item-ignore", id: i.id } } : {}),
    ...(i.ticket_id !== null
      ? { detach: { id: i.id, ticket: i.ticket_id } }
      : i.ignored === null
        ? { attach: { act: "item-attach", id: i.id, title: itemTitle(i), ask: "Attach to ticket", pick: "ticket" } }
        : {}),
    stamps: stamps(ctx, [
      ["", i.first_seen],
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
    id: { shown: dids(ctx.db).row("wait", w.id), token: dids(ctx.db).row("wait", w.id) },
    rank: 6,
    since: w.asked_at,
    stamp:
      w.closed_at !== null
        ? [w.dropped_at === null ? "answered" : "dropped", w.closed_at]
        : w.pinged_at !== null
          ? ["pinged", w.pinged_at]
          : ["", w.asked_at],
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
      ["", w.asked_at],
      ["pinged", w.pinged_at],
      [w.dropped_at === null ? "answered" : "dropped", w.closed_at],
    ]),
    ...(ws === null ? {} : { ws }),
  };
}

function needRow(ctx: Ctx, n: Need, pinned: boolean, showVerb: boolean | "inline" = true, scope = ""): string {
  const target = n.href === null ? null : appHref(ctx, n.href).href;
  const href = target === null ? "" : ` data-href="${esc(target)}"`;
  const question = n.question ?? "";
  const oneLine = n.oneLine !== undefined && question === "";
  const dimLabel = n.dim === null ? "" : `<span class="dim-label">${esc(n.dim)}</span>`;
  const finished = n.dim !== null && ["done", "answered", "dropped", "sent", "yes", "no"].includes(n.dim);
  const pinOn = pinned && !finished;
  const pin = pinOn ? `<span class="pinmark" title="Pinned">${svg("pin")}</span>` : "";
  const cls = `need tone-${n.tone}${n.state ? ` ${n.state}` : ""}${n.opened ? " open" : ""}${oneLine ? " one-line" : ""}${n.dim === null ? "" : " is-dim"}${finished ? " is-done" : ""}${pinOn ? " pinned" : ""}`;
  const panel =
    n.panel === undefined ? "" : ` data-tab-panel="${n.panel}"${n.panel.split(" ").includes("open") ? "" : " hidden"}`;
  const fold = ` data-fold-key="nfold-${esc(scope + n.key)}"`;
  const caret =
    n.lead ??
    `<button type="button" class="n-caret" data-fold-toggle aria-expanded="${n.opened ? "true" : "false"}" title="Show more · space" aria-label="Show more">${svg("down")}</button>`;
  const verb = showVerb === "inline" ? `<span class="verb verb-inline">${esc(n.verb)}</span>` : "";
  const hover = n.oneLine ? ` title="${esc(n.oneLine)}"` : "";
  const subText = [dimLabel, n.sub].filter((part) => part !== "").join(" · ");
  const sub = oneLine || subText === "" ? "" : `<span class="need-sub"><span class="sub-text">${subText}</span></span>`;
  const main = `<span class="need-main"${hover}><span class="need-line">${pin}${verb}${n.title}${oneLine ? dimLabel : ""}</span>${sub}</span>`;
  const ask = n.ask === "" ? "" : `<div class="n-ask">${n.ask}</div>`;
  const body = n.body === undefined ? "" : `<div class="n-body md">${markdown(ctx, n.body)}</div>`;
  const inside = body + (n.drafts ?? "") + rowCost(ctx, n.id?.token);
  const more = inside === "" ? "" : `<div class="n-more">${inside}</div>`;
  const ws = n.ws === undefined ? "" : ` data-ws="${esc(n.ws)}"`;
  return `<li class="${cls}" data-key="${esc(scope + n.key)}"${href}${panel}${fold}${ws}>
${caret}
${showVerb === true ? `<span class="verb">${esc(n.verb)}</span>` : ""}
${main}
${rowSide(ctx, n.stamp, n.id?.shown ?? null, n.stamps, question)}
${rail(finished ? { ...n, pin: false } : n, pinOn, target, scope)}
${ask}${more}
</li>`;
}

function needsYou(n: Need): boolean {
  return n.dim === null && n.fyi !== true;
}

function needCounts(list: Need[]): Map<string, Need[]> {
  const byTicket = new Map<string, Need[]>();
  for (const n of list) {
    if (!needsYou(n) || n.ticket === null) continue;
    byTicket.set(n.ticket, [...(byTicket.get(n.ticket) ?? []), n]);
  }
  return byTicket;
}

function progressView(done: number, total: number, big: boolean, closed = false): string {
  const pct = closed ? 100 : percent(done, total);
  const complete = closed || (total > 0 && done === total);
  const graphic = big ? bar(pct) : ring(pct, 20, 3.5, complete);
  const steps = total === 0 ? "" : `<span class="chip tone-grey steps-n">${done}/${total}</span>`;
  const text = total === 0 && !closed ? `<span class="frac">–</span>` : `<span class="pct">${pct}%</span>${steps}`;
  return `<span class="t-progress${big ? " big" : ""}${complete ? " complete" : ""}">${graphic}<span class="p-text">${text}</span></span>`;
}

function rangeControl(c: Config): string {
  return segmented(
    "horizon",
    c.horizon,
    [
      ["week", "Week"],
      ["month", "Month"],
      ["all", "All"],
    ],
    "compact",
  );
}

function prChip(ctx: Ctx, i: ItemRow, home: string | null): string {
  const [repo, n] = githubRef(i.url)?.split("#") ?? [];
  const label = n === undefined ? "PR" : repo === home ? `#${n}` : `${repo?.split("/")[1]}#${n}`;
  return linker(ctx)(i.url, label, `chip tone-${prTone(i.state).tone}`, i.state ? `${label} ${i.state}` : "");
}

function prChips(ctx: Ctx, t: Ticket, prs: ItemRow[], max = MAX_PR_CHIPS): string {
  const shown = prs
    .slice(0, max)
    .map((i) => prChip(ctx, i, t.repo))
    .join("");
  const rest = prs.slice(max);
  if (rest.length === 0) return shown;
  return `${shown}<details class="menu chip-more" data-key="prs-${esc(t.id)}"><summary class="chip" title="${rest.length} more PRs">+${rest.length}</summary><div class="menu-pop chip-pop">${rest.map((i) => prChip(ctx, i, t.repo)).join("")}</div></details>`;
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
      t,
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
  return `<li class="ticket${done ? " is-closed" : ""}" data-key="t-${esc(t.id)}" data-id="${esc(t.id)}" data-href="/t/${encodeURIComponent(t.id)}" data-open="${esc(homeHref("tickets", { ticket: t.id }))}"${drag}>
<div class="t-top">${priorityMark(t.tracker_priority)}${ticketLink(t.id)}<span class="t-title">${line(ctx, t.title ?? "")}</span>${needPill(needing)}</div>
<div class="t-meta">${progressView(p.done, p.total, false, done)}<span class="t-next">${line(ctx, next || "–", 160)}</span><span class="chips">${chips}</span></div>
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

function openTabs(group: string, open: number, total: number): string {
  return tabBar(group, [
    { name: "open", label: "Open", count: open },
    { name: "all", label: "All", count: total },
  ]);
}

function openRows(open: number): string {
  return open === 0 ? `<li class="empty" data-tab-panel="open">—</li>` : "";
}

function draftButtons(d: DraftRow, cls: string, copy: boolean, mark: boolean): string {
  const which = { ticket: draftOwner(d), label: d.label };
  const done = !mark
    ? ""
    : d.status === "draft"
      ? button("Sent", { act: "sent", ...which }, { cls: `${cls} primary`.trim(), disabled: d.match_ref !== null })
      : d.status === "dropped"
        ? ""
        : button("Not sent", { act: "draft-unsent", ...which }, { cls });
  return `${copy ? copyButton(d.sent_text ?? d.body, null) : ""}${done}`;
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
      `<li><code class="d-path" title="${esc(c.path)}:${c.line}"><bdi dir="ltr">${esc(c.path)}:${c.line}</bdi></code><div class="d-cbody md">${markdown(ctx, c.body)}</div>${copyButton(c.body, null)}</li>`,
  );
  return `<ul class="d-comments">${rows.join("")}</ul>`;
}

function ticketDraftKey(d: DraftRow): string {
  return d.ticket_id === null ? `${d.item}-${d.label}` : d.label;
}

function itemName(item: string | null): string | null {
  return githubRef(item) ?? item;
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

function draftChips(ctx: Ctx, drafts: DraftRow[], labels: boolean, mark: boolean): string {
  if (drafts.length === 0) return "";
  return drafts
    .map((d) =>
      askChips("", [
        labels
          ? `<a class="chip tone-${d.status === "draft" ? "teal" : "grey"}" href="${esc(draftHref(d))}" title="draft">${line(ctx, d.label, 40)}</a>`
          : "",
        verdictPill(d),
        draftButtons(d, "chip-btn", drafts.length > 1, mark),
      ]),
    )
    .join("");
}

function draftStamps(ctx: Ctx, d: DraftRow): string {
  return stamps(ctx, [
    ["", d.created_at],
    ["send", d.status === "draft" ? d.send_at : null],
    ["sent", d.posted_at],
    ["dropped", d.dropped_at],
  ]);
}

function draftIdShown(ctx: Ctx, d: DraftRow): { shown: string; token: string } {
  const id = dids(ctx.db).row("draft", d.id);
  return { shown: id, token: id };
}

const DRAFT_DIM: Record<string, string> = { posted: "sent", answered: "answered", dropped: "dropped" };

function draftNeed(ctx: Ctx, d: DraftRow): Need {
  const draft = { ticket: draftOwner(d), label: d.label };
  const url = draftUrl(ctx, d);
  const open = d.status === "draft";
  const verdict = verdictPill(d);
  const remove = menuItem("trash", "Remove", { act: "draft-remove", ...draft, confirm: `Remove draft "${d.label}"?` });
  return {
    key: `td-${ticketDraftKey(d)}`,
    id: draftIdShown(ctx, d),
    rank: 2,
    since: d.posted_at ?? d.created_at ?? nowIso(ctx.now),
    stamp:
      d.status === "dropped" && d.dropped_at !== null
        ? ["dropped", d.dropped_at]
        : d.posted_at !== null
          ? ["sent", d.posted_at]
          : ["", d.created_at ?? nowIso(ctx.now)],
    verb: open ? "Draft" : d.status === "dropped" ? "Dropped" : "Sent",
    tone: open ? "teal" : "grey",
    title:
      url === null ? `<span class="need-title">${line(ctx, d.label)}</span>` : linker(ctx)(url, d.label, "need-title"),
    sub: sourceLine([d.channel, githubRef(d.item)]),
    body: d.sent_text ?? d.body,
    ...draftMore(ctx, [d], false),
    ask: verdict === "" ? "" : askChips("", [verdict]),
    ticket: null,
    href: url,
    dim: open ? null : (DRAFT_DIM[d.status] ?? d.status),
    ok: open && d.match_ref === null ? { label: "Sent", data: { act: "sent", ...draft } } : null,
    undo: open ? null : { act: d.status === "dropped" ? "draft-restore" : "draft-unsent", ...draft },
    later: open ? { act: "draft-later", data: draft } : null,
    ...(open ? { drop: { act: "draft-drop", ...draft } } : {}),
    text: d.sent_text ?? d.body,
    stamps: draftStamps(ctx, d),
    pin: false,
    menu: [
      menuItem("edit", "Rename", { act: "draft-rename", ...draft, ask: "Label", "ask-value": d.label }),
      ...(open || d.status === "dropped" ? [remove] : []),
    ],
  };
}

function draftRow(ctx: Ctx, d: DraftRow, opened = false): string {
  return needRow(ctx, { ...draftNeed(ctx, d), ...(opened ? { opened: true as const } : {}) }, false);
}

type TicketTab = { name: string; label: string; tickets: Ticket[] };

function ticketGroup(g: TicketGroup<Ticket>, row: (t: Ticket) => string, needing: Map<string, Need[]>): string {
  const need = needPill(g.tickets.flatMap((t) => needing.get(t.id) ?? []));
  return `<details class="tgroup" data-group="${esc(g.name)}" open><summary><span class="g-label">${esc(g.name)}</span><span class="count">${g.tickets.length}</span>${need}</summary><ul class="rows ticket-list">${g.tickets.map(row).join("")}</ul></details>`;
}

function ticketList(ctx: Ctx, tab: TicketTab, needing: Map<string, Need[]>, grouped: boolean): string {
  const done = tab.name === "done";
  const places = new Map(tab.tickets.map((t, i) => [t.id, i + 1]));
  const row = (t: Ticket) => ticketRow(ctx, t, done, needing.get(t.id) ?? [], places.get(t.id));
  if (tab.tickets.length === 0)
    return `<ul class="rows ticket-list" data-tab-panel="${esc(tab.name)}"><li class="empty">—</li></ul>`;
  if (!grouped)
    return `<ul class="rows ticket-list" data-tab-panel="${esc(tab.name)}">${tab.tickets.map(row).join("")}</ul>`;
  const groups = groupTickets(ctx.config.ticketGroups, tab.tickets).map((g) => ticketGroup(g, row, needing));
  return `<div class="ticket-groups" data-tab-panel="${esc(tab.name)}">${groups.join("")}</div>`;
}

function ticketTabs(ctx: Ctx, tickets: Ticket[]): TicketTab[] {
  return [
    ...ctx.config.openDirs.map((dir) => ({
      name: dir,
      label: DIR_LABEL[dir] ?? dir,
      tickets: tickets.filter((t) => t.dir === dir),
    })),
    { name: "done", label: "Done", tickets: recentlyDone(ctx) },
  ];
}

function ticketsSection(ctx: Ctx, groups: TicketTab[], needing: Map<string, Need[]>): string {
  const grouped = isGrouped(
    ctx.config.ticketGroups,
    groups.filter((g) => g.name !== "done").flatMap((g) => g.tickets),
  );
  const lists = groups.map((g) => ticketList(ctx, g, needing, grouped)).join("");
  const parts = groups
    .filter((g) => g.tickets.length > 0 || g.name === "done")
    .map((g) => ({
      name: g.name,
      label: g.label,
      count: g.tickets.length,
      tone: DIR_TONE[g.name] ?? "grey",
      grow: g.name === "done" ? 0 : g.tickets.length,
    }));
  return `<div class="tickets">${stack(parts, "tickets")}${lists}</div>`;
}

function unplacedTab(ctx: Ctx, items: ItemRow[]): string {
  if (items.length === 0) return `<p class="empty">No unplaced items</p>`;
  const pinned = pins(ctx.db);
  const rows = pinnedFirst(
    pinned,
    items.map((i) => itemNeed(ctx, i)),
  )
    .map((n) => listRow(ctx, "unplaced", n, pinned.has(n.key), false))
    .join("");
  return `<ul class="rows needs-list">${rows}</ul>`;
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
  due: { verb: "Due", tone: "green" },
  stalled: { verb: "Stalled", tone: "orange" },
  dated: { verb: "Dated", tone: "teal" },
  later: { verb: "Later", tone: "grey" },
  next: { verb: "Next", tone: "grey" },
  tidy: { verb: "Fix ticket", tone: "amber" },
  todo: { verb: "To do", tone: "grey" },
};

function plateNeed(ctx: Ctx, r: PlateRow): Need {
  const page = r.ticket === null ? null : `/t/${encodeURIComponent(r.ticket)}`;
  const look = PLATE_VERB[r.group] ?? { verb: r.group, tone: "grey" };
  const s =
    r.kind === "step"
      ? one<StepRow>(
          ctx.db,
          "SELECT step.* FROM did JOIN step ON step.id = did.row WHERE did.id = ? AND did.kind = 'step' AND did.gone_at IS NULL",
          Number(r.id.slice(2)),
        )
      : undefined;
  const step = s === undefined ? null : { ticket: s.ticket_id, n: r.id, did: r.id };
  return {
    key: r.key,
    rank: 0,
    since: r.since,
    stamp:
      s === undefined || r.group === "stalled" || r.group === "due"
        ? [r.kind === "ticket" ? "updated" : r.group === "stalled" ? "quiet since" : "", r.since]
        : stepStamp(s),
    verb: look.verb,
    tone: look.tone,
    title: `<span class="need-title">${line(ctx, r.text)}</span>`,
    text: r.more === undefined ? r.text : `${r.text}\n\n${r.more}`,
    sub: r.more === undefined ? "" : line(ctx, r.more),
    ...(r.more === undefined ? { oneLine: r.text } : {}),
    ask: "",
    ticket: r.ticket,
    href: page,
    dim: null,
    ok: step === null ? null : { label: "Done", data: { act: "step-done", ...step } },
    undo: null,
    later:
      ["dated", "later", "due", "stalled"].includes(r.group) && step !== null
        ? { act: "row-later", data: { row: r.id } }
        : null,
    ...(step === null ? {} : { drop: { act: "step-remove", ...step } }),
    id: { shown: r.id, token: r.id },
    pin: false,
  };
}

function eventRow(ctx: Ctx, e: EventRow, showTicket: boolean, max: number | null = null, tab = ""): string {
  const link = linker(ctx);
  const tone = EVENT_TONE[e.kind] ?? "grey";
  const whole = e.kind === "answer" ? e.text.replace("\n", " → ") : e.text;
  const text = max === null ? whole : cut(whole, max);
  const hover = text === whole ? "" : ` title="${esc(whole)}"`;
  const open =
    tab === "" || e.ticket_id === null
      ? ` data-anchor="ev-${e.id}"`
      : ` data-key="ev-${e.id}" data-open="${esc(homeHref(tab, { ticket: e.ticket_id }))}"`;
  return `<li class="event"${hover}${open}><span class="dot tone-${tone}"></span><span class="ts">${esc(e.ts.length > 10 && e.ts.startsWith(today(ctx.now, ctx.config.timezone)) ? e.ts.slice(11) : e.ts.slice(5))}</span>${showTicket ? ticketLink(e.ticket_id) : ""}<span class="e-text">${line(ctx, text)}</span>${e.ref ? link(e.ref, "↗", "e-ref") : ""}${copyButton(whole)}</li>`;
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

const WORST: ChipState[] = ["bad", "warn", "ok", "idle"];

function syncState(ctx: Ctx, live: Live): ChipState {
  const states = new Set<ChipState>([
    ...live.sources.map((s) =>
      sourceState(ctx, one<SourceRow>(ctx.db, "SELECT * FROM source WHERE name = ?", s.name), s.running),
    ),
    live.agentBusy ? "busy" : AGENT_STATE[live.agent.status],
    ...(backupState(ctx)?.error ? ["bad" as const] : []),
  ]);
  if (live.sync.status === "running" || states.has("busy")) return "busy";
  return WORST.find((w) => states.has(w)) ?? "idle";
}

function failure(key: string, since: string, title: string, error: string, menu: string[]): Need {
  return {
    key,
    rank: 0,
    since,
    stamp: ["failed", since],
    verb: "Failed",
    tone: "red",
    title: `<span class="need-title">${esc(title)}</span>`,
    text: error,
    sub: esc(error),
    ask: "",
    ticket: null,
    href: null,
    dim: null,
    ok: null,
    undo: null,
    later: null,
    pin: false,
    menu: [...menu, menuItem("gear", "Settings", { open: "/?panel=settings" })],
  };
}

function syncFailures(ctx: Ctx, live: Live): Need[] {
  const running = new Set(live.sources.filter((s) => s.running).map((s) => s.name));
  const sources = live.sources
    .map((l) => one<SourceRow>(ctx.db, "SELECT * FROM source WHERE name = ?", l.name))
    .filter((s): s is SourceRow => s !== undefined && s.last_error !== null && !running.has(s.name))
    .map((s) =>
      failure(`fail-${s.name}`, s.last_sync, `${sourceLabel(s.name)} sync`, s.last_error ?? "", [
        menuItem("sync", "Sync now", { act: "sync", what: "sources" }),
      ]),
    );
  const a = live.agent;
  const agent =
    a.status === "failed" && !live.agentBusy
      ? [
          failure("fail-agent", a.at ?? "", "Agent sync", a.detail ?? "failed", [
            menuItem("sync", "Run agent", { act: "sync", what: "agent" }),
          ]),
        ]
      : [];
  const backup = backupState(ctx);
  const saved =
    backup?.error == null
      ? []
      : [
          failure("fail-backup", backup.at ?? "", "Backup", backup.error, [
            menuItem("sync", "Back up now", { act: "backup" }),
          ]),
        ];
  return [...sources, ...agent, ...saved];
}

function syncControl(ctx: Ctx, live: Live): string {
  const sync = live.sync;
  const running = sync.status === "running";
  const failed = sync.status === "failed";
  const state = failed ? "bad" : syncState(ctx, live);
  const title = running ? "Syncing" : "Sync sources";
  const started = running && sync.at ? ` data-started="${esc(sync.at)}"` : "";
  const off = running ? " disabled" : "";
  const item = (what: string, label: string) =>
    `<button type="button" data-act="sync" data-what="${what}"${off}><span>${label}</span></button>`;
  return `<div class="sync"${started}><button type="button" class="ic ic-sync sync-btn sync-${state}" data-act="sync" data-what="sources" title="${esc(title)}" aria-label="${running ? "Syncing" : "Sync sources"}"${off}>${svg("sync")}</button><details class="menu sync-menu" data-key="sync-menu"><summary class="ic sync-more" title="Sync" aria-label="Sync options">${svg("down")}</summary><div class="menu-pop">${item("sources", "Sources")}${item("agent", "Agent")}${item("all", "All")}</div></details></div>`;
}

function searchBox(scoped: boolean): string {
  const scope = scoped
    ? `<label class="scope" title="Off: search the open ticket only"><input type="checkbox" role="switch" data-search-all checked><span class="scope-track"></span>Everywhere</label>`
    : "";
  return `<div class="search${scoped ? " scoped" : ""}" role="search"><input type="search" data-search-box placeholder="Search" aria-label="Search" autocomplete="off" spellcheck="false">${scope}<div class="search-pop" role="listbox" hidden></div></div>`;
}

function header(ctx: Ctx, live: Live, needCount = 0, home: Home | null = null): string {
  const panelLink = (panel: Panel, label: string, cls: string) => {
    const on = home?.panel === panel;
    return `<a class="${cls}${on ? " on" : ""}" href="${esc(panelHref(home, on ? null : panel))}" title="${label}" aria-label="${label}" aria-pressed="${on}">${svg(panel === "log" ? "log" : "gear")}</a>`;
  };
  return `<header class="top">
<a class="brand" href="/"><span class="logo">${svg("logo")}</span>${BRAND}${needCount > 0 ? `<span class="count hot" title="needs you">${needCount}</span>` : ""}</a>
<div class="sources"></div>
${searchBox(true)}
<div class="top-tools">${syncControl(ctx, live)}${panelLink("log", "Log", "gear log-btn")}${panelLink("settings", "Settings", "gear")}</div>
</header>`;
}

function panelHref(home: Home | null, panel: Panel | null, day: string | null = null): string {
  const q = new URLSearchParams();
  if (home !== null) {
    q.set("tab", home.tab);
    if (home.item !== null) q.set("item", String(home.item));
    else if (home.ticket !== null) q.set("t", home.ticket);
  }
  if (panel !== null) q.set("panel", panel);
  if (panel === "log" && day !== null) q.set("day", day);
  return `/?${q}`;
}

function drawer(home: Home, title: string, body: string): string {
  return `<aside class="drawer" data-drawer="${home.panel}" aria-label="${esc(title)}">
<div class="drawer-grip" role="separator" aria-orientation="vertical" aria-label="Resize the panel" data-drawer-grip></div>
<div class="drawer-body" data-keep-scroll data-key="drawer-${home.panel}">${body}</div>
</aside>`;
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

function stepMenu(ticket: string, s: StepRow, did: string): string[] {
  const step = { ticket, n: did, did };
  if (s.dropped_at !== null) return [menuItem("undo", "Bring back", { act: "row-reopen", row: did })];
  const state =
    s.done_at !== null
      ? []
      : isDoing(s)
        ? [menuItem("undo", "Not started", { act: "step-unstart", ...step })]
        : [menuItem("right", "Start", { act: "step-start", ...step })];
  return [
    menuItem("edit", "Edit", { act: "step-edit", ...step, ask: "Step", "ask-value": s.title }),
    ...state,
    menuItem("ignore", "Drop", { act: "step-remove", ...step }),
  ];
}

function stepStamp(s: StepRow): Stamp {
  if (s.dropped_at !== null) return ["dropped", s.dropped_at];
  if (s.done_at !== null) return ["done", s.done_at];
  if (isDoing(s) && s.started_at !== null) return ["started", s.started_at];
  return ["", s.created_at];
}

function stepRow(ctx: Ctx, ticket: string, s: StepRow): string {
  const did = dids(ctx.db).row("step", s.id);
  const step = { ticket, n: did };
  const about = firstLine(s.description);
  const doing = isDoing(s) ? pill("doing", "blue") : "";
  const on = s.on_date === null || s.done_at !== null ? "" : pill(`on ${s.on_date}`, "teal");
  const evidence = s.evidence ? linker(ctx)(s.evidence, "↗", "e-ref") : "";
  const row: Need = {
    key: `s-${s.id}`,
    rank: 0,
    since: s.created_at,
    stamp: stepStamp(s),
    stamps: stamps(ctx, [
      ["", s.created_at],
      ["started", s.started_at === s.done_at ? null : s.started_at],
      ["done", s.done_at],
      ["dropped", s.dropped_at],
    ]),
    verb: "",
    tone: "grey",
    lead: `<span class="check" data-n="${s.n ?? "–"}"></span>`,
    state: s.dropped_at !== null ? "dropped" : s.done_at !== null ? "done" : isDoing(s) ? "doing" : "",
    title: `<span class="need-title">${line(ctx, s.title)}</span>${doing}${on}${evidence}`,
    sub: about === null ? "" : line(ctx, about),
    ...(s.description !== null && s.description.trim() !== about ? { body: s.description } : {}),
    text: s.description === null ? s.title : `${s.title}\n\n${s.description}`,
    ask: "",
    ticket: null,
    href: null,
    dim: null,
    ok: s.dropped_at !== null || s.done_at !== null ? null : { label: "Done", data: { act: "step-done", ...step } },
    undo: s.done_at !== null && s.dropped_at === null ? { act: "step-undo", ...step } : null,
    later: null,
    pin: false,
    ...(s.done_at === null && s.dropped_at === null ? {} : { panel: "all" }),
    ...(did === "d#?" ? {} : { id: { shown: did, token: did } }),
    menu: stepMenu(ticket, s, did),
  };
  return needRow(ctx, row, false, false);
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
  const full = join(ticketFolder(ctx.files, id), f.path);
  return `<li class="file" data-anchor="f-${esc(f.path)}"><a class="f-path" href="${esc(fileHref(id, f.path))}">${esc(baseName(f.path))}</a><span class="f-size">${sizeText(f.size)}</span><span class="ts" title="${esc(f.modified)}">${ago(ctx, f.modified)}</span>${copyButton(full, null)}</li>`;
}

function moreAttr(id: string, part: MorePart, content: unknown, dir = ""): string {
  const v = createHash("sha1").update(JSON.stringify(content)).digest("hex").slice(0, 10);
  const q = new URLSearchParams({ ...(dir === "" ? {} : { dir }), v });
  return ` data-more="${esc(`/t/${encodeURIComponent(id)}/more/${part}?${q}`)}"`;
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
  const more = moreAttr(id, "files", [inside, today(ctx.now, ctx.config.timezone)], d.path);
  return `<li class="folder"><details data-key="folder-${esc(id)}/${esc(d.path)}"${more}><summary class="file"><span class="f-path">${esc(d.name)}/</span><span class="f-count">${count}</span><span class="f-size">${sizeText(size)}</span><span class="ts" title="${esc(latest)}">${ago(ctx, latest)}</span>${copyButton(null)}</summary></details></li>`;
}

function fileList(ctx: Ctx, id: string, d: Folder): string {
  const rows = [
    ...d.files.sort(readmeFirst).map((f) => fileRow(ctx, id, f)),
    ...d.folders.sort((a, b) => a.name.localeCompare(b.name)).map((x) => folderRow(ctx, id, x)),
  ];
  return `<ul class="rows files">${rows.join("")}</ul>`;
}

function filesSection(ctx: Ctx, id: string, files: FileEntry[]): string {
  return section(
    "Files",
    files.length,
    fileList(ctx, id, fileTree(files)),
    "files-sec",
    copyButton(ticketFolder(ctx.files, id), null),
  );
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
  return `${header(ctx, live)}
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
  return `${header(ctx, live)}
${head}
<main class="draft-view"><ul class="rows needs-list">${draftRow(ctx, d, true)}</ul></main>`;
}

export type Panel = "log" | "settings";
export type Home = {
  tab: string;
  ticket: string | null;
  item: number | null;
  day: string | null;
  panel: Panel | null;
};

const HOME_TABS = [
  { name: "inbox", label: "Inbox" },
  { name: "tickets", label: "Tickets" },
  { name: "prs", label: "PRs" },
  { name: "unplaced", label: "Unplaced" },
] as const;

const MAX_LOG_LINE = 200;

const PR_LANES: { label: string; verbs: string[] }[] = [
  { label: "Ship", verbs: ["Approved"] },
  { label: "Fix", verbs: ["Fix PR", "Comments"] },
  { label: "Waiting on review", verbs: ["In review", "Draft", "Linked"] },
];

function homeHref(tab: string, at: { ticket?: string | null; item?: number | null; row?: string }): string {
  const q = new URLSearchParams({ tab });
  if (at.item !== undefined && at.item !== null) q.set("item", String(at.item));
  else if (at.ticket !== undefined && at.ticket !== null) q.set("t", at.ticket);
  if (at.row !== undefined) q.set("row", at.row);
  return `/?${q}`;
}

function itemId(n: Need): number | null {
  return n.key.startsWith("item-") ? Number(n.key.slice(5)) : null;
}

function opens(tab: string, n: Need): string {
  const item = itemId(n);
  const at = n.ticket === null && item !== null ? { item } : { ticket: n.ticket, row: n.key };
  return n.ticket === null && item === null ? "" : ` data-open="${esc(homeHref(tab, at))}"`;
}

function listRow(ctx: Ctx, tab: string, n: Need, pinned: boolean, placed = true): string {
  const where =
    n.ticket === null
      ? itemId(n) === null || !placed
        ? ""
        : `<span class="unplaced">Unplaced</span>`
      : ticketLink(n.ticket);
  const { oneLine: _, ...rest } = n;
  const row = { ...rest, ticket: null, sub: [where, n.sub].filter((p) => p !== "").join(" · ") };
  const group = n.group === undefined ? "" : ` data-need-group="${esc(n.group)}"`;
  return needRow(ctx, row, pinned, "inline", "l-")
    .replace(/^<li /, `<li${opens(tab, n)} `)
    .replace(/^<li[^>]*? data-key="[^"]*"/, (tag) => tag + group);
}

function attention(ctx: Ctx, list: Need[]): Need[] {
  const p = buildPlate(ctx, { agent: null });
  const byKey = new Map(list.map((n) => [n.key, n]));
  const pinned = pins(ctx.db);
  const rows = p.rows
    .filter((r) => NEED_GROUPS.includes(r.group))
    .map((r) => {
      const listed = byKey.get(r.key);
      if (listed === undefined) return { ...plateNeed(ctx, r), group: r.group };
      const { oneLine: _, ...twoLines } = listed;
      return { ...twoLines, group: r.group };
    });
  return pinnedFirst(pinned, rows);
}

function inboxStack(ctx: Ctx, failed: number): string {
  const rows = buildPlate(ctx, { agent: null }).rows.filter((r) => NEED_GROUPS.includes(r.group));
  const parts: Segment[] = [
    { name: "failed", label: "Failed", count: failed, tone: "red" },
    ...PLATE_GROUPS.filter((g) => NEED_GROUPS.includes(g.key)).map((g) => ({
      name: g.key,
      label: g.label,
      count: rows.filter((r) => r.group === g.key).length,
      tone: NEED_TONE[g.key] ?? "grey",
    })),
  ];
  return stack(
    parts.filter((p) => p.count > 0),
    "inbox",
  );
}

function inboxTab(ctx: Ctx, rows: Need[], failed: number): string {
  const pinned = pins(ctx.db);
  if (rows.length === 0) return `<p class="empty">Nothing needs you</p>`;
  return `${inboxStack(ctx, failed)}<ul class="rows needs-list plate-list">${rows.map((n) => listRow(ctx, "inbox", n, pinned.has(n.key))).join("")}</ul>`;
}

function prRows(ctx: Ctx): Need[] {
  const verbs = new Set(PR_LANES.flatMap((l) => l.verbs));
  return all<ItemRow>(ctx.db, "SELECT * FROM item WHERE kind = 'pr' AND ignored IS NULL")
    .filter((i) => !itemFinished(i) || prOpen(i))
    .map((i) => itemNeed(ctx, i))
    .filter((n) => verbs.has(n.verb))
    .toSorted((a, b) => b.since.localeCompare(a.since) || b.key.localeCompare(a.key));
}

function prsTab(ctx: Ctx, rows: Need[]): string {
  if (rows.length === 0) return `<p class="empty">No open PRs</p>`;
  const pinned = pins(ctx.db);
  return PR_LANES.map((lane) => {
    const mine = pinnedFirst(
      pinned,
      rows.filter((n) => lane.verbs.includes(n.verb)),
    );
    if (mine.length === 0) return "";
    return `<details class="tgroup" data-group="prs:${esc(lane.label)}" open><summary><span class="g-label">${esc(lane.label)}</span><span class="count">${mine.length}</span></summary><ul class="rows needs-list">${mine.map((n) => listRow(ctx, "prs", n, pinned.has(n.key))).join("")}</ul></details>`;
  }).join("");
}

function logPanel(ctx: Ctx, asked: string | null, tab: string): string {
  const now = today(ctx.now, ctx.config.timezone);
  const shown = asked !== null && isDate(asked) && asked < now ? asked : now;
  const events = all<EventRow>(
    ctx.db,
    "SELECT * FROM event WHERE substr(ts, 1, 10) = ? ORDER BY ts DESC, id DESC LIMIT ?",
    shown,
    MAX_TIMELINE,
  );
  const head = `<div class="log-head"><span class="log-day">${esc(shown === now ? "Today" : dayLabel(shown))}</span>${dayNav(ctx, shown, now)}</div>`;
  const rows =
    events.length === 0
      ? `<p class="empty">Nothing logged ${shown === now ? "today" : `on ${esc(shown)}`}</p>`
      : `<ul class="rows events log-list" data-keep-scroll data-key="log">${events.map((e) => eventRow(ctx, e, true, MAX_LOG_LINE, tab)).join("")}</ul>`;
  return performancePanel(ctx) + costPanel(ctx, tab) + head + rows;
}

function pickTicket(ctx: Ctx, home: Home, rows: Need[], tickets: Ticket[]): string | null {
  if (home.ticket !== null && one(ctx.db, "SELECT 1 FROM ticket WHERE id = ?", home.ticket) !== undefined)
    return home.ticket;
  const first = rows.find((n) => n.ticket !== null)?.ticket;
  if (first !== undefined && first !== null) return first;
  return tickets.find((t) => t.dir === ctx.config.openDirs[0])?.id ?? tickets[0]?.id ?? null;
}

function tabNav(
  tab: string,
  counts: Record<string, number | null>,
  at: { ticket: string | null; item: number | null },
): string {
  const links = HOME_TABS.map((t) => {
    const on = t.name === tab;
    const n = counts[t.name];
    const count = n === null || n === undefined ? "" : ` <b>${n}</b>`;
    return `<a class="tab${on ? " on" : ""}" role="tab" aria-selected="${on}" data-home-tab="${t.name}" href="${esc(homeHref(t.name, at))}">${esc(t.label)}${count}</a>`;
  });
  return `<nav class="home-tabs" role="tablist">${links.join("")}</nav>`;
}

const NEED_TONE: Record<string, string> = {
  alerts: "red",
  ship: "green",
  fixpr: "orange",
  unplaced: "blue",
  review: "violet",
  reply: "teal",
  due: "green",
  stalled: "orange",
  decide: "amber",
};

function periodDays(ctx: Ctx): { first: string; last: string } {
  const c = ctx.config;
  const last = today(ctx.now, c.timezone);
  const first = span(c.horizon, ctx.now, c.timezone).first ?? firstHandled(ctx, last);
  return { first, last };
}

function stat(label: string, value: number): string {
  return `<span class="perf-stat"><span class="perf-stat-n">${value}</span><span class="perf-stat-l">${esc(label)}</span></span>`;
}

function figureCells(sum: usage.Sum): string {
  return `<td class="num">${sum.cost === null ? "" : esc(usage.money(sum.cost))}</td><td class="num">${esc(usage.amount(sum.tokens))}</td>`;
}

const COST_TICKETS = 5;
const LINE_NAME: Record<usage.Label | usage.LooseLine, string> = {
  triage: "Triage",
  sync: "Sync",
  judge: "Judge",
  pending: "Pending",
  unassigned: "Unassigned",
};

function costTickets(tab: string, sums: ReturnType<typeof usage.ticketSums>): string {
  const placed = sums.filter((s) => s.ticket !== null);
  const loose = sums.filter((s) => s.ticket === null);
  const rows = placed
    .slice(0, COST_TICKETS)
    .map(
      (s) =>
        `<tr><td class="cost-key"><a href="${esc(homeHref(tab, { ticket: s.ticket }))}">${esc(s.ticket ?? "")}</a></td><td class="cost-title">${esc(s.title ?? "")}</td>${figureCells(s)}</tr>`,
    );
  const rest = placed.slice(COST_TICKETS);
  if (rest.length > 0) {
    const costs = rest.flatMap((s) => (s.cost === null ? [] : [s.cost]));
    const sum = {
      tokens: rest.reduce((n, s) => n + s.tokens, 0),
      cost: costs.length === 0 ? null : costs.reduce((n, c) => n + c, 0),
    };
    rows.push(`<tr><td colspan="2">${rest.length} more</td>${figureCells({ ...(rest[0] as usage.Sum), ...sum })}</tr>`);
  }
  for (const s of loose)
    rows.push(`<tr><td colspan="2">${LINE_NAME[s.line ?? "unassigned"]}</td>${figureCells(s)}</tr>`);
  return `<table class="cost-table">${rows.join("")}</table>`;
}

function costPanel(ctx: Ctx, tab: string): string {
  const { first, last } = periodDays(ctx);
  const from = startOfDayIso(first, ctx.config.timezone);
  const total = usage.totalSum(ctx.db, from);
  if (total === null) return "";
  const days = costDays(ctx, first, last);
  const chart = (value: (d: CostDay) => number, format: (n: number) => string) =>
    columns(
      days.map((d) => ({
        label: d.label,
        value: value(d),
        tip: [
          { tone: "", label: "Cost", value: usage.money(d.cost) },
          { tone: "", label: "Tokens", value: usage.amount(d.tokens) },
        ],
      })),
      format,
    );
  const tabs = `<span class="tabs" role="tablist" data-tabs="cost"><button type="button" role="tab" class="tab on" data-tab="cost" aria-selected="true">Cost</button><button type="button" role="tab" class="tab" data-tab="tokens" aria-selected="false">Tokens</button></span>`;
  return `<section class="cost-panel"><div class="cost-head"><span class="cost-total">${esc(usage.pair(total))}</span>${tabs}</div>
<div data-tab-panel="cost">${chart((d) => d.cost, usage.axisMoney)}</div><div data-tab-panel="tokens" hidden>${chart((d) => d.tokens, usage.amount)}</div>
${costTickets(tab, usage.ticketSums(ctx.db, from))}</section>`;
}

function ticketCost(ctx: Ctx, id: string): string {
  const total = usage.ticketSum(ctx.db, id);
  if (total === null) return "";
  const rows = costRows(ctx, id).map(
    (r) =>
      `<tr><td class="cost-key">${esc(r.kind)}</td><td class="cost-title">${esc(r.title)}</td>${figureCells(r)}</tr>`,
  );
  const models = usage
    .modelSums(ctx.db, { ticket: id })
    .map((m) => `<tr><td colspan="2">${esc(modelName(m.model))}</td>${figureCells(m)}</tr>`);
  return `<dt>Cost</dt><dd><details class="cost" data-key="cost-${esc(id)}"><summary class="cost-sum">${esc(usage.pair(total))}</summary><table class="cost-table"><tbody>${rows.join("")}</tbody><tbody>${models.join("")}</tbody></table><p class="cost-types">${esc(usage.tokenTypes(total))}</p></details></dd>`;
}

function rowCost(ctx: Ctx, token: string | undefined): string {
  const did = /^d#(\d+)$/.exec(token ?? "")?.[1];
  const sum = did === undefined ? null : usage.itemSum(ctx.db, Number(did));
  return sum === null ? "" : `<div class="n-cost">${esc(usage.pair(sum))}</div>`;
}

function performancePanel(ctx: Ctx): string {
  const { first, last } = periodDays(ctx);
  const t = throughput(ctx, first, last);
  const rate = cleared(t);
  const shown = t.days.map((d, i) => {
    const start = i === 0 ? t.start : (t.days[i - 1]?.open ?? 0);
    const came = start + d.in;
    const pct = came === 0 ? 100 : Math.min(100, Math.round((d.out / came) * 100));
    const kinds = HANDLED.filter((k) => (d.counts[k.key] ?? 0) > 0);
    const tip: TipLine[] = [
      { tone: "accent", label: "Cleared", value: came === 0 ? "–" : `${pct}%` },
      { tone: "", label: "Arrived", value: String(d.in) },
      { tone: "", label: "Handled", value: String(d.out) },
      { tone: "", label: "Open", value: String(d.open) },
      ...(kinds.length === 0 ? [] : [null]),
      ...kinds.map((k) => ({ tone: k.tone, label: k.label, value: String(d.counts[k.key]) })),
    ];
    const bars = HANDLED.map((k) => ({ tone: k.tone, n: d.counts[k.key] ?? 0 }));
    return { label: d.label, rate: pct, bars, tip };
  });
  const keep = worked(t.days);
  const points = shown.filter((_, i) => keep[i]);
  const sum = (f: (d: (typeof t.days)[number]) => number) => t.days.reduce((n, d) => n + f(d), 0);
  const work = sum((d) => Object.values(d.counts).reduce((n, v) => n + v, 0));
  const hero = `<div class="hero-row"><span class="hero">${rate === null ? "–" : `${rate}%`}</span><span class="hero-sub">cleared</span></div>`;
  const stats = `<div class="perf-stats">${stat(
    "Arrived",
    sum((d) => d.in),
  )}${stat(
    "Handled",
    sum((d) => d.out),
  )}${stat("Open now", t.days.at(-1)?.open ?? t.start)}${stat("Open at start", t.start)}${stat("Work done", work)}</div>`;
  return `<div class="perf"><div class="perf-head">${hero}${stats}${rangeControl(ctx.config)}</div>${combo(points, "accent")}</div>`;
}

export function indexBody(ctx: Ctx, live: Live, home: Home, settings: () => string = () => ""): string {
  const order = ctx.config.openDirs;
  const tickets = openTickets(ctx).sort(
    (a, b) => order.indexOf(a.dir ?? "") - order.indexOf(b.dir ?? "") || byOrder(a, b),
  );
  const list = needs(ctx, tickets);
  const failures = syncFailures(ctx, live);
  const rows = [...failures.map((f) => ({ ...f, group: "failed" })), ...attention(ctx, list)];
  const quiet = rows.filter((r) => /^(?:stalled|due)-/.test(r.key));
  const needing = needCounts([...list, ...quiet]);
  const prs = prRows(ctx);
  const unplaced = unplacedItems(ctx);
  const tab = HOME_TABS.some((t) => t.name === home.tab) ? home.tab : "inbox";
  const item = home.item === null ? null : (one<ItemRow>(ctx.db, "SELECT * FROM item WHERE id = ?", home.item) ?? null);
  const ticket = item === null ? pickTicket(ctx, home, rows, tickets) : null;
  const ticketGroups = ticketTabs(ctx, tickets);
  const body: Record<string, () => string> = {
    inbox: () => inboxTab(ctx, rows, failures.length),
    tickets: () => ticketsSection(ctx, ticketGroups, needing),
    prs: () => prsTab(ctx, prs),
    unplaced: () => unplacedTab(ctx, unplaced),
  };
  const counts = {
    inbox: rows.length,
    tickets: tickets.length,
    prs: prs.length,
    unplaced: unplaced.length,
  };
  const right =
    item !== null
      ? itemPane(ctx, item)
      : ticket === null
        ? `<p class="empty pane-empty">No ticket open</p>`
        : ticketPane(ctx, ticket);
  const shown = item === null ? (ticket === null ? "" : ` data-ticket="${esc(ticket)}"`) : ` data-item="${item.id}"`;
  return `${header(ctx, live, rows.length, home)}
<main class="split" style="--list: ${ctx.config.listWidth}%" data-needs-count="${rows.length}" data-tab="${tab}"${shown}>
<section class="pane pane-list" aria-label="List">${tabNav(tab, counts, { ticket, item: item?.id ?? null })}<div class="list-body" data-keep-scroll data-key="list-${tab}">${body[tab]?.() ?? ""}</div></section>
<div class="splitter" role="separator" aria-orientation="vertical" aria-label="Resize the list" aria-valuemin="20" aria-valuemax="60" aria-valuenow="${ctx.config.listWidth}" tabindex="0" data-splitter></div>
<section class="pane pane-ticket" aria-label="Ticket" data-keep-scroll data-key="pane-${item === null ? esc(ticket ?? "") : `i${item.id}`}"><button type="button" class="pane-back" data-pane-back>${svg("left")} Back</button>${right}</section>
</main>${
    home.panel === "log"
      ? drawer({ ...home, tab }, "Log", logPanel(ctx, home.day, tab))
      : home.panel === "settings"
        ? drawer({ ...home, tab }, "Settings", settings())
        : ""
  }`;
}

function itemPane(ctx: Ctx, i: ItemRow): string {
  const n = itemNeed(ctx, i);
  const pinned = pins(ctx.db).has(n.key);
  const why = i.ticket_id === null ? `<p class="why">${esc(unplacedWhy(ctx, i))}</p>` : "";
  return `<article class="tpane item-pane"><div class="page-head"><h1>${line(ctx, itemTitle(i))}</h1>${pill(i.ticket_id === null ? "Unplaced" : i.ticket_id, "blue")}</div>${why}<ul class="rows needs-list">${needRow(ctx, n, pinned)}</ul></article>`;
}

function ticketLinks(ctx: Ctx, t: Ticket, items: ItemRow[]): string {
  const link = linker(ctx);
  const prs = items.filter((i) => i.kind === "pr");
  const threads = items.filter((i) => i.kind === "thread" && !itemFinished(i) && i.url !== null);
  const parts = [
    t.tracker_url === null ? "" : link(t.tracker_url, `${trackerName(t.tracker_url)} ↗`, "head-link"),
    prChips(ctx, t, prs, prs.length),
    ...threads.map((i) => link(i.url ?? "", cut(itemTitle(i), 40), "chip tone-teal")),
  ].filter((p) => p !== "");
  return parts.length === 0 ? "" : `<dt>Links</dt><dd class="links">${parts.join("")}</dd>`;
}

function ruleText(r: PlacementRule): string {
  return [r.source, r.kind, r.channel === undefined ? undefined : `#${r.channel}`, r.author]
    .filter((p) => p !== undefined)
    .join(" · ");
}

function handledByDay(ctx: Ctx, rows: { at: string; html: string }[]): string {
  const days = new Map<string, string[]>();
  for (const r of rows.toSorted((a, b) => b.at.localeCompare(a.at))) {
    const day = nowTs(new Date(r.at), ctx.config.timezone).slice(0, 10);
    days.set(day, [...(days.get(day) ?? []), r.html]);
  }
  return [...days].map(([day, list]) => `<li class="day-head">${esc(dayLabel(day))}</li>${list.join("")}`).join("");
}

type Handled = { at: string } & ({ item: ItemRow } | { wait: WaitRow } | { draft: DraftRow });

function ticketWork(ctx: Ctx, id: string): { items: ItemRow[]; waits: WaitRow[]; loose: DraftRow[] } {
  const items = all<ItemRow>(ctx.db, "SELECT * FROM item WHERE ticket_id = ? ORDER BY needs_me DESC, id DESC", id);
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
  const answered = new Set(items.flatMap((i) => [i.ref, i.url].filter((r) => r !== null)));
  return { items, waits, loose: drafts.filter((d) => d.item === null || !answered.has(d.item)) };
}

function handledRows(items: ItemRow[], waits: WaitRow[], loose: DraftRow[]): Handled[] {
  return [
    ...items.filter((i) => itemFinished(i) && !prOpen(i)).map((i) => ({ at: i.closed_at ?? i.changed_at, item: i })),
    ...waits.filter((w) => w.closed_at !== null).map((w) => ({ at: w.closed_at ?? w.asked_at, wait: w })),
    ...loose
      .filter((d) => d.status !== "draft")
      .map((d) => ({ at: d.posted_at ?? d.updated_at ?? d.created_at ?? "", draft: d })),
  ].toSorted((a, b) => b.at.localeCompare(a.at));
}

function handledRow(ctx: Ctx, h: Handled): string {
  if ("draft" in h) return draftRow(ctx, h.draft);
  const need = "item" in h ? itemNeed(ctx, h.item) : waitNeed(ctx, h.wait);
  return needRow(ctx, { ...need, ticket: null }, false);
}

function timeline(ctx: Ctx, id: string): EventRow[] {
  return all<EventRow>(
    ctx.db,
    "SELECT * FROM event WHERE ticket_id = ? ORDER BY ts DESC, id DESC LIMIT ?",
    id,
    MAX_TIMELINE,
  );
}

function olderLog(id: string, events: EventRow[]): string {
  const older = events.slice(LOG_SHOWN);
  if (older.length === 0) return "";
  return `<details class="older" data-key="older-${esc(id)}"${moreAttr(id, "log", older)}><summary>${older.length} older</summary></details>`;
}

export function ticketMore(ctx: Ctx, id: string, part: MorePart, dir: string): string {
  const t = getTicket(ctx.db, id);
  if (part === "log") {
    const older = timeline(ctx, t.id).slice(LOG_SHOWN);
    return `<ul class="rows events">${older.map((e) => eventRow(ctx, e, false)).join("")}</ul>`;
  }
  if (part === "files") {
    let at: Folder | undefined = fileTree(listFiles(ctx.files, t.id));
    for (const name of dir.split("/")) at = at?.folders.find((d) => d.name === name);
    if (at === undefined) throw new DocketError(`${t.id} has no folder ${dir}`);
    return fileList(ctx, t.id, at);
  }
  const { items, waits, loose } = ticketWork(ctx, t.id);
  const rows = handledRows(items, waits, loose).map((h) => ({ at: h.at, html: handledRow(ctx, h) }));
  const list = rows.length > HANDLED_FLAT ? handledByDay(ctx, rows) : rows.map((r) => r.html).join("");
  return `<ul class="rows needs-list">${list}</ul>`;
}

export function ticketPane(ctx: Ctx, id: string): string {
  const t = getTicket(ctx.db, id);
  const steps = listSteps(ctx.db, id, true);
  const { items, waits, loose } = ticketWork(ctx, id);
  const events = timeline(ctx, id);
  const notes = all<NoteRow>(ctx.db, "SELECT * FROM note WHERE ticket_id = ? ORDER BY position, id", id);
  const answers = all<EventRow>(
    ctx.db,
    "SELECT * FROM event WHERE ticket_id = ? AND kind = 'answer' ORDER BY ts DESC, id DESC",
    id,
  );
  const files = listFiles(ctx.files, id);
  const p = progress(ctx.db, id);
  const pinned = pins(ctx.db);

  const ticketMenu = moreMenu("menu-ticket", [
    copyId(dids(ctx.db).ticket("ticket", t.id)),
    menuItem("edit", "Edit title", { act: "ticket-title", ticket: t.id, ask: "Title", "ask-value": t.title ?? "" }),
    menuItem("edit", "Change id", {
      act: "ticket-rename",
      ticket: t.id,
      ask: "New id",
      "ask-value": t.id,
      go: "/t/{value}",
    }),
    menuItem("merge", "Merge into…", {
      act: "ticket-merge",
      ticket: t.id,
      ask: "Merge into",
      pick: "ticket",
      go: "/t/{value}",
    }),
    menuItem("trash", "Delete", { act: "ticket-delete", ticket: t.id, confirm: `Delete ${t.id}?`, go: "/" }),
  ]);
  const dir = pill(DIR_LABEL[t.dir ?? ""] ?? t.dir ?? "", DIR_TONE[t.dir ?? ""] ?? "grey");
  const head = `<div class="page-head">${priorityMark(t.tracker_priority)}<span class="tid">${esc(t.id)}</span><h1>${line(ctx, t.title ?? "")}</h1>${dir}${trackerPill(t)}${ticketMenu}</div>`;
  const rules = ctx.config.placement.filter((r) => r.ticket === t.id).map(ruleText);
  const fields = `${field(ctx, "Status", t.status)}${asks(t.gate) ? field(ctx, "Approve?", t.gate, "amber") : field(ctx, "Rule", t.gate)}${rules.length > 0 ? field(ctx, "Places", rules.join("; ")) : ""}${field(ctx, "Repo", [t.repo, t.branch].filter(Boolean).join(" · "))}${field(ctx, "Owner", t.owner)}`;
  const own = needs(ctx, [t]).filter(
    (n) => n.ticket === t.id && needsYou(n) && !n.key.startsWith("wait-") && !n.key.startsWith("item-"),
  );
  const gateRows =
    own.length === 0
      ? ""
      : `<ul class="rows needs-list">${own.map((n) => needRow(ctx, { ...n, ticket: null }, pinned.has(n.key))).join("")}</ul>`;
  const listed = fields + ticketLinks(ctx, t, items) + ticketCost(ctx, t.id);
  const state = `${listed === "" ? "" : `<dl class="state">${listed}</dl>`}${gateRows}`;

  const openSteps = steps.filter((s) => s.done_at === null && s.dropped_at === null).length;
  const stepList =
    steps.length === 0
      ? empty()
      : `${progressView(p.done, p.total, true, t.dir === "done")}<ol class="rows steps">${steps
          .map((s) => stepRow(ctx, t.id, s))
          .join("")}${openRows(openSteps)}</ol>`;
  const stepsBlock =
    rules.length > 0 && steps.length === 0
      ? ""
      : section("Steps", null, stepList, "steps-sec", openTabs("steps", openSteps, steps.length));

  const live = pinnedFirst(pinned, [
    ...items.filter((i) => !itemFinished(i) || prOpen(i)).map((i) => itemNeed(ctx, i)),
    ...waits.filter((w) => w.closed_at === null).map((w) => waitNeed(ctx, w)),
  ]);
  const openRowsHtml = [
    ...live.map((n) => needRow(ctx, { ...n, ticket: null }, pinned.has(n.key))),
    ...loose.filter((d) => d.status === "draft").map((d) => draftRow(ctx, d)),
  ];
  const handled = handledRows(items, waits, loose);
  const handledFold =
    handled.length === 0
      ? ""
      : `<details class="handled" data-key="handled-${esc(t.id)}"${moreAttr(t.id, "handled", [handled, today(ctx.now, ctx.config.timezone)])}><summary>${handled.length} handled</summary></details>`;
  const itemsBody =
    openRowsHtml.length === 0 && handledFold === ""
      ? empty()
      : `${openRowsHtml.length === 0 ? "" : `<ul class="rows needs-list">${openRowsHtml.join("")}</ul>`}${handledFold}`;
  const itemsBlock = section("Items", openRowsHtml.length, itemsBody, "items-sec");

  const noteRows = notes.map((n) => {
    const did = dids(ctx.db).row("note", n.id);
    const note: Need = {
      key: `note-${n.title}`,
      rank: 0,
      since: n.created_at ?? "",
      stamp: n.created_at === null ? null : ["", n.created_at],
      verb: "",
      tone: "grey",
      title: `<span class="need-title">${line(ctx, n.title)}</span>`,
      ...(notes.length === 1 ? { opened: true as const } : {}),
      sub: "",
      body: n.body,
      text: n.body,
      ask: "",
      ticket: null,
      href: null,
      dim: null,
      ok: null,
      undo: null,
      later: null,
      pin: false,
      ...(did === "d#?" ? {} : { id: { shown: did, token: did } }),
      menu: [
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
    };
    return needRow(ctx, note, false, false);
  });
  const answerRows = answers.map((e, i) => {
    const cut = e.text.indexOf("\n");
    const question = cut < 0 ? e.text : e.text.slice(0, cut);
    const answer = cut < 0 ? "" : e.text.slice(cut + 1);
    const did = dids(ctx.db).row("answer", e.id);
    const row: Need = {
      key: `answer-${e.id}`,
      rank: 0,
      since: e.ts,
      stamp: ["answered", e.ts],
      verb: "",
      tone: "grey",
      title: `<span class="need-title">${line(ctx, question)}</span>`,
      ...(i === 0 ? { opened: true as const } : {}),
      sub: "",
      body: answer,
      text: answer,
      ask: "",
      ticket: null,
      href: null,
      dim: null,
      ok: null,
      undo: null,
      later: null,
      pin: false,
      ...(did === "d#?" ? {} : { id: { shown: did, token: did } }),
    };
    return needRow(ctx, row, false, false);
  });
  const filesBlock = files.length === 0 ? "" : filesSection(ctx, t.id, files);
  const notesBlock =
    notes.length === 0
      ? ""
      : section("Notes", notes.length, `<ul class="rows needs-list">${noteRows.join("")}</ul>`, "notes");
  const answersBlock =
    answers.length === 0
      ? ""
      : section("Answers", answers.length, `<ul class="rows needs-list">${answerRows.join("")}</ul>`, "notes answers");
  const log =
    events.length === 0
      ? empty()
      : `<ul class="rows events">${events
          .slice(0, LOG_SHOWN)
          .map((e) => eventRow(ctx, e, false))
          .join("")}</ul>${olderLog(t.id, events)}`;
  return `<article class="tpane" data-ticket="${esc(t.id)}">${head}${state}${stepsBlock}${itemsBlock}${notesBlock}${answersBlock}${filesBlock}${section("Log", null, log, "timeline")}</article>`;
}

export function ticketBody(ctx: Ctx, id: string, live: Live): string {
  const pane = ticketPane(ctx, id);
  return `${header(ctx, live)}
<main class="single">${pane}</main>`;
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
    `<span class="src-status tone-${tone}" title="${esc(text)}"><span class="dot"></span><span class="src-text">${esc(text)}</span></span>`;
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
  const slot = "<span></span>";
  const remove = removable
    ? button("Remove", { act: "source-remove", name: f.name, confirm: `Remove ${sourceLabel(f.name)}?` })
    : slot;
  const fix = fixKey(f);
  const fixButton = fix === null ? slot : revealButton(fix.key, fix.label);
  return `<div class="src-actions">${everyField(f) || slot}${fixButton}${button("Fetch now", { act: "source-fetch", name: f.name }, { disabled: !f.on })}${remove}</div>`;
}

function sourceDetail(f: Fetching): string {
  if (f.argv !== null) {
    return `<code class="src-script" title="${esc(f.argv.join(" "))}">${esc(shortCommand(f.argv))}</code>`;
  }
  return f.how === null ? "" : `<span class="src-how">${esc(f.how)}</span>`;
}

function everyField(f: Fetching): string {
  if (f.argv === null) return "";
  const off = f.on ? "" : " disabled";
  return `<label class="src-field">Every<input class="text src-every" data-source="${esc(f.name)}" data-field="every" value="${esc(f.every ?? "")}" spellcheck="false"${off}></label>`;
}

function fixKey(f: Fetching): { key: string; label: string } | null {
  if (f.fixes.length === 0) return null;
  if (!f.on) return { key: `setup-key-${f.name}`, label: "Set up" };
  if (f.ok !== false && f.error === null && f.warning === null)
    return { key: `replace-key-${f.name}`, label: "Replace" };
  return null;
}

function sourceFixes(f: Fetching): string {
  if (f.fixes.length === 0) return "";
  const fix = fixKey(f);
  return fix === null ? f.fixes.map(codeBlock).join("") : revealBody(fix.key, f.fixes);
}

function sourceRows(ctx: Ctx, list: Fetching[]): string {
  return list
    .map((f) => {
      const warning = f.warning === null ? "" : `<span class="src-how tone-text-amber">${esc(f.warning)}</span>`;
      return `<div class="set-row src-row"><span class="set-label">${esc(sourceLabel(f.name))}</span><div class="set-control src-grid">${sourceSwitch(ctx, f)}${fetchStatus(ctx, f)}${sourceActions(f)}${sourceDetail(f)}${warning}${sourceFixes(f)}</div></div>`;
    })
    .join("");
}

function addSourceRow(): string {
  return row(
    "Add",
    button("Slack workspace", { act: "slack-add", ask: "Slack workspace name, e.g. acme" }) +
      codeBlock("docket config source add script <name> every 5m -- <program>"),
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
          ? `${revealButton("replace-webhook", "Replace")}${button("Remove", { act: "away-remove", confirm: "Remove the webhook URL?" })}${revealBody("replace-webhook", [away.command])}`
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

export function settingsMain(ctx: Ctx, db: DbInfo, fetching: Fetching[] = [], away: AwayView = NO_AWAY): string {
  const c = ctx.config;
  const slackOn = slackSources(c).some((name) => c.fetch[name] === true);
  const teams = c.slackWorkspaces.length < 2 ? null : workspacesByTeam(ctx.db);
  const shortcuts: [string, string][] = [
    ["↑ / ↓", "next / previous row"],
    ["← / →", "move between the list and the ticket"],
    ["Enter", "open its ticket"],
    ["o", "open its link"],
    ["e", "done, answered"],
    ["y / n", "yes / no"],
    ["p", "pin to top"],
    ["c / C", "copy id / link"],
    ["t", "copy text"],
    ["u", "undo"],
    ["/", "search everywhere"],
    [".", "search this ticket"],
    ["Esc", "back to the list"],
  ];
  return `<main class="grid settings">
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
  row("Path", `<code class="path">${esc(db.path)}</code>${copyButton(db.path, null)}`) +
    row("Size", esc(size(db.size))) +
    row("Schema", `v${esc(db.schema)}`) +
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
  row(
    "Theme",
    segmented("theme", c.theme, [
      ["system", "System"],
      ["light", "Light"],
      ["dark", "Dark"],
    ]),
  ) +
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
    ) +
    (db.phones === null ? "" : row("Phones", phoneRow(ctx, db.phones))),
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
