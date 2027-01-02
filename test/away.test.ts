import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Away, awayState, collapse, parseVerdicts, sampleText, slackSafe, threadKey } from "../src/away.ts";
import { type Ctx, ticketNew } from "../src/commands.ts";
import { loadConfig, setConfig } from "../src/config.ts";
import { all, type ItemRow, openDb } from "../src/db.ts";
import * as items from "../src/items.ts";
import type { Ran, System } from "../src/keys.ts";
import { plate } from "../src/plate.ts";
import { type Server, serve } from "../src/serve.ts";
import { ticketSums } from "../src/usage.ts";
import * as waits from "../src/waits.ts";

const MIN = 60_000;
const HOOK = "https://hooks.slack.com/services/T0/B0/secret";

let dir = "";
let db: DatabaseSync;
let clock = 0;
let idle = 0;
let locked = false;
let stored: string | null = HOOK;
let status = 200;
let posts: string[] = [];
let ran: string[] = [];
let judged: { args: string[]; input: string; cwd: string | undefined }[] = [];
let judge: (input: string) => Ran = () => ({ code: 127, stdout: "", stderr: "claude: not found" });

function sys(platform: NodeJS.Platform = "darwin", env: NodeJS.ProcessEnv = {}): System {
  return {
    platform,
    env,
    run: async (program, args, options) => {
      ran.push(program);
      if (program === "claude") {
        judged.push({ args, input: options?.input ?? "", cwd: options?.cwd });
        return judge(options?.input ?? "");
      }
      if (program === "security" && args[0] === "delete-generic-password") {
        const had = stored !== null;
        stored = null;
        return { code: had ? 0 : 44, stdout: "", stderr: "" };
      }
      if (program === "security")
        return stored === null ? { code: 44, stdout: "", stderr: "" } : { code: 0, stdout: `${stored}\n`, stderr: "" };
      if (program !== "ioreg") return { code: 127, stdout: "", stderr: "not found" };
      if (args.includes("IOHIDSystem"))
        return { code: 0, stdout: `| "HIDIdleTime" = ${idle * 1_000_000}\n`, stderr: "" };
      const lock = locked ? `"CGSSessionScreenIsLocked"=Yes,` : "";
      return { code: 0, stdout: `"IOConsoleUsers" = ({${lock}"kCGSSessionUserNameKey"="khai"})\n`, stderr: "" };
    },
    http: async (url, init) => {
      assert.equal(url, HOOK);
      posts.push((JSON.parse(String(init.body)) as { text: string }).text);
      return { status, text: async () => "ok", arrayBuffer: async () => new ArrayBuffer(0) };
    },
  };
}

const ctx = (): Ctx => ({ db, config: loadConfig(db), now: new Date(clock), files: "" });

function arrive(...rows: Record<string, unknown>[]): void {
  items.put(ctx(), rows.map((r) => JSON.stringify({ source: "slack", needs_me: true, ...r })).join("\n"));
}

const alert = (n: number, title = `#alerts · Grafana: [FIRING:${n}] HighErrorRate`) => ({
  kind: "alert",
  url: `https://x.slack.com/archives/C1/p${n}`,
  title,
  author: "Grafana",
  state: "alert",
});
const dm = (n: number, who = "ana") => ({
  kind: "message",
  url: `https://x.slack.com/archives/D1/p${n}`,
  title: `DM · ${who}: question ${n}`,
  author: who,
  state: "dm",
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docket-away-"));
  db = openDb(join(dir, "docket.db"));
  clock = Date.parse("2026-08-07T09:00:00Z");
  idle = 0;
  locked = false;
  stored = HOOK;
  status = 200;
  posts = [];
  ran = [];
  judged = [];
  judge = () => ({ code: 127, stdout: "", stderr: "claude: not found" });
  setConfig(db, "awayPing", "true", new Date(clock));
});

