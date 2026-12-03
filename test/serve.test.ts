import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ROUTES } from "../src/api.ts";
import { type Io, run } from "../src/cli.ts";
import { type Server, serve } from "../src/serve.ts";
import { saveTeam } from "../src/slackteam.ts";
import { draftsText, eventsText, itemsText, waitsText } from "./support.ts";

const ROOT = join(import.meta.dirname, "fixtures", "root");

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
const draftsOf = (owner?: string) => draftsText(dbFile, owner);
const eventsOf = (ticket: string, ...flags: string[]) => eventsText(dbFile, ticket, flags);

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

function plate(html: string): string {
  return /<div data-keep-scroll data-key="today">[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
}

function plateGroup(html: string, label: string): string {
  return (
    plate(html)
      .split('data-group="')
      .find((c) => c.startsWith(`plate:${label}"`)) ?? ""
  );
}

function plateCount(html: string, label: string): number {
  return Number(/<span class="count" data-tab-panel="open">(\d+)<\/span>/.exec(plateGroup(html, label))?.[1] ?? 0);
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
  await docket(["import", "--root", ROOT, "--apply"]);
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
    assert.doesNotMatch(rules.html, /data-key="today-gate-ENG-42"/);

    await docket(["set", "ENG-42", "gate", "Khai go per deploy"]);
    const one = await home();
    assert.doesNotMatch(one.html, /data-key="today-gate-ENG-42"/);
    assert.equal(one.needs, rules.needs);
    const page = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(page, /<dt>Rule<\/dt><dd class="md"><p>Khai go per deploy<\/p><\/dd>/);
    assert.doesNotMatch(page, /<dt>Decide<\/dt>|chip tone-amber">decide|<dt>PRs<\/dt>/);

    await docket(["set", "ENG-42", "gate", "Merge #1648?"]);
    const asked = await home();
    assert.match(
      plateGroup(asked.html, "Decide"),
      /data-key="today-gate-ENG-42"[\s\S]*?data-act="gate" data-ticket="ENG-42" data-answer="yes"/,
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
      /<div class="col" data-col="left"><div class="block" data-block="activity"[^>]*>(?:(?!data-block=)[\s\S])*?<div class="col" data-col="right">[\s\S]*?data-block="prs"[\s\S]*?data-block="tickets"/,
    );
    assert.match(
      html,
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
    assert.match(ticket, /Timeline/);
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
      /class="notes answers"><div class="sec-head">[\s\S]*?<span class="count">2<\/span>[\s\S]*?<details data-key="answer-\d+" open><summary>Does the merge redeploy\? <span class="ts">[\d-]+<\/span><\/summary><div class="md"><p><strong>No<\/strong>, docs only.<\/p><\/div><\/details><details data-key="answer-\d+"><summary>Did GC ask before round 1\?/,
    );
    assert.match(page, /<span class="e-text">Does the merge redeploy\? → <strong>No<\/strong>, docs only.<\/span>/);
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
    const verbs = (html: string) =>
      [...plate(html).matchAll(/data-key="today-(item-\d+|wait-\d+|gate-[^"]+)"/g)].map((m) => m[1]);
    const groups = (html: string) => [...plate(html).matchAll(/data-group="plate:([^"]+)"/g)].map((m) => m[1]);
    const before = await (await fetch(`${server.url}/?part=1`)).text();
    assert.deepEqual(groups(before).slice(0, 2), ["Alerts", "Review"]);
    assert.doesNotMatch(before, /class="stat /);
    assert.match(before, /data-needs-count="4"/);
    const id = /data-act="item-done" data-id="(\d+)"/.exec(plate(before))?.[1] ?? "";
    await call("POST", `/items/${id}/close`, {});
    const after = await (await fetch(`${server.url}/?part=1`)).text();
    assert.deepEqual(
      verbs(after),
      verbs(before).filter((k) => k !== `item-${id}`),
    );
    assert.match(after, /data-needs-count="3"/);
    assert.equal((await call("POST", "/tickets/ENG-42/gate", { answer: "yes" })).status, 200);
    const answered = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(answered, /data-key="today-gate-ENG-42"/);
    const decide = /data-group="plate:Decide"[\s\S]*?<\/details>/.exec(answered)?.[0] ?? "";
    assert.match(
      decide,
      /<span class="count" data-tab-panel="open">0<\/span><span class="count" data-tab-panel="done" hidden>1<\/span>/,
    );
    assert.match(
      decide,
      /<li class="need[^"]* is-dim[^"]*"[^>]*data-key="today-done-answered-\d+"[\s\S]*?data-act="gate-reopen" data-ticket="ENG-42"/,
    );
    assert.equal((await call("POST", "/tickets/ENG-42/gate/reopen", {})).status, 200);
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), /data-key="today-gate-ENG-42"/);
  });

  test("My PRs lists every open PR with its status; ones waiting on others do not count as needing you", async () => {
    const before = Number(/data-needs-count="(\d+)"/.exec(await (await fetch(`${server.url}/?part=1`)).text())?.[1]);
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
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const card = /data-group="prs"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    const row = (n: number) =>
      new RegExp(
        `<li class="need tone-([a-z]+)"[^>]*>\\s*<span class="n-caret"></span>\\s*<span class="need-main"><span class="need-line"><span class="verb verb-inline">([^<]+)</span><a[^>]*>pr ${n}<`,
      )
        .exec(card)
        ?.slice(1, 3);
    assert.deepEqual(row(301), ["grey", "Draft"]);
    assert.deepEqual(row(302), ["blue", "In review"]);
    assert.deepEqual(row(303), ["teal", "Comments"]);
    assert.deepEqual(row(304), ["orange", "Fix PR"]);
    assert.deepEqual(row(305), ["green", "Approved"]);
    assert.deepEqual(row(306), ["violet", "Merged"]);
    assert.deepEqual(row(307), ["grey", "Linked"]);
    assert.match(html, new RegExp(`data-needs-count="${before + 2}"`));
    assert.deepEqual(tabCounts(card, "needs-prs"), { open: 1, fix: 1, review: 2, draft: 1, all: 8 });
    assert.match(card, /data-tab="open" aria-selected="true">Approved <b>1<\/b>/);
    assert.match(
      card,
      /data-tab-panel="all" hidden>\s*<span class="n-caret"><\/span>\s*<span class="need-main">[\s\S]*?>pr 306</,
    );
    assert.match(
      card,
      /data-tab-panel="all" hidden>\s*<span class="n-caret"><\/span>\s*<span class="need-main">[\s\S]*?>pr 307</,
    );
    assert.match(
      card,
      /data-tab-panel="draft all" hidden>\s*<span class="n-caret"><\/span>\s*<span class="need-main">[\s\S]*?>pr 301</,
    );
    assert.match(
      card,
      /data-tab-panel="review all" hidden>\s*<span class="n-caret"><\/span>\s*<span class="need-main">[\s\S]*?>pr 302</,
    );
    assert.match(
      card,
      /data-tab-panel="review all" hidden>\s*<span class="n-caret"><\/span>\s*<span class="need-main">[\s\S]*?>pr 303</,
    );
    assert.match(
      card,
      /data-tab-panel="fix all" hidden>\s*<span class="n-caret"><\/span>\s*<span class="need-main">[\s\S]*?>pr 304</,
    );
    assert.match(
      card,
      /data-tab-panel="open all">\s*<span class="n-caret"><\/span>\s*<span class="need-main">[\s\S]*?>pr 305</,
    );
  });

  test("My PRs lists the newest PR first", async () => {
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
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const card = /data-group="prs"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    assert.ok(card.indexOf(">pr 402<") < card.indexOf(">pr 401<"));
    assert.ok(card.indexOf(">pr 401<") > 0);
  });

  test("Activity opens each group on what is open; Done shows what closed today in the group it sat in, All both", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "grafana", kind: "alert", ref: "alert-1", title: "API 5xx", needs_me: true }),
    );
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["step", "add", "ENG-42", "ship it"]);
    await docket(["done", "ENG-42#1"]);
    await docket(["log", "ENG-42", "read the export code", "--kind", "reading"]);
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const counts = tabCounts(html, "activity");
    assert.equal(counts.all, (counts.open ?? 0) + (counts.done ?? 0));
    assert.match(plateGroup(html, "Alerts"), /^plate:Alerts" data-tab-panel="open all" open>/);
    const next = plateGroup(html, "Next");
    assert.match(next, /<ul class="rows plate-list" data-tab-panel="open all">/);
    assert.match(
      next,
      /<ul class="rows plate-done" data-tab-panel="done all" hidden>[\s\S]*?\(1\/2\) write the migration[\s\S]*?data-act="step-undo"/,
    );
    assert.doesNotMatch(plate(html), /read the export code/);
  });

  test("a ticket page opens Steps, Items, Waiting on and Timeline on what is still open", async () => {
    await docket(["step", "add", "ENG-7", "measure"]);
    await docket(["step", "add", "ENG-7", "fix"]);
    await docket(["done", "ENG-7#1"]);
    await docket(["wait", "ENG-7", "ana", "https://acme.slack.com/archives/C1/p1"]);
    await docket(["wait", "ENG-7", "bo", "https://acme.slack.com/archives/C1/p2"]);
    await docket(["done", "wait 2"]);
    await docket(
      ["item", "put", "--stdin"],
      ["https://github.com/acme/web/pull/71", "https://github.com/acme/web/pull/72"]
        .map((url) => JSON.stringify({ source: "github", kind: "pr", url, title: url.slice(-2), state: "open" }))
        .join("\n"),
    );
    for (const ref of ["https://github.com/acme/web/pull/71", "https://github.com/acme/web/pull/72"])
      await docket(["attach", ref, "ENG-7"]);
    await docket(["done", "item https://github.com/acme/web/pull/72"]);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    const steps = tabCounts(page, "steps");
    assert.equal((steps.all ?? 0) - (steps.open ?? 0), 1);
    assert.match(
      page,
      /<li class="done" data-key="s-\d+" data-tab-panel="all" hidden><span class="check" data-n="\d+"><\/span><span class="s-title"><span class="s-name">measure/,
    );
    assert.deepEqual(tabCounts(page, "waits"), { open: 1, all: 2 });
    assert.match(page, /data-tab-panel="all" hidden>[\s\S]*?>bo</);
    const items = tabCounts(page, "items");
    assert.equal((items.all ?? 0) - (items.open ?? 0), 1);
    assert.match(
      page,
      /data-tab-panel="all" hidden>\s*<span class="n-caret"><\/span>\s*<span class="verb">[^<]+<\/span>\s*<span class="need-main"><span class="need-line"><a[^>]*>72</,
    );
    const open = /<li class="need [^"]*" data-key="item-\d+"[^>]*>[\s\S]*?>71<[\s\S]*?<\/li>/.exec(page)?.[0] ?? "";
    assert.match(open, /data-act="item-done" data-id="\d+"/);
    assert.match(open, /data-act="item-snooze" data-id="\d+" data-for="tomorrow"/);
    assert.match(open, /data-act="item-detach" data-id="\d+" data-ticket="ENG-7"/);
    const closed = /<li class="need [^"]*" data-key="item-\d+"[^>]*>[\s\S]*?>72<[\s\S]*?<\/li>/.exec(page)?.[0] ?? "";
    assert.match(closed, /data-act="item-reopen"/);
    assert.match(page, /data-key="timeline-work" data-tab-panel="work">/);
    assert.match(page, /data-key="timeline-all" data-tab-panel="all" hidden>/);
  });

  test("every needs row has the same three controls, and a pinned row moves to the top", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "grafana", kind: "alert", ref: "alert-1", needs_me: true }),
    );
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const rows = [...html.matchAll(/<li class="need [^"]*" data-key="([^"]+)"[\s\S]*?<\/li>/g)].filter(
      (m) => !/^today-(next|tidy|step)-/.test(m[1] ?? ""),
    );
    assert.ok(rows.length >= 3);
    for (const [row] of rows) {
      assert.match(
        row,
        /<span class="rail"><button[^>]*class="ic ic-(ok|undo)"[\s\S]*?class="ic ic-later"[\s\S]*?<summary class="ic ic-more"/,
      );
      assert.match(row, /data-act="pin"/);
    }
    const last = rows.at(-1)?.[1] ?? "";
    assert.notEqual(rows[0]?.[1], last);
    assert.equal((await call("PUT", `/pins/${encodeURIComponent(last ?? "")}`, { on: true })).status, 200);
    const pinned = await (await fetch(`${server.url}/?part=1`)).text();
    const first = /<li class="(need [^"]*)" data-key="((?!today-)[^"]+)"/.exec(pinned);
    assert.equal(first?.[2], last);
    assert.match(first?.[1] ?? "", /\bpinned\b/);
    assert.match(pinned, new RegExp(`data-act="pin" data-row="${last}" data-on="0"`));
    assert.equal((await call("PUT", "/pins/ticket-1", { on: true })).status, 400);
  });

  test("settings show the database and save config through the same checks as the CLI", async () => {
    const html = await (await fetch(`${server.url}/settings`)).text();
    assert.ok(html.includes(dbFile));
    assert.match(html, /Schema<\/span><div class="set-control">v40/);
    const titles = [...html.matchAll(/<h2><button type="button" class="fold" data-fold="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(titles, ["Sources", "Agent", "Away", "Database", "Behavior", "Dashboard", "Keyboard"]);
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
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(html, /data-key="t-ENG-7" data-id="ENG-7" data-href="\/t\/ENG-7" draggable="true" data-dir="todo"/);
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
    const after = await (await fetch(`${server.url}/?part=1`)).text();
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
    let html = await (await fetch(`${server.url}/?part=1`)).text();
    const panel = (tab: string) =>
      new RegExp(`<ul class="rows ticket-list" data-tab-panel="${tab}"([^>]*)>([\\s\\S]*?)</ul>`).exec(html) ?? [];
    assert.match(
      html,
      /<span class="tabs" role="tablist" data-tabs="tickets"><button[^>]*data-tab="inprogress" aria-selected="true">In progress <b>1<\/b><\/button><button[^>]*data-tab="todo" aria-selected="false">To do <b>1<\/b><\/button><button[^>]*data-tab="triage" aria-selected="false">Triage <b>1<\/b><\/button><button[^>]*data-tab="backlog" aria-selected="false">Backlog <b>0<\/b><\/button><button[^>]*data-tab="unfiled" aria-selected="false">Unfiled <b>0<\/b><\/button><button[^>]*data-tab="done" aria-selected="false">Done <b>0<\/b><\/button><\/span>/,
    );
    assert.equal(panel("inprogress")[1], "");
    assert.match(panel("inprogress")[2] ?? "", /data-key="t-ENG-42"/);
    assert.doesNotMatch(panel("inprogress")[2] ?? "", /data-key="t-ENG-7"/);
    assert.equal(panel("todo")[1], " hidden");
    assert.match(panel("todo")[2] ?? "", /data-key="t-ENG-7"/);
    assert.match(panel("triage")[2] ?? "", /data-key="t-ENG-9"/);
    assert.match(panel("backlog")[2] ?? "", /<li class="empty">/);

    await docket(["set", "ENG-7", "dir", "done"]);
    html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      panel("done")[2] ?? "",
      /class="ticket is-closed" data-key="t-ENG-7"[\s\S]*?<span class="t-next">done /,
    );
    assert.doesNotMatch(panel("todo")[2] ?? "", /data-key="t-ENG-7"/);
    assert.match(html, /data-tab="done" aria-selected="false">Done <b>1<\/b>/);
    assert.equal((await setConfigKey("horizon", '"month"')).status, 200);
    const month = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(month, /data-tab="done" aria-selected="false">Done <b>1<\/b>/);
  });

  test("a folder tab splits into foldable ticket groups once open tickets span two groups", async () => {
    let html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(/<section class="tickets">[\s\S]*?<\/section>/.exec(html)?.[0] ?? "", /class="tgroup"/);
    await docket(["ticket-new", "OPS-9", "Rotate keys", "--dir", "inprogress"]);
    await docket(["ticket-new", "OPS-10", "Dependency PRs November", "--dir", "inprogress"]);
    await docket(["config", "ticketGroups", '[{"name":"Dependencies","match":"^Dependency PRs"}]']);
    await docket(["set", "OPS-9", "order", "1"]);
    await docket(["set", "ENG-42", "order", "2"]);
    await askGate();
    html = await (await fetch(`${server.url}/?part=1`)).text();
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
      /<div class="ticket-groups" data-tab-panel="todo" hidden><details class="tgroup" data-group="ENG" open>/,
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
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const row = /data-key="t-ENG-7"[\s\S]*?<\/li>/.exec(html)?.[0] ?? "";
    const chips = /<span class="chips">([\s\S]*?)<details/.exec(row)?.[1] ?? "";
    assert.equal(chips.match(/class="chip /g)?.length, 3);
    assert.match(
      row,
      /<details class="menu chip-more" data-key="prs-ENG-7"><summary class="chip" title="2 more PRs">\+2<\/summary>/,
    );
    assert.match(row, /chip-pop">.*pull\/4.*pull\/5/);
  });

  test("a PR chip shows only its number; its state is in the title and aria-label", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "github",
        kind: "pr",
        url: "https://github.com/acme/web/pull/9",
        title: "pr 9",
        state: "approved",
        ticket: "ENG-7",
      }),
    );
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      html,
      /<a class="chip tone-green" href="https:\/\/github.com\/acme\/web\/pull\/9" target="_blank" rel="noreferrer" title="#9 approved" aria-label="#9 approved">#9<\/a>/,
    );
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
    const rowOf = (key: string) => new RegExp(`data-key="today-${key}"[\\s\\S]*?</li>`).exec(home)?.[0] ?? "";
    assert.match(rowOf(`item-${id}`), new RegExp(`<span class="row-id">#${id}</span>`));
    assert.match(rowOf(`item-${id}`), new RegExp(`data-copy="item ${id}" data-hotkey="c"`));
    assert.match(rowOf("gate-ENG-7"), /data-copy="gate ENG-7" data-hotkey="c"/);
    assert.match(rowOf("send-ENG-7-ask ops"), /data-copy="ENG-7\/ask ops" data-hotkey="c"/);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(page, new RegExp(`<span class="row-id">wait ${wait}</span>`));
    assert.match(page, /data-copy="ENG-7#1" data-hotkey="c"/);
    const settings = await (await fetch(`${server.url}/settings?part=1`)).text();
    assert.match(settings, /<kbd>c \/ C<\/kbd>/);
    const first = async (q: string) =>
      ((await (await call("GET", `/find?q=${encodeURIComponent(q)}`)).json()) as { kind: string; title: string }[])[0];
    const byWait = await first(`wait ${wait}`);
    assert.equal(byWait?.kind, "Wait");
    assert.equal(byWait?.title, "ana");
    assert.equal((await first("ENG-7#1"))?.title, "1. measure webhook latency");
    assert.equal((await first("step ENG-7#1"))?.kind, "Step");
    assert.equal((await first("ENG-7/ask ops"))?.kind, "Draft");
    assert.equal((await first("gate ENG-7"))?.kind, "Gate");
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
    assert.doesNotMatch(home, /data-key="today-send-ENG-7-pr-body"/);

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
    await docket(["done", "ENG-7/c", "--ref", "https://github.com/acme/web/pull/31"]);
    assert.equal((await show("c")).sent_text, "body of 31");
  });

  test("doing steps show on the board row and are marked on the ticket page; no step is called next", async () => {
    for (const title of ["schema", "world-v2 prod PRs", "world prod PRs"])
      await docket(["step", "add", "ENG-7", title]);
    const row = async () =>
      /data-key="t-ENG-7"[\s\S]*?<\/li>/.exec(await (await fetch(`${server.url}/?part=1`)).text())?.[0] ?? "";
    assert.doesNotMatch(await row(), /<span class="t-next">1\. schema/);
    assert.equal((await call("POST", "/tickets/ENG-7/steps/2/start", {})).status, 200);
    await docket(["start", "ENG-7#3"]);
    assert.match(await row(), /<span class="t-next">2, 3: world-v2 prod PRs<\/span>/);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(page, /<li class="" data-key="s-1">[\s\S]*?data-act="step-start"/);
    assert.match(
      page,
      /<li class="doing" data-key="s-2">[\s\S]*?<span class="pill tone-blue">doing<\/span>[\s\S]*?data-act="step-unstart"/,
    );
    assert.match(page, /<li class="doing" data-key="s-3">/);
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

  test("a folding row has a chevron button and its body after the header cells; a plain row keeps an empty slot", async () => {
    await docket(["draft", "ENG-7", "ask ops", "--stdin"], "a long body");
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const row = /<li[^>]*data-key="today-send-ENG-7-ask ops"[\s\S]*?<\/li>/.exec(html)?.[0] ?? "";
    assert.match(
      row,
      /data-fold-key="nfold-today-send-ENG-7-ask ops">\s*<button type="button" class="n-caret" data-fold-toggle aria-expanded="false"[\s\S]*?<span class="need-main">[\s\S]*?<span class="need-ticket">[\s\S]*?<span class="need-age"[^>]*>[\s\S]*?<span class="rail">[\s\S]*?<div class="n-ask">[\s\S]*?<div class="n-more"><div class="n-body md"><p>a long body<\/p><\/div><\/div>\s*<\/li>/,
    );
    assert.match(row, /class="chip-btn" data-copy="a long body">Copy</);
    assert.match(row, /class="chip-btn primary" data-act="sent" data-ticket="ENG-7" data-label="ask ops">Sent</);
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
      /<li[^>]*data-key="today-item-\d+"[^>]*>\s*<span class="n-caret"><\/span>(?:(?!<\/li>)[\s\S])*>Plain</.exec(
        after,
      );
    assert.ok(plain);
    assert.doesNotMatch(plain[0], /data-fold-key/);
  });

  test("ticket priority shows as bars before the id, urgent as a filled mark, none as an empty slot", async () => {
    const db = new DatabaseSync(dbFile);
    const setPriority = (id: string, priority: string | null) =>
      db.prepare("UPDATE ticket SET tracker_priority = ? WHERE id = ?").run(priority, id);
    setPriority("ENG-42", "High");
    setPriority("ENG-7", null);
    let html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      html,
      /<div class="t-top"><span class="prio tone-orange" title="High" aria-label="High priority"><svg viewBox="0 0 16 16">(<rect class="on"[^>]*\/>){3}<\/svg><\/span><a[^>]*>ENG-42</,
    );
    assert.match(
      html,
      /<div class="t-top"><span class="prio tone-grey" aria-hidden="true"><svg viewBox="0 0 16 16">(<rect x[^>]*\/>){3}<\/svg><\/span><a[^>]*>ENG-7</,
    );
    assert.doesNotMatch(html, /class="pill tone-orange">High</);
    setPriority("ENG-7", "Urgent");
    db.close();
    html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      html,
      /<div class="t-top"><span class="prio tone-red prio-urgent" title="Urgent"[^>]*><svg[\s\S]*?<\/svg><\/span><a[^>]*>ENG-7</,
    );
    assert.match(
      await (await fetch(`${server.url}/t/ENG-42`)).text(),
      /<div class="page-head"><span class="prio tone-orange" title="High"/,
    );
  });

  test("an unsent ticket draft is a Send row under Due on the plate; once sent it moves to Due's Done with its wording", async () => {
    const home = async () => {
      const html = await (await fetch(`${server.url}/?part=1`)).text();
      return {
        html,
        reply: plateGroup(html, "Due"),
        needs: Number(/data-needs-count="(\d+)"/.exec(html)?.[1]),
      };
    };
    const counts = async (path: string) => tabCounts(await (await fetch(`${server.url}${path}`)).text(), "drafts");
    const before = await home();
    const page = await counts("/t/ENG-7?part=1");
    assert.doesNotMatch(before.html, /data-block="drafts"|data-fold="Drafts"/);
    for (const key of ["Overview", "Tickets", "Activity"])
      assert.match(before.html, new RegExp(`<h2><button type="button" class="fold" data-fold="${key}"`));

    await docket(["draft", "ENG-7", "tell qa", "--stdin", "--channel", "#qa"], "fix is on staging");
    const drafted = await home();
    assert.match(
      drafted.reply,
      /<li class="need tone-teal" data-key="today-send-ENG-7-tell qa"[^>]*>[\s\S]*?<span class="need-main"><span class="need-line"><span class="need-title">tell qa<\/span>[\s\S]*?<span class="need-sub">#qa<\/span>[\s\S]*?data-copy="fix is on staging"/,
    );
    assert.equal(drafted.needs, before.needs + 1);
    assert.equal(plateCount(drafted.html, "Due"), plateCount(before.html, "Due") + 1);

    await docket(["done", "ENG-7/tell qa"]);
    const sent = await home();
    assert.doesNotMatch(/<ul class="rows plate-list"[\s\S]*?<\/ul>/.exec(sent.reply)?.[0] ?? "", /tell qa/);
    assert.match(
      /<ul class="rows plate-done"[\s\S]*?<\/ul>/.exec(sent.reply)?.[0] ?? "",
      /data-key="today-done-sent-ENG-7-tell qa"[\s\S]*?fix is on staging/,
    );
    assert.equal(sent.needs, before.needs);
    const pageAfter = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.deepEqual(tabCounts(pageAfter, "drafts"), { open: page.open ?? 0, all: (page.all ?? 0) + 1 });
    assert.match(pageAfter, /data-key="td-tell qa" data-tab-panel="all" hidden>/);
    assert.match(pageAfter, /data-act="draft-unsent" data-ticket="ENG-7" data-label="tell qa">Not sent</);

    assert.equal((await call("POST", "/tickets/ENG-7/drafts/tell%20qa/unposted", {})).status, 200);
    assert.match((await home()).reply, /data-key="today-send-ENG-7-tell qa"/);
  });

  test("an item row shows its open drafts with Copy and Sent, and the ticket page shows drafts of its items", async () => {
    const pr = "https://github.com/acme/web/pull/140";
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Cap exports", needs_me: true }),
    );
    await docket(["draft", pr, "review", "--stdin"], "LGTM");
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    const row =
      /<li[^>]*data-key="today-item-\d+"[\s\S]*?<\/li>/.exec(home.slice(home.indexOf("Cap exports") - 2000))?.[0] ?? "";
    assert.ok(
      row.includes(`<a class="chip tone-teal" href="/d/${encodeURIComponent(pr)}/review" title="draft">review</a>`),
    );
    assert.match(row, /class="chip-btn" data-copy="LGTM">Copy</);
    assert.match(
      row,
      new RegExp(`class="chip-btn primary" data-act="sent" data-ticket="${pr}" data-label="review">Sent<`),
    );
    assert.match(row, /<div class="n-body n-draft md"><p>LGTM<\/p><\/div>/);
    assert.doesNotMatch(home, new RegExp(`data-key="today-send-${pr}`));
    assert.equal([...home.matchAll(/class="chip-btn primary" data-act="sent"[^>]*data-label="review"/g)].length, 1);
    const needs = (html: string) => Number(/data-needs-count="(\d+)"/.exec(html)?.[1]);
    const id = /data-key="today-item-(\d+)"/.exec(row)?.[1] ?? "";

    assert.equal((await call("POST", `/items/${id}/snooze`, { for: "1h" })).status, 200);
    const snoozed = await (await fetch(`${server.url}/?part=1`)).text();
    const reply = plateGroup(snoozed, "Due");
    assert.match(
      reply,
      new RegExp(`data-key="today-send-${pr}-review"[\\s\\S]*?<span class="need-sub">acme/web#140</span>`),
    );
    assert.equal([...snoozed.matchAll(/class="chip-btn primary" data-act="sent"[^>]*data-label="review"/g)].length, 1);
    assert.equal(needs(snoozed), needs(home));
    assert.equal((await call("POST", `/items/${id}/reopen`, {})).status, 200);

    assert.equal((await call("POST", `/items/${id}/close`, {})).status, 200);
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), new RegExp(`data-key="today-send-${pr}-review"`));
    assert.equal((await call("POST", `/items/${id}/reopen`, {})).status, 200);

    await docket(["attach", pr, "ENG-7"]);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(page, new RegExp(`data-key="td-${pr}-review"`));
    assert.match(page, new RegExp(`data-act="sent" data-ticket="${pr}" data-label="review"`));
  });

  test("an item's question shows Yes and No on its row, and the answer stays on the row and in the log", async () => {
    const pr = "https://github.com/acme/web/pull/141";
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Retry webhooks", needs_me: true }),
    );
    await docket(["ask", pr, "Retry", "first?"]);
    const row = async () => {
      const home = await (await fetch(`${server.url}/?part=1`)).text();
      return /<li[^>]*data-key="today-item-\d+"(?:(?!<\/li>)[\s\S])*Retry webhooks[\s\S]*?<\/li>/.exec(home)?.[0] ?? "";
    };
    assert.match(
      await row(),
      /<span class="ask"><span>Retry first\?<\/span><button[^>]*data-act="item-answer"[^>]*data-answer="yes"/,
    );
    const id = /data-key="today-item-(\d+)"/.exec(await row())?.[1] ?? "";
    const answered = await fetch(`${server.url}/api/v1/items/${id}/answer`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "x-docket-actor": "human" },
      body: JSON.stringify({ answer: "yes" }),
    });
    assert.equal(answered.status, 200);
    assert.match(await row(), /<span class="ask"><span>Retry first\? Yes<\/span><\/span>/);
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
        row: /<li[^>]*data-key="today-item-\d+"(?:(?!<\/li>)[\s\S])*Queue me[\s\S]*?<\/li>/.exec(html)?.[0] ?? "",
        needs: Number(/data-needs-count="(\d+)"/.exec(html)?.[1]),
      };
    };
    const before = await home();
    const id = /data-key="today-item-(\d+)"/.exec(before.row)?.[1] ?? "";
    const answered = await fetch(`${server.url}/api/v1/items/${id}/answer`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, "x-docket-actor": "human" },
      body: JSON.stringify({ answer: "yes" }),
    });
    assert.equal(answered.status, 200);
    const queuedRow = await home();
    assert.match(queuedRow.row, /class="need tone-[a-z]+ is-dim"/);
    assert.match(queuedRow.row, /<span class="dim-label">Yes · queued<\/span>/);
    assert.equal(queuedRow.needs, before.needs - 1);

    const db = new DatabaseSync(dbFile);
    db.prepare("UPDATE item SET changed_at = '2026-01-01T00:00:00Z', ask_at = '2026-01-01T00:00:01Z' WHERE id = ?").run(
      Number(id),
    );
    db.close();
    await put("+14 -2");
    const back = await home();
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
    const id = /^#(\d+)/m.exec(await itemsOf("--needs-me"))?.[1] ?? "";
    const answer = (value: string) =>
      fetch(`${server.url}/api/v1/items/${id}/answer`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.token}`, "x-docket-actor": "human" },
        body: JSON.stringify({ answer: value }),
      });
    assert.equal((await answer("yes")).status, 200);
    assert.match(
      await docket(["plate", "--as", "agent-1"]),
      new RegExp(`^From you:\n {2}\\d{2}:\\d{2} - answered: #${id} Review this\\? yes \\(acme/web#150\\)$`, "m"),
    );
    assert.doesNotMatch(await docket(["plate", "--as", "agent-1"]), /From you:/);

    assert.equal((await call("POST", `/items/${id}/unanswer`, {})).status, 200);
    assert.equal((await answer("no")).status, 200);
    assert.doesNotMatch(await itemsOf("--needs-me"), /pull\/150/);
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(home, new RegExp(`data-key="today-item-${id}"`));
    assert.equal((await call("POST", `/items/${id}/unanswer`, {})).status, 200);
    assert.match(await itemsOf("--needs-me"), /pull\/150 \| ask: Review this\? \(no answer yet\)$/m);
  });

  test("a review draft shows its verdict and each file:line comment with Copy", async () => {
    const pr = "https://github.com/acme/web/pull/142";
    const file = join(dir, "comments.json");
    writeFileSync(file, JSON.stringify([{ path: "src/limit.ts", line: 12, body: "Make it configurable." }]));
    await docket(["draft", pr, "review", "--stdin", "--verdict", "request_changes", "--comments", file], "Close.");
    const comment =
      /<li><code class="d-path" title="src\/limit\.ts:12"><bdi dir="ltr">src\/limit\.ts:12<\/bdi><\/code><div class="d-cbody md"><p>Make it configurable\.<\/p><\/div><button type="button" class="chip-btn" data-copy="Make it configurable\.">Copy<\/button><\/li>/;
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    const send = new RegExp(`data-key="today-send-${pr}-review"[\\s\\S]*?</li>`).exec(home)?.[0] ?? "";
    assert.match(send, /<span class="pill tone-orange">request changes<\/span>/);
    assert.match(send, comment);
    assert.doesNotMatch(send, /one-line/);
    assert.match(send, /<span class="need-sub">acme\/web#142<\/span>/);

    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Cap limits", needs_me: true }),
    );
    const after = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(after, new RegExp(`data-key="today-send-${pr}`));
    const row = /<li[^>]*data-key="today-item-\d+"(?:(?!<\/li>)[\s\S])*Cap limits[\s\S]*?<\/li>/.exec(after)?.[0] ?? "";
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
    const send = new RegExp(`data-key="today-send-${pr}-web-143"[\\s\\S]*?</li>`).exec(home)?.[0] ?? "";
    assert.match(send, /<div class="n-body md"><p>Two notes\.<\/p><\/div>/);
    assert.match(send, /src\/limit\.ts:12/);

    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "github", kind: "review_request", url: pr, title: "Cap bursts v2", needs_me: true }),
    );
    const after = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(after, new RegExp(`data-key="today-send-${pr}`));
    assert.match(after, /<div class="n-body n-draft md"><p>Two notes\.<\/p><\/div>/);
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
    assert.match(page, /<div class="d-body md"><p>Two notes\.<\/p><\/div>/);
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
      /data-fold-key="nfold-today-gate-ENG-7">\s*<button type="button" class="n-caret" data-fold-toggle aria-expanded="false"[^>]*><svg[^>]*>[\s\S]*?<\/svg><\/button>\s*<span class="need-main"><span class="need-line"><span class="need-title">use <code>retry_after[\s\S]*?<\/span><\/span><span class="need-sub">[^<]*<\/span><\/span>/,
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
    assert.match(page, /<span class="d-label">ask <code>ops<\/code><\/span>/);
    assert.match(page, /<summary>about <strong>limits<\/strong> <span class="ts">added [^<]+<\/span><\/summary>/);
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
    assert.match(html, /data-key="today-match-ENG-7-ask product"/);
    assert.doesNotMatch(html, /data-key="today-send-ENG-7-ask product"/);
    assert.doesNotMatch(html, /class="live"/);
  });

  test("blocks render in the saved layout, a bad layout is refused, and tickets show what needs you", async () => {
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
    const layout = { left: ["waiting", "activity"], right: ["tickets"] };
    assert.equal((await setConfigKey("layout", JSON.stringify(layout))).status, 200);
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const order = (col: string) =>
      [
        ...(
          new RegExp(`data-col="${col}">([\\s\\S]*?)</div>\\s*(<div class="col"|</main>)`).exec(html)?.[1] ?? ""
        ).matchAll(/<div class="block" data-block="([a-z]+)"(?! hidden)/g),
      ].map((m) => m[1]);
    assert.deepEqual(order("left").slice(0, 2), ["waiting", "activity"]);
    assert.equal(order("right")[0], "tickets");
    assert.match(
      html,
      /data-key="t-ENG-42"[\s\S]*?<span class="pill tone-red need-pill" title="[^"]*Review[^"]*">\d+ needs? you<\/span>/,
    );
    const ticket = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(ticket, /data-fold="Needs you" aria-expanded="true">Needs you<\/button><\/h2>[\s\S]*?pull\/9/);
    const bad = await setConfigKey("layout", '{"left":["activity","activity"],"right":[]}');
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /layout lists a block twice/);
    assert.equal((await setConfigKey("layout", '{"left":["nope"],"right":[]}')).status, 400);
  });

  test("the overview sits in the top row: needs you with the oldest, in and out, stuck, handled per day", async () => {
    await askGate();
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["step", "add", "ENG-42", "ship it"]);
    await docket(["done", "ENG-42#1"]);
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const top = /data-col="top">([\s\S]*?)<\/div>\s*<div class="col" data-col="left">/.exec(html)?.[1] ?? "";
    assert.match(top, /data-block="overview"/);
    assert.match(top, /<span class="tile-title">Needs you<\/span>[\s\S]*?<div class="hero">2<\/div>/);
    assert.match(top, /<a class="tile-note" href="\/t\/ENG-\d+">oldest /);
    assert.match(top, /<span class="tile-title">In \/ out<\/span>[\s\S]*?class="line-a"/);
    assert.match(
      top,
      /<span class="tile-title">Stuck<\/span><\/div><div class="hero(?: is-clear)?">\d+<\/div><ul class="stuck-list">/,
    );
    assert.match(top, /<span class="tile-title">Handled<\/span><\/div><div class="hero">1<\/div>/);
    assert.match(top, /data-tip="[^"]*Steps 1"/);
    assert.equal(
      [...top.matchAll(/<div class="area bars"><div class="plot">((?:<span[^>]*>.*?<\/span>)*)/g)][0]?.[1]?.match(
        /<span/g,
      )?.length,
      14,
    );
    assert.match(
      html,
      /data-key="t-ENG-42"[\s\S]*?<span class="t-progress style-ring"><svg class="ring"[\s\S]*?<span class="pct">50%<\/span>/,
    );

    assert.equal((await setConfigKey("horizon", '"7d"')).status, 200);
    assert.equal((await setConfigKey("progressStyle", '"half"')).status, 200);
    const after = await (await fetch(`${server.url}/?part=1`)).text();
    assert.equal(
      /<div class="area bars"><div class="plot">((?:<span[^>]*>.*?<\/span>)*)/.exec(after)?.[1]?.match(/<span/g)
        ?.length,
      7,
    );
    assert.match(after, /<span class="t-progress style-half"><svg class="half"/);
    const ticket = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(ticket, /<span class="t-progress style-half big">/);
    assert.equal((await setConfigKey("horizon", '"9d"')).status, 400);
    assert.equal((await setConfigKey("progressStyle", '"pie"')).status, 400);
  });

  test("a card can move to the top row or be hidden, and settings can show it again", async () => {
    const layout = { top: ["tickets"], left: ["today"], right: ["overview"] };
    assert.equal((await setConfigKey("layout", JSON.stringify(layout))).status, 200);
    assert.equal((await setConfigKey("hiddenBlocks", '["activity"]')).status, 200);
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(html, /data-col="top"><div class="block" data-block="tickets" id="b-tickets">/);
    assert.match(html, /<div class="block" data-block="activity" id="b-activity" hidden><\/div>/);
    assert.match(html, /data-col="right"><div class="block" data-block="overview" id="b-overview"><details/);
    const settings = await (await fetch(`${server.url}/settings?part=1`)).text();
    assert.match(
      settings,
      /class="chip-toggle" aria-pressed="false" data-config="hiddenBlocks" data-value="\[\]">Activity</,
    );
    const bad = await setConfigKey("hiddenBlocks", '["nope"]');
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /hiddenBlocks has an unknown block nope/);
    const twice = await setConfigKey("layout", '{"top":["today"],"left":["today"],"right":[]}');
    assert.equal(twice.status, 400);
  });

  test("pages carry the Docket name and logo", async () => {
    const home = await (await fetch(`${server.url}/`)).text();
    assert.match(home, /<title>Docket<\/title>/);
    assert.match(home, /<a class="brand" href="\/"><span class="logo"><svg [^>]*>[\s\S]*?<\/svg><\/span>Docket/);
    assert.match(await (await fetch(`${server.url}/settings`)).text(), /<title>Settings · Docket<\/title>/);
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
    assert.match(loose?.href ?? "", /^\/#item-\d+$/);
    assert.equal(loose?.out, "https://github.com/acme/api/pull/5");
    assert.ok(hook.some((h) => h.kind === "Step" && h.href === "/t/ENG-7"));
    assert.deepEqual(await find("   "), []);
    assert.ok(Array.isArray(await find('"%_\\')));
    const page = await (await fetch(`${server.url}/`)).text();
    assert.match(page, /data-search-box/);
    assert.doesNotMatch(page, /data-filter/);
    assert.match(await (await fetch(`${server.url}/settings`)).text(), /<a class="gear on" href="\/"/);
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
      "Step 1. ENG-42 handover",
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
    assert.match(html, /<li class="need[^"]*" data-key="today-item-\d+"[^>]*data-ws="beta">/);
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
    await docket(["ask", url, "Reply", "today?"]);
    await docket(["attach", url, "ENG-7"]);
    const html = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    const row = /<li class="need[^"]*one-line[^"]*" data-key="item-\d+"[\s\S]*?<\/li>/.exec(html)?.[0] ?? "";
    assert.match(row, /<span class="need-main" title="slack · beta · yui"><span class="need-line">/);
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
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(html, new RegExp(`<a class="need-title" href="${message}" target="_blank"`));
    assert.match(html, new RegExp(`data-href="${message}"[\\s\\S]*?data-open="${message}"`));
    assert.match(
      html,
      /data-href="linear:\/\/acme\/issue\/ENG-9"[\s\S]*?data-open="linear:\/\/acme\/issue\/ENG-9"[\s\S]*?data-copy="https:\/\/linear.app\/acme\/issue\/ENG-9"/,
    );
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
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
    assert.match(html, /<span class="need-sub"><span class="sub-text">grafana/);
    assert.match(
      index.headers.get("content-security-policy") ?? "",
      /img-src 'self' data: https:\/\/avatars\.githubusercontent\.com /,
    );
  });

  test("text from the DB is escaped", async () => {
    await docket(["ticket-new", "NEW-xss", "<script>alert(1)</script>"]);
    const html = await (await fetch(`${server.url}/`)).text();
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  test("a foreign Host or a missing token is refused", async () => {
    assert.equal(await rawGet("/", "evil.example:80"), 403);
    const port = new URL(server.url).port;
    assert.equal(await rawGet("/", `localhost:${port}`), 200);
    assert.equal((await call("POST", "/items/1/close", {}, "wrong")).status, 401);
  });

  test("without --lan-host the dashboard has no phone link and a LAN name is refused", async () => {
    assert.equal(await rawGet("/", `air.test:${new URL(server.url).port}`), 403);
    assert.doesNotMatch(await (await fetch(`${server.url}/settings?part=1`)).text(), /set-label">Phone</);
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
    const id = /^#(\d+)/.exec(await itemsOf("--needs-me"))?.[1] ?? "";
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
    assert.match(await itemsOf("--all"), /pull\/9 \| ask: Review this\? \(no answer yet\) \| closed$/m);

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
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), /data-key="today-match-ENG-7-tell qa"/);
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
    assert.deepEqual([failed.status, failed.detail], ["failed", "no source is on (docket config fetch)"]);
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      html,
      /<div class="sync"><button type="button" class="ic ic-sync sync-btn bad" data-act="sync" data-what="sources" title="Sync sources\nFailed: no source is on \(docket config fetch\)"/,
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
      /class="ic ic-sync sync-btn" data-act="sync" data-what="sources" title="Syncing" aria-label="Syncing" disabled>/,
    );
    assert.match(running, /<button type="button" data-act="sync" data-what="all" disabled>/);
    assert.match(running, /<span class="src src-busy" title="started [^"]*"><i><\/i>Agent<\/span>/);
    const finished = await waitFor(async () => {
      const s = await syncState();
      return s.status === "running" ? undefined : s;
    });
    assert.deepEqual([finished.status, finished.detail], ["finished", `${dbFile} ${server.url}`]);
    assert.match(
      await (await fetch(`${server.url}/?part=1`)).text(),
      /<div class="sync"><button type="button" class="ic ic-sync sync-btn" data-act="sync" data-what="sources" title="Sync sources\n[^"]+"/,
    );

    setCommand(["node", "-e", "console.error('no connector'); process.exit(3)"]);
    assert.equal((await call("POST", "/sync", { what: "agent" })).status, 202);
    const failed = await waitFor(async () => {
      const s = await syncState();
      return s.status === "running" ? undefined : s;
    });
    db.close();
    assert.deepEqual([failed.status, failed.detail], ["failed", "exit 3: no connector"]);
    assert.match(
      await (await fetch(`${server.url}/?part=1`)).text(),
      /<span class="src src-bad" title="last run [^"]*\nauto sync off\nexit 3: no connector"><i><\/i>Agent<\/span>/,
    );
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
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), /auto sync every 4h\nnext \d\d:\d\d"/);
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
  test("every route needs the token except the OpenAPI document, which lists them all", async () => {
    const bare = await fetch(`${server.url}/api/v1/tickets`);
    assert.equal(bare.status, 401);
    assert.match(((await bare.json()) as { error: string }).error, /Authorization: Bearer/);
    const doc = (await (await fetch(`${server.url}/api/v1/openapi.json`)).json()) as {
      paths: Record<
        string,
        Record<string, { operationId: string; parameters?: { in: string; description?: string }[] }>
      >;
    };
    const ops = Object.values(doc.paths).flatMap((p) => Object.values(p));
    assert.deepEqual(ops.map((o) => o.operationId).sort(), ROUTES.map((r) => r.name).sort());
    for (const o of ops) for (const p of o.parameters ?? []) assert.ok(p.description, `${o.operationId} ${p.in} param`);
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
    assert.match(await docket(["ticket", "ENG-42"]), /^ENG-42 \| todo \|[\s\S]*owner: ana/);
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

describe("mcp", () => {
  async function rpc(method: string, params?: unknown, id: number | null = 1): Promise<Response> {
    return fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${server.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, ...(id === null ? {} : { id }), ...(params ? { params } : {}) }),
    });
  }
  type Tool = {
    name: string;
    inputSchema: { properties: Record<string, unknown>; required?: string[] };
    annotations: Record<string, boolean>;
  };
  const result = async <T>(r: Response) => ((await r.json()) as { result: T }).result;

  test("initialize answers the asked protocol version, and a notification gets 202", async () => {
    const init = await result<{ protocolVersion: string; serverInfo: { name: string }; instructions: string }>(
      await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      }),
    );
    assert.equal(init.protocolVersion, "2025-06-18");
    assert.equal(init.serverInfo.name, "docket");
    assert.match(init.instructions, /Never answer a gate/);
    const note = await rpc("notifications/initialized", undefined, null);
    assert.equal(note.status, 202);
    assert.equal(await note.text(), "");
  });

  test("the tools are the 26 agent tools: no dashboard routes, no human answers, no near-twins", async () => {
    const { tools } = await result<{ tools: Tool[] }>(await rpc("tools/list"));
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        "plate",
        "ticket",
        "item",
        "note",
        "search",
        "day",
        "sources",
        "done",
        "later",
        "drop",
        "reopen",
        "start",
        "ticket_new",
        "ticket_set",
        "step",
        "log",
        "note_save",
        "draft_save",
        "wait_add",
        "ask",
        "attach",
        "item_put",
        "fetch",
        "source_status",
        "match",
        "backup",
      ],
    );
    const tool = (name: string) => tools.find((t) => t.name === name) as Tool;
    assert.equal(tool("match").inputSchema.properties.answer, undefined);
    assert.equal(tool("plate").inputSchema.properties.agent, undefined);
    assert.deepEqual(tool("done").inputSchema.required, ["row"]);
    assert.equal(tool("plate").annotations.readOnlyHint, true);
    assert.equal(tool("note_save").annotations.destructiveHint, true);
    assert.equal(tool("log").annotations.destructiveHint, false);
    assert.ok(JSON.stringify(tools).length < 16_000);
  });

  test("a tool call writes through the same functions, and a refusal is a tool error", async () => {
    const ok = await result<{ content: { text: string }[]; isError: boolean }>(
      await rpc("tools/call", { name: "log", arguments: { id: "ENG-42", text: "from mcp" } }),
    );
    assert.equal(ok.isError, false);
    assert.match(await eventsOf("ENG-42", "-n", "1"), /from mcp$/);
    const bad = await result<{ content: { text: string }[]; isError: boolean }>(
      await rpc("tools/call", { name: "ticket_set", arguments: { id: "ENG-42", status: "x".repeat(300) } }),
    );
    assert.equal(bad.isError, true);
    assert.match(bad.content[0]?.text ?? "", /status is 300 chars/);
    const answer = await result<{ isError: boolean; content: { text: string }[] }>(
      await rpc("tools/call", { name: "match", arguments: { id: "ENG-42", label: "x", answer: "yes" } }),
    );
    assert.match(answer.content[0]?.text ?? "", /unknown argument field answer/);
    const unknown = (await (await rpc("tools/call", { name: "gate", arguments: {} })).json()) as {
      error: { code: number };
    };
    assert.equal(unknown.error.code, -32602);
    const method = (await (await rpc("resources/list")).json()) as { error: { code: number } };
    assert.equal(method.error.code, -32601);
  });

  test("mcp needs the token, refuses a foreign Origin and takes POST only", async () => {
    assert.equal((await fetch(`${server.url}/mcp`, { method: "POST", body: "{}" })).status, 401);
    const foreign = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}`, origin: "https://evil.example" },
      body: "{}",
    });
    assert.equal(foreign.status, 403);
    assert.equal(
      (await fetch(`${server.url}/mcp`, { headers: { authorization: `Bearer ${server.token}` } })).status,
      405,
    );
    const garbled = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.token}` },
      body: "{not json",
    });
    assert.equal(((await garbled.json()) as { error: { code: number } }).error.code, -32700);
  });
});

