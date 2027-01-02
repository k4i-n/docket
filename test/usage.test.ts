import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type Io, run } from "../src/cli.ts";
import { openDb } from "../src/db.ts";
import { priceOf } from "../src/prices.ts";
import { type Server, serve } from "../src/serve.ts";
import { amount, money, pair } from "../src/usage.ts";

const NONE = { input: 0, cache_write: 0, cache_write_1h: 0, cache_read: 0, output: 0 };
const PR = "https://github.com/acme/web/pull/12";

let dir = "";
let dbFile = "";
let stdin = "";
let clock = "";
let session: string | undefined;
let server: Server;

const now = () => new Date(clock);

async function docket(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const io: Io = {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    readStdin: () => stdin,
    env: { DOCKET_DB: dbFile, DOCKET_URL: server.url, CLAUDE_CODE_SESSION_ID: session },
    now,
  };
  return { code: await run(argv, io), out, err };
}

async function ok(...argv: string[]): Promise<string> {
  const r = await docket(...argv);
  assert.equal(r.code, 0, `docket ${argv.join(" ")} failed: ${r.err}`);
  return r.out;
}

function at(minute: number): string {
  return `2026-12-06T01:${String(minute).padStart(2, "0")}:00.000Z`;
}

async function spend(id: string, minute: number, output: number, more: object = {}): Promise<string> {
  stdin = JSON.stringify({
    id,
    agent: "test",
    session: "s1",
    at: at(minute),
    model: "claude-opus-5-6",
    output,
    ...more,
  });
  return await ok("usage", "add", "-");
}

type Listed = { total: { tokens: number }; items: { kind: string; title: string; tokens: number }[] };

async function split(ticket: string): Promise<Record<string, number>> {
  const { items } = JSON.parse(await ok("usage", "list", ticket, "--json")) as Listed;
  return Object.fromEntries(items.map((i) => [`${i.kind} ${i.title}`, i.tokens]));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "docket-usage-"));
  dbFile = join(dir, "docket.db");
  stdin = "";
  session = undefined;
  clock = at(0);
  server = await serve({ dbPath: dbFile, port: 0, now, env: {}, fetchers: [], settleCheckMs: 20 });
  await ok("ticket", "add", "id", "ENG-1", "title", "Sessions");
  await ok("step", "add", "ENG-1", "title", "ship it");
  session = "s1";
});

afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("prices", () => {
  test("each token type has its own price; one-hour cache writes cost more than five-minute ones", () => {
    const opus = (t: object, fast = false) => priceOf("claude-opus-5-6", { ...NONE, ...t }, fast);
    assert.equal(opus({ input: 1e6 }), 4);
    assert.equal(opus({ cache_write: 1e6 }), 5);
    assert.equal(opus({ cache_write: 1e6, cache_write_1h: 1e6 }), 8);
    assert.equal(opus({ cache_read: 1e6 }), 0.2);
    assert.equal(opus({ output: 1e6 }), 20);
    assert.equal(opus({ output: 1e6 }, true), 40);
  });

  test("a dated id is its model, a long Haiku prompt costs more, an unknown model has no price", () => {
    assert.equal(priceOf("claude-haiku-4-5-20251001", { ...NONE, output: 1e6 }, false), 5);
    assert.equal(priceOf("claude-haiku-5-5", { ...NONE, input: 100_000 }, false), 0.01);
    assert.equal(priceOf("claude-haiku-5-5", { ...NONE, input: 200_000 }, false), 0.1);
    assert.equal(priceOf("gpt-x", { ...NONE, output: 1e6 }, false), null);
  });

  test("figures stay short", () => {
    assert.deepEqual([950, 12_345, 999_950, 4_810_000, 152e6].map(amount), ["950", "12.3K", "1M", "4.8M", "152M"]);
    assert.deepEqual([0, 0.004, 18.4, 1234.5].map(money), ["$0.00", "<$0.01", "$18.40", "$1,235"]);
    assert.equal(pair({ ...NONE, tokens: 1200, cost: null }), "1.2K tokens");
  });
});

