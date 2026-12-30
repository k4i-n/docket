import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { all, openDb } from "../src/db.ts";
import * as entity from "../src/entity.ts";
import { hear } from "../src/said.ts";
import { DocketError } from "../src/util.ts";

const NOW = new Date("2026-12-06T01:00:00Z");
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(): commands.Ctx {
  const dir = mkdtempSync(join(tmpdir(), "docket-entity-"));
  dirs.push(dir);
  const db = openDb(join(dir, "docket.db"));
  return { db, config: loadConfig(db), now: NOW, files: join(dir, "files") };
}

type Data = Record<string, unknown>;

function call(
  ctx: commands.Ctx,
  kind: string,
  verb: string,
  rest: Partial<entity.EntityCall> = {},
  stdin?: string,
): Data {
  return entity.run(ctx, { kind, verb, ...rest }, null, stdin ?? null).json as Data;
}

function refused(work: () => unknown): Data {
  try {
    work();
  } catch (e) {
    if (!(e instanceof DocketError)) throw e;
    return { error: e.message, ...e.data };
  }
  throw new Error("expected a refusal");
}

function ticketWithSteps(ctx: commands.Ctx): void {
  call(ctx, "ticket", "add", { fields: { id: "ENG-1", title: "Sessions" } });
  call(ctx, "step", "add", { parent: "ENG-1", fields: { title: "read the code" } });
  call(ctx, "note", "add", { parent: "ENG-1", fields: { title: "plan", text: "first\nsecond" } });
  call(ctx, "step", "add", { parent: "ENG-1", fields: { title: "write the migration" } });
}

describe("keys", () => {
  test("a ticket id, a child key and a d# name the same entities", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const step = call(ctx, "step", "show", { key: "ENG-1#2" });
    assert.equal(step.kind, "step");
    assert.equal(step.title, "write the migration");
    assert.equal(step.place, "2 of 2");
    assert.deepEqual(call(ctx, "step", "show", { key: String(step.did) }).key, "ENG-1#2");
    assert.equal(call(ctx, "note", "show", { key: "ENG-1#1" }).title, "plan");
    assert.equal(call(ctx, "ticket", "show", { key: "eng-1" }).key, "ENG-1");
  });

  test("a key of another kind is refused with the command to type", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const e = refused(() => call(ctx, "draft", "show", { key: "ENG-1#2" }));
    assert.equal(e.error, "ENG-1#2 is a step");
    assert.equal(e.try, "docket step show ENG-1#2");
    const both = refused(() => call(ctx, "draft", "show", { key: "ENG-1#1" }));
    assert.equal(both.error, "ENG-1#1 names a step and a note on ENG-1");
  });

  test("an unknown key says what a key looks like; a renamed key says where it went", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    assert.match(String(refused(() => call(ctx, "step", "show", { key: "ENG-1#9" })).error), /no ENG-1#9/);
    assert.match(String(refused(() => call(ctx, "ticket", "show", { key: "step 3" })).error), /a key is FR-9/);
    call(ctx, "ticket", "set", { key: "ENG-1", fields: { id: "ENG-7" } });
    const old = refused(() => call(ctx, "step", "show", { key: "ENG-1#2" }));
    assert.equal(old.error, "ENG-1#2: ENG-1 is now ENG-7, and its steps are numbered there");
    assert.equal(old.try, "docket step list ENG-7");
    assert.equal(refused(() => call(ctx, "ticket", "show", { key: "ENG-1" })).error, "ENG-1 is now ENG-7");
  });

  test("item show takes any key; a number that names two kinds asks which", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    assert.equal((entity.itemShow(ctx, "ENG-1#2").json as Data).kind, "step");
    const both = refused(() => entity.itemShow(ctx, "ENG-1#1"));
    assert.equal(both.error, "ENG-1#1 names a step and a note on ENG-1");
    assert.equal(both.try, "docket step show ENG-1#1  or  docket note show ENG-1#1");
    assert.equal((entity.itemShow(ctx, "ENG-1").json as Data).kind, "ticket");
  });
});