describe("send later", () => {
  test("a draft due to send is a Send row under Due on the plate, a later one stays visible under Send later", async () => {
    await docket(["draft", "ENG-7", "due now", "--stdin", "--send-at", "1m"], "ping product");
    await docket(["draft", "ENG-7", "for later", "--stdin", "--send-at", "2026-12-31 12:00"], "year end");
    const db = new DatabaseSync(dbFile);
    db.prepare("UPDATE draft SET send_at = ? WHERE label = 'due now'").run(new Date(Date.now() - 60_000).toISOString());
    db.close();
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    const reply = plateGroup(html, "Due");
    assert.match(reply, /data-key="today-send-ENG-7-due now"[\s\S]*?data-copy="ping product"/);
    assert.match(
      reply,
      /data-fold-key="nfold-today-send-ENG-7-due now">(?:(?!<\/li>)[\s\S])*<div class="n-more"><div class="n-body md"><p>ping product<\/p><\/div><\/div>/,
    );
    assert.match(reply, /data-act="sent" data-ticket="ENG-7" data-label="due now"/);
    assert.match(reply, /data-act="draft-later" data-ticket="ENG-7" data-label="due now" data-for="tomorrow"/);
    assert.match(reply, /<li class="need tone-teal" data-key="today-send-ENG-7-due now"/);
    assert.doesNotMatch(reply, /data-key="today-send-ENG-7-for later"/);
    assert.match(
      plateGroup(html, "Send later"),
      /data-key="today-send-ENG-7-for later"[\s\S]*?<span class="dim-label">send 12-31 12:00<\/span>/,
    );
    const later = await call("POST", `/tickets/ENG-7/drafts/${encodeURIComponent("due now")}/later`, { for: "1h" });
    assert.equal(later.status, 200);
    const moved = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(plateGroup(moved, "Due"), /data-key="today-send-ENG-7-due now"/);
    assert.match(plateGroup(moved, "Send later"), /data-key="today-send-ENG-7-due now"/);
  });

  test("a draft for an item docket has no row is a Send row; an internal draft shows on its ticket page only", async () => {
    await docket(["draft", "https://github.com/acme/web/pull/150", "review", "--stdin"], "Looks good.");
    await docket(["draft", "ENG-7", "PR body", "--stdin", "--internal"], "Adds a cap.");
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(
      plateGroup(html, "Due"),
      /<li class="need tone-teal" data-key="today-send-https:\/\/github.com\/acme\/web\/pull\/150-review"/,
    );
    assert.doesNotMatch(html, /PR body/);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(page, /data-key="td-PR body"/);
    await docket(["draft", "ENG-7", "PR body", "--stdin"], "Adds a cap, configurable.");
    assert.doesNotMatch(await (await fetch(`${server.url}/?part=1`)).text(), /PR body/);
    assert.equal((await call("PUT", "/tickets/ENG-7/drafts/PR%20body", { body: "x", internal: false })).status, 200);
    assert.match(await (await fetch(`${server.url}/?part=1`)).text(), /data-key="today-send-ENG-7-PR body"/);
  });

  test("a ticket page hides empty parts: no tracker link, no dash rows, one line for empty sections, its only note open", async () => {
    await docket(["ticket-new", "ENG-90", "Spec the cap"]);
    await docket(["note-save", "ENG-90", "Design", "--stdin"], "## Problem\nExports loop.");
    const page = await (await fetch(`${server.url}/t/ENG-90?part=1`)).text();
    assert.doesNotMatch(page, /tracker ↗/);
    assert.doesNotMatch(page, /<dd><span class="muted">–<\/span><\/dd>/);
    assert.doesNotMatch(page, /<dt>Approve\?<\/dt>/);
    assert.match(page, /<p class="none-line">No steps, items, waits, drafts or files<\/p>/);
    assert.doesNotMatch(page, /class="(steps-sec|items-sec|waits-sec|drafts)"/);
    assert.match(page, /<details data-key="note-Design" open>/);
    assert.match(page, /data-copy="## Problem\nExports loop.">[\s\S]*?Copy markdown/);
    assert.doesNotMatch(page, /Open as GitHub issue/);

    await docket(["step", "add", "ENG-90", "write the spec"]);
    await docket(["note-save", "ENG-90", "Notes", "--stdin"], "x");
    const more = await (await fetch(`${server.url}/t/ENG-90?part=1`)).text();
    assert.match(more, /<p class="none-line">No items, waits, drafts or files<\/p>/);
    assert.match(more, /<details data-key="note-Design">/);
    const tracked = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    assert.match(
      tracked,
      /<a class="head-link" href="https:\/\/tracker.example.com\/acme\/issue\/ENG-42"[^>]*>tracker ↗<\/a>/,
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

  test("a Send row opens its thread and has Copy & open; one with no thread says no link", async () => {
    await docket(
      ["draft", "ENG-7", "reply owners", "--stdin", "--item", "https://acme.slack.com/archives/C1/p1700000000000100"],
      "Done, see #12.",
    );
    await docket(["draft", "ENG-7", "post in ops", "--stdin", "--channel", "#ops"], "Deploying now.");
    const reply = plateGroup(await (await fetch(`${server.url}/?part=1`)).text(), "Due");
    const linked = /<li [^>]*data-key="today-send-ENG-7-reply owners"[\s\S]*?<\/li>/.exec(reply)?.[0] ?? "";
    assert.match(linked, /<a class="need-title" href="https:\/\/acme.slack.com\/archives\/C1\/p1700000000000100"/);
    assert.match(
      linked,
      /<button type="button" class="chip-btn" data-copy="Done, see #12." data-open="https:\/\/acme.slack.com\/archives\/C1\/p1700000000000100">Copy &amp; open<\/button>/,
    );
    assert.doesNotMatch(linked, /no link/);
    const bare = /<li [^>]*data-key="today-send-ENG-7-post in ops"[\s\S]*?<\/li>/.exec(reply)?.[0] ?? "";
    assert.match(
      bare,
      /<span class="need-title">post in ops<\/span><span class="chip tone-grey"[^>]*>no link<\/span><\/span><span class="need-sub">#ops<\/span><\/span>/,
    );
    assert.doesNotMatch(bare, /Copy &amp; open/);
  });

  test("a draft on an item row has Copy & open to the item", async () => {
    await docket(
      ["item", "put", "--stdin"],
      '{"source":"github","kind":"review_request","url":"https://github.com/acme/web/pull/77","title":"Cap exports","needs_me":true}',
    );
    await docket(["draft", "https://github.com/acme/web/pull/77", "review", "--stdin"], "LGTM");
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(html, /data-copy="LGTM" data-open="https:\/\/github.com\/acme\/web\/pull\/77">Copy &amp; open</);
  });

  test("a stored layout and hidden list that still name the Drafts card render and save", async () => {
    const db = new DatabaseSync(dbFile);
    db.prepare("INSERT OR REPLACE INTO config(key, value) VALUES (?, ?)").run(
      "layout",
      JSON.stringify({ top: ["overview"], left: ["today", "drafts"], right: ["reply"] }),
    );
    db.prepare("INSERT OR REPLACE INTO config(key, value) VALUES (?, ?)").run("hiddenBlocks", '["drafts"]');
    db.close();
    const html = await (await fetch(`${server.url}/?part=1`)).text();
    assert.match(html, /data-col="left"><div class="block" data-block="activity"/);
    assert.doesNotMatch(html, /data-block="(drafts|today)"/);
    const settings = await (await fetch(`${server.url}/settings?part=1`)).text();
    assert.doesNotMatch(settings, /drafts/i);
    assert.equal((await setConfigKey("hiddenBlocks", '["activity"]')).status, 200);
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
        /<a class="src src-bad" href="\/settings" title="[^"]+"><i><\/i>Backup<\/a>/,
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
  async function card(query = "", cls = "activity"): Promise<string> {
    const html = await (await fetch(`${server.url}/?part=1${query}`)).text();
    return new RegExp(`<section class="${cls}">[\\s\\S]*?<\\/section>`).exec(html)?.[0] ?? "";
  }

  const activity = (query = "") => card(query, "activity");

  function title(html: string, key = "Activity"): string {
    return new RegExp(`data-fold="${key}" aria-expanded="true">([^<]+)<`).exec(html)?.[1] ?? "";
  }

  function step(html: string, label: string): string | null {
    const b = new RegExp(`<button type="button" class="ic" title="${label}"[^>]*>`).exec(html)?.[0];
    assert.ok(b, `no ${label} button`);
    return / disabled>$/.test(b) ? null : (/data-day="([^"]*)"/.exec(b)?.[1] ?? "");
  }

  function row(html: string, key: string): string {
    return new RegExp(`<li[^>]*data-key="${key}"[\\s\\S]*?</li>`).exec(html)?.[0] ?? "";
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

  test("rendering Today writes nothing, so the page does not refresh itself in a loop", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "grafana", kind: "alert", ref: "a", title: "x" }),
    );
    const db = new DatabaseSync(dbFile);
    const version = () => (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    await card();
    const before = version();
    await card();
    await card();
    assert.equal(version(), before);
    db.close();
  });

  test("Activity opens on the plate by group, each row with its own controls", async () => {
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "grafana", kind: "alert", ref: "alert-1", title: "API 5xx", needs_me: true }),
    );
    await askGate();
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["start", "ENG-42#1"]);
    const html = await card();
    assert.equal(title(html), "Activity");
    assert.match(html, /<p class="empty" data-tab-panel="done" hidden>Nothing done yet today<\/p>/);
    assert.match(
      html,
      /data-tabs="activity"><button type="button" role="tab" class="tab on" data-tab="open" aria-selected="true">Open/,
    );
    assert.match(
      html,
      /data-group="plate:Alerts" data-tab-panel="open all" open><summary><span class="g-label">Alerts<\/span><span class="count" data-tab-panel="open">1<\/span>/,
    );
    const alert = row(html, "today-item-\\d+");
    assert.match(alert, /API 5xx/);
    assert.match(alert, /data-act="item-done"/);
    assert.match(alert, /data-act="pin" data-row="item-\d+"/);
    const gate = row(html, "today-gate-ENG-42");
    assert.match(gate, /data-act="gate" data-ticket="ENG-42" data-answer="yes"/);
    const doing = row(html, "today-step-ENG-42-1");
    assert.match(doing, /write the migration/);
    assert.match(doing, /data-act="step-done" data-ticket="ENG-42" data-n="1"/);
    assert.match(doing, /data-copy="ENG-42#1"/);
    assert.doesNotMatch(doing, /data-act="pin"/);
    const id = /data-key="today-item-(\d+)"/.exec(alert)?.[1];
    const page = await (await fetch(`${server.url}/?part=1`)).text();
    assert.equal([...page.matchAll(new RegExp(`data-key="(today-)?item-${id}"`, "g"))].length, 1);
  });

  test("a past day shows what closed that day in the group it sat in; Open is off; arrows step over empty days", async () => {
    event("2026-08-03 10:00", "ENG-42", "step", "step 1 done: write the migration");
    event("2026-08-03 11:00", "ENG-42", "log", "read the code");
    event("2026-08-05 09:00", "ENG-7", "decision", "cap exports at 10 a minute");
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["done", "ENG-42#1"]);
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({
        source: "github",
        kind: "review_request",
        url: "https://github.com/acme/web/pull/88",
        title: "Fix login",
        needs_me: true,
      }),
    );
    const db = new DatabaseSync(dbFile);
    db.prepare("UPDATE step SET done_at = '2026-08-03T01:00:00.000Z' WHERE ticket_id = 'ENG-42' AND n = 1").run();
    db.prepare("UPDATE item SET closed_at = '2026-08-03T03:00:00.000Z' WHERE url LIKE '%/pull/88'").run();
    db.close();
    const monday = await activity("&day=2026-08-03");
    assert.equal(title(monday, "Activity"), "Mon 2026-08-03");
    assert.match(monday, /<a class="day-back" href="\/" data-day="">Back to today<\/a>/);
    assert.match(monday, /data-tab="open" aria-selected="false" disabled>Open <b>0<\/b>/);
    assert.match(monday, /class="tab on" data-tab="done" aria-selected="true">Done <b>2<\/b>/);
    assert.match(plateGroup(monday, "Review"), /plate-done" data-tab-panel="done all">[\s\S]*?Fix login/);
    assert.match(plateGroup(monday, "Next"), /plate-done" data-tab-panel="done all">[\s\S]*?write the migration/);
    assert.ok(monday.indexOf("plate:Review") < monday.indexOf("plate:Next"));
    assert.doesNotMatch(monday, /read the code/);
    assert.equal(step(monday, "Next day"), "2026-08-05");

    const tuesday = await activity("&day=2026-08-04");
    assert.match(tuesday, /Nothing done on 2026-08-04/);
    assert.equal(step(tuesday, "Previous day"), "2026-08-03");
    assert.equal(step(tuesday, "Next day"), "2026-08-05");

    const now = await activity();
    assert.equal(title(now, "Activity"), "Activity");
    assert.equal(step(now, "Next day"), null);
    assert.equal(step(now, "Previous day"), "2026-08-05");
    assert.equal(step(await activity("&day=2026-08-05"), "Next day"), "");
  });

  test("Done shows each thing once: an answered reply with what you sent inside it, an own draft under Due, auto rows tagged", async () => {
    const thread = "https://acme.slack.com/archives/C1/p1700000000000100";
    await docket(
      ["item", "put", "--stdin"],
      [
        JSON.stringify({ source: "slack", kind: "thread", url: thread, title: "Shoma answered: yes", needs_me: true }),
        JSON.stringify({
          source: "linear",
          kind: "message",
          url: "https://linear.app/acme/issue/PLF-1#comment-1",
          title: "PLF-1 Bo commented: restarted",
          handled: "comment on someone else's issue",
        }),
      ].join("\n"),
    );
    await docket(["draft", "ENG-7", "rotate", "--stdin", "--item", thread], "rotating now");
    await docket(["done", "ENG-7/rotate", "--ref", `${thread}?reply=1`, "--stdin"], "rotating now, done by 3pm");
    await docket(
      ["item", "put", "--stdin"],
      JSON.stringify({ source: "slack", kind: "thread", url: thread, state: "replied", needs_me: false }),
    );
    await docket(["draft", "ENG-7", "tell qa", "--stdin"], "fix is on staging");
    await docket(
      ["done", "ENG-7/tell qa", "--ref", "https://acme.slack.com/archives/C2/p1700000000000200", "--stdin"],
      "fix is on staging now",
    );
    const html = await activity();
    const reply = plateGroup(html, "Reply");
    const done = /<ul class="rows plate-done"[\s\S]*?<\/ul>/.exec(reply)?.[0] ?? "";
    assert.match(
      done,
      /Shoma answered: yes[\s\S]*?<span class="dim-label">answered<\/span>[\s\S]*?Sent &quot;rotate&quot;[\s\S]*?rotating now, done by 3pm/,
    );
    assert.match(
      done,
      /PLF-1 Bo commented[\s\S]*?<span class="chip tone-grey" title="comment on someone else&#39;s issue">auto<\/span>/,
    );
    const due = plateGroup(html, "Due");
    assert.match(due, /data-key="today-done-sent-ENG-7-tell qa"[\s\S]*?fix is on staging now/);
    assert.doesNotMatch(due, /rotate/);
    assert.equal([...html.matchAll(/rotating now, done by 3pm/g)].length, 1);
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
    const after = await activity("&day=2026-07-31");
    assert.equal(title(after, "Activity"), "Fri 2026-07-31");
    assert.match(after, /cookie, not header/);
    const script = await (await fetch(`${server.url}/app.js`)).text();
    assert.match(script, /new URLSearchParams\(location\.search\);\s*params\.set\("part", "1"\)/);
  });

  test("a bad or future day falls back to today", async () => {
    for (const day of ["foo", "2026-13-40", "2026-02-30", "2999-01-01"]) {
      const res = await fetch(`${server.url}/?day=${day}`);
      assert.equal(res.status, 200, day);
      const html = /<section class="activity">[\s\S]*?<\/section>/.exec(await res.text())?.[0] ?? "";
      assert.equal(title(html, "Activity"), "Activity", day);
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
    for (const q of [`${id}`, `#${id}`, `item ${id}`, `item:${id}`, `item #${id}`]) {
      const found = (await (await call("GET", `/find?q=${encodeURIComponent(q)}`)).json()) as {
        title: string;
        sub: string;
      }[];
      assert.equal(found[0]?.title, "can you check the deploy", q);
      assert.match(found[0]?.sub ?? "", new RegExp(`^item ${id} · slack · mia`), q);
    }
  });
});

