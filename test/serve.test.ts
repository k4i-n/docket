import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { Io } from "../src/cli.ts";
import { type Server, serve } from "../src/serve.ts";
import { saveTeam } from "../src/slackteam.ts";
import { run } from "./legacy.ts";
import {
  didOf,
  draftsText,
  drawerBody,
  eventsText,
  itemsText,
  keyRow,
  listBody,
  needRows,
  rightPane,
  seed,
  verbRows,
  waitsText,
} from "./support.ts";

let dir = "";
let dbFile = "";
let server: Server;

async function docket(argv: string[], stdin = ""): Promise<string> {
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
    now: () => new Date(),
  };
  assert.equal(await run(argv, io), 0, `docket ${argv.join(" ")} failed: ${err}`);
  return out;
}

const itemsOf = (...flags: string[]) => itemsText(dbFile, new Date(), flags);
const did = (row: string) => didOf(dbFile, row);
const draftsOf = (owner?: string) => draftsText(dbFile, owner);
const eventsOf = (ticket: string, ...flags: string[]) => eventsText(dbFile, ticket, flags);

function stepN(ticket: string, k: number): number {
  return query<{ n: number }>("SELECT n FROM step WHERE ticket_id = ? ORDER BY id LIMIT 1 OFFSET ?", ticket, k - 1)[0]
    ?.n as number;
}

function query<T>(sql: string, ...args: (string | number)[]): T[] {
  const db = new DatabaseSync(dbFile);
  try {
    return db
      .prepare(sql)
      .all(...args)
      .map((row) => ({ ...row })) as unknown as T[];
  } finally {
    db.close();
  }
}

