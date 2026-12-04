import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { type Io, run } from "../src/cli.ts";
import { openDb, SCHEMA_VERSION } from "../src/db.ts";
import { intervalText, ladder } from "../src/intervals.ts";
import { type Server, serve } from "../src/serve.ts";
import { draftsText, eventsText, human, itemsText, stepsText, waitsOpen } from "./support.ts";

const ROOT = join(import.meta.dirname, "fixtures", "root");
const NOW = new Date("2026-07-31T05:20:00Z");

type Out = { code: number; out: string; err: string };

let dir = "";
let dbFile = "";
let now = NOW;
let stdin = "";
let server: Server;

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
    env: { DOCKET_DB: dbFile, DOCKET_URL: server.url },
    now: () => now,
  };
  const code = await run(argv, io);
  return { code, out, err };
}

async function ok(...argv: string[]): Promise<string> {
  const result = await docket(...argv);
  assert.equal(result.code, 0, `docket ${argv.join(" ")} failed: ${result.err}`);
  return result.out;
}

async function act(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const r = await human(server, name, args);
  assert.equal(r.status, 200, `${name} failed: ${r.text}`);
  return r.text;
}

const itemsOf = (...flags: string[]) => itemsText(dbFile, now, flags);
const draftsOf = (owner?: string) => draftsText(dbFile, owner);
const eventsOf = (ticket: string, ...flags: string[]) => eventsText(dbFile, ticket, flags);
const stepsOf = (ticket: string) => stepsText(dbFile, ticket);

async function json<T>(...argv: string[]): Promise<T> {
  return JSON.parse(await ok(...argv, "--json")) as T;
}

function sql<T>(query: string, ...params: string[]): T[] {
  const db = new DatabaseSync(dbFile);
  try {
    return db
      .prepare(query)
      .all(...params)
      .map((row) => ({ ...row })) as unknown as T[];
  } finally {
    db.close();
  }
}

async function configure(): Promise<void> {
  await ok("config", "trackerHosts", '["tracker.example.com"]');
}

async function imported(): Promise<void> {
  await configure();
  await ok("import", "--root", ROOT, "--apply");
}

function checksums(path: string): string {
  return readdirSync(path, { recursive: true, encoding: "utf8" })
    .sort()
    .filter((p) => p.endsWith(".md"))
    .map(
      (p) =>
        `${p} ${createHash("sha256")
          .update(readFileSync(join(path, p)))
          .digest("hex")}`,
    )
    .join("\n");
}

type Counts = {
  tickets: number;
  events: number;
  notes: number;
  drafts: number;
  links: number;
};
type ImportJson = {
  counts: Counts;
  report: {
    oversize: { id: string; field: string; length: number }[];
    folded: { id: string; paths: string[] }[];
    noTicket: string[];
    fileTitles: { id: string; title: string }[];
  };
  changes: number | null;
};

const EXPECTED: Counts = { tickets: 2, events: 5, notes: 10, drafts: 2, links: 2 };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "docket-test-"));
  dbFile = join(dir, "docket.db");
  now = NOW;
  stdin = "";
  server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
});

afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("import", () => {
  test("dry run counts every entity, reports the oversize Status and writes nothing", async () => {
    await configure();
    const result = await json<ImportJson>("import", "--root", ROOT);
    assert.deepEqual(result.counts, EXPECTED);
    assert.equal(result.changes, null);
    assert.deepEqual(result.report.oversize, [{ id: "ENG-42", field: "status", length: 1000 }]);
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM ticket")[0]?.n, 0);
  });

  test("apply then re-run gives identical counts and changes nothing", async () => {
    await configure();
    const first = await json<ImportJson>("import", "--root", ROOT, "--apply");
    const second = await json<ImportJson>("import", "--root", ROOT, "--apply");
    assert.deepEqual(first.counts, EXPECTED);
    assert.deepEqual(second.counts, EXPECTED);
    assert.ok((first.changes ?? 0) > 0);
    assert.equal(second.changes, 0);
    const rows = (table: string) => sql<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)[0]?.n;
    assert.deepEqual(["ticket", "event", "note", "draft", "item"].map(rows), [
      EXPECTED.tickets,
      EXPECTED.events,
      EXPECTED.notes,
      EXPECTED.drafts,
      EXPECTED.links,
    ]);
  });

  test("a ticket file with no title heading is titled from its name without the id, and the report lists it", async () => {
    await configure();
    const root = mkdtempSync(join(tmpdir(), "docket-root-"));
    try {
      mkdirSync(join(root, "tasks", "todo"), { recursive: true });
      writeFileSync(join(root, "tasks", "todo", "ENG-9-retire-old_watch.md"), "Status: open\n");
      writeFileSync(join(root, "tasks", "todo", "ENG-8-x.md"), "# ENG-8 - Real title\n");
      const dry = await json<ImportJson>("import", "--root", root);
      assert.deepEqual(dry.report.fileTitles, [{ id: "ENG-9", title: "retire old watch" }]);
      assert.match(
        await ok("import", "--root", root, "--apply"),
        /^title from file name .*: ENG-9 "retire old watch"$/m,
      );
      assert.deepEqual(sql<{ id: string; title: string }>("SELECT id, title FROM ticket ORDER BY id"), [
        { id: "ENG-8", title: "Real title" },
        { id: "ENG-9", title: "retire old watch" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("files sharing a ticket id or inside its folder fold into the ticket as notes, and the dry run says so", async () => {
    await configure();
    const dry = await json<ImportJson>("import", "--root", ROOT);
    assert.deepEqual(dry.report.folded, [
      { id: "ENG-42", paths: ["tasks/inprogress/ENG-42-baseline.md", "tasks/inprogress/ENG-42-trace.txt"] },
      {
        id: "ENG-7",
        paths: [
          "tasks/todo/ENG-7-notes-draft.md",
          "tasks/done/ENG-7-scripts/notes.md",
          "tasks/done/ENG-7-scripts/run.sh",
        ],
      },
    ]);
    assert.deepEqual(dry.report.noTicket, ["tasks/todo/README.md"]);
    const text = await ok("import", "--root", ROOT);
    assert.match(
      text,
      /^folded 5 files into 2 tickets \(as notes\): ENG-42 \(tasks\/inprogress\/ENG-42-baseline\.md, /m,
    );
    assert.match(text, /^not imported, no ticket: tasks\/todo\/README\.md$/m);
    await ok("import", "--root", ROOT, "--apply");
    assert.deepEqual(
      sql<{ id: string }>("SELECT id FROM ticket ORDER BY id").map((t) => t.id),
      ["ENG-42", "ENG-7"],
    );
    const notes = sql<{ title: string; body: string }>("SELECT title, body FROM note WHERE ticket_id = 'ENG-7'");
    assert.match(notes.find((n) => n.title === "tasks/done/ENG-7-scripts/notes.md")?.body ?? "", /Run run.sh/);
    assert.equal(notes.find((n) => n.title === "Other files")?.body, "- tasks/done/ENG-7-scripts/run.sh");
  });

  test("oversize field keeps limit chars plus a suffix, the full text goes to a state_notes note", async () => {
    await imported();
    const [ticket] = sql<{ status: string }>("SELECT status FROM ticket WHERE id = 'ENG-42'");
    assert.equal(ticket?.status.length, 240 + " (see State notes)".length);
    assert.ok(ticket?.status.endsWith(" (see State notes)"));
    const [note] = sql<{ title: string; body: string }>(
      "SELECT title, body FROM note WHERE ticket_id = 'ENG-42' AND kind = 'state_notes'",
    );
    assert.equal(note?.title, "State notes (migrated 2026-07-31)");
    assert.equal(note?.body.length, "Status: ".length + 1000);
  });

  test("a later re-import reuses the existing state notes title", async () => {
    await imported();
    now = new Date("2026-08-07T05:20:00Z");
    assert.equal((await json<ImportJson>("import", "--root", ROOT, "--apply")).changes, 0);
  });

  test("every section of a ticket file lands in the DB and the source files stay byte-identical", async () => {
    const before = checksums(ROOT);
    await imported();
    assert.equal(checksums(ROOT), before);
    const notes = sql<{ title: string; kind: string }>(
      "SELECT title, kind FROM note WHERE ticket_id = 'ENG-42' ORDER BY position",
    );
    assert.deepEqual(notes, [
      { title: "Ticket body as filed", kind: "ticket_body" },
      { title: "Detail", kind: "detail" },
      { title: "Inventory", kind: "other" },
      { title: "State notes (migrated 2026-07-31)", kind: "state_notes" },
      { title: "tasks/inprogress/ENG-42-baseline.md", kind: "other" },
      { title: "Other files", kind: "other" },
    ]);
    const [t] = sql<Record<string, string>>("SELECT * FROM ticket WHERE id = 'ENG-42'");
    assert.deepEqual(sql<{ id: string; position: number | null }>("SELECT id, position FROM ticket ORDER BY id"), [
      { id: "ENG-42", position: 2 },
      { id: "ENG-7", position: null },
    ]);
    assert.equal(t?.repo, "acme/web");
    assert.equal(t?.worktree, "~/wt/eng-42");
    assert.equal(t?.branch, "feat/session-sync");
    assert.equal(t?.owner, "me");
    assert.equal(t?.updated, "2026-07-30");
    assert.equal(t?.tracker_state, "In Review");
    assert.equal(t?.tracker_priority, "High");
    assert.equal(t?.tracker_assignee, "Sam Owner");
    assert.equal(t?.tracker_url, "https://tracker.example.com/acme/issue/ENG-42");
    const trackerJson = JSON.parse(t?.tracker_json ?? "{}") as Record<string, unknown>;
    assert.match(String(trackerJson.raw), /\*\*Attachments:\*\*/);
    const drafts = sql<{ label: string; status: string; posted_at: string | null; sent_text: string | null }>(
      "SELECT label, status, posted_at, sent_text FROM draft WHERE ticket_id = 'ENG-42' ORDER BY id",
    );
    assert.deepEqual(drafts, [
      {
        label: "Posted 2026-07-24",
        status: "posted",
        posted_at: "2026-07-24",
        sent_text: "Posted in #web: the rollout starts Monday.",
      },
      { label: "D24 - ask design about the banner (context)", status: "draft", posted_at: null, sent_text: null },
    ]);
    const events = sql<{ ts: string; text: string }>(
      "SELECT ts, text FROM event WHERE ticket_id = 'ENG-42' AND kind = 'log' ORDER BY id",
    );
    assert.deepEqual(events, [
      { ts: "2026-07-30 14:2x", text: "read the session middleware\nit keys sessions by device id" },
      { ts: "2026-07-30 15:00", text: "drafted the schema" },
      { ts: "2026-07-31", text: "decided on a shared table" },
      { ts: "2026-07-30", text: "next (removed): write the migration for the sessions table" },
    ]);
  });

  test("a missing root is an error", async () => {
    const result = await docket("import", "--root", join(dir, "nope"));
    assert.equal(result.code, 1);
    assert.match(result.err, /is not a folder/);
  });
});

describe("writes", () => {
  test("set refuses an oversize value with the documented message", async () => {
    await imported();
    const result = await docket("set", "ENG-7", "status", "x".repeat(241));
    assert.equal(result.code, 1);
    assert.equal(
      result.err,
      "status is 241 chars (max 240): put the detail in a note (note_save) or the log (log) and keep status to one line",
    );
    assert.match(
      (await docket("set", "ENG-7", "next", "x")).err,
      /^next is gone: what is next is the ticket's first open step \(step\)/,
    );
  });

  test("a valid set bumps updated and updated_at", async () => {
    await imported();
    now = new Date("2026-08-01T16:00:00Z");
    await ok("set", "ENG-7", "gate", "waiting on product");
    const [t] = sql<{ gate: string; updated: string; updated_at: string }>(
      "SELECT gate, updated, updated_at FROM ticket WHERE id = 'ENG-7'",
    );
    assert.deepEqual(t, { gate: "waiting on product", updated: "2026-08-02", updated_at: "2026-08-01T16:00:00.000Z" });
  });

  test("set priority stores the label, clears on empty and refuses other values", async () => {
    await imported();
    await ok("set", "ENG-7", "priority", "high");
    const priority = () =>
      sql<{ p: string | null }>("SELECT tracker_priority AS p FROM ticket WHERE id = 'ENG-7'")[0]?.p;
    assert.equal(priority(), "High");
    assert.match(
      (await docket("set", "ENG-7", "priority", "soon")).err,
      /priority must be one of Urgent, High, Medium, Low/,
    );
    assert.equal(priority(), "High");
    await ok("set", "ENG-7", "priority", "");
    assert.equal(priority(), null);
  });

  test("set updated backdates the ticket in the config timezone and refuses the future", async () => {
    await imported();
    now = new Date("2026-08-01T16:00:00Z");
    await ok("set", "ENG-7", "updated", "2026-06-19 09:30");
    const row = () =>
      sql<{ updated: string; updated_at: string }>("SELECT updated, updated_at FROM ticket WHERE id = 'ENG-7'")[0];
    assert.deepEqual(row(), { updated: "2026-06-19", updated_at: "2026-06-19T00:30:00.000Z" });
    await ok("set", "ENG-7", "updated", "2026-07-19");
    assert.deepEqual(row(), { updated: "2026-07-19", updated_at: "2026-07-18T15:00:00.000Z" });
    assert.match((await docket("set", "ENG-7", "updated", "2026-08-03")).err, /updated cannot be in the future/);
    assert.match(
      (await docket("set", "ENG-7", "updated", "last week")).err,
      /updated takes YYYY-MM-DD or YYYY-MM-DD HH:MM/,
    );
    assert.deepEqual(row(), { updated: "2026-07-19", updated_at: "2026-07-18T15:00:00.000Z" });
  });

  test("set refuses an unknown field and an unknown ticket", async () => {
    await imported();
    assert.match((await docket("set", "ENG-7", "colour", "x")).err, /unknown body field colour \(title, status, repo/);
    assert.match((await docket("set", "ENG-1", "status", "x")).err, /no ticket ENG-1/);
  });

  test("log stamps the config timezone and events lists newest first", async () => {
    await imported();
    now = new Date("2026-07-31T23:30:00Z");
    await ok("log", "ENG-7", "measured 40 exports per minute", "--kind", "reading");
    const events = await eventsOf("ENG-7");
    assert.equal(events.split("\n")[0], "2026-08-01 08:30 [reading] measured 40 exports per minute");
    assert.match((await docket("log", "ENG-7", "x", "--kind", "chat")).err, /--kind must be one of/);
  });

  test("an answer keeps its question and reads as one line in events", async () => {
    await imported();
    now = new Date("2026-07-31T23:30:00Z");
    await ok("log", "ENG-7", "No, after the launch.", "--kind", "answer", "--question", "Is export in round 1?");
    const events = await eventsOf("ENG-7");
    assert.equal(events.split("\n")[0], "2026-08-01 08:30 [answer] Is export in round 1? → No, after the launch.");
    assert.match((await docket("log", "ENG-7", "No.", "--kind", "answer")).err, /an answer needs --question/);
    assert.match((await docket("log", "ENG-7", "x", "--question", "Why?")).err, /--question goes with --kind answer/);
  });

  test("note, draft and done on a draft round-trip through the DB", async () => {
    await imported();
    stdin = "# Runbook\nrestart the worker";
    await ok("note-save", "ENG-7", "Runbook", "--stdin");
    assert.equal(await ok("note", "ENG-7", "Runbook"), "# Runbook\nrestart the worker");

    stdin = "Can we cap exports at 10 a minute?";
    await ok("draft", "ENG-7", "ask product", "--stdin", "--channel", "#product");
    assert.match(await draftsOf(), /ENG-7 \| ask product \| Can we cap exports/);
    await ok("done", "ENG-7/ask product", "--at", "2026-07-31 15:00", "--answer", "yes, 10");
    assert.equal(draftsOf("ENG-7"), "ask product | answered | #product | 2026-07-31 15:00 | wording pending");
  });

  test("posted keeps the wording actually sent, and Sent without it is pending until a sync fills it", async () => {
    await imported();
    stdin = "Can we cap exports at 10 a minute?";
    await ok("draft", "ENG-7", "ask product", "--stdin", "--channel", "#product");
    assert.equal(await ok("done", "ENG-7/ask product"), 'ENG-7/ask product  "ask product" · posted, wording pending');
    assert.equal(await draftsOf("ENG-7"), "ask product | posted | #product | 2026-07-31 14:20 | wording pending");

    stdin = "hey, ok to limit exports to ten per minute per user?";
    const permalink = "https://acme.slack.com/archives/C1/p1763011200";
    await ok("done", "ENG-7/ask product", "--stdin", "--ref", permalink);
    assert.equal(await draftsOf("ENG-7"), "ask product | posted | #product | 2026-07-31 14:20");
    assert.equal(
      await ok("ticket", "ENG-7", "--draft", "ask product"),
      `Can we cap exports at 10 a minute?\n\n--- sent ${permalink}\nhey, ok to limit exports to ten per minute per user?`,
    );
    assert.match(await ok("search", "ten per minute"), /^draft ENG-7 ask product:/m);

    assert.equal(await ok("reopen", "ENG-7/ask product"), 'ENG-7/ask product  "ask product" · not sent');
    assert.equal(await draftsOf("ENG-7"), "ask product | draft | #product");
    assert.equal(await ok("ticket", "ENG-7", "--draft", "ask product"), "Can we cap exports at 10 a minute?");
    assert.equal(await ok("reopen", "ENG-7/ask product"), 'already open\nENG-7/ask product  "ask product" · not sent');
    await ok("done", "ENG-7/ask product");

    stdin = "Second try: cap at 20?";
    await ok("draft", "ENG-7", "ask product", "--stdin");
    assert.equal(await draftsOf("ENG-7"), "ask product | draft | #product");
  });

  test("ticket-new validates the id and dir, move changes the dir", async () => {
    await imported();
    await ok("ticket-new", "NEW-export-audit", "Audit export usage");
    assert.match((await docket("ticket-new", "bad id", "x")).err, /matches neither/);
    assert.match((await docket("ticket-new", "ENG-7", "dup")).err, /already exists/);
    assert.match((await docket("ticket-new", "ENG-8", "x", "--dir", "later")).err, /dir must be one of/);
    await ok("set", "NEW-export-audit", "dir", "inprogress");
    assert.equal(sql<{ dir: string }>("SELECT dir FROM ticket WHERE id = 'NEW-export-audit'")[0]?.dir, "inprogress");
  });
});

describe("title and rename", () => {
  test("set changes the title, and refuses an empty one", async () => {
    await imported();
    await ok("set", "ENG-7", "title", "Export audit, all regions");
    assert.equal(
      sql<{ title: string }>("SELECT title FROM ticket WHERE id = 'ENG-7'")[0]?.title,
      "Export audit, all regions",
    );
    assert.match((await docket("set", "ENG-7", "title", " ")).err, /title is empty/);
  });

  test("rename moves every row and pin to the new id, keeps search, and the old id names the new one", async () => {
    await ok("ticket-new", "NEW-sessions", "Sync sessions");
    await ok("log", "NEW-sessions", "read the session middleware");
    stdin = "keyed by device id";
    await ok("note-save", "NEW-sessions", "Findings", "--stdin");
    stdin = "Can we drop the old table?";
    await ok("draft", "NEW-sessions", "M1", "--stdin");
    await ok("step", "add", "NEW-sessions", "write the migration");
    await ok("log", "NEW-sessions", "--ref", "https://github.com/acme/web/pull/101");
    await ok("wait", "NEW-sessions", "Ana", "https://acme.slack.com/archives/C1/p1");
    await ok("set", "NEW-sessions", "gate", "approve the migration?");
    sql("INSERT INTO pin(key, pinned_at) VALUES ('gate-NEW-sessions', 'x'), ('match-NEW-sessions-M1', 'x')");

    assert.match(await ok("set", "NEW-sessions", "rename", "ENG-42"), /^NEW-sessions is now ENG-42$/m);
    for (const table of ["event", "note", "draft", "item", "wait", "step"]) {
      assert.deepEqual(
        sql<{ id: string }>(`SELECT DISTINCT ticket_id AS id FROM ${table}`).map((r) => r.id),
        ["ENG-42"],
        table,
      );
    }
    assert.deepEqual(
      sql<{ key: string }>("SELECT key FROM pin ORDER BY key").map((r) => r.key),
      ["gate-ENG-42", "match-ENG-42-M1"],
    );
    assert.match(await eventsOf("ENG-42", "-n", "1"), /renamed from NEW-sessions$/);
    assert.match(await ok("search", "middleware"), /ENG-42/);
    assert.match((await docket("log", "NEW-sessions", "late write")).err, /NEW-sessions is now ENG-42: use ENG-42/);

    assert.match((await docket("set", "ENG-42", "rename", "bad id")).err, /matches neither/);
    await ok("ticket-new", "ENG-43", "Other");
    assert.match((await docket("set", "ENG-42", "rename", "ENG-43")).err, /ticket ENG-43 already exists/);
    await ok("set", "ENG-42", "rename", "ENG-44");
    assert.match((await docket("ticket", "NEW-sessions")).err, /NEW-sessions is now ENG-44/);
  });
});

describe("delete and merge", () => {
  async function filled(id: string, step: string): Promise<void> {
    await ok("ticket-new", id, `Ticket ${id}`);
    await ok("log", id, `worked on ${id}`);
    stdin = `notes of ${id}`;
    await ok("note-save", id, "Findings", "--stdin");
    stdin = `ask from ${id}`;
    await ok("draft", id, "M1", "--stdin");
    await ok("step", "add", id, step);
    await ok("log", id, "--ref", `https://github.com/acme/web/pull/${id.slice(4)}`);
    await ok("wait", id, "Ana", `https://acme.slack.com/archives/C1/p${id.slice(4)}`);
    sql(`INSERT INTO pin(key, pinned_at) VALUES ('gate-${id}', 'x'), ('match-${id}-M1', 'x')`);
  }
  const count = (table: string, id: string) =>
    sql<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE ticket_id = ?`, id)[0]?.n;

  test("delete backs up, removes the ticket's own rows and pins, and leaves its items unattached", async () => {
    await filled("ENG-42", "write the migration");
    await ok("set", "ENG-42", "rename", "ENG-43");
    assert.match(
      await act("ticket_delete", { id: "ENG-43" }),
      /^ENG-43 deleted \(backup docket-\d{8}-\d{6}-before-delete\.db\)$/m,
    );
    for (const table of ["event", "note", "draft", "wait", "step", "item"])
      assert.equal(count(table, "ENG-43"), 0, table);
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM item WHERE ticket_id IS NULL")[0]?.n, 1);
    assert.deepEqual(sql("SELECT key FROM pin"), []);
    assert.match((await docket("ticket", "ENG-43")).err, /no ticket ENG-43/);
    assert.match((await docket("ticket", "ENG-42")).err, /no ticket ENG-42/);
    assert.match(await ok("backups"), /docket-\d{8}-\d{6}-before-delete\.db/);
    await ok("ticket-new", "ENG-44", "Again");
    assert.match(await act("ticket_delete", { id: "ENG-44" }), /before-delete-2\.db\)$/m);
    assert.match((await human(server, "ticket_delete", { id: "ENG-45" })).text, /no ticket ENG-45/);
  });

  test("merge moves every row into the other ticket, renames clashes, appends steps, and the old id names the new one", async () => {
    await filled("ENG-41", "read the code");
    await filled("ENG-42", "write the migration");
    await ok("step", "add", "ENG-41", "ship it");
    assert.match(
      (await human(server, "ticket_merge", { id: "ENG-42", into: "ENG-42" })).text,
      /cannot merge into itself/,
    );
    assert.match(await act("ticket_merge", { id: "ENG-41", into: "ENG-42" }), /^ENG-41 merged into ENG-42 \(backup /m);
    assert.deepEqual(
      sql<{ title: string }>("SELECT title FROM note WHERE ticket_id = 'ENG-42' ORDER BY position").map((n) => n.title),
      ["Findings", "Findings (from ENG-41)"],
    );
    assert.deepEqual(
      sql<{ label: string }>("SELECT label FROM draft WHERE ticket_id = 'ENG-42' ORDER BY label").map((d) => d.label),
      ["M1", "M1 (from ENG-41)"],
    );
    assert.deepEqual(
      sql<{ n: number; title: string }>("SELECT n, title FROM step WHERE ticket_id = 'ENG-42' ORDER BY n").map(
        (s) => `${s.n} ${s.title}`,
      ),
      ["1 write the migration", "2 read the code", "3 ship it"],
    );
    for (const [table, n] of [
      ["item", 2],
      ["wait", 2],
    ] as const)
      assert.equal(count(table, "ENG-42"), n, table);
    assert.match(await eventsOf("ENG-42", "-n", "1"), /merged ENG-41: Ticket ENG-41$/);
    assert.match(await ok("search", "notes of ENG-41"), /ENG-42/);
    assert.deepEqual(
      sql<{ key: string }>("SELECT key FROM pin ORDER BY key").map((p) => p.key),
      ["gate-ENG-42", "match-ENG-42-M1"],
    );
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM ticket WHERE id = 'ENG-41'")[0]?.n, 0);
    assert.match((await docket("log", "ENG-41", "late")).err, /ENG-41 is now ENG-42/);
  });
});

describe("files", () => {
  const folder = (id: string) => join(dir, "files", id);
  const listed = (id: string) => readdirSync(folder(id), { recursive: true, encoding: "utf8" }).sort();
  const put = (id: string, name: string, text: string) => {
    mkdirSync(folder(id), { recursive: true });
    writeFileSync(join(folder(id), name), text);
  };

  test("search finds text in md, csv, json and html files, follows edits by modified time, and drops removed files", async () => {
    await ok("ticket-new", "ENG-1", "Plan");
    const f = folder("ENG-1");
    mkdirSync(join(f, "data"), { recursive: true });
    writeFileSync(join(f, "plan.md"), "# Plan\n\nmove the clock to per-move timers");
    writeFileSync(join(f, "data", "rows.csv"), "game,seats\nmancala,2");
    writeFileSync(join(f, "data", "cfg.json"), '{"region": "asia-northeast1"}');
    writeFileSync(
      join(f, "report.html"),
      "<html><style>.quarterly{}</style><script>var hidden = 1</script><p>Latency&nbsp;dropped</p></html>",
    );
    writeFileSync(join(f, "shot.png"), "timers in an image");
    mkdirSync(folder("NOT-A-TICKET"), { recursive: true });
    writeFileSync(join(folder("NOT-A-TICKET"), "x.md"), "timers");

    assert.match(await ok("search", "per-move timers"), /^file ENG-1 plan\.md: .*\[timers\]/m);
    assert.match(await ok("search", "mancala"), /^file ENG-1 data\/rows\.csv:/m);
    assert.match(await ok("search", "northeast1"), /^file ENG-1 data\/cfg\.json:/m);
    assert.match(await ok("search", "latency dropped"), /^file ENG-1 report\.html:/m);
    for (const gone of ["quarterly", "hidden", "style"]) assert.equal(await ok("search", gone), "no matches", gone);
    assert.equal((await ok("search", "timers")).split("\n").length, 1);

    writeFileSync(join(f, "plan.md"), "# Plan\n\nkeep a shared clock", { flag: "w" });
    utimesSync(join(f, "plan.md"), new Date(), new Date(Date.now() + 5000));
    assert.equal(await ok("search", "per-move"), "no matches");
    assert.match(await ok("search", "shared clock"), /^file ENG-1 plan\.md:/m);

    rmSync(join(f, "data"), { recursive: true });
    assert.equal(await ok("search", "mancala"), "no matches");
    await ok("set", "ENG-1", "rename", "ENG-2");
    assert.match(await ok("search", "shared clock"), /^file ENG-2 plan\.md:/m);
    assert.deepEqual(
      sql<{ id: string }>("SELECT DISTINCT ticket_id AS id FROM file").map((r) => r.id),
      ["ENG-2"],
    );
  });

  test("rename moves the folder, merge moves files in with (from <id>) on a clash, delete removes it", async () => {
    await ok("ticket-new", "NEW-a", "A");
    assert.match(await ok("ticket", "NEW-a"), /^files: 0$/m);
    put("NEW-a", "plan.md", "# Plan");
    put("NEW-a", "notes.md", "# Plan");

    await ok("set", "NEW-a", "rename", "ENG-1");
    assert.equal(existsSync(folder("NEW-a")), false);
    assert.deepEqual(listed("ENG-1"), ["notes.md", "plan.md"]);

    mkdirSync(folder("ENG-3"), { recursive: true });
    assert.match((await docket("set", "ENG-1", "rename", "ENG-3")).err, /ENG-3 already exists: move it aside/);
    assert.deepEqual(listed("ENG-1"), ["notes.md", "plan.md"]);

    await ok("ticket-new", "ENG-2", "B");
    put("ENG-2", "plan.md", "# Plan");
    await act("ticket_merge", { id: "ENG-1", into: "ENG-2" });
    assert.deepEqual(listed("ENG-2"), ["notes.md", "plan (from ENG-1).md", "plan.md"]);
    assert.equal(existsSync(folder("ENG-1")), false);

    await act("ticket_delete", { id: "ENG-2" });
    assert.equal(existsSync(folder("ENG-2")), false);
    const backups = readdirSync(join(dir, "backups")).filter((n) => n.endsWith("-before-delete.files"));
    assert.deepEqual(readdirSync(join(dir, "backups", backups[0] ?? "", "ENG-2")).sort(), [
      "notes.md",
      "plan (from ENG-1).md",
      "plan.md",
    ]);
  });
});

describe("file import-refs", () => {
  const block = (...paths: string[]) =>
    `Plan files (source of truth stays in .claude/plan):\n\n${paths.map((p) => `- \`${p}\``).join("\n")}`;
  async function setup(): Promise<string> {
    const root = join(dir, "dev");
    const plan = join(root, ".claude", "plan");
    for (const sub of ["a", "b", "g/research", "s"]) mkdirSync(join(plan, sub), { recursive: true });
    writeFileSync(join(plan, "a", "README.md"), "a readme");
    writeFileSync(join(plan, "b", "README.md"), "b readme");
    writeFileSync(join(plan, "g", "research", "x.md"), "x");
    writeFileSync(join(plan, "s", "brand.md"), "brand");
    for (const id of ["ZN-1", "ZN-2", "ZN-3"]) await ok("ticket-new", id, id);
    const notes: [string, string][] = [
      [
        "ZN-1",
        `Intro text.\n\n${block(".claude/plan/a/README.md", ".claude/plan/b/README.md", ".claude/plan/g/research/")}\n\nSteps are tracked in docket.`,
      ],
      ["ZN-2", block(".claude/plan/s/brand.md")],
      ["ZN-3", `Brand work.\n\n${block(".claude/plan/s/brand.md")}`],
    ];
    for (const [id, body] of notes) {
      stdin = body;
      await ok("note-save", id, "Detail", "--stdin");
    }
    return root;
  }
  const noteBody = (id: string) => sql<{ body: string }>("SELECT body FROM note WHERE ticket_id = ?", id)[0]?.body;

  test("dry run lists each move, the shared path and the clash fix, and changes nothing", async () => {
    const root = await setup();
    const out = await ok("file", "import-refs", "--from", root);
    assert.match(out, /^\.claude\/plan\/a\/README\.md -> ZN-1\/README\.md$/m);
    assert.match(out, /^\.claude\/plan\/b\/README\.md -> ZN-1\/b\/README\.md$/m);
    assert.match(out, /^\.claude\/plan\/g\/research -> ZN-1\/research$/m);
    assert.match(out, /^\.claude\/plan\/s\/brand\.md -> ZN-2\/brand\.md$/m);
    assert.match(out, /^shared: \.claude\/plan\/s\/brand\.md goes to ZN-2; ZN-3 get/m);
    assert.match(out, /^4 paths into 2 tickets; 1 notes removed, 2 edited$/m);
    assert.match(out, /^dry run:/m);
    assert.equal(existsSync(join(root, ".claude", "plan", "a", "README.md")), true);
    assert.equal(existsSync(join(dir, "files")), false);
    assert.match(noteBody("ZN-2") ?? "", /Plan files/);
  });

  test("apply moves the files, drops the blocks, deletes an emptied note, and a re-run finds nothing", async () => {
    const root = await setup();
    await ok("file", "import-refs", "--from", root, "--apply");
    assert.deepEqual(
      readdirSync(join(dir, "files", "ZN-1"), { recursive: true, encoding: "utf8" })
        .filter((p) => p.endsWith(".md"))
        .sort(),
      ["README.md", "b/README.md", "research/x.md"],
    );
    assert.equal(readFileSync(join(dir, "files", "ZN-2", "brand.md"), "utf8"), "brand");
    assert.deepEqual(readdirSync(join(root, ".claude", "plan", "g")), []);
    assert.equal(existsSync(join(root, ".claude", "plan", "s", "brand.md")), false);
    assert.equal(noteBody("ZN-1"), "Intro text.\n\nSteps are tracked in docket.");
    assert.equal(noteBody("ZN-2"), undefined);
    assert.equal(noteBody("ZN-3"), "Brand work.\n\nsee ZN-2/files/brand.md");
    assert.match(await eventsOf("ZN-1", "-n", "1"), /file added: research \(moved from \.claude\/plan\/g\/research\)$/);
    assert.match(
      await ok("file", "import-refs", "--from", root, "--apply"),
      /^0 paths into 0 tickets; 0 notes removed, 0 edited$/m,
    );
  });

  test("a path missing on disk is listed and apply refuses until it is fixed", async () => {
    const root = await setup();
    await ok("ticket-new", "ZN-4", "Gone");
    stdin = block(".claude/plan/gone.md");
    await ok("note-save", "ZN-4", "Detail", "--stdin");
    assert.match(
      await ok("file", "import-refs", "--from", root),
      /^missing on disk: \.claude\/plan\/gone\.md \(ZN-4\)$/m,
    );
    assert.match((await docket("file", "import-refs", "--from", root, "--apply")).err, /fix the missing paths/);
    assert.equal(existsSync(join(dir, "files")), false);
    assert.match((await docket("file", "import-refs")).err, /--from <root>/);
  });
});

describe("edit notes, drafts and steps", () => {
  test("a note is renamed and removed; a taken title is refused", async () => {
    await ok("ticket-new", "ENG-42", "Sync sessions");
    stdin = "keyed by device id";
    await ok("note-save", "ENG-42", "Findings", "--stdin");
    await ok("note-save", "ENG-42", "Plan", "--stdin");
    assert.match(
      (await human(server, "note_rename", { id: "ENG-42", title: "Findings", to: "Plan" })).text,
      /already has a note "Plan"/,
    );
    await act("note_rename", { id: "ENG-42", title: "Findings", to: "Session findings" });
    assert.match(await ok("note", "ENG-42", "Session findings"), /keyed by device id/);
    await act("note_remove", { id: "ENG-42", title: "Plan" });
    assert.match(await ok("ticket", "ENG-42"), /^notes: Session findings$/m);
    assert.match(
      (await human(server, "note_remove", { id: "ENG-42", title: "Plan" })).text,
      /no note "Plan" on ENG-42/,
    );
  });

  test("an unsent draft is renamed with its pin and removed; a sent one stays", async () => {
    await ok("ticket-new", "ENG-42", "Sync sessions");
    stdin = "Can we drop the old table?";
    await ok("draft", "ENG-42", "M1", "--stdin");
    await ok("draft", "ENG-42", "M2", "--stdin");
    sql("INSERT INTO pin(key, pinned_at) VALUES ('match-ENG-42-M1', 'x')");
    assert.match(
      (await human(server, "draft_rename", { id: "ENG-42", label: "M1", to: "M2" })).text,
      /already has a draft "M2"/,
    );
    await act("draft_rename", { id: "ENG-42", label: "M1", to: "Ask Ana" });
    assert.deepEqual(sql("SELECT key FROM pin"), [{ key: "match-ENG-42-Ask Ana" }]);
    await ok("done", "ENG-42/M2");
    assert.match(
      (await human(server, "draft_remove", { id: "ENG-42", label: "M2" })).text,
      /was sent; it stays as the record/,
    );
    await act("draft_remove", { id: "ENG-42", label: "Ask Ana" });
    assert.deepEqual(
      sql<{ label: string }>("SELECT label FROM draft").map((d) => d.label),
      ["M2"],
    );
    assert.deepEqual(sql("SELECT key FROM pin"), []);
  });

  test("a dropped draft stays as dropped, leaves the open list and comes back on restore or a new save", async () => {
    await ok("ticket-new", "ENG-42", "Sync sessions");
    stdin = "Can we drop the old table?";
    await ok("draft", "ENG-42", "M1", "--stdin");
    assert.equal(await ok("drop", "ENG-42/M1"), 'ENG-42/M1  "M1" · dropped');
    assert.deepEqual(sql("SELECT status, dropped_at FROM draft"), [
      { status: "dropped", dropped_at: "2026-07-31T05:20:00.000Z" },
    ]);
    assert.equal(await draftsOf(), "no open drafts");
    assert.doesNotMatch(await draftsOf("ENG-42"), /wording pending/);
    assert.equal(await ok("drop", "ENG-42/M1"), 'already dropped\nENG-42/M1  "M1" · dropped');
    assert.equal(await ok("reopen", "ENG-42/M1"), 'ENG-42/M1  "M1" · not sent');
    assert.deepEqual(sql("SELECT status, dropped_at FROM draft"), [{ status: "draft", dropped_at: null }]);
    assert.equal(await ok("reopen", "ENG-42/M1"), 'already open\nENG-42/M1  "M1" · not sent');
    await ok("drop", "ENG-42/M1");
    await ok("draft", "ENG-42", "M1", "--stdin");
    assert.deepEqual(sql("SELECT status, dropped_at FROM draft"), [{ status: "draft", dropped_at: null }]);
    await ok("drop", "ENG-42/M1");
    await act("draft_remove", { id: "ENG-42", label: "M1" });
    assert.deepEqual(sql("SELECT label FROM draft"), []);
  });

  test("a step keeps its number for life: after only orders, drop keeps the number, reopen brings it back", async () => {
    await ok("ticket-new", "ENG-42", "Sync sessions");
    await ok("step", "add", "ENG-42", "read the code");
    await ok("step", "add", "ENG-42", "ship it");
    assert.match(await ok("step", "add", "ENG-42", "write the migration", "--after", "1"), /step 3 added/);
    await ok("step", "add", "ENG-42", "plan", "--after", "0");
    await ok("done", "ENG-42#1", "--evidence", "https://example.com/1");
    await ok("step", "edit", "ENG-42", "2", "ship", "behind", "a", "flag");
    assert.equal(
      await stepsOf("ENG-42"),
      "1. #4 [ ] plan\n2. #1 [x] read the code | https://example.com/1\n3. #3 [ ] write the migration\n4. #2 [ ] ship behind a flag",
    );
    await ok("reopen", "ENG-42#1");
    assert.equal(await ok("reopen", "ENG-42#1"), "already open\nENG-42#1  read the code · open");
    assert.match(await eventsOf("ENG-42", "-n", "1"), /step 1 not done: read the code$/);
    await ok("drop", "ENG-42#3");
    assert.equal(await stepsOf("ENG-42"), "1. #4 [ ] plan\n2. #1 [ ] read the code\n3. #2 [ ] ship behind a flag");
    assert.match(await ok("step", "add", "ENG-42", "tell QA"), /step 5 added/);
    assert.match(await ok("reopen", "ENG-42#3"), /^ENG-42#3 {2}write the migration · open$/);
    assert.equal((await stepsOf("ENG-42")).split("\n")[2], "3. #3 [ ] write the migration");
    assert.match((await docket("drop", "ENG-42#9")).err, /no step 9 on ENG-42/);
    assert.match((await docket("step", "add", "ENG-42", "x", "--after=-1")).err, /after takes a step number/);
  });
});

describe("items", () => {
  test("log with a url links it to the ticket, a second link changes nothing, a later link moves it", async () => {
    await imported();
    const url = "https://github.com/acme/web/pull/120";
    await ok("log", "ENG-7", "--ref", url);
    assert.equal(await itemsOf("--ticket", "ENG-7"), `#3 github/pr | ENG-7 | ${url}`);
    const before = sql<{ changed_at: string }>("SELECT changed_at FROM item WHERE ref = ?", url);
    now = new Date("2026-08-01T00:00:00Z");
    await ok("log", "ENG-7", "--ref", url);
    assert.deepEqual(sql<{ changed_at: string }>("SELECT changed_at FROM item WHERE ref = ?", url), before);
    await ok("log", "ENG-42", "--ref", url);
    assert.equal(await itemsOf("--ticket", "ENG-7"), "no items");
    assert.match(await ok("ticket", "ENG-42"), /^ {2}item 3 {2}https:\/\/github\.com\/acme\/web\/pull\/120$/m);
    assert.match((await docket("log", "ENG-7", "--ref", url, "--kind", "page")).err, /kind must be one of/);
  });
  test("item put stores a sync delta once, matches tickets by id and logs new and changed items", async () => {
    await imported();
    const review = "https://github.com/acme/web/pull/130";
    stdin = [
      JSON.stringify({
        source: "github",
        kind: "review_request",
        url: review,
        title: "ENG-7: cap exports",
        state: "open",
        needs_me: true,
      }),
      JSON.stringify({ source: "grafana", kind: "alert", ref: "alert-991", title: "API 5xx above 2%" }),
    ].join("\n");
    assert.equal(await ok("item", "put", "--stdin"), "items: 2 new, 0 changed, 0 unchanged");
    assert.equal(await ok("item", "put", "--stdin"), "items: 0 new, 0 changed, 2 unchanged");
    assert.equal(
      await itemsOf("--needs-me"),
      `#3 github/review_request | needs you | ENG-7: cap exports | open | ENG-7 | ${review} | ask: Review this? (no answer yet)`,
    );
    assert.match(await eventsOf("ENG-7"), /\[sync\] New Review request ENG-7: cap exports/);

    await ok("done", "item 3");
    assert.equal(await itemsOf("--needs-me"), "no items");
    stdin = JSON.stringify({ source: "github", kind: "review_request", url: review, state: "open", needs_me: true });
    assert.equal(await ok("item", "put", "--stdin"), "items: 0 new, 0 changed, 1 unchanged");
    assert.equal(await itemsOf("--needs-me"), "no items");
    stdin = JSON.stringify({ source: "github", kind: "review_request", url: review, state: "merged" });
    assert.equal(await ok("item", "put", "--stdin"), "items: 0 new, 1 changed, 0 unchanged");
    assert.match(await itemsOf("--ticket", "ENG-7"), /^#3 .* \| merged \| ENG-7 \|/);
    assert.match(await eventsOf("ENG-7", "-n", "1"), /Review request ENG-7: cap exports: open → merged$/);

    await ok("later", "item alert-991", "--for", "2h");
    assert.doesNotMatch(await itemsOf(), /alert-991/);
    now = new Date("2026-07-31T08:00:00Z");
    assert.match(await itemsOf(), /alert-991/);
    assert.match((await docket("later", "item alert-991", "--for", "soon")).err, /--for takes a duration/);
    assert.match(await ok("later", "item alert-991", "--for", "tomorrow"), / · until 8\/1 09:00$/);
    await ok("config", "laterHour", "7");
    assert.match(await ok("later", "item alert-991", "--for", "tomorrow"), / · until 8\/1 07:00$/);
    assert.match((await docket("config", "laterHour", "24")).err, /laterHour is an hour from 0 to 23/);

    await ok("attach", "alert-991", "ENG-42");
    assert.match(await eventsOf("ENG-42", "-n", "1"), /Attached Alert API 5xx above 2%$/);
  });

  test("recurring rules place items no ticket id claims, by source, kind, channel and author", async () => {
    await imported();
    const rules = JSON.stringify([
      { ticket: "ENG-42", source: "slack", kind: "alert", channel: "#alerts" },
      { ticket: "ENG-7", source: "github", kind: "review_request" },
      { ticket: "NOPE-1", author: "bot" },
    ]);
    await ok("config", "recurring", rules);
    assert.match(await ok("set", "ENG-42", "recurring", "yes"), /ENG-42 recurring set/);
    assert.match(await ok("ticket", "ENG-42"), /\| recurring$/m);
    stdin = [
      { source: "slack-acme", kind: "alert", ref: "a1", title: "#alerts · grafana: API 5xx", needs_me: true },
      { source: "slack-acme", kind: "alert", ref: "a2", title: "#other · grafana: API 5xx", needs_me: true },
      { source: "github", kind: "review_request", url: "https://github.com/acme/web/pull/131", title: "fix" },
      { source: "github", kind: "review_request", url: "https://github.com/acme/web/pull/132", title: "ENG-42 fix" },
      { source: "mail", kind: "mail", ref: "m1", title: "hi", author: "Bot" },
    ]
      .map((i) => JSON.stringify(i))
      .join("\n");
    await ok("item", "put", "--stdin");
    const placed = sql<{ ref: string; ticket_id: string | null }>(
      "SELECT ref, ticket_id FROM item WHERE ref IN ('a1', 'a2', 'm1') OR ref LIKE '%/pull/13_' ORDER BY id",
    );
    assert.deepEqual(
      placed.map((i) => [i.ref, i.ticket_id]),
      [
        ["a1", "ENG-42"],
        ["a2", null],
        ["https://github.com/acme/web/pull/131", "ENG-7"],
        ["https://github.com/acme/web/pull/132", "ENG-42"],
        ["m1", null],
      ],
    );
    assert.match((await docket("config", "recurring", '[{"ticket":"ENG-42"}]')).err, /matches nothing/);
    assert.match((await docket("config", "recurring", '[{"ticket":"ENG-42","room":"x"}]')).err, /unknown key room/);
    assert.match((await docket("set", "ENG-42", "recurring", "maybe")).err, /recurring is yes or no/);
  });

  test("item put refuses a bad line and writes nothing from the batch", async () => {
    await imported();
    const good = JSON.stringify({ source: "slack", kind: "thread", url: "https://acme.slack.com/archives/C1/p1" });
    const refused = async (line: string) => {
      stdin = `${good}\n${line}`;
      return (await docket("item", "put", "--stdin")).err;
    };
    assert.match(await refused("{nope"), /^line 2: not JSON$/);
    assert.match(await refused('{"source":"slack","kind":"thread","url":"u","colour":1}'), /unknown key colour/);
    assert.match(await refused('{"source":"slack","kind":"chat","url":"u"}'), /kind must be one of/);
    assert.match(await refused('{"source":"Slack!","kind":"thread","url":"u"}'), /source must be a lowercase name/);
    assert.match(await refused('{"source":"slack","kind":"thread"}'), /give ref or url/);
    assert.match(await refused('{"source":"slack","kind":"thread","url":"u","ticket":"ENG-9"}'), /no ticket ENG-9/);
    assert.match(await refused('{"source":"slack","kind":"thread","url":"u","needs_me":"yes"}'), /needs_me must be/);
    assert.match(
      await refused('{"source":"slack","kind":"thread","url":"u","avatar":"http://x/a.png"}'),
      /avatar must be an https URL/,
    );
    assert.equal(await itemsOf("--source", "slack"), "no items");
    assert.match((await docket("done", "item 99")).err, /no item 99/);
  });

  test("a closed or snoozed item reopens", async () => {
    await imported();
    stdin = JSON.stringify({
      source: "slack",
      kind: "message",
      url: "https://acme.slack.com/archives/D1/p1",
      needs_me: true,
    });
    await ok("item", "put", "--stdin");
    await ok("done", "item 3");
    await ok("reopen", "item 3");
    await ok("later", "item 3");
    await ok("reopen", "item 3");
    assert.match(await itemsOf("--needs-me"), /^#3 slack\/message \| needs you/);
  });
});

describe("detach and wait edit", () => {
  test("a detached item stays off its ticket when it is fetched again, until attached", async () => {
    await ok("ticket-new", "ENG-42", "Sync sessions");
    const line = JSON.stringify({
      source: "github",
      ref: "https://github.com/acme/web/pull/101",
      kind: "pr",
      title: "ENG-42 sessions",
      state: "open",
    });
    stdin = line;
    await ok("item", "put", "--stdin");
    assert.match(await ok("attach", "1"), /#1 detached from ENG-42/);
    assert.match(await eventsOf("ENG-42", "-n", "1"), /Detached/);
    stdin = line.replace('"open"', '"merged"');
    await ok("item", "put", "--stdin");
    assert.deepEqual(sql("SELECT ticket_id, detached FROM item"), [{ ticket_id: null, detached: 1 }]);
    await ok("attach", "1", "ENG-42");
    assert.deepEqual(sql("SELECT ticket_id, detached FROM item"), [{ ticket_id: "ENG-42", detached: 0 }]);
  });
});

describe("waits", () => {
  test("a dropped wait closes without an answer and reopens as a plain open wait", async () => {
    await ok("ticket-new", "ENG-42", "Sync sessions");
    await ok("wait", "ENG-42", "Ana", "https://acme.slack.com/archives/C1/p1");
    assert.equal(await ok("drop", "wait 1"), "wait 1  ENG-42  Ana · dropped");
    assert.deepEqual(sql("SELECT closed_at, dropped_at FROM wait"), [
      { closed_at: "2026-07-31T05:20:00.000Z", dropped_at: "2026-07-31T05:20:00.000Z" },
    ]);
    assert.deepEqual(waitsOpen(dbFile), []);
    assert.equal(await ok("drop", "wait 1"), "already dropped\nwait 1  ENG-42  Ana · dropped");
    await ok("reopen", "wait 1");
    assert.deepEqual(sql("SELECT closed_at, dropped_at FROM wait"), [{ closed_at: null, dropped_at: null }]);
  });

  test("a wait shows on the plate once its ping time passes, and done closes it", async () => {
    await imported();
    const thread = "https://acme.slack.com/archives/C1/p1763011200";
    assert.equal(
      await ok("wait", "ENG-7", "product", thread, "--ping-after", "1d"),
      "wait #1 on ENG-7: product, ping after 2026-08-01 14:20",
    );
    assert.equal(
      await ok("wait", "ENG-7", "product", thread, "--ping-after", "2h"),
      "wait #1 on ENG-7: product, ping after 2026-07-31 16:20",
    );
    await ok("wait", "ENG-42", "design", "https://acme.slack.com/archives/C2/p1");
    assert.doesNotMatch(await ok("plate"), /Ping product/);
    assert.match(await ok("ticket", "ENG-7"), /^ {2}wait 1 {2}product · ping 2026-07-31 16:20 · /m);
    now = new Date("2026-07-31T08:00:00Z");
    assert.match(
      await ok("plate"),
      new RegExp(`^ {2}wait 1 {2}(new {2})?ENG-7 {2}Ping product · asked 14:20 · ${thread}$`, "m"),
    );
    assert.equal(await ok("done", "wait 1"), "wait 1  ENG-7  product · answered");
    assert.equal(await ok("done", "wait 2"), "wait 2  ENG-42  design · answered");
    assert.deepEqual(waitsOpen(dbFile), []);
    assert.equal(await ok("done", "wait 2"), "already closed\nwait 2  ENG-42  design · answered");
    assert.match(
      (await docket("wait", "ENG-7", "a", "u", "--ping-after", "tomorrow")).err,
      /--ping-after takes a duration/,
    );
    await ok("reopen", "wait 1");
    assert.equal(await ok("later", "wait 1", "--for", "4h"), "wait 1  ENG-7  product · ping 21:00");
    assert.doesNotMatch(await ok("plate"), /Ping product/);
    assert.match(await eventsOf("ENG-7", "-n", "1"), /\[log\] Pinged product$/);
  });
});

describe("sources", () => {
  test("a sync records its time and cursor, an error keeps the cursor, the next clean sync clears the error", async () => {
    assert.match(await ok("sources"), /^sources: none$/m);
    await ok("source", "github", "--cursor", "2026-07-31T05:00:00Z");
    now = new Date("2026-07-31T06:00:00Z");
    assert.equal(await ok("source", "github", "--error", "gh: rate limited"), "source github synced, with error");
    await ok("source", "slack", "--cursor", "1763011200.0001");
    assert.match(
      await ok("sources"),
      new RegExp(
        [
          "^sources:",
          "  github \\| last sync 2026-07-31 15:00 \\| cursor 2026-07-31T05:00:00Z \\| error: gh: rate limited",
          "  slack \\| last sync 2026-07-31 15:00 \\| cursor 1763011200.0001$",
        ].join("\n"),
        "m",
      ),
    );
    await ok("source", "github");
    assert.match(await ok("sources"), /^ {2}github \| last sync 2026-07-31 15:00 \| cursor 2026-07-31T05:00:00Z$/m);
    assert.match((await docket("source", "GitHub")).err, /source must be a lowercase name/);
  });
});

describe("sync", () => {
  test("sources lists what a sync needs to judge the delta, in fixed sections", async () => {
    await imported();
    stdin = "Can we cap exports at 10 a minute?";
    await ok("draft", "ENG-7", "ask product", "--stdin", "--channel", "#product");
    await ok("done", "ENG-7/ask product");
    await ok("wait", "ENG-7", "product", "https://acme.slack.com/archives/C1/p1");
    await ok("source", "slack", "--cursor", "1763011200.0001");
    const text = await ok("sources");
    assert.match(text, /^sources:\n {2}slack \| last sync 2026-07-31 14:20 \| cursor 1763011200.0001$/m);
    assert.match(text, /^tickets:\n {2}ENG-42 Sync login sessions across devices\n {2}ENG-7 /m);
    assert.match(text, /^drafts not sent:\n {2}ENG-42 \| D24/m);
    assert.match(text, /^sent, wording pending:\n {2}ENG-7 \| ask product \| #product \| Can we cap exports/m);
    assert.match(text, /^waits:\n {2}#1 ENG-7 \| product \| /m);
    assert.match(text, /^unplaced: none$/m);
    assert.ok(text.split("\n").every((line) => line.length <= 162));
  });

  test("a proposed match is confirmed with yes or dropped with no", async () => {
    await imported();
    stdin = "Can we cap exports at 10 a minute?";
    await ok("draft", "ENG-7", "ask product", "--stdin", "--channel", "#product");
    const permalink = "https://acme.slack.com/archives/C1/p1763011200";
    stdin = "ok to limit exports to ten a minute?";
    await ok("match", "ENG-7", "ask product", "--ref", permalink, "--stdin");
    assert.equal(await draftsOf("ENG-7"), "ask product | draft | #product | match proposed");
    await act("match", { id: "ENG-7", label: "ask product", answer: "no" });
    assert.equal(await draftsOf("ENG-7"), "ask product | draft | #product");
    await ok("match", "ENG-7", "ask product", "--ref", permalink, "--stdin");
    await act("match", { id: "ENG-7", label: "ask product", answer: "yes" });
    assert.equal(await draftsOf("ENG-7"), "ask product | posted | #product | 2026-07-31 14:20");
    assert.match(
      await ok("ticket", "ENG-7", "--draft", "ask product"),
      /--- sent .*\nok to limit exports to ten a minute\?$/,
    );
    assert.match(
      (await human(server, "match", { id: "ENG-7", label: "ask product", answer: "yes" })).text,
      /no proposed match/,
    );
    assert.match(
      (await docket("match", "ENG-7", "ask product", "--ref", permalink, "--stdin")).err,
      /already has its sent wording/,
    );
  });
});

describe("steps", () => {
  test("steps are numbered in order, done ones log an event, the ticket shows progress and the steps being done", async () => {
    await imported();
    await ok("step", "add", "ENG-7", "read the export handler");
    await ok("step", "add", "ENG-7", "add", "the", "limiter");
    await ok("step", "add", "ENG-7", "open the PR");
    const pr = "https://github.com/acme/web/pull/140";
    assert.equal(await ok("done", "ENG-7#1"), "ENG-7#1  read the export handler · done");
    assert.match(await ok("ticket", "ENG-7"), /^steps: 1\/3$/m);
    await ok("done", "ENG-7#3", "--evidence", pr);
    assert.equal(
      await stepsOf("ENG-7"),
      `1. #1 [x] read the export handler\n2. #2 [ ] add the limiter\n3. #3 [x] open the PR | ${pr}`,
    );
    assert.match(await eventsOf("ENG-7", "-n", "1"), /\[step\] step 3 done: open the PR$/);
    assert.equal(await ok("done", "ENG-7#3"), "already done\nENG-7#3  open the PR · done");
    assert.match((await docket("done", "ENG-7#9")).err, /no step 9 on ENG-7/);
    assert.match((await docket("step", "add", "ENG-7", "x".repeat(81))).err, /max 80\); put the rest in description/);
    await ok("step", "edit", "ENG-7", "2", "--description", "limit per token\nreturn 429 with Retry-After");
    assert.match(
      await ok("ticket", "ENG-7"),
      /^ {2}2\. #2 \[ \] add the limiter\n {6}limit per token\n {6}return 429 with Retry-After$/m,
    );
    await ok("step", "edit", "ENG-7", "2", "--description", "");
    assert.doesNotMatch(await ok("ticket", "ENG-7"), /limit per token/);
  });
});

describe("doing steps", () => {
  test("start marks a step doing, several at once; undo takes it back to todo; done works from todo or doing", async () => {
    await imported();
    for (const title of ["schema", "world-v2 prod PRs", "world prod PRs", "cleanup"])
      await ok("step", "add", "ENG-7", title);
    assert.equal(await ok("start", "ENG-7#2"), "ENG-7#2  world-v2 prod PRs · doing");
    await ok("start", "ENG-7#3");
    assert.equal(await ok("start", "ENG-7#2"), "already started\nENG-7#2  world-v2 prod PRs · doing");
    assert.match(
      await ok("ticket", "ENG-7"),
      /^steps: 0\/4\n {2}1\. #1 \[ \] schema\n {2}2\. #2 \[>\] world-v2 prod PRs\n/m,
    );
    assert.equal(
      await stepsOf("ENG-7"),
      "1. #1 [ ] schema\n2. #2 [>] world-v2 prod PRs\n3. #3 [>] world prod PRs\n4. #4 [ ] cleanup",
    );
    assert.equal(await ok("done", "ENG-7#2"), "ENG-7#2  world-v2 prod PRs · done");
    assert.match((await docket("start", "ENG-7#2")).err, /step 2 on ENG-7 is done: reopen ENG-7#2 first/);
    assert.equal(await ok("reopen", "ENG-7#3"), "ENG-7#3  world prod PRs · open");
    await ok("done", "ENG-7#1");
    const started = sql<{ n: number; started_at: string | null }>(
      "SELECT n, started_at FROM step WHERE ticket_id = 'ENG-7' ORDER BY n",
    );
    assert.deepEqual(
      started.map((r) => r.started_at !== null),
      [true, true, false, false],
    );
    assert.equal(await ok("reopen", "ENG-7#1"), "ENG-7#1  schema · open");
    assert.equal(stepsOf("ENG-7").split("\n")[0], "1. #1 [ ] schema");
    assert.match(await eventsOf("ENG-7", "-n", "6"), /\[step\] step 2 started: world-v2 prod PRs/);
  });
});

describe("schema upgrade to v27", () => {
  test("steps gain started_at and read as todo or done", async () => {
    await imported();
    await ok("step", "add", "ENG-7", "one");
    await ok("step", "add", "ENG-7", "two");
    await ok("done", "ENG-7#1");
    await server.close();
    const db = new DatabaseSync(dbFile);
    db.exec("ALTER TABLE step DROP COLUMN started_at; UPDATE meta SET value = '26' WHERE key = 'schema_version'");
    db.close();
    server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
    assert.equal(await stepsOf("ENG-7"), "1. #1 [x] one\n2. #2 [ ] two");
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM step WHERE started_at IS NOT NULL")[0]?.n, 0);
  });
});

describe("reads", () => {
  test("ticket shows state, steps, open rows with their ids, notes, files and the last log lines", async () => {
    await imported();
    await ok("step", "add", "ENG-42", "write the migration");
    const text = await ok("ticket", "ENG-42");
    const lines = text.split("\n");
    assert.ok(lines.length < 30);
    assert.equal(lines[0], "ENG-42 | inprogress | Sync login sessions across devices");
    assert.match(text, /^steps: 0\/1\n {2}1\. #1 \[ \] write the migration$/m);
    assert.match(text, /^open rows: \d+\n(?: {2}.*\n)* {2}ENG-42\/D24 - ask design about the banner/m);
    assert.match(
      text,
      /^notes: Ticket body as filed; Detail; Inventory; State notes \(migrated 2026-07-31\); tasks\/inprogress\/ENG-42-baseline\.md; Other files\nfiles: 0\nlog: 4 of 4$/m,
    );
    assert.equal((await ok("ticket", "ENG-42", "-n", "1")).split("\n").at(-1)?.startsWith("  2026-"), true);
  });

  test("search finds a term in a note, an event and a draft", async () => {
    await imported();
    assert.match(await ok("search", "shared session table"), /^note ENG-42 Detail:/m);
    assert.match(await ok("search", "middleware"), /^event ENG-42 2026-07-30 14:2x:/m);
    assert.match(await ok("search", "banner"), /^draft ENG-42 D24/m);
    assert.match(await ok("search", 'quote"d'), /no matches/);
  });
});

describe("gates", () => {
  test("a gate answered yes or no is logged as a decision and cleared", async () => {
    await imported();
    await ok("set", "ENG-7", "gate", "merge PR #120?");
    assert.equal(await act("gate", { id: "ENG-7", answer: "yes" }), "ENG-7 gate answered yes");
    assert.match(await eventsOf("ENG-7", "-n", "1"), /\[decision\] Yes: merge PR #120\?$/);
    assert.doesNotMatch(await ok("plate"), /gate ENG-7/);
    assert.match((await human(server, "gate", { id: "ENG-7", answer: "yes" })).text, /has no gate/);
  });
});

describe("config", () => {
  test("defaults on an empty DB, a valid write is stored, bad writes are refused", async () => {
    assert.equal(await ok("config", "timezone"), 'timezone = "Asia/Tokyo"');
    await ok("config", "limits", '{"gate":300}');
    const limits = await json<Record<string, number>>("config", "limits");
    assert.equal(limits.gate, 300);
    assert.equal(limits.status, 240);
    assert.match((await docket("config", "colour", '"red"')).err, /unknown config key colour/);
    assert.match((await docket("config", "timezone", "42")).err, /timezone takes a JSON string/);
    assert.match((await docket("config", "timezone", '"Mars/Base"')).err, /not an IANA time zone/);
    assert.match((await docket("config", "limits", '{"title":10}')).err, /limits.title is not a known key/);
    assert.match((await docket("config", "taskDirs", "[1]")).err, /array of strings/);
    await ok("config", "openLinearIn", '"app"');
    assert.match((await docket("config", "theme", '"pink"')).err, /theme must be one of system, light, dark/);
    assert.match((await docket("config", "notifyNew", '"yes"')).err, /notifyNew takes a JSON boolean/);
    assert.match(
      (await docket("config", "recordActions", '["deploy("]')).err,
      /recordActions has deploy\(, which is not a valid regular expression/,
    );
  });

  test("ticketGroups takes named regex rules and refuses bad ones", async () => {
    const rules = '[{"name":"Family","match":"^FML-"},{"name":"Deps","match":"Dependency PRs"}]';
    assert.equal(await ok("config", "ticketGroups", rules), `ticketGroups = ${rules}`);
    assert.match((await docket("config", "ticketGroups", '["FML"]')).err, /array of \{"name","match"\}/);
    assert.match((await docket("config", "ticketGroups", '[{"name":" ","match":"x"}]')).err, /one line of 1 to 40/);
    assert.match(
      (await docket("config", "ticketGroups", '[{"name":"A","match":"("}]')).err,
      /ticket group A has match \(, which is not a valid regular expression/,
    );
    assert.match(
      (await docket("config", "ticketGroups", '[{"name":"A","match":"x"},{"name":"A","match":"y"}]')).err,
      /names a group twice/,
    );
    assert.equal(await ok("config", "ticketGroups"), `ticketGroups = ${rules}`);
  });

  test("intervals take any duration in their range; the old choices stay valid", async () => {
    assert.equal(await ok("config", "syncEvery", '"45m"'), 'syncEvery = "45m"');
    assert.equal(await ok("config", "syncEvery", '"3h"'), 'syncEvery = "3h"');
    for (const bad of ['"0m"', '"9h"', '"soon"'])
      assert.match(
        (await docket("config", "syncEvery", bad)).err,
        /syncEvery takes a duration from 5m to 8h, e\.g\. 45m or 3h/,
      );
    assert.match((await docket("config", "fetchEvery", '"2h"')).err, /from 1m to 60m/);
    assert.match((await docket("config", "backupKeep", "0")).err, /backupKeep is a count from 1 to 100/);
    const old: [string, string][] = [
      ["syncEvery", "4h"],
      ["fetchEvery", "30m"],
      ["awayAfter", "5m"],
      ["awayEvery", "2h"],
      ["watchFor", "6h"],
      ["backupEvery", "7d"],
    ];
    for (const [key, value] of old) await ok("config", key, JSON.stringify(value));
    await ok("config", "backupKeep", "30");
  });
});

describe("intervals", () => {
  test("the slider steps are 5 min below 1 hour, 15 min to 4 hours, then hours, then days", () => {
    assert.deepEqual(ladder("fetchEvery").slice(0, 4), ["1m", "5m", "10m", "15m"]);
    assert.equal(ladder("fetchEvery").at(-1), "1h");
    assert.deepEqual(ladder("syncEvery").slice(11, 16), ["1h", "75m", "90m", "105m", "2h"]);
    assert.deepEqual(ladder("syncEvery").slice(-4), ["5h", "6h", "7h", "8h"]);
    assert.ok(ladder("syncEvery").includes("3h"));
    assert.deepEqual(ladder("backupEvery").slice(-3), ["5d", "6d", "7d"]);
    assert.equal(intervalText("45m"), "45 min");
    assert.equal(intervalText("75m"), "1 hour 15 min");
    assert.equal(intervalText("3h"), "3 hours");
    assert.equal(intervalText("1d"), "1 day");
  });
});

describe("record gate", () => {
  test("the Stop hook blocks on the database's recordActions, and never fails the stop", async () => {
    const path = join(dir, "session.jsonl");
    const use = (command: string) => ({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] },
    });
    writeFileSync(path, `${JSON.stringify(use("./deploy.sh prod"))}\n`);
    stdin = JSON.stringify({ hook_event_name: "Stop", transcript_path: path });
    assert.equal(await ok("record-gate", "--hook"), "");
    await ok("config", "recordActions", '["deploy\\\\.sh"]');
    assert.match(await ok("record-gate", "--hook"), /"decision":"block".*deploy\.sh prod/);
    stdin = "not json";
    assert.deepEqual(await docket("record-gate", "--hook"), { code: 0, out: "", err: "" });
  });
});

describe("record hook", () => {
  test("links the PR a push or PR command printed to the one ticket on the checkout's branch", async () => {
    await imported();
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", "-b", "feat/limits", repo]);
    const pr = "https://github.com/acme/web/pull/150";
    const post = (command: string, stdout: string) =>
      JSON.stringify({ tool_name: "Bash", tool_input: { command }, tool_response: { stdout, stderr: "" }, cwd: repo });

    stdin = post("gh pr create --fill", `${pr}\n`);
    assert.equal(await ok("record", "--hook"), "");
    await ok("set", "ENG-7", "branch", "feat/limits");
    stdin = post("gh pr view 150", `${pr}\n`);
    assert.equal(await ok("record", "--hook"), "");
    stdin = post("gh pr create --fill", `${pr}\n`);
    assert.match(
      await ok("record", "--hook"),
      /"additionalContext":"docket linked https:\/\/github.com\/acme\/web\/pull\/150 to ENG-7/,
    );
    assert.match(await itemsOf("--ticket", "ENG-7"), /pull\/150/);
    assert.equal(await ok("record", "--hook"), "");

    stdin = post("git push", "remote: https://github.com/acme/web/pull/151#issuecomment-1\n");
    await ok("set", "ENG-42", "branch", "feat/limits");
    assert.equal(await ok("record", "--hook"), "");
    stdin = "not json";
    assert.deepEqual(await docket("record", "--hook"), { code: 0, out: "", err: "" });
  });
});

describe("db", () => {
  test("a database from another schema version is refused when docket serve opens it", async () => {
    await server.close();
    const db = new DatabaseSync(dbFile);
    db.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
    db.close();
    assert.throws(
      () => serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] }),
      /has schema v1, this docket needs v42: move the file aside and re-import/,
    );
    server = await serve({ dbPath: join(dir, "other.db"), port: 0, now: () => now, env: {}, fetchers: [] });
  });
});

describe("schema upgrade", () => {
  test("a v2 database gains draft.send_at, the script table, ticket.position and item.ignored, source.warning, item.detached, script_source.enabled, item verdicts, item.body and item.detail, draft.item, draft.closed_item and draft.match_no, item.ask, draft.verdict and draft comments, draft.internal, item.avatar, the plan_line table, wait.reopened_at, the columns and tables only the fresh schema had, and ends with the fresh schema's columns, when docket serve opens it", async () => {
    await imported();
    await server.close();
    const db = new DatabaseSync(dbFile);
    db.exec(
      "ALTER TABLE ticket ADD COLUMN prs TEXT; ALTER TABLE ticket ADD COLUMN decide TEXT; ALTER TABLE draft DROP COLUMN send_at; DROP TABLE script_source; ALTER TABLE ticket DROP COLUMN position; ALTER TABLE item DROP COLUMN ignored; ALTER TABLE source DROP COLUMN warning; ALTER TABLE item DROP COLUMN detached; ALTER TABLE item DROP COLUMN judged_at; ALTER TABLE item DROP COLUMN away_ping; ALTER TABLE item DROP COLUMN away_why; ALTER TABLE item DROP COLUMN body; ALTER TABLE item DROP COLUMN detail; DROP INDEX draft_item; DROP INDEX draft_item_label; ALTER TABLE draft DROP COLUMN item; ALTER TABLE draft DROP COLUMN closed_item; ALTER TABLE draft DROP COLUMN match_no; ALTER TABLE item DROP COLUMN ask; ALTER TABLE item DROP COLUMN ask_answer; ALTER TABLE item DROP COLUMN ask_at; ALTER TABLE draft DROP COLUMN verdict; ALTER TABLE draft DROP COLUMN match_verdict; DROP TABLE draft_comment; ALTER TABLE draft DROP COLUMN internal; ALTER TABLE item DROP COLUMN avatar; DROP TABLE IF EXISTS plan_line; ALTER TABLE wait DROP COLUMN reopened_at; ALTER TABLE wait DROP COLUMN pinged_at; ALTER TABLE item DROP COLUMN snoozed_until; ALTER TABLE draft DROP COLUMN match_text; ALTER TABLE draft DROP COLUMN match_ref; DROP TABLE step; DROP TABLE pin; UPDATE meta SET value = '2' WHERE key = 'schema_version'",
    );
    db.prepare("INSERT INTO config(key, value) VALUES ('layout', '{}'), ('hiddenBlocks', '[]')").run();
    db.close();
    server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
    assert.equal(
      sql<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")[0]?.value,
      SCHEMA_VERSION,
    );
    const columns = (db: DatabaseSync) =>
      db
        .prepare(
          "SELECT m.name AS tbl, p.name AS col FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' ORDER BY 1, 2",
        )
        .all()
        .map((row) => `${row.tbl}.${row.col}`);
    const upgraded = new DatabaseSync(dbFile);
    assert.deepEqual(columns(upgraded), columns(openDb(":memory:")));
    assert.equal(
      upgraded.prepare("SELECT count(*) AS n FROM config WHERE key IN ('layout', 'hiddenBlocks')").get()?.n,
      0,
    );
    upgraded.close();
    assert.equal(
      sql<{ n: number }>("SELECT count(*) AS n FROM draft WHERE item IS NOT NULL OR internal != 0")[0]?.n,
      0,
    );
    assert.equal(
      sql<{ n: number }>(
        "SELECT count(*) AS n FROM item WHERE judged_at IS NOT NULL OR body IS NOT NULL OR detail IS NOT NULL",
      )[0]?.n,
      0,
    );
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM script_source WHERE enabled = 1")[0]?.n, 0);
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM item WHERE detached = 0")[0]?.n, EXPECTED.links);
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM source WHERE warning IS NOT NULL")[0]?.n, 0);
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM wait WHERE reopened_at IS NOT NULL")[0]?.n, 0);
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM script_source")[0]?.n, 0);
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM draft")[0]?.n, EXPECTED.drafts);
    await ok("draft", "ENG-7", "later", "--stdin", "--send-at", "tomorrow 12:00");
    assert.equal(await ok("set", "ENG-7", "order", "1"), "ENG-7 is #1 in todo");
  });
});

describe("schema upgrade to v11", () => {
  test("ignored repos move into the GitHub searches as -repo: terms and ignoreRepos is gone", async () => {
    await server.close();
    const db = new DatabaseSync(dbFile);
    db.exec(`ALTER TABLE ticket ADD COLUMN prs TEXT; ALTER TABLE ticket ADD COLUMN decide TEXT;
      INSERT INTO config(key, value) VALUES
      ('githubReviewQuery', '"is:pr is:open review-requested:@me"'),
      ('ignoreRepos', '{"review_request":["acme/noisy","acme/old"],"pr":["acme/web"]}');
      ALTER TABLE item DROP COLUMN judged_at; ALTER TABLE item DROP COLUMN away_ping; ALTER TABLE item DROP COLUMN away_why;
      ALTER TABLE item DROP COLUMN body; ALTER TABLE item DROP COLUMN detail; DROP INDEX draft_item; DROP INDEX draft_item_label;
      ALTER TABLE draft DROP COLUMN item; ALTER TABLE draft DROP COLUMN closed_item; ALTER TABLE draft DROP COLUMN match_no;
      ALTER TABLE item DROP COLUMN ask; ALTER TABLE item DROP COLUMN ask_answer; ALTER TABLE item DROP COLUMN ask_at;
      ALTER TABLE draft DROP COLUMN verdict; ALTER TABLE draft DROP COLUMN match_verdict; DROP TABLE draft_comment;
      ALTER TABLE draft DROP COLUMN internal; ALTER TABLE item DROP COLUMN avatar; DROP TABLE IF EXISTS plan_line;
      ALTER TABLE wait DROP COLUMN reopened_at; UPDATE meta SET value = '10' WHERE key = 'schema_version'`);
    db.close();
    server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
    assert.equal(
      await ok("config", "githubReviewQuery"),
      'githubReviewQuery = "is:pr is:open review-requested:@me -repo:acme/noisy -repo:acme/old"',
    );
    assert.equal(await ok("config", "githubPrQuery"), 'githubPrQuery = "is:pr author:@me -repo:acme/web"');
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM config WHERE key = 'ignoreRepos'")[0]?.n, 0);
  });
});

describe("schema upgrade to v20", () => {
  test("open review requests with no question get reviewAsk; closed, ignored and asked ones keep theirs", async () => {
    await server.close();
    const db = new DatabaseSync(dbFile);
    db.exec(
      "ALTER TABLE ticket ADD COLUMN prs TEXT; ALTER TABLE ticket ADD COLUMN decide TEXT; ALTER TABLE item DROP COLUMN avatar; DROP TABLE IF EXISTS plan_line; ALTER TABLE wait DROP COLUMN reopened_at",
    );
    const insert = db.prepare(
      `INSERT INTO item(source, ref, kind, first_seen, changed_at, closed_at, ignored, ask)
       VALUES ('github', ?, ?, '2026-08-07T00:00:00Z', '2026-08-07T00:00:00Z', ?, ?, ?)`,
    );
    insert.run("open", "review_request", null, null, null);
    insert.run("closed", "review_request", "2026-08-07T01:00:00Z", null, null);
    insert.run("ignored", "review_request", "2026-08-07T01:00:00Z", "item", null);
    insert.run("asked", "review_request", null, null, "Approve as is?");
    insert.run("pr", "pr", null, null, null);
    db.exec("UPDATE meta SET value = '19' WHERE key = 'schema_version'");
    db.close();
    server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
    const asks = Object.fromEntries(
      sql<{ ref: string; ask: string | null }>("SELECT ref, ask FROM item").map((r) => [r.ref, r.ask]),
    );
    assert.deepEqual(asks, {
      open: "Review this?",
      closed: null,
      ignored: null,
      asked: "Approve as is?",
      pr: null,
    });
  });
});

describe("schema upgrade to v25", () => {
  test("decide moves into an empty gate, else into the ticket log, and the column is gone", async () => {
    await imported();
    await ok("ticket-new", "ENG-9", "only decide");
    await ok("set", "ENG-7", "gate", "-");
    await server.close();
    const db = new DatabaseSync(dbFile);
    db.exec(`ALTER TABLE ticket ADD COLUMN prs TEXT; ALTER TABLE ticket ADD COLUMN decide TEXT;
      UPDATE ticket SET decide = 'Cookie or header?' WHERE id = 'ENG-42';
      UPDATE ticket SET decide = 'Ship today?' WHERE id IN ('ENG-9', 'ENG-7');
      UPDATE meta SET value = '24' WHERE key = 'schema_version'`);
    db.close();
    server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
    const gates = sql<{ id: string; gate: string | null }>("SELECT id, gate FROM ticket ORDER BY id");
    assert.deepEqual(gates, [
      { id: "ENG-42", gate: "waiting on design review" },
      { id: "ENG-7", gate: "Ship today?" },
      { id: "ENG-9", gate: "Ship today?" },
    ]);
    assert.match(await eventsOf("ENG-42"), /\[log\] decide \(removed\): Cookie or header\?/);
    assert.doesNotMatch(await eventsOf("ENG-9"), /decide \(removed\)/);
    assert.equal(
      sql<{ n: number }>("SELECT count(*) AS n FROM pragma_table_info('ticket') WHERE name = 'decide'")[0]?.n,
      0,
    );
    assert.match(await ok("search", "design"), /ticket ENG-42/);
  });
});

describe("schema upgrade to v26", () => {
  test("the prs text goes to the ticket log and the column is gone", async () => {
    await imported();
    await server.close();
    const db = new DatabaseSync(dbFile);
    db.exec(`ALTER TABLE ticket ADD COLUMN prs TEXT;
      UPDATE ticket SET prs = 'core#38115 merged, world#10175 open' WHERE id = 'ENG-42';
      UPDATE ticket SET prs = '-' WHERE id = 'ENG-7';
      UPDATE meta SET value = '25' WHERE key = 'schema_version'`);
    db.close();
    server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
    assert.match(await eventsOf("ENG-42"), /\[log\] prs \(removed\): core#38115 merged, world#10175 open/);
    assert.doesNotMatch(await eventsOf("ENG-7"), /prs \(removed\)/);
    assert.equal(
      sql<{ n: number }>("SELECT count(*) AS n FROM pragma_table_info('ticket') WHERE name = 'prs'")[0]?.n,
      0,
    );
    assert.doesNotMatch(await ok("ticket", "ENG-42"), /^prs:/m);
  });
});

describe("schema upgrade to v30", () => {
  const downgrade = async (setup: string) => {
    await server.close();
    const db = new DatabaseSync(dbFile);
    db.exec(`${setup}; UPDATE meta SET value = '29' WHERE key = 'schema_version'`);
    db.close();
    server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
  };

  test("the bare slack source becomes a workspace named by its Slack address, with its cursor and switch", async () => {
    await imported();
    await downgrade(`INSERT INTO config(key, value, updated_at) VALUES
        ('fetch', '{"github":true,"linear":false,"slack":true,"slack-zuno8":true}', '2026-08-07T00:00:00Z'),
        ('slackWorkspaces', '["zuno8"]', '2026-08-07T00:00:00Z');
      INSERT INTO meta(key, value) VALUES ('slack-team:up-sider.slack.com', 'T01'), ('slack-team:zuno8.slack.com', 'T02');
      INSERT INTO source(name, cursor, last_sync) VALUES ('slack', '1795700000.000100', '2026-08-14T00:00:00Z')`);
    assert.equal(await ok("config", "slackWorkspaces"), 'slackWorkspaces = ["up-sider","zuno8"]');
    assert.equal(
      await ok("config", "fetch"),
      'fetch = {"github":true,"linear":false,"slack-zuno8":true,"slack-up-sider":true}',
    );
    assert.match(await ok("sources"), /^ {2}slack-up-sider \| last sync .* \| cursor 1795700000\.000100$/m);
    assert.doesNotMatch(await ok("sources"), /^slack \|/m);
  });

  test("a bare slack source that never fetched is dropped; Settings asks for a workspace", async () => {
    await imported();
    await downgrade(`INSERT INTO config(key, value, updated_at) VALUES
        ('fetch', '{"github":true,"linear":false,"slack":true}', '2026-08-07T00:00:00Z')`);
    assert.equal(await ok("config", "slackWorkspaces"), "slackWorkspaces = []");
    assert.equal(await ok("config", "fetch"), 'fetch = {"github":true,"linear":false}');
  });
});

describe("order", () => {
  const backlog = async () =>
    sql<{ id: string; position: number | null }>(
      "SELECT id, position FROM ticket WHERE dir = 'backlog' ORDER BY position IS NULL, position, updated_at DESC",
    ).map((t) => `${t.id}:${t.position ?? "-"}`);

  beforeEach(async () => {
    for (const [i, id] of ["ENG-101", "ENG-102", "ENG-103"].entries()) {
      now = new Date(NOW.getTime() + i * 60_000);
      await ok("ticket-new", id, `ticket ${id}`, "--dir", "backlog");
    }
  });

  test("a ticket goes to a place in its folder and the tickets above it keep their places", async () => {
    assert.deepEqual(await backlog(), ["ENG-103:-", "ENG-102:-", "ENG-101:-"]);
    assert.equal(await ok("set", "ENG-101", "order", "1"), "ENG-101 is #1 in backlog");
    assert.deepEqual(await backlog(), ["ENG-101:1", "ENG-103:-", "ENG-102:-"]);
    await ok("set", "ENG-102", "order", "2");
    assert.deepEqual(await backlog(), ["ENG-101:1", "ENG-102:2", "ENG-103:-"]);
    await ok("set", "ENG-103", "order", "1");
    assert.deepEqual(await backlog(), ["ENG-103:1", "ENG-101:2", "ENG-102:3"]);
    assert.match(await ok("ticket", "ENG-103"), /\| order: 1$/m);
  });

  test("a place past the end is the last place, and taking one out closes up the rest", async () => {
    await ok("set", "ENG-103", "order", "1");
    await ok("set", "ENG-101", "order", "2");
    assert.equal(await ok("set", "ENG-103", "order", "9"), "ENG-103 is #3 in backlog");
    assert.deepEqual(await backlog(), ["ENG-101:1", "ENG-102:2", "ENG-103:3"]);
    assert.equal(await ok("set", "ENG-101", "order", "-"), "ENG-101 taken out of the order");
    assert.deepEqual(await backlog(), ["ENG-102:1", "ENG-103:2", "ENG-101:-"]);
  });

  test("moving to another folder drops the place", async () => {
    await ok("set", "ENG-101", "order", "1");
    await ok("set", "ENG-101", "dir", "todo");
    await ok("set", "ENG-102", "dir", "todo");
    assert.equal(
      sql<{ position: number | null }>("SELECT position FROM ticket WHERE id = 'ENG-101'")[0]?.position,
      null,
    );
    await ok("set", "ENG-101", "order", "1");
    assert.deepEqual(
      sql<{ id: string; position: number | null }>("SELECT id, position FROM ticket WHERE dir = 'todo' ORDER BY id"),
      [
        { id: "ENG-101", position: 1 },
        { id: "ENG-102", position: null },
      ],
    );
  });

  test("a place is a whole number from 1, or 0 or - to take it out", async () => {
    await ok("set", "ENG-101", "order", "1");
    assert.equal(await ok("set", "ENG-101", "order", "0"), "ENG-101 taken out of the order");
    assert.match(
      (await docket("set", "ENG-101", "order", "first")).err,
      /order is a place from 1, or 0 or - to take it out/,
    );
    assert.match((await docket("set", "ENG-404", "order", "1")).err, /ENG-404/);
  });
});

describe("send at", () => {
  test("a draft's send time takes a duration, tomorrow, a clock time or a date and time", async () => {
    await imported();
    const send = async (when: string) => {
      stdin = "text";
      return ok("draft", "ENG-7", "x", "--stdin", "--send-at", when);
    };
    assert.match(await send("4h"), /send at 2026-07-31 18:20$/);
    assert.match(await send("tomorrow"), /send at 2026-08-01 09:00$/);
    assert.match(await send("tomorrow 12:00"), /send at 2026-08-01 12:00$/);
    assert.match(await send("15:00"), /send at 2026-07-31 15:00$/);
    assert.match(await send("12:00"), /send at 2026-08-01 12:00$/);
    assert.match(await send("2026-08-07 09:30"), /send at 2026-08-07 09:30$/);
    assert.match((await docket("draft", "ENG-7", "x", "--stdin", "--send-at", "noon")).err, /send_at takes 30m, 4h/);
    assert.match((await docket("draft", "ENG-7", "x", "--stdin", "--send-at", "25:00")).err, /no time 25:00/);
    assert.match(await ok("later", "ENG-7/x", "--for", "tomorrow 08:00"), / · send 8\/1 08:00$/);
    assert.match(await ok("sources"), /ENG-7 \| x \| - \| send 2026-08-01 08:00 \| text/);
    stdin = "";
    await ok("draft", "ENG-7", "x", "--stdin");
    assert.doesNotMatch(await ok("sources"), /send 2026/);
  });
});

describe("drafts on items", () => {
  const review = "https://github.com/acme/web/pull/131";
  const request = async () => {
    stdin = JSON.stringify({
      source: "github",
      kind: "review_request",
      url: review,
      title: "Cap exports",
      state: "open",
      needs_me: true,
    });
    await ok("item", "put", "--stdin");
  };

  test("a draft on an item needs no ticket, and Sent closes its review request until Not sent", async () => {
    await imported();
    await request();
    stdin = "LGTM, one nit on the limit.";
    assert.equal(await ok("draft", `${review}/#discussion`, "review", "--stdin"), `${review} draft "review" saved`);
    assert.deepEqual(sql("SELECT ticket_id, item FROM draft WHERE label = 'review'"), [
      { ticket_id: null, item: review },
    ]);
    assert.match(await draftsOf(), new RegExp(`^${review} \\| review \\| LGTM`, "m"));
    assert.equal(await draftsOf(review), "review | draft");
    assert.match(await ok("sources"), new RegExp(`${review} \\| review \\| - \\| LGTM`));

    await ok("done", `${review}/review`);
    assert.equal(await itemsOf("--needs-me"), "no items");
    await ok("reopen", `${review}/review`);
    assert.match(await itemsOf("--needs-me"), /Cap exports/);

    await ok("done", `item ${review}`);
    await ok("done", `${review}/review`);
    await ok("reopen", `${review}/review`);
    assert.equal(await itemsOf("--needs-me"), "no items");

    await act("draft_rename", { id: review, label: "review", to: "review 2" });
    assert.equal(await act("draft_remove", { id: review, label: "review 2" }), `${review} draft "review 2" removed`);
    assert.match((await docket("draft", "not-a-ticket", "x", "--stdin")).err, /no ticket not-a-ticket/);
  });

  test("Sent on a reply draft closes the Slack item it answers until Not sent, but never a PR row", async () => {
    await imported();
    const thread = "https://acme.slack.com/archives/C1/p1763350000000100?thread_ts=1763350000.000100";
    const pr = "https://github.com/acme/web/pull/7";
    stdin = [
      JSON.stringify({ source: "slack", kind: "thread", url: thread, title: "ana answered: yes", needs_me: true }),
      JSON.stringify({ source: "github", kind: "pr", url: pr, title: "Cap exports", state: "open", needs_me: true }),
    ].join("\n");
    await ok("item", "put", "--stdin");
    stdin = "thanks, shipping it";
    await ok("draft", "ENG-7", "reply", "--stdin", "--item", thread);
    await ok("draft", "ENG-7", "pr body", "--stdin", "--item", pr);

    await ok("done", "ENG-7/reply");
    assert.doesNotMatch(await itemsOf("--needs-me"), /ana answered/);
    await ok("reopen", "ENG-7/reply");
    assert.match(await itemsOf("--needs-me"), /ana answered/);

    await ok("done", "ENG-7/pr body");
    assert.match(await itemsOf("--needs-me"), /Cap exports/);
  });

  test("a ticket draft keeps its item until cleared, and the item finds it unless two drafts share a label", async () => {
    await imported();
    await request();
    stdin = "Approve once the limit is configurable.";
    await ok("draft", "ENG-7", "review", "--stdin", "--item", review);
    assert.equal(await draftsOf("ENG-7"), `review | draft | ${review}`);
    assert.match(await ok("sources"), new RegExp(`ENG-7 \\| review \\| - \\| for ${review} \\|`));
    await ok("draft", "ENG-7", "review", "--stdin");
    assert.equal(await draftsOf(review), "review | draft | ENG-7");

    await ok("draft", review, "review", "--stdin");
    assert.equal(await draftsOf(review), "review | draft | ENG-7");

    await ok("draft", review, "nit", "--stdin");
    await ok("draft", "ENG-7", "nit", "--stdin", "--item", review);
    assert.match((await docket("done", `${review}/nit`)).err, /2 drafts "nit" on .*: name the ticket \(.*ENG-7/);
    await ok("done", "ENG-7/review");
    assert.equal(await itemsOf("--needs-me"), "no items");
    await act("draft_remove", { id: "ENG-7", label: "nit" });
    assert.match(
      (await docket("draft", review, "nit", "--stdin", "--item", "")).err,
      /has no ticket, so it keeps its item/,
    );

    await ok("draft", "ENG-7", "review", "--stdin", "--item", "");
    assert.equal(await draftsOf("ENG-7"), "review | draft");
  });
});

describe("review drafts", () => {
  test("a review draft keeps a verdict and file:line comments until replaced, and they go with the draft", async () => {
    await imported();
    const pr = "https://github.com/acme/web/pull/133";
    const file = join(dir, "comments.json");
    writeFileSync(
      file,
      JSON.stringify([
        { path: "src/limit.ts", line: 12, body: "Make the limit configurable." },
        { path: "src/limit.test.ts", line: 3, body: "Test the edge." },
      ]),
    );
    stdin = "Close, two things.";
    await ok("draft", pr, "review", "--stdin", "--verdict", "request_changes", "--comments", file);
    assert.equal(
      await ok("ticket", pr, "--draft", "review"),
      "Close, two things.\n\nverdict: request_changes\nsrc/limit.ts:12 Make the limit configurable.\nsrc/limit.test.ts:3 Test the edge.",
    );
    assert.equal(await draftsOf(pr), "review | draft | request_changes, 2 comments");
    assert.match(await ok("sources"), /\| review \| - \| request_changes \| 2 comments \| Close, two things\./);

    stdin = "Close, one thing.";
    await ok("draft", pr, "review", "--stdin");
    assert.equal(await draftsOf(pr), "review | draft | request_changes, 2 comments");
    writeFileSync(file, "[]");
    await ok("draft", pr, "review", "--stdin", "--comments", file, "--verdict", "approve");
    assert.equal(await draftsOf(pr), "review | draft | approve");
    await ok("draft", pr, "review", "--stdin", "--verdict", "");
    assert.equal(await draftsOf(pr), "review | draft");

    assert.match((await docket("draft", pr, "review", "--stdin", "--verdict", "lgtm")).err, /verdict must be one of/);
    writeFileSync(file, JSON.stringify([{ path: "a.ts", line: 0, body: "x" }]));
    assert.match(
      (await docket("draft", pr, "review", "--stdin", "--comments", file)).err,
      /comment 1: line is a positive/,
    );
    writeFileSync(file, "not json");
    assert.match((await docket("draft", pr, "review", "--stdin", "--comments", file)).err, /is not JSON/);

    writeFileSync(file, JSON.stringify([{ path: "a.ts", line: 1, body: "x" }]));
    await ok("draft", pr, "review", "--stdin", "--comments", file);
    await ok("draft", "ENG-7", "review", "--stdin", "--comments", file);
    await act("draft_remove", { id: pr, label: "review" });
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM draft_comment")[0]?.n, 1);
    await act("ticket_delete", { id: "ENG-7" });
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM draft_comment")[0]?.n, 0);
  });
});

describe("item questions", () => {
  test("the agent asks, the human answers yes or no, and both show on the item", async () => {
    await imported();
    const pr = "https://github.com/acme/web/pull/132";
    stdin = JSON.stringify({
      source: "github",
      kind: "review_request",
      url: pr,
      title: "Retry webhooks",
      needs_me: true,
    });
    await ok("item", "put", "--stdin");
    assert.equal(await ok("ask", pr, "Review", "this?"), "#3 asks: Review this?");
    assert.match(await itemsOf("--needs-me"), /\| ask: Review this\? \(no answer yet\)$/);
    assert.match(await ok("sources"), /Retry webhooks .*\| ask: Review this\? \(no answer yet\)/);
    assert.equal(await act("item_answer", { key: pr, answer: "yes" }), "#3 Review this? yes");
    assert.match(await itemsOf("--needs-me"), /\| ask: Review this\? yes$/);
    assert.match((await human(server, "item_answer", { key: pr, answer: "maybe" })).text, /answer must be yes or no/);
    assert.equal(await act("item_unanswer", { key: pr }), "#3 asks again: Review this?");
    assert.match((await human(server, "item_unanswer", { key: pr })).text, /has no answer/);
    assert.match((await docket("ask", pr, "x".repeat(201))).err, /one line of at most 200/);
    assert.equal(await ok("ask", pr, ""), "#3 has no question");
    assert.match((await human(server, "item_answer", { key: pr, answer: "no" })).text, /has no question/);
  });
});

describe("sources for judging", () => {
  test("sources names what docket fetches itself and lists the user's sent messages to judge, apart from loose items", async () => {
    await imported();
    await ok("slack", "add", "acme");
    await ok("slack", "add", "beta");
    stdin = [
      '{"source":"slack","kind":"message","url":"https://acme.slack.com/archives/C1/p1763350000000100","title":"#web khai: shipped it","body":"shipped it\\nstaging is on 1.4","author":"me","state":"sent"}',
      '{"source":"slack","kind":"message","url":"https://acme.slack.com/archives/C1/p1763350000000200","title":"#ops ana: on call?","state":"mention","needs_me":true}',
    ].join("\n");
    await ok("item", "put", "--stdin");
    const brief = await ok("sources");
    assert.match(brief, /^docket fetches itself, do not read: github, slack\n/);
    assert.match(
      brief,
      /to judge, the user's sent messages:\n {2}#\d+ \| #web khai: shipped it \| https:\/\/acme\.slack\.com\/archives\/C1\/p1763350000000100\n {4}> shipped it\n {4}> staging is on 1\.4\n/,
    );
    const head = "unplaced Message (1, 1 need you):";
    assert.ok(brief.includes(head));
    const tracked = brief.slice(brief.indexOf(head));
    assert.doesNotMatch(tracked, /shipped it/);
    assert.match(tracked, /on call\?.* \| why: new thread$/m);
    stdin = "shipped it";
    await ok("draft", "ENG-7", "tell web", "--stdin");
    await ok("done", "ENG-7/tell web", "--ref", "https://acme.slack.com/archives/C1/p1763350000000100", "--stdin");
    assert.match(await ok("sources"), /to judge, the user's sent messages: none/);
    assert.match(await itemsOf("--all", "--source", "slack"), /shipped it \| sent \| https:\S+ \| closed/);
  });
});

describe("review question", () => {
  const put = (url: string, extra: object = {}) => {
    stdin = JSON.stringify({ source: "github", kind: "review_request", url, state: "open", needs_me: true, ...extra });
    return ok("item", "put", "--stdin");
  };

  test("a fetch never overwrites an agent's question or the human's answer", async () => {
    await imported();
    const own = "https://github.com/acme/web/pull/140";
    const answered = "https://github.com/acme/web/pull/141";
    await put(own);
    await put(answered);
    await ok("ask", own, "Approve", "as", "is?");
    await act("item_answer", { key: answered, answer: "yes" });
    await put(own, { title: "renamed" });
    await put(answered, { title: "renamed too" });
    const needs = await itemsOf("--needs-me");
    assert.match(needs, /pull\/140 \| ask: Approve as is\? \(no answer yet\)$/m);
    assert.match(needs, /pull\/141 \| ask: Review this\? yes$/m);
  });

  test("No to reviewAsk closes the item and unanswer reopens it; No to another question does not close", async () => {
    await imported();
    const pr = "https://github.com/acme/web/pull/142";
    const other = "https://github.com/acme/web/pull/143";
    await put(pr);
    await put(other);
    await ok("ask", other, "Approve", "as", "is?");
    await act("item_answer", { key: pr, answer: "no" });
    await act("item_answer", { key: other, answer: "no" });
    assert.doesNotMatch(await itemsOf("--needs-me"), /pull\/142/);
    assert.match(await itemsOf("--needs-me"), /pull\/143 \| ask: Approve as is\? no$/m);
    assert.match(await itemsOf("--all"), /pull\/142 \| ask: Review this\? no \| closed$/m);
    await act("item_unanswer", { key: pr });
    assert.match(await itemsOf("--needs-me"), /pull\/142 \| ask: Review this\? \(no answer yet\)$/m);

    await ok("done", `item ${pr}`);
    now = new Date(now.getTime() + 60_000);
    await act("item_answer", { key: pr, answer: "no" });
    await act("item_unanswer", { key: pr });
    assert.match(await itemsOf("--all"), /pull\/142 \| ask: Review this\? \(no answer yet\) \| closed$/m);
  });

  test("the review question is fixed: reviewAsk is no longer a config key", async () => {
    assert.match((await docket("config", "reviewAsk", '"Look at this?"')).err, /unknown config key reviewAsk/);
  });

  test("v28: review requests that asked the old configured question still close on No", async () => {
    await imported();
    const pr = "https://github.com/acme/web/pull/150";
    const other = "https://github.com/acme/web/pull/151";
    await put(pr);
    await put(other);
    await ok("ask", other, "Approve", "as", "is?");
    await server.close();
    const db = new DatabaseSync(dbFile);
    db.exec(`ALTER TABLE item DROP COLUMN review_ask;
UPDATE item SET ask = 'Look at this?' WHERE ref = '${pr}';
INSERT INTO config(key, value, updated_at) VALUES ('reviewAsk', '"Look at this?"', '2026-08-07T00:00:00Z');
UPDATE meta SET value = '27' WHERE key = 'schema_version'`);
    db.close();
    server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
    assert.equal(sql<{ n: number }>("SELECT count(*) AS n FROM config WHERE key = 'reviewAsk'")[0]?.n, 0);
    await act("item_answer", { key: pr, answer: "no" });
    await act("item_answer", { key: other, answer: "no" });
    assert.match(await itemsOf("--all"), /pull\/150 \| ask: Look at this\? no \| closed$/m);
    assert.match(await itemsOf("--needs-me"), /pull\/151 \| ask: Approve as is\? no$/m);
  });
});

describe("alert folding", () => {
  const minutes = (n: number) => {
    now = new Date(now.getTime() + n * 60_000);
  };
  const alert = (
    n: number,
    title = "#tech_alert_critical · Cloudflare: SSL alert [PCI]: certificate 6bb63dcf updated",
  ) =>
    JSON.stringify({
      source: "slack",
      kind: "alert",
      url: `https://acme.slack.com/archives/C9/p17957500000${String(n).padStart(5, "0")}`,
      title,
      body: title,
      state: "alert",
      needs_me: true,
    });
  const alerts = async () => (await itemsOf("--needs-me", "--source", "slack")).split("\n").filter((l) => l !== "");

  test("identical alerts within an hour are one row with a count; a re-fetch does not count twice", async () => {
    await imported();
    await ok("plate", "--as", "s1");
    stdin = [1, 2, 3, 4, 5, 6, 7].map((n) => alert(n)).join("\n");
    assert.equal(await ok("item", "put", "--stdin"), "items: 1 new, 6 changed, 0 unchanged");
    stdin = alert(7);
    assert.equal(await ok("item", "put", "--stdin"), "items: 0 new, 0 changed, 1 unchanged");
    assert.equal((await alerts()).length, 1);
    minutes(1);
    const plate = await ok("plate", "--as", "s1");
    assert.equal(plate.split("\n").filter((l) => l.includes("SSL alert")).length, 1);
    assert.match(plate, /^ {2}item \d+ {2}new {2}.*SSL alert.* · ×7, last \d{2}:\d{2} · alert$/m);
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(home, /×7, last \d{2}:\d{2}/);
    assert.match(home, /p1795750000000007/);
  });

  test("two hours apart, another text, or after the row is closed: a new row", async () => {
    await imported();
    stdin = alert(1);
    await ok("item", "put", "--stdin");
    minutes(120);
    stdin = alert(2);
    await ok("item", "put", "--stdin");
    stdin = alert(3, "#tech_alert_critical · Cloudflare: SSL alert [PCI]: certificate 9aa11b00 updated");
    await ok("item", "put", "--stdin");
    assert.equal((await alerts()).length, 3);
    for (const id of (await alerts()).map((l) => l.split(" ")[0]?.slice(1) ?? "")) await ok("done", `item ${id}`);
    stdin = alert(4);
    await ok("item", "put", "--stdin");
    assert.equal((await alerts()).length, 1);
  });
});

describe("plate hook", () => {
  const later = (minutes: number) => {
    now = new Date(now.getTime() + minutes * 60_000);
  };

  test("the plate hook reads the session from stdin, and stays silent on bad input or with docket down", async () => {
    await imported();
    stdin = '{"source":"grafana","kind":"alert","ref":"a-1","title":"5xx","needs_me":true}';
    await ok("item", "put", "--stdin");
    later(1);
    stdin = JSON.stringify({ session_id: "abc-1", hook_event_name: "SessionStart" });
    assert.equal(await ok("plate", "--hook"), "docket plate: 2 need you. The docket plate tool has the rest.");
    later(1);
    stdin = JSON.stringify({ session_id: "abc-1", hook_event_name: "UserPromptSubmit", prompt: "go" });
    const quiet = await docket("plate", "--hook");
    assert.deepEqual([quiet.code, quiet.out, quiet.err], [0, "", ""]);
    stdin = "not json";
    assert.deepEqual(await docket("plate", "--hook"), { code: 0, out: "", err: "" });
    await server.close();
    stdin = JSON.stringify({ session_id: "abc-1", hook_event_name: "UserPromptSubmit" });
    assert.deepEqual(await docket("plate", "--hook"), { code: 0, out: "", err: "" });
    server = await serve({ dbPath: dbFile, port: 0, now: () => now, env: {}, fetchers: [] });
  });
});

describe("client", () => {
  test("with no docket running the CLI says how to start one", async () => {
    const url = server.url;
    await server.close();
    server = await serve({ dbPath: join(dir, "other.db"), port: 0, now: () => now, env: {}, fetchers: [] });
    const errors: string[] = [];
    const io: Io = {
      stdout: () => {},
      stderr: (t) => errors.push(t),
      readStdin: () => "",
      env: { DOCKET_DB: dbFile, DOCKET_URL: url },
      now: () => now,
    };
    assert.equal(await run(["plate"], io), 1);
    assert.match(
      errors[0] ?? "",
      /^docket is not running at http:\/\/127\.0\.0\.1:\d+: docket service install, or docket serve$/,
    );
  });

  test("a CLI pointed at another database than the docket serves is refused", async () => {
    const errors: string[] = [];
    const io: Io = {
      stdout: () => {},
      stderr: (t) => errors.push(t),
      readStdin: () => "",
      env: { DOCKET_DB: join(dir, "elsewhere.db"), DOCKET_URL: server.url },
      now: () => now,
    };
    assert.equal(await run(["plate"], io), 1);
    assert.match(errors[0] ?? "", /serves .*docket\.db, not .*elsewhere\.db: point DOCKET_DB or --db at it/);
  });

  test("mcp-headers prints the bearer header from the token next to the database", async () => {
    const token = readFileSync(join(dir, "token"), "utf8").trim();
    assert.deepEqual(JSON.parse(await ok("mcp-headers")), { Authorization: `Bearer ${token}` });
  });

  test("syncCommand is written from the terminal straight to the database", async () => {
    assert.match(await ok("config", "syncCommand", '["true"]'), /^syncCommand = \["true"\]$/);
    assert.equal(await ok("config", "syncCommand"), 'syncCommand = ["true"]');
  });
});

describe("cli", () => {
  test("unknown command prints usage and exits 2", async () => {
    const result = await docket("frobnicate");
    assert.equal(result.code, 2);
    assert.match(result.err, /^usage: docket/);
    assert.equal((await docket("board", "--nope")).code, 2);
  });
});
