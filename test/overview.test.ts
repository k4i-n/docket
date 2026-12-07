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
import { cleared, type Day, firstHandled, handled, throughput, worked } from "../src/overview.ts";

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
        ["2026-12-01", { Alerts: 1 }],
      ],
    );
    event("2024-08-01 09:00", "log", "imported");
    assert.equal(firstHandled(ctx(), "2026-12-01"), "2026-11-30");
  });
});

describe("throughput", () => {
  test("in is what came to you on a day, out what of it closed, open what was left at the end of the day", () => {
    now = new Date("2026-11-30T01:00:00Z");
    items.put(
      ctx(),
      JSON.stringify({ source: "slack", kind: "message", url: "https://a.slack.com/archives/D1/p1", needs_me: true }),
    );
    items.put(ctx(), JSON.stringify({ source: "slack", kind: "message", url: "https://a.slack.com/archives/C1/p2" }));
    commands.draft(ctx(), "ENG-1", "ask", "Can we?", null, null);
    db.prepare("UPDATE item SET closed_at = '2026-11-30T03:00:00.000Z' WHERE needs_me = 1").run();
    event("2026-11-30 10:05", "step", "step 1 done: build");
    now = new Date("2026-12-01T01:00:00Z");
    const t = throughput(ctx(), "2026-11-30", "2026-12-01");
    assert.deepEqual(
      t.days.map((d) => [d.day, d.in, d.out, d.open, d.counts]),
      [
        ["2026-11-30", 2, 1, 1, { "Steps done": 1 }],
        ["2026-12-01", 0, 0, 1, {}],
      ],
    );
    assert.equal(t.start, 0);
    assert.equal(cleared(t), 50);
    assert.equal(cleared({ days: [], start: 0 }), null);
  });
});

describe("worked", () => {
  const day = (out: number, counts: Record<string, number> = {}, arrived = 0): Day => ({
    day: "2026-12-05",
    label: "Sat",
    in: arrived,
    out,
    open: 0,
    counts,
  });

  test("keeps days that handled something and today, and leaves out days with arrivals only", () => {
    assert.deepEqual(worked([day(2), day(0, {}, 3), day(0, { "Steps done": 1 }), day(0, { Sent: 0 }), day(0)]), [
      true,
      false,
      true,
      false,
      true,
    ]);
  });
});