describe("show", () => {
  test("a ticket lists its open children by kind and the last log lines", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "step", "set", { key: "ENG-1#1", fields: { state: "done" } });
    call(ctx, "log", "add", { parent: "ENG-1", fields: { text: "read it all" } });
    const t = call(ctx, "ticket", "show", { key: "ENG-1" });
    assert.deepEqual(
      (t.steps as Data[]).map((s) => s.key),
      ["ENG-1#2"],
    );
    assert.deepEqual(
      (t.notes as Data[]).map((s) => s.title),
      ["plan"],
    );
    assert.deepEqual(t.closed, ["1 steps (docket step list ENG-1 --all)"]);
    assert.equal((t.log as Data[])[0]?.text, "read it all");
    assert.equal(t.state, "todo");
    const full = call(ctx, "ticket", "show", { key: "ENG-1", full: true });
    assert.deepEqual(
      (full.steps as Data[]).map((s) => [s.key, s.state]),
      [
        ["ENG-1#1", "done"],
        ["ENG-1#2", "open"],
      ],
    );
    assert.equal(full.closed, null);
  });

  test("a ticket's text gives one line per child and per log line", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "log", "add", { parent: "ENG-1", fields: { text: "read it\nall" } });
    const text = entity.run(ctx, { kind: "ticket", verb: "show", key: "ENG-1" }).text;
    assert.match(
      text,
      /^steps:\n- d#\d+ {2}ENG-1#1 {2}open {2}read the code\n- d#\d+ {2}ENG-1#2 {2}open {2}write the migration$/m,
    );
    assert.match(text, /^log:\n- 2026-12-06 \d\d:\d\d {2}read it all$/m);
    assert.doesNotMatch(text, /kind: step/);
  });

  test("the text form is YAML", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const text = entity.run(ctx, { kind: "note", verb: "show", key: "ENG-1#1" }).text;
    assert.match(text, /^did: d#\d+\nkind: note\nkey: ENG-1#1\nparent: ENG-1\ntitle: plan\n/);
    assert.match(text, /text: \|-\n {2}first\n {2}second/);
  });
});

