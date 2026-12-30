import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type Io, run } from "../src/cli.ts";
import { type Server, serve } from "../src/serve.ts";

const NOW = new Date("2026-12-06T01:00:00Z");

let dir = "";
let dbFile = "";
let stdin = "";
let session: string | undefined;
let server: Server;

type Out = { code: number; out: string; err: string };

async function docket(...argv: string[]): Promise<Out> {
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
    now: () => NOW,
  };
  const code = await run(argv, io);
  return { code, out, err };
}

async function ok(...argv: string[]): Promise<string> {
  const r = await docket(...argv);
  assert.equal(r.code, 0, `docket ${argv.join(" ")} failed: ${r.err}`);
  return r.out;
}

async function data(...argv: string[]): Promise<Record<string, unknown>> {
  return JSON.parse(await ok(...argv, "--json")) as Record<string, unknown>;
}

async function refused(...argv: string[]): Promise<string> {
  const r = await docket(...argv);
  assert.equal(r.code, 1, `docket ${argv.join(" ")} should fail: ${r.out}`);
  return r.err;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "docket-cli-"));
  dbFile = join(dir, "docket.db");
  stdin = "";
  server = await serve({ dbPath: dbFile, port: 0, now: () => NOW, env: {}, fetchers: [] });
});

afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function ticket(): Promise<void> {
  await ok("ticket", "add", "id", "ENG-1", "title", "Sessions");
  await ok("step", "add", "ENG-1", "title", "read the code");
  await ok("step", "add", "ENG-1", "title", "write the migration");
}

