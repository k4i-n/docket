import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { all, openDb } from "../src/db.ts";
import * as entity from "../src/entity.ts";
import { plate } from "../src/plate.ts";
import { addScript } from "../src/scripts.ts";
import { synced } from "../src/sources.ts";

const NOW = new Date("2026-12-06T01:00:00Z");
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(): commands.Ctx {
  const dir = mkdtempSync(join(tmpdir(), "docket-source-alert-"));
  dirs.push(dir);
  const db = openDb(join(dir, "docket.db"));
  const ctx = { db, config: loadConfig(db), now: NOW, files: join(dir, "files") };
  entity.run(ctx, { kind: "ticket", verb: "add", fields: { id: "FML-9", title: "Bo" } });
  addScript(ctx, "bo", "1h", ["node", "school-source.mjs", "bo", "FML-9"]);
  return ctx;
}

type Alert = { title: string; ticket_id: string | null; closed_at: string | null };

function alerts(ctx: commands.Ctx): Alert[] {
  return all<Alert>(ctx.db, "SELECT title, ticket_id, closed_at FROM item WHERE ref = 'docket:source/bo'").map((a) => ({
    ...a,
  }));
}

describe("source alerts", () => {
  test("a failing source is one open alert on the ticket its command names", () => {
    const ctx = setup();
    synced(ctx, "bo", { cursor: null, error: "timed out after 2m" });
    synced(ctx, "bo", { cursor: null, error: "exit 1" });
    assert.deepEqual(alerts(ctx), [{ title: "source bo failing: exit 1", ticket_id: "FML-9", closed_at: null }]);
    const link = entity.run(ctx, { kind: "link", verb: "list", parent: "FML-9" }).json as { items: { did: string }[] };
    assert.match(String(link.items[0]?.did), /^d#\d+$/);
    const text = plate(ctx, { level: "all" }).text;
    assert.match(text, /source bo failing: exit 1/);
    assert.doesNotMatch(text, /Also: .*source bo failing/);
  });

  test("a clean run closes it, and the next failure opens the same row again", () => {
    const ctx = setup();
    synced(ctx, "bo", { cursor: null, error: "timed out after 2m" });
    synced(ctx, "bo", { cursor: "c1", error: null });
    assert.notEqual(alerts(ctx)[0]?.closed_at, null);
    synced(ctx, "bo", { cursor: null, error: "timed out after 2m" });
    assert.deepEqual(alerts(ctx), [
      { title: "source bo failing: timed out after 2m", ticket_id: "FML-9", closed_at: null },
    ]);
  });

  test("a source that never failed makes no alert", () => {
    const ctx = setup();
    synced(ctx, "bo", { cursor: "c1", error: null });
    assert.deepEqual(alerts(ctx), []);
  });
});
