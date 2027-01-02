import { mkdirSync } from "node:fs";
import { type Ctx, openTickets } from "./commands.ts";
import { all, type DraftRow, type ItemRow, one, transaction, type WaitRow } from "./db.ts";
import { folds } from "./items.ts";
import { KEYCHAIN_SERVICE, lastLine, type System } from "./keys.ts";
import { runResult, storeRun } from "./result.ts";
import { afterDuration, cut, DocketError, githubRef, nowIso, nowTs, today } from "./util.ts";

export type AwayState = {
  lastPing: string | null;
  lastText: string | null;
  error: string | null;
  lastJudge: string | null;
  judgeError: string | null;
};
export type Candidate = { item: ItemRow; ids: number[] };
type Reason = "blocked" | "incident";
export type Verdict = { page: boolean; reason: Reason; ask: string; now: string; link: string | null };
type Entry = { group: Candidate; verdict: Verdict; again: boolean };
type Shown = { label: string; where: string; when: string; said: string; facts: string[]; link: string | null };

const WEBHOOK_ACCOUNT = "webhook";
const KEYCHAIN_NOT_FOUND = 44;
const WEBHOOK_ENV = "DOCKET_WEBHOOK_KEY";
const COLLAPSE_MS = 2 * 3_600_000;
const REMIND_MS = 30 * 60_000;
const BURST_MS = 30 * 60_000;
const BURST = 3;
const NS_PER_MS = 1_000_000;
const JUDGE_TIMEOUT_MS = 90_000;
const FIELD_MAX = 200;
const TEXT_MAX = 1500;
const EARLIER = 3;
const EARLIER_MAX = 300;
const SAID_MAX = 300;
const NOW_MAX = 60;
const ASKS = /[?？]|\b(?:please|can you|could you|would you|need you)\b|お願い|ください|確認/i;
const BOT = /\bbot\b|bot$/i;
const LABEL: Record<Reason, string> = { blocked: "Blocked on you", incident: "Incident" };
const AGAIN: Record<Reason, string> = { blocked: "Still waiting", incident: "Still firing" };
const NO: Verdict = { page: false, reason: "blocked", ask: "", now: "", link: null };
const ANSWER =
  'Answer with JSON only, one entry per candidate id: {"<id>": {"page": true or false, "reason": "blocked" or "incident", "ask": "<one sentence: what they ask of me, or what is broken>", "now": "<why now in at most 6 words, such as deadline 13:00 or firing for 20 min; not the draft or ticket, docket shows those>", "link": "<the one url above to open first>"}}';
const EMPTY: AwayState = { lastPing: null, lastText: null, error: null, lastJudge: null, judgeError: null };

function durationMs(value: string, flag: string): number {
  return Date.parse(afterDuration(new Date(0), value, flag));
}

type Idle = { ms: number; locked: boolean };

