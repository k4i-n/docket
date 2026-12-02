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
import { firstHandled, flow, handled, handledCount, stuck } from "../src/overview.ts";
import * as steps from "../src/steps.ts";
import * as waits from "../src/waits.ts";

let dir = "";
let db: DatabaseSync;
let now = new Date("2026-12-01T01:00:00Z");

const ctx = (): commands.Ctx => ({ db, config: loadConfig(db), now, files: join(dir, "files") });

function event(ts: string, kind: string, text: string, source = "agent"): void {
  db.prepare("INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES ('ENG-1', ?, ?, ?, ?, ?)").run(
    ts,
    kind,
    text,
    source,
    now.toISOString(),
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docket-overview-"));
  db = openDb(join(dir, "docket.db"));
  now = new Date("2026-12-01T01:00:00Z");
  commands.ticketNew(ctx(), "ENG-1", "Sessions", "inprogress");
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("handled", () => {
  test("counts work by kind per day; decisions, agent PR notes and closed PRs are not work", () => {
    event("2026-11-30 09:00", "step", "step 1 done: build");
    event("2026-11-30 10:00", "action", "done: message DM · ana: ok", "human");
    event("2026-11-30 10:05", "action", "done: review_request Fix login", "human");
    event("2026-11-30 11:00", "sync", "PR feat: x: in review → merged");
    event("2026-11-30 11:01", "pr", "acme/web#3 merged: notes");
    event("2026-11-30 11:02", "sync", "PR chore: y: in review → closed");
    event("2026-11-30 12:00", "decision", "no paid ads");
    event("2026-12-01 09:00", "action", "done: alert disk full", "human");
    const days = handled(ctx(), "2026-11-30", "2026-12-01");
    assert.deepEqual(
      days.map((d) => [d.day, d.counts]),
      [
        ["2026-11-30", { "Steps done": 1, Reply: 1, Review: 1, PRs: 1 }],
        ["2026-12-01", { "Fix now": 1 }],
      ],
    );
    assert.equal(handledCount(ctx(), "2026-11-30", "2026-11-30"), 4);
    event("2024-08-01 09:00", "log", "imported");
    assert.equal(firstHandled(ctx(), "2026-12-01"), "2026-11-30");
  });
});

describe("in and out", () => {
  test("in is what came to the plate on a day, out what was handled of it", () => {
    now = new Date("2026-11-30T01:00:00Z");
    items.put(
      ctx(),
      JSON.stringify({ source: "slack", kind: "message", url: "https://a.slack.com/archives/D1/p1", needs_me: true }),
    );
    items.put(ctx(), JSON.stringify({ source: "slack", kind: "message", url: "https://a.slack.com/archives/C1/p2" }));
    commands.draft(ctx(), "ENG-1", "ask", "Can we?", null, null);
    event("2026-11-30 10:00", "action", "done: message DM · ana: ok", "human");
    event("2026-11-30 10:05", "step", "step 1 done: build");
    now = new Date("2026-12-01T01:00:00Z");
    assert.deepEqual(
      flow(ctx(), "2026-11-30", "2026-12-01").map((d) => [d.day, d.in, d.out]),
      [
        ["2026-11-30", 2, 1],
        ["2026-12-01", 0, 0],
      ],
    );
  });
});

describe("stuck", () => {
  test("old unsent drafts, long Doing steps, waits past their ping and quiet in-progress tickets", () => {
    now = new Date("2026-11-20T01:00:00Z");
    commands.draft(ctx(), "ENG-1", "old ask", "Can we?", null, null);
    steps.add(ctx(), "ENG-1", "build");
    steps.start(ctx(), "ENG-1", "1");
    waits.wait(ctx(), "ENG-1", "Mai", "https://a.slack.com/archives/C1/p3", "1h");
    db.prepare("UPDATE event SET ts = '2026-11-20 10:00'").run();
    db.prepare("UPDATE ticket SET updated_at = '2026-11-20T01:00:00.000Z'").run();
    now = new Date("2026-12-01T01:00:00Z");
    commands.ticketNew(ctx(), "ENG-2", "Fresh", "inprogress");
    assert.deepEqual(
      stuck(ctx()).map((s) => [s.label, s.n, s.names, s.href]),
      [
        ["Drafts unsent over 1 day", 1, ["old ask"], "/t/ENG-1"],
        ["Doing over 3 days", 1, ["ENG-1#1 build"], "/t/ENG-1"],
        ["Waits past their ping", 1, ["Mai (ENG-1)"], "/t/ENG-1"],
        ["In progress, quiet 7 days", 1, ["ENG-1 Sessions"], "/t/ENG-1"],
      ],
    );
  });
});
