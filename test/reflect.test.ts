import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { neighbours } from "../src/reflect.ts";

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
  test("neighbours skip days with nothing and stop at today", () => {
    commands.log(ctx(), "ENG-1", "a", { kind: "decision", source: "agent", ref: null, question: null });
    now = new Date("2026-12-03T01:00:00Z");
    commands.log(ctx(), "ENG-1", "b", { kind: "decision", source: "agent", ref: null, question: null });
    assert.deepEqual(neighbours(ctx(), "2026-12-02"), { prev: "2026-12-01", next: "2026-12-03" });
    assert.deepEqual(neighbours(ctx(), "2026-12-01"), { prev: undefined, next: "2026-12-03" });
  });
});