describe("set", () => {
  test("closing a step returns the next open step", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const r = call(ctx, "step", "set", { key: "ENG-1#1", fields: { state: "done", evidence: "read" } });
    assert.equal(r.state, "done");
    assert.equal(r.evidence, "read");
    assert.deepEqual((r.next as Data).key, "ENG-1#2");
  });

  test("several fields change together or not at all", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const e = refused(() => call(ctx, "step", "set", { key: "ENG-1#1", fields: { title: "renamed", after: "5" } }));
    assert.match(String(e.error), /no open or done step 5 on ENG-1/);
    assert.equal(call(ctx, "step", "show", { key: "ENG-1#1" }).title, "read the code");
  });

  test("a stale rev is refused; the current rev is accepted and bumped", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const rev = Number(call(ctx, "note", "show", { key: "ENG-1#1" }).rev);
    assert.match(
      String(
        refused(() => call(ctx, "note", "set", { key: "ENG-1#1", fields: { text: "x", rev: String(rev + 5) } })).error,
      ),
      /is stale/,
    );
    const r = call(ctx, "note", "set", { key: "ENG-1#1", fields: { text: "x", rev: String(rev) } });
    assert.equal(r.text, "x");
    assert.ok(Number(r.rev) > rev);
  });

  test("a field or state the kind does not have is refused with what is allowed", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const field = refused(() => call(ctx, "step", "set", { key: "ENG-1#1", fields: { colour: "red" } }));
    assert.equal(field.field, "colour");
    assert.ok((field.allowed as string[]).includes("title"));
    const state = refused(() => call(ctx, "step", "set", { key: "ENG-1#1", fields: { state: "later" } }));
    assert.deepEqual(state.allowed, ["open", "started", "done", "dropped"]);
    assert.match(String(refused(() => call(ctx, "step", "set", { key: "ENG-1#1", fields: {} })).error), /at least one/);
  });

  test("a ticket moves folders and reorders; null clears a field", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "ticket", "add", { fields: { id: "ENG-2", title: "Two" } });
    call(ctx, "ticket", "set", { key: "ENG-1", fields: { summary: "waiting on review", owner: "ana" } });
    assert.equal(call(ctx, "ticket", "show", { key: "ENG-1" }).summary, "waiting on review");
    call(ctx, "ticket", "set", { key: "ENG-1", fields: { summary: null, state: "inprogress" } });
    const t = call(ctx, "ticket", "show", { key: "ENG-1" });
    assert.equal(t.summary, null);
    assert.equal(t.state, "inprogress");
    assert.equal(t.owner, "ana");
  });

  test("an agent may drop a gate, and answers it only with words the human typed after it opened", () => {
    const ctx = setup();
    const at = (minutes: number) => ({ ...ctx, now: new Date(ctx.now.getTime() + minutes * 60_000) });
    ticketWithSteps(ctx);
    hear(at(-5), "s1", "yes, ship it");
    const g = call(ctx, "gate", "add", { parent: "ENG-1", fields: { question: "Ship it?" } });
    assert.equal(g.state, "open");
    assert.match(
      String(refused(() => call(ctx, "gate", "add", { parent: "ENG-1", fields: { question: "Again?" } })).error),
      /already has an open gate/,
    );
    const answer = (c: commands.Ctx, state: string, said?: string) =>
      call(c, "gate", "set", {
        session: "s1",
        key: String(g.key),
        fields: { state, ...(said === undefined ? {} : { said }) },
      });
    assert.match(String(refused(() => answer(at(1), "yes")).error), /quote the words/);
    assert.match(String(refused(() => answer(at(1), "yes", "yes, ship it")).error), /no message typed in this session/);
    hear(at(2), "s1", "no, do not ship it yet");
    hear(at(2), "s1", "/deploy yes, ship it");
    hear(at(2), "s2", "yes, ship it");
    assert.match(String(refused(() => answer(at(3), "yes", "ship it")).error), /quote a whole sentence/);
    assert.match(String(refused(() => answer(at(3), "yes", "yes, ship it")).error), /no message typed in this session/);
    hear(at(2), "s1", "Good.  Ship it\nnow, I\u2019m sure");
    assert.match(String(refused(() => answer(at(3), "dropped", "ship it")).error), /said goes with/);
    assert.equal(answer(at(3), "yes", "good. ship it").state, "yes");
    const log = call(ctx, "log", "list", { parent: "ENG-1" }).lines as Data[];
    assert.ok(log.some((e) => e.text === 'gate answered yes from chat: "good. ship it"'));

    const again = call(at(4), "gate", "add", { parent: "ENG-1", fields: { question: "Announce it?" } });
    for (const [typed, said] of [
      ["/Users/x/plan.md looks good, yes", "/Users/x/plan.md looks good, yes"],
      ["ok 👍", "ok"],
      ["- **yes**", "yes"],
      ["yes, ship it\nto production", "yes, ship it to production"],
    ] as const) {
      const c = setup();
      ticketWithSteps(c);
      const q = call(c, "gate", "add", { parent: "ENG-1", fields: { question: "Ship it?" } });
      hear(c, "s1", typed);
      assert.equal(call(c, "gate", "set", { key: String(q.key), fields: { state: "yes", said } }).state, "yes", typed);
    }
    hear(at(5), "s1", "いいえ、まだです。明日また聞いて");
    assert.equal(
      call(at(6), "gate", "set", { key: String(again.key), fields: { state: "no", said: "いいえ、まだです" } }).state,
      "no",
    );
    const last = call(at(7), "gate", "add", { parent: "ENG-1", fields: { question: "Post it?" } });
    const dropped = call(ctx, "gate", "set", { key: String(last.key), fields: { state: "dropped" } });
    assert.equal(dropped.state, "dropped");
    assert.equal(dropped.title, "Post it?");
  });

  test("a gate without a question mark and an id that is no folder name are refused before anything is written", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const gate = refused(() => call(ctx, "gate", "add", { parent: "ENG-1", fields: { question: "Ship now" } }));
    assert.match(String(gate.error), /end it with "\?"/);
    assert.equal(call(ctx, "gate", "list", { parent: "ENG-1", all: true }).total, 0);
    refused(() => call(ctx, "ticket", "add", { fields: { id: "NEW-a/b", title: "x" } }));
    assert.equal(call(ctx, "ticket", "list").total, 1);
  });

  test("adding a step whose title names a day says how to date it", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const add = (fields: Record<string, string>) => call(ctx, "step", "add", { parent: "ENG-1", fields }).hint;
    assert.match(
      String(add({ title: "renew before 2027-02-05" })),
      /^the title names 2027-02-05: docket step set d#\d+ date 2027-02-05$/,
    );
    assert.equal(add({ title: "renew before 2027-02-05", date: "2027-02-04" }), undefined);
  });

  test("a draft's send time reads the same on set as on add", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const d = call(ctx, "draft", "add", { parent: "ENG-1", fields: { label: "r", text: "hi", at: "tomorrow 12:00" } });
    const sendAt = () => all<{ send_at: string | null }>(ctx.db, "SELECT send_at FROM draft")[0]?.send_at;
    const added = sendAt();
    call(ctx, "draft", "set", { key: String(d.key), fields: { at: "30m" } });
    assert.equal(sendAt(), "2026-12-06T01:30:00.000Z");
    call(ctx, "draft", "set", { key: String(d.key), fields: { at: "tomorrow 12:00" } });
    assert.equal(sendAt(), added);
    call(ctx, "draft", "set", { key: String(d.key), fields: { at: null } });
    assert.equal(sendAt(), null);
  });

  test("moving a wait's ping is not recorded as the human pinging, and open takes the time off", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const fields = { who: "Ana", url: "https://acme.slack.com/archives/C1/p1", until: "1d" };
    const w = call(ctx, "wait", "add", { parent: "ENG-1", fields });
    assert.equal(call(ctx, "wait", "set", { key: String(w.key), fields: { until: "3d" } }).state, "later");
    assert.equal(all(ctx.db, "SELECT * FROM event WHERE source = 'human'").length, 0);
    assert.equal(call(ctx, "wait", "set", { key: String(w.key), fields: { state: "open" } }).state, "open");
  });

  test("merge carries an open gate and the summary over, refuses two gates, and never replaces a file", () => {
    const ctx = setup();
    const file = (id: string, body: string) => {
      mkdirSync(join(ctx.files, id), { recursive: true });
      writeFileSync(join(ctx.files, id, "plan.md"), body);
    };
    call(ctx, "ticket", "add", { fields: { id: "ENG-1", title: "Target" } });
    file("ENG-1", "target");
    const source = (body: string) => {
      call(ctx, "ticket", "add", { fields: { id: "ENG-2", title: "Source" } });
      file("ENG-2", body);
    };
    source("first");
    call(ctx, "ticket", "set", { key: "ENG-2", fields: { summary: "half done" } });
    call(ctx, "gate", "add", { parent: "ENG-2", fields: { question: "Pay it?" } });
    call(ctx, "ticket", "set", { key: "ENG-2", fields: { into: "ENG-1" } });
    const gates = call(ctx, "gate", "list", { parent: "ENG-1" }).items as Data[];
    assert.deepEqual(
      gates.map((g) => g.title),
      ["Pay it?"],
    );
    const log = call(ctx, "log", "list", { parent: "ENG-1" }).lines as Data[];
    assert.ok(log.some((e) => e.text === "merged ENG-2: Source · summary: half done"));
    source("second");
    call(ctx, "gate", "add", { parent: "ENG-2", fields: { question: "Again?" } });
    const both = refused(() => call(ctx, "ticket", "set", { key: "ENG-2", fields: { into: "ENG-1" } }));
    assert.match(String(both.error), /both have an open gate/);
    call(ctx, "gate", "set", { key: String(gates[0]?.key), fields: { state: "dropped" } });
    call(ctx, "ticket", "set", { key: "ENG-2", fields: { into: "ENG-1" } });
    const read = (name: string) => readFileSync(join(ctx.files, "ENG-1", name), "utf8");
    assert.deepEqual(
      [read("plan.md"), read("plan (from ENG-2).md"), read("plan (from ENG-2 2).md")],
      ["target", "first", "second"],
    );
  });

  test("a search on one ticket finds its log lines behind newer ones elsewhere, and a page's next command keeps the filters", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "ticket", "add", { fields: { id: "ENG-2", title: "Other" } });
    call(ctx, "log", "add", { parent: "ENG-1", fields: { text: "kubernetes upgraded" } });
    for (let i = 0; i < 60; i++) call(ctx, "log", "add", { parent: "ENG-2", fields: { text: `kubernetes ${i}` } });
    const hits = (entity.itemFind(ctx, "kubernetes", "ENG-1", 10).json as { items: Data[] }).items;
    assert.deepEqual(
      hits.map((h) => h.match),
      ["kubernetes upgraded"],
    );
    const day = call(ctx, "log", "list", { fields: { date: "2026-12-06", kind: "log" } });
    assert.equal((day.lines as Data[])[0]?.text, "kubernetes 59");
    assert.equal(day.try, "docket log list date 2026-12-06 kind log -n 10 --offset 10");
    assert.equal(
      call(ctx, "step", "list", { parent: "ENG-1", fields: { state: "open" }, n: 1 }).try,
      "docket step list ENG-1 state open -n 1 --offset 1",
    );
  });

  test("what the human typed is kept for a day, and messages the harness writes are not", () => {
    const ctx = setup();
    const at = (hours: number) => ({ ...ctx, now: new Date(ctx.now.getTime() + hours * 3_600_000) });
    const kept = () => all<{ text: string }>(ctx.db, "SELECT text FROM said ORDER BY id").map((r) => r.text);
    hear(ctx, "s1", "first");
    hear(ctx, "s1", "<task-notification>done</task-notification>");
    hear(at(1), "s2", "second");
    assert.deepEqual(kept(), ["first", "second"]);
    hear(at(24.5), "s1", "third");
    assert.deepEqual(kept(), ["second", "third"]);
  });

  test("a log entry can close the step it finishes, or neither is written", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "log", "add", {
      parent: "ENG-1",
      fields: { text: "migration is in", step: "2", ref: "https://x.dev/1" },
    });
    const step = call(ctx, "step", "show", { key: "ENG-1#2" });
    assert.deepEqual([step.state, step.evidence], ["done", "https://x.dev/1"]);
    refused(() => call(ctx, "log", "add", { parent: "ENG-1", fields: { text: "lost entry", step: "99" } }));
    const log = call(ctx, "log", "list", { parent: "ENG-1" }).lines as Data[];
    assert.ok(!log.some((e) => String(e.text).includes("lost entry")));
  });
});

