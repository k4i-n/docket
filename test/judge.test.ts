import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { type ItemRow, one, openDb } from "../src/db.ts";
import * as entity from "../src/entity.ts";
import * as items from "../src/items.ts";
import { syncContext } from "../src/sync.ts";

const NOW = new Date("2026-12-20T13:00:00Z");
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(): commands.Ctx {
  const dir = mkdtempSync(join(tmpdir(), "docket-judge-"));
  dirs.push(dir);
  const db = openDb(join(dir, "docket.db"));
  const ctx = { db, config: loadConfig(db), now: NOW, files: join(dir, "files") };
  entity.run(ctx, { kind: "ticket", verb: "add", fields: { id: "FAM-1", title: "School inbox → calendar" } });
  return ctx;
}

function put(ctx: commands.Ctx, fields: Record<string, unknown>): void {
  items.put(ctx, JSON.stringify({ source: "school", kind: "message", ref: "line:1", ticket: "FAM-1", ...fields }));
}

function item(ctx: commands.Ctx): ItemRow {
  return one<ItemRow>(ctx.db, "SELECT * FROM item WHERE ref = 'line:1'") as ItemRow;
}

function key(ctx: commands.Ctx): string {
  return `d#${one<{ id: number }>(ctx.db, "SELECT id FROM did WHERE kind = 'item'")?.id}`;
}

describe("items a source cannot judge", () => {
  test("are listed for the agent with their ticket and text, and leave the list once judged", () => {
    const ctx = setup();
    put(ctx, { title: "LINE · club: venue moved", body: "明日は第二体育館に集合", judge: true });
    assert.match(
      syncContext(ctx).text,
      /to judge, fetched items, each against its ticket:\n {2}d#\d+ \| FAM-1 \| LINE · club: venue moved\n {4}> 明日は第二体育館に集合/,
    );
    entity.run(ctx, { kind: "link", verb: "set", key: key(ctx), fields: { needs_me: "true" } });
    assert.deepEqual([item(ctx).needs_me, item(ctx).judge], [1, 0]);
    assert.match(syncContext(ctx).text, /to judge, fetched items, each against its ticket: none/);
  });

  test("an item that needs nobody is judged and stays closed", () => {
    const ctx = setup();
    put(ctx, { title: "LINE · club: thanks", body: "ありがとう", judge: true });
    entity.run(ctx, { kind: "link", verb: "set", key: key(ctx), fields: { needs_me: "false" } });
    assert.deepEqual([item(ctx).needs_me, item(ctx).judge], [0, 0]);
  });

  test("a reworded item is judged again; the same words are not", () => {
    const ctx = setup();
    put(ctx, { title: "notice", body: "a", judge: true });
    entity.run(ctx, { kind: "link", verb: "set", key: key(ctx), fields: { needs_me: "false" } });
    put(ctx, { title: "notice", body: "a", judge: true });
    assert.equal(item(ctx).judge, 0);
    put(ctx, { title: "notice", body: "a\n[comment] venue changed", judge: true });
    assert.equal(item(ctx).judge, 1);
  });

  test("judge goes without needs_me", () => {
    const ctx = setup();
    assert.throws(() => put(ctx, { title: "x", judge: true, needs_me: false }), /leave needs_me out/);
  });
});

test("sync lists an open step whose subject a later log entry covers, and no other", () => {
  const ctx = setup();
  const at = (minutes: number) => ({ ...ctx, now: new Date(NOW.getTime() + minutes * 60_000) });
  const add = (c: commands.Ctx, kind: "step" | "log", fields: Record<string, string>) =>
    entity.run(c, { kind, verb: "add", parent: "FAM-1", fields });
  add(ctx, "log", { text: "First article backfill planned" });
  add(at(1), "step", { title: "Check the first article backfill", date: "2026-12-20" });
  add(at(1), "step", { title: "Book the winter camp", date: "2026-12-20" });
  assert.match(syncContext(at(2)).text, /^maybe done[^\n]*: none$/m);
  add(at(2), "log", { text: "First article backfill finished, 14 published" });
  const text = syncContext(at(3)).text;
  assert.match(
    text,
    /\| FAM-1 \| \(1\/2\) Check the first article backfill\n {4}\S+ \S+ First article backfill finished/,
  );
  assert.doesNotMatch(text, /backfill planned|Book the winter camp/);
});