export async function idleNow(sys: System): Promise<Idle | null> {
  if (sys.platform !== "darwin") return null;
  const hid = await sys.run("ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
  const idle = /"HIDIdleTime"\s*=\s*(\d+)/.exec(hid.stdout)?.[1];
  if (hid.code !== 0 || idle === undefined) return null;
  const root = await sys.run("ioreg", ["-n", "Root", "-d", "1"]);
  return {
    ms: Math.floor(Number(idle) / NS_PER_MS),
    locked: /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(root.stdout),
  };
}

export function awayState(ctx: Ctx): AwayState {
  const value = one<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key = 'away'")?.value;
  return value === undefined ? EMPTY : { ...EMPTY, ...(JSON.parse(value) as Partial<AwayState>) };
}

function saveAwayState(ctx: Ctx, state: AwayState): void {
  ctx.db
    .prepare("INSERT INTO meta(key, value) VALUES ('away', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify(state));
}

export function awayTrouble(ctx: Ctx): string[] {
  if (!ctx.config.awayPing) return [];
  const state = awayState(ctx);
  return [
    ...(state.judgeError === null ? [] : [`away judge failing: ${cut(state.judgeError, 80)}`]),
    ...(state.error === null ? [] : [`away ping failing: ${cut(state.error, 80)}`]),
  ];
}

function candidates(ctx: Ctx, since: string): ItemRow[] {
  return all<ItemRow>(
    ctx.db,
    `SELECT * FROM item i WHERE needs_me = 1 AND closed_at IS NULL AND ignored IS NULL AND paged_at IS NULL
       AND (snoozed_until IS NULL OR snoozed_until <= ?1)
       AND kind IN ('alert', 'message', 'thread', 'mail')
       AND (first_seen > ?2 OR (kind = 'alert' AND EXISTS (SELECT 1 FROM item_fold f WHERE f.item_id = i.id AND f.seen_at > ?2)))
     ORDER BY first_seen, id`,
    nowIso(ctx.now),
    since,
  );
}

function reminders(ctx: Ctx, since: string): ItemRow[] {
  return all<ItemRow>(
    ctx.db,
    `SELECT * FROM item WHERE paged_at > ?1 AND paged_at <= ?2 AND reminded_at IS NULL
       AND closed_at IS NULL AND ignored IS NULL AND (snoozed_until IS NULL OR snoozed_until <= ?3)
     ORDER BY first_seen, id`,
    since,
    nowIso(new Date(ctx.now.getTime() - REMIND_MS)),
    nowIso(ctx.now),
  );
}

function placeOf(i: ItemRow): string {
  const title = i.title ?? "";
  if (i.source === "slack" && title.includes(" · ")) return title.split(" · ")[0] as string;
  if (i.source === "linear" && title !== "") return title.split(" ")[0] as string;
  return i.ticket_id ?? i.source;
}

function repeatKey(i: ItemRow): string {
  if (i.kind === "alert") return `alert|${(i.title ?? i.ref).replace(/\d+/g, "")}`;
  return `${i.kind}|${placeOf(i)}|${i.author ?? ""}`;
}

export function collapse(rows: ItemRow[]): Candidate[] {
  const open = new Map<string, { start: number; group: Candidate }>();
  const groups: Candidate[] = [];
  for (const item of rows) {
    const key = repeatKey(item);
    const at = Date.parse(item.first_seen);
    const known = open.get(key);
    if (known !== undefined && at - known.start <= COLLAPSE_MS) {
      known.group.item = item;
      known.group.ids.push(item.id);
      continue;
    }
    const group = { item, ids: [item.id] };
    groups.push(group);
    open.set(key, { start: at, group });
  }
  return groups;
}

function gist(i: ItemRow): string {
  const title = i.title ?? i.ref;
  const place = placeOf(i);
  if (!title.startsWith(place)) return title;
  return title
    .slice(place.length)
    .replace(/^ · [^:]*:/, "")
    .trim();
}

function said(i: ItemRow): string {
  return (i.body ?? "").trim() === "" ? gist(i) : (i.body as string);
}

function clock(ctx: Ctx, iso: string): string {
  const ts = nowTs(new Date(iso), ctx.config.timezone);
  const day =
    ts.slice(0, 10) === today(ctx.now, ctx.config.timezone)
      ? ""
      : `${Number(ts.slice(5, 7))}/${Number(ts.slice(8, 10))} `;
  return `${day}${ts.slice(11)}`;
}

export function threadKey(url: string | null): string | null {
  const m = /\/archives\/([^/?]+)\/p(\d+)(?:\?(.*))?$/.exec(url ?? "");
  if (m === null) return url;
  const parent = /thread_ts=(\d+)\.(\d+)/.exec(m[3] ?? "");
  return `${m[1]}:${parent === null ? m[2] : `${parent[1]}${parent[2]}`}`;
}

function sameThread(i: ItemRow, url: string | null): boolean {
  if (url === null) return false;
  return url === i.url || url === i.ref || (threadKey(i.url) !== null && threadKey(url) === threadKey(i.url));
}

function earlier(ctx: Ctx, i: ItemRow): ItemRow[] {
  const channel = /\/archives\/([^/?]+)\//.exec(i.url ?? "")?.[1];
  if (channel === undefined) return [];
  return all<ItemRow>(
    ctx.db,
    "SELECT * FROM item WHERE id <> ? AND url LIKE ? AND first_seen <= ? ORDER BY first_seen DESC LIMIT 50",
    i.id,
    `%/archives/${channel}/%`,
    i.first_seen,
  )
    .filter((o) => sameThread(i, o.url))
    .slice(0, EARLIER)
    .reverse();
}

function waitsOn(ctx: Ctx, i: ItemRow): WaitRow[] {
  return all<WaitRow>(ctx.db, "SELECT * FROM wait WHERE closed_at IS NULL AND dropped_at IS NULL").filter((w) =>
    sameThread(i, w.url),
  );
}

function draftsOn(ctx: Ctx, i: ItemRow): DraftRow[] {
  return all<DraftRow>(ctx.db, "SELECT * FROM draft WHERE status = 'draft' AND item IS NOT NULL").filter((d) =>
    sameThread(i, d.item),
  );
}

function mergedPrs(ctx: Ctx): ItemRow[] {
  const since = nowIso(new Date(ctx.now.getTime() - durationMs(ctx.config.watchFor, "watchFor")));
  return all<ItemRow>(
    ctx.db,
    "SELECT * FROM item WHERE source = 'github' AND kind = 'pr' AND state = 'merged' AND changed_at > ? ORDER BY changed_at",
    since,
  );
}

type Seen = { count: number; first: string; last: string; urls: string[] };

function seen(ctx: Ctx, g: Candidate): Seen {
  const rows = all<ItemRow>(ctx.db, `SELECT * FROM item WHERE id IN (${g.ids.join(", ")}) ORDER BY first_seen`);
  const out: Seen = { count: 0, first: g.item.first_seen, last: g.item.first_seen, urls: [] };
  for (const r of rows) {
    const f = folds(ctx.db, r);
    out.count += f?.count ?? 1;
    if (r.first_seen < out.first) out.first = r.first_seen;
    const last = f?.last ?? r.first_seen;
    if (last > out.last) out.last = last;
    for (const url of [r.url, f?.url ?? null]) if (url !== null && !out.urls.includes(url)) out.urls.push(url);
  }
  return out;
}

function timesText(ctx: Ctx, s: Seen): string {
  return s.count > 1 ? `×${s.count} since ${clock(ctx, s.first)}, last ${clock(ctx, s.last)}` : clock(ctx, s.first);
}

function field(v: string | null): string {
  return cut(v ?? "", FIELD_MAX).replaceAll("|", "/");
}

function candidateText(ctx: Ctx, g: Candidate): string[] {
  const i = g.item;
  const s = seen(ctx, g);
  return [
    `--- ${i.id} | ${i.kind} | ${field(placeOf(i))} | from ${field(i.author) || "-"} | ${timesText(ctx, s)} | ticket ${i.ticket_id ?? "-"}`,
    cut(said(i), TEXT_MAX),
    ...(i.detail === null ? [] : [`detail: ${cut(i.detail, TEXT_MAX)}`]),
    ...earlier(ctx, i).map(
      (o) => `earlier: ${o.author ?? "-"} ${clock(ctx, o.first_seen)}: ${cut(said(o), EARLIER_MAX)}`,
    ),
    ...waitsOn(ctx, i).map((w) => `my open wait: asked ${w.who} at ${clock(ctx, w.asked_at)} (${w.ticket_id})`),
    ...draftsOn(ctx, i).map((d) => `my draft ready: "${d.label}" (${d.ticket_id ?? "-"})`),
    `links: ${s.urls.join(" ")}`,
  ];
}

function judgeInput(ctx: Ctx, groups: Candidate[]): string {
  const tickets = openTickets(ctx).map((t) => `${t.id} | ${field(t.title)}`);
  const merged = mergedPrs(ctx).map(
    (p) =>
      `${githubRef(p.url) ?? field(p.ref)} | ${field(p.title)} | ${p.ticket_id ?? "-"} | merged ${clock(ctx, p.changed_at)}`,
  );
  return [
    ctx.config.judgePrompt,
    "",
    "Candidates (id | kind | where | who | when | ticket, then the text):",
    ...groups.flatMap((g) => candidateText(ctx, g)),
    "",
    "Open tickets (id | title):",
    ...(tickets.length === 0 ? ["none"] : tickets),
    "",
    `My PRs merged in the last ${ctx.config.watchFor} (PR | title | ticket | when):`,
    ...(merged.length === 0 ? ["none"] : merged),
    "",
    ANSWER,
  ].join("\n");
}

function reasonOf(i: ItemRow, value: unknown): Reason {
  if (value === "blocked" || value === "incident") return value;
  return i.kind === "alert" ? "incident" : "blocked";
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? cut(value.trim(), max) : "";
}

export function parseVerdicts(output: string, groups: Candidate[], input: string): Map<number, Verdict> | null {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end < start) return null;
  let answer: unknown;
  try {
    answer = JSON.parse(output.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return null;
  const verdicts = new Map<number, Verdict>();
  for (const g of groups) {
    const v = (answer as Record<string, Record<string, unknown> | undefined>)[String(g.item.id)];
    if (typeof v?.page !== "boolean") continue;
    const link = typeof v.link === "string" && v.link.startsWith("http") && input.includes(v.link) ? v.link : null;
    verdicts.set(g.item.id, {
      page: v.page,
      reason: reasonOf(g.item, v.reason),
      ask: text(v.ask, SAID_MAX),
      now: text(v.now, NOW_MAX),
      link,
    });
  }
  if (verdicts.size === 0) return null;
  for (const g of groups) if (!verdicts.has(g.item.id)) verdicts.set(g.item.id, NO);
  return verdicts;
}

function saveVerdicts(ctx: Ctx, groups: Candidate[], verdicts: Map<number, Verdict>): void {
  const update = ctx.db.prepare(
    "UPDATE item SET judged_at = ?, away_ping = ?, away_reason = ?, away_why = ?, away_now = ?, away_link = ? WHERE id = ?",
  );
  transaction(ctx.db, () => {
    for (const g of groups) {
      const v = verdicts.get(g.item.id);
      if (v === undefined) continue;
      for (const id of g.ids) update.run(nowIso(ctx.now), v.page ? 1 : 0, v.reason, v.ask, v.now, v.link, id);
    }
  });
}

function stored(i: ItemRow): Verdict {
  return {
    page: i.away_ping === 1,
    reason: reasonOf(i, i.away_reason),
    ask: i.away_why ?? "",
    now: i.away_now ?? "",
    link: i.away_link,
  };
}

function needsJudge(ctx: Ctx, g: Candidate): boolean {
  const judged = g.item.judged_at;
  if (judged === null) return true;
  if (g.item.kind !== "alert") return false;
  return (folds(ctx.db, g.item)?.last ?? "") > judged;
}

function burst(ctx: Ctx, g: Candidate): number {
  const since = nowIso(new Date(ctx.now.getTime() - BURST_MS));
  const ids = g.ids.join(", ");
  return (
    one<{ n: number }>(
      ctx.db,
      `SELECT (SELECT count(*) FROM item WHERE id IN (${ids}) AND first_seen > ?1)
            + (SELECT count(*) FROM item_fold WHERE item_id IN (${ids}) AND seen_at > ?1) AS n`,
      since,
    )?.n ?? 0
  );
}

function repoNamed(alert: string, pr: ItemRow): string | null {
  const repo = githubRef(pr.url)?.split("#")[0]?.split("/")[1];
  if (repo === undefined) return null;
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w-])${escaped}([^\\w-]|$)`, "i").test(alert) ? repo : null;
}

function rules(ctx: Ctx, g: Candidate): Verdict {
  const i = g.item;
  if (i.kind === "alert") {
    if (burst(ctx, g) >= BURST) return { page: true, reason: "incident", ask: "", now: "repeating", link: null };
    const alert = `${i.title ?? ""}\n${i.body ?? ""}`;
    for (const pr of mergedPrs(ctx)) {
      const repo = repoNamed(alert, pr);
      if (repo === null) continue;
      const now = `names ${repo}; ${githubRef(pr.url) ?? pr.ref} merged ${clock(ctx, pr.changed_at)}`;
      return { page: true, reason: "incident", ask: "", now, link: null };
    }
    return NO;
  }
  if (BOT.test(i.author ?? "") || !ASKS.test(said(i))) return NO;
  return { page: true, reason: "blocked", ask: "", now: "", link: null };
}

function ago(ctx: Ctx, iso: string): string {
  const min = Math.max(0, Math.round((ctx.now.getTime() - Date.parse(iso)) / 60_000));
  return min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ${min % 60} min ago`;
}

function awayFor(ms: number): string {
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

function shownEntry(ctx: Ctx, e: Entry): Shown {
  const i = e.group.item;
  const s = seen(ctx, e.group);
  const v = e.verdict;
  const label = e.again ? AGAIN[v.reason] : LABEL[v.reason];
  const place = placeOf(i);
  const who = i.author ?? "";
  const where = who === "" ? place : place === "DM" ? `DM from ${who}` : `${place}, ${who}`;
  const draft = draftsOn(ctx, i)[0];
  const facts = [
    v.reason === "incident" && s.count > 1 ? timesText(ctx, s) : null,
    v.now === "" ? null : v.now,
    i.ticket_id,
    draft === undefined ? null : `draft "${draft.label}" is ready`,
  ].filter((f) => f !== null);
  const text = v.ask === "" ? cut(said(i), SAID_MAX) : v.ask;
  return {
    label,
    where,
    when: ago(ctx, s.last),
    said: text,
    facts,
    link: v.link ?? i.url,
  };
}

function entryText(e: Shown, incident: boolean): string {
  const head = [e.label, e.where, incident ? e.said : e.when].join(" · ");
  return [
    head,
    ...(incident ? [] : [`  "${e.said}"`]),
    ...(e.facts.length === 0 ? [] : [`  ${e.facts.join(" · ")}`]),
    ...(e.link === null ? [] : [`  ${e.link}`]),
  ].join("\n");
}

function quietText(rows: ItemRow[]): string | null {
  if (rows.length === 0) return null;
  const alerts = rows.filter((r) => r.kind === "alert").length;
  const others = rows.length - alerts;
  const parts = [
    alerts === 0 ? null : `${alerts} alert${alerts === 1 ? "" : "s"}`,
    others === 0 ? null : `${others} message${others === 1 ? "" : "s"}`,
  ].filter((p) => p !== null);
  return `Not paged: ${rows.length} (${parts.join(", ")}) · on the plate`;
}

function pageText(head: string, entries: string[], quiet: string | null): string {
  return [head, ...entries, ...(quiet === null ? [] : [quiet])].join("\n\n");
}

export function sampleText(): string {
  const incident = entryText(
    {
      label: LABEL.incident,
      where: "#alerts, Grafana",
      when: "",
      said: "API 5xx above 2% on the gateway",
      facts: ["×3 since 10:42, last 10:58", "names api; acme/api#123 merged 10:30", "ENG-12"],
      link: "https://grafana.example.com/d/api",
    },
    true,
  );
  const blocked = entryText(
    {
      label: LABEL.blocked,
      where: "DM from ana",
      when: "12 min ago",
      said: "Can you confirm the app scopes before 13:00? I need them for the client report.",
      facts: ["before 13:00", "ENG-3", 'draft "scopes" is ready'],
      link: "https://example.slack.com/archives/D1/p1",
    },
    false,
  );
  return pageText(
    "docket test: 2 to act on now (away 25 min)",
    [incident, blocked],
    "Not paged: 3 (2 alerts, 1 message) · on the plate",
  );
}

export function slackSafe(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export async function webhookUrl(sys: System): Promise<string | null> {
  let url = sys.env[WEBHOOK_ENV] ?? "";
  if (sys.platform === "darwin") {
    const item = await sys.run("security", [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      WEBHOOK_ACCOUNT,
      "-w",
    ]);
    if (item.code === 0) url = item.stdout.trim();
  }
  return url.startsWith("https://") ? url : null;
}

export function webhookCommand(platform: NodeJS.Platform): string {
  return platform === "darwin"
    ? `security add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${WEBHOOK_ACCOUNT} -w`
    : `export ${WEBHOOK_ENV}=https://...`;
}

export async function postWebhook(sys: System, url: string, text: string): Promise<void> {
  let status: number;
  try {
    const r = await sys.http(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: slackSafe(text) }),
    });
    status = r.status;
  } catch {
    throw new DocketError("webhook post failed: no answer");
  }
  if (status >= 400) throw new DocketError(`webhook answered ${status}`);
}