describe("add", () => {
  test("every kind counts on its own", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const w = call(ctx, "wait", "add", {
      parent: "ENG-1",
      fields: { who: "Ana", url: "https://acme.slack.com/archives/C1/p1" },
    });
    const d = call(ctx, "draft", "add", { parent: "ENG-1", fields: { label: "ask ana", text: "Can we?" } });
    assert.equal(w.key, "ENG-1#1");
    assert.equal(d.key, "ENG-1#1");
    assert.equal(d.text, "Can we?");
  });

  test("a duplicate draft label or note title is refused", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "draft", "add", { parent: "ENG-1", fields: { label: "ask ana", text: "a" } });
    const e = refused(() => call(ctx, "draft", "add", { parent: "ENG-1", fields: { label: "ask ana", text: "b" } }));
    assert.match(String(e.try), /^docket draft set ENG-1#\d+ text @file$/);
    assert.match(
      String(refused(() => call(ctx, "note", "add", { parent: "ENG-1", fields: { title: "plan", text: "x" } })).error),
      /already has a note/,
    );
  });

  test("a missing required field and a file add are refused", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    assert.equal(refused(() => call(ctx, "step", "add", { parent: "ENG-1", fields: {} })).field, "title");
    assert.deepEqual(refused(() => call(ctx, "file", "add", { parent: "ENG-1" })).allowed, ["list", "show"]);
    assert.match(String(refused(() => call(ctx, "step", "add", { fields: { title: "x" } })).error), /give the ticket/);
  });

  test("links come from stdin and are placed with set parent", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const line = JSON.stringify({
      source: "github",
      kind: "pr",
      ref: "acme/web#7",
      title: "Fix",
      url: "https://github.com/acme/web/pull/7",
    });
    assert.match(String(refused(() => call(ctx, "link", "add")).error), /stdin/);
    call(ctx, "link", "add", {}, line);
    assert.deepEqual(
      (call(ctx, "link", "list").items as Data[]).map((i) => i.key),
      ["acme/web#7"],
    );
    const placed = call(ctx, "link", "set", { key: "https://github.com/acme/web/pull/7", fields: { parent: "ENG-1" } });
    assert.equal(placed.key, "ENG-1#1");
    assert.equal(placed.parent, "ENG-1");
    assert.equal(call(ctx, "link", "show", { key: "acme/web#7" }).key, "ENG-1#1");
  });

  test("a handled PR stays open until GitHub merges or closes it", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const pr = (state: string) =>
      JSON.stringify({
        source: "github",
        kind: "pr",
        ref: "acme/web#8",
        url: "https://github.com/acme/web/pull/8",
        title: "Ship",
        state,
      });
    call(ctx, "link", "add", {}, pr("approved"));
    call(ctx, "link", "set", { key: "acme/web#8", fields: { parent: "ENG-1", state: "done" } });
    const open = () => (call(ctx, "link", "list", { parent: "ENG-1" }).items as Data[]).map((i) => [i.key, i.state]);
    assert.deepEqual(open(), [["ENG-1#1", "handled"]]);
    assert.deepEqual(
      (call(ctx, "link", "list", { parent: "ENG-1", fields: { state: "handled" } }).items as Data[]).length,
      1,
    );
    assert.equal(call(ctx, "link", "set", { key: "ENG-1#1", fields: { state: "done" } }).state, "handled");
    assert.equal(call(ctx, "link", "set", { key: "ENG-1#1", fields: { state: "open" } }).state, "open");
    call(ctx, "link", "set", { key: "ENG-1#1", fields: { state: "handled" } });
    call(ctx, "link", "add", {}, pr("merged"));
    assert.deepEqual(open(), []);
  });

  test("a handled PR GitHub gave no state for is done", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const url = "https://github.com/acme/web/releases/tag/v1.0.0";
    call(ctx, "link", "add", {}, JSON.stringify({ source: "github", kind: "pr", ref: url, url, title: url }));
    call(ctx, "link", "set", { key: url, fields: { parent: "ENG-1" } });
    assert.equal(call(ctx, "link", "show", { key: "ENG-1#1" }).state, "open");
    assert.equal(call(ctx, "link", "set", { key: "ENG-1#1", fields: { state: "done" } }).state, "done");
  });
});