const away = (s: System = sys()) => new Away(s, ctx, join(dir, "judge"));

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const ask = (n: number, who = "kida", text = "can you check the deploy?") => ({
  ...dm(n, who),
  title: `DM · ${who}: ${text}`,
});
const thanks = (n: number) => ({
  ...dm(n, "taro"),
  title: "#general · taro: thanks everyone!",
  url: `https://x.slack.com/archives/C2/p${n}`,
});
const paged = () =>
  all<ItemRow>(db, "SELECT * FROM item WHERE paged_at IS NOT NULL ORDER BY id").map((i) => i.url?.split("/").at(-1));

describe("away paging by rules (no judge)", () => {
  beforeEach(() => setConfig(db, "judgeCommand", "[]", new Date(clock)));

  test("off: no idle check and no Keychain read", async () => {
    setConfig(db, "awayPing", "false", new Date(clock));
    arrive(alert(1));
    idle = 60 * MIN;
    await away().check();
    assert.deepEqual(ran, []);
    assert.deepEqual(posts, []);
  });

  test("present: nothing is posted", async () => {
    arrive(ask(1));
    idle = 2 * MIN;
    await away().check();
    assert.deepEqual(posts, []);
  });

  test("away: an ask and a repeating alert page; thanks, a plain message and a one-off alert do not", async () => {
    arrive(ask(1, "old"));
    clock += 5 * MIN;
    arrive(alert(2), alert(3), alert(4), ask(5), dm(6, "bo"), thanks(7));
    arrive(alert(8, "#alerts · Grafana: cert renewed"));
    clock += 10 * MIN;
    idle = 12 * MIN;
    await away().check();
    assert.deepEqual(posts, [
      [
        "docket: 2 to act on now (away 12 min)",
        "Incident · #alerts, Grafana · [FIRING:4] HighErrorRate\n  ×3 since 18:05, last 18:05 · repeating\n  https://x.slack.com/archives/C1/p4",
        'Blocked on you · DM from kida · 10 min ago\n  "can you check the deploy?"\n  https://x.slack.com/archives/D1/p5',
        "Not paged: 3 (1 alert, 2 messages) · on the plate",
      ].join("\n\n"),
    ]);
    assert.deepEqual(paged(), ["p2", "p3", "p4", "p5"]);
    assert.equal(awayState(ctx()).lastPing, new Date(clock).toISOString());
  });

  test("an incident pages at once; an ask waits for awayEvery and goes in the next", async () => {
    const docket = away();
    idle = 20 * MIN;
    clock += MIN;
    arrive(ask(1));
    await docket.check();
    clock += 5 * MIN;
    idle += 5 * MIN;
    arrive(ask(2, "bo"), alert(3), alert(4), alert(5));
    await docket.check();
    clock += 5 * MIN;
    idle += 5 * MIN;
    await docket.check();
    assert.equal(posts.length, 2);
    assert.match(posts[0] ?? "", /^docket: 1 to act on now[\s\S]*DM from kida/);
    assert.match(posts[1] ?? "", /^docket: 1 to act on now[\s\S]*Incident · #alerts/);
    assert.doesNotMatch(posts[1] ?? "", /DM from bo/);
    clock += 25 * MIN;
    idle += 25 * MIN;
    await docket.check();
    assert.equal(posts.length, 3);
    assert.match(posts[2] ?? "", /Blocked on you · DM from bo/);
  });

  test("one reminder after 30 minutes still away, never a third; a closed row is not reminded", async () => {
    const docket = away();
    idle = 20 * MIN;
    clock += MIN;
    arrive(ask(1), ask(2, "bo"));
    await docket.check();
    items.close(ctx(), [ask(2, "bo").url]);
    clock += 31 * MIN;
    idle += 31 * MIN;
    await docket.check();
    clock += 31 * MIN;
    idle += 31 * MIN;
    await docket.check();
    assert.equal(posts.length, 2);
    assert.match(
      posts[1] ?? "",
      /^docket: 1 to act on now \(away 51 min\)\n\nStill waiting · DM from kida · 31 min ago/,
    );
    assert.doesNotMatch(posts[1] ?? "", /bo/);
  });

  test("back and away again: what paged before is not paged again", async () => {
    const docket = away();
    idle = 20 * MIN;
    clock += MIN;
    arrive(ask(1));
    await docket.check();
    clock += 40 * MIN;
    idle = 0;
    await docket.check();
    clock += 20 * MIN;
    idle = 15 * MIN;
    await docket.check();
    assert.equal(posts.length, 1);
  });

  test("a locked screen is away before the idle threshold", async () => {
    clock += MIN;
    arrive(ask(1));
    idle = 30_000;
    locked = true;
    await away().check();
    assert.match(posts[0] ?? "", /^docket: 1 to act on now \(away 1 min\)/);
  });

  test("closed rows and review requests are not candidates", async () => {
    arrive(ask(1), ask(2, "bo"), { kind: "review_request", url: "https://github.com/a/b/pull/1", title: "x?" });
    items.close(ctx(), [ask(1).url]);
    idle = 20 * MIN;
    clock += 10 * MIN;
    await away().check();
    assert.equal(posts.length, 1);
    assert.match(posts[0] ?? "", /DM from bo/);
    assert.doesNotMatch(posts[0] ?? "", /kida|pull/);
  });

  test("no webhook URL: the error is kept, nothing is posted, and the plate says so", async () => {
    stored = null;
    arrive(ask(1));
    idle = 20 * MIN;
    clock += MIN;
    const docket = away();
    await docket.check();
    assert.deepEqual(posts, []);
    assert.equal(docket.hasUrl, false);
    assert.match(
      awayState(ctx()).error ?? "",
      /no webhook URL: security add-generic-password -U -s docket -a webhook -w/,
    );
    assert.match(plate(ctx()).text, /Also: .*away ping failing: no webhook URL/);
    assert.deepEqual(paged(), []);
  });

  test("a failed post is retried on the next check and never names the URL", async () => {
    arrive(ask(1));
    idle = 20 * MIN;
    clock += MIN;
    status = 500;
    const docket = away();
    await docket.check();
    const failed = awayState(ctx());
    assert.equal(failed.lastPing, null);
    assert.equal(failed.error, "webhook answered 500");
    status = 200;
    clock += MIN;
    await docket.check();
    assert.equal(posts.length, 2);
    assert.equal(awayState(ctx()).error, null);
  });

  test("an alert naming the repo of a PR merged lately is an incident", async () => {
    items.put(
      ctx(),
      JSON.stringify({
        source: "github",
        kind: "pr",
        url: "https://github.com/acme/infra/pull/5433",
        title: "api-gateway timeout change",
        state: "merged",
        needs_me: false,
      }),
    );
    clock += MIN;
    arrive(alert(1, "#alerts · Grafana: infra gateway 5xx"), alert(2, "#alerts · Grafana: infrastructure note"));
    idle = 20 * MIN;
    clock += MIN;
    await away().check();
    assert.match(
      posts[0] ?? "",
      /Incident · #alerts, Grafana · infra gateway 5xx\n {2}names infra; acme\/infra#5433 merged 18:00/,
    );
    assert.match(posts[0] ?? "", /Not paged: 1 \(1 alert\)/);
  });

  test("the plate marks what paged you", async () => {
    ticketNew(ctx(), "ENG-1", "Deploy", "inprogress");
    arrive({ ...ask(1), ticket: "ENG-1" });
    idle = 20 * MIN;
    clock += MIN;
    await away().check();
    assert.match(plate(ctx()).text, /d#\d+ {2}ENG-1 {2}DM · kida: can you check the deploy\? · paged 18:01/);
  });

  test("Linux is never away; Test posts a sample page", async () => {
    arrive(ask(1));
    const linux = away(sys("linux", { DOCKET_WEBHOOK_KEY: HOOK }));
    await linux.check();
    assert.deepEqual(posts, []);
    assert.equal(await linux.test(), "posted docket test: 2 to act on now (away 25 min)");
    assert.deepEqual(posts, [sampleText()]);
  });

  test("Remove deletes the keychain item; an environment URL is named instead", async () => {
    const docket = away();
    assert.equal(await docket.remove(), "webhook URL removed");
    assert.equal(stored, null);
    assert.equal(docket.hasUrl, false);
    assert.equal(await docket.remove(), "webhook URL removed");
    await assert.rejects(away(sys("darwin", { DOCKET_WEBHOOK_KEY: HOOK })).remove(), /DOCKET_WEBHOOK_KEY is set/);
  });
});

describe("judge", () => {
  type Answer = { page: boolean; reason?: string; ask?: string; now?: string; link?: string };
  const answer = (verdicts: Record<string, Answer>) => () => ({
    code: 0,
    stdout: `\`\`\`json\n${JSON.stringify(verdicts)}\n\`\`\``,
    stderr: "",
  });
  const ids = () =>
    Object.fromEntries(
      all<ItemRow>(db, "SELECT * FROM item WHERE source = 'slack' ORDER BY id").map((i) => [
        i.url?.split("/").at(-1)?.split("?")[0],
        i.id,
      ]),
    );
  const verdicts = () =>
    all<ItemRow>(db, "SELECT * FROM item WHERE source = 'slack' ORDER BY id").map((i) => [
      i.url?.split("/").at(-1),
      i.away_ping,
      i.away_reason,
      i.away_why,
    ]);
  const THREAD = "https://x.slack.com/archives/C9/p1796000000000100";

  beforeEach(() => {
    ticketNew(ctx(), "ENG-12", "Gateway rate limits", "inprogress");
    items.put(
      ctx(),
      JSON.stringify({
        source: "github",
        kind: "pr",
        url: "https://github.com/acme/infra/pull/5433",
        title: "api-gateway timeout change",
        ticket: "ENG-12",
        state: "merged",
        needs_me: false,
      }),
    );
    arrive({
      kind: "thread",
      url: THREAD,
      title: "#eng · mai: rollout plan",
      author: "mai",
      body: "Here is the rollout plan for the gateway.",
      needs_me: false,
    });
    waits.wait(ctx(), "ENG-12", "mai", THREAD, null);
    clock += MIN;
    arrive(
      { ...dm(1, "kida"), body: "Can you confirm the R1-02 fix before 13:00? I need it for the client report." },
      thanks(2),
      alert(3),
      alert(4),
      {
        kind: "thread",
        url: `${THREAD.replace("p1796000000000100", "p1796000000000200")}?thread_ts=1796000000.000100`,
        title: "#eng · mai: replied",
        author: "mai",
        body: "Is the timeout change safe to roll out today?",
      },
    );
    idle = 20 * MIN;
    clock += 10 * MIN;
  });

  test("the default command runs with no tools, settings or thinking, in the judge folder, and gets the whole context", async () => {
    judge = answer({});
    await away().check();
    const [call] = judged;
    assert.ok(call);
    assert.deepEqual(call.args.slice(0, 5), ["-p", "--model", "haiku", "--max-turns", "1"]);
    for (const flag of [
      "--tools",
      "--strict-mcp-config",
      "--setting-sources",
      "--no-session-persistence",
      "--system-prompt",
      "--output-format",
    ]) {
      assert.ok(call.args.includes(flag), flag);
    }
    assert.ok(call.args.includes('{"alwaysThinkingEnabled":false}'));
    assert.equal(call.cwd, join(dir, "judge"));
    const id = ids();
    assert.match(call.input, /^Decide which items must bring an engineer who is away back/);
    assert.match(
      call.input,
      new RegExp(
        `\\n--- ${id.p1} \\| message \\| DM \\| from kida \\| 18:01 \\| ticket -\\nCan you confirm the R1-02 fix before 13:00\\? I need it for the client report\\.\\nlinks: https://x.slack.com/archives/D1/p1\\n`,
      ),
    );
    assert.match(
      call.input,
      new RegExp(`\\n--- ${id.p4} \\| alert \\| #alerts \\| from Grafana \\| ×2 since 18:01, last 18:01 \\| `),
    );
    assert.match(
      call.input,
      /Is the timeout change safe to roll out today\?\nearlier: mai 18:00: Here is the rollout plan for the gateway\.\nmy open wait: asked mai at 18:00 \(ENG-12\)\n/,
    );
    assert.match(call.input, /\nENG-12 \| Gateway rate limits\n/);
    assert.match(
      call.input,
      /My PRs merged in the last 3h \(PR \| title \| ticket \| when\):\nacme\/infra#5433 \| api-gateway timeout change \| ENG-12 \| merged 18:00\n/,
    );
    assert.match(call.input, /Answer with JSON only, one entry per candidate id/);
  });

  test("only what the judge pages is posted, with its ask, why now and link; verdicts cover collapsed rows", async () => {
    const id = ids();
    judge = answer({
      [id.p1 as number]: {
        page: true,
        reason: "blocked",
        ask: "Confirm the R1-02 fix before 13:00 for the client report.",
        now: "deadline 13:00",
        link: "https://x.slack.com/archives/D1/p1",
      },
      [id.p2 as number]: { page: false },
      [id.p4 as number]: {
        page: true,
        reason: "incident",
        ask: "API 5xx after the infra#5433 merge <!channel>",
        now: "repeats; acme/infra#5433 merged 18:00",
        link: "https://evil.example.com/",
      },
      [id.p1796000000000200 as number]: { page: false },
    });
    await away().check();
    assert.deepEqual(posts, [
      [
        "docket: 2 to act on now (away 20 min)",
        "Incident · #alerts, Grafana · API 5xx after the infra#5433 merge &lt;!channel&gt;\n  ×2 since 18:01, last 18:01 · repeats; acme/infra#5433 merged 18:00\n  https://x.slack.com/archives/C1/p4",
        'Blocked on you · DM from kida · 10 min ago\n  "Confirm the R1-02 fix before 13:00 for the client report."\n  deadline 13:00\n  https://x.slack.com/archives/D1/p1',
        "Not paged: 2 (2 messages) · on the plate",
      ].join("\n\n"),
    ]);
    assert.deepEqual(verdicts().slice(1, 5), [
      ["p1", 1, "blocked", "Confirm the R1-02 fix before 13:00 for the client report."],
      ["p2", 0, "blocked", ""],
      ["p3", 1, "incident", "API 5xx after the infra#5433 merge <!channel>"],
      ["p4", 1, "incident", "API 5xx after the infra#5433 merge <!channel>"],
    ]);
    assert.equal(awayState(ctx()).judgeError, null);
  });

  test("each row is judged once and a no is never posted; an alert that fires again is judged again", async () => {
    judge = answer({ [ids().p1 as number]: { page: false } });
    const docket = away();
    await docket.check();
    clock += MIN;
    idle += MIN;
    await docket.check();
    assert.equal(judged.length, 1);
    assert.deepEqual(posts, []);
    arrive(alert(4));
    items.put(
      ctx(),
      JSON.stringify({
        ...alert(9, alert(4).title),
        source: "slack",
        needs_me: true,
        url: "https://x.slack.com/archives/C1/p9",
      }),
    );
    clock += MIN;
    idle += MIN;
    judge = answer({
      [ids().p4 as number]: { page: true, reason: "incident", ask: "5xx keeps firing", now: "fired again" },
    });
    await docket.check();
    assert.equal(judged.length, 2);
    assert.doesNotMatch(judged[1]?.input ?? "", /R1-02/);
    assert.match(posts[0] ?? "", /Incident · #alerts, Grafana · 5xx keeps firing\n {2}×3 since/);
  });

  test("an id the judge leaves out stays silent", async () => {
    judge = answer({ [ids().p2 as number]: { page: false } });
    await away().check();
    assert.deepEqual(posts, []);
  });

  test("a failed judge falls back to rules, never a dump; the plate says so; it rests until awayEvery", async () => {
    judge = () => ({ code: 1, stdout: "", stderr: "rate limited" });
    const docket = away();
    await docket.check();
    assert.equal(posts.length, 1);
    assert.match(posts[0] ?? "", /^docket: 2 to act on now/);
    assert.match(posts[0] ?? "", /Blocked on you · DM from kida/);
    assert.match(posts[0] ?? "", /Blocked on you · #eng, mai/);
    assert.doesNotMatch(posts[0] ?? "", /thanks|HighErrorRate/);
    assert.equal(awayState(ctx()).judgeError, "judge exit 1: rate limited");
    assert.equal(all<ItemRow>(db, "SELECT * FROM item WHERE judged_at IS NOT NULL").length, 0);
    assert.match(plate(ctx()).text, /Also: .*away judge failing: judge exit 1: rate limited/);
    clock += MIN;
    idle += MIN;
    await docket.check();
    assert.equal(judged.length, 1);
  });

  test("an answer wrapped in Claude Code's result is read, and its tokens count as judge", async () => {
    const wrapped = (verdicts: object, more: object = {}) => ({
      type: "result",
      session_id: "j1",
      result: JSON.stringify(verdicts),
      modelUsage: { "claude-haiku-5-5": { inputTokens: 1224, outputTokens: 280, costUSD: 0.0004 } },
      ...more,
    });
    const id = ids().p1 as number;
    judge = () => ({ code: 0, stdout: JSON.stringify(wrapped({ [id]: { page: false } })), stderr: "" });
    await away().check();
    assert.equal(awayState(ctx()).judgeError, null);
    assert.equal(all<ItemRow>(db, "SELECT * FROM item WHERE away_ping = 0 AND judged_at IS NOT NULL").length > 0, true);
    const sums = ticketSums(db, "");
    assert.deepEqual(
      sums.map((s) => [s.line, s.tokens, s.cost]),
      [["judge", 1504, 0.0004]],
    );
  });

  test("a failed run that prints a result shows its words, not the JSON", async () => {
    const failed = { type: "result", session_id: "j2", is_error: true, result: "limit reached", modelUsage: {} };
    judge = () => ({ code: 1, stdout: JSON.stringify(failed), stderr: "" });
    await away().check();
    assert.equal(awayState(ctx()).judgeError, "judge exit 1: limit reached");
  });

  test("an answer that is not JSON is a failed judge", async () => {
    judge = () => ({ code: 0, stdout: "I think the first one matters.", stderr: "" });
    await away().check();
    assert.equal(awayState(ctx()).judgeError, "judge answer was not JSON with a verdict per id");
    assert.match(posts[0] ?? "", /DM from kida/);
  });

  test("a verdict needs a boolean page; ask is cut to 300 characters; a link must come from the input", () => {
    const group = (id: number) => ({ item: { id, kind: "message" } as ItemRow, ids: [id] });
    assert.equal(parseVerdicts('{"1": {"page": "yes"}}', [group(1)], ""), null);
    const v = parseVerdicts(
      `{"1": {"page": true, "ask": "${"x".repeat(400)}", "link": "https://a.example/1"}, "2": {"page": true, "link": "https://b.example/"}}`,
      [group(1), group(2)],
      "links: https://a.example/1",
    );
    assert.equal(v?.get(1)?.ask.length, 300);
    assert.equal(v?.get(1)?.reason, "blocked");
    assert.equal(v?.get(1)?.link, "https://a.example/1");
    assert.equal(v?.get(2)?.link, null);
  });

  test("thread keys match a reply to its parent", () => {
    assert.equal(threadKey(THREAD), "C9:1796000000000100");
    assert.equal(
      threadKey("https://x.slack.com/archives/C9/p1796000000000200?thread_ts=1796000000.000100"),
      "C9:1796000000000100",
    );
    assert.equal(threadKey("https://github.com/a/b/pull/1"), "https://github.com/a/b/pull/1");
  });
});

describe("collapse and escaping", () => {
  const row = (over: Partial<ItemRow>): ItemRow => ({
    id: 0,
    source: "slack",
    ref: "r",
    kind: "alert",
    title: "#alerts · Grafana: [FIRING:1] HighErrorRate",
    url: null,
    state: null,
    author: "Grafana",
    avatar: null,
    ticket_id: null,
    needs_me: 1,
    first_seen: "2026-08-07T09:00:00.000Z",
    changed_at: "",
    closed_at: null,
    snoozed_until: null,
    ignored: null,
    detached: 0,
    judged_at: null,
    away_ping: null,
    away_why: null,
    body: null,
    detail: null,
    ask: null,
    ask_answer: null,
    ask_at: null,
    review_ask: 0,
    away_reason: null,
    away_now: null,
    away_link: null,
    paged_at: null,
    reminded_at: null,
    auto: null,
    judge: 0,
    ...over,
  });

  test("alerts collapse on the title without digits within 2h; a different alert stays apart", () => {
    const groups = collapse([
      row({ id: 1 }),
      row({ id: 2, title: "#alerts · Grafana: [FIRING:2] HighErrorRate", first_seen: "2026-08-07T10:00:00.000Z" }),
      row({ id: 3, title: "#alerts · Grafana: [FIRING:1] DiskFull", first_seen: "2026-08-07T10:00:00.000Z" }),
      row({ id: 4, first_seen: "2026-08-07T11:30:00.000Z" }),
    ]);
    assert.deepEqual(
      groups.map((g) => [g.item.id, g.ids.length]),
      [
        [2, 2],
        [3, 1],
        [4, 1],
      ],
    );
  });

  test("messages collapse on place and sender", () => {
    const groups = collapse([
      row({ id: 1, kind: "message", title: "DM · ana: a", author: "ana" }),
      row({ id: 2, kind: "message", title: "DM · ana: b", author: "ana" }),
      row({ id: 3, kind: "message", title: "DM · bo: c", author: "bo" }),
    ]);
    assert.deepEqual(
      groups.map((g) => [g.item.id, g.ids.length]),
      [
        [2, 2],
        [3, 1],
      ],
    );
  });

  test("Slack control characters are escaped", () => {
    assert.equal(slackSafe("<!channel> & <http://x|y>"), "&lt;!channel&gt; &amp; &lt;http://x|y&gt;");
  });
});

describe("dashboard", () => {
  let server: Server;

  beforeEach(async () => {
    db.close();
    server = await serve({
      dbPath: join(dir, "docket.db"),
      port: 0,
      now: () => new Date(clock),
      env: {},
      system: sys(),
      fetchers: [],
      awayCheckMs: 3_600_000,
    });
    db = openDb(join(dir, "docket.db"));
  });

  afterEach(async () => {
    await server.close();
  });

  test("Settings shows the Away section and Test posts through the API", async () => {
    const html = await (await fetch(`${server.url}/settings?part=1`)).text();
    assert.match(html, /Ping when away/);
    assert.match(html, /data-act="away-test"/);
    assert.match(html, /data-config-input="judgePrompt"/);
    assert.match(html, /&quot;haiku&quot;/);
    const r = await fetch(`${server.url}/api/v1/away/test`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(r.status, 200);
    assert.deepEqual(posts, [sampleText()]);
    assert.equal(all<ItemRow>(db, "SELECT * FROM item").length, 0);
  });

  test("a stored URL can be replaced or removed from Settings", async () => {
    const webhook = async () =>
      /<span class="set-label">Webhook<\/span>[\s\S]*?<\/div><\/div>/.exec(
        await (await fetch(`${server.url}/settings?part=1`)).text(),
      )?.[0] ?? "";
    await fetch(`${server.url}/api/v1/away/test`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: "{}",
    });
    const before = await webhook();
    assert.match(before, /stored<\/span>/);
    assert.match(before, /data-act="away-remove"/);
    assert.match(
      before,
      /data-reveal="replace-webhook" aria-expanded="false">Replace<\/button><button type="button" class="" data-act="away-remove"[\s\S]*data-reveal-body="replace-webhook" hidden>[\s\S]*security add-generic-password -U -s docket -a webhook -w/,
    );
    const r = await fetch(`${server.url}/api/v1/away/remove`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(r.status, 200);
    const after = await webhook();
    assert.match(after, /not stored<\/span>/);
    assert.doesNotMatch(after, /away-remove|data-reveal/);
    assert.match(after, /security add-generic-password -U/);
  });
});