describe("matching", () => {
  test("tokens go to the item written next in the same session; what follows the last write waits", async () => {
    await spend("a", 1, 100);
    clock = at(2);
    stdin = "";
    await ok("draft", "add", "ENG-1", "label", "estimate", "text", "hello");
    await spend("b", 3, 30);
    await spend("other", 3, 7, { session: "s2" });
    assert.deepEqual(await split("ENG-1"), { "draft estimate": 100 });
    clock = at(4);
    await ok("step", "set", "ENG-1#1", "state", "done");
    assert.deepEqual(await split("ENG-1"), { "draft estimate": 100, "step ship it": 30 });
    assert.match(await ok("usage", "list"), /pending {2}<\$0\.01 {2}7/);
  });

  test("calls sent after the write they led to still find it", async () => {
    clock = at(5);
    await ok("draft", "add", "ENG-1", "label", "estimate", "text", "hello");
    clock = at(6);
    await ok("step", "set", "ENG-1#1", "state", "done");
    await spend("late", 4, 100);
    assert.deepEqual(await split("ENG-1"), { "draft estimate": 100 });
  });

  test("planning and the log count on the ticket; a log line that closes a step counts on the step", async () => {
    await spend("a", 1, 10);
    clock = at(2);
    await ok("step", "add", "ENG-1", "title", "later");
    await spend("b", 3, 20);
    clock = at(4);
    await ok("log", "add", "ENG-1", "text", "found it");
    await spend("c", 5, 40);
    clock = at(6);
    await ok("log", "add", "ENG-1", "text", "shipped", "step", "1");
    assert.deepEqual(await split("ENG-1"), { "ticket not tied to one item": 30, "step ship it": 40 });
  });

  test("a linked PR takes the tokens before it, and an explicit item wins over the session", async () => {
    await spend("a", 1, 50);
    clock = at(2);
    stdin = JSON.stringify({ source: "github", kind: "pr", url: PR, ref: PR, title: "feat: x", ticket: "ENG-1" });
    await ok("link", "add", "-");
    const step = JSON.parse(await ok("step", "show", "ENG-1#1", "--json")) as { did: string };
    await spend("b", 1, 5, { item: step.did });
    const r = await split("ENG-1");
    assert.equal(r["PR feat: x"], 50);
    assert.equal(r["step ship it"], 5);
  });

  test("a removed item's tokens stay on its ticket, also after a rename and a merge", async () => {
    await spend("a", 1, 100);
    clock = at(2);
    await ok("draft", "add", "ENG-1", "label", "estimate", "text", "hello");
    await ok("draft", "remove", "ENG-1#1");
    assert.deepEqual(await split("ENG-1"), { "ticket not tied to one item": 100 });
    await ok("ticket", "set", "ENG-1", "id", "ENG-9");
    assert.deepEqual(await split("ENG-9"), { "ticket not tied to one item": 100 });
    await ok("ticket", "add", "id", "ENG-2", "title", "Other");
    await ok("ticket", "set", "ENG-9", "into", "ENG-2");
    assert.deepEqual(await split("ENG-2"), { "ticket not tied to one item": 100 });
  });
});

describe("usage add", () => {
  test("the same id counts once; an unknown model has tokens and no price; a given cost is kept", async () => {
    assert.equal(await spend("a", 1, 100), "usage: 1 new, 0 already known");
    assert.equal(await spend("a", 1, 100), "usage: 0 new, 1 already known");
    await spend("b", 1, 1000, { model: "gpt-x", item: "ENG-1" });
    assert.match(await ok("usage", "list", "ENG-1"), /^1K tokens\n/);
    await spend("c", 1, 1000, { model: "gpt-x", item: "ENG-1", cost: 1.5 });
    assert.match(await ok("ticket", "show", "ENG-1"), /cost: "≈ \$1\.50, 2K tokens"/);
  });

  test("a bad line names itself and nothing is stored", async () => {
    const good = JSON.stringify({ id: "x", agent: "t", session: "s", at: at(1), model: "m", output: 1 });
    for (const [bad, why] of [
      ["{", "line 2: not JSON"],
      [good.replace('"output":1', '"output":-1'), "line 2: output is a count of tokens"],
      [good.replace('"id":"x"', '"id":""'), "line 2: id is missing"],
      [good.replace('"output"', '"out"'), "line 2: unknown field out"],
    ] as const) {
      stdin = `${good}\n${bad}`;
      const r = await docket("usage", "add", "-");
      assert.equal(r.code, 1);
      assert.ok(r.err.includes(why), r.err);
    }
    assert.equal(await ok("usage", "list"), "no usage");
  });
});