function call(method: string, path: string, body?: unknown, token = server.token): Promise<Response> {
  const init: RequestInit = { method, headers: { authorization: `Bearer ${token}` } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return fetch(`${server.url}/api/v1${path}`, init);
}

function setConfigKey(key: string, value: string): Promise<Response> {
  return call("PUT", `/config/${key}`, { value: JSON.parse(value) });
}

function rawGet(path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${server.url}${path}`, { headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

async function openFolds(html: string): Promise<string> {
  let out = html;
  for (let m = nextFold(out); m !== null; m = nextFold(out)) {
    const [whole, more = "", summary = ""] = m;
    const body = await (await fetch(`${server.url}${more.replaceAll("&amp;", "&")}`)).text();
    out = out.replace(whole, () => `>${summary}${body}</details>`);
  }
  return out;
}

function nextFold(html: string): RegExpExecArray | null {
  return / data-more="([^"]+)">(<summary(?:(?!<\/summary>)[\s\S])*<\/summary>)<\/details>/.exec(html);
}

async function wholePage(url: string): Promise<string> {
  return openFolds(await (await fetch(url)).text());
}

async function waitFor<T>(check: () => Promise<T | undefined>, ms = 3000): Promise<T> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
}

function tabCounts(html: string, group: string): Record<string, number> {
  const bar = new RegExp(`data-tabs="${group}">[\\s\\S]*?</span>`).exec(html)?.[0] ?? "";
  return Object.fromEntries(
    [...bar.matchAll(/data-tab="([a-z]+)" aria-selected="[a-z]+"(?: disabled)?>[^<]+<b>(\d+)<\/b>/g)].map((m) => [
      m[1],
      Number(m[2]),
    ]),
  );
}

type SyncState = { status: string; at: string | null; detail: string | null };

async function syncState(): Promise<SyncState> {
  return (await (await call("GET", "/sync")).json()) as SyncState;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "docket-serve-"));
  dbFile = join(dir, "docket.db");
  server = await serve({ dbPath: dbFile, port: 0, now: () => new Date(), env: process.env, fetchers: [] });
  await docket(["config", "trackerHosts", '["tracker.example.com"]']);
  seed(dbFile, new Date());
});

afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function askGate(): Promise<void> {
  await docket(["set", "ENG-42", "gate", "Merge #101?"]);
}

describe("serve", () => {
  test("only a gate that is a question asks and counts; a rule shows on the ticket", async () => {
    const home = async () => {
      const html = await (await fetch(`${server.url}/?part=1`)).text();
      return { html, needs: Number(/data-needs-count="(\d+)"/.exec(html)?.[1]) };
    };
    const rules = await home();
    assert.doesNotMatch(rules.html, /data-key="l-gate-ENG-42"/);

    await docket(["set", "ENG-42", "gate", "Khai go per deploy"]);
    const one = await home();
    assert.doesNotMatch(one.html, /data-key="l-gate-ENG-42"/);
    assert.equal(one.needs, rules.needs);
    const page = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(page, /<dt>Rule<\/dt><dd class="md"><p>Khai go per deploy<\/p><\/dd>/);
    assert.doesNotMatch(page, /<dt>Decide<\/dt>|chip tone-amber">decide|<dt>PRs<\/dt>/);

    await docket(["set", "ENG-42", "gate", "Merge #1648?"]);
    const asked = await home();
    assert.match(
      verbRows(asked.html, "Approve"),
      /data-key="l-gate-ENG-42"[\s\S]*?data-act="gate" data-ticket="ENG-42" data-answer="yes"/,
    );
    assert.equal(asked.needs, rules.needs + 1);
  });

  test("index and ticket pages render from the DB; a part request returns the body only", async () => {
    const index = await fetch(`${server.url}/`);
    assert.equal(index.status, 200);
    const html = await index.text();
    assert.match(html, /^<!doctype html>/);
    assert.match(
      html,
      /<\/header>\n<main class="split" style="--list: 30%" data-needs-count="\d+" data-tab="inbox" data-ticket="ENG-42">\n<section class="pane pane-list" aria-label="List">[\s\S]*?<nav class="home-tabs" role="tablist">[\s\S]*?<div class="list-body"[^>]*><div class="stack" role="tablist" data-tabs="inbox">[\s\S]*?<\/div><ul class="rows needs-list plate-list">[\s\S]*?<\/section>\n<div class="splitter" role="separator"[^>]*aria-valuenow="30"[^>]*data-splitter><\/div>\n<section class="pane pane-ticket" aria-label="Ticket" data-keep-scroll data-key="pane-ENG-42">[\s\S]*?<article class="tpane" data-ticket="ENG-42">/,
    );
    assert.match(
      await (await fetch(`${server.url}/?tab=tickets`)).text(),
      /href="\/t\/ENG-42" title="ENG-42">ENG-42<\/a><span class="t-title">Sync login sessions across devices/,
    );
    assert.match(index.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.match(html, /<script src="\/app.js" defer><\/script>/);
    assert.match(html, /<div class="news" aria-live="polite" hidden><\/div>/);
    assert.equal((await fetch(`${server.url}/app.js`)).headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.match(await (await fetch(`${server.url}/app.css`)).text(), /--accent/);

    const part = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(part, /<!doctype|<script/);

    const ticket = await (await fetch(`${server.url}/t/ENG-42`)).text();
    assert.match(ticket, /<h1>Sync login sessions across devices<\/h1>/);
    assert.match(ticket, /<main class="single"><article class="tpane" data-ticket="ENG-42">/);
    assert.match(ticket, /data-fold="Log"[\s\S]*?drafted the schema/);
    assert.match(ticket, /<dt>Rule<\/dt><dd class="md"><p>waiting on design review<\/p><\/dd>/);
    assert.equal((await fetch(`${server.url}/t/NOPE-1`)).status, 404);
  });

  test("a ticket page lists answers under Answers, newest open, and only when there is one", async () => {
    assert.doesNotMatch(await (await fetch(`${server.url}/t/ENG-42?part=1`)).text(), /class="notes answers"/);
    await docket(["log", "ENG-42", "Yes, on 11/13.", "--kind", "answer", "--question", "Did GC ask before round 1?"]);
    await docket(["log", "ENG-42", "**No**, docs only.", "--kind", "answer", "--question", "Does the merge redeploy?"]);
    const page = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(
      page,
      /class="notes answers"><div class="sec-head">[\s\S]*?<span class="count">2<\/span>[\s\S]*?<li class="need tone-grey open" data-key="answer-\d+"[^>]*>[\s\S]*?<span class="need-title">Does the merge redeploy\?<\/span>[\s\S]*?<span class="st-long">answered [^<]+<\/span>[\s\S]*?<button type="button" class="ic ic-copy" title="Copy" aria-label="Copy" data-copy="\*\*No\*\*, docs only." data-hotkey="t">[\s\S]*?<div class="n-body md"><p><strong>No<\/strong>, docs only.<\/p><\/div>[\s\S]*?<li class="need tone-grey" data-key="answer-\d+"[^>]*>[\s\S]*?Did GC ask before round 1\?/,
    );
    assert.match(
      page,
      /<span class="e-text">Does the merge redeploy\? → <strong>No<\/strong>, docs only.<\/span><button type="button" class="ic ic-copy"[^>]*data-copy="Does the merge redeploy\? → \*\*No\*\*, docs only."/,
    );
  });

  test("needs you ranks by kind, drops done rows from the plate, and answers gates", async () => {
    await askGate();
    const lines = [
      {
        source: "github",
        kind: "review_request",
        url: "https://github.com/acme/web/pull/9",
        title: "Retry webhook",
        needs_me: true,
      },
      { source: "grafana", kind: "alert", ref: "alert-1", title: "API 5xx", needs_me: true },
    ];
    await docket(["item", "put", "--stdin"], lines.map((l) => JSON.stringify(l)).join("\n"));
    const keys = (html: string) =>
      [...listBody(html).matchAll(/data-key="l-(item-\d+|wait-\d+|gate-[^"]+)"/g)].map((m) => m[1]);
    const verbs = (html: string) =>
      needRows(listBody(html)).map((r) => /<span class="verb verb-inline">([^<]+)<\/span>/.exec(r)?.[1]);
    const before = await (await fetch(`${server.url}/?part=1`)).text();
    assert.deepEqual(verbs(before).slice(0, 2), ["Alert", "Review"]);
    assert.doesNotMatch(before, /class="stat /);
    assert.match(before, /data-needs-count="4"/);
    const id = /data-act="item-done" data-id="(\d+)"/.exec(listBody(before))?.[1] ?? "";
    await call("POST", `/items/${id}/close`, {});
    const after = await (await fetch(`${server.url}/?part=1`)).text();
    assert.deepEqual(
      keys(after),
      keys(before).filter((k) => k !== `item-${id}`),
    );
    assert.match(after, /data-needs-count="3"/);
    const asked = did("gate ENG-42");
    await docket(["set", "ENG-42", "gate", "Merge #101 now?"]);
    const stale = await call("POST", "/tickets/ENG-42/gate", { answer: "yes", did: asked });
    assert.equal(stale.status, 400);
    assert.match(
      ((await stale.json()) as { error: string }).error,
      new RegExp(`^${asked} was replaced: ENG-42 now asks ${did("gate ENG-42")} Merge #101 now\\?$`),
    );
    assert.equal((await call("POST", "/tickets/ENG-42/gate", { answer: "yes", did: did("gate ENG-42") })).status, 200);
    const answered = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(answered, /data-key="l-gate-ENG-42"/);
    assert.match(answered, /data-needs-count="2"/);
    assert.equal((await call("POST", "/tickets/ENG-42/gate/reopen", {})).status, 200);
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), /data-key="l-gate-ENG-42"/);
  });

  test("PRs lists every open PR with its status in its lane; only ones to ship or fix count as needing you", async () => {
    const counts = (html: string) => ({
      needs: Number(/data-needs-count="(\d+)"/.exec(html)?.[1]),
      prs: Number(/data-home-tab="prs" href="[^"]*">PRs <b>(\d+)<\/b>/.exec(html)?.[1]),
    });
    const before = counts(await (await fetch(`${server.url}/?tab=prs&part=1`)).text());
    const pr = (n: number, state: string | null, needs_me: boolean) =>
      JSON.stringify({
        source: "github",
        kind: "pr",
        url: `https://github.com/acme/web/pull/${n}`,
        title: `pr ${n}`,
        state,
        needs_me,
      });
    await docket(
      ["item", "put", "--stdin"],
      [
        pr(301, "draft", false),
        pr(302, "in review", false),
        pr(303, "commented", false),
        pr(304, "changes requested", true),
        pr(305, "approved", true),
        pr(306, "merged", false),
        pr(307, null, false),
      ].join("\n"),
    );
    const html = await (await fetch(`${server.url}/?tab=prs&part=1`)).text();
    assert.match(html, /<main class="split"[^>]* data-tab="prs"/);
    const card = listBody(html);
    const row = (n: number) =>
      new RegExp(
        `<li data-open="/\\?tab=prs&amp;item=\\d+" class="need tone-([a-z]+)"[^>]*>\\s*<button type="button" class="n-caret"[^>]*>(?:(?!</button>)[\\s\\S])*</button>\\s*<span class="need-main"><span class="need-line"><span class="verb verb-inline">([^<]+)</span><a[^>]*>pr ${n}<`,
      )
        .exec(card)
        ?.slice(1, 3);
    assert.deepEqual(row(301), ["grey", "Draft"]);
    assert.deepEqual(row(302), ["blue", "In review"]);
    assert.deepEqual(row(303), ["teal", "Comments"]);
    assert.deepEqual(row(304), ["orange", "Fix PR"]);
    assert.deepEqual(row(305), ["green", "Approved"]);
    assert.deepEqual(row(307), ["grey", "Linked"]);
    assert.doesNotMatch(card, />pr 306</);
    assert.deepEqual(counts(html), { needs: before.needs + 3, prs: before.prs + 6 });
    const needing = listBody(await (await fetch(`${server.url}/?part=1`)).text());
    assert.deepEqual(
      [...needing.matchAll(/>pr (\d+)</g)].map((m) => Number(m[1])),
      [305, 303, 304],
    );
    const lane = (label: string) => card.split('data-group="').find((c) => c.startsWith(`prs:${label}"`)) ?? "";
    const lanes = [...card.matchAll(/data-group="prs:([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(lanes, ["Ship", "Fix", "Waiting on review"]);
    const named = (html: string) => [...html.matchAll(/>pr (\d+)</g)].map((m) => Number(m[1])).sort();
    assert.deepEqual(named(lane("Ship")), [305]);
    assert.match(lane("Ship"), /<span class="count">1<\/span>/);
    assert.deepEqual(named(lane("Fix")), [303, 304]);
    assert.deepEqual(named(lane("Waiting on review")), [301, 302, 307]);
  });

  test("PRs lists the newest PR first", async () => {
    const pr = (n: number) =>
      JSON.stringify({
        source: "github",
        kind: "pr",
        url: `https://github.com/acme/web/pull/${n}`,
        title: `pr ${n}`,
        state: "in review",
      });
    await docket(["item", "put", "--stdin"], pr(401));
    const db = new DatabaseSync(dbFile);
    db.prepare("UPDATE item SET first_seen = '2026-01-01T00:00:00.000Z' WHERE url LIKE '%/pull/401'").run();
    db.close();
    await docket(["item", "put", "--stdin"], pr(402));
    const card = listBody(await (await fetch(`${server.url}/?tab=prs&part=1`)).text());
    assert.ok(card.indexOf(">pr 402<") > 0);
    assert.ok(card.indexOf(">pr 402<") < card.indexOf(">pr 401<"));
  });

  test("a handled PR that is still open stays in its PRs lane and on its ticket, dimmed and not needing you", async () => {
    const url = "https://github.com/acme/web/pull/551";
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "pr", url, title: "pr 551", state: "approved", needs_me: true }),
    );
    await docket(["attach", url, "ENG-7"]);
    await docket(["done", `item ${url}`]);
    const card = listBody(await (await fetch(`${server.url}/?tab=prs&part=1`)).text());
    const ship = card.split('data-group="').find((c) => c.startsWith('prs:Ship"')) ?? "";
    assert.match(ship, /<li[^>]* class="need tone-green is-dim is-done"[^>]*>[\s\S]*?>pr 551</);
    assert.doesNotMatch(listBody(await (await fetch(`${server.url}/?part=1`)).text()), />pr 551</);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    const items = /<section class="items-sec">[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
    const [open = ""] = items.split('<details class="handled"');
    assert.match(open, /class="need tone-green is-dim is-done"[^>]*>[\s\S]*?>pr 551</);
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "pr", url, title: "pr 551", state: "merged" }),
    );
    assert.doesNotMatch(listBody(await (await fetch(`${server.url}/?tab=prs&part=1`)).text()), />pr 551</);
    const linked = "https://github.com/acme/web/pull/552";
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "pr", url: linked, title: "pr 552" }),
    );
    assert.match(listBody(await (await fetch(`${server.url}/?tab=prs&part=1`)).text()), />pr 552</);
    await docket(["done", `item ${linked}`]);
    assert.doesNotMatch(listBody(await (await fetch(`${server.url}/?tab=prs&part=1`)).text()), />pr 552</);
  });

  test("a ticket page opens Steps on what is still open and folds handled items and waits", async () => {
    await docket(["step", "add", "ENG-7", "measure"]);
    await docket(["step", "add", "ENG-7", "fix"]);
    await docket(["done", did("ENG-7#1")]);
    await docket(["wait", "ENG-7", "ana", "https://acme.slack.com/archives/C1/p1"]);
    await docket(["wait", "ENG-7", "bo", "https://acme.slack.com/archives/C1/p2"]);
    await docket(["done", did("wait 2")]);
    await docket(
      ["item", "put", "--stdin"],
      ["https://github.com/acme/web/pull/71", "https://github.com/acme/web/pull/72"]
        .map((url) => JSON.stringify({ source: "github", kind: "issue", url, title: url.slice(-2), state: "open" }))
        .join("\n"),
    );
    for (const ref of ["https://github.com/acme/web/pull/71", "https://github.com/acme/web/pull/72"])
      await docket(["attach", ref, "ENG-7"]);
    await docket(["done", "item https://github.com/acme/web/pull/72"]);
    const page = await wholePage(`${server.url}/t/ENG-7?part=1`);
    const steps = tabCounts(page, "steps");
    assert.equal((steps.all ?? 0) - (steps.open ?? 0), 1);
    assert.match(
      page,
      /<li class="need tone-grey done" data-key="s-\d+" data-tab-panel="all" hidden[^>]*>\s*<span class="check" data-n="\d+"><\/span>[\s\S]*?<span class="need-title">measure/,
    );
    const items = /<section class="items-sec">[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
    const [open = "", handled = ""] = items.split('<details class="handled"');
    assert.match(handled, /^ data-key="handled-ENG-7"><summary>2 handled<\/summary>/);
    assert.match(open, /<span class="count">2<\/span>/);
    assert.match(open, /data-key="wait-\d+"[\s\S]*?>ana</);
    assert.doesNotMatch(open, />bo<|>72</);
    assert.match(handled, /data-key="wait-\d+"[\s\S]*?>bo</);
    const opened = keyRow(open, `item-${/data-key="item-(\d+)"[^>]*>(?:(?!<\/li>)[\s\S])*?>71</.exec(open)?.[1]}`);
    assert.match(opened, /data-act="item-done" data-id="\d+"/);
    assert.match(opened, /data-act="item-snooze" data-id="\d+" data-for="tomorrow"/);
    assert.match(opened, /data-act="item-detach" data-id="\d+" data-ticket="ENG-7"/);
    const closed = needRows(handled).find((r) => r.includes(">72<")) ?? "";
    assert.match(closed, /<li class="need [^"]*is-done[^"]*" data-key="item-\d+"/);
    assert.match(closed, /data-act="item-reopen"/);
    assert.match(page, /<section class="timeline">[\s\S]*?data-fold="Log"[\s\S]*?<ul class="rows events">/);
    assert.doesNotMatch(page, /data-key="timeline-(work|all)"|data-tabs="(waits|items|timeline)"/);
  });

  test("every needs row has the same three controls, Later folds into ⋯, and a pinned row moves to the top", async () => {
    await askGate();
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "grafana", kind: "alert", ref: "alert-1", needs_me: true }),
    );
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const rows = needRows(listBody(html));
    assert.ok(rows.length >= 3);
    for (const row of rows) {
      assert.match(
        row,
        /<span class="rail">(?:<button[^>]*class="ic ic-(ok|undo)"[^>]*>[\s\S]*?<\/button>|<span class="ic ic-ok" aria-hidden="true"><\/span>)(?:<button type="button" class="ic ic-copy"[^>]*>[\s\S]*?<\/button>|<span class="ic ic-copy" aria-hidden="true"><\/span>)<details class="menu"[^>]*><summary class="ic ic-more"/,
      );
      assert.match(row, /data-act="pin"/);
    }
    const gate = rows.find((r) => r.includes('data-act="gate"')) ?? "";
    assert.match(gate, /<span class="ic ic-ok" aria-hidden="true"><\/span>/);
    const alert = rows.find((r) => r.includes("item-snooze")) ?? "";
    assert.match(
      alert,
      /<details class="submenu"><summary><svg[^>]*>[\s\S]*?<\/svg><span>Later<\/span><\/summary><div class="submenu-items"><button type="button" data-act="item-snooze"[^>]*data-for="1h">/,
    );
    assert.match(alert, /data-act="item-snooze"[^>]*data-for="tomorrow">/);
    assert.doesNotMatch(alert, /data-hotkey="s"/);
    const keyOf = (row: string | undefined) => /data-key="l-([^"]+)"/.exec(row ?? "")?.[1] ?? "";
    const last = keyOf(rows.at(-1));
    assert.notEqual(keyOf(rows[0]), last);
    assert.equal((await call("PUT", `/pins/${encodeURIComponent(last)}`, { on: true })).status, 200);
    const pinned = await (await fetch(`${server.url}/?part=1`)).text();
    const first = needRows(listBody(pinned))[0] ?? "";
    assert.equal(keyOf(first), last);
    assert.match(first, /^<li data-open="[^"]*" class="need [^"]*\bpinned\b/);
    assert.match(pinned, new RegExp(`data-act="pin" data-row="${last}" data-on="0"`));
    assert.equal((await call("PUT", "/pins/ticket-1", { on: true })).status, 400);
  });

  test("settings show the database and save config through the same checks as the CLI", async () => {
    const html = drawerBody(await (await fetch(`${server.url}/settings`)).text());
    assert.ok(html.includes(dbFile));
    assert.match(html, /Schema<\/span><div class="set-control">v\d+/);
    const titles = [...html.matchAll(/<h2><button type="button" class="fold" data-fold="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(titles, ["Sources", "Agent", "Away", "Database", "Behavior", "Keyboard"]);
    assert.equal(html.match(/<div class="col">/g)?.length, 1);
    assert.equal((await setConfigKey("openLinearIn", '"app"')).status, 200);
    const command = await setConfigKey("syncCommand", '["sh","-c","touch /tmp/x"]');
    assert.equal(command.status, 400);
    assert.equal((await setConfigKey("judgeCommand", '["sh","-c","touch /tmp/x"]')).status, 400);
    assert.doesNotMatch(html, /data-config-input="syncCommand"/);
    const bad = await setConfigKey("theme", '"pink"');
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /theme must be one of/);
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "linear", kind: "issue", url: "https://linear.app/acme/issue/ENG-7", needs_me: true }),
    );
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), /href="linear:\/\/acme\/issue\/ENG-7"/);
  });

  test("ongoing ticket rows can be dragged within their folder, and a drop is a human action the plate reports", async () => {
    await docket(["ticket-new", "ENG-8", "Second todo", "--dir", "todo"]);
    await docket(["set", "ENG-42", "dir", "done"]);
    const html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.match(
      html,
      /data-key="t-ENG-7" data-id="ENG-7" data-href="\/t\/ENG-7" data-open="\/\?tab=tickets&amp;t=ENG-7" draggable="true" data-dir="todo"/,
    );
    assert.doesNotMatch(html, /data-key="t-ENG-42"[^>]*draggable/);
    await call("GET", "/plate");
    const drop = await fetch(`${server.url}/api/v1/tickets/ENG-7/order`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${server.token}`,
        "x-docket-actor": "human",
        "content-type": "application/json",
      },
      body: JSON.stringify({ place: 2 }),
    });
    assert.equal(drop.status, 200);
    const after = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.ok(after.indexOf('data-key="t-ENG-8"') < after.indexOf('data-key="t-ENG-7"'));
    const plate = await (
      await fetch(`${server.url}/api/v1/plate`, {
        headers: { authorization: `Bearer ${server.token}`, accept: "text/plain" },
      })
    ).text();
    assert.match(plate, /^From you:\n {2}\d{2}:\d{2} ENG-7 put at #2 in its folder$/m);
    assert.equal((await call("PUT", "/tickets/ENG-7/order", { place: -1 })).status, 400);
  });

  test("tickets split into a tab per open folder, in openDirs order, and a recently done tab", async () => {
    await docket(["ticket-new", "ENG-9", "Look at flaky test", "--dir", "triage"]);
    let html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    const panel = (tab: string) =>
      new RegExp(`<ul class="rows ticket-list" data-tab-panel="${tab}"([^>]*)>([\\s\\S]*?)</ul>`).exec(html) ?? [];
    assert.match(
      html,
      /<div class="stack" role="tablist" data-tabs="tickets"><button[^>]*class="stack-part tone-blue" data-tab="inprogress"[^>]*>[\s\S]*?In progress <span class="stack-n">1<\/span><\/span><\/button><button[^>]*class="stack-part tone-violet" data-tab="todo"[^>]*>[\s\S]*?To do <span class="stack-n">1<\/span><\/span><\/button><button[^>]*class="stack-part tone-amber" data-tab="triage"[^>]*>[\s\S]*?Triage <span class="stack-n">1<\/span><\/span><\/button><button[^>]*class="stack-part tone-green" data-tab="done" style="flex-grow:0">[\s\S]*?Done <span class="stack-n">0<\/span><\/span><\/button><\/div>/,
    );
    assert.equal(panel("inprogress")[1], "");
    assert.match(panel("inprogress")[2] ?? "", /data-key="t-ENG-42"/);
    assert.doesNotMatch(panel("inprogress")[2] ?? "", /data-key="t-ENG-7"/);
    assert.equal(panel("todo")[1], "");
    assert.match(panel("todo")[2] ?? "", /data-key="t-ENG-7"/);
    assert.match(panel("triage")[2] ?? "", /data-key="t-ENG-9"/);
    assert.match(panel("backlog")[2] ?? "", /<li class="empty">/);

    await docket(["set", "ENG-7", "dir", "done"]);
    html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.match(
      panel("done")[2] ?? "",
      /class="ticket is-closed" data-key="t-ENG-7"[\s\S]*?<span class="t-next">done /,
    );
    assert.doesNotMatch(panel("todo")[2] ?? "", /data-key="t-ENG-7"/);
    assert.match(
      html,
      /data-tab="done" style="flex-grow:0"><span class="stack-bar"><\/span><span class="stack-label">Done <span class="stack-n">1<\/span>/,
    );
    assert.equal((await setConfigKey("horizon", '"month"')).status, 200);
    const month = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.match(
      month,
      /data-tab="done" style="flex-grow:0"><span class="stack-bar"><\/span><span class="stack-label">Done <span class="stack-n">1<\/span>/,
    );
  });

  test("a folder tab splits into foldable ticket groups once open tickets span two groups", async () => {
    let html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.match(listBody(html), /^<div class="tickets">/);
    assert.doesNotMatch(listBody(html), /class="tgroup"/);
    await docket(["ticket-new", "OPS-9", "Rotate keys", "--dir", "inprogress"]);
    await docket(["ticket-new", "OPS-10", "Dependency PRs November", "--dir", "inprogress"]);
    await docket(["config", "ticketGroups", '[{"name":"Dependencies","match":"^Dependency PRs"}]']);
    await docket(["set", "OPS-9", "order", "1"]);
    await docket(["set", "ENG-42", "order", "2"]);
    await askGate();
    html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    const panel = html.slice(html.indexOf('data-tab-panel="inprogress"'), html.indexOf('data-tab-panel="todo"'));
    const groups = [
      ...panel.matchAll(/<details class="tgroup" data-group="([^"]+)" open><summary>([\s\S]*?)<\/summary>/g),
    ];
    assert.deepEqual(
      groups.map((g) => g[1]),
      ["OPS", "ENG", "Dependencies"],
    );
    assert.match(
      groups[1]?.[2] ?? "",
      /<span class="count">1<\/span><span class="pill tone-red need-pill"[^>]*>2 need you</,
    );
    assert.doesNotMatch(groups[0]?.[2] ?? "", /need-pill/);
    assert.match(panel, /data-key="t-OPS-9"[^>]*data-place="1"/);
    assert.match(panel, /data-key="t-ENG-42"[^>]*data-place="2"/);
    assert.match(panel, /data-key="t-OPS-10"[^>]*data-place="3"/);
    assert.match(
      html,
      /<div class="ticket-groups" data-tab-panel="todo"><details class="tgroup" data-group="ENG" open>/,
    );
  });

  test("a ticket row shows three PR chips and folds the rest behind +N", async () => {
    const prs = [1, 2, 3, 4, 5].map((n) =>
      JSON.stringify({
        source: "github",
        kind: "pr",
        url: `https://github.com/acme/web/pull/${n}`,
        title: `pr ${n}`,
        ticket: "ENG-7",
      }),
    );
    await docket(["item", "put", "--stdin"], prs.join("\n"));
    const html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    const row = /data-key="t-ENG-7"[\s\S]*?<\/li>/.exec(html)?.[0] ?? "";
    const chips = /<span class="chips">([\s\S]*?)<details/.exec(row)?.[1] ?? "";
    assert.equal(chips.match(/class="chip /g)?.length, 3);
    assert.match(
      row,
      /<details class="menu chip-more" data-key="prs-ENG-7"><summary class="chip" title="2 more PRs">\+2<\/summary>/,
    );
    assert.match(row, /chip-pop">.*pull\/4.*pull\/5/);
  });

  test("a PR chip shows its number, with the repo name when it is not the ticket's repo; its state is in the title", async () => {
    await docket(["set", "ENG-7", "repo", "acme/web"]);
    await docket(
      ["item", "put", "--stdin"],
      [
        { url: "https://github.com/acme/web/pull/9", state: "approved" },
        { url: "https://github.com/acme/api/pull/9", state: "open" },
      ]
        .map((p) => JSON.stringify({ source: "github", kind: "pr", title: "pr 9", ticket: "ENG-7", ...p }))
        .join("\n"),
    );
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      html,
      /<a class="chip tone-green" href="https:\/\/github.com\/acme\/web\/pull\/9" target="_blank" rel="noreferrer" title="#9 approved" aria-label="#9 approved">#9<\/a>/,
    );
    assert.match(html, /href="https:\/\/github.com\/acme\/api\/pull\/9"[^>]*>api#9<\/a>/);
  });

  test("a Slack row titles the message alone and names its channel beside the author", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "slack",
        kind: "message",
        url: "https://acme.slack.com/archives/C1/p7",
        author: "mia",
        title: "#ops · mia: is the deploy done?",
        needs_me: true,
      }),
    );
    const id = query<{ id: number }>("SELECT id FROM item WHERE author = 'mia'")[0]?.id;
    const row = keyRow(listBody(await (await fetch(`${server.url}/?part=1`)).text()), `l-item-${id}`);
    assert.match(row, /class="need-title"[^>]*>is the deploy done\?</);
    assert.match(row, / · #ops · mia<\/span>/);
    const pane = await (await fetch(`${server.url}/?item=${id}&part=1`)).text();
    assert.match(pane, /<div class="page-head"><h1>is the deploy done\?<\/h1>/);
  });

  test("rows show or copy the id the tools take, and search finds each row by it", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "slack",
        kind: "message",
        url: "https://acme.slack.com/archives/C1/p9",
        author: "mia",
        title: "deploy?",
        needs_me: true,
      }),
    );
    await docket(["wait", "ENG-7", "ana", "https://acme.slack.com/archives/C1/p1", "--ping-after", "30m"]);
    await docket(["step", "add", "ENG-7", "measure webhook latency"]);
    await docket(["draft", "ENG-7", "ask ops", "--stdin"], "a body");
    await docket(["set", "ENG-7", "gate", "Ship it?"]);
    const id = query<{ id: number }>("SELECT id FROM item WHERE author = 'mia'")[0]?.id;
    const wait = query<{ id: number }>("SELECT id FROM wait WHERE who = 'ana'")[0]?.id;
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    const rowOf = (key: string) => keyRow(listBody(home), `l-${key}`);
    const [waitDid, stepDid, draftDid, gateDid] = [`wait ${wait}`, "ENG-7#1", "ENG-7/ask ops", "gate ENG-7"].map(
      did,
    ) as [string, string, string, string];
    assert.match(rowOf(`item-${id}`), new RegExp(`<span class="row-id">d#${id}</span>`));
    assert.match(rowOf(`item-${id}`), new RegExp(`data-copy="d#${id}" data-hotkey="c"`));
    assert.match(rowOf("gate-ENG-7"), new RegExp(`<span class="row-id">${gateDid}</span>`));
    assert.match(rowOf("gate-ENG-7"), new RegExp(`data-copy="${gateDid}" data-hotkey="c"`));
    assert.match(rowOf("send-ENG-7-ask ops"), new RegExp(`data-copy="${draftDid}" data-hotkey="c"`));
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(page, new RegExp(`<span class="row-id">${waitDid}</span>`));
    assert.match(page, new RegExp(`data-copy="${did("ENG-7")}" data-hotkey="c"`));
    assert.match(
      page,
      /measure webhook latency<\/span><\/span>[\s\S]*?<button type="button" class="ic ic-copy"[^>]*data-copy="measure webhook latency"/,
    );
    assert.match(page, new RegExp(`data-copy="${stepDid}" data-hotkey="c"`));
    assert.match(page, new RegExp(`<span class="row-id">${stepDid}</span>`));
    assert.match(
      page,
      new RegExp(
        `<button type="button" class="ic ic-ok" title="Done · e" aria-label="Done" data-act="step-done" data-ticket="ENG-7" data-n="${stepDid}"`,
      ),
    );
    assert.doesNotMatch(page, /<span>Not done<\/span>/);
    const settings = await (await fetch(`${server.url}/settings?part=1`)).text();
    assert.match(settings, /<kbd>c \/ C<\/kbd>/);
    assert.match(settings, /<kbd>t<\/kbd><\/dt><dd>copy text<\/dd>/);
    const first = async (q: string) =>
      ((await (await call("GET", `/find?q=${encodeURIComponent(q)}`)).json()) as { kind: string; title: string }[])[0];
    const byWait = await first(waitDid);
    assert.equal(byWait?.kind, "Wait");
    assert.equal(byWait?.title, "ana");
    assert.equal((await first(`wait ${wait}`))?.kind, "Wait");
    assert.equal((await first(stepDid))?.title, "measure webhook latency");
    assert.equal((await first(`step ENG-7#${stepN("ENG-7", 1)}`))?.kind, "Step");
    assert.equal((await first(draftDid))?.kind, "Draft");
    assert.equal((await first(gateDid))?.kind, "Gate");
    assert.equal((await first(`d#${id}`))?.title, "deploy?");
    await docket(["done", did("ENG-7#1")]);
    assert.match(
      await (await fetch(`${server.url}/t/ENG-7?part=1`)).text(),
      new RegExp(
        `class="ic ic-undo" title="Undo · u" aria-label="Undo" data-act="step-undo" data-ticket="ENG-7" data-n="${stepDid}"`,
      ),
    );
  });

  test("a PR body draft is internal, and the PR it became marks it posted with the PR's url and body", async () => {
    type Draft = {
      status: string;
      internal: number;
      sent_ref: string | null;
      sent_text: string | null;
      match_ref: string | null;
    };
    const show = async (label: string) =>
      JSON.parse(await docket(["ticket", "ENG-7", "--draft", label, "--json"])) as Draft;
    const pr = (n: number, title: string) =>
      JSON.stringify({
        source: "github",
        kind: "pr",
        url: `https://github.com/acme/web/pull/${n}`,
        title,
        body: `body of ${n}`,
        ticket: "ENG-7",
      });
    await docket(["draft", "ENG-7", "pr-body", "--stdin"], "Title: Export rate limit\n\nAdds a limit.");
    assert.equal((await show("pr-body")).internal, 1);
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(home, /data-key="l-send-ENG-7-pr-body"/);

    await docket(["item", "put", "--stdin"], pr(31, "Export rate limit"));
    const sent = await show("pr-body");
    assert.deepEqual(
      [sent.status, sent.sent_ref, sent.sent_text],
      ["posted", "https://github.com/acme/web/pull/31", "body of 31"],
    );

    await docket(["draft", "ENG-7", "a", "--stdin"], "Title: Retry jitter");
    await docket(["draft", "ENG-7", "b", "--stdin"], "Title: Retry jitter\n\nother wording");
    await docket(["item", "put", "--stdin"], pr(32, "Retry jitter"));
    for (const label of ["a", "b"]) {
      const d = await show(label);
      assert.deepEqual([d.status, d.match_ref], ["draft", "https://github.com/acme/web/pull/32"], label);
    }

    await docket(["draft", "ENG-7", "c", "--stdin"], "Title: Later title");
    await docket(["done", did("ENG-7/c"), "--ref", "https://github.com/acme/web/pull/31"]);
    assert.equal((await show("c")).sent_text, "body of 31");
  });

  test("doing steps show on the board row and are marked on the ticket page; no step is called next", async () => {
    for (const title of ["schema", "world-v2 prod PRs", "world prod PRs"])
      await docket(["step", "add", "ENG-7", title]);
    const row = async () =>
      /data-key="t-ENG-7"[\s\S]*?<\/li>/.exec(await (await fetch(`${server.url}/?tab=tickets&part=1`)).text())?.[0] ??
      "";
    assert.doesNotMatch(await row(), /<span class="t-next">1\. schema/);
    const [n1, n2, n3] = [1, 2, 3].map((k) => stepN("ENG-7", k));
    assert.equal((await call("POST", `/tickets/ENG-7/steps/${n2}/start`, {})).status, 200);
    await docket(["start", did("ENG-7#3")]);
    assert.match(await row(), new RegExp(`<span class="t-next">${n2}, ${n3}: world-v2 prod PRs</span>`));
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(page, new RegExp(`<li class="need tone-grey" data-key="s-${n1}"[\\s\\S]*?data-act="step-start"`));
    assert.match(
      page,
      new RegExp(
        `<li class="need tone-grey doing" data-key="s-${n2}"[\\s\\S]*?<span class="pill tone-blue">doing</span>[\\s\\S]*?data-act="step-unstart"`,
      ),
    );
    assert.match(page, new RegExp(`<li class="need tone-grey doing" data-key="s-${n3}"`));
    assert.doesNotMatch(page, /class="next"/);
  });

  test("the ticket page shows the tracker state only when it differs from the folder, named by its tracker", async () => {
    const db = new DatabaseSync(dbFile);
    const setTracker = (state: string) =>
      db
        .prepare("UPDATE ticket SET dir = 'inprogress', tracker_state = ?, tracker_url = ? WHERE id = 'ENG-7'")
        .run(state, "https://linear.app/acme/issue/ENG-7");
    const head = async () =>
      /<div class="page-head">[\s\S]*?class="head-link"/.exec(
        await (await fetch(`${server.url}/t/ENG-7?part=1`)).text(),
      )?.[0] ?? "";
    setTracker("In Progress");
    assert.equal([...(await head()).matchAll(/class="pill /g)].length, 1);
    setTracker("In Review");
    assert.match(await head(), /<span class="pill tone-violet">Linear: In Review<\/span>/);
    db.close();
  });

  test("an item with no title or an empty message is named (no text) with its sender, never by its url", async () => {
    const slackUrl = "https://acme.slack.com/archives/C09/p1763350000123456";
    await docket(
      ["item", "put", "--stdin"],
      [
        JSON.stringify({ source: "slack", kind: "message", url: slackUrl, author: "Linear", needs_me: true }),
        JSON.stringify({
          source: "slack",
          kind: "message",
          url: `${slackUrl}9`,
          title: "#tech_platform · Linear:",
          needs_me: true,
        }),
      ].join("\n"),
    );
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(html, /class="need-title"[^>]*>\(no text\) · Linear</);
    assert.match(html, /class="need-title"[^>]*>#tech_platform · Linear: \(no text\)</);
    assert.doesNotMatch(html, /class="need-title"[^>]*>https:/);
  });

  test("every row has a chevron button and a body comes after the header cells", async () => {
    await docket(["draft", "ENG-7", "ask ops", "--stdin"], "a long body");
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const row = /<li[^>]*data-key="l-send-ENG-7-ask ops"[\s\S]*?<\/li>/.exec(html)?.[0] ?? "";
    assert.match(
      row,
      /data-fold-key="nfold-l-send-ENG-7-ask ops">\s*<button type="button" class="n-caret" data-fold-toggle aria-expanded="false"[\s\S]*?<span class="need-main">[\s\S]*?<span class="row-stamp"[^>]*>[\s\S]*?<span class="row-id">[\s\S]*?<span class="rail">[\s\S]*?<div class="n-ask">[\s\S]*?<div class="n-more"><div class="n-body md"><p>a long body<\/p><\/div><\/div>\s*<\/li>/,
    );
    assert.match(
      row,
      /<span class="rail">(?:<button[^>]*class="ic ic-(?:ok|undo)"[^>]*>[\s\S]*?<\/button>|<span class="ic ic-ok" aria-hidden="true"><\/span>)<button type="button" class="ic ic-copy"[^>]*data-copy="a long body" data-hotkey="t">/,
    );
    assert.doesNotMatch(row, />Copy</);
    assert.match(
      row,
      /class="ic ic-ok" title="Sent · e" aria-label="Sent" data-act="sent" data-ticket="ENG-7" data-label="ask ops"/,
    );
    assert.doesNotMatch(row, /class="chip-btn[^"]*"[^>]*data-act="sent"/);
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "github",
        kind: "review_request",
        url: "https://github.com/acme/web/pull/9",
        title: "Plain",
        needs_me: true,
      }),
    );
    const after = await (await fetch(`${server.url}/?part=1`)).text();
    const plain =
      /<li[^>]*data-key="l-item-\d+"[^>]*data-fold-key="[^"]+"[^>]*>\s*<button type="button" class="n-caret"(?:(?!<\/li>)[\s\S])*>Plain</.exec(
        after,
      );
    assert.ok(plain);
    const asking = needRows(listBody(after)).find((r) => r.includes(">Plain<")) ?? "";
    assert.match(
      asking,
      /Review\?[\s\S]*?<button type="button" class="ic ic-ok" title="Done · e"[^>]*data-act="item-done"/,
    );
  });

  test("ticket priority shows as bars before the id, urgent as a filled mark, none as an empty slot", async () => {
    const db = new DatabaseSync(dbFile);
    const setPriority = (id: string, priority: string | null) =>
      db.prepare("UPDATE ticket SET tracker_priority = ? WHERE id = ?").run(priority, id);
    setPriority("ENG-42", "High");
    setPriority("ENG-7", null);
    let html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.match(
      html,
      /<div class="t-top"><span class="prio tone-orange" title="High" aria-label="High priority"><svg viewBox="0 0 16 16">(<rect class="on"[^>]*\/>){3}<\/svg><\/span><a[^>]*>ENG-42</,
    );
    assert.match(
      html,
      /<div class="t-top"><span class="prio tone-grey" aria-hidden="true"><svg viewBox="0 0 16 16">(<rect x[^>]*\/>){3}<\/svg><\/span><a[^>]*>ENG-7</,
    );
    assert.doesNotMatch(html, /class="pill tone-orange">High</);
    assert.doesNotMatch(
      html,
      /<div class="t-top">(?:(?!<\/div>)[\s\S])*>(?:In progress|To do|Triage|Backlog|Done)<\/span>/,
    );
    setPriority("ENG-7", "Urgent");
    db.close();
    html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.match(
      html,
      /<div class="t-top"><span class="prio tone-red prio-urgent" title="Urgent"[^>]*><svg[\s\S]*?<\/svg><\/span><a[^>]*>ENG-7</,
    );
    assert.match(
      await (await fetch(`${server.url}/t/ENG-42`)).text(),
      /<div class="page-head"><span class="prio tone-orange" title="High"/,
    );
  });

  test("an unsent ticket draft is a Send row under Inbox; once sent it folds into the ticket's handled items with its wording", async () => {
    const home = async () => {
      const html = await wholePage(`${server.url}/?part=1`);
      return {
        html,
        reply: verbRows(html, "Send"),
        needs: Number(/data-needs-count="(\d+)"/.exec(html)?.[1]),
      };
    };
    const items = async () => {
      const page = await wholePage(`${server.url}/t/ENG-7?part=1`);
      const [open = "", handled = ""] = (/<section class="items-sec">[\s\S]*?<\/section>/.exec(page)?.[0] ?? "").split(
        '<details class="handled"',
      );
      return { page, open, handled };
    };
    const before = await home();
    assert.doesNotMatch((await items()).page, /data-fold="Drafts"/);

    await docket(["draft", "ENG-7", "tell qa", "--stdin", "--channel", "#qa"], "fix is on staging");
    const drafted = await home();
    assert.match(
      drafted.reply,
      /<li data-open="\/\?tab=inbox&amp;t=ENG-7&amp;row=send-ENG-7-tell\+qa" class="need tone-teal" data-key="l-send-ENG-7-tell qa"[^>]*>[\s\S]*?<span class="need-main"><span class="need-line"><span class="verb verb-inline">Send<\/span><span class="need-title">tell qa<\/span>[\s\S]*?<span class="need-sub"><span class="sub-text"><a class="tid" href="\/t\/ENG-7" title="ENG-7">ENG-7<\/a> · #qa<\/span><\/span><\/span>\s*<span class="row-side"><span class="row-meta"><span class="row-stamp"[^>]*>[\s\S]*?<\/span><span class="row-id">d#\d+<\/span>[\s\S]*?data-copy="fix is on staging"/,
    );
    assert.equal(drafted.needs, before.needs + 1);
    assert.equal(needRows(drafted.reply).length, needRows(before.reply).length + 1);
    assert.match((await items()).open, /data-key="td-tell qa"/);
    assert.match(
      (await items()).open,
      /data-key="td-tell qa"[\s\S]*?class="ic ic-ok" title="Sent · e" aria-label="Sent" data-act="sent" data-ticket="ENG-7" data-label="tell qa"/,
    );

    await docket(["done", did("ENG-7/tell qa")]);
    const sent = await home();
    assert.doesNotMatch(listBody(sent.html), /tell qa/);
    assert.equal(sent.needs, before.needs);
    const after = await items();
    assert.doesNotMatch(after.open, /td-tell qa/);
    assert.match(
      after.handled,
      /<li class="need tone-grey is-dim is-done" data-key="td-tell qa"[\s\S]*?<span class="verb">Sent<\/span>[\s\S]*?<div class="n-more"><div class="n-body md"><p>fix is on staging<\/p>/,
    );
    assert.match(
      after.handled,
      /class="ic ic-undo" title="Undo · u" aria-label="Undo" data-act="draft-unsent" data-ticket="ENG-7" data-label="tell qa"/,
    );

    assert.equal((await call("POST", "/tickets/ENG-7/drafts/tell%20qa/unposted", {})).status, 200);
    assert.match((await home()).reply, /data-key="l-send-ENG-7-tell qa"/);
  });

  test("an item row with one open draft has ✓ Sent, on the home list and on its ticket page", async () => {
    const pr = "https://github.com/acme/web/pull/140";
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Cap exports", needs_me: true }),
    );
    await docket(["draft", pr, "review", "--stdin"], "LGTM");
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    const row = needRows(listBody(home)).find((r) => r.includes(">Cap exports<")) ?? "";
    assert.ok(
      row.includes(`<a class="chip tone-teal" href="/d/${encodeURIComponent(pr)}/review" title="draft">review</a>`),
    );
    assert.match(
      row,
      /<span class="rail">(?:<button[^>]*class="ic ic-(?:ok|undo)"[^>]*>[\s\S]*?<\/button>|<span class="ic ic-ok" aria-hidden="true"><\/span>)<button type="button" class="ic ic-copy"[^>]*data-copy="LGTM" data-hotkey="t">/,
    );
    assert.doesNotMatch(row, />Copy</);
    assert.match(
      row,
      new RegExp(
        `class="ic ic-ok" title="Sent · e" aria-label="Sent" data-act="sent" data-ticket="${pr}" data-label="review"`,
      ),
    );
    assert.doesNotMatch(row, /class="chip-btn[^"]*"[^>]*data-act="sent"/);
    assert.match(row, /<div class="n-body n-draft md"><p>LGTM<\/p><\/div>/);
    assert.doesNotMatch(home, new RegExp(`data-key="l-send-${pr}`));
    assert.equal([...home.matchAll(/class="ic ic-ok"[^>]*data-act="sent"[^>]*data-label="review"/g)].length, 1);
    const needs = (html: string) => Number(/data-needs-count="(\d+)"/.exec(html)?.[1]);
    const id = /data-key="l-item-(\d+)"/.exec(row)?.[1] ?? "";

    assert.equal((await call("POST", `/items/${id}/snooze`, { for: "1h" })).status, 200);
    const snoozed = await (await fetch(`${server.url}/?part=1`)).text();
    const reply = verbRows(snoozed, "Send");
    assert.match(
      reply,
      new RegExp(
        `data-key="l-send-${pr}-review"[\\s\\S]*?<span class="need-sub"><span class="sub-text">acme/web#140</span></span></span>\\s*<span class="row-side"><span class="row-meta"><span class="row-stamp"[^>]*>[\\s\\S]*?</span><span class="row-id">d#\\d+</span>`,
      ),
    );
    assert.equal([...snoozed.matchAll(/class="ic ic-ok"[^>]*data-act="sent"[^>]*data-label="review"/g)].length, 1);
    assert.equal(needs(snoozed), needs(home));
    assert.equal((await call("POST", `/items/${id}/reopen`, {})).status, 200);

    assert.equal((await call("POST", `/items/${id}/close`, {})).status, 200);
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), new RegExp(`data-key="l-send-${pr}-review"`));
    assert.equal((await call("POST", `/items/${id}/reopen`, {})).status, 200);

    await docket(["attach", pr, "ENG-7"]);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    const onPage = needRows(page).find((r) => r.includes(">Cap exports<")) ?? "";
    assert.ok(
      onPage.includes(`<a class="chip tone-teal" href="/d/${encodeURIComponent(pr)}/review" title="draft">review</a>`),
    );
    assert.match(onPage, new RegExp(`data-act="sent" data-ticket="${pr}" data-label="review"`));
    assert.doesNotMatch(page, new RegExp(`data-key="td-${pr}-review"`));
  });

  test("an item's question shows Yes and No on its row, and the answer stays on the row and in the log", async () => {
    const pr = "https://github.com/acme/web/pull/141";
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Retry webhooks", needs_me: true }),
    );
    await docket(["ask", pr, "Retry", "first?"]);
    const row = async (path = "/?part=1") => {
      const html = await (await fetch(`${server.url}${path}`)).text();
      return (
        needRows(path === "/?part=1" ? listBody(html) : rightPane(html)).find((r) => r.includes(">Retry webhooks<")) ??
        ""
      );
    };
    assert.match(
      await row(),
      /<span class="ask"><span>Retry first\?<\/span><button[^>]*data-act="item-answer"[^>]*data-answer="yes"/,
    );
    const id = /data-key="l-item-(\d+)"/.exec(await row())?.[1] ?? "";
    for (const r of [await row(), await row(`/?item=${id}&part=1`)]) {
      assert.match(r, /<span class="need-sub">[\s\S]*?<span class="ask"><span>Retry first\?<\/span>/);
      assert.doesNotMatch(r, /one-line|class="n-ask"/);
    }
    const answered = await fetch(`${server.url}/api/v1/items/${id}/answer`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "x-docket-actor": "human" },
      body: JSON.stringify({ answer: "yes" }),
    });
    assert.equal(answered.status, 200);
    assert.equal(await row(), "");
    assert.match(await row(`/?item=${id}&part=1`), /<span class="ask"><span>Retry first\? Yes<\/span><\/span>/);
    assert.match(await docket(["plate"]), /Retry webhooks · Retry first\? yes/);
    assert.equal((await call("POST", `/items/${id}/unanswer`, {})).status, 200);
    assert.match(await row(), /data-act="item-answer"/);
  });

  test("a review request answered Yes is dimmed as queued and leaves the count until the PR changes again", async () => {
    const pr = "https://github.com/acme/web/pull/160";
    const put = (detail: string) =>
      docket(
        ["item", "put", "--stdin"],
        JSON.stringify({
          source: "github",
          kind: "review_request",
          url: pr,
          title: "Queue me",
          needs_me: true,
          detail,
        }),
      );
    await put("+10 -2");
    const home = async () => {
      const html = await (await fetch(`${server.url}/?part=1`)).text();
      return {
        row: needRows(listBody(html)).find((r) => r.includes(">Queue me<")) ?? "",
        needs: Number(/data-needs-count="(\d+)"/.exec(html)?.[1]),
      };
    };
    const pane = async () =>
      needRows(rightPane(await (await fetch(`${server.url}/?item=${id}&part=1`)).text()))[0] ?? "";
    const before = await home();
    const id = /data-key="l-item-(\d+)"/.exec(before.row)?.[1] ?? "";
    assert.notEqual(id, "");
    const answered = await fetch(`${server.url}/api/v1/items/${id}/answer`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "x-docket-actor": "human" },
      body: JSON.stringify({ answer: "yes" }),
    });
    assert.equal(answered.status, 200);
    const queuedHome = await home();
    assert.equal(queuedHome.row, "");
    const queued = await pane();
    assert.match(queued, new RegExp(`class="need tone-[a-z]+ is-dim" data-key="item-${id}"`));
    assert.match(queued, /<span class="dim-label">Yes · queued<\/span>/);
    assert.equal(queuedHome.needs, before.needs - 1);

    const db = new DatabaseSync(dbFile);
    db.prepare("UPDATE item SET changed_at = '2026-01-01T00:00:00Z', ask_at = '2026-01-01T00:00:01Z' WHERE id = ?").run(
      Number(id),
    );
    db.close();
    await put("+14 -2");
    const back = await home();
    assert.match(back.row, new RegExp(`data-key="l-item-${id}"`));
    assert.doesNotMatch(back.row, /queued/);
    assert.equal(back.needs, before.needs);
  });

  test("a human answer to a review request reaches the plate once, and No closes the row until it is unanswered", async () => {
    const pr = "https://github.com/acme/web/pull/150";
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Cache tokens", needs_me: true }),
    );
    await docket(["plate", "--as", "agent-1"]);
    const id = /^d#(\d+)/m.exec(await itemsOf("--needs-me"))?.[1] ?? "";
    const answer = (value: string) =>
      fetch(`${server.url}/api/v1/items/${id}/answer`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "x-docket-actor": "human" },
        body: JSON.stringify({ answer: value }),
      });
    assert.equal((await answer("yes")).status, 200);
    assert.match(
      await docket(["plate", "--as", "agent-1"]),
      new RegExp(`^From you:\n {2}\\d{2}:\\d{2} - answered: d#${id} Review\\? yes \\(acme/web#150\\)$`, "m"),
    );
    assert.doesNotMatch(await docket(["plate", "--as", "agent-1"]), /From you:/);

    assert.equal((await call("POST", `/items/${id}/unanswer`, {})).status, 200);
    assert.equal((await answer("no")).status, 200);
    assert.doesNotMatch(await itemsOf("--needs-me"), /pull\/150/);
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(home, new RegExp(`data-key="l-item-${id}"`));
    assert.equal((await call("POST", `/items/${id}/unanswer`, {})).status, 200);
    assert.match(await itemsOf("--needs-me"), /pull\/150 \| ask: Review\? \(no answer yet\)$/m);
  });

  test("a review draft shows its verdict and each file:line comment with Copy", async () => {
    const pr = "https://github.com/acme/web/pull/142";
    const file = join(dir, "comments.json");
    writeFileSync(file, JSON.stringify([{ path: "src/limit.ts", line: 12, body: "Make it configurable." }]));
    await docket(["draft", pr, "review", "--stdin", "--verdict", "request_changes", "--comments", file], "Close.");
    const comment =
      /<li><code class="d-path" title="src\/limit\.ts:12"><bdi dir="ltr">src\/limit\.ts:12<\/bdi><\/code><div class="d-cbody md"><p>Make it configurable\.<\/p><\/div><button type="button" class="ic ic-copy" title="Copy" aria-label="Copy" data-copy="Make it configurable\."><svg[^>]*>[\s\S]*?<\/svg><\/button><\/li>/;
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    const send = keyRow(listBody(home), `l-send-${pr}-review`);
    assert.match(send, /<span class="pill tone-orange">request changes<\/span>/);
    assert.match(send, comment);
    assert.doesNotMatch(send, /one-line/);
    assert.match(
      send,
      /<span class="need-sub"><span class="sub-text">acme\/web#142<\/span><\/span><\/span>\s*<span class="row-side"><span class="row-meta"><span class="row-stamp"[^>]*>[\s\S]*?<\/span><span class="row-id">d#\d+<\/span>/,
    );

    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Cap limits", needs_me: true }),
    );
    const after = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(after, new RegExp(`data-key="l-send-${pr}`));
    const row = needRows(listBody(after)).find((r) => r.includes(">Cap limits<")) ?? "";
    assert.match(row, /<div class="n-body n-draft md"><p>Close\.<\/p><\/div>/);
    assert.match(row, /<span class="pill tone-orange">request changes<\/span>/);
    assert.match(row, comment);
    assert.doesNotMatch(row, /one-line/);
  });

  test("a draft on a queued review request is a Send row with its text and comments", async () => {
    const pr = "https://github.com/acme/web/pull/143";
    const file = join(dir, "comments.json");
    writeFileSync(file, JSON.stringify([{ path: "src/limit.ts", line: 12, body: "Make it configurable." }]));
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Cap bursts", needs_me: true }),
    );
    const id = query<{ id: number }>("SELECT id FROM item WHERE url = ?", pr)[0]?.id;
    assert.equal((await call("POST", `/items/${id}/answer`, { answer: "yes" })).status, 200);
    await docket(["draft", pr, "web-143", "--stdin", "--verdict", "comment", "--comments", file], "Two notes.");

    const home = await (await fetch(`${server.url}/?part=1`)).text();
    const send = keyRow(listBody(home), `l-send-${pr}-web-143`);
    assert.match(send, /<div class="n-body md"><p>Two notes\.<\/p><\/div>/);
    assert.match(send, /src\/limit\.ts:12/);

    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Cap bursts v2", needs_me: true }),
    );
    const after = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(after, new RegExp(`data-key="l-send-${pr}`));
    assert.match(
      needRows(listBody(after)).find((r) => r.includes(">Cap bursts v2<")) ?? "",
      /<div class="n-body n-draft md"><p>Two notes\.<\/p><\/div>/,
    );
  });

  test("a draft on an item with no ticket opens its own page from search and from the item row", async () => {
    const pr = "https://github.com/acme/web/pull/144";
    const file = join(dir, "comments.json");
    writeFileSync(file, JSON.stringify([{ path: "src/limit.ts", line: 12, body: "Make it configurable." }]));
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Cap spikes", needs_me: true }),
    );
    await docket(["draft", pr, "web-144", "--stdin", "--verdict", "comment", "--comments", file], "Two notes.");
    const href = `/d/${encodeURIComponent(pr)}/web-144`;

    const home = await (await fetch(`${server.url}/?part=1`)).text();
    assert.ok(home.includes(`<a class="chip tone-teal" href="${href}" title="draft">web-144</a>`));
    const found = async (q: string) =>
      ((await (await call("GET", `/find?q=${encodeURIComponent(q)}`)).json()) as { kind: string; href: string }[]).find(
        (f) => f.kind === "Draft",
      )?.href;
    assert.equal(await found("web-144"), href);
    assert.equal(await found(`${pr}/web-144`), href);

    const view = await fetch(`${server.url}${href}`);
    assert.equal(view.status, 200);
    const page = await view.text();
    assert.match(page, /<h1>web-144<\/h1>/);
    assert.match(
      page,
      /<li class="need tone-teal open" data-key="td-[^"]*web-144"[\s\S]*?aria-expanded="true"[\s\S]*?<div class="n-body md"><p>Two notes\.<\/p><\/div>/,
    );
    assert.match(page, /<span class="pill tone-blue">comment<\/span>/);
    assert.match(page, /<code class="d-path" title="src\/limit\.ts:12">/);
    assert.match(
      page,
      /data-act="sent" data-ticket="https:\/\/github\.com\/acme\/web\/pull\/144" data-label="web-144"/,
    );
    assert.equal((await fetch(`${server.url}/d/${encodeURIComponent(pr)}/nope`)).status, 404);
  });

  test("a ticket page marks its drafts sent like the dashboard", async () => {
    await docket(["draft", "ENG-7", "ask ops", "--stdin"], "can we cap exports?");
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(page, /data-act="sent" data-ticket="ENG-7" data-label="ask ops"/);
  });

  test("ticket ids carry their full id as a title and text fields render markdown", async () => {
    await docket(["set", "ENG-7", "gate", "use `retry_after` or **backoff**?"]);
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(html, /<a class="tid" href="\/t\/ENG-7" title="ENG-7">ENG-7<\/a>/);
    assert.match(html, /<span class="need-title">use <code>retry_after<\/code> or <strong>backoff<\/strong>\?<\/span>/);
    assert.match(
      html,
      /data-fold-key="nfold-l-gate-ENG-7">\s*<button type="button" class="n-caret" data-fold-toggle aria-expanded="false"[^>]*><svg[^>]*>[\s\S]*?<\/svg><\/button>\s*<span class="need-main"><span class="need-line"><span class="verb verb-inline">Approve<\/span><span class="need-title">use <code>retry_after[\s\S]*?<\/span><\/span><span class="need-sub"><span class="sub-text"><a class="tid" href="\/t\/ENG-7" title="ENG-7">ENG-7<\/a> · [^<]*<\/span><\/span><\/span>\s*<span class="row-side"><span class="row-meta"><span class="row-stamp"[^>]*>[\s\S]*?<\/span><span class="row-id">d#\d+<\/span><\/span><span class="ask"><span>Approve\?<\/span><button[^>]*data-act="gate"[^>]*data-answer="yes"/,
    );
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(
      page,
      /<dd class="md tone-text-amber"><p>use <code>retry_after<\/code> or <strong>backoff<\/strong>\?<\/p><\/dd>/,
    );
  });

  test("draft bodies and labels and note titles render markdown, Copy keeps the raw text", async () => {
    await docket(["draft", "ENG-7", "ask `ops`", "--stdin"], "Run:\n```\nmake db\n```");
    await docket(["note-save", "ENG-7", "about **limits**", "--stdin"], "body");
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(html, /<span class="need-title">ask <code>ops<\/code><\/span>/);
    assert.match(html, /<div class="n-body md"><p>Run:<\/p><pre><code>make db<\/code><\/pre><\/div>/);
    assert.match(html, /data-copy="Run:\n```\nmake db\n```"/);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(page, /data-key="td-ask [^"]*ops[^"]*"[\s\S]*?<span class="need-title">ask <code>ops<\/code><\/span>/);
    assert.match(
      page,
      /<span class="need-title">about <strong>limits<\/strong><\/span><\/span><\/span>\s*<span class="row-side"><span class="row-meta"><span class="row-stamp"[^>]*><span class="st-long">[^<]+<\/span>[\s\S]*?<\/span><span class="row-id">d#\d+<\/span>/,
    );
  });

  test("the page shows each thing once: no ticket id twice, a Sent? draft has no Send row", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "github",
        kind: "review_request",
        url: "https://github.com/acme/web/pull/9",
        title: "ENG-42: banner",
        needs_me: true,
      }),
    );
    await docket(["source", "github", "--cursor", "c1"]);
    await docket(["source", "slack", "--error", "no connector"]);
    await docket(["draft", "ENG-7", "ask product", "--stdin"], "Can we cap exports?");
    await docket(
      ["match", "ENG-7", "ask product", "--ref", "https://acme.slack.com/archives/C1/p1", "--stdin"],
      "can we cap exports",
    );
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(html, />banner<\/a>/);
    assert.match(html, /data-key="l-match-ENG-7-ask product"/);
    assert.doesNotMatch(html, /data-key="l-send-ENG-7-ask product"/);
    assert.doesNotMatch(html, /class="live"/);
  });

  test("a ticket row shows what needs you, and its page lists the item", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "github",
        kind: "review_request",
        url: "https://github.com/acme/web/pull/9",
        ticket: "ENG-42",
        needs_me: true,
      }),
    );
    const html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.match(
      html,
      /data-key="t-ENG-42"[\s\S]*?<span class="pill tone-red need-pill" title="[^"]*Review[^"]*">\d+ needs? you<\/span>/,
    );
    const ticket = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    const items = /<section class="items-sec">[\s\S]*?<\/section>/.exec(ticket)?.[0] ?? "";
    assert.match(items, /<span class="verb">Review<\/span>[\s\S]*?pull\/9/);
    assert.doesNotMatch(ticket, /data-fold="Needs you"/);
  });

  test("the list starts at 30% and keeps a saved width from 20 to 60; search stays in the header with an Everywhere switch", async () => {
    const home = async () => await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(await home(), /<main class="split" style="--list: 30%"/);
    assert.equal((await setConfigKey("listWidth", "45")).status, 200);
    const wide = await home();
    assert.match(wide, /<main class="split" style="--list: 45%"/);
    assert.match(wide, /aria-valuenow="45" tabindex="0" data-splitter><\/div>/);
    for (const bad of ["19", "61", "30.5", '"40"'])
      assert.equal((await setConfigKey("listWidth", bad)).status, 400, bad);
    const search =
      /<header class="top">[\s\S]*?<div class="search scoped" role="search"><input type="search" data-search-box[^>]*><label class="scope"[^>]*><input type="checkbox" role="switch" data-search-all checked><span class="scope-track"><\/span>Everywhere<\/label>/;
    assert.match(wide, search);
    assert.doesNotMatch(/<main[\s\S]*/.exec(wide)?.[0] ?? "", /data-search-box/);
    assert.match(await (await fetch(`${server.url}/t/ENG-42?part=1`)).text(), search);
    const settings = await (await fetch(`${server.url}/settings?part=1`)).text();
    assert.match(settings, search);
    assert.match(settings, /<aside class="drawer" data-drawer="settings"/);
  });

  test("every list row a click can open has a key and an open link, so it shows as selected", async () => {
    await docket(["log", "ENG-7", "looked at the export"]);
    const list = async (tab: string) => listBody(await (await fetch(`${server.url}/?tab=${tab}&part=1`)).text());
    assert.match(
      await list("tickets"),
      /<li class="ticket" data-key="t-ENG-7" data-id="ENG-7" data-href="\/t\/ENG-7" data-open="\/\?tab=tickets&amp;t=ENG-7"/,
    );
    const log = drawerBody(await (await fetch(`${server.url}/?tab=tickets&panel=log&part=1`)).text());
    assert.match(log, /<li class="event" data-key="ev-\d+" data-open="\/\?tab=tickets&amp;t=ENG-7">/);
  });

  test("a ticket's log and file rows carry an anchor, so a refresh keeps the row being read in place", async () => {
    await docket(["log", "ENG-7", "looked at the export"]);
    mkdirSync(join(dir, "files", "ENG-7"), { recursive: true });
    writeFileSync(join(dir, "files", "ENG-7", "plan.md"), "p");
    const pane = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(pane, /<li class="event" data-anchor="ev-\d+">/);
    assert.match(pane, /<li class="file" data-anchor="f-plan\.md">/);
  });

  test("the Log opens with the performance chart: the cleared share boxed with the totals, a bar and a point per day with work", async () => {
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["done", did("ENG-42#1")]);
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(html, /class="overview|panel=performance/);
    const log = drawerBody(await (await fetch(`${server.url}/?panel=log&part=1`)).text());
    assert.match(
      log,
      /^<div class="perf"><div class="perf-head"><div class="hero-row"><span class="hero">[^<]+<\/span><span class="hero-sub">cleared<\/span>[\s\S]*?<div class="perf-stats">[\s\S]*?Arrived[\s\S]*?Handled[\s\S]*?Open now[\s\S]*?Open at start[\s\S]*?<span class="perf-stat-n">1<\/span><span class="perf-stat-l">Work done<\/span>[\s\S]*?<div class="seg compact"/,
    );
    assert.match(
      log,
      /<div class="combo">[\s\S]*?<span class="combo-xl">today<\/span><\/div><\/div><\/div><div class="log-head">/,
    );
    const tips = [...log.matchAll(/<span class="tip-head">([^<]+)<\/span>([\s\S]*?)<\/span><\/span><\/span>/g)];
    assert.equal(tips.length, 1);
    assert.match(tips.at(-1)?.[2] ?? "", /<span>Steps<\/span><b class="tip-n">1<\/b>/);
    assert.equal((await setConfigKey("horizon", '"month"')).status, 200);
    assert.equal((await setConfigKey("horizon", '"7d"')).status, 400);
  });

  test("ticket progress is a ring on its row and a bar on its page", async () => {
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["step", "add", "ENG-42", "ship it"]);
    await docket(["done", did("ENG-42#1")]);
    const html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.match(
      html,
      /data-key="t-ENG-42"[\s\S]*?<span class="t-progress"><svg class="ring"[\s\S]*?<span class="pct">50%<\/span>/,
    );
    const ticket = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(ticket, /<span class="t-progress big"><span class="bar"><span style="width:50%">/);
  });

  test("a done ticket's progress is complete, with or without steps", async () => {
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["step", "add", "ENG-42", "ship it"]);
    await docket(["done", did("ENG-42#1")]);
    await docket(["set", "ENG-42", "dir", "done"]);
    await docket(["set", "ENG-7", "dir", "done"]);
    const html = await (await fetch(`${server.url}/?tab=tickets&part=1`)).text();
    assert.match(
      html,
      /data-key="t-ENG-42"[\s\S]*?<span class="t-progress complete"><svg class="ring complete"[\s\S]*?<span class="pct">100%<\/span><span class="chip tone-grey steps-n">1\/2<\/span>/,
    );
    assert.match(
      html,
      /data-key="t-ENG-7"[\s\S]*?<span class="t-progress complete"><svg class="ring complete"[\s\S]*?<span class="pct">100%<\/span><\/span>/,
    );
    const ticket = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(ticket, /<span class="t-progress big complete"><span class="bar"><span style="width:100%">/);
  });

  test("retired dashboard keys are refused and say why", async () => {
    for (const [key, value, why] of [
      ["layout", '{"top":["overview"],"left":["activity"],"right":[]}', "the dashboard layout is fixed"],
      ["hiddenBlocks", '["activity"]', "the dashboard layout is fixed"],
      ["progressStyle", '"half"', "lists show a ring, the ticket a bar"],
    ] as const) {
      let err = "";
      const io: Io = {
        stdout: () => {},
        stderr: (text) => {
          err += text;
        },
        readStdin: () => "",
        env: { DOCKET_DB: dbFile, DOCKET_URL: server.url },
        now: () => new Date(),
      };
      assert.equal(await run(["config", key, value], io), 1);
      assert.equal(err, `${key} is gone: ${why}`);
      const api = await setConfigKey(key, value);
      assert.equal(api.status, 400);
      assert.match(await api.text(), new RegExp(`${key} is gone: ${why}`));
    }
  });

  test("pages carry the Docket name and logo", async () => {
    const home = await (await fetch(`${server.url}/`)).text();
    assert.match(home, /<title>Docket<\/title>/);
    assert.match(home, /<a class="brand" href="\/"><span class="logo"><svg [^>]*>[\s\S]*?<\/svg><\/span>Docket/);
    const settings = await fetch(`${server.url}/settings`, { redirect: "manual" });
    assert.equal(settings.status, 302);
    assert.equal(settings.headers.get("location"), "/?panel=settings");
  });

  test("intervals are sliders that show the stored value, also one between steps", async () => {
    assert.equal((await setConfigKey("syncEvery", '"3h"')).status, 200);
    assert.equal((await setConfigKey("awayEvery", '"47m"')).status, 200);
    const html = await (await fetch(`${server.url}/settings?part=1`)).text();
    const sync =
      /<input type="range"[^>]*data-config-slider="syncEvery"[^>]*><span class="slider-text">3 hours<\/span>/.exec(
        html,
      )?.[0] ?? "";
    assert.match(sync, /max="27" value="19"/);
    assert.match(html, /data-config-slider="awayEvery"[^>]*><span class="slider-text">47 min<\/span>/);
    assert.match(html, /data-config-slider="backupKeep"[^>]*><span class="slider-text">14 backups<\/span>/);
    assert.doesNotMatch(
      html,
      /data-config="(syncEvery|fetchEvery|awayAfter|awayEvery|watchFor|backupEvery|backupKeep)"/,
    );
  });

  test("a setting that only matters while a switch is on is off with it", async () => {
    const offRow = (html: string, label: string) =>
      new RegExp(`<div class="set-row off" inert><span class="set-label">${label}</span>`).test(html);
    const settings = async () => (await fetch(`${server.url}/settings?part=1`)).text();
    let html = await settings();
    assert.ok(offRow(html, "Alert channels"));
    assert.ok(!offRow(html, "Skip repos"));
    assert.ok(!offRow(html, "Keep"));
    assert.equal((await setConfigKey("openSlackIn", '"app"')).status, 200);
    assert.equal((await setConfigKey("autoBackup", "false")).status, 200);
    assert.equal((await setConfigKey("fetch", '{"github":false}')).status, 200);
    html = await settings();
    assert.ok(offRow(html, "Keep"));
    assert.ok(offRow(html, "Skip repos"));
  });

  test("search finds tickets, items, steps and notes from one box", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "github",
        kind: "pr",
        url: "https://github.com/acme/web/pull/77",
        title: "Webhook retry jitter",
        ticket: "ENG-42",
        needs_me: true,
      }),
    );
    await docket(["step", "add", "ENG-7", "measure webhook latency"]);
    const find = async (q: string) =>
      (await (await call("GET", `/find?q=${encodeURIComponent(q)}`)).json()) as {
        kind: string;
        title: string;
        sub: string;
        href: string | null;
        out: string | null;
      }[];
    const sync = await find("sync login");
    assert.equal(sync[0]?.kind, "Ticket");
    assert.equal(sync[0]?.href, "/t/ENG-42");
    const migration = await find("migration");
    assert.ok(migration.some((h) => h.kind === "Ticket" && /\uE000migration\uE001/i.test(h.sub)));
    const hook = await find("webhook");
    assert.ok(
      hook.some((h) => h.kind === "Item" && h.href === "/t/ENG-42" && h.out === "https://github.com/acme/web/pull/77"),
    );
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "github",
        kind: "review_request",
        url: "https://github.com/acme/api/pull/5",
        title: "Webhook signer",
        needs_me: true,
      }),
    );
    const loose = (await find("signer")).find((h) => h.kind === "Item");
    const signer = query<{ id: number }>("SELECT id FROM item WHERE url = 'https://github.com/acme/api/pull/5'")[0]?.id;
    assert.equal(loose?.href, `/?item=${signer}`);
    assert.equal(loose?.out, "https://github.com/acme/api/pull/5");
    assert.ok(hook.some((h) => h.kind === "Step" && h.href === "/t/ENG-7"));
    assert.deepEqual(await find("   "), []);
    assert.ok(Array.isArray(await find('"%_\\')));
    const page = await (await fetch(`${server.url}/`)).text();
    assert.match(page, /data-search-box/);
    assert.doesNotMatch(page, /data-filter/);
    assert.match(
      await (await fetch(`${server.url}/?panel=settings`)).text(),
      /<a class="gear on" href="\/\?tab=inbox[^"]*" title="Settings" aria-label="Settings" aria-pressed="true">/,
    );
  });

  test("search puts the ticket whose id is typed first, then ids and titles that start with it", async () => {
    await docket(["ticket-new", "ENG-420", "Retry export"]);
    for (let i = 0; i < 35; i++) await docket(["log", "ENG-7", `asked about ENG-42 again ${i}`]);
    await docket(["step", "add", "ENG-7", "ENG-42 handover"]);
    const find = async (q: string) =>
      ((await (await call("GET", `/find?q=${encodeURIComponent(q)}`)).json()) as { kind: string; title: string }[]).map(
        (h) => `${h.kind} ${h.title}`,
      );
    const exact = await find("ENG-42");
    assert.deepEqual(exact.slice(0, 3), [
      "Ticket ENG-42 Sync login sessions across devices",
      "Ticket ENG-420 Retry export",
      "Step ENG-42 handover",
    ]);
    assert.ok(exact.slice(3).some((h) => h.startsWith("Log ")));
    assert.deepEqual((await find("eng-4")).slice(0, 2).sort(), [
      "Ticket ENG-42 Sync login sessions across devices",
      "Ticket ENG-420 Retry export",
    ]);
  });

  test("with a second Slack workspace, Slack rows, waits and channel chips name their workspace", async () => {
    await docket(
      ["item", "put", "--stdin"],
      [
        { url: "https://acme.slack.com/archives/C01/p1763440000123456", author: "ana" },
        { url: "https://beta.slack.com/archives/C70/p1763440000654321", author: "yui" },
      ]
        .map((i) => JSON.stringify({ source: "slack", kind: "message", title: "ping", needs_me: true, ...i }))
        .join("\n"),
    );
    await docket(["wait", "ENG-7", "ken", "https://beta.slack.com/archives/C70/p1763440000999999"]);
    const home = async () => (await fetch(`${server.url}/?part=1`)).text();
    const settings = async () => (await fetch(`${server.url}/settings?part=1`)).text();
    let html = await home();
    assert.match(html, /slack · ana/);
    assert.doesNotMatch(html, /slack · acme/);
    const ticket = async () => (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.doesNotMatch(await ticket(), /beta · (next|no reply yet)/);

    await docket(["slack", "add", "acme"]);
    await docket(["slack", "add", "beta"]);
    const db = new DatabaseSync(dbFile);
    saveTeam(db, { host: "beta.slack.com", id: "T0BETA" });
    db.prepare("INSERT OR REPLACE INTO config(key, value, updated_at) VALUES (?, ?, ?)").run(
      "slackAlertChannels",
      JSON.stringify([
        { id: "C07", name: "ops" },
        { id: "C70", name: "ops", team: "T0BETA" },
      ]),
      new Date().toISOString(),
    );
    db.close();
    html = await home();
    const filter = (ws: string) =>
      `<button type="button" class="ws-filter" data-ws-filter="${ws}" title="Show only ${ws} in Slack rows">${ws}</button>`;
    assert.ok(html.includes(`slack · ${filter("acme")} · ana`));
    assert.ok(html.includes(`slack · ${filter("beta")} · yui`));
    assert.match(html, /<li data-open="[^"]*" class="need[^"]*" data-key="l-item-\d+"[^>]*data-ws="beta">/);
    assert.match(await ticket(), /data-ws-filter="beta"[^>]*>beta<\/button> · (next|no reply yet)/);
    const page = await settings();
    assert.ok(page.includes('<span class="chip tone-grey">#ops · C70 · beta</span>'));
    assert.ok(page.includes('data-config-input="slackAlertChannels" data-list value="C07, beta:#ops"'));
    assert.ok(
      page.includes(
        '<span class="chip tone-red" title="Not read: not tied to a workspace. Save the list again, or write workspace:#name.">#ops · C07</span>',
      ),
    );
    assert.ok(!/<div class="set-row off" inert><span class="set-label">Alert channels/.test(page));
    assert.match(page, /data-act="slack-add" data-ask="Slack workspace name, e.g. acme"/);
    assert.match(page, /data-act="source-remove" data-name="slack-beta" data-confirm="Remove Slack beta\?"/);
    assert.match(page, /data-act="source-remove" data-name="slack-acme" data-confirm="Remove Slack acme\?"/);
    assert.doesNotMatch(page, /data-name="slack"/);
  });

  test("a one-line Slack row with a second workspace keeps its hover text plain", async () => {
    await docket(["slack", "add", "acme"]);
    await docket(["slack", "add", "beta"]);
    const url = "https://beta.slack.com/archives/C70/p1763440000654321";
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "slack",
        kind: "message",
        url,
        title: "check the export?",
        author: "yui",
        needs_me: true,
      }),
    );
    await docket(["draft", url, "reply", "--stdin"], "on it");
    await docket(["attach", url, "ENG-7"]);
    const html = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    const row = /<li class="need[^"]*one-line[^"]*" data-key="item-\d+"[\s\S]*?<\/li>/.exec(html)?.[0] ?? "";
    assert.match(row, /<span class="need-main" title="slack · beta · yui · draft reply"><span class="need-line">/);
    assert.doesNotMatch(row, /Slack rows">beta<\/button> · yui">/);
  });

  test("Settings adds and removes a Slack workspace like docket slack add and remove", async () => {
    const call = (path: string, body: object = {}) =>
      fetch(`${server.url}/api/v1${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    assert.equal((await call("/slack/workspaces", { name: "gamma" })).status, 200);
    assert.equal(await docket(["config", "slackWorkspaces"]), 'slackWorkspaces = ["gamma"]');
    assert.match(await docket(["config", "fetch"]), /"slack-gamma":true/);
    assert.match(await (await fetch(`${server.url}/settings?part=1`)).text(), /Slack gamma/);
    assert.equal((await call("/slack/workspaces", { name: "Bad Name" })).status, 400);
    assert.equal((await call("/sources/slack-gamma/remove")).status, 200);
    assert.equal(await docket(["config", "slackWorkspaces"]), "slackWorkspaces = []");
    assert.doesNotMatch(await docket(["config", "fetch"]), /slack-gamma/);
  });

  test("in app mode a Slack message keeps its permalink, a channel and Linear open in the app, and Open matches", async () => {
    await docket(["config", "openSlackIn", '"app"']);
    const db = new DatabaseSync(dbFile);
    saveTeam(db, { host: "acme.slack.com", id: "T0TEST1" });
    db.close();
    await docket(["config", "openLinearIn", '"app"']);
    const message = "https://acme.slack.com/archives/C01ABC/p1763440000123456";
    await docket(
      ["item", "put", "--stdin"],
      [
        { source: "slack", kind: "message", url: message, title: "ping", needs_me: true },
        { source: "linear", kind: "issue", url: "https://linear.app/acme/issue/ENG-9", title: "bug", needs_me: true },
      ]
        .map((i) => JSON.stringify(i))
        .join("\n"),
    );
    await docket(["log", "ENG-7", "--ref", "https://acme.slack.com/archives/C01ABC"]);
    await docket(["log", "ENG-7", "--ref", "https://other.slack.com/archives/C09XYZ"]);
    const html = await wholePage(`${server.url}/?part=1`);
    assert.match(html, new RegExp(`<a class="need-title" href="${message}" target="_blank"`));
    assert.match(html, new RegExp(`data-href="${message}"[\\s\\S]*?data-open="${message}"`));
    assert.match(
      html,
      /data-href="linear:\/\/acme\/issue\/ENG-9"[\s\S]*?data-open="linear:\/\/acme\/issue\/ENG-9"[\s\S]*?data-copy="https:\/\/linear.app\/acme\/issue\/ENG-9"/,
    );
    const page = await wholePage(`${server.url}/t/ENG-7?part=1`);
    assert.match(page, /href="slack:\/\/channel\?team=T0TEST1&amp;id=C01ABC"/);
    assert.match(page, /href="https:\/\/other\.slack\.com\/archives\/C09XYZ" target="_blank"/);
  });

  test("the page script declares no global that hides a browser function", () => {
    const script = readFileSync(new URL("../src/web/app.js", import.meta.url), "utf8");
    for (const name of [
      "open",
      "close",
      "print",
      "alert",
      "confirm",
      "prompt",
      "find",
      "focus",
      "blur",
      "stop",
      "scroll",
      "fetch",
      "postMessage",
    ]) {
      assert.doesNotMatch(script, new RegExp(`^(async )?function ${name}\\(`, "m"), name);
    }
  });

  test("an item's avatar shows before its title on a one-line row, and the page may load it", async () => {
    const pic = "https://avatars.githubusercontent.com/u/1?s=40&v=4";
    await docket(
      ["item", "put", "--stdin"],
      [
        JSON.stringify({
          source: "github",
          kind: "review_request",
          url: "https://github.com/acme/web/pull/9",
          avatar: pic,
          needs_me: true,
        }),
        JSON.stringify({ source: "grafana", kind: "alert", ref: "alert-1", title: "API 5xx", needs_me: true }),
      ].join("\n"),
    );
    const index = await fetch(`${server.url}/`);
    const html = await index.text();
    assert.match(
      html,
      /<span class="need-line">(?:<span class="verb verb-inline">[^<]*<\/span>)?<img class="avatar" src="https:\/\/avatars\.githubusercontent\.com\/u\/1\?s=40&amp;v=4"[^>]*><a class="need-title"/,
    );
    assert.match(
      html,
      /<span class="need-sub"><span class="sub-text"><span class="unplaced">Unplaced<\/span> · grafana/,
    );
    assert.match(
      index.headers.get("content-security-policy") ?? "",
      /img-src 'self' data: https:\/\/avatars\.githubusercontent\.com /,
    );
  });

  test("text from the DB is escaped", async () => {
    await docket(["ticket-new", "NEW-xss", "<script>alert(1)</script>"]);
    const html = await (await fetch(`${server.url}/?tab=tickets&t=NEW-xss`)).text();
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(listBody(html), /<span class="t-title">&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/span>/);
    assert.match(rightPane(html), /<h1>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h1>/);
  });

  test("a foreign Host or a missing token is refused", async () => {
    assert.equal(await rawGet("/", "evil.example:80"), 403);
    const port = new URL(server.url).port;
    assert.equal(await rawGet("/", `localhost:${port}`), 200);
    assert.equal((await call("POST", "/items/1/close", {}, "wrong")).status, 401);
  });

  test("without --lan-host the dashboard has no phone link and a LAN name is refused", async () => {
    assert.equal(await rawGet("/", `air.test:${new URL(server.url).port}`), 403);
    assert.doesNotMatch(await (await fetch(`${server.url}/settings?part=1`)).text(), /set-label">Phones</);
  });

  test("the token is kept in a file only the user can read and survives a restart", async () => {
    const file = join(dir, "token");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, "utf8").trim(), server.token);
    const first = server.token;
    await server.close();
    server = await serve({ dbPath: dbFile, port: 0, now: () => new Date(), env: process.env, fetchers: [] });
    assert.equal(server.token, first);
    assert.equal((await call("POST", "/items/1/close", {}, first)).status, 200);

    await server.close();
    chmodSync(file, 0o644);
    await assert.rejects(
      async () => serve({ dbPath: dbFile, port: 0, now: () => new Date(), env: process.env, fetchers: [] }),
      /token is readable by others: chmod 600/,
    );
    chmodSync(file, 0o600);
    writeFileSync(file, "not a token\n");
    await assert.rejects(
      async () => serve({ dbPath: dbFile, port: 0, now: () => new Date(), env: process.env, fetchers: [] }),
      /does not hold a docket token/,
    );
    rmSync(file);
    server = await serve({ dbPath: dbFile, port: 0, now: () => new Date(), env: process.env, fetchers: [] });
    assert.notEqual(server.token, first);
  });

  test("actions write through the same functions as the CLI", async () => {
    const review = JSON.stringify({
      source: "github",
      kind: "review_request",
      url: "https://github.com/acme/web/pull/9",
      needs_me: true,
    });
    await docket(["item", "put", "--stdin"], review);
    const id = /^d#(\d+)/.exec(await itemsOf("--needs-me"))?.[1] ?? "";
    const page = await (await fetch(`${server.url}/`)).text();
    assert.match(page, /data-act="item-done" data-id="\d+"/);
    assert.match(
      page,
      /<details class="menu"[^>]*><summary class="ic ic-more"[^>]*>[\s\S]*?<div class="menu-pop">[\s\S]*?data-act="item-snooze" data-id="\d+" data-for="1h"/,
    );
    assert.equal((await call("POST", `/items/${id}/snooze`, { for: "1h" })).status, 200);
    assert.equal(await itemsOf("--needs-me"), "no items");
    const db = new DatabaseSync(dbFile);
    const row = db.prepare("SELECT snoozed_until FROM item WHERE id = ?").get(Number(id)) as { snoozed_until: string };
    db.close();
    const minutes = (Date.parse(row.snoozed_until) - Date.now()) / 60000;
    assert.ok(minutes > 58 && minutes <= 60, `snoozed ${minutes} minutes`);
    assert.equal((await call("POST", `/items/${id}/snooze`, { for: "soon" })).status, 400);
    assert.equal((await call("POST", `/items/${id}/close`, {})).status, 200);
    assert.match(await itemsOf("--all"), /pull\/9 \| ask: Review\? \(no answer yet\) \| closed$/m);

    await docket(["draft", "ENG-7", "ask product", "--stdin"], "Can we cap exports?");
    assert.equal(
      (await call("POST", `/tickets/ENG-7/drafts/${encodeURIComponent("ask product")}/posted`, {})).status,
      200,
    );
    assert.match(await draftsOf("ENG-7"), /ask product \| posted \| .* \| wording pending/);

    const bad = await call("POST", "/waits/42/close", {});
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /no open wait 42/);
    assert.equal((await call("POST", "/nope", {})).status, 404);
  });

  test("every dashboard click that changes state can be taken back", async () => {
    const json = async (r: Promise<Response>) => {
      const res = await r;
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as Record<string, unknown>;
    };
    const ticket = async (id: string) => (await json(call("GET", `/tickets/${id}`))) as { gate: string | null };
    const gate = (await ticket("ENG-42")).gate;
    await json(call("POST", "/tickets/ENG-42/gate", { answer: "yes" }));
    await json(call("POST", "/tickets/ENG-42/gate/reopen", {}));
    assert.equal((await ticket("ENG-42")).gate, gate);
    assert.doesNotMatch(await eventsOf("ENG-42", "--full"), /Yes: /);
    assert.equal((await call("POST", "/tickets/ENG-42/gate/reopen", {})).status, 400);

    const wait = await json(
      call("POST", "/waits", {
        ticket: "ENG-7",
        who: "ana",
        url: "https://acme.slack.com/archives/C1/p9",
        ping_after: "1h",
      }),
    );
    const pinged = await json(call("POST", `/waits/${wait.id}/pinged`, { for: "tomorrow" }));
    assert.deepEqual(pinged.before, { ping_after: wait.ping_after, pinged_at: null });
    assert.match(await eventsOf("ENG-7", "--full"), /Pinged ana/);
    await json(call("POST", `/waits/${wait.id}/unpinged`, { ping_after: wait.ping_after }));
    assert.doesNotMatch(await eventsOf("ENG-7", "--full"), /Pinged ana/);
    assert.match(waitsText(dbFile, new Date()), /ana/);

    await docket(["draft", "ENG-7", "tell qa", "--stdin"], "fix is on staging");
    const later = await json(call("POST", "/tickets/ENG-7/drafts/tell%20qa/later", { for: "4h" }));
    assert.deepEqual(later.before, { send_at: null });
    await json(call("POST", "/tickets/ENG-7/drafts/tell%20qa/send-at", {}));
    assert.equal(/tell qa \| draft(?! .*send)/.test(draftsOf("ENG-7")), true);

    const sent = { sent_text: "fix is live on staging", sent_ref: "https://acme.slack.com/archives/C1/p10" };
    await json(call("POST", "/tickets/ENG-7/drafts/tell%20qa/match", sent));
    const asked = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(asked, /data-act="match" data-ticket="ENG-7" data-label="tell qa" data-text="fix is live on staging"/);
    await json(call("POST", "/tickets/ENG-7/drafts/tell%20qa/match", { answer: "yes" }));
    await json(call("POST", "/tickets/ENG-7/drafts/tell%20qa/unposted", {}));
    await json(call("POST", "/tickets/ENG-7/drafts/tell%20qa/match", sent));
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), /data-key="l-match-ENG-7-tell qa"/);
  });

  test("a write from another process reaches open pages as a change event", async () => {
    const events = await fetch(`${server.url}/events`);
    const reader = events.body?.getReader();
    assert.ok(reader);
    const decoder = new TextDecoder();
    let seen = "";
    const changed = (async () => {
      while (!seen.includes("event: change")) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += decoder.decode(value);
      }
    })();
    await docket(["log", "ENG-7", "written elsewhere"]);
    await Promise.race([changed, new Promise((_, reject) => setTimeout(() => reject(new Error("no change")), 2000))]);
    await reader.cancel();
  });

  test("Sync of sources with no source on fails and names the setting", async () => {
    assert.equal((await call("POST", "/sync", {})).status, 202);
    const failed = await waitFor(async () => {
      const s = await syncState();
      return s.status === "running" ? undefined : s;
    });
    assert.deepEqual([failed.status, failed.detail], ["failed", "no source is on (docket config set fetch <json>)"]);
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      html,
      /<div class="sync"><button type="button" class="ic ic-sync sync-btn sync-bad" data-act="sync" data-what="sources" title="Sync sources"/,
    );
    assert.equal((await call("POST", "/sync", { what: "everything" })).status, 400);
  });

  test("Sync of the agent runs the configured command once at a time with DOCKET_DB and DOCKET_URL set, and reports failure", async () => {
    const db = new DatabaseSync(dbFile);
    const setCommand = (argv: string[]) =>
      db.prepare("INSERT OR REPLACE INTO config(key, value) VALUES ('syncCommand', ?)").run(JSON.stringify(argv));
    setCommand([
      "node",
      "-e",
      "setTimeout(() => process.stdout.write(process.env.DOCKET_DB + ' ' + process.env.DOCKET_URL), 300)",
    ]);
    assert.equal((await call("POST", "/sync", { what: "agent" })).status, 202);
    assert.equal((await call("POST", "/sync", {})).status, 409);
    const running = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      running,
      /class="ic ic-sync sync-btn sync-busy" data-act="sync" data-what="sources" title="Syncing" aria-label="Syncing" disabled>/,
    );
    assert.match(running, /<button type="button" data-act="sync" data-what="all" disabled>/);
    const finished = await waitFor(async () => {
      const s = await syncState();
      return s.status === "running" ? undefined : s;
    });
    assert.deepEqual([finished.status, finished.detail], ["finished", `${dbFile} ${server.url}`]);
    assert.match(
      await (await fetch(`${server.url}/?part=1`)).text(),
      /<div class="sync"><button type="button" class="ic ic-sync sync-btn sync-ok" data-act="sync" data-what="sources" title="Sync sources"/,
    );

    setCommand(["node", "-e", "console.error('no connector'); process.exit(3)"]);
    assert.equal((await call("POST", "/sync", { what: "agent" })).status, 202);
    const failed = await waitFor(async () => {
      const s = await syncState();
      return s.status === "running" ? undefined : s;
    });
    db.close();
    assert.deepEqual([failed.status, failed.detail], ["failed", "exit 3: no connector"]);
    const shown = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(shown, /class="ic ic-sync sync-btn sync-bad"[^>]*title="Sync sources"/);
    const row = keyRow(listBody(shown), "l-fail-agent");
    assert.match(
      row,
      /class="need tone-red" data-key="l-fail-agent"[\s\S]*?>Failed<[\s\S]*?Agent sync[\s\S]*?exit 3: no connector/,
    );
    assert.match(row, /data-act="sync" data-what="agent"[^>]*><svg[^>]*>[\s\S]*?<\/svg><span>Run agent<\/span>/);
    assert.doesNotMatch(row, /data-act="pin"/);
  });

  test("auto sync runs the agent once the interval passes, and not when auto sync is off", async () => {
    await server.close();
    let clock = new Date("2026-08-05T09:00:00Z");
    const db = new DatabaseSync(dbFile);
    db.prepare("INSERT OR REPLACE INTO config(key, value) VALUES ('syncCommand', ?)").run(
      JSON.stringify(["node", "-e", "process.stdout.write('auto')"]),
    );
    db.prepare("INSERT OR REPLACE INTO config(key, value) VALUES ('autoSync', 'true')").run();
    db.close();
    server = await serve({
      dbPath: dbFile,
      port: 0,
      now: () => clock,
      env: process.env,
      autoSyncCheckMs: 20,
      fetchers: [],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await syncState()).status, "idle");
    clock = new Date("2026-08-05T13:01:00Z");
    const ran = await waitFor(async () => {
      const s = await syncState();
      return s.status === "finished" ? s : undefined;
    });
    assert.equal(ran.detail, "auto");

    await docket(["config", "autoSync", "false"]);
    clock = new Date("2026-08-05T18:00:00Z");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await syncState()).at, ran.at);
    assert.equal((await setConfigKey("syncEvery", '"9h"')).status, 400);
  });

  test("the last agent run survives a restart, so auto sync waits only the rest of the interval", async () => {
    await server.close();
    let clock = new Date("2026-08-05T09:00:00Z");
    const db = new DatabaseSync(dbFile);
    db.prepare("INSERT OR REPLACE INTO config(key, value) VALUES ('syncCommand', ?)").run(
      JSON.stringify(["node", "-e", "process.stdout.write('restarted')"]),
    );
    db.prepare("INSERT OR REPLACE INTO config(key, value) VALUES ('autoSync', 'true')").run();
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('agent', ?)").run(
      JSON.stringify({ status: "finished", at: "2026-08-05T06:00:00Z", detail: "before" }),
    );
    db.close();
    const start = () =>
      serve({ dbPath: dbFile, port: 0, now: () => clock, env: process.env, autoSyncCheckMs: 20, fetchers: [] });
    server = await start();
    clock = new Date("2026-08-05T09:30:00Z");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await syncState()).status, "idle");
    clock = new Date("2026-08-05T10:00:00Z");
    const ran = await waitFor(async () => {
      const s = await syncState();
      return s.status === "finished" ? s : undefined;
    });
    assert.equal(ran.detail, "restarted");

    await server.close();
    clock = new Date("2026-08-05T12:00:00Z");
    server = await start();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await syncState()).status, "idle");
    clock = new Date("2026-08-05T14:01:00Z");
    await waitFor(async () => ((await syncState()).status === "finished" ? true : undefined));
    await docket(["config", "autoSync", "false"]);
  });
});

describe("api v1", () => {
  test("every route needs the token, and the OpenAPI document and MCP endpoint are gone", async () => {
    const bare = await fetch(`${server.url}/api/v1/tickets`);
    assert.equal(bare.status, 401);
    assert.match(((await bare.json()) as { error: string }).error, /Authorization: Bearer/);
    assert.equal((await fetch(`${server.url}/api/v1/openapi.json`)).status, 401);
    const auth = { authorization: `Bearer ${server.token}` };
    assert.equal((await fetch(`${server.url}/api/v1/openapi.json`, { headers: auth })).status, 404);
    assert.equal((await fetch(`${server.url}/mcp`, { method: "POST", headers: auth, body: "{}" })).status, 404);
  });

  test("reads return the CLI's JSON, or its text with Accept: text/plain", async () => {
    const json = (await (await call("GET", "/tickets/ENG-42")).json()) as { ticket: { id: string } };
    assert.equal(json.ticket.id, "ENG-42");
    const text = await fetch(`${server.url}/api/v1/tickets/ENG-42`, {
      headers: { authorization: `Bearer ${server.token}`, accept: "text/plain" },
    });
    assert.equal(text.headers.get("x-docket-exit"), "0");
    assert.equal(await text.text(), await docket(["ticket", "ENG-42"]));
  });

  test("bodies are checked against the route's fields", async () => {
    const error = async (r: Response) => ((await r.json()) as { error: string }).error;
    assert.match(await error(await call("POST", "/tickets/ENG-42/events", { txt: "x" })), /unknown body field txt/);
    assert.match(await error(await call("POST", "/tickets/ENG-42/events", {})), /give text, url or both/);
    assert.match(await error(await call("POST", "/tickets/ENG-42/events", { text: 3 })), /text must be a string/);
    assert.match(await error(await call("POST", "/tickets/ENG-42/events?text=x", {})), /JSON body, not the query/);
    assert.match(await error(await call("GET", "/plate?needs=1")), /unknown query field needs/);
    assert.equal((await call("DELETE", "/tickets/ENG-42")).status, 405);
    assert.equal((await call("GET", "/nope")).status, 404);
    assert.equal((await call("POST", "/tickets/ENG-42/events", { text: "from the api" })).status, 200);
    assert.match(await eventsOf("ENG-42", "-n", "1"), /from the api$/);
  });

  test("a ticket patch is all or nothing", async () => {
    const before = await docket(["ticket", "ENG-42"]);
    const bad = await call("PATCH", "/tickets/ENG-42", { owner: "ana", status: "x".repeat(300) });
    assert.equal(bad.status, 400);
    assert.equal(await docket(["ticket", "ENG-42"]), before);
    const ok = await call("PATCH", "/tickets/ENG-42", { owner: "ana", dir: "todo" });
    assert.equal(ok.status, 200);
    assert.match(await docket(["ticket", "ENG-42"]), /^ENG-42 d#1 \| todo \|[\s\S]*owner: ana/);
    const gone = await call("PATCH", "/tickets/ENG-42", { next: "ship it" });
    assert.equal(gone.status, 400);
    assert.match(await gone.text(), /next is gone/);
  });

  test("items go in as a batch and waits close by thread url", async () => {
    const put = await call("POST", "/items", {
      items: [
        { source: "github", kind: "review_request", url: "https://github.com/acme/web/pull/1", needs_me: true },
        { source: "slack", kind: "thread", url: "https://acme.slack.com/archives/C1/p1" },
      ],
    });
    assert.equal(put.status, 200);
    assert.match(await itemsOf("--needs-me"), /pull\/1/);
    const url = "https://acme.slack.com/archives/C1/p1";
    assert.equal((await call("POST", "/waits", { ticket: "ENG-42", who: "ana", url, ping_after: "1d" })).status, 200);
    assert.equal((await call("POST", `/waits/${encodeURIComponent(url)}/close`, {})).status, 200);
    assert.match(waitsText(dbFile, new Date()), /no open waits|^$/);
  });
});

describe("send later", () => {
  test("a draft due to send is a Send row under Inbox, a later one stays on its ticket page only", async () => {
    await docket(["draft", "ENG-7", "due now", "--stdin", "--send-at", "1m"], "ping product");
    await docket(["draft", "ENG-7", "for later", "--stdin", "--send-at", "2099-12-31 12:00"], "year end");
    const db = new DatabaseSync(dbFile);
    db.prepare("UPDATE draft SET send_at = ? WHERE label = 'due now'").run(new Date(Date.now() - 60_000).toISOString());
    db.close();
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const reply = verbRows(html, "Send");
    assert.match(reply, /data-key="l-send-ENG-7-due now"[\s\S]*?data-copy="ping product"/);
    assert.match(
      reply,
      /data-fold-key="nfold-l-send-ENG-7-due now">(?:(?!<\/li>)[\s\S])*<div class="n-more"><div class="n-body md"><p>ping product<\/p><\/div><\/div>/,
    );
    assert.match(reply, /data-act="sent" data-ticket="ENG-7" data-label="due now"/);
    assert.match(reply, /data-act="draft-later" data-ticket="ENG-7" data-label="due now" data-for="tomorrow"/);
    assert.match(reply, /<li data-open="[^"]*" class="need tone-teal" data-key="l-send-ENG-7-due now"/);
    assert.equal((await call("PUT", `/pins/${encodeURIComponent("send-ENG-7-due now")}`, { on: true })).status, 200);
    assert.match(
      verbRows(await (await fetch(`${server.url}/?part=1`)).text(), "Send"),
      /class="need tone-teal pinned"/,
    );
    assert.doesNotMatch(listBody(html), /for later/);
    const items = async () =>
      /<section class="items-sec">[\s\S]*?<\/section>/.exec(
        await (await fetch(`${server.url}/t/ENG-7?part=1`)).text(),
      )?.[0] ?? "";
    assert.match(await items(), /data-key="td-for later"[^>]*>[\s\S]*?send 12-31 12:00[\s\S]*?year end/);
    const later = await call("POST", `/tickets/ENG-7/drafts/${encodeURIComponent("due now")}/later`, { for: "1h" });
    assert.equal(later.status, 200);
    const moved = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(listBody(moved), /due now/);
    assert.match(await items(), /data-key="td-due now"[^>]*>[\s\S]*?ping product/);
  });
  test("a draft for an item docket has no row is a Send row; an internal draft shows on its ticket page only", async () => {
    await docket(["draft", "https://github.com/acme/web/pull/150", "review", "--stdin"], "Looks good.");
    await docket(["draft", "ENG-7", "PR body", "--stdin", "--internal"], "Adds a cap.");
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      verbRows(html, "Send"),
      /<li class="need tone-teal" data-key="l-send-https:\/\/github.com\/acme\/web\/pull\/150-review"/,
    );
    assert.doesNotMatch(html, /PR body/);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(page, /data-key="td-PR body"/);
    await docket(["draft", "ENG-7", "PR body", "--stdin"], "Adds a cap, configurable.");
    assert.doesNotMatch(await (await fetch(`${server.url}/?part=1`)).text(), /PR body/);
    assert.equal((await call("PUT", "/tickets/ENG-7/drafts/PR%20body", { body: "x", internal: false })).status, 200);
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), /data-key="l-send-ENG-7-PR body"/);
  });

  test("a ticket page hides empty parts: no tracker link, no dash rows, a dash for empty sections, its only note open", async () => {
    await docket(["ticket-new", "ENG-90", "Spec the cap"]);
    await docket(["note-save", "ENG-90", "Design", "--stdin"], "## Problem\nExports loop.");
    const page = await (await fetch(`${server.url}/t/ENG-90?part=1`)).text();
    const empty = (html: string, cls: string) =>
      new RegExp(
        `<section class="${cls}"><div class="sec-head">(?:(?!</section>)[\\s\\S])*?</div><p class="empty">—</p></section>`,
      ).test(html);
    assert.doesNotMatch(page, /class="(links|head-link)"/);
    assert.doesNotMatch(page, /<dd><span class="muted">–<\/span><\/dd>/);
    assert.doesNotMatch(page, /<dt>Approve\?<\/dt>/);
    assert.ok(empty(page, "steps-sec"));
    assert.ok(empty(page, "items-sec"));
    assert.doesNotMatch(page, /class="(files-sec|waits-sec|drafts|none-line)"/);
    assert.match(page, /<li class="need tone-grey open" data-key="note-Design"/);
    assert.match(
      page,
      /data-key="note-Design"[\s\S]*?<button type="button" class="ic ic-copy"[^>]*data-copy="## Problem\nExports loop."/,
    );
    assert.doesNotMatch(page, /Open as GitHub issue/);

    await docket(["step", "add", "ENG-90", "write the spec"]);
    await docket(["note-save", "ENG-90", "Notes", "--stdin"], "x");
    const more = await (await fetch(`${server.url}/t/ENG-90?part=1`)).text();
    assert.ok(!empty(more, "steps-sec"));
    assert.match(more, /<ol class="rows steps">[\s\S]*?write the spec/);
    assert.ok(empty(more, "items-sec"));
    assert.match(more, /<li class="need tone-grey" data-key="note-Design"/);
    const tracked = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(
      tracked,
      /<dt>Links<\/dt><dd class="links"><a class="head-link" href="https:\/\/tracker.example.com\/acme\/issue\/ENG-42"[^>]*>Tracker ↗<\/a>/,
    );
  });
  test("a note opens as a GitHub issue in the ticket's repo or issueRepo; a body too long for a link is copied", async () => {
    await docket(["note-save", "ENG-42", "Design", "--stdin"], "Keep tokens in a cookie.");
    const page = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(
      page,
      /data-open="https:\/\/github.com\/acme\/web\/issues\/new\?title=ENG-42%3A%20Design&amp;body=Keep%20tokens%20in%20a%20cookie\."><svg[^>]*>[\s\S]*?<\/svg><span>Open as GitHub issue<\/span>/,
    );
    await docket(["ticket-new", "ENG-91", "No repo"]);
    await docket(["note-save", "ENG-91", "Long", "--stdin"], "word ".repeat(3000));
    assert.equal((await setConfigKey("issueRepo", '"acme/specs"')).status, 200);
    const long = await (await fetch(`${server.url}/t/ENG-91?part=1`)).text();
    assert.match(
      long,
      /data-copy="(word ){3000}"[^>]*data-open="https:\/\/github.com\/acme\/specs\/issues\/new\?title=ENG-91%3A%20Long"><svg[^>]*>[\s\S]*?<\/svg><span>Open as GitHub issue \(body copied/,
    );
    assert.equal((await setConfigKey("issueRepo", '"not a repo"')).status, 400);
    assert.equal((await setConfigKey("issueRepo", '""')).status, 200);
  });

  test("a Send row's title opens its thread and its copy icon copies the draft; one with no thread says no link", async () => {
    await docket(
      ["draft", "ENG-7", "reply owners", "--stdin", "--item", "https://acme.slack.com/archives/C1/p1700000000000100"],
      "Done, see #12.",
    );
    await docket(["draft", "ENG-7", "post in ops", "--stdin", "--channel", "#ops"], "Deploying now.");
    const reply = verbRows(await (await fetch(`${server.url}/?part=1`)).text(), "Send");
    const linked = keyRow(reply, "l-send-ENG-7-reply owners");
    assert.match(linked, /<a class="need-title" href="https:\/\/acme.slack.com\/archives\/C1\/p1700000000000100"/);
    assert.match(
      linked,
      /<span class="rail">(?:<button[^>]*class="ic ic-(?:ok|undo)"[^>]*>[\s\S]*?<\/button>|<span class="ic ic-ok" aria-hidden="true"><\/span>)<button type="button" class="ic ic-copy"[^>]*data-copy="Done, see #12." data-hotkey="t">/,
    );
    assert.doesNotMatch(linked, /Copy &amp; open/);
    assert.doesNotMatch(linked, /no link/);
    const bare = keyRow(reply, "l-send-ENG-7-post in ops");
    assert.match(
      bare,
      /<span class="need-title">post in ops<\/span><span class="chip tone-grey"[^>]*>no link<\/span><\/span><span class="need-sub"><span class="sub-text"><a class="tid" href="\/t\/ENG-7" title="ENG-7">ENG-7<\/a> · #ops<\/span><\/span><\/span>\s*<span class="row-side"><span class="row-meta"><span class="row-stamp"[^>]*>[\s\S]*?<\/span><span class="row-id">d#\d+<\/span>/,
    );
    assert.doesNotMatch(bare, /Copy &amp; open/);
  });

  test("an item row with one draft copies the draft; with two, each draft has its own copy icon", async () => {
    await docket(
      ["item", "put", "--stdin"],
      '{"source":"github","kind":"review_request","url":"https://github.com/acme/web/pull/77","title":"Cap exports","needs_me":true}',
    );
    await docket(["draft", "https://github.com/acme/web/pull/77", "review", "--stdin"], "LGTM");
    let html = await (await fetch(`${server.url}/?part=1`)).text();
    const row = () => needRows(listBody(html)).find((r) => r.includes(">Cap exports<")) ?? "";
    assert.match(
      row(),
      /<span class="rail">(?:<button[^>]*class="ic ic-(?:ok|undo)"[^>]*>[\s\S]*?<\/button>|<span class="ic ic-ok" aria-hidden="true"><\/span>)<button type="button" class="ic ic-copy"[^>]*data-copy="LGTM" data-hotkey="t">/,
    );
    await docket(["draft", "https://github.com/acme/web/pull/77", "nit", "--stdin"], "rename it");
    html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(row(), /<span class="ask">[\s\S]*?data-copy="LGTM"><svg[\s\S]*?data-copy="rename it"><svg/);
    assert.match(
      row(),
      /<span class="rail">(?:<button[^>]*class="ic ic-(?:ok|undo)"[^>]*>[\s\S]*?<\/button>|<span class="ic ic-ok" aria-hidden="true"><\/span>)<button type="button" class="ic ic-copy"[^>]*data-copy="Cap exports" data-hotkey="t">/,
    );
  });

  test("plate lists what the human did on the dashboard since the last look, once", async () => {
    await docket(
      ["item", "put", "--stdin"],
      '{"source":"github","kind":"review_request","url":"https://github.com/acme/web/pull/9","title":"Fix login","needs_me":true}',
    );
    await docket(["draft", "ENG-7", "ask product", "--stdin"], "Can we cap exports?");
    await call("GET", "/plate");
    const human = (method: string, path: string, body: unknown) =>
      fetch(`${server.url}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${server.token}`,
          "x-docket-actor": "human",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const key = encodeURIComponent("https://github.com/acme/web/pull/9");
    assert.equal((await human("POST", `/items/${key}/close`, {})).status, 200);
    assert.equal((await call("POST", "/tickets/ENG-7/events", { text: "an agent wrote this" })).status, 200);
    assert.equal(
      (await human("POST", `/tickets/ENG-7/drafts/${encodeURIComponent("ask product")}/posted`, {})).status,
      200,
    );
    const plate = await (
      await fetch(`${server.url}/api/v1/plate`, {
        headers: { authorization: `Bearer ${server.token}`, accept: "text/plain" },
      })
    ).text();
    const section = plate.slice(plate.indexOf("From you:"));
    assert.match(section, /done: review_request Fix login/);
    assert.match(section, /ENG-7 sent draft "ask product"/);
    assert.doesNotMatch(section, /an agent wrote this/);
    const again = await (
      await fetch(`${server.url}/api/v1/plate`, {
        headers: { authorization: `Bearer ${server.token}`, accept: "text/plain" },
      })
    ).text();
    assert.doesNotMatch(again, /From you:/);
  });

  test("closing an item with more closes every listed item in one call", async () => {
    await docket(
      ["item", "put", "--stdin"],
      [
        '{"source":"github","kind":"review_request","url":"https://github.com/acme/web/pull/9","title":"Fix login","needs_me":true}',
        '{"source":"github","kind":"review_request","url":"https://github.com/acme/web/pull/10","title":"Fix logout","needs_me":true}',
        '{"source":"github","kind":"review_request","url":"https://github.com/acme/web/pull/11","title":"Later one","needs_me":true}',
      ].join("\n"),
    );
    await docket(["later", "item https://github.com/acme/web/pull/11", "--for", "1d"]);
    await docket(["draft", "ENG-7", "ask product", "--stdin"], "Can we cap exports?");
    const ids = async () =>
      query<{ id: number; url: string }>("SELECT id, url FROM item WHERE needs_me = 1 AND closed_at IS NULL")
        .filter((i) => /pull\/(9|10)$/.test(i.url))
        .map((i) => String(i.id))
        .sort();
    const [first, second] = await ids();
    const look = () =>
      fetch(`${server.url}/api/v1/plate`, {
        headers: { authorization: `Bearer ${server.token}`, accept: "text/plain" },
      }).then((r) => r.text());
    await look();

    const res = await fetch(`${server.url}/api/v1/items/${first}/close`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${server.token}`,
        "x-docket-actor": "human",
        "content-type": "application/json",
      },
      body: JSON.stringify({ more: [second] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await ids(), []);
    const plate = await look();
    assert.match(plate, /done: review_request Fix login/);
    assert.match(plate, /done: review_request Fix logout/);
  });
});