describe("remove", () => {
  test("a removed note's number stays used; a removed step closes the gap in the steps", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    assert.equal(call(ctx, "note", "remove", { key: "ENG-1#1" }).state, "removed");
    assert.match(String(refused(() => call(ctx, "note", "show", { key: "ENG-1#1" })).error), /ENG-1#1/);
    assert.equal(call(ctx, "note", "add", { parent: "ENG-1", fields: { title: "plan 2", text: "x" } }).key, "ENG-1#2");
    assert.equal(call(ctx, "step", "add", { parent: "ENG-1", fields: { title: "ship" } }).key, "ENG-1#3");
    assert.equal(call(ctx, "step", "remove", { key: "ENG-1#1" }).state, "removed");
    assert.deepEqual(
      (call(ctx, "step", "list", { parent: "ENG-1" }).items as Data[]).map((s) => [s.key, s.title]),
      [
        ["ENG-1#1", "write the migration"],
        ["ENG-1#2", "ship"],
      ],
    );
  });

  test("a sent draft, a closed wait and a ticket that holds anything stay", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const d = call(ctx, "draft", "add", { parent: "ENG-1", fields: { label: "ask", text: "a" } });
    call(ctx, "draft", "set", { key: String(d.key), fields: { state: "sent" } });
    assert.match(
      String(refused(() => call(ctx, "draft", "remove", { key: String(d.key) })).error),
      /stays as the record/,
    );
    const w = call(ctx, "wait", "add", { parent: "ENG-1", fields: { who: "Ana", url: "https://x.test/1" } });
    call(ctx, "wait", "set", { key: String(w.key), fields: { state: "answered" } });
    assert.match(
      String(refused(() => call(ctx, "wait", "remove", { key: String(w.key) })).error),
      /stays as the record/,
    );
    const t = refused(() => call(ctx, "ticket", "remove", { key: "ENG-1" }));
    assert.equal(t.try, "docket ticket set ENG-1 state done");
    call(ctx, "ticket", "add", { fields: { id: "ENG-3", title: "Empty" } });
    assert.equal(call(ctx, "ticket", "remove", { key: "ENG-3" }).state, "removed");
    call(ctx, "ticket", "add", { fields: { id: "ENG-4", title: "Proposed" } });
    call(ctx, "gate", "add", { parent: "ENG-4", fields: { question: "Build it?" } });
    call(ctx, "gate", "set", { key: "ENG-4", fields: { state: "dropped" } });
    assert.equal(call(ctx, "ticket", "remove", { key: "ENG-4" }).state, "removed");
  });
});