describe("the Claude Code hook", () => {
  const entry = (id: string, minute: number, output: number, more: object = {}) =>
    `${JSON.stringify({
      type: "assistant",
      sessionId: "s1",
      timestamp: at(minute),
      message: { id, model: "claude-opus-5-6", usage: { input_tokens: 1, output_tokens: output, speed: "standard" } },
      ...more,
    })}\n`;

  async function hook(path: string): Promise<void> {
    stdin = JSON.stringify({ transcript_path: path });
    assert.deepEqual(await docket("hook", "run", "usage"), { code: 0, out: "", err: "" });
  }

  function since(time: string): void {
    const db = openDb(dbFile);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'usage_since'").run(time);
    db.close();
  }

  async function total(): Promise<number> {
    const { total: sum } = JSON.parse(await ok("usage", "list", "--json")) as Listed;
    return sum?.tokens ?? 0;
  }

  test("each message counts once, only new whole lines are read, and subagents count too", async () => {
    since(at(1));
    const path = join(dir, "s1.jsonl");
    writeFileSync(path, `${entry("old", 0, 500)}${entry("a", 2, 9)}${entry("a", 2, 9)}not json\n`);
    await hook(path);
    assert.equal(await total(), 10);
    const half = entry("b", 3, 19);
    appendFileSync(path, half.slice(0, 40));
    await hook(path);
    assert.equal(await total(), 10);
    appendFileSync(path, half.slice(40));
    mkdirSync(join(dir, "s1", "subagents", "deep"), { recursive: true });
    writeFileSync(join(dir, "s1", "subagents", "deep", "agent-1.jsonl"), entry("c", 3, 99));
    await hook(path);
    assert.equal(await total(), 130);
  });

  test("bad input is silent", async () => {
    stdin = "nope";
    assert.deepEqual(await docket("hook", "run", "usage"), { code: 0, out: "", err: "" });
    await hook(join(dir, "missing.jsonl"));
  });
});

const entry = (id: string, minute: number, output: number, more: object = {}) =>
  `${JSON.stringify({
    type: "assistant",
    sessionId: "s1",
    timestamp: at(minute),
    message: { id, model: "claude-opus-5-6", usage: { output_tokens: output } },
    ...more,
  })}\n`;

async function hook(name: string, input: object): Promise<string> {
  stdin = JSON.stringify(input);
  const r = await docket("hook", "run", name);
  assert.deepEqual([r.code, r.err], [0, ""]);
  return r.out;
}

async function prompt(text: string): Promise<string> {
  return await hook("plate", { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: text });
}

async function used(tool: string, input: object, more: object = {}): Promise<void> {
  await hook("record", { session_id: "s1", tool_name: tool, tool_input: input, duration_ms: 50, ...more });
}

async function endSession(): Promise<void> {
  await hook("usage", { session_id: "s1", hook_event_name: "SessionEnd" });
}

function folder(ticket: string, file = "plan.md"): string {
  mkdirSync(join(dir, "files", ticket), { recursive: true });
  const path = join(dir, "files", ticket, file);
  writeFileSync(path, "x");
  return path;
}

async function lines(): Promise<Record<string, number>> {
  const { tickets } = JSON.parse(await ok("usage", "list", "--json")) as {
    tickets: { ticket: string | null; line: string | null; tokens: number }[];
  };
  return Object.fromEntries(tickets.map((t) => [t.ticket ?? t.line, t.tokens]));
}