describe("backups", () => {
  test("docket backs up at start and on demand, restores in place, and shows a failed backup", async () => {
    const own = mkdtempSync(join(tmpdir(), "docket-backups-"));
    let clock = new Date("2026-08-06T00:00:00Z");
    const s = await serve({
      dbPath: join(own, "docket.db"),
      port: 0,
      now: () => clock,
      env: process.env,
      fetchers: [],
    });
    const req = (method: string, path: string, body?: unknown) =>
      fetch(`${s.url}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${s.token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const names = async () => ((await (await req("GET", "/backups")).json()) as { name: string }[]).map((b) => b.name);
    try {
      assert.deepEqual(await names(), ["docket-20260806-000000.db"]);
      assert.ok((await req("POST", "/tickets", { id: "ENG-1", title: "after the backup" })).ok);
      clock = new Date("2026-08-06T00:00:05Z");
      assert.ok((await req("POST", "/backups")).ok);
      assert.deepEqual(await names(), ["docket-20260806-000005.db", "docket-20260806-000000.db"]);

      clock = new Date("2026-08-06T00:00:10Z");
      const restored = await req("POST", "/backups/restore", { name: "docket-20260806-000000.db" });
      assert.deepEqual(await restored.json(), {
        restored: "docket-20260806-000000.db",
        saved: "docket-20260806-000010-before-restore.db",
      });
      assert.equal((await req("GET", "/tickets/ENG-1")).ok, false);
      clock = new Date("2026-08-06T00:00:15Z");
      assert.ok((await req("POST", "/backups/restore", { name: "docket-20260806-000010-before-restore.db" })).ok);
      assert.ok((await req("GET", "/tickets/ENG-1")).ok);
      assert.equal((await req("POST", "/backups/restore", { name: "../docket.db" })).status, 400);

      const settings = await (await fetch(`${s.url}/settings?part=1`)).text();
      assert.match(settings, /data-config-input="backupDir" value="" placeholder="[^"]*\/backups"/);
      assert.match(settings, /docket-20260806-000015-before-restore\.db · /);
      assert.equal((await req("PUT", "/config/backupDir", { value: "relative/dir" })).status, 400);
      assert.ok((await req("PUT", "/config/backupDir", { value: join(own, "docket.db") })).ok);
      clock = new Date("2026-08-06T00:00:20Z");
      assert.equal((await req("POST", "/backups")).ok, false);
      assert.match(
        await (await fetch(`${s.url}/?part=1`)).text(),
        /data-key="l-fail-backup"[\s\S]*?Backup<[\s\S]*?data-act="backup"><svg[^>]*>[\s\S]*?<\/svg><span>Back up now<\/span>/,
      );
    } finally {
      await s.close();
      rmSync(own, { recursive: true, force: true });
    }
  });
  test("the schedule backs up when the newest backup is older than backupEvery, unless switched off", async () => {
    const own = mkdtempSync(join(tmpdir(), "docket-backups-"));
    let clock = new Date("2026-08-06T00:00:00Z");
    const s = await serve({
      dbPath: join(own, "docket.db"),
      port: 0,
      now: () => clock,
      env: process.env,
      fetchers: [],
      backupCheckMs: 10,
    });
    const req = (method: string, path: string, body?: unknown) =>
      fetch(`${s.url}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${s.token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const count = async () => ((await (await req("GET", "/backups")).json()) as unknown[]).length;
    const settle = () => new Promise((r) => setTimeout(r, 60));
    try {
      assert.ok((await req("PUT", "/config/backupEvery", { value: "1h" })).ok);
      clock = new Date("2026-08-06T00:30:00Z");
      await settle();
      assert.equal(await count(), 1);
      clock = new Date("2026-08-06T01:30:00Z");
      await waitFor(async () => ((await count()) === 2 ? true : undefined));
      assert.ok((await req("PUT", "/config/autoBackup", { value: false })).ok);
      clock = new Date("2026-08-06T05:00:00Z");
      await settle();
      assert.equal(await count(), 2);
    } finally {
      await s.close();
      rmSync(own, { recursive: true, force: true });
    }
  });
});

describe("today", () => {
  async function home(query = ""): Promise<string> {
    return (await fetch(`${server.url}/?part=1${query}`)).text();
  }

  const log = async (query = "") => drawerBody(await home(`&panel=log${query}`));

  function title(html: string): string {
    return /<span class="log-day">([^<]+)<\/span>/.exec(html)?.[1] ?? "";
  }

  function step(html: string, label: string): string | null {
    const b = new RegExp(`<button type="button" class="ic" title="${label}"[^>]*>`).exec(html)?.[0];
    assert.ok(b, `no ${label} button`);
    return / disabled>$/.test(b) ? null : (/data-day="([^"]*)"/.exec(b)?.[1] ?? "");
  }

  function event(ts: string, ticket: string, kind: string, text: string, source = "agent"): void {
    const db = new DatabaseSync(dbFile);
    db.prepare("INSERT INTO event(ticket_id, ts, kind, text, source, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      ticket,
      ts,
      kind,
      text,
      source,
      new Date().toISOString(),
    );
    db.close();
  }

  test("rendering the home tabs writes nothing, so the page does not refresh itself in a loop", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "grafana", kind: "alert", ref: "a", title: "x", needs_me: true }),
    );
    const db = new DatabaseSync(dbFile);
    const version = () => (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    await home();
    const before = version();
    for (const tab of ["inbox", "tickets", "recurring", "prs", "log"]) await home(`&tab=${tab}`);
    await home();
    assert.equal(version(), before);
    db.close();
  });

  test("Inbox lists the plate's attention rows, each with its own controls, and no doing step", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "grafana", kind: "alert", ref: "alert-1", title: "API 5xx", needs_me: true }),
    );
    await askGate();
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["start", did("ENG-42#1")]);
    const html = await home();
    const list = listBody(html);
    assert.match(
      list,
      /^<div class="stack" role="tablist" data-tabs="inbox">[\s\S]*?<\/div><ul class="rows needs-list plate-list">/,
    );
    const alert = verbRows(html, "Alert");
    assert.match(alert, /API 5xx/);
    const group = /data-need-group="([a-z]+)"/.exec(alert)?.[1];
    assert.match(list, new RegExp(`<button type="button" role="tab" class="stack-part [^"]*" data-tab="${group}"`));
    assert.match(alert, /data-act="item-done"/);
    assert.match(alert, /data-act="pin" data-row="item-\d+"/);
    assert.match(
      alert,
      /<span class="need-sub"><span class="sub-text"><span class="unplaced">Unplaced<\/span> · grafana/,
    );
    const gate = keyRow(list, "l-gate-ENG-42");
    assert.match(gate, /data-act="gate" data-ticket="ENG-42" data-answer="yes"/);
    assert.match(gate, /^<li data-open="\/\?tab=inbox&amp;t=ENG-42&amp;row=gate-ENG-42" /);
    assert.doesNotMatch(list, /write the migration/);
    assert.match(
      rightPane(html),
      new RegExp(
        `<li class="need tone-grey doing" data-key="s-${stepN("ENG-42", 1)}"[\\s\\S]*?write the migration[\\s\\S]*?data-copy="d#\\d+"`,
      ),
    );
    const id = /data-key="l-item-(\d+)"/.exec(alert)?.[1];
    assert.equal([...html.matchAll(new RegExp(`data-key="(l-)?item-${id}"`, "g"))].length, 1);
  });

  test("the Log panel shows one day's events newest first; arrows step over empty days", async () => {
    event("2026-08-03 10:00", "ENG-42", "step", "step 1 done: write the migration");
    event("2026-08-03 11:00", "ENG-7", "log", "read the code");
    event("2026-08-05 09:00", "ENG-7", "decision", "cap exports at 10 a minute");
    const monday = await log("&day=2026-08-03");
    assert.equal(title(monday), "Mon 2026-08-03");
    assert.ok(monday.indexOf("read the code") > 0);
    assert.ok(monday.indexOf("read the code") < monday.indexOf("step 1 done: write the migration"));
    assert.doesNotMatch(monday, /cap exports/);
    assert.doesNotMatch(monday, /data-tabs=|>Open <b>|>Done <b>/);
    assert.equal(step(monday, "Next day"), "2026-08-05");
    assert.equal(drawerBody(await home("&day=2026-08-03")), monday);

    const tuesday = await log("&day=2026-08-04");
    assert.match(tuesday, /<p class="empty">Nothing logged on 2026-08-04<\/p>/);
    assert.equal(step(tuesday, "Previous day"), "2026-08-03");
    assert.equal(step(tuesday, "Next day"), "2026-08-05");

    const now = await log();
    assert.equal(title(now), "Today");
    assert.equal(step(now, "Next day"), null);
    assert.equal(step(now, "Previous day"), "2026-08-05");
    assert.equal(step(await log("&day=2026-08-05"), "Next day"), "");
  });

  test("a thread row unfolds to every reply it got, not only the newest", async () => {
    const thread = "https://acme.slack.com/archives/C1/p1700000000000900";
    const put = (title: string, body: string) =>
      docket(
        ["item", "put", "--stdin"],
        JSON.stringify({ source: "slack", kind: "thread", url: thread, title, body, author: "Shoma", needs_me: true }),
      );
    await put("Shoma answered: yes", "yes");
    await put("Shoma replied: and rotate it", "and rotate it");
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      html,
      /<div class="n-body md"><p><strong>Shoma<\/strong> · [^<]+<\/p><p>yes<\/p><p><strong>Shoma<\/strong> · [^<]+<\/p><p>and rotate it<\/p><\/div>/,
    );
  });

  test("the picked day survives a write and live refresh", async () => {
    event("2026-07-31 09:00", "ENG-42", "decision", "Yes: cookie, not header?", "human");
    await docket(["log", "ENG-42", "started the migration"]);
    const after = await log("&day=2026-07-31");
    assert.equal(title(after), "Fri 2026-07-31");
    assert.match(after, /cookie, not header/);
    assert.doesNotMatch(after, /started the migration/);
    const script = await (await fetch(`${server.url}/app.js`)).text();
    assert.match(script, /new URLSearchParams\(location\.search\);\s*params\.set\("part", "1"\)/);
  });
  test("a bad or future day falls back to today", async () => {
    for (const day of ["foo", "2026-13-40", "2026-02-30", "2999-01-01"]) {
      const res = await fetch(`${server.url}/?tab=log&day=${day}`);
      assert.equal(res.status, 200, day);
      assert.equal(title(drawerBody(await res.text())), "Today", day);
    }
  });
  test("find takes an item's id in every form", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "slack",
        kind: "message",
        url: "https://acme.slack.com/archives/C1/p1",
        title: "can you check the deploy",
        author: "mia",
        needs_me: true,
      }),
    );
    const id = query<{ id: number }>("SELECT id FROM item WHERE author = 'mia'")[0]?.id;
    for (const q of [`d#${id}`, `${id}`, `#${id}`, `item ${id}`, `item:${id}`, `item #${id}`]) {
      const found = (await (await call("GET", `/find?q=${encodeURIComponent(q)}`)).json()) as {
        title: string;
        sub: string;
      }[];
      assert.equal(found[0]?.title, "can you check the deploy", q);
      assert.match(found[0]?.sub ?? "", new RegExp(`^d#${id} · slack · mia`), q);
    }
  });
});