describe("list", () => {
  test("children of one kind in plate order, filtered and paged", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "step", "add", { parent: "ENG-1", fields: { title: "first now", after: "0" } });
    const all = call(ctx, "step", "list", { parent: "ENG-1" });
    assert.deepEqual(
      (all.items as Data[]).map((s) => [s.key, s.title]),
      [
        ["ENG-1#1", "first now"],
        ["ENG-1#2", "read the code"],
        ["ENG-1#3", "write the migration"],
      ],
    );
    call(ctx, "step", "set", { key: "ENG-1#1", fields: { state: "done" } });
    const done = call(ctx, "step", "list", { parent: "ENG-1", fields: { state: "done" } });
    assert.deepEqual(
      (done.items as Data[]).map((s) => s.key),
      ["ENG-1#1"],
    );
    const either = call(ctx, "step", "list", { parent: "ENG-1", fields: { state: "done\u0000open" } });
    assert.equal(either.total, 3);
    const open = call(ctx, "step", "list", { parent: "ENG-1" });
    assert.deepEqual(
      (open.items as Data[]).map((s) => s.key),
      ["ENG-1#2", "ENG-1#3"],
    );
    assert.equal(open.closed, 1);
    assert.equal(open.closed_try, "docket step list ENG-1 --all");
    const paged = call(ctx, "step", "list", { parent: "ENG-1", n: 1, all: true });
    assert.equal(paged.more, 2);
    assert.equal(paged.try, "docket step list ENG-1 -n 1 --offset 1 --all");
    assert.match(String(refused(() => call(ctx, "step", "list")).error), /give the ticket/);
  });

  test("the text form is one line per row, with what was left out", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "step", "set", { key: "ENG-1#1", fields: { state: "done" } });
    call(ctx, "step", "set", { key: "ENG-1#2", fields: { date: "2026-12-09" } });
    const text = entity.run(ctx, { kind: "step", verb: "list", parent: "ENG-1" }).text;
    assert.match(
      text,
      /^d#\d+ {2}ENG-1#2 {2}open {2}2026-12-09 {2}write the migration\n\+1 closed: docket step list ENG-1 --all$/,
    );
    const full = entity.run(ctx, { kind: "step", verb: "list", parent: "ENG-1", full: true }).text;
    assert.match(full, /^items:\n- did: d#\d+\n {2}kind: step/);
    const none = entity.run(ctx, { kind: "step", verb: "list", parent: "ENG-1", fields: { state: "dropped" } }).text;
    assert.equal(none, "none");
  });

  test("a parent field names the ticket, and a filter that cannot match is refused", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    assert.deepEqual(
      (call(ctx, "step", "list", { fields: { parent: "ENG-1" } }).items as Data[]).map((s) => s.key),
      ["ENG-1#1", "ENG-1#2"],
    );
    const field = refused(() => call(ctx, "step", "list", { parent: "ENG-1", fields: { colour: "red" } }));
    assert.match(String(field.error), /a step has no field colour/);
    const state = refused(() => call(ctx, "step", "list", { parent: "ENG-1", fields: { state: "closed" } }));
    assert.match(String(state.error), /closed is not a step state/);
    assert.deepEqual(state.allowed, ["open", "started", "done", "dropped"]);
  });

  test("tickets default to open folders; files list what is in the folder", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "ticket", "add", { fields: { id: "ENG-2", title: "Old", state: "done" } });
    assert.deepEqual(
      (call(ctx, "ticket", "list").items as Data[]).map((t) => t.key),
      ["ENG-1"],
    );
    assert.deepEqual(
      (call(ctx, "ticket", "list", { fields: { state: "done" } }).items as Data[]).map((t) => t.key),
      ["ENG-2"],
    );
    assert.deepEqual(
      (call(ctx, "ticket", "list", { all: true }).items as Data[]).map((t) => t.key),
      ["ENG-1", "ENG-2"],
    );
    mkdirSync(join(ctx.files, "ENG-1"), { recursive: true });
    writeFileSync(join(ctx.files, "ENG-1", "plan.md"), "# plan");
    const files = call(ctx, "file", "list", { parent: "ENG-1" }).items as Data[];
    assert.deepEqual(
      files.map((f) => [f.key, f.title, f.state]),
      [["ENG-1#1", "plan.md", "present"]],
    );
  });

  test("the log lists by ticket or by day", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "log", "add", { parent: "ENG-1", fields: { text: "one" } });
    const lines = call(ctx, "log", "list", { parent: "ENG-1" }).lines as Data[];
    assert.ok(lines.some((l) => l.text === "one"));
    assert.ok((call(ctx, "log", "list", { fields: { date: "2026-12-06" } }).lines as Data[]).length > 0);
    assert.match(String(refused(() => call(ctx, "log", "list")).error), /give a ticket or a day/);
    for (let i = 0; i < 12; i++) call(ctx, "log", "add", { parent: "ENG-1", fields: { text: `entry ${i}` } });
    const last = call(ctx, "log", "list", { parent: "ENG-1" });
    assert.equal((last.lines as Data[]).length, 10);
    assert.equal(last.try, `docket log list ENG-1 -n 10 --offset 10`);
    assert.equal(call(ctx, "log", "list", { since: "1d" }).total, last.total);
    assert.equal(call(ctx, "log", "list", { parent: "ENG-1", since: "2026-12-07" }).total, 0);
    assert.match(String(refused(() => call(ctx, "log", "list", { since: "week" })).error), /--since takes days/);
  });
});