async function becomes(expected: Record<string, number>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (JSON.stringify(await lines()) === JSON.stringify(expected)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(await lines(), expected);
}

async function threeTickets(): Promise<void> {
  session = undefined;
  await ok("ticket", "add", "id", "ENG-2", "title", "Second");
  await ok("ticket", "add", "id", "ENG-3", "title", "Third");
  session = "s1";
}

describe("settling", () => {
  beforeEach(threeTickets);

  test("a session that changed tickets leaves the rest on the last one it changed", async () => {
    await ok("log", "add", "ENG-2", "text", "one");
    clock = at(1);
    await ok("log", "add", "ENG-3", "text", "two");
    await ok("ticket", "show", "ENG-1");
    await spend("a", 2, 10);
    assert.deepEqual(await lines(), { pending: 10 });
    await endSession();
    assert.deepEqual(await lines(), { "ENG-3": 10 });
  });

  test("a session that changed none and read one ticket is that ticket's", async () => {
    await ok("ticket", "show", "ENG-2");
    await ok("ticket", "show", "ENG-2");
    await ok("item", "list");
    await ok("item", "find", "Third");
    await spend("a", 1, 10);
    await endSession();
    assert.deepEqual(await lines(), { "ENG-2": 10 });
  });

  test("a session that read several or none is unassigned, listed with its date, and placed by hand", async () => {
    await ok("ticket", "show", "ENG-2");
    await ok("ticket", "show", "ENG-3");
    await spend("a", 1, 1e6);
    await spend("b", 1, 20, { session: "s2" });
    assert.match(await ok("usage", "list", "pending"), /- s2 {2}/);
    await endSession();
    assert.deepEqual(await lines(), { pending: 20, unassigned: 1e6 });
    assert.equal(await ok("usage", "list", "unassigned"), "- s1  2026-12-06 10:01  $20.00  1M");
    session = "other";
    assert.equal(await ok("usage", "set", "ENG-3", "session", "s1"), "ENG-3: ≈ $20.00, 1M tokens");
    assert.deepEqual(await lines(), { "ENG-3": 1e6, pending: 20 });
    assert.equal(await ok("usage", "list", "unassigned"), "nothing unassigned");
    assert.match((await docket("usage", "set", "ENG-3", "session", "nope")).err, /no usage of session nope/);
  });

  test("an hour of quiet settles; a resumed session's later calls are placed on their own", async () => {
    await ok("ticket", "show", "ENG-2");
    await spend("a", 1, 10);
    clock = at(58);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(await lines(), { pending: 10 });
    clock = "2026-12-06T02:01:00.000Z";
    await becomes({ "ENG-2": 10 });
    await spend("b", 62 - 5, 7);
    await ok("log", "add", "ENG-3", "text", "resumed");
    assert.deepEqual(await lines(), { "ENG-2": 10, "ENG-3": 7 });
    await endSession();
    assert.deepEqual(await lines(), { "ENG-2": 10, "ENG-3": 7 });
  });

  test("a session still at work does not settle", async () => {
    await ok("ticket", "show", "ENG-2");
    await spend("a", 1, 10);
    clock = at(50);
    await used("Bash", { command: "ls" });
    clock = "2026-12-06T02:30:00.000Z";
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(await lines(), { pending: 10 });
  });
});

describe("signals from tools", () => {
  beforeEach(threeTickets);

  test("writing a file in a ticket's folder changes it, opening one reads it, other files are nothing", async () => {
    await spend("a", 0, 10);
    await used("Read", { file_path: folder("ENG-2") });
    await used("Edit", { file_path: join(dir, "code.ts") });
    await used("Write", { file_path: join(dir, "files", "NOPE-1", "x.md") });
    assert.deepEqual(await lines(), { pending: 10 });
    await used("Edit", { file_path: folder("ENG-3") });
    assert.deepEqual(await lines(), { "ENG-3": 10 });
  });

  test("a command changes the ticket it names only when a file there changed, else it reads it", async () => {
    folder("ENG-2");
    folder("ENG-3");
    await spend("a", 0, 10);
    clock = new Date(Date.now() + 60_000).toISOString();
    await used("Bash", { command: `cat ${join(dir, "files", "ENG-2", "plan.md")}` });
    assert.deepEqual(await lines(), { pending: 10 });
    clock = new Date().toISOString();
    await used("Bash", { command: `sed -i '' s/x/y/ "${join(dir, "files", "ENG-3")}/plan.md"` });
    assert.deepEqual(await lines(), { "ENG-3": 10 });
  });

  test("a path that only a heredoc body quotes is not read", async () => {
    folder("ENG-2");
    clock = new Date(Date.now() + 60_000).toISOString();
    await used("Bash", { command: `cat > /tmp/x <<'E'\nsee ${join(dir, "files", "ENG-2", "plan.md")}\nE` });
    await spend("a", 0, 10);
    await endSession();
    assert.deepEqual(await lines(), { unassigned: 10 });
  });
});

describe("subagents", () => {
  beforeEach(threeTickets);

  async function transcripts(main: string, sub: string): Promise<void> {
    mkdirSync(join(dir, "s1", "subagents"), { recursive: true });
    writeFileSync(join(dir, "s1.jsonl"), main);
    writeFileSync(join(dir, "s1", "subagents", "agent-x.jsonl"), sub);
    const db = openDb(dbFile);
    db.prepare("UPDATE meta SET value = '' WHERE key = 'usage_since'").run();
    db.close();
    await hook("usage", { session_id: "s1", transcript_path: join(dir, "s1.jsonl") });
  }
  const ofX = { agentId: "x", isSidechain: true };

  test("cost goes to the ticket the subagent changed, also through docket, and the main session keeps its own", async () => {
    clock = at(3);
    await ok("log", "add", "ENG-2", "text", "from the subagent");
    await used("Bash", { command: "docket log add ENG-2 text 'from the subagent'" }, { agent_id: "x" });
    clock = at(6);
    await ok("log", "add", "ENG-3", "text", "main");
    await transcripts(entry("m", 1, 100), entry("x1", 2, 10, ofX) + entry("x2", 4, 5, ofX));
    assert.deepEqual(await lines(), { "ENG-3": 100, "ENG-2": 15 });
  });

  test("one that changed nothing follows the main session, until it changes a ticket", async () => {
    clock = at(5);
    await ok("log", "add", "ENG-3", "text", "main");
    await transcripts(entry("m", 1, 100), entry("x1", 2, 10, ofX));
    assert.deepEqual(await lines(), { "ENG-3": 110 });
    clock = at(7);
    await used("Write", { file_path: folder("ENG-2") }, { agent_id: "x" });
    assert.deepEqual(await lines(), { "ENG-3": 100, "ENG-2": 10 });
  });
});

describe("triage", () => {
  beforeEach(threeTickets);

  test("a turn started with triage is triage whatever it changes, and later turns follow the rules", async () => {
    for (const [i, words] of ["/triage", "Triage my inbox", "/docket:triage now"].entries()) {
      clock = at(i * 10 + 1);
      await prompt(words);
      await ok("log", "add", "ENG-2", "text", `placed ${i}`);
      await ok("ticket", "show", "ENG-3");
      await spend(`t${i}`, i * 10 + 2, 10);
    }
    assert.deepEqual(await lines(), { triage: 30 });
    clock = at(40);
    await prompt("<task-notification> done");
    await spend("still", 41, 1);
    clock = at(42);
    await prompt("the triage is fine, now fix ENG-1");
    await spend("next", 43, 5);
    await endSession();
    assert.deepEqual(await lines(), { triage: 31, unassigned: 5 });
  });
});

describe("the question to the agent", () => {
  beforeEach(async () => {
    await threeTickets();
    await prompt("look at these");
    await ok("ticket", "show", "ENG-1");
    await spend("a", 1, 10);
  });

  test("is asked once per set of tickets read, never with one ticket or after a change", async () => {
    assert.doesNotMatch(await prompt("and"), /cost pending/);
    await ok("ticket", "show", "ENG-2");
    assert.match(await prompt("and"), /docket: cost pending: ENG-1 or ENG-2\? Place it with docket usage set <ticket>/);
    assert.doesNotMatch(await prompt("and"), /cost pending/);
    await ok("ticket", "show", "ENG-3");
    assert.match(await prompt("and"), /cost pending: ENG-1, ENG-2 or ENG-3\?/);
    clock = at(2);
    assert.equal(await ok("usage", "set", "ENG-2"), "ENG-2: ≈ <$0.01, 10 tokens");
    await spend("b", 1, 5);
    assert.deepEqual(await lines(), { "ENG-2": 15 });
    assert.doesNotMatch(await prompt("and"), /cost pending/);
  });

  test("triage is an answer too, and covers the turn that gives it", async () => {
    clock = at(2);
    await prompt("sort them");
    await ok("usage", "set", "triage");
    await spend("b", 3, 5);
    assert.deepEqual(await lines(), { triage: 15 });
  });

  test("a shell with no session names one", async () => {
    session = undefined;
    assert.match((await docket("usage", "set", "ENG-1")).err, /no session of its own/);
    assert.match((await docket("usage", "set", "ENG-1", "s1")).err, /docket usage set <ticket>/);
  });
});

describe("docket's own agent runs", () => {
  const AGY = { input_tokens: 300, output_tokens: 20, thinking_tokens: 15, cache_read_tokens: 700, total_tokens: 320 };

  async function sync(script: string): Promise<{ status: string; detail: string }> {
    const program = join(dir, "agy");
    writeFileSync(program, `#!/bin/sh\n${script}\n`);
    chmodSync(program, 0o755);
    await ok("config", "set", "syncCommand", JSON.stringify([program]));
    const headers = { authorization: `Bearer ${server.token}`, "content-type": "application/json" };
    await fetch(`${server.url}/api/v1/sync`, { method: "POST", headers, body: '{"what":"agent"}' });
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const r = await fetch(`${server.url}/api/v1/sync`, { headers: { ...headers, accept: "application/json" } });
      const state = (await r.json()) as { status: string; detail: string };
      if (state.status !== "running") return state;
    }
    throw new Error("the sync did not end");
  }
  const printed = (result: object) => `cat <<'E'\n${JSON.stringify(result)}\nE`;

  test("a sync by agy counts on its own line in tokens, with no guessed price, and shows its answer", async () => {
    const state = await sync(printed({ conversation_id: "c1", response: "read\n3 judged\n", usage: AGY }));
    assert.deepEqual([state.status, state.detail], ["finished", "3 judged"]);
    assert.deepEqual(await lines(), { sync: 1020 });
    assert.match(
      await ok("usage", "list"),
      /^1K tokens\n- sync {2}1K\nmodels:\n- agy {2}1K\ninput 300 .* cache read 700/,
    );
  });

  test("a sync by Claude Code counts once, from its hook when that ran, else from its result", async () => {
    const result = {
      type: "result",
      session_id: "c2",
      result: "done",
      modelUsage: { "claude-opus-5-6": { inputTokens: 1, outputTokens: 9, cacheReadInputTokens: 90, costUSD: 0.5 } },
    };
    await sync(printed(result));
    assert.deepEqual(await lines(), { sync: 100 });
    assert.match(await ok("usage", "list"), /sync {2}\$0\.50 {2}100/);

    const path = join(dir, "c3.jsonl");
    writeFileSync(path, entry("h", 59, 40, { sessionId: "c3" }));
    const input = JSON.stringify({ session_id: "c3", transcript_path: path });
    const cli = join(import.meta.dirname, "..", "src", "cli.ts");
    const db = openDb(dbFile);
    db.prepare("UPDATE meta SET value = '' WHERE key = 'usage_since'").run();
    db.close();
    await sync(
      `echo '${input}' | '${process.execPath}' '${cli}' hook run usage\n${printed({ ...result, session_id: "c3" })}`,
    );
    assert.deepEqual(await lines(), { sync: 140 });
  });

  test("plain text output still works and counts nothing", async () => {
    const state = await sync("echo fine");
    assert.deepEqual([state.status, state.detail], ["finished", "fine"]);
    assert.equal(await ok("usage", "list"), "no usage");
  });
});