describe("row actions on the dashboard", () => {
  test("a dropped step keeps its number, shows under All and comes back from its menu", async () => {
    await docket(["step", "add", "ENG-42", "write the migration"]);
    await docket(["step", "add", "ENG-42", "ship it"]);
    assert.equal((await call("POST", "/rows/drop", { row: "ENG-42#1" })).status, 200);
    const page = await (await fetch(`${server.url}/t/ENG-42?part=1`)).text();
    const dropped = /<li class="dropped" data-key="s-1"[^>]*>[\s\S]*?<\/li>/.exec(page)?.[0] ?? "";
    assert.match(dropped, /data-tab-panel="all" hidden/);
    assert.match(dropped, /data-act="row-reopen" data-row="ENG-42#1"/);
    assert.match(page, /<li class="" data-key="s-2">/);
    const back = await call("POST", "/rows/reopen", { row: "ENG-42#1" });
    assert.match(((await back.json()) as { line: string }).line, /^ENG-42#1 {2}write the migration · open$/);
  });
});

describe("ticket items open and all", () => {
  test("finished items count under All only: merged or closed PRs, done reviews, handled Slack messages", async () => {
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
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(
      page,
      /data-tabs="items"><button[^>]*data-tab="open"[^>]*>Open <b>3<\/b><\/button><button[^>]*data-tab="all"[^>]*>All <b>7<\/b>/,
    );
    const rows = page.split('<li class="need').slice(1);
    const onlyAll = (title: string) => /^[^>]*data-tab-panel="all"/.test(rows.find((r) => r.includes(title)) ?? "");
    for (const title of ["merged pr", "closed pr", "reviewed", "handled"]) assert.ok(onlyAll(title), title);
    for (const title of ["open pr", "asks", "spec doc"]) assert.ok(!onlyAll(title), title);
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
      const page = (await get(lan.url, "/settings?part=1", `127.0.0.1:${port}`)).body;
      return /set-label">Phone<\/span><div class="set-control">(.*?)<\/div><\/div><\/div>/.exec(page)?.[1] ?? "";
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
    const home = await (await fetch(`${server.url}/?part=1`)).text();
    const ids = query<{ id: number; title: string }>("SELECT id, title FROM item");
    const idOf = (title: string) => ids.find((i) => i.title === title)?.id;
    const reply = idOf("can you look");
    for (const key of [`item-${reply}`, `item-${idOf("rev")}`, "send-ENG-7-tell qa"])
      assert.match(
        home,
        new RegExp(
          `data-key="menu-today-${key}"[\\s\\S]*?data-act="(item-ignore|draft-drop)"[^>]*>[\\s\\S]*?<span>Drop</span>`,
        ),
        key,
      );
    const before = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(before, /data-key="menu-wait-1"[\s\S]*?data-act="wait-drop" data-id="1">[\s\S]*?<span>Drop<\/span>/);
    assert.match(home, /<span class="need-age" title="added [^"]+">/);

    assert.equal((await call("POST", `/items/${reply}/ignore`, {})).status, 200);
    assert.equal((await call("POST", "/tickets/ENG-7/drafts/tell%20qa/drop", {})).status, 200);
    assert.equal((await call("POST", "/waits/1/drop", {})).status, 200);
    const after = await (await fetch(`${server.url}/?part=1`)).text();
    assert.doesNotMatch(after, /data-key="today-send-ENG-7-tell qa"/);
    assert.doesNotMatch(after, new RegExp(`data-key="today-item-${reply}"`));

    await docket(["step", "add", "ENG-7", "read the handler"]);
    await docket(["done", "ENG-7#1"]);
    const page = await (await fetch(`${server.url}/t/ENG-7?part=1`)).text();
    assert.match(
      page,
      /read the handler <span class="s-id">#1<\/span><\/span><\/span><span class="stamps">added [^<·]+ · done [^<]+<\/span>/,
    );
    assert.match(
      page,
      /<span class="dim-label">dropped<\/span> · [\s\S]*?<span class="stamps">seen [^<·]+ · dropped [^<]+<\/span>/,
    );
    assert.match(page, /<span class="stamps">asked [^<·]+ · dropped [^<]+<\/span>/);
    assert.match(
      page,
      /<li class="draft is-dropped"[^>]*data-tab-panel="all" hidden>[\s\S]*?<span class="pill tone-grey">dropped<\/span><span class="stamps">added [^<·]+ · dropped [^<]+<\/span>[\s\S]*?data-act="draft-restore"/,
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

    const ticket = await (await fetch(`${server.url}/t/ENG-1?part=1`)).text();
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

    const ticket = await (await fetch(`${server.url}/t/ENG-1`)).text();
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

    const view = await (await fetch(`${server.url}/t/ENG-1/files/report.html`)).text();
    assert.match(view, /<iframe class="file-frame" sandbox="allow-scripts" src="\/t\/ENG-1\/raw\/report\.html"/);
    const raw = await fetch(`${server.url}/t/ENG-1/raw/report.html`);
    assert.equal(raw.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(raw.headers.get("content-security-policy"), "sandbox allow-scripts; frame-ancestors 'self'");
    assert.match(await raw.text(), /<p>done<\/p>/);

    const image = await (await fetch(`${server.url}/t/ENG-1/files/img/shot%20one.png`)).text();
    assert.match(image, /<img class="file-img" src="\/t\/ENG-1\/raw\/img\/shot%20one\.png"/);
    assert.equal(
      (await fetch(`${server.url}/t/ENG-1/raw/img/shot%20one.png`)).headers.get("content-type"),
      "image/png",
    );

    const csv = await (await fetch(`${server.url}/t/ENG-1/files/rows.csv`)).text();
    assert.match(
      csv,
      /<div class="file-table"><table><thead><tr><th><button type="button" class="sort" data-sort>name<\/button><\/th><th><button type="button" class="sort" data-sort>count<\/button><\/th><\/tr><\/thead><tbody><tr><td>Lee, A<\/td><td>12<\/td><\/tr><tr><td>Kim<\/td><td>3<\/td><\/tr><\/tbody><\/table><\/div>/,
    );
    const tsv = await (await fetch(`${server.url}/t/ENG-1/files/counts.tsv`)).text();
    assert.match(
      tsv,
      /<th><button type="button" class="sort" data-sort>series<\/button><\/th>[\s\S]*<td>ui<\/td><td>9<\/td>/,
    );
    assert.equal(
      (await fetch(`${server.url}/t/ENG-1/raw/counts.tsv`)).headers.get("content-type"),
      "text/plain; charset=utf-8",
    );
    const log = await (await fetch(`${server.url}/t/ENG-1/files/run.log`)).text();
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