describe("item", () => {
  test("find puts the exact key first, then matches by words", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const exact = (entity.itemFind(ctx, "ENG-1#2", null, 10).json as Data).items as Data[];
    assert.equal(exact[0]?.key, "ENG-1#2");
    assert.equal(exact[0]?.match, "key");
    const words = (entity.itemFind(ctx, "migration", null, 10).json as Data).items as Data[];
    assert.deepEqual(
      words.map((w) => w.key),
      ["ENG-1#2"],
    );
    assert.equal(((entity.itemFind(ctx, "migration", "ENG-1", 10).json as Data).items as Data[]).length, 1);
  });

  test("find takes the words in any order, a quoted phrase as written, and puts title matches first", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    call(ctx, "note", "add", { parent: "ENG-1", fields: { title: "design", text: "the operator list for rules" } });
    call(ctx, "note", "add", { parent: "ENG-1", fields: { title: "rules operator", text: "short" } });
    const titles = (q: string) =>
      ((entity.itemFind(ctx, q, null, 10).json as Data).items as Data[]).map((i) => i.title);
    assert.deepEqual(titles("rules operator"), ["rules operator", "design"]);
    assert.deepEqual(titles("operator rules"), ["rules operator", "design"]);
    assert.deepEqual(titles('"operator list"'), ["design"]);
    assert.deepEqual(titles("operator nowhere"), []);
  });

  test("list is the plate, one summary per row", () => {
    const ctx = setup();
    ticketWithSteps(ctx);
    const r = entity.itemList(ctx, "all", null).json as Data;
    const rows = ((r.groups as Data[]) ?? []).flatMap((g) => g.items as Data[]);
    assert.ok(rows.some((row) => row.key === "ENG-1#1" && row.kind === "step"));
  });
});

describe("unknown kind and verb", () => {
  test("say what exists", () => {
    const ctx = setup();
    assert.deepEqual(refused(() => call(ctx, "task", "list")).allowed, [...entity.KINDS]);
    assert.deepEqual(refused(() => call(ctx, "log", "show", { key: "x" })).allowed, ["list", "add"]);
  });
});

test("a ticket shows its newest 20 files and names the rest", () => {
  const ctx = setup();
  ticketWithSteps(ctx);
  const folder = join(ctx.files, "ENG-1");
  mkdirSync(folder, { recursive: true });
  for (let i = 0; i < 25; i++) {
    const path = join(folder, `f${String(i).padStart(2, "0")}.md`);
    writeFileSync(path, "x");
    utimesSync(path, 1_700_000_000 + i, 1_700_000_000 + i);
  }
  const shown = call(ctx, "ticket", "show", { key: "ENG-1" });
  const files = (shown.files as Data[]).map((f) => f.title);
  assert.equal(files.length, 20);
  assert.ok(files.includes("f24.md") && !files.includes("f04.md"));
  assert.ok((shown.closed as string[]).includes("5 more files (docket file list ENG-1)"));
});
