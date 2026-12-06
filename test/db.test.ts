import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { all, openDb, transaction } from "../src/db.ts";
import { reindex } from "../src/files.ts";
import * as items from "../src/items.ts";
import * as steps from "../src/steps.ts";
import * as waits from "../src/waits.ts";

const NOW = new Date("2026-12-06T01:00:00Z");

function setup(): { db: DatabaseSync; ctx: commands.Ctx; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "docket-db-"));
  const db = openDb(join(dir, "docket.db"));
  const ctx = { db, config: loadConfig(db), now: NOW, files: join(dir, "files") };
  return { db, ctx, dir };
}

const keys = (db: DatabaseSync, ticket: string) =>
  all<{ kind: string; n: number }>(
    db,
    "SELECT kind, n FROM did WHERE ticket = ? AND n IS NOT NULL ORDER BY n",
    ticket,
  ).map((r) => `${r.kind} ${r.n}`);

describe("transaction", () => {
  test("a failing inner transaction rolls back only its own writes", () => {
    const db = openDb(":memory:");
    db.exec("CREATE TABLE t(v TEXT)");
    transaction(db, () => {
      db.exec("INSERT INTO t VALUES ('outer')");
      assert.throws(() =>
        transaction(db, () => {
          db.exec("INSERT INTO t VALUES ('inner')");
          throw new Error("stop");
        }),
      );
    });
    assert.deepEqual(
      all<{ v: string }>(db, "SELECT v FROM t").map((r) => r.v),
      ["outer"],
    );
  });

  test("a failing outer transaction rolls back the inner one too", () => {
    const db = openDb(":memory:");
    db.exec("CREATE TABLE t(v TEXT)");
    assert.throws(() =>
      transaction(db, () => {
        transaction(db, () => db.exec("INSERT INTO t VALUES ('inner')"));
        throw new Error("stop");
      }),
    );
    assert.deepEqual(all(db, "SELECT v FROM t"), []);
  });
});

describe("one number sequence per ticket", () => {
  test("every kind on a ticket takes the next number; a number is never reused", () => {
    const { db, ctx, dir } = setup();
    commands.ticketNew(ctx, "ENG-1", "Sessions", "todo");
    steps.add(ctx, "ENG-1", "read the code");
    commands.set(ctx, "ENG-1", "gate", "Ship it?");
    waits.wait(ctx, "ENG-1", "Ana", "https://acme.slack.com/archives/C1/p1", null);
    commands.draft(ctx, "ENG-1", "ask product", "Can we?", null, null);
    commands.note(ctx, "ENG-1", "plan", "body", "detail");
    steps.add(ctx, "ENG-1", "write the migration");
    assert.deepEqual(keys(db, "ENG-1"), ["step 1", "gate 2", "wait 3", "draft 4", "note 5", "step 6"]);
    commands.noteRemove(ctx, "ENG-1", "plan");
    steps.add(ctx, "ENG-1", "ship it");
    assert.deepEqual(keys(db, "ENG-1").at(-1), "step 7");
    assert.deepEqual(
      all<{ n: number }>(db, "SELECT n FROM step ORDER BY id").map((r) => r.n),
      [1, 6, 7],
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("an attached item and a file take the ticket's next number; detached, an item has none", () => {
    const { db, ctx, dir } = setup();
    commands.ticketNew(ctx, "ENG-1", "Sessions", "todo");
    items.put(
      ctx,
      JSON.stringify({
        source: "github",
        kind: "pr",
        ref: "acme/web#7",
        title: "Fix",
        url: "https://github.com/acme/web/pull/7",
      }),
    );
    items.attach(ctx, "acme/web#7", "ENG-1");
    mkdirSync(join(dir, "files", "ENG-1"), { recursive: true });
    writeFileSync(join(dir, "files", "ENG-1", "plan.md"), "# plan");
    writeFileSync(join(dir, "files", "ENG-1", "shot.png"), "png");
    reindex(db, join(dir, "files"));
    assert.deepEqual(keys(db, "ENG-1"), ["item 1", "file 2", "file 3"]);
    items.detach(ctx, "acme/web#7");
    assert.deepEqual(keys(db, "ENG-1"), ["file 2", "file 3"]);
    assert.deepEqual(
      all<{ ticket: string; n: number }>(db, "SELECT ticket, n FROM did_key").map((r) => ({ ...r })),
      [{ ticket: "ENG-1", n: 1 }],
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("a rename keeps every number and remembers the old keys; a merge numbers moved things past the target's", () => {
    const { db, ctx, dir } = setup();
    commands.ticketNew(ctx, "ENG-1", "One", "todo");
    commands.ticketNew(ctx, "ENG-2", "Two", "todo");
    steps.add(ctx, "ENG-1", "a");
    commands.note(ctx, "ENG-1", "plan", "body", "detail");
    steps.add(ctx, "ENG-2", "b");
    steps.add(ctx, "ENG-2", "c");
    commands.rename(ctx, "ENG-1", "ENG-9");
    assert.deepEqual(keys(db, "ENG-9"), ["step 1", "note 2"]);
    commands.mergeTicket(ctx, "ENG-9", "ENG-2");
    assert.deepEqual(keys(db, "ENG-2"), ["step 1", "step 2", "step 3", "note 4"]);
    assert.deepEqual(
      all<{ ticket: string; n: number }>(db, "SELECT ticket, n FROM did_key ORDER BY ticket, n").map(
        (r) => `${r.ticket}#${r.n}`,
      ),
      ["ENG-1#1", "ENG-1#2", "ENG-9#1", "ENG-9#2"],
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test("an older database keeps its step numbers and numbers everything else after them, in creation order", () => {
    const { db, ctx, dir } = setup();
    commands.ticketNew(ctx, "ENG-1", "Sessions", "todo");
    steps.add(ctx, "ENG-1", "read the code");
    commands.note(ctx, "ENG-1", "plan", "body", "detail");
    steps.add(ctx, "ENG-1", "ship it");
    for (const t of all<{ name: string }>(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'did%'",
    ))
      db.exec(`DROP TRIGGER ${t.name}`);
    db.exec(`DROP INDEX did_number; DROP TABLE did_key;
      ALTER TABLE did DROP COLUMN n; ALTER TABLE did DROP COLUMN rev; ALTER TABLE did DROP COLUMN label;
      UPDATE step SET n = 2 WHERE title = 'ship it';`);
    const file = db.location() as string;
    db.close();
    const again = openDb(file);
    assert.deepEqual(keys(again, "ENG-1"), ["step 1", "step 2", "note 3"]);
    again.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