describe("home panes", () => {
  const page = async (path: string, cookie = "") => {
    const res = await fetch(`${server.url}${path}`, cookie === "" ? {} : { headers: { cookie } });
    return { html: await res.text(), cookie: res.headers.get("set-cookie") };
  };
  const shown = (html: string) => /<main class="split"([^>]*)>/.exec(html)?.[1] ?? "";
  const tabs = (html: string) =>
    [
      ...(/<nav class="home-tabs" role="tablist">([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "").matchAll(
        /<a class="tab( on)?" role="tab" aria-selected="(true|false)" data-home-tab="([a-z]+)" href="([^"]+)">([^<]+?)(?: <b>(\d+)<\/b>)?<\/a>/g,
      ),
    ].map((m) => ({ on: m[1] === " on" && m[2] === "true", tab: m[3], href: m[4], label: m[5], count: m[6] }));

  test("the tab bar links each tab with the open ticket and its count, and only the current tab's list renders", async () => {
    await docket(
      ["item", "put", "--stdin"],
      [
        JSON.stringify({ source: "grafana", kind: "alert", ref: "a-1", title: "API 5xx", needs_me: true }),
        JSON.stringify({
          source: "github",
          kind: "pr",
          url: "https://github.com/acme/web/pull/501",
          title: "pr 501",
          state: "approved",
          needs_me: true,
        }),
      ].join("\n"),
    );
    await docket(["ticket-new", "ENG-8", "Second todo", "--dir", "todo"]);
    const marks: Record<string, RegExp> = {
      inbox: /<ul class="rows needs-list plate-list">/,
      tickets: /<div class="tickets">/,
      recurring: /<p class="empty">No recurring tickets<\/p>/,
      prs: /data-group="prs:/,
      unplaced: /<p class="empty">No unplaced items<\/p>|<li data-open="\/\?tab=unplaced/,
    };
    const lists: Record<string, string> = {};
    for (const tab of Object.keys(marks)) {
      const { html } = await page(`/?tab=${tab}&t=ENG-7&part=1`);
      assert.match(shown(html), new RegExp(` data-tab="${tab}" data-ticket="ENG-7"$`));
      assert.match(html, new RegExp(`<div class="list-body" data-keep-scroll data-key="list-${tab}">`));
      const list = listBody(html);
      lists[tab] = list;
      assert.match(list, marks[tab] as RegExp, tab);
      for (const [other, mark] of Object.entries(marks)) if (other !== tab) assert.doesNotMatch(html, mark, other);
      const bar = tabs(html);
      assert.deepEqual(
        bar.map((b) => [b.tab, b.label, b.href, b.on]),
        [
          ["inbox", "Inbox", "/?tab=inbox&amp;t=ENG-7", tab === "inbox"],
          ["tickets", "Tickets", "/?tab=tickets&amp;t=ENG-7", tab === "tickets"],
          ["recurring", "Recurring", "/?tab=recurring&amp;t=ENG-7", tab === "recurring"],
          ["prs", "PRs", "/?tab=prs&amp;t=ENG-7", tab === "prs"],
          ["unplaced", "Unplaced", "/?tab=unplaced&amp;t=ENG-7", tab === "unplaced"],
        ],
      );
      assert.match(html, /data-home-tab="tickets" href="[^"]*">Tickets <b>\d+<\/b><\/a><a class="tab/, tab);
      if (tab === "tickets")
        assert.match(list, /^<div class="tickets"><div class="stack" role="tablist" data-tabs="tickets">/);
      else assert.doesNotMatch(list, /data-tabs="tickets"/);
    }
    const { html } = await page("/?tab=inbox&t=ENG-7&part=1");
    const counts = Object.fromEntries(tabs(html).map((b) => [b.tab, b.count === undefined ? null : Number(b.count)]));
    const needs = needRows(lists.inbox ?? "").length;
    assert.ok(needs >= 3);
    assert.deepEqual(counts, {
      inbox: needs,
      tickets: [...(lists.tickets ?? "").matchAll(/<li class="ticket" data-key="t-/g)].length,
      recurring: 0,
      prs: needRows(lists.prs ?? "").length,
      unplaced: needRows(lists.unplaced ?? "").length,
    });
    assert.equal(counts.tickets, 3);
    assert.equal(counts.prs, 2);
    assert.match(shown(html), new RegExp(`^ style="--list: 30%" data-needs-count="${needs}"`));
    assert.match(shown((await page("/?tab=nope&part=1")).html), / data-tab="inbox"/);
  });

  test("the right pane opens the first Inbox row's ticket, t= picks another, and a bare / reopens the last tab and ticket", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "grafana",
        kind: "alert",
        ref: "a-7",
        title: "export 5xx",
        needs_me: true,
        ticket: "ENG-7",
      }),
    );
    const first = await page("/?part=1");
    assert.match(needRows(listBody(first.html))[0] ?? "", /export 5xx<[\s\S]*?<a class="tid" href="\/t\/ENG-7"/);
    assert.match(shown(first.html), / data-tab="inbox" data-ticket="ENG-7"$/);
    assert.match(
      rightPane(first.html),
      /^<button type="button" class="pane-back" data-pane-back>[\s\S]*?<article class="tpane" data-ticket="ENG-7">/,
    );
    assert.equal(first.cookie, null);

    const picked = await page("/?t=ENG-42&part=1");
    assert.match(shown(picked.html), / data-ticket="ENG-42"$/);
    assert.match(
      rightPane(picked.html),
      /<article class="tpane" data-ticket="ENG-42"><div class="page-head">[\s\S]*?<span class="tid">ENG-42<\/span><h1>Sync login sessions across devices<\/h1>/,
    );
    assert.match(shown((await page("/?t=NOPE-1&part=1")).html), / data-ticket="ENG-7"$/);

    const remembered = await page("/?tab=prs&t=ENG-42");
    assert.equal(
      remembered.cookie,
      "docket_home=tab%3Dprs%26t%3DENG-42; Path=/; Max-Age=31536000; SameSite=Strict; HttpOnly",
    );
    const cookie = remembered.cookie?.split(";")[0] ?? "";
    const back = await page("/", cookie);
    assert.match(shown(back.html), / data-tab="prs" data-ticket="ENG-42"$/);
    assert.match(shown((await page("/?part=1", cookie)).html), / data-tab="prs" data-ticket="ENG-42"$/);
    assert.match(shown((await page("/")).html), / data-tab="inbox" data-ticket="ENG-7"$/);
    const oldLog = (await page("/?tab=log", cookie)).html;
    assert.match(shown(oldLog), / data-tab="inbox" data-ticket="ENG-7"$/);
    assert.match(oldLog, /<aside class="drawer" data-drawer="log"/);

    await call("POST", `/items/${encodeURIComponent("a-7")}/close`, {});
    await docket(["drop", did("ENG-42/D24 - ask design about the banner (context)")]);
    const quiet = await page("/?part=1");
    assert.match(listBody(quiet.html), /<p class="empty">Nothing needs you<\/p>/);
    assert.match(
      shown(quiet.html),
      /^ style="--list: 30%" data-needs-count="0" data-tab="inbox" data-ticket="ENG-42"$/,
    );
  });

  test("a recurring ticket leaves the Tickets tab for Recurring, and its pane shows the places that feed it", async () => {
    const before = await page("/?tab=tickets&part=1");
    assert.match(listBody(before.html), /data-key="t-ENG-7"/);
    await docket(["set", "ENG-7", "recurring", "yes"]);
    await docket([
      "config",
      "recurring",
      '[{"ticket":"ENG-7","source":"slack","kind":"alert","channel":"alerts"},{"ticket":"ENG-7","author":"Grafana"},{"ticket":"ENG-42","source":"grafana"}]',
    ]);
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "grafana", kind: "alert", ref: "r-1", title: "disk full", ticket: "ENG-7" }),
    );
    await call("POST", `/items/${encodeURIComponent("r-1")}/close`, {});

    const tickets = await page("/?tab=tickets&part=1");
    assert.doesNotMatch(listBody(tickets.html), /data-key="t-ENG-7"/);
    const count = (html: string, tab: string) => Number(tabs(html).find((b) => b.tab === tab)?.count ?? Number.NaN);
    assert.equal(count(tickets.html, "tickets"), count(before.html, "tickets") - 1);
    assert.equal(count(tickets.html, "recurring"), 1);

    const recurring = await page("/?tab=recurring&part=1");
    const row = listBody(recurring.html);
    assert.match(
      row,
      /^<ul class="rows ticket-list"><li class="ticket recurring" data-key="r-ENG-7" data-id="ENG-7" data-href="\/t\/ENG-7" data-open="\/\?tab=recurring&amp;t=ENG-7">\n<div class="t-top"><span class="prio tone-grey" aria-hidden="true"><svg[\s\S]*?<\/svg><\/span><a class="tid" href="\/t\/ENG-7" title="ENG-7">ENG-7<\/a><span class="t-title">Add a rate limit to the export endpoint<\/span><\/div>\n<div class="t-meta"><span class="t-next">–<\/span><span class="chips"><span class="chip tone-grey" title="[^"]+">last [^<]+<\/span><\/span><\/div>\n<\/li><\/ul>$/,
    );
    assert.doesNotMatch(row, /draggable|class="t-progress/);
    const pane = rightPane(await wholePage(`${server.url}/?tab=recurring&t=ENG-7&part=1`));
    assert.match(pane, /<span class="pill tone-violet">Recurring<\/span>/);
    assert.match(pane, /<dt>Places<\/dt><dd class="md"><p>slack · alert · #alerts; Grafana<\/p><\/dd>/);
    assert.doesNotMatch(pane, /class="steps-sec"/);
    assert.match(
      pane,
      /<details class="handled" data-key="handled-ENG-7"><summary>1 handled<\/summary><ul class="rows needs-list"><li class="day-head">[A-Z][a-z]{2} \d{4}-\d{2}-\d{2}<\/li><li class="need[^"]*" data-key="item-\d+"[\s\S]*?disk full/,
    );
    const other = rightPane((await page("/?t=ENG-42&part=1")).html);
    assert.doesNotMatch(other, /<dt>Places<\/dt>/);
    await docket(["step", "add", "ENG-7", "rotate the export key"]);
    assert.match(
      listBody((await page("/?tab=recurring&part=1")).html),
      /data-key="r-ENG-7"[\s\S]*?<span class="t-next">rotate the export key<\/span>/,
    );
  });

  test("an unplaced item opens in the right pane; unplaced rows offer Attach to… and Drop in ⋯, attached rows Detach", async () => {
    await docket(
      ["item", "put", "--stdin"],
      [
        JSON.stringify({
          source: "github",
          kind: "review_request",
          url: "https://github.com/acme/web/pull/610",
          title: "Retry jitter",
          needs_me: true,
        }),
        JSON.stringify({
          source: "grafana",
          kind: "alert",
          ref: "p-1",
          title: "placed one",
          needs_me: true,
          ticket: "ENG-7",
        }),
      ].join("\n"),
    );
    const id = query<{ id: number }>("SELECT id FROM item WHERE title = 'Retry jitter'")[0]?.id;
    const placed = query<{ id: number }>("SELECT id FROM item WHERE title = 'placed one'")[0]?.id;
    const home = await page("/?part=1");
    assert.match(
      keyRow(listBody(home.html), `l-item-${id}`),
      new RegExp(`^<li data-open="/\\?tab=inbox&amp;item=${id}" `),
    );

    const { html } = await page(`/?tab=inbox&item=${id}&part=1`);
    assert.match(shown(html), new RegExp(` data-tab="inbox" data-item="${id}"$`));
    assert.ok(tabs(html).every((b) => b.href === `/?tab=${b.tab}&amp;item=${id}`));
    const pane = rightPane(html);
    assert.match(
      pane,
      /<article class="tpane item-pane"><div class="page-head"><h1>Retry jitter<\/h1><span class="pill tone-blue">Unplaced<\/span><\/div><p class="why">no ticket id<\/p><ul class="rows needs-list">/,
    );
    const menu = `<button type="button" data-act="item-attach" data-id="${id}" data-title="Retry jitter" data-ask="Attach to ticket" data-pick="ticket">`;
    assert.ok(pane.includes(menu));
    assert.ok(keyRow(listBody(home.html), `l-item-${id}`).includes(menu));
    assert.match(
      pane,
      /<span class="rail">(?:<button[^>]*class="ic ic-(?:ok|undo)"[^>]*>[\s\S]*?<\/button>|<span class="ic ic-ok" aria-hidden="true"><\/span>)<button type="button" class="ic ic-copy" title="Copy" aria-label="Copy" data-copy="Retry jitter" data-hotkey="t">/,
    );
    assert.match(
      pane,
      new RegExp(`data-act="item-ignore" data-id="${id}"><svg[^>]*>[\\s\\S]*?</svg><span>Drop</span>`),
    );
    assert.match(pane, new RegExp(`data-key="item-${id}"[\\s\\S]*?>Retry jitter<`));

    const attached = rightPane((await page(`/?item=${placed}&part=1`)).html);
    assert.match(
      attached,
      /<h1>placed one<\/h1><span class="pill tone-blue">ENG-7<\/span><\/div><ul class="rows needs-list">/,
    );
    const unplaced = async () => listBody((await page("/?tab=unplaced&part=1")).html);
    assert.match(
      await unplaced(),
      new RegExp(`data-open="/\\?tab=unplaced&amp;item=${id}"[^>]*data-key="l-item-${id}"`),
    );
    assert.doesNotMatch(await unplaced(), /<span class="unplaced">/);
    assert.equal((await call("POST", `/items/${id}/close`, {})).status, 200);
    assert.match(await unplaced(), new RegExp(`is-done" data-key="l-item-${id}"[\\s\\S]*?data-act="item-attach"`));
    assert.doesNotMatch(await unplaced(), new RegExp(`l-item-${placed}"`));
    assert.doesNotMatch(attached, /place-actions|class="why"|data-act="item-attach"/);
    assert.match(attached, new RegExp(`data-act="item-detach" data-id="${placed}" data-ticket="ENG-7">`));
    assert.ok(!keyRow(listBody(home.html), `l-item-${placed}`).includes('data-act="item-attach"'));
  });

  test("a pinned row goes first in every list that shows it; a finished row shows no pin", async () => {
    const put = (rows: object[]) =>
      docket(["item", "put", "--stdin"], rows.map((r) => JSON.stringify({ needs_me: true, ...r })).join("\n"));
    await put([
      { source: "grafana", kind: "alert", ref: "u-1", title: "loose one" },
      { source: "grafana", kind: "alert", ref: "u-2", title: "loose two" },
      { source: "grafana", kind: "alert", ref: "t-1", title: "own one", ticket: "ENG-7" },
      { source: "grafana", kind: "alert", ref: "t-2", title: "own two", ticket: "ENG-7" },
    ]);
    const keyOf = (row: string | undefined) => /data-key="(?:l-)?(item-\d+)"/.exec(row ?? "")?.[1] ?? "";
    const unplaced = async () => needRows(listBody((await page("/?tab=unplaced&part=1")).html));
    const owned = async () =>
      needRows(/<section class="items-sec">[\s\S]*?<\/section>/.exec((await page("/t/ENG-7?part=1")).html)?.[0] ?? "");
    for (const list of [unplaced, owned]) {
      const last = keyOf((await list()).at(-1));
      assert.notEqual(keyOf((await list())[0]), last);
      assert.equal((await call("PUT", `/pins/${last}`, { on: true })).status, 200);
      const first = (await list())[0];
      assert.equal(keyOf(first), last);
      assert.match(first ?? "", /\bpinned\b/);
    }
    const loose = query<{ id: number }>("SELECT id FROM item WHERE title = 'loose two'")[0]?.id;
    assert.equal((await call("PUT", `/pins/item-${loose}`, { on: true })).status, 200);
    assert.equal((await call("POST", `/items/${loose}/close`, {})).status, 200);
    const done = (await unplaced()).find((r) => r.includes(`l-item-${loose}"`)) ?? "";
    assert.match(done, /is-done/);
    assert.doesNotMatch(done, /\bpinned\b|class="pinmark"|data-act="pin"/);
  });

  test("search with a ticket returns only that ticket's hits", async () => {
    await docket(["step", "add", "ENG-7", "measure webhook latency"]);
    await docket(["step", "add", "ENG-42", "webhook retries for sessions"]);
    await docket(["log", "ENG-42", "webhook signer reviewed"]);
    const find = async (q: string, ticket?: string) =>
      (await (
        await call("GET", `/find?q=${encodeURIComponent(q)}${ticket === undefined ? "" : `&ticket=${ticket}`}`)
      ).json()) as { kind: string; title: string; ticket: string | null }[];
    const everywhere = await find("webhook");
    assert.deepEqual([...new Set(everywhere.map((h) => h.ticket))].sort(), ["ENG-42", "ENG-7"]);
    const scoped = await find("webhook", "ENG-7");
    assert.deepEqual(
      scoped.map((h) => [h.kind, h.ticket]),
      [["Step", "ENG-7"]],
    );
    assert.deepEqual(
      (await find("webhook", "ENG-42")).map((h) => h.ticket),
      everywhere.filter((h) => h.ticket === "ENG-42").map((h) => h.ticket),
    );
    assert.ok((await find("webhook", "ENG-42")).length >= 2);
    assert.deepEqual(await find("webhook", "NOPE-1"), []);
  });
});

