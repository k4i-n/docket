import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import * as items from "../src/items.ts";
import { day, dayGroups, dayLines, neighbours } from "../src/reflect.ts";
import * as steps from "../src/steps.ts";

let dir = "";
let db: DatabaseSync;
let now = new Date("2026-12-01T01:00:00Z");

const ctx = (): commands.Ctx => ({ db, config: loadConfig(db), now, files: join(dir, "files") });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docket-reflect-"));
  db = openDb(join(dir, "docket.db"));
  now = new Date("2026-12-01T01:00:00Z");
  commands.ticketNew(ctx(), "ENG-1", "Sessions", "inprogress");
  commands.ticketNew(ctx(), "ENG-2", "Exports", "todo");
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("reflect", () => {
  test("a day lists steps done, decisions, sent drafts and closed tickets by ticket, not plain log lines", () => {
    steps.add(ctx(), "ENG-1", "write the migration");
    steps.done(ctx(), "ENG-1", "1", null);
    commands.log(ctx(), "ENG-1", "read the code", { kind: "log", source: "agent", ref: null, question: null });
    commands.log(ctx(), "ENG-2", "cap at 10 a minute", {
      kind: "decision",
      source: "agent",
      ref: null,
      question: null,
    });
    commands.draft(ctx(), "ENG-2", "ask", "Can we?", "#product", null);
    now = new Date("2026-12-01T02:30:00Z");
    commands.posted(ctx(), "ENG-2", "ask", { at: null, channel: null, answer: null, sentText: null, sentRef: null });
    commands.move(ctx(), "ENG-1", "done");

    assert.deepEqual(
      dayLines(ctx(), "2026-12-01").map((l) => `${l.time} ${l.ticket} ${l.text}`),
      [
        "10:00 ENG-1 step 1 done: write the migration",
        "10:00 ENG-2 cap at 10 a minute",
        "11:30 ENG-1 moved to done",
        '11:30 ENG-2 sent draft "ask" · #product',
      ],
    );
    assert.equal(
      day(ctx(), "2026-12-01").text,
      [
        "2026-12-01 (Tue) · 4 on 2 tickets",
        "ENG-1 Sessions",
        "  10:00 step 1 done: write the migration",
        "  11:30 moved to done",
        "ENG-2 Exports",
        "  10:00 cap at 10 a minute",
        '  11:30 sent draft "ask" · #product',
      ].join("\n"),
    );
  });

  test("day shows ticket work by default with the rest counted; attention, auto and all show the rest", () => {
    steps.add(ctx(), "ENG-1", "write the migration");
    steps.done(ctx(), "ENG-1", "1", null);
    items.put(
      ctx(),
      [
        JSON.stringify({
          source: "slack",
          kind: "message",
          url: "https://a.slack.com/archives/C1/p1",
          title: "ping",
          needs_me: true,
        }),
        JSON.stringify({
          source: "linear",
          kind: "message",
          url: "https://linear.app/a/issue/PLF-1#comment-1",
          title: "PLF-1 Bo commented: log",
          handled: "comment on someone else's issue",
        }),
      ].join("\n"),
    );
    db.prepare(
      "INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES ('ENG-1', '2026-12-01 10:00', 'action', 'done: message ping', 'human', ?)",
    ).run(now.toISOString());
    const work = day(ctx(), "2026-12-01").text;
    assert.match(work, /step 1 done: write the migration/);
    assert.doesNotMatch(work, /ping/);
    assert.match(
      work,
      /\n1 more line: alerts, reviews and replies handled, other log \(show: attention or all\)\n1 handled automatically \(show: auto\)/,
    );
    assert.match(day(ctx(), "2026-12-01", "attention").text, /done: message ping/);
    assert.equal(
      day(ctx(), "2026-12-01", "auto").text,
      "2026-12-01 · 1 handled automatically\n  item 2 - PLF-1 Bo commented: log · comment on someone else's issue",
    );
    assert.throws(() => day(ctx(), "2026-12-01", "noise"), /show is work, attention, auto, all/);
  });

  test("neighbours skip days with nothing and stop at today; a future day is refused", () => {
    commands.log(ctx(), "ENG-1", "a", { kind: "decision", source: "agent", ref: null, question: null });
    now = new Date("2026-12-03T01:00:00Z");
    commands.log(ctx(), "ENG-1", "b", { kind: "decision", source: "agent", ref: null, question: null });
    assert.deepEqual(neighbours(ctx(), "2026-12-02"), { prev: "2026-12-01", next: "2026-12-03" });
    assert.deepEqual(neighbours(ctx(), "2026-12-01"), { prev: undefined, next: "2026-12-03" });
    assert.match(
      day(ctx(), "2026-12-02").text,
      /^2026-12-02 \(Wed\) · nothing recorded\nprev 2026-12-01 · next 2026-12-03$/,
    );
    assert.throws(() => day(ctx(), "2026-12-04"), /has not happened yet/);
  });
});

describe("day groups", () => {
  test("each kind of line lands in its group, in plate order", () => {
    const l = (kind: string, text: string) => ({
      ticket: null,
      date: "2026-08-03",
      time: "09:00",
      kind,
      text,
      ref: null,
    });
    const groups = dayGroups([
      l("action", "done: alert disk full"),
      l("sync", "Alert disk full: alert → done"),
      l("action", "done: review_request Fix login"),
      l("action", "answered: #12 Review this? no (acme)"),
      l("sync", "Review request bump x: open → done"),
      l("action", "done: message DM · ana: ok"),
      l("sync", "Message DM · ana: ok: open → done"),
      l("sent", 'sent draft "ask"'),
      l("action", 'draft "ask" match: yes'),
      l("decision", "no paid ads"),
      l("answer", "Q\nA"),
      l("step", "step 1 done: build"),
      l("pr", "acme/web#3 opened"),
      l("sync", "PR fix: in review → merged"),
      l("log", "moved to done"),
      l("action", "back in the list: doc x"),
    ]);
    assert.deepEqual(
      groups.map((g) => [g.label, g.lines.length]),
      [
        ["Alerts", 2],
        ["Review", 3],
        ["Reply", 2],
        ["Sent", 2],
        ["Decided", 2],
        ["Steps done", 1],
        ["PRs", 2],
        ["Tickets moved", 1],
        ["Other", 1],
      ],
    );
  });
});