export class Away {
  private running = false;
  hasUrl: boolean | null = null;
  private readonly sys: System;
  private readonly ctx: () => Ctx;
  private readonly judgeDir: string;

  constructor(sys: System, ctx: () => Ctx, judgeDir: string) {
    this.sys = sys;
    this.ctx = ctx;
    this.judgeDir = judgeDir;
  }

  async lookup(): Promise<string | null> {
    const url = await webhookUrl(this.sys);
    this.hasUrl = url !== null;
    return url;
  }

  async test(): Promise<string> {
    const url = await this.lookup();
    if (url === null) throw new DocketError(`no webhook URL: ${webhookCommand(this.sys.platform)}`);
    const text = sampleText();
    await postWebhook(this.sys, url, text);
    return `posted ${text.split("\n")[0]}`;
  }

  async remove(): Promise<string> {
    if (this.sys.platform === "darwin") {
      const r = await this.sys.run("security", [
        "delete-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        WEBHOOK_ACCOUNT,
      ]);
      if (r.code !== 0 && r.code !== KEYCHAIN_NOT_FOUND)
        throw new DocketError(lastLine(r.stderr) || "keychain delete failed");
    }
    if ((await this.lookup()) !== null)
      throw new DocketError(`${WEBHOOK_ENV} is set in docket's environment: unset it and restart docket`);
    return "webhook URL removed";
  }