describe("row actions on the dashboard", () => {
  test("a dropped step leaves the numbers, shows under All and comes back from its menu", async () => {
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["step", "add", "ENG-42", "ship it"]);
    const [one, two] = query<{ id: number }>("SELECT id FROM step WHERE ticket_id = 'ENG-42' ORDER BY id").map(
      (r) => r.id,
    );
    const first = did("ENG-42#1");
    assert.equal((await call("POST", "/rows/drop", { row: first })).status, 200);
    const page = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    const dropped =
      new RegExp(`<li class="need tone-grey dropped" data-key="s-${one}"[^>]*>[\\s\\S]*?</li>`).exec(page)?.[0] ?? "";
    assert.match(dropped, /data-tab-panel="all" hidden/);
    assert.match(dropped, /data-n="–"/);
    assert.match(dropped, new RegExp(`data-act="row-reopen" data-row="${first}"`));
    assert.match(page, new RegExp(`<li class="need tone-grey" data-key="s-${two}"[^>]*>[\\s\\S]*?data-n="1"`));
    const back = await call("POST", "/rows/reopen", { row: first });
    assert.equal(((await back.json()) as { line: string }).line, `${first}  ENG-42  write the migration · open`);
    assert.equal((await call("POST", `/tickets/ENG-42/steps/${encodeURIComponent(first)}/done`, {})).status, 200);
    assert.deepEqual(
      query<{ n: number; done: number }>(
        "SELECT n, done_at IS NOT NULL AS done FROM step WHERE ticket_id = 'ENG-42' ORDER BY pos, id",
      ).map((r) => [r.n, r.done]),
      [
        [1, 1],
        [2, 0],
      ],
    );
  });
});