describe("entities", () => {
  test("add, show and set print YAML; closing a step names the next one", async () => {
    await ticket();
    assert.match(
      await ok("step", "show", "ENG-1#1"),
      /^did: d#\d+\nkind: step\nkey: ENG-1#1\nparent: ENG-1\nstate: open\n/,
    );
    const done = await ok("step", "set", "ENG-1#1", "state", "done");
    assert.match(done, /state: done/);
    assert.match(done, /next:\n {2}did: d#\d+\n {2}kind: step\n {2}key: ENG-1#2/);
  });

  test("--json prints the same data as JSON", async () => {
    await ticket();
    const s = await data("step", "show", "ENG-1#2");
    assert.equal(s.title, "write the migration");
    assert.equal(s.place, "2 of 2");
  });

  test("@path reads a file, - reads stdin, @@ keeps a literal @, null clears", async () => {
    await ticket();
    const file = join(dir, "plan.md");
    writeFileSync(file, "first\nsecond\n");
    await ok("note", "add", "ENG-1", "title", "plan", "text", `@${file}`);
    assert.equal((await data("note", "show", "ENG-1#1")).text, "first\nsecond\n");
    stdin = "from stdin";
    await ok("note", "set", "ENG-1#1", "text", "-");
    assert.equal((await data("note", "show", "ENG-1#1")).text, "from stdin");
    await ok("ticket", "set", "ENG-1", "owner", "@@ana");
    assert.equal((await data("ticket", "show", "ENG-1")).owner, "@ana");
    await ok("ticket", "set", "ENG-1", "owner", "null");
    assert.equal((await data("ticket", "show", "ENG-1")).owner, null);
    assert.match(await refused("note", "set", "ENG-1#1", "text", "@/no/such/file"), /no file \/no\/such\/file/);
    assert.match(await refused("note", "set", "ENG-1#1", "title", "-", "text", "-"), /stdin is read once/);
  });

  test("list takes a parent and filters; a field given twice matches either value", async () => {
    await ticket();
    await ok("step", "set", "ENG-1#1", "state", "done");
    const open = await data("step", "list", "ENG-1", "state", "open");
    assert.deepEqual(
      (open.items as { key: string }[]).map((s) => s.key),
      ["ENG-1#2"],
    );
    const both = await data("step", "list", "ENG-1", "state", "open", "state", "done");
    assert.equal(both.total, 2);
    const page = await data("step", "list", "ENG-1", "-n", "1", "--all");
    assert.equal(page.try, "docket step list ENG-1 -n 1 --offset 1 --all");
    assert.match(await ok("step", "list", "ENG-1"), /^d#\d+ {2}ENG-1#2 {2}open {2}write the migration\n\+1 closed/);
    assert.match(await ok("step", "list", "ENG-1", "--full"), /^items:\n- did: d#/);
    assert.equal(((await data("ticket", "list")).items as unknown[]).length, 1);
  });

  test("links come in on stdin", async () => {
    await ticket();
    stdin = JSON.stringify({
      source: "github",
      kind: "pr",
      ref: "acme/web#7",
      title: "Fix",
      url: "https://github.com/acme/web/pull/7",
    });
    await ok("link", "add", "-");
    await ok("link", "set", "acme/web#7", "parent", "ENG-1");
    assert.equal((await data("link", "show", "acme/web#7")).key, "ENG-1#1");
    assert.match(await refused("link", "add"), /link add -/);
  });
});

describe("errors", () => {
  test("are YAML on stderr with what to try and what is allowed, exit 1", async () => {
    await ticket();
    const kind = await refused("step", "show", "ENG-1");
    assert.equal(kind, "error: ENG-1 is a ticket\ntry: docket ticket show ENG-1");
    const field = await refused("step", "set", "ENG-1#1", "colour", "red");
    assert.match(
      field,
      /^error: "colour is not a step field you can set; fields: .*"\nfield: colour\nallowed:\n- state\n/,
    );
    const json = await docket("step", "set", "ENG-1#1", "state", "later", "--json");
    assert.deepEqual(JSON.parse(json.err), {
      error: 'state "later" is not a step state',
      field: "state",
      allowed: ["open", "started", "done", "dropped"],
    });
    assert.match(await refused("step", "set", "ENG-1#1", "title"), /fields come in pairs/);
    assert.match(await refused("step", "set", "ENG-1#1", "title", "a", "title", "b"), /title is given twice/);
  });

  test("old commands are refused with the new form to type", async () => {
    await ticket();
    assert.match(await refused("plate"), /^error: docket plate is now docket item list/);
    assert.match(await refused("ticket", "ENG-1"), /try: docket ticket show ENG-1/);
    assert.match(await refused("step", "edit", "d#3"), /docket step edit is now docket step set <key>/);
    assert.match(await refused("item", "put"), /try: docket link add -/);
    assert.match(await refused("item", "d#3"), /try: docket item show d#3/);
    assert.match(await refused("done", "d#3"), /state done/);
    assert.match(await refused("serve"), /docket service run/);
    assert.match(await refused("service", "install"), /try: docket service add/);
    assert.match(await refused("nonsense"), /no command nonsense/);
    const flag = await docket("step", "add", "ENG-1", "x", "--after", "d#2");
    assert.equal(flag.code, 2);
    assert.match(flag.err, /try: docket help/);
  });

  test("docket down says how to start it", async () => {
    await server.close();
    server = { ...server, url: "http://127.0.0.1:9" } as Server;
    assert.match(
      await refused("ticket", "list"),
      /docket is not running at http:\/\/127\.0\.0\.1:9\ntry: docket service add/,
    );
    server = await serve({ dbPath: dbFile, port: 0, now: () => NOW, env: {}, fetchers: [] });
  });
});

describe("item", () => {
  test("show takes any key, find quotes its words, list is the plate", async () => {
    await ticket();
    assert.match(await ok("item", "show", "ENG-1#2"), /kind: step/);
    const found = await data("item", "find", "migration");
    assert.deepEqual(
      (found.items as { key: string }[]).map((i) => i.key),
      ["ENG-1#2"],
    );
    assert.equal(((await data("item", "find", "migration", "ENG-1")).items as unknown[]).length, 1);
    assert.match(await refused("item", "find", "a", "b", "c"), /quote the words/);
    assert.match(await ok("item", "list", "--all"), /^To do:\n- d#\d+ {2}ENG-1#1 /m);
    assert.match(await ok("item", "list", "--all", "--full"), /group: todo/);
    assert.match(await refused("item", "list", "--new", "--all"), /one of --new, --open, --all/);
    assert.match(await ok("item", "list", "--sync"), /^tickets:\n {2}ENG-1 /m);
    assert.match(await refused("item", "list", "--sync", "--all"), /--sync takes only --full/);
    assert.match(await ok("item", "list", "--sync", "--full"), /^tickets:/);
  });
});

describe("config", () => {
  test("show and set, a command key written straight to the file", async () => {
    await ok("config", "set", "timezone", '"Europe/Berlin"');
    assert.match(await ok("config", "show", "timezone"), /Europe\/Berlin/);
    await ok("config", "set", "syncCommand", '["echo","hi"]');
    assert.match(await ok("config", "show", "syncCommand"), /echo/);
    assert.match(await refused("config", "set", "timezone", "Berlin"), /a config value is JSON/);
    assert.match(await refused("config", "timezone"), /docket config is now docket config show/);
  });

  test("script and slack sources are added, set, listed and removed", async () => {
    await ok("config", "source", "add", "script", "echo", "every", "5m", "--", "node", "x.mjs");
    await ok("config", "source", "set", "echo", "every", "10m", "on", "false");
    const sources = await ok("config", "source", "list");
    assert.match(sources, /echo/);
    assert.doesNotMatch(sources, /^tickets:/m);
    await ok("config", "source", "add", "slack", "acme");
    assert.match(await ok("config", "show"), /acme/);
    await ok("config", "source", "remove", "slack-acme");
    assert.doesNotMatch(await ok("config", "show"), /acme/);
    await ok("config", "source", "remove", "echo");
    assert.doesNotMatch(await ok("config", "source", "list"), /echo/);
    assert.match(await refused("config", "source", "set", "echo", "colour", "red"), /allowed:\n- "on"\n- every/);
    assert.match(await refused("config", "source", "add", "script", "x", "--", "y"), /every 5m --/);
  });

  test("backups are listed and taken", async () => {
    await ok("config", "backup", "add");
    assert.match(await ok("config", "backup", "list"), /docket-/);
    assert.match(await refused("config", "backup", "drop"), /allowed:\n- list\n- add\n- restore/);
  });
});

describe("hooks and help", () => {
  test("the prompt hook hears what the human typed, so a gate can be answered with it", async () => {
    await ticket();
    await ok("gate", "add", "ENG-1", "question", "Ship it?");
    stdin = JSON.stringify({ session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: "yes, go ahead" });
    await ok("hook", "run", "plate");
    session = "s2";
    assert.match(await refused("gate", "set", "ENG-1", "state", "yes", "said", "yes, go ahead"), /in this session/);
    session = "s1";
    assert.match(await ok("gate", "set", "ENG-1", "state", "yes", "said", "yes, go ahead"), /state: "yes"/);
  });

  test("merge and remove back the database up first", async () => {
    await ticket();
    await ok("ticket", "add", "id", "ENG-2", "title", "Twin");
    await ok("ticket", "set", "ENG-2", "into", "ENG-1");
    assert.match(await ok("config", "backup", "list"), /-before-merge\.db/);
    await ok("ticket", "add", "id", "ENG-3", "title", "Empty");
    await ok("ticket", "remove", "ENG-3");
    assert.match(await ok("config", "backup", "list"), /-before-delete\.db/);
  });

  test("hook run plate reads the session from stdin and stays silent on bad input", async () => {
    await ticket();
    stdin = JSON.stringify({ session_id: "s1", hook_event_name: "SessionStart" });
    assert.match(await ok("hook", "run", "plate"), /^docket plate: /);
    stdin = "not json";
    assert.equal(await ok("hook", "run", "plate"), "");
    assert.equal(await ok("hook", "run", "gate"), "");
    assert.equal(await ok("hook", "run", "record"), "");
    assert.match(await refused("hook", "run", "other"), /no hook other/);
    stdin = "not json";
    for (const old of ["plate", "record", "record-gate"]) assert.equal(await ok(old, "--hook"), "", old);
  });

  test("help prints the grammar; no command prints it with exit 2", async () => {
    assert.match(await ok("help"), /^docket <kind> <verb>/);
    const bare = await docket();
    assert.equal(bare.code, 2);
    assert.match(bare.out, /kinds {3}ticket step gate wait draft note file link log/);
  });
});