  async check(): Promise<void> {
    if (this.running || !this.ctx().config.awayPing) return;
    this.running = true;
    try {
      if (this.hasUrl === null) await this.lookup();
      await this.pingIfDue();
    } catch (error) {
      const c = this.ctx();
      saveAwayState(c, { ...awayState(c), error: error instanceof Error ? lastLine(error.message) : String(error) });
    } finally {
      this.running = false;
    }
  }

  private async pingIfDue(): Promise<void> {
    const idle = await idleNow(this.sys);
    const c = this.ctx();
    if (idle === null || (!idle.locked && idle.ms < durationMs(c.config.awayAfter, "awayAfter"))) return;
    const state = awayState(c);
    const now = c.now.getTime();
    const every = durationMs(c.config.awayEvery, "awayEvery");
    const held = state.lastPing !== null && now - Date.parse(state.lastPing) < every;
    const lastActive = nowIso(new Date(now - idle.ms));
    const groups = collapse(candidates(c, lastActive));
    const judged = await this.judgeNew(
      c,
      groups.filter((g) => needsJudge(c, g)),
      state,
    );
    const verdictOf = (g: Candidate) => judged.get(g.item.id) ?? (needsJudge(c, g) ? rules(c, g) : stored(g.item));
    const fresh: Entry[] = groups.map((group) => ({ group, verdict: verdictOf(group), again: false }));
    const again: Entry[] = collapse(reminders(c, lastActive)).map((group) => ({
      group,
      verdict: stored(group.item),
      again: true,
    }));
    const due = [...fresh.filter((e) => e.verdict.page), ...again]
      .filter((e) => e.verdict.reason === "incident" || !held)
      .sort((a, b) => Number(b.verdict.reason === "incident") - Number(a.verdict.reason === "incident"));
    if (due.length === 0) return;
    const quiet = quietText(fresh.filter((e) => !e.verdict.page).map((e) => e.group.item));
    const entries = due.map((e) => entryText(shownEntry(c, e), e.verdict.reason === "incident"));
    const text = pageText(`docket: ${due.length} to act on now (away ${awayFor(idle.ms)})`, entries, quiet);
    const url = await this.lookup();
    if (url === null) throw new DocketError(`no webhook URL: ${webhookCommand(this.sys.platform)}`);
    await postWebhook(this.sys, url, text);
    markPaged(c, due);
    saveAwayState(c, { ...awayState(c), lastPing: nowIso(c.now), lastText: text, error: null });
  }