test("a database from before settling keeps what was placed and settles the rest", async () => {
  await spend("placed", 1, 10, { item: "ENG-1" });
  await spend("loose", 1, 5, { session: "s2" });
  await server.close();
  const db = new DatabaseSync(dbFile);
  db.exec(`DROP INDEX usage_open; DROP TABLE usage_read; DROP TABLE usage_turn; DROP TABLE usage_seen;
    ALTER TABLE usage DROP COLUMN thread; ALTER TABLE usage DROP COLUMN label; ALTER TABLE usage DROP COLUMN settled;
    ALTER TABLE usage_mark DROP COLUMN thread; UPDATE meta SET value = '53' WHERE key = 'schema_version'`);
  db.close();
  clock = at(30);
  server = await serve({ dbPath: dbFile, port: 0, now, env: {}, fetchers: [], settleCheckMs: 20 });
  assert.deepEqual(await lines(), { "ENG-1": 10, pending: 5 });
  clock = "2026-12-06T02:02:00.000Z";
  await becomes({ "ENG-1": 10, unassigned: 5 });
});

test("the plugin sends file tools to the record hook", () => {
  const { hooks } = JSON.parse(readFileSync(join(import.meta.dirname, "..", "hooks", "hooks.json"), "utf8"));
  assert.equal(hooks.PostToolUse[0].matcher, "Bash|Read|Edit|Write|NotebookEdit");
});

test("the dashboard shows a ticket's cost, its split, an open row's cost and the Log's cost panel", async () => {
  const page = async (path: string) => await (await fetch(`${server.url}${path}`)).text();
  assert.doesNotMatch(await page("/t/ENG-1"), /class="cost"/);
  assert.doesNotMatch(await page("/?panel=log"), /cost-panel/);
  await spend("a", 1, 1e6, { item: "ENG-1#1" });
  await spend("b", 1, 1e6, { model: "gpt-x" });
  const ticket = await page("/t/ENG-1");
  assert.match(ticket, /<summary class="cost-sum">≈ \$20\.00 · 1M tokens<\/summary>/);
  assert.match(ticket, /<div class="n-cost">≈ \$20\.00 · 1M tokens<\/div>/);
  const log = await page("/?panel=log");
  assert.match(log, /cost-total">≈ \$20\.00 · 2M tokens</);
  assert.match(log, /<td colspan="2">Pending<\/td>/);
});