describe("ticket items open and handled", () => {
  test("finished items fold under handled: merged or closed PRs, done reviews, handled Slack messages", async () => {
    const gh = "https://github.com/acme/web/pull/";
    const items = [
      { source: "github", kind: "pr", url: `${gh}1`, title: "open pr", state: "in review" },
      { source: "github", kind: "pr", url: `${gh}2`, title: "merged pr", state: "merged" },
      { source: "github", kind: "pr", url: `${gh}3`, title: "closed pr", state: "closed" },
      { source: "github", kind: "review_request", url: `${gh}4`, title: "reviewed", state: "done" },
      {
        source: "slack",
        kind: "message",
        url: "https://acme.slack.com/archives/C1/p1",
        title: "handled",
        state: "replied",
      },
      { source: "slack", kind: "thread", url: "https://acme.slack.com/archives/C1/p2", title: "asks", needs_me: true },
      { source: "file", kind: "doc", ref: "spec", title: "spec doc" },
    ];
    await docket(["item", "put", "--stdin"], items.map((i) => JSON.stringify({ ticket: "ENG-7", ...i })).join("\n"));
    const page = await wholePage(`${server.url}/t/ENG-7?part=1`);
    const section = /<section class="items-sec">[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
    const [open = "", handled = ""] = section.split('<details class="handled"');
    assert.match(open, /data-fold="Items" aria-expanded="true">Items<\/button><\/h2><span class="count">3<\/span>/);
    assert.match(handled, /^ data-key="handled-ENG-7"><summary>4 handled<\/summary>/);
    const titles = (html: string) =>
      needRows(html)
        .map((r) => /class="need-title"[^>]*>([^<]+)</.exec(r)?.[1])
        .sort();
    assert.deepEqual(titles(open), ["asks", "open pr", "spec doc"]);
    assert.deepEqual(titles(handled), ["closed pr", "handled", "merged pr", "reviewed"]);
    assert.match(await docket(["ticket", "ENG-7"]), /^open rows: 3$/m);
  });
});

describe("lan host", () => {
  type Reply = { status: number; location?: string; cookie?: string; body: string };
  const get = (base: string, path: string, host: string, cookie = "", agent = ""): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = {
        host,
        ...(cookie === "" ? {} : { cookie }),
        ...(agent === "" ? {} : { "user-agent": agent }),
      };
      const req = request(`${base}${path}`, { headers }, (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            ...(res.headers.location === undefined ? {} : { location: res.headers.location }),
            ...(res.headers["set-cookie"] === undefined ? {} : { cookie: res.headers["set-cookie"][0] }),
            body,
          }),
        );
      });
      req.on("error", reject);
      req.end();
    });

  test("each phone pairs once by its own QR, shows in Settings, and signing out all phones cuts every one off", async () => {
    let clock = Date.parse("2026-12-02T09:00:00Z");
    const lan = await serve({
      dbPath: dbFile,
      port: 0,
      lanHost: "air.test",
      now: () => new Date(clock),
      env: process.env,
      fetchers: [],
    });
    const iphone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1";
    const post = async (path: string) =>
      (await (
        await fetch(`${lan.url}/api/v1${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${lan.token}`, "content-type": "application/json" },
          body: "{}",
        })
      ).json()) as { link: string; seconds: number; qr: string };
    const port = new URL(lan.url).port;
    const host = `air.test:${port}`;
    const phoneRow = async () => {
      const page = (await get(lan.url, "/?panel=settings&part=1", `127.0.0.1:${port}`)).body;
      return /set-label">Phones<\/span><div class="set-control">(.*?)<\/div><\/div><\/div>/.exec(page)?.[1] ?? "";
    };
    const pathOf = (link: string) => new URL(link).pathname + new URL(link).search;
    const cookieOf = (reply: Reply) => (reply.cookie ?? "").split(";")[0] ?? "";
    try {
      assert.equal((await get(lan.url, "/", host)).status, 401);
      assert.equal((await get(lan.url, "/pair?code=", host)).status, 401);
      assert.equal((await get(lan.url, "/", "evil.example:80")).status, 403);
      assert.match(await phoneRow(), /^<div class="phones" data-phones="0"><div class="pair-actions">/);
      assert.match(await phoneRow(), /data-act="unpair"[^>]*disabled>Sign out all phones/);

      const first = await post("/pair");
      assert.match(first.link, new RegExp(`^http://air\\.test:${port}/pair\\?code=[0-9a-f]{32}$`));
      assert.equal(first.seconds, 60);
      assert.match(first.qr, /^<svg class="qr" /);
      assert.equal((await get(lan.url, "/pair?code=0123", host)).status, 401);
      const paired = await get(lan.url, pathOf(first.link), host, "", iphone);
      assert.equal(paired.status, 303);
      assert.equal(paired.location, "/");
      assert.match(paired.cookie ?? "", /^docket_pair=[0-9a-f]{64}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
      assert.ok(!(paired.cookie ?? "").includes(lan.token));
      assert.equal((await get(lan.url, pathOf(first.link), host)).status, 401);
      const phone = cookieOf(paired);
      const home = await get(lan.url, "/", host, phone);
      assert.equal(home.status, 200);
      assert.match(home.body, new RegExp(`<meta name="docket-token" content="${lan.token}">`));
      assert.equal((await get(lan.url, "/", host, "docket_pair=wrong")).status, 401);
      assert.equal((await get(lan.url, "/", `127.0.0.1:${port}`)).status, 200);
      assert.match(
        await phoneRow(),
        /data-phones="1"><ul><li>iPhone · Safari<span class="stamps">paired 18:00<\/span><\/li><\/ul>/,
      );

      const second = cookieOf(await get(lan.url, pathOf((await post("/pair")).link), host));
      assert.notEqual(second, phone);
      assert.equal((await get(lan.url, "/", host, phone)).status, 200);
      assert.equal((await get(lan.url, "/", host, second)).status, 200);
      assert.match(await phoneRow(), /data-phones="2">.*<li>Browser<span/);
      assert.equal(statSync(join(dirname(dbFile), "phones.json")).mode & 0o777, 0o600);

      const late = await post("/pair");
      clock += 60_000;
      assert.equal((await get(lan.url, pathOf(late.link), host)).status, 401);

      await post("/pair/reset");
      assert.equal((await get(lan.url, "/", host, phone)).status, 401);
      assert.equal((await get(lan.url, "/", host, second)).status, 401);
      assert.match(await phoneRow(), /data-phones="0">/);
    } finally {
      await lan.close();
    }
  });
});

