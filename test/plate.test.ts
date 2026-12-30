import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { all, openDb } from "../src/db.ts";
import * as items from "../src/items.ts";
import { buildPlate, freshText, plate } from "../src/plate.ts";
import * as steps from "../src/steps.ts";
import * as waits from "../src/waits.ts";
import { nthStep } from "./support.ts";

const NOW = new Date("2026-12-02T00:00:00Z");

let dir = "";
let db: DatabaseSync;
let now = NOW;

const ctx = (): commands.Ctx => ({ db, config: loadConfig(db), now, files: join(dir, "files") });
const later = (minutes: number) => {
  now = new Date(now.getTime() + minutes * 60_000);
};
const looked = () =>
  (plate(ctx()).json as { groups: { rows: { id: string; fresh: boolean }[] }[] }).groups.flatMap((g) => g.rows);
const ids = (group: string, options: { all?: boolean } = {}) =>
  buildPlate(ctx(), options)
    .rows.filter((r) => r.group === group)
    .map((r) => r.id);

function ticket(id: string, dir: string, fields: Record<string, string> = {}): void {
  commands.ticketNew(ctx(), id, `${id} title`, dir);
  for (const [field, value] of Object.entries({ status: `status of ${id}`, owner: "me", ...fields })) {
    commands.set(ctx(), id, field, value);
  }
}

