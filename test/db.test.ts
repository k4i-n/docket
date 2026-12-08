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

const stepKeys = (db: DatabaseSync, ticket: string) =>
  all<{ n: number | null; title: string }>(
    db,
    "SELECT n, title FROM step WHERE ticket_id = ? ORDER BY pos, id",
    ticket,
  ).map((r) => `${r.n ?? "-"} ${r.title}`);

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

describe("numbers on a ticket", () => {
  test("steps are numbered 1..N in their order; every other kind takes the ticket's next number, never reused", () => {
    const { db, ctx, dir } = setup();
    commands.ticketNew(ctx, "ENG-1", "Sessions", "todo");
    steps.add(ctx, "ENG-1", "read the code");
    commands.set(ctx, "ENG-1", "gate", "Ship it?");
    waits.wait(ctx, "ENG-1", "Ana", "https://acme.slack.com/archives/C1/p1", null);
    commands.draft(ctx, "ENG-1", "ask product", "Can we?", null, null);
    commands.note(ctx, "ENG-1", "plan", "body", "detail");
    steps.add(ctx, "ENG-1", "write the migration");
    assert.deepEqual(keys(db, "ENG-1"), ["gate 1", "wait 2", "draft 3", "note 4"]);
    assert.deepEqual(stepKeys(db, "ENG-1"), ["1 read the code", "2 write the migration"]);
    commands.noteRemove(ctx, "ENG-1", "plan");
    commands.note(ctx, "ENG-1", "plan 2", "body", "detail");
    assert.deepEqual(keys(db, "ENG-1").at(-1), "note 5");
    steps.add(ctx, "ENG-1", "ship it", 1);
    assert.deepEqual(stepKeys(db, "ENG-1"), ["1 read the code", "2 ship it", "3 write the migration"]);
    const shipIt = steps.stepDid(db, steps.getStep(ctx, "ENG-1", 2));
    steps.drop(ctx, "ENG-1", "2");
    assert.deepEqual(stepKeys(db, "ENG-1"), ["1 read the code", "- ship it", "2 write the migration"]);
    steps.reopen(ctx, "ENG-1", shipIt);
    assert.deepEqual(stepKeys(db, "ENG-1"), ["1 read the code", "2 ship it", "3 write the migration"]);
    steps.edit(ctx, "ENG-1", "3", null, 0);
    assert.deepEqual(stepKeys(db, "ENG-1"), ["1 write the migration", "2 read the code", "3 ship it"]);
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
    assert.deepEqual(keys(db, "ENG-9"), ["note 1"]);
    assert.deepEqual(stepKeys(db, "ENG-9"), ["1 a"]);
    commands.mergeTicket(ctx, "ENG-9", "ENG-2");
    assert.deepEqual(keys(db, "ENG-2"), ["note 1"]);
    assert.deepEqual(stepKeys(db, "ENG-2"), ["1 b", "2 c", "3 a"]);
    assert.deepEqual(
      all<{ ticket: string; n: number }>(db, "SELECT ticket, n FROM did_key ORDER BY ticket, n").map(
        (r) => `${r.ticket}#${r.n}`,
      ),
      ["ENG-1#1", "ENG-9#1"],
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
    assert.deepEqual(keys(again, "ENG-1"), ["note 3"]);
    assert.deepEqual(stepKeys(again, "ENG-1"), ["1 read the code", "2 ship it"]);
    again.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("v47 steps take their places, keep their old shared numbers as moved keys, and leave them unused", () => {
    const { db, ctx, dir } = setup();
    commands.ticketNew(ctx, "ENG-1", "Sessions", "todo");
    for (const title of ["a", "b", "c"]) steps.add(ctx, "ENG-1", title);
    commands.note(ctx, "ENG-1", "plan", "body", "detail");
    steps.drop(ctx, "ENG-1", "2");
    db.exec(`DROP TRIGGER did_step_ai; DROP TRIGGER did_step_move;
      UPDATE step SET n = NULL;
      UPDATE step SET n = CASE title WHEN 'a' THEN 2 WHEN 'b' THEN 3 ELSE 5 END;
      UPDATE did SET n = (SELECT n FROM step WHERE id = did.row) WHERE kind = 'step';
      UPDATE did SET n = 4 WHERE kind = 'note';
      UPDATE meta SET value = '47' WHERE key = 'schema_version';`);
    const file = db.location() as string;
    db.close();
    const again = openDb(file);
    assert.deepEqual(stepKeys(again, "ENG-1"), ["1 a", "- b", "2 c"]);
    assert.deepEqual(keys(again, "ENG-1"), ["note 4"]);
    assert.deepEqual(
      all<{ n: number }>(again, "SELECT n FROM did_key WHERE ticket = 'ENG-1' ORDER BY n").map((r) => r.n),
      [1, 2, 3, 5],
    );
    const ctx2 = { ...ctx, db: again };
    commands.note(ctx2, "ENG-1", "more", "body", "detail");
    assert.deepEqual(keys(again, "ENG-1").at(-1), "note 6");
    steps.add(ctx2, "ENG-1", "d");
    assert.deepEqual(stepKeys(again, "ENG-1"), ["1 a", "- b", "2 c", "3 d"]);
    again.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