describe("drop and times", () => {
  test("Reply and Review rows drop from their menu; drafts and waits keep the drop on the ticket page", async () => {
    const thread = "https://acme.slack.com/archives/C1/p9";
    await docket(
      ["item", "put", "--stdin"],
      [
        { source: "slack", kind: "message", url: thread, title: "can you look", needs_me: true, ticket: "ENG-7" },
        {
          source: "github",
          kind: "review_request",
          url: "https://github.com/acme/web/pull/9",
          title: "rev",
          needs_me: true,
        },
      ]
        .map((i) => JSON.stringify(i))
        .join("\n"),
    );
    await docket(["draft", "ENG-7", "tell qa", "--stdin"], "fix is on staging");
    await docket(["wait", "ENG-7", "Ana", thread]);
    const home = await wholePage(`${server.url}/?part=1`);
    const ids = query<{ id: number; title: string }>("SELECT id, title FROM item");
    const idOf = (title: string) => ids.find((i) => i.title === title)?.id;
    const reply = idOf("can you look");
    for (const key of [`item-${reply}`, `item-${idOf("rev")}`, "send-ENG-7-tell qa"])
      assert.match(
        home,
        new RegExp(
          `data-key="menu-l-${key}"[\\s\\S]*?data-act="(item-ignore|draft-drop)"[^>]*>[\\s\\S]*?<span>Drop</span>`,
        ),
        key,
      );
    const before = await wholePage(`${server.url}/t/ENG-7?part=1`);
    assert.match(before, /data-key="menu-wait-1"[\s\S]*?data-act="wait-drop" data-id="1">[\s\S]*?<span>Drop<\/span>/);
    assert.match(home, /<span class="row-stamp" title="[0-9][^"]*"><span class="st-long">[0-9][^<]*<\/span>/);

    assert.equal((await call("POST", `/items/${reply}/ignore`, {})).status, 200);
    assert.equal((await call("POST", "/tickets/ENG-7/drafts/tell%20qa/drop", {})).status, 200);
    assert.equal((await call("POST", "/waits/1/drop", {})).status, 200);
    const after = await wholePage(`${server.url}/?part=1`);
    assert.doesNotMatch(after, /data-key="l-send-ENG-7-tell qa"/);
    assert.doesNotMatch(after, new RegExp(`data-key="l-item-${reply}"`));

    await docket(["step", "add", "ENG-7", "read the handler"]);
    await docket(["done", did("ENG-7#1")]);
    const page = await wholePage(`${server.url}/t/ENG-7?part=1`);
    assert.match(
      page,
      /read the handler<\/span><\/span><\/span>\s*<span class="row-side"><span class="row-meta"><span class="row-stamp" title="[0-9][^"·]+ · done [^"]+"><span class="st-long">done [^<]+<\/span>/,
    );
    assert.match(
      page,
      /<span class="dim-label">dropped<\/span> · [\s\S]*?<span class="row-stamp" title="[0-9][^"·]+ · dropped [^"]+"><span class="st-long">dropped [^<]+<\/span>/,
    );
    assert.match(
      page,
      /data-key="wait-1"[\s\S]*?<span class="row-stamp" title="[0-9][^"·]+ · dropped [^"]+"><span class="st-long">dropped /,
    );
    const handled = page.slice(page.indexOf('<details class="handled"'));
    assert.match(
      handled,
      /<li class="need tone-grey is-dim is-done" data-key="td-tell qa"[^>]*>[\s\S]*?<span class="dim-label">dropped<\/span>[\s\S]*?<span class="row-stamp" title="[0-9][^"·]+ · dropped [^"]+"><span class="st-long">dropped [^<]+<\/span>[\s\S]*?class="ic ic-undo"[^>]*data-act="draft-restore"/,
    );
  });
});

