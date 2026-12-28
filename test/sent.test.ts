import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type * as commands from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { all, type DraftRow, one, openDb } from "../src/db.ts";
import * as entity from "../src/entity.ts";
import * as items from "../src/items.ts";
import { judgeSent } from "../src/sent.ts";
import { syncContext } from "../src/sync.ts";

const NOW = new Date("2026-12-06T01:00:00Z");
const HOST = "https://acme.slack.com/archives";
const ASK = `${HOST}/C1/p1796518000000100`;
const THREAD = "1796518000.000100";
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(): commands.Ctx {
  const dir = mkdtempSync(join(tmpdir(), "docket-sent-"));
  dirs.push(dir);
  const db = openDb(join(dir, "docket.db"));
  const ctx = { db, config: loadConfig(db), now: NOW, files: join(dir, "files") };
  entity.run(ctx, { kind: "ticket", verb: "add", fields: { id: "ENG-1", title: "Sessions" } });
  items.put(
    ctx,
    JSON.stringify({ source: "slack", kind: "message", url: ASK, title: "#eng · ana: can we cap it?", needs_me: true }),
  );
  entity.run(ctx, { kind: "link", verb: "set", key: ASK, fields: { parent: "ENG-1" } });
  return ctx;
}

function sent(ctx: commands.Ctx, p: string, text: string, thread: string | null = THREAD): string {
  const url = `${HOST}/C1/p${p}${thread === null ? "" : `?thread_ts=${thread}`}`;
  items.put(
    ctx,
    JSON.stringify({ source: "slack", kind: "message", url, title: `#eng · me: ${text}`, body: text, state: "sent" }),
  );
  return url;
}

function draft(ctx: commands.Ctx, label: string, text: string, state: "open" | "sent"): void {
  entity.run(ctx, { kind: "draft", verb: "add", parent: "ENG-1", fields: { label, text, link: ASK, channel: "#eng" } });
  if (state === "sent")
    entity.run(ctx, { kind: "draft", verb: "set", key: `ENG-1#${nextKey(ctx) - 1}`, fields: { state } });
}

function nextKey(ctx: commands.Ctx): number {
  return (one<{ n: number }>(ctx.db, "SELECT max(n) AS n FROM did WHERE ticket = 'ENG-1'")?.n ?? 0) + 1;
}

function row(ctx: commands.Ctx, label: string): DraftRow {
  return one<DraftRow>(ctx.db, "SELECT * FROM draft WHERE label = ?", label) as DraftRow;
}

function openSent(ctx: commands.Ctx): string[] {
  return all<{ url: string }>(ctx.db, "SELECT url FROM item WHERE state = 'sent' AND closed_at IS NULL").map(
    (r) => r.url,
  );
}

describe("judgeSent", () => {
  test("a reply in the draft's thread with the draft's words fills a sent draft's wording", () => {
    const ctx = setup();
    draft(ctx, "cap", "Yes, we can cap exports at 10 a minute per account.", "sent");
    const url = sent(ctx, "1796518980000100", "Yes, we can cap exports at 10 a minute per account!");
    assert.deepEqual(judgeSent(ctx), { filled: 1, proposed: 0, logged: 0, closed: 0 });
    assert.equal(row(ctx, "cap").sent_ref, url);
    assert.equal(row(ctx, "cap").sent_text, "Yes, we can cap exports at 10 a minute per account!");
    assert.deepEqual(openSent(ctx), []);
  });

  test("a reply in the thread with other words stays for a person to judge", () => {
    const ctx = setup();
    draft(ctx, "cap", "Yes, we can cap exports at 10 a minute per account.", "sent");
    const url = sent(ctx, "1796518980000100", "Thanks, I will send the numbers in a new thread tomorrow.");
    assert.deepEqual(judgeSent(ctx), { filled: 0, proposed: 0, logged: 0, closed: 0 });
    assert.equal(row(ctx, "cap").sent_text, null);
    assert.deepEqual(openSent(ctx), [url]);
    assert.match(syncContext(ctx).text, /new thread tomorrow\. \| https:\S+\n {4}> Thanks, I will send the numbers/);
  });

  test("setting a message to judge done takes it off the list", () => {
    const ctx = setup();
    draft(ctx, "cap", "Yes, we can cap exports at 10 a minute per account.", "sent");
    const url = sent(ctx, "1796518980000100", "Thanks, I will send the numbers in a new thread tomorrow.");
    entity.run(ctx, { kind: "link", verb: "set", key: url, fields: { state: "done" } });
    assert.match(syncContext(ctx).text, /to judge, the user's sent messages: none/);
  });

  test("an unsent draft gets a proposed match, never a send", () => {
    const ctx = setup();
    draft(ctx, "cap", "Yes, we can cap exports at 10 a minute per account.", "open");
    const url = sent(ctx, "1796518980000100", "Yes, we can cap exports at 10 a minute per account.");
    assert.equal(judgeSent(ctx).proposed, 1);
    assert.equal(row(ctx, "cap").status, "draft");
    assert.equal(row(ctx, "cap").match_ref, url);
  });

  test("a message in a ticket's thread is logged there; chatter and unknown threads close", () => {
    const ctx = setup();
    sent(ctx, "1796518980000100", "The export cap goes live with the next release on Monday.");
    sent(ctx, "1796518990000100", "thanks");
    sent(ctx, "1796519000000100", "Lunch at noon, anyone?", null);
    assert.deepEqual(judgeSent(ctx), { filled: 0, proposed: 0, logged: 1, closed: 2 });
    const logged = all<{ text: string; kind: string }>(ctx.db, "SELECT text, kind FROM event WHERE kind = 'slack'").map(
      (e) => ({ ...e }),
    );
    assert.deepEqual(logged, [
      { text: "#eng: The export cap goes live with the next release on Monday.", kind: "slack" },
    ]);
    assert.deepEqual(openSent(ctx), []);
  });
});
