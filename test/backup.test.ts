import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { backup, backupDir, checkRestorable, filesOf, listBackups, replaceDb } from "../src/backup.ts";
import { all, openDb, opensAs, SCHEMA_VERSION } from "../src/db.ts";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docket-backup-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("the backup folder defaults to backups/ next to the database and expands ~", () => {
  assert.equal(backupDir("", "/data/docket.db"), "/data/backups");
  assert.equal(backupDir("~/Backups/docket", "/data/docket.db"), join(homedir(), "Backups/docket"));
  assert.equal(backupDir("/mnt/b", "/data/docket.db"), "/mnt/b");
});

test("a backup is a private copy named by time, and only the newest are kept", () => {
  const db = openDb(join(dir, "docket.db"));
  const folder = join(dir, "backups");
  for (let i = 0; i < 4; i++) backup(db, folder, join(dir, "files"), new Date(Date.UTC(2026, 7, 6, 9, 0, i)), 3);
  db.close();
  assert.deepEqual(
    listBackups(folder).map((b) => b.name),
    ["docket-20260806-090003.db", "docket-20260806-090002.db", "docket-20260806-090001.db"],
  );
  assert.equal(statSync(join(folder, "docket-20260806-090003.db")).mode & 0o777, 0o600);
  assert.equal(checkRestorable(folder, "docket-20260806-090003.db"), join(folder, "docket-20260806-090003.db"));
});

test("a backup keeps the files as they were, and restore brings them back", () => {
  const dbPath = join(dir, "docket.db");
  const files = join(dir, "files");
  mkdirSync(join(files, "ENG-1", "sub"), { recursive: true });
  writeFileSync(join(files, "ENG-1", "sub", "plan.md"), "first");
  const db = openDb(dbPath);
  const made = backup(db, join(dir, "backups"), files, new Date(Date.UTC(2026, 7, 6)), 3);
  db.close();
  writeFileSync(join(files, "ENG-1", "sub", "plan.md"), "second");
  assert.equal(readFileSync(join(filesOf(made.path), "ENG-1", "sub", "plan.md"), "utf8"), "first");
  replaceDb(dbPath, files, made.path);
  assert.equal(readFileSync(join(files, "ENG-1", "sub", "plan.md"), "utf8"), "first");
});

test("a backup from an older schema opens through the upgrades, a newer or unknown one does not", () => {
  assert.equal(opensAs(SCHEMA_VERSION), true);
  assert.equal(opensAs("2"), true);
  assert.equal(opensAs("1"), false);
  assert.equal(opensAs("99"), false);
  assert.equal(opensAs(undefined), false);
});

test("only a backup by name with a schema this docket opens can be restored", () => {
  assert.throws(() => checkRestorable(dir, "../docket.db"), /not a backup name/);
  assert.throws(() => checkRestorable(dir, "docket-20260806-090000.db"), /no backup/);
  writeFileSync(join(dir, "docket-20260806-090000.db"), "");
  assert.throws(() => checkRestorable(dir, "docket-20260806-090000.db"), /schema v\?/);
});

test("a backup copies the files folder beside it, pruning drops both, and restore puts the files back", () => {
  const dbFile = join(dir, "docket.db");
  const files = join(dir, "files");
  const db = openDb(dbFile);
  const folder = join(dir, "backups");
  backup(db, folder, files, new Date(Date.UTC(2026, 7, 6, 9, 0, 0)), 2);
  mkdirSync(join(files, "ENG-1"), { recursive: true });
  writeFileSync(join(files, "ENG-1", "plan.md"), "v1");
  const kept = backup(db, folder, files, new Date(Date.UTC(2026, 7, 6, 9, 0, 1)), 2);
  backup(db, folder, files, new Date(Date.UTC(2026, 7, 6, 9, 0, 2)), 2);
  db.close();
  assert.deepEqual(readdirSync(folder).sort(), [
    "docket-20260806-090001.db",
    "docket-20260806-090001.files",
    "docket-20260806-090002.db",
    "docket-20260806-090002.files",
  ]);
  assert.equal(readFileSync(join(filesOf(kept.path), "ENG-1", "plan.md"), "utf8"), "v1");

  writeFileSync(join(files, "ENG-1", "plan.md"), "v2");
  writeFileSync(join(files, "ENG-1", "later.md"), "new");
  replaceDb(dbFile, files, kept.path);
  assert.deepEqual(readdirSync(join(files, "ENG-1")), ["plan.md"]);
  assert.equal(readFileSync(join(files, "ENG-1", "plan.md"), "utf8"), "v1");

  const old = join(folder, "docket-20260805-090000.db");
  writeFileSync(old, readFileSync(kept.path));
  replaceDb(dbFile, files, old);
  assert.equal(readFileSync(join(files, "ENG-1", "plan.md"), "utf8"), "v1");
});

test("a backup that fails leaves nothing behind, and the next one clears what a crash left", () => {
  const db = openDb(join(dir, "docket.db"));
  const files = join(dir, "files");
  const folder = join(dir, "backups");
  mkdirSync(join(files, "ENG-1"), { recursive: true });
  const locked = join(files, "ENG-1", "locked.md");
  writeFileSync(locked, "x");
  chmodSync(locked, 0o000);
  assert.throws(() => backup(db, folder, files, new Date(Date.UTC(2026, 7, 6)), 3));
  assert.deepEqual(readdirSync(folder), []);
  chmodSync(locked, 0o600);
  mkdirSync(join(folder, "docket-20260805-000000.files.partial"));
  backup(db, folder, files, new Date(Date.UTC(2026, 7, 6)), 3);
  assert.deepEqual(readdirSync(folder).sort(), ["docket-20260806-000000.db", "docket-20260806-000000.files"]);
  db.close();
});

test("what the human typed stays out of backups, and only the owner can read the database", () => {
  const path = join(dir, "docket.db");
  writeFileSync(path, "", { mode: 0o644 });
  const db = openDb(path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  db.exec("INSERT INTO said(session, at, text) VALUES ('s1', '2026-08-06T00:00:00.000Z', 'hunter2-secret')");
  const made = backup(db, join(dir, "backups"), join(dir, "files"), new Date(Date.UTC(2026, 7, 6)), 3);
  assert.equal(readFileSync(made.path).includes("hunter2-secret"), false);
  assert.equal(all(db, "SELECT * FROM said").length, 1);
  db.close();
});