describe("ticket files on the dashboard", () => {
  test("the file list is a folder tree: files first with README on top, then each folder folded with its totals", async () => {
    await docket(["ticket-new", "ENG-1", "Plan"]);
    const folder = join(dir, "files", "ENG-1");
    mkdirSync(join(folder, "out", "P0"), { recursive: true });
    writeFileSync(join(folder, "notes.md"), "n");
    writeFileSync(join(folder, "README.md"), "r");
    writeFileSync(join(folder, "out", "a.md"), "aa");
    writeFileSync(join(folder, "out", "P0", "b.md"), "bbb");

    const ticket = await wholePage(`${server.url}/t/ENG-1?part=1`);
    const names = [
      ...ticket.matchAll(/<span class="f-path">([^<]+)<\/span>|class="f-path" href="[^"]+">([^<]+)<\/a>/g),
    ].map((m) => m[1] ?? m[2]);
    assert.deepEqual(names, ["README.md", "notes.md", "out/", "a.md", "P0/", "b.md"]);
    assert.match(
      ticket,
      /data-key="folder-ENG-1\/out"><summary class="file"><span class="f-path">out\/<\/span><span class="f-count">2 files<\/span><span class="f-size">5 B<\/span>/,
    );
    assert.match(
      ticket,
      /data-key="folder-ENG-1\/out\/P0">[\s\S]*?href="\/t\/ENG-1\/files\/out\/P0\/b\.md">b\.md<\/a>/,
    );
    assert.doesNotMatch(ticket, /<details data-key="folder-[^"]*" open/);
    assert.match(
      ticket,
      new RegExp(
        `class="files-sec"><div class="sec-head">[\\s\\S]*?<span class="count">4</span><button type="button" class="ic ic-copy"[^>]*data-copy="${folder}"`,
      ),
    );
    assert.doesNotMatch(ticket, /menu-files/);
    assert.match(
      ticket,
      new RegExp(
        `href="/t/ENG-1/files/out/P0/b\\.md">b\\.md</a>[\\s\\S]*?data-copy="${join(folder, "out", "P0", "b.md")}"`,
      ),
    );
    assert.match(
      ticket,
      /<span class="f-size">5 B<\/span><span class="ts"[^>]*>[^<]*<\/span><span class="ic ic-copy" aria-hidden="true"><\/span><\/summary>/,
    );
  });

  test("a ticket shows Steps, Items, Notes, Answers, Files and Log in that order", async () => {
    await docket(["ticket-new", "ENG-1", "Plan"]);
    await docket(["step", "add", "ENG-1", "write it"]);
    await docket(["note-save", "ENG-1", "Design", "--stdin"], "body");
    await docket(["log", "ENG-1", "the answer", "--kind", "answer", "--question", "why?"]);
    mkdirSync(join(dir, "files", "ENG-1"), { recursive: true });
    writeFileSync(join(dir, "files", "ENG-1", "plan.md"), "p");
    const ticket = await (await fetch(`${server.url}/t/ENG-1?part=1`)).text();
    const order = [...ticket.matchAll(/<section class="([a-z -]+)"><div class="sec-head">/g)].map((m) => m[1]);
    assert.deepEqual(order, ["steps-sec", "items-sec", "notes", "notes answers", "files-sec", "timeline"]);
  });

  test("the ticket page lists files, and each opens as markdown, a frame, an image, a table, text or a download", async () => {
    await docket(["ticket-new", "ENG-1", "Plan"]);
    const folder = join(dir, "files", "ENG-1");
    mkdirSync(join(folder, "img"), { recursive: true });
    writeFileSync(join(folder, "plan.md"), "# Plan\n\n- **ship** it");
    writeFileSync(join(folder, "report.html"), "<script>document.title = 'r'</script><p>done</p>");
    writeFileSync(join(folder, "img", "shot one.png"), "png");
    writeFileSync(join(folder, "rows.csv"), 'name,count\n"Lee, A",12\nKim,3\n');
    writeFileSync(join(folder, "counts.tsv"), "series\tcount\nui\t9\n");
    writeFileSync(join(folder, "run.log"), "<b>step</b> ok\n");
    writeFileSync(join(folder, "tool.bin"), "x\0y");

    const ticket = await wholePage(`${server.url}/t/ENG-1`);
    assert.match(ticket, /data-fold="Files" aria-expanded="true">Files<\/button><\/h2><span class="count">7<\/span>/);
    assert.match(ticket, /href="\/t\/ENG-1\/files\/plan\.md">plan\.md<\/a>/);
    assert.match(
      ticket,
      /<li class="folder"><details data-key="folder-ENG-1\/img"><summary class="file"><span class="f-path">img\/<\/span><span class="f-count">1 file<\/span><span class="f-size">3 B<\/span>[\s\S]*?href="\/t\/ENG-1\/files\/img\/shot%20one\.png">shot one\.png<\/a>/,
    );
    assert.match(ticket, /href="\/t\/ENG-1\/files\/rows\.csv">rows\.csv<\/a>/);
    assert.match(ticket, /href="\/t\/ENG-1\/files\/tool\.bin">tool\.bin<\/a>/);
    assert.ok(ticket.includes(`data-copy="${folder}"`));

    const md = await fetch(`${server.url}/t/ENG-1/files/plan.md`);
    const mdHtml = await md.text();
    assert.match(mdHtml, /<main class="file-view" data-still><section class="file-doc md">/);
    assert.match(mdHtml, /<strong>ship<\/strong>/);
    assert.match(md.headers.get("content-security-policy") ?? "", /img-src 'self'.*frame-src 'self'/);

    const view = await wholePage(`${server.url}/t/ENG-1/files/report.html`);
    assert.match(view, /<iframe class="file-frame" sandbox="allow-scripts" src="\/t\/ENG-1\/raw\/report\.html"/);
    const raw = await fetch(`${server.url}/t/ENG-1/raw/report.html`);
    assert.equal(raw.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(raw.headers.get("content-security-policy"), "sandbox allow-scripts; frame-ancestors 'self'");
    assert.match(await raw.text(), /<p>done<\/p>/);

    const image = await wholePage(`${server.url}/t/ENG-1/files/img/shot%20one.png`);
    assert.match(image, /<img class="file-img" src="\/t\/ENG-1\/raw\/img\/shot%20one\.png"/);
    assert.equal(
      (await fetch(`${server.url}/t/ENG-1/raw/img/shot%20one.png`)).headers.get("content-type"),
      "image/png",
    );

    const csv = await wholePage(`${server.url}/t/ENG-1/files/rows.csv`);
    assert.match(
      csv,
      /<div class="file-table"><table><thead><tr><th><button type="button" class="sort" data-sort>name<\/button><\/th><th><button type="button" class="sort" data-sort>count<\/button><\/th><\/tr><\/thead><tbody><tr><td>Lee, A<\/td><td>12<\/td><\/tr><tr><td>Kim<\/td><td>3<\/td><\/tr><\/tbody><\/table><\/div>/,
    );
    const tsv = await wholePage(`${server.url}/t/ENG-1/files/counts.tsv`);
    assert.match(
      tsv,
      /<th><button type="button" class="sort" data-sort>series<\/button><\/th>[\s\S]*<td>ui<\/td><td>9<\/td>/,
    );
    assert.equal(
      (await fetch(`${server.url}/t/ENG-1/raw/counts.tsv`)).headers.get("content-type"),
      "text/plain; charset=utf-8",
    );
    const log = await wholePage(`${server.url}/t/ENG-1/files/run.log`);
    assert.match(log, /<pre class="file-text">&lt;b&gt;step&lt;\/b&gt; ok\n<\/pre>/);
    const binView = await fetch(`${server.url}/t/ENG-1/files/tool.bin`, { redirect: "manual" });
    assert.equal(binView.status, 302);
    assert.equal(binView.headers.get("location"), "/t/ENG-1/raw/tool.bin");
    const bin = await fetch(`${server.url}/t/ENG-1/raw/tool.bin`);
    assert.equal(bin.headers.get("content-disposition"), "attachment; filename*=UTF-8''tool.bin");

    for (const bad of [
      "/t/ENG-1/raw/nope.md",
      "/t/ENG-1/raw/%2E%2E/%2E%2E/docket.db",
      "/t/ENG-9/raw/plan.md",
      "/t/ENG-1/files/img",
    ])
      assert.equal((await fetch(`${server.url}${bad}`)).status, 404, bad);
  });

  test("a file found by search opens its file view", async () => {
    await docket(["ticket-new", "ENG-1", "Plan"]);
    mkdirSync(join(dir, "files", "ENG-1"), { recursive: true });
    writeFileSync(join(dir, "files", "ENG-1", "plan.md"), "per-move clock");
    const found = (await (await call("GET", "/find?q=clock")).json()) as { kind: string; href: string }[];
    assert.deepEqual(
      found.map((f) => [f.kind, f.href]),
      [["File", "/t/ENG-1/files/plan.md"]],
    );
  });
});

describe("a light ticket page", () => {
  test("handled rows, folders and older log lines load when opened; their address changes with their content", async () => {
    await docket(["ticket-new", "ENG-1", "Plan"]);
    mkdirSync(join(dir, "files", "ENG-1", "out", "deep"), { recursive: true });
    writeFileSync(join(dir, "files", "ENG-1", "out", "deep", "a.md"), "a");
    const put = (state: string) =>
      docket(
        ["item", "put", "--stdin"],
        JSON.stringify({ source: "github", kind: "issue", ref: "gh:1", title: "the old one", state, ticket: "ENG-1" }),
      );
    await put("done");
    await docket(["done", "item gh:1"]);
    for (let i = 0; i < 55; i++) await docket(["log", "ENG-1", `line ${i}.`]);

    const page = async () => (await fetch(`${server.url}/t/ENG-1?part=1`)).text();
    const more = (html: string, part: string) =>
      (new RegExp(`data-more="(/t/ENG-1/more/${part}[^"]*)"`).exec(html)?.[1] ?? "").replaceAll("&amp;", "&");
    const text = async (path: string) => (await fetch(`${server.url}${path}`)).text();
    const html = await page();
    assert.doesNotMatch(html, /the old one<|line 0\.|deep\//);
    assert.match(html, /line 54\./);
    assert.match(await text(more(html, "handled")), /the old one/);
    assert.match(await text(more(html, "log")), /line 0\./);
    const out = await text(more(html, "files"));
    assert.match(out, /deep\//);
    assert.match(await text(more(out, "files")), /a\.md/);
    assert.equal(more(await page(), "files"), more(html, "files"));
    writeFileSync(join(dir, "files", "ENG-1", "out", "deep", "b.md"), "b");
    assert.notEqual(more(await page(), "files"), more(html, "files"));

    assert.equal((await fetch(`${server.url}/t/ENG-1/more/nothing`)).status, 404);
    assert.equal((await fetch(`${server.url}/t/ENG-1/more/files?dir=../ENG-7`)).status, 404);
    assert.equal((await fetch(`${server.url}/t/ENG-1/more/files?dir=missing`)).status, 404);
  });

  test("a page is compressed only for a client that takes gzip", async () => {
    const encoding = async (accept: string) =>
      (await fetch(server.url, { headers: { "accept-encoding": accept } })).headers.get("content-encoding");
    assert.equal(await encoding("gzip, br"), "gzip");
    assert.equal(await encoding("identity"), null);
  });
});
