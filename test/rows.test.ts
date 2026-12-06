import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ROUTES, runRoute } from "../src/api.ts";
import * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { all, openDb } from "../src/db.ts";
import * as items from "../src/items.ts";
import { done, drop, later, parseRow, reopen, start } from "../src/rows.ts";
import * as steps from "../src/steps.ts";
import * as waits from "../src/waits.ts";
import { nthStep } from "./support.ts";

const NOW = new Date("2026-12-02T00:00:00Z");
const PR = "https://github.com/acme/web/pull/7";
const THREAD = "https://acme.slack.com/archives/C1/p1";

let dir = "";
let db: DatabaseSync;

const plain = (sql: string) => all<Record<string, unknown>>(db, sql).map((r) => ({ ...r }));
const ctx = (): commands.Ctx => ({ db, config: loadConfig(db), now: NOW, files: join(dir, "files") });
const first = () => Number(nthStep(db, "ENG-1", 1));
const none = { sentText: null, sentRef: null, channel: null, at: null, evidence: null, answer: null };

function route(name: string, args: Record<string, unknown>) {
  const r = ROUTES.find((x) => x.name === name);
  if (r === undefined) throw new Error(`no route ${name}`);
  return r.run(ctx(), args, {} as never);
}

async function resolved(name: string, args: Record<string, unknown>) {
  const r = ROUTES.find((x) => x.name === name);
  if (r === undefined) throw new Error(`no route ${name}`);
  return (await runRoute(ctx(), r, args, {} as never, false)).text;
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
  test("each kind parses from the d# plate shows; an item also by item N, its url or owner/repo#N", () => {
    commands.set(ctx(), "ENG-1", "gate", "Ship it?");
    assert.equal(parseRow(ctx(), "d#2").kind, "item");
    assert.equal(parseRow(ctx(), "D#2").kind, "item");
    assert.equal(parseRow(ctx(), "item 2").kind, "item");
    assert.equal(parseRow(ctx(), "#2").kind, "item");
    assert.equal(parseRow(ctx(), `item ${PR}`).kind, "item");
    assert.equal(parseRow(ctx(), PR).kind, "item");
    assert.equal(parseRow(ctx(), "acme/web#7").kind, "item");
    assert.equal(parseRow(ctx(), "d#3").kind, "wait");
    assert.deepEqual(parseRow(ctx(), "d#4"), { kind: "step", ticket: "ENG-1", n: first() });
    assert.equal(parseRow(ctx(), "d#5").kind, "draft");
    assert.equal(parseRow(ctx(), "d#6").kind, "draft");
    assert.deepEqual(parseRow(ctx(), "d#7"), { kind: "gate", ticket: "ENG-1" });
    assert.deepEqual(parseRow(ctx(), "d#1"), { kind: "ticket", ticket: "ENG-1" });
    assert.deepEqual(parseRow(ctx(), "eng-1"), { kind: "ticket", ticket: "ENG-1" });
    assert.throws(() => parseRow(ctx(), "ENG-1/nope"), /no row ENG-1\/nope: ids look like d#2047/);
    assert.throws(() => parseRow(ctx(), "d#99"), /no d#99/);
  });

  test("old row ids are refused with the d# to use and the row's line", () => {
    commands.set(ctx(), "ENG-1", "gate", "Ship it?");
    assert.throws(
      () => parseRow(ctx(), "wait 1"),
      /^Error: wait 1 is an old row id; use the d#: d#3 {2}ENG-1 {2}Mai · ping 10:00$/,
    );
    assert.throws(() => parseRow(ctx(), `ENG-1#${first()}`), /use the d#: d#4 {2}ENG-1 {2}write the migration · open$/);
    assert.throws(() => parseRow(ctx(), "ENG-1/ask product"), /use the d#: d#5 {2}ENG-1 {2}"ask product" · not sent$/);
    assert.throws(() => parseRow(ctx(), "gate ENG-1"), /use the d#: d#7 {2}ENG-1 {2}Ship it\?$/);
    commands.answerGate(ctx(), "ENG-1", "yes");
    assert.throws(() => parseRow(ctx(), "gate ENG-1"), /^Error: ENG-1 has no open gate$/);
    assert.deepEqual((waits.wait(ctx(), "ENG-1", "Ana", THREAD, null).json as { did: string }).did, "d#8");
  });

  test("a gate's d# stops working once the question is answered or replaced; notes and deleted rows say so", () => {
    commands.set(ctx(), "ENG-1", "gate", "Ship it?");
    commands.set(ctx(), "ENG-1", "gate", "Ship it today?");
    assert.throws(
      () => parseRow(ctx(), "d#7"),
      /d#7 was a gate on ENG-1 that has been answered or replaced: the open gate is d#8/,
    );
    commands.answerGate(ctx(), "ENG-1", "yes");
    assert.throws(() => parseRow(ctx(), "d#8"), /ENG-1 has no open gate/);
    commands.note(ctx(), "ENG-1", "plan", "body", "detail");
    assert.throws(
      () => parseRow(ctx(), "d#9"),
      /d#9 is a note; row actions take items, waits, drafts, steps and gates/,
    );
    commands.draftRemove(ctx(), "ENG-1", "ask product");
    assert.throws(() => parseRow(ctx(), "d#5"), /d#5 is gone: its draft was deleted/);
  });

  test("a row in a deleted row's place gets its own d#; the old one stays gone", () => {
    commands.draftRemove(ctx(), PR, "review");
    commands.draft(ctx(), "ENG-1", "tell qa", "Done?", "#qa", null);
    assert.equal(plain("SELECT max(id) AS n FROM draft")[0]?.n, 2);
    assert.throws(() => parseRow(ctx(), "d#6"), /d#6 is gone: its draft was deleted/);
    assert.equal(parseRow(ctx(), "d#7").kind, "draft");
    assert.equal(done(ctx(), "d#7", none).text, 'd#7  ENG-1  "tell qa" · posted, wording pending');
  });

  test("a d# argument names only its own row: another ticket's draft, a deleted wait and a merged ticket are refused", async () => {
    commands.ticketNew(ctx(), "ENG-2", "Other", "todo");
    commands.draft(ctx(), "ENG-2", "ask product", "Other?", null, null);
    await assert.rejects(
      resolved("draft_drop", { id: "ENG-1", label: "d#8" }),
      /d#8 is a draft on ENG-2, not on ENG-1/,
    );
    assert.equal(plain("SELECT count(*) AS n FROM draft WHERE status = 'dropped'")[0]?.n, 0);
    assert.match(await resolved("ticket", { id: "ENG-2", draft: "d#8" }), /Other\?/);
    commands.mergeTicket(ctx(), "ENG-2", "ENG-1");
    await assert.rejects(resolved("ticket", { id: "d#7" }), /d#7 was ENG-2, now ENG-1/);
    commands.deleteTicket(ctx(), "ENG-1");
    commands.ticketNew(ctx(), "ENG-3", "Third", "todo");
    waits.wait(ctx(), "ENG-3", "Ana", THREAD, null);
    assert.equal(plain("SELECT id FROM wait")[0]?.id, 1);
    await assert.rejects(resolved("wait_close", { wait: "d#3" }), /d#3 is gone: its wait was deleted/);
  });

  test("a renamed ticket keeps its d#; a merged one names where it went", () => {
    commands.rename(ctx(), "ENG-1", "ENG-9");
    assert.deepEqual(parseRow(ctx(), "d#1"), { kind: "ticket", ticket: "ENG-9" });
    assert.deepEqual(parseRow(ctx(), "d#4"), { kind: "step", ticket: "ENG-9", n: Number(nthStep(db, "ENG-9", 1)) });
    commands.ticketNew(ctx(), "ENG-2", "Other", "todo");
    commands.mergeTicket(ctx(), "ENG-9", "ENG-2");
    assert.throws(() => parseRow(ctx(), "d#1"), /d#1 was ENG-9, now ENG-2/);
    assert.deepEqual(parseRow(ctx(), "d#4"), { kind: "step", ticket: "ENG-2", n: Number(nthStep(db, "ENG-2", 1)) });
  });
});

describe("read by d#", () => {
  const read = (key: string) => resolved("item", { key });

  test("item reads every kind of row by its d#", async () => {
    commands.set(ctx(), "ENG-1", "gate", "Ship it?");
    commands.note(ctx(), "ENG-1", "plan", "the plan body", "detail");
    steps.edit(ctx(), "ENG-1", String(first()), null, null, null, "only the sessions table");
    assert.match(await read("d#1"), /^ENG-1 d#1 \| inprogress \| Sessions\n/);
    assert.match(await read("d#2"), /^d#2 · github\/review_request · needs you · no ticket\nFix\n/);
    assert.equal(
      await read("d#3"),
      `d#3  ENG-1  Mai · ping 10:00\n${THREAD}\nasked 2026-12-02 09:00 · ping 2026-12-02 10:00`,
    );
    assert.equal(await read("d#4"), "d#4  ENG-1  write the migration · open\nstep 1 of 1\n\nonly the sessions table");
    assert.equal(await read("d#5"), 'd#5  ENG-1  "ask product" · not sent\nto #product\n\nCan we?');
    assert.equal(await read("d#6"), `d#6  unplaced  "review" · not sent\non ${PR}\n\nLGTM`);
    assert.equal(await read("d#7"), "d#7  ENG-1  Ship it?");
    assert.equal(await read("d#8"), 'd#8  ENG-1  note "plan"\n\nthe plan body');
  });

  test("an answered gate's d# shows the ticket's gate answers; a deleted row and a merged ticket say so", async () => {
    commands.set(ctx(), "ENG-1", "gate", "Ship it?");
    commands.answerGate(ctx(), "ENG-1", "no");
    assert.equal(
      await read("d#7"),
      "d#7  ENG-1  gate answered or replaced · no open gate\ngate answers on ENG-1:\n  2026-12-02 09:00 No: Ship it?",
    );
    commands.set(ctx(), "ENG-1", "gate", "Ship it today?");
    assert.match(await read("d#7"), /the open gate is d#8\n/);
    assert.equal(await read("d#8"), "d#8  ENG-1  Ship it today?");
    commands.draftRemove(ctx(), "ENG-1", "ask product");
    await assert.rejects(read("d#5"), /d#5 is gone: its draft was deleted/);
    commands.ticketNew(ctx(), "ENG-2", "Other", "todo");
    commands.mergeTicket(ctx(), "ENG-1", "ENG-2");
    await assert.rejects(read("d#1"), /d#1 was ENG-1, now ENG-2/);
    assert.match(await read("d#4"), /^d#4 {2}ENG-2 {2}write the migration/);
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
    assert.match(commands.search(ctx(), "7", 10).text.split("\n")[0] ?? "", /^d#2 - acme\/web#7 Fix$/);
    assert.match(commands.search(ctx(), "acme/web#7", 10).text.split("\n")[0] ?? "", /^d#2 /);
    assert.match(commands.search(ctx(), "Fix", 10).text, /^d#2 /m);
    assert.match(commands.search(ctx(), "Sessions", 10).text, /^ticket d#1 ENG-1 Sessions:/m);
    assert.equal(commands.search(ctx(), "nothing-like-this", 10).text, "no matches");
  });
});

describe("row actions", () => {
  test("done marks each kind done, answers with the row's line, and twice changes nothing", () => {
    assert.equal(done(ctx(), "acme/web#7", none).text, "d#2  unplaced  acme/web#7 Fix · done");
    assert.equal(done(ctx(), "d#2", none).text, "already done\nd#2  unplaced  acme/web#7 Fix · done");
    assert.equal(done(ctx(), "d#3", none).text, "d#3  ENG-1  Mai · answered");
    assert.equal(done(ctx(), "d#4", { ...none, evidence: PR }).text, "d#4  ENG-1  write the migration · done");
    assert.equal(done(ctx(), "d#4", none).text, "already done\nd#4  ENG-1  write the migration · done");
    const sent = done(ctx(), "d#5", { ...none, sentText: "Can we, please?", sentRef: THREAD });
    assert.equal(sent.text, 'd#5  ENG-1  "ask product" · posted');
    assert.equal(done(ctx(), "d#5", none).text.split("\n")[0], "already sent");
    commands.set(ctx(), "ENG-1", "gate", "Ship it?");
    assert.throws(() => done(ctx(), "d#7", none), /answered by the human on the dashboard/);
    assert.throws(() => done(ctx(), "ENG-1", none), /ticket_set dir/);
  });

  test("a draft posted with its wording pending takes the wording on a second done", () => {
    done(ctx(), "d#5", none);
    assert.match(done(ctx(), "d#5", none).text, /already sent/);
    assert.match(done(ctx(), "d#5", { ...none, sentText: "Can we?" }).text, /· posted$/);
    const d = all<{ sent_text: string }>(db, "SELECT sent_text FROM draft WHERE label = 'ask product'")[0];
    assert.equal(d?.sent_text, "Can we?");
  });

  test("later puts an item, a wait, a draft and a dated step off", () => {
    assert.match(later(ctx(), "d#2", "2h").text, /^d#2 {2}unplaced {2}acme\/web#7 Fix · until 11:00$/);
    assert.match(later(ctx(), "d#3", "1d").text, /Mai · ping 12\/3 09:00$/);
    assert.match(later(ctx(), "d#6", null).text, /"review" · send 12\/3 09:00$/);
    assert.throws(() => later(ctx(), "d#4", null), /step d#4 on ENG-1 has no date; step it with on to date it/);
    route("step", { id: "ENG-1", n: first(), on: "today" });
    assert.equal(later(ctx(), "d#4", null).text, "d#4  ENG-1  write the migration · on 2026-12-03 · open");
    assert.equal(later(ctx(), "d#4", "2026-12-18").text, "d#4  ENG-1  write the migration · on 2026-12-18 · open");
    assert.throws(() => later(ctx(), "d#4", "4h"), /on takes YYYY-MM-DD, today, tomorrow or 2d/);
  });

  test("drop and reopen undo each other on every kind; why is logged on the ticket, or alone for an unplaced item", () => {
    assert.equal(drop(ctx(), "d#4", "not needed").text, "d#4  ENG-1  write the migration · dropped");
    assert.equal(drop(ctx(), "d#4", null).text, "already dropped\nd#4  ENG-1  write the migration · dropped");
    assert.equal(reopen(ctx(), "d#4").text, "d#4  ENG-1  write the migration · open");
    assert.equal(drop(ctx(), "d#2", "not mine").text, "d#2  unplaced  acme/web#7 Fix · dropped");
    assert.equal(reopen(ctx(), "d#2").text, "d#2  unplaced  acme/web#7 Fix · open");
    assert.equal(reopen(ctx(), "d#2").text, "already open\nd#2  unplaced  acme/web#7 Fix · open");
    assert.equal(drop(ctx(), "d#3", null).text, "d#3  ENG-1  Mai · dropped");
    assert.match(reopen(ctx(), "d#3").text, /Mai · ping 10:00$/);
    assert.equal(drop(ctx(), "d#5", null).text, 'd#5  ENG-1  "ask product" · dropped');
    assert.equal(reopen(ctx(), "d#5").text, 'd#5  ENG-1  "ask product" · not sent');
    done(ctx(), "d#5", none);
    assert.throws(() => drop(ctx(), "d#5", null), /was sent; it stays as the record/);
    assert.equal(reopen(ctx(), "d#5").text, 'd#5  ENG-1  "ask product" · not sent');
    const logged = all<{ ticket_id: string | null; text: string }>(
      db,
      "SELECT ticket_id, text FROM event WHERE text LIKE 'dropped %' ORDER BY id",
    );
    assert.deepEqual(
      logged.map((e) => [e.ticket_id, e.text]),
      [
        ["ENG-1", "dropped d#4: not needed"],
        [null, "dropped d#2: not mine"],
      ],
    );
  });

  test("start starts a step once and refuses other rows", () => {
    assert.equal(start(ctx(), "d#4").text, "d#4  ENG-1  write the migration · doing");
    assert.equal(start(ctx(), "d#4").text, "already started\nd#4  ENG-1  write the migration · doing");
    assert.throws(() => start(ctx(), "d#2"), /only a step starts; d#2 is a item/);
  });
});

describe("writes", () => {
  test("step adds with after and changes a step by n; numbers never move", () => {
    route("step", { id: "ENG-1", title: "read the code", after: 0 });
    route("step", { id: "ENG-1", n: first(), title: "write the sessions migration" });
    route("step", { id: "ENG-1", n: Number(nthStep(db, "ENG-1", 2)), after: first() });
    assert.equal(
      steps
        .listSteps(db, "ENG-1")
        .map((s, i) => steps.stepLine(s, i + 1, steps.stepDid(db, s)))
        .join("\n"),
      "1. d#4 [ ] write the sessions migration\n2. d#7 [ ] read the code",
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
    route("ask", { item: "d#2", question: "Merge after the release?" });
    route("attach", { item: "item 2", ticket: "ENG-1" });
    assert.deepEqual(plain("SELECT ticket_id, ask FROM item WHERE id = 2"), [
      { ticket_id: "ENG-1", ask: "Merge after the release?" },
    ]);
    route("attach", { item: "#2" });
    assert.deepEqual(plain("SELECT ticket_id FROM item WHERE id = 2"), [{ ticket_id: null }]);
  });
});
