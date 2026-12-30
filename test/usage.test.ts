import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  server = await serve({ dbPath: dbFile, port: 0, now, env: {}, fetchers: [] });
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
    assert.match(await ok("usage", "list"), /unassigned {2}<\$0\.01 {2}7/);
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
  assert.match(log, /Unassigned/);
});