function item(fields: Record<string, unknown>): void {
  items.put(ctx(), JSON.stringify({ source: "slack", kind: "message", needs_me: true, ...fields }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docket-plate-"));
  db = openDb(join(dir, "docket.db"));
  now = NOW;
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("schema 40", () => {
  test("a leftover next joins status and the log when the column goes", () => {
    ticket("ENG-1", "inprogress", { status: "migration drafted" });
    ticket("ENG-2", "inprogress", { status: "-" });
    db.exec(`ALTER TABLE ticket ADD COLUMN next TEXT;
      UPDATE ticket SET next = 'write the migration' WHERE id = 'ENG-1';
      UPDATE ticket SET next = 'runs on your ask' WHERE id = 'ENG-2';
      UPDATE meta SET value = '39' WHERE key = 'schema_version';`);
    db.close();
    db = openDb(join(dir, "docket.db"));
    const status = (id: string) => commands.ticket(ctx(), id, {}).text.split("\n")[1];
    assert.equal(status("ENG-1"), "status: migration drafted · next: write the migration");
    assert.equal(status("ENG-2"), "status: runs on your ask");
    assert.match(commands.ticket(ctx(), "ENG-1", {}).text, /next \(removed\): write the migration/);
    assert.equal(all(db, "SELECT 1 FROM pragma_table_info('ticket') WHERE name = 'next'").length, 0);
  });
});

describe("item", () => {
  test("reads one item in full: text, author, state, url, question and its drafts", () => {
    ticket("ENG-1", "inprogress");
    item({
      url: "https://acme.slack.com/archives/C1/p2",
      title: "Mai: can you look?",
      author: "Mai",
      body: "Can you look at the\nrelease notes before 15:00?",
      ticket: "ENG-1",
    });
    commands.draft(ctx(), "ENG-1", "reply", "Yes, on it.", "#rel", null, {
      item: "https://acme.slack.com/archives/C1/p2",
    });
    const r = items.show(ctx(), "d#2");
    assert.equal(
      r.text,
      [
        "d#2 · slack/message · needs you · ENG-1",
        "Mai: can you look?",
        "https://acme.slack.com/archives/C1/p2",
        "from Mai · seen 2026-12-02 09:00",
        "draft d#3 reply (not sent): Yes, on it.",
        "",
        "Can you look at the\nrelease notes before 15:00?",
      ].join("\n"),
    );
    assert.equal(items.show(ctx(), "https://acme.slack.com/archives/C1/p2").text, r.text);
    assert.equal(items.show(ctx(), "item 2").text, r.text);
    assert.throws(() => items.show(ctx(), "item 9"), /no item 9/);
  });
});

describe("plate", () => {
  test("a thread keeps every reply; one answered or a draft sent today stays on record as handled today", () => {
    ticket("ENG-1", "inprogress");
    const thread = "https://acme.slack.com/archives/C1/p1?thread_ts=1";
    item({ kind: "thread", url: thread, title: "Shoma answered: yes", body: "yes", author: "Shoma", ticket: "ENG-1" });
    later(1);
    item({
      kind: "thread",
      url: thread,
      title: "Shoma replied: and rotate it",
      body: "and rotate it",
      author: "Shoma",
    });
    assert.match(
      items.show(ctx(), "d#2").text,
      /\nreplies 2:\n {2}2026-12-02 09:00 Shoma: yes\n {2}2026-12-02 09:01 Shoma: and rotate it$/,
    );
    later(1);
    item({ kind: "thread", url: thread, state: "replied", needs_me: false });
    assert.deepEqual(ids("reply"), []);
    commands.draft(ctx(), "ENG-1", "reply", "on it", "#tech", null);
    commands.posted(ctx(), "ENG-1", "reply", { at: null, channel: null, answer: null, sentText: null, sentRef: null });
    assert.ok(buildPlate(ctx()).also.includes("handled today: 1 reply answered, 1 draft sent"));
  });

  test("rows that wait for you go newest first, and Doing newest started first", () => {
    ticket("ENG-1", "inprogress", { priority: "Low" });
    ticket("ENG-2", "inprogress", { priority: "Urgent" });
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "old ask", ticket: "ENG-1" });
    later(5);
    item({ url: "https://acme.slack.com/archives/C1/p2", title: "new ask", ticket: "ENG-2" });
    steps.add(ctx(), "ENG-2", "first");
    steps.add(ctx(), "ENG-1", "second");
    steps.start(ctx(), "ENG-2", nthStep(db, "ENG-2", 1));
    later(5);
    steps.start(ctx(), "ENG-1", nthStep(db, "ENG-1", 1));
    assert.deepEqual(ids("reply"), ["d#4", "d#3"]);
    assert.deepEqual(ids("doing"), ["d#6", "d#5"]);
  });

  test("my approved PRs are Ready to ship; changes requested or failing ones are Fix PR", () => {
    const pr = (n: number, state: string) =>
      item({ kind: "pr", source: "github", url: `https://github.com/acme/web/pull/${n}`, state, needs_me: false });
    pr(1, "approved");
    pr(2, "changes requested");
    pr(3, "checks failing, approved");
    pr(4, "in review");
    assert.deepEqual(ids("ship"), ["d#1"]);
    assert.deepEqual(ids("fixpr"), ["d#2", "d#3"]);
  });

  test("an item a source marks handled leaves the plate and keeps why; needing you again clears it", () => {
    item({
      source: "linear",
      url: "https://linear.app/acme/issue/PLF-1#comment-1",
      handled: "comment on someone else's issue",
    });
    item({ kind: "alert", source: "bo", ref: "fetch", title: "nightly backup took 2h", needs_me: false });
    assert.deepEqual(ids("reply"), []);
    assert.match(items.show(ctx(), "item 1").text, /handled automatically: comment on someone else's issue/);
    assert.match(items.show(ctx(), "item 2").text, /handled automatically: alert that needs nobody/);
    item({ source: "linear", url: "https://linear.app/acme/issue/PLF-1#comment-1", needs_me: true });
    assert.deepEqual(ids("reply"), ["d#1"]);
    assert.doesNotMatch(items.show(ctx(), "item 1").text, /handled automatically/);
  });

  test("an alert that reports recovery clears the open alerts with its subject and needs nobody", () => {
    const alert = (n: number, title: string) =>
      item({ kind: "alert", url: `https://acme.slack.com/archives/C1/p${n}`, title });
    alert(1, "#alerts · Grafana: [FIRING:1] API 5xx above 2%");
    alert(2, "#alerts · Grafana: disk full on db-1");
    alert(3, "#alerts · Grafana: [RESOLVED] API 5xx above 2%");
    assert.deepEqual(ids("alerts"), ["d#2"]);
    item({
      kind: "alert",
      url: "https://acme.slack.com/archives/C1/p4",
      title: "incident.io: page cancelled, the alert resolved",
    });
    assert.deepEqual(ids("alerts"), ["d#2"]);
    assert.equal(
      items.alertSubject("Recovered: CPU high on web-1"),
      items.alertSubject("Triggered: CPU high on web-1"),
    );
  });
  test("an issue that needs you and has no ticket is Unplaced, with its state, assignee and the next step", () => {
    ticket("ENG-1", "inprogress");
    item({
      source: "linear",
      kind: "issue",
      url: "https://linear.app/acme/issue/PLF-3897",
      title: "PLF-3897 Export fails",
      state: "Todo",
      detail: "assigned to Khai · High",
    });
    item({
      source: "linear",
      kind: "issue",
      url: "https://linear.app/acme/issue/ENG-1",
      title: "ENG-1 Ship",
      state: "In Progress",
    });
    assert.deepEqual(ids("unplaced"), ["d#2"]);
    assert.deepEqual(ids("reply"), ["d#3"]);
    assert.match(
      plate(ctx()).text,
      /\nUnplaced 1 · attach to a ticket, ticket_new then attach, or drop with why \(not mine\)\n {2}d#2 {2}unplaced {2}PLF-3897 Export fails · Todo · assigned to Khai · High\n/,
    );
  });

  test("all lists every Unplaced item that needs you, open or handled within the horizon, once; the default plate keeps open ones in their kind's group", () => {
    ticket("ENG-1", "inprogress");
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "open one" });
    item({ url: "https://acme.slack.com/archives/C1/p2", title: "handled one" });
    item({ url: "https://acme.slack.com/archives/C1/p3", title: "snoozed one" });
    item({ url: "https://acme.slack.com/archives/C1/p4", title: "detached one" });
    item({ url: "https://acme.slack.com/archives/C1/p5", title: "dropped one" });
    item({ url: "https://acme.slack.com/archives/C1/p6", title: "fyi", needs_me: false });
    item({ url: "https://acme.slack.com/archives/C1/p7", title: "placed", ticket: "ENG-1" });
    later(1);
    items.close(ctx(), ["d#3"]);
    items.snooze(ctx(), "d#4", "2h");
    items.detach(ctx(), "d#5");
    items.ignore(ctx(), "d#6");
    commands.draft(ctx(), "https://acme.slack.com/archives/C1/p1", "reply", "on it", null, null);

    assert.deepEqual(ids("reply"), ["d#5", "d#2", "d#8"]);
    assert.deepEqual(ids("unplaced"), []);
    const p = buildPlate(ctx(), { all: true });
    const unplaced = p.rows.filter((r) => r.group === "unplaced");
    assert.deepEqual(
      unplaced.map((r) => [r.id, r.text]),
      [
        ["d#2", 'open one · draft "reply"'],
        ["d#3", "handled one · handled 09:01"],
        ["d#4", "snoozed one · until 11:01"],
      ],
    );
    assert.deepEqual(ids("reply", { all: true }), ["d#5", "d#8"]);
    assert.deepEqual(ids("due", { all: true }), []);
    assert.equal(p.need, 3);
    assert.equal(buildPlate(ctx()).need, 3);
    assert.deepEqual(
      items.unplacedItems(ctx()).map((i) => i.id),
      [4, 2, 3],
    );
    now = new Date("2026-12-14T00:00:00Z");
    assert.deepEqual(
      items.unplacedItems(ctx()).map((i) => i.id),
      [4, 2],
    );
  });

  test("open lists only the groups that need processing; new lists what changed since the caller's last look", () => {
    ticket("ENG-1", "inprogress", { gate: "Ship it?" });
    ticket("ENG-3", "todo");
    steps.add(ctx(), "ENG-1", "build");
    steps.start(ctx(), "ENG-1", nthStep(db, "ENG-1", 1));
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "can you look?", ticket: "ENG-1" });

    const open = plate(ctx(), { level: "open", agent: "s1" });
    assert.equal(
      open.text,
      ["plate 09:00 · 2 need you", "Reply 1", "  d#5  ENG-1  can you look?", "Decide 1", "  d#2  ENG-1  Ship it?"].join(
        "\n",
      ),
    );
    assert.equal(plate(ctx(), { level: "new", agent: "s1" }).text, "Nothing new since your last look.");
    later(1);
    item({ url: "https://acme.slack.com/archives/C1/p2", title: "and this?", ticket: "ENG-1" });
    assert.equal(
      plate(ctx(), { level: "new", agent: "s1" }).text,
      "docket, new since your last look:\n  d#6  ENG-1  and this?",
    );
    assert.equal(plate(ctx(), { level: "new", agent: "s1" }).text, "Nothing new since your last look.");
    assert.match(plate(ctx(), { agent: "s1" }).text, /Doing 1\n {2}d#4 {2}ENG-1 {2}\(1\/1\) build/);
  });

  test("open and all mark only what they show the same way the plain plate does, so new still reports the rest", () => {
    ticket("ENG-1", "inprogress");
    steps.add(ctx(), "ENG-1", "build");
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "no ticket" });
    plate(ctx(), { agent: "s1" });
    later(1);
    steps.add(ctx(), "ENG-1", "ship", 0);
    plate(ctx(), { level: "open", agent: "s1" });
    assert.match(plate(ctx(), { level: "new", agent: "s1" }).text, /^ {2}d#4 {2}ENG-1 {2}\(1\/2\) ship$/m);
    plate(ctx(), { level: "all", agent: "s1" });
    assert.equal(plate(ctx(), { level: "new", agent: "s1" }).text, "Nothing new since your last look.");
    later(2);
    item({ url: "https://acme.slack.com/archives/C1/p2", title: "just in" });
    assert.match(plate(ctx(), { level: "open", agent: "s1" }).text, /d#5 {2}new {2}unplaced {2}just in/);
    assert.equal(plate(ctx(), { level: "new", agent: "s1" }).text, "Nothing new since your last look.");
    assert.doesNotMatch(plate(ctx(), { level: "all", agent: "s1" }).text, / new /);
  });

  test("new marks seen only the rows it prints; the rest stay new for the next look", () => {
    ticket("ENG-1", "inprogress");
    plate(ctx(), { agent: "s1" });
    later(1);
    for (let n = 1; n <= 10; n++) item({ url: `https://acme.slack.com/archives/C1/p${n}`, title: `m${n}` });
    const first = plate(ctx(), { level: "new", agent: "s1" });
    assert.match(first.text, /\n {2}\(\+2 more\)$/);
    assert.deepEqual([(first.json as { rows: unknown[] }).rows.length, (first.json as { more: number }).more], [8, 2]);
    assert.equal(plate(ctx(), { level: "new", agent: "s1" }).text.split("\n").length, 3);
    assert.equal(plate(ctx(), { level: "new", agent: "s1" }).text, "Nothing new since your last look.");
  });

  test("rows only all lists stay seen across plain looks", () => {
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "snoozed one" });
    item({ url: "https://acme.slack.com/archives/C1/p2", title: "handled one" });
    items.snooze(ctx(), "d#1", "2d");
    items.close(ctx(), ["d#2"]);
    plate(ctx(), { agent: "s1" });
    assert.doesNotMatch(plate(ctx(), { level: "all", agent: "s1" }).text, / new /);
    plate(ctx(), { agent: "s1" });
    plate(ctx(), { level: "new", agent: "s1" });
    assert.doesNotMatch(plate(ctx(), { level: "all", agent: "s1" }).text, / new /);
  });

  test("all leaves a snoozed or queued Unplaced item's draft in Due and counts as the plain plate does", () => {
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "later one" });
    commands.draft(ctx(), "https://acme.slack.com/archives/C1/p1", "reply", "on it", null, null);
    items.snooze(ctx(), "d#1", "2d");
    assert.deepEqual(ids("due"), ["d#2"]);
    assert.deepEqual(ids("due", { all: true }), ["d#2"]);
    assert.equal(buildPlate(ctx(), { all: true }).need, buildPlate(ctx()).need);
  });

  test("puts each open row in its group, with the id the row actions take", () => {
    ticket("ENG-1", "inprogress", { gate: "Ship it?" });
    ticket("ENG-2", "todo", { priority: "High" });
    ticket("ENG-3", "todo");
    item({ kind: "alert", url: "https://acme.slack.com/archives/C1/p1", title: "disk full", ticket: "ENG-1" });
    item({ kind: "review_request", source: "github", url: "https://github.com/acme/web/pull/7", title: "Fix" });
    item({ url: "https://acme.slack.com/archives/C1/p2", title: "can you look?" });
    item({
      kind: "pr",
      source: "github",
      url: "https://github.com/acme/web/pull/8",
      state: "in review",
      needs_me: false,
    });
    item({ kind: "pr", source: "github", url: "https://github.com/acme/web/pull/9", state: "changes requested" });
    commands.draft(ctx(), "ENG-1", "ask", "Can we?", "#product", null);
    commands.draft(ctx(), "ENG-1", "pr body", "Title: x\n\nbody", null, null, { internal: true });
    waits.wait(ctx(), "ENG-1", "Mai", "https://acme.slack.com/archives/C1/p3", "1h");
    steps.add(ctx(), "ENG-1", "build");
    steps.start(ctx(), "ENG-1", nthStep(db, "ENG-1", 1));
    later(61);

    assert.deepEqual(ids("alerts"), ["d#5"]);
    assert.deepEqual(ids("fixpr"), ["d#9"]);
    assert.deepEqual(ids("review"), ["d#6"]);
    assert.deepEqual(ids("reply"), ["d#7"]);
    assert.deepEqual(ids("due"), ["d#12", "d#10"]);
    assert.deepEqual(ids("decide"), ["d#2"]);
    assert.deepEqual(ids("doing"), ["d#13"]);
    assert.deepEqual(ids("next"), ["d#3"]);
    assert.deepEqual(ids("todo"), []);
    assert.deepEqual(ids("todo", { all: true }), ["d#4"]);
  });

  test("the Also line counts what the plate does not list, and all lists it", () => {
    ticket("ENG-1", "inprogress");
    ticket("ENG-3", "todo");
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "later one", ticket: "ENG-1" });
    items.snooze(ctx(), "d#3", "2h");
    commands.draft(ctx(), "ENG-1", "ask", "Can we?", null, "tomorrow");
    waits.wait(ctx(), "ENG-1", "Mai", "https://acme.slack.com/archives/C1/p3", "1d");
    item({ url: "https://acme.slack.com/archives/C1/p9", title: "me: sent it", state: "sent", needs_me: false });

    const p = buildPlate(ctx());
    assert.deepEqual(p.also, [
      "1 To do ticket not listed (item list --all)",
      "later: 1 snoozed item, 1 wait (item list --all)",
      "1 snoozed back today",
      "1 sent message to match (sources)",
    ]);
    assert.deepEqual(ids("reply"), []);
    assert.deepEqual(ids("later", { all: true }), ["d#3", "d#5"]);
    assert.deepEqual(ids("scheduled"), ["d#4"]);
  });

  test("Next is the first open step not started or dated; with no open step the status, with neither Planning", () => {
    ticket("ENG-1", "inprogress");
    steps.add(ctx(), "ENG-1", "first");
    steps.add(ctx(), "ENG-1", "second", null, null, "rotate the key first");
    steps.add(ctx(), "ENG-1", "third");
    steps.done(ctx(), "ENG-1", "1", null);
    ticket("ENG-2", "inprogress", { status: "runs on your ask" });
    commands.ticketNew(ctx(), "ENG-3", "bare", "inprogress");
    ticket("ENG-4", "inprogress");
    steps.add(ctx(), "ENG-4", "only");
    steps.start(ctx(), "ENG-4", nthStep(db, "ENG-4", 1));

    const rows = buildPlate(ctx()).rows;
    const next = rows.find((r) => r.key === "next-ENG-1");
    assert.equal(`${next?.id} ${next?.text} | ${next?.more}`, "d#3 (2/3) second | rotate the key first");
    assert.equal(rows.find((r) => r.key === "next-ENG-2")?.text, "runs on your ask");
    assert.equal(rows.find((r) => r.key === "next-ENG-3")?.text, "Planning");
    assert.equal(
      rows.find((r) => r.key === "next-ENG-4"),
      undefined,
    );
    assert.deepEqual(
      rows.filter((r) => r.group === "tidy").map((r) => `${r.id} ${r.text}`),
      ["d#6 missing status, owner · bare"],
    );
    assert.throws(
      () => commands.set(ctx(), "ENG-1", "next", "x"),
      /next is gone: what is next is the ticket's first open step/,
    );
  });

  test("a dated step shows from its day, overdue ones with their date; later ones count under Also", () => {
    ticket("FML-8", "inprogress");
    steps.add(ctx(), "FML-8", "toothbrush and the print", null, "2026-12-02");
    steps.add(ctx(), "FML-8", "art club photos", null, "2026-12-01");
    steps.add(ctx(), "FML-8", "exam week", null, "2026-12-18");
    steps.add(ctx(), "FML-8", "undated");
    const rows = buildPlate(ctx()).rows.filter((r) => r.group === "dated");
    assert.deepEqual(
      rows.map((r) => `${r.id} ${r.text}`),
      ["d#3 (2/4) art club photos · 12/1", "d#2 (1/4) toothbrush and the print"],
    );
    assert.deepEqual(buildPlate(ctx()).also, ["later: 1 dated step (item list --all)"]);
    assert.deepEqual(ids("later", { all: true }), ["d#4"]);
    steps.start(ctx(), "FML-8", nthStep(db, "FML-8", 1));
    assert.deepEqual(ids("dated"), ["d#3"]);
    assert.deepEqual(ids("doing"), ["d#2"]);
  });

  test("a ticket in progress with no progress for stalledDays shows its first open step under Stalled, once", () => {
    ticket("ENG-1", "inprogress");
    steps.add(ctx(), "ENG-1", "write the migration");
    steps.start(ctx(), "ENG-1", nthStep(db, "ENG-1", 1));
    later(14 * 24 * 60);
    assert.deepEqual(ids("stalled"), []);
    later(1);
    const plateRows = buildPlate(ctx()).rows.filter((r) => r.ticket === "ENG-1");
    assert.deepEqual(
      plateRows.map((r) => `${r.group} ${r.id} ${r.text}`),
      ["stalled d#2 (1/1) write the migration · quiet since 12/2"],
    );
    assert.equal(buildPlate(ctx()).need, 1);
    steps.later(ctx(), "ENG-1", nthStep(db, "ENG-1", 1), "2d");
    assert.deepEqual([ids("stalled"), ids("doing"), ids("later", { all: true })], [[], [], ["d#2"]]);
    later(2 * 24 * 60);
    assert.deepEqual([ids("stalled"), ids("doing")], [[], ["d#2"]]);
    later(15 * 24 * 60);
    assert.deepEqual([ids("stalled"), ids("doing")], [["d#2"], []]);
  });

  test("a step dated ahead that is started now is under Doing", () => {
    ticket("ENG-1", "inprogress");
    steps.add(ctx(), "ENG-1", "write the report", null, "2026-12-20");
    steps.start(ctx(), "ENG-1", nthStep(db, "ENG-1", 1));
    assert.deepEqual([ids("doing"), ids("later", { all: true })], [["d#2"], []]);
  });

  test("a planned day that arrives does not stall its ticket, and an unstarted step put off comes back", () => {
    ticket("ENG-1", "inprogress");
    steps.add(ctx(), "ENG-1", "exam", null, "2026-12-22");
    steps.add(ctx(), "ENG-1", "send the result");
    later(20 * 24 * 60);
    assert.deepEqual([ids("dated"), ids("stalled")], [["d#2"], []]);
    later(15 * 24 * 60);
    assert.deepEqual([ids("dated"), ids("stalled")], [[], ["d#2"]]);
  });

  test("a gate, a wait, a step ahead, a log line or a merged PR keeps a ticket from stalling; fetched news does not", () => {
    for (const id of ["ENG-1", "ENG-2", "ENG-3", "ENG-4", "ENG-5", "ENG-6", "ENG-7", "ENG-8"]) {
      ticket(id, id === "ENG-8" ? "todo" : "inprogress");
      if (id !== "ENG-7") steps.add(ctx(), id, `next on ${id}`);
    }
    steps.add(ctx(), "ENG-1", "exam week", null, "2027-01-20");
    commands.set(ctx(), "ENG-2", "gate", "ship it?");
    waits.wait(ctx(), "ENG-3", "Mai", "https://acme.slack.com/archives/C1/p1", "20d");
    later(15 * 24 * 60);
    commands.log(ctx(), "ENG-4", "ran the numbers", { kind: "log", source: "agent", ref: null });
    const fetched = db.prepare(
      "INSERT INTO event(ticket_id, ts, source, kind, text, created_at) VALUES (?, ?, 'sync', 'sync', ?, ?)",
    );
    fetched.run("ENG-5", now.toISOString(), "PR acme/web#7 open → merged", now.toISOString());
    fetched.run("ENG-6", now.toISOString(), "PR acme/web#8 CI green → red", now.toISOString());
    assert.deepEqual(
      buildPlate(ctx())
        .rows.filter((r) => r.group === "stalled")
        .map((r) => r.ticket),
      ["ENG-6"],
    );
  });

  test("an undated step whose title names a day that has come is Due, again on the day it was put off to", () => {
    ticket("ENG-1", "inprogress");
    steps.add(ctx(), "ENG-1", "renew the domain before 2026-12-05");
    assert.deepEqual(ids("due"), []);
    assert.deepEqual(ids("next"), ["d#2"]);
    later(3 * 24 * 60);
    assert.deepEqual(ids("due"), ["d#2"]);
    assert.deepEqual(ids("next"), []);
    steps.later(ctx(), "ENG-1", nthStep(db, "ENG-1", 1), "tomorrow");
    assert.deepEqual(ids("due"), []);
    later(24 * 60);
    assert.deepEqual([ids("due"), ids("dated")], [["d#2"], []]);
  });

  test("a draft on a listed item rides on that item's row", () => {
    ticket("ENG-1", "inprogress");
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "can you look?", ticket: "ENG-1" });
    commands.draft(ctx(), "ENG-1", "reply", "Yes", null, null, { item: "https://acme.slack.com/archives/C1/p1" });

    assert.deepEqual(ids("due"), []);
    assert.equal(buildPlate(ctx()).rows.find((r) => r.id === "d#2")?.text, 'can you look? · draft "reply"');
  });

  test("a draft that answers no item stays a Due row, even beside an item with no url", () => {
    ticket("ENG-1", "inprogress");
    item({ kind: "alert", ref: "grafana:1", title: "disk full" });
    commands.draft(ctx(), "ENG-1", "ask", "Can we?", null, null);
    assert.deepEqual(ids("due"), ["d#3"]);
    assert.equal(buildPlate(ctx()).rows.find((r) => r.id === "d#2")?.text, "disk full");
  });

  test("rows new or changed since the caller's last look say new; a ticket touch alone does not", () => {
    ticket("ENG-1", "inprogress");
    assert.ok(looked().every((r) => !r.fresh));
    later(1);
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "can you look?", ticket: "ENG-1" });
    commands.set(ctx(), "ENG-1", "owner", "touched");
    const second = looked();
    assert.deepEqual(
      second.filter((r) => r.fresh).map((r) => r.id),
      ["d#2"],
    );
    assert.deepEqual(
      looked().filter((r) => r.fresh),
      [],
    );
    commands.set(ctx(), "ENG-1", "status", "a new status");
    assert.deepEqual(
      looked()
        .filter((r) => r.fresh)
        .map((r) => r.id),
      ["d#1"],
    );
  });

  test("a review request answered yes is Doing, out of the count, and its draft is a Send row", () => {
    const pr = "https://github.com/acme/web/pull/7";
    item({ kind: "review_request", source: "github", url: pr, title: "Fix" });
    commands.draft(ctx(), pr, "review", "LGTM", null, null);
    items.ask(ctx(), pr, "Review?");
    items.answer(ctx(), pr, "yes");
    const p = buildPlate(ctx());
    assert.deepEqual(
      p.rows.filter((r) => r.kind === "item").map((r) => [r.group, r.text]),
      [["doing", "acme/web#7 Fix · Review? yes · queued"]],
    );
    assert.deepEqual(ids("due"), ["d#2"]);
    assert.equal(p.need, 1);
  });

  test("a plate read with no agent neither reads nor saves a look", () => {
    ticket("ENG-1", "inprogress");
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "can you look?" });
    assert.ok(buildPlate(ctx(), { agent: null }).rows.every((r) => !r.fresh));
    assert.equal(all(db, "SELECT * FROM meta WHERE key LIKE 'plate:%'").length, 0);
  });

  test("each hook session keeps its own look; the first falls back to the latest look", () => {
    ticket("ENG-1", "inprogress");
    plate(ctx());
    later(1);
    item({ url: "https://acme.slack.com/archives/C1/p1", title: "can you look?" });
    assert.equal(
      freshText(ctx(), "s1", true),
      "docket plate: 1 need you, 1 new. docket item list has the rest.\n  d#2  unplaced  can you look?",
    );
    assert.equal(freshText(ctx(), "s1", false), "");
    assert.equal(freshText(ctx(), "s2", false), "");
    later(1);
    commands.log(ctx(), "ENG-1", "clicked", { kind: "log", source: "human", ref: null, question: null });
    assert.equal(freshText(ctx(), "s1", false), "docket, new since your last look:\n  you: clicked ENG-1");
  });

  test("the text shows the head, the groups in order and the Also line", () => {
    ticket("ENG-1", "inprogress", { gate: "Ship it?" });
    ticket("ENG-3", "todo");
    const text = plate(ctx()).text;
    assert.equal(
      text,
      [
        "plate 09:00 · 1 need you",
        "Decide 1",
        "  d#2  ENG-1  Ship it?",
        "Next 1",
        "  d#1  ENG-1  status of ENG-1",
        "Also: 1 To do ticket not listed (item list --all)",
      ].join("\n"),
    );
  });
});

describe("first look", () => {
  test("new with no earlier look of its own gives the whole plate and says so; the next one gives only what changed", () => {
    const first = plate(ctx(), { level: "new", agent: "fresh" });
    assert.match(first.text, /^No earlier look in this session, so this is the whole plate\.\nplate /);
    assert.equal((first.json as { first_look?: boolean }).first_look, true);
    assert.equal(plate(ctx(), { level: "new", agent: "fresh" }).text, "Nothing new since your last look.");
  });
});
