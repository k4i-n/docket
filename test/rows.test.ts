import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ROUTES } from "../src/api.ts";
import * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { all, openDb } from "../src/db.ts";
import * as items from "../src/items.ts";
import { done, drop, later, parseRow, reopen, start } from "../src/rows.ts";
import * as steps from "../src/steps.ts";
import * as waits from "../src/waits.ts";

const NOW = new Date("2026-12-02T00:00:00Z");
const PR = "https://github.com/acme/web/pull/7";
const THREAD = "https://acme.slack.com/archives/C1/p1";

let dir = "";
let db: DatabaseSync;

const plain = (sql: string) => all<Record<string, unknown>>(db, sql).map((r) => ({ ...r }));
const ctx = (): commands.Ctx => ({ db, config: loadConfig(db), now: NOW, files: join(dir, "files") });
const none = { sentText: null, sentRef: null, channel: null, at: null, evidence: null, answer: null };

function route(name: string, args: Record<string, unknown>) {
  const r = ROUTES.find((x) => x.name === name);
  if (r === undefined) throw new Error(`no route ${name}`);
  return r.run(ctx(), args, {} as never);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docket-rows-"));
  db = openDb(join(dir, "docket.db"));
  commands.ticketNew(ctx(), "ENG-1", "Sessions", "inprogress");
  items.put(ctx(), JSON.stringify({ source: "github", kind: "review_request", url: PR, title: "Fix", needs_me: true }));
  waits.wait(ctx(), "ENG-1", "Mai", THREAD, "1h");
  steps.add(ctx(), "ENG-1", "write the migration");
  commands.draft(ctx(), "ENG-1", "ask product", "Can we?", "#product", null);
  commands.draft(ctx(), PR, "review", "LGTM", null, null);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("row ids", () => {
  test("each kind parses from the id plate shows", () => {
    assert.equal(parseRow(ctx(), "item 1").kind, "item");
    assert.equal(parseRow(ctx(), "#1").kind, "item");
    assert.equal(parseRow(ctx(), `item ${PR}`).kind, "item");
    assert.equal(parseRow(ctx(), PR).kind, "item");
    assert.equal(parseRow(ctx(), "acme/web#7").kind, "item");
    assert.equal(parseRow(ctx(), "item acme/web#7").kind, "item");
    assert.equal(parseRow(ctx(), "wait 1").kind, "wait");
    assert.equal(parseRow(ctx(), "gate ENG-1").kind, "gate");
    assert.deepEqual(parseRow(ctx(), "ENG-1#1"), { kind: "step", ticket: "ENG-1", n: 1 });
    assert.equal(parseRow(ctx(), "ENG-1/ask product").kind, "draft");
    assert.equal(parseRow(ctx(), `${PR}/review`).kind, "draft");
    assert.deepEqual(parseRow(ctx(), "eng-1"), { kind: "ticket", ticket: "ENG-1" });
    assert.throws(() => parseRow(ctx(), "ENG-1/nope"), /no row ENG-1\/nope: ids look like item 1913/);
    assert.throws(() => parseRow(ctx(), "ENG-1#9"), /no step 9 on ENG-1/);
  });
});

describe("search", () => {
  test("finds an item by its number in the url, by owner/repo#N and by its text, with the id the row actions take", () => {
    items.put(
      ctx(),
      JSON.stringify({
        source: "slack",
        kind: "message",
        url: "https://a.slack.com/archives/C1/p9",
        body: "see 7 more",
      }),
    );
    assert.match(commands.search(ctx(), "7", 10).text.split("\n")[0] ?? "", /^item 1 - acme\/web#7 Fix$/);
    assert.match(commands.search(ctx(), "acme/web#7", 10).text.split("\n")[0] ?? "", /^item 1 /);
    assert.match(commands.search(ctx(), "Fix", 10).text, /^item 1 /m);
    assert.equal(commands.search(ctx(), "nothing-like-this", 10).text, "no matches");
  });
});

describe("row actions", () => {
  test("done marks each kind done, answers with the row's line, and twice changes nothing", () => {
    assert.equal(done(ctx(), "acme/web#7", none).text, "item 1  unplaced  acme/web#7 Fix · done");
    assert.equal(done(ctx(), "item 1", none).text, "already done\nitem 1  unplaced  acme/web#7 Fix · done");
    assert.equal(done(ctx(), "wait 1", none).text, "wait 1  ENG-1  Mai · answered");
    assert.equal(done(ctx(), "ENG-1#1", { ...none, evidence: PR }).text, "ENG-1#1  write the migration · done");
    assert.equal(done(ctx(), "ENG-1#1", none).text, "already done\nENG-1#1  write the migration · done");
    const sent = done(ctx(), "ENG-1/ask product", { ...none, sentText: "Can we, please?", sentRef: THREAD });
    assert.equal(sent.text, 'ENG-1/ask product  "ask product" · posted');
    assert.equal(done(ctx(), "ENG-1/ask product", none).text.split("\n")[0], "already sent");
    assert.throws(() => done(ctx(), "gate ENG-1", none), /answered by the human on the dashboard/);
    assert.throws(() => done(ctx(), "ENG-1", none), /ticket_set dir/);
  });

  test("a draft posted with its wording pending takes the wording on a second done", () => {
    done(ctx(), "ENG-1/ask product", none);
    assert.match(done(ctx(), "ENG-1/ask product", none).text, /already sent/);
    assert.match(done(ctx(), "ENG-1/ask product", { ...none, sentText: "Can we?" }).text, /· posted$/);
    const d = all<{ sent_text: string }>(db, "SELECT sent_text FROM draft WHERE label = 'ask product'")[0];
    assert.equal(d?.sent_text, "Can we?");
  });

  test("later puts an item, a wait, a draft and a dated step off", () => {
    assert.match(later(ctx(), "item 1", "2h").text, /^item 1 {2}unplaced {2}acme\/web#7 Fix · until 11:00$/);
    assert.match(later(ctx(), "wait 1", "1d").text, /Mai · ping 12\/3 09:00$/);
    assert.match(later(ctx(), `${PR}/review`, null).text, /"review" · send 12\/3 09:00$/);
    assert.throws(() => later(ctx(), "ENG-1#1", null), /step 1 on ENG-1 has no date; step it with on to date it/);
    route("step", { id: "ENG-1", n: 1, on: "today" });
    assert.equal(later(ctx(), "ENG-1#1", null).text, "ENG-1#1  write the migration · on 2026-12-03 · open");
    assert.equal(later(ctx(), "ENG-1#1", "2026-12-18").text, "ENG-1#1  write the migration · on 2026-12-18 · open");
    assert.throws(() => later(ctx(), "ENG-1#1", "4h"), /on takes YYYY-MM-DD, today, tomorrow or 2d/);
  });

  test("drop and reopen undo each other on every kind; why is logged on the ticket, or alone for an unplaced item", () => {
    assert.equal(drop(ctx(), "ENG-1#1", "not needed").text, "ENG-1#1  write the migration · dropped");
    assert.equal(drop(ctx(), "ENG-1#1", null).text, "already dropped\nENG-1#1  write the migration · dropped");
    assert.equal(reopen(ctx(), "ENG-1#1").text, "ENG-1#1  write the migration · open");
    assert.equal(drop(ctx(), "item 1", "not mine").text, "item 1  unplaced  acme/web#7 Fix · dropped");
    assert.equal(reopen(ctx(), "item 1").text, "item 1  unplaced  acme/web#7 Fix · open");
    assert.equal(reopen(ctx(), "item 1").text, "already open\nitem 1  unplaced  acme/web#7 Fix · open");
    assert.equal(drop(ctx(), "wait 1", null).text, "wait 1  ENG-1  Mai · dropped");
    assert.match(reopen(ctx(), "wait 1").text, /Mai · ping 10:00$/);
    assert.equal(drop(ctx(), "ENG-1/ask product", null).text, 'ENG-1/ask product  "ask product" · dropped');
    assert.equal(reopen(ctx(), "ENG-1/ask product").text, 'ENG-1/ask product  "ask product" · not sent');
    done(ctx(), "ENG-1/ask product", none);
    assert.throws(() => drop(ctx(), "ENG-1/ask product", null), /was sent; it stays as the record/);
    assert.equal(reopen(ctx(), "ENG-1/ask product").text, 'ENG-1/ask product  "ask product" · not sent');
    const logged = all<{ ticket_id: string | null; text: string }>(
      db,
      "SELECT ticket_id, text FROM event WHERE text LIKE 'dropped %' ORDER BY id",
    );
    assert.deepEqual(
      logged.map((e) => [e.ticket_id, e.text]),
      [
        ["ENG-1", "dropped ENG-1#1: not needed"],
        [null, "dropped item 1: not mine"],
      ],
    );
  });

  test("start starts a step once and refuses other rows", () => {
    assert.equal(start(ctx(), "ENG-1#1").text, "ENG-1#1  write the migration · doing");
    assert.equal(start(ctx(), "ENG-1#1").text, "already started\nENG-1#1  write the migration · doing");
    assert.throws(() => start(ctx(), "item 1"), /only a step starts; item 1 is a item/);
  });
});

describe("writes", () => {
  test("step adds with after and changes a step by n; numbers never move", () => {
    route("step", { id: "ENG-1", title: "read the code", after: 0 });
    route("step", { id: "ENG-1", n: 1, title: "write the sessions migration" });
    route("step", { id: "ENG-1", n: 2, after: 1 });
    assert.equal(
      steps
        .listSteps(db, "ENG-1")
        .map((s, i) => steps.stepLine(s, i + 1))
        .join("\n"),
      "1. #1 [ ] write the sessions migration\n2. #2 [ ] read the code",
    );
    assert.throws(() => route("step", { id: "ENG-1" }), /give title to add a step, or n to change one/);
  });

  test("ticket_set clears a gate, orders and renames in one call", () => {
    commands.ticketNew(ctx(), "NEW-1", "Exports", "todo");
    route("ticket_set", { id: "NEW-1", gate: "Ship it?" });
    const r = route("ticket_set", { id: "NEW-1", gate: "", order: 1, rename: "ENG-9" }) as { text: string };
    assert.equal(r.text, "NEW-1 gate cleared\nNEW-1 is #1 in todo\nNEW-1 is now ENG-9");
    assert.deepEqual(plain("SELECT id, gate, position FROM ticket WHERE id = 'ENG-9'"), [
      { id: "ENG-9", gate: null, position: 1 },
    ]);
  });

  test("log with a url links it to the ticket; a url alone only links", () => {
    route("log", { id: "ENG-1", text: "opened the PR", url: "https://github.com/acme/web/pull/8", kind: "pr" });
    route("log", { id: "ENG-1", url: "https://docs.example.com/plan" });
    const linked = all<{ url: string; kind: string; ticket_id: string }>(
      db,
      "SELECT url, kind, ticket_id FROM item WHERE ticket_id = 'ENG-1' ORDER BY id",
    );
    assert.deepEqual(
      linked.map((i) => `${i.kind} ${i.url}`),
      ["pr https://github.com/acme/web/pull/8", "other https://docs.example.com/plan"],
    );
    assert.deepEqual(plain("SELECT kind, ref FROM event WHERE text = 'opened the PR'"), [
      { kind: "pr", ref: "https://github.com/acme/web/pull/8" },
    ]);
  });

  test("ask and attach take an item by its plate id", () => {
    route("ask", { item: "item 1", question: "Merge after the release?" });
    route("attach", { item: "item 1", ticket: "ENG-1" });
    assert.deepEqual(plain("SELECT ticket_id, ask FROM item WHERE id = 1"), [
      { ticket_id: "ENG-1", ask: "Merge after the release?" },
    ]);
    route("attach", { item: "#1" });
    assert.deepEqual(plain("SELECT ticket_id FROM item WHERE id = 1"), [{ ticket_id: null }]);
  });
});