  private async judgeNew(c: Ctx, groups: Candidate[], state: AwayState): Promise<Map<number, Verdict>> {
    if (groups.length === 0 || c.config.judgeCommand.length === 0) return new Map();
    const resting =
      state.judgeError !== null &&
      state.lastJudge !== null &&
      c.now.getTime() - Date.parse(state.lastJudge) < durationMs(c.config.awayEvery, "awayEvery");
    if (resting) return new Map();
    const verdicts = await this.judge(c, groups);
    if (verdicts === null) return new Map();
    saveVerdicts(c, groups, verdicts);
    return verdicts;
  }

  private async judge(c: Ctx, groups: Candidate[]): Promise<Map<number, Verdict> | null> {
    const [program = "", ...args] = c.config.judgeCommand;
    mkdirSync(this.judgeDir, { recursive: true });
    const input = judgeInput(c, groups);
    const ran = await this.sys.run(program, args, { input, timeoutMs: JUDGE_TIMEOUT_MS, cwd: this.judgeDir });
    const result = runResult(program, ran.stdout);
    if (result !== null) storeRun(c, program, result, "judge");
    const answer = result?.text ?? ran.stdout;
    const verdicts = ran.code === 0 ? parseVerdicts(answer, groups, input) : null;
    const error =
      ran.code !== 0
        ? `judge exit ${ran.code}: ${lastLine(ran.stderr || answer)}`
        : verdicts === null
          ? "judge answer was not JSON with a verdict per id"
          : null;
    saveAwayState(c, { ...awayState(c), lastJudge: nowIso(c.now), judgeError: error });
    return verdicts;
  }
}

function markPaged(ctx: Ctx, entries: Entry[]): void {
  const at = nowIso(ctx.now);
  const paged = ctx.db.prepare(
    "UPDATE item SET paged_at = ?, away_reason = ?, away_why = ?, away_now = ?, away_link = ? WHERE id = ?",
  );
  const reminded = ctx.db.prepare("UPDATE item SET reminded_at = ? WHERE id = ?");
  transaction(ctx.db, () => {
    for (const { group, verdict: v, again } of entries) {
      for (const id of group.ids) {
        if (again) reminded.run(at, id);
        else paged.run(at, v.reason, v.ask, v.now, v.link, id);
      }
    }
  });
}
