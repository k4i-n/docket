import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { params, ROUTES } from "../src/api.ts";
import type { DraftRow, EventRow, ItemRow, WaitRow } from "../src/db.ts";
import { itemLine } from "../src/items.ts";
import { listSteps, stepDid, stepLine } from "../src/steps.ts";
import { cut, nowTs, today } from "../src/util.ts";

export type Target = { url: string; token: string };

function read<T>(dbFile: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function rows<T>(db: DatabaseSync, sql: string, ...args: (string | number)[]): T[] {
  return db.prepare(sql).all(...args) as unknown as T[];
}

function flag(flags: string[], name: string): string | undefined {
  const i = flags.indexOf(name);
  return i === -1 ? undefined : flags[i + 1];
}

export function nthStep(db: DatabaseSync, ticket: string, k: number): string {
  const row = db.prepare("SELECT n FROM step WHERE ticket_id = ? ORDER BY id LIMIT 1 OFFSET ?").get(ticket, k - 1) as
    | { n: number }
    | undefined;
  if (row === undefined) throw new Error(`${ticket} has no step ${k}`);
  return String(row.n);
}

export function didOf(dbFile: string, row: string): string {
  return read(dbFile, (db) => {
    const one = (sql: string, ...args: (string | number)[]) =>
      (db.prepare(sql).get(...args) as { id: number } | undefined)?.id;
    const step = /^(\S+)#(\d+)$/.exec(row);
    const wait = /^wait (\d+)$/.exec(row);
    const gate = /^gate (\S+)$/.exec(row);
    const draft = /^(.+?)\/([^/]+)$/.exec(row);
    const id = step
      ? one(
          "SELECT d.id FROM did d JOIN step s ON s.id = d.row WHERE d.kind = 'step' AND s.ticket_id = ? ORDER BY s.id LIMIT 1 OFFSET ?",
          step[1] as string,
          Number(step[2]) - 1,
        )
      : wait
        ? one("SELECT id FROM did WHERE kind = 'wait' AND row = ?", Number(wait[1]))
        : gate
          ? one("SELECT max(id) AS id FROM did WHERE kind = 'gate' AND ticket = ?", gate[1] as string)
          : draft
            ? one(
                "SELECT d.id FROM did d JOIN draft r ON r.id = d.row WHERE d.kind = 'draft' AND coalesce(r.ticket_id, r.item) = ? AND r.label = ?",
                draft[1] as string,
                draft[2] as string,
              )
            : one("SELECT max(id) AS id FROM did WHERE kind = 'ticket' AND ticket = ?", row);
    if (id === undefined || id === null) throw new Error(`no d# for ${row}`);
    return `d#${id}`;
  });
}

export function itemsText(dbFile: string, now: Date, flags: string[] = []): string {
  return read(dbFile, (db) => {
    const where: string[] = [];
    const args: string[] = [];
    if (!flags.includes("--all")) {
      where.push("closed_at IS NULL", "(snoozed_until IS NULL OR snoozed_until <= ?)");
      args.push(now.toISOString());
    }
    if (flags.includes("--needs-me")) where.push("needs_me = 1");
    const source = flag(flags, "--source");
    if (source !== undefined) {
      where.push("source = ?");
      args.push(source);
    }
    const ticket = flag(flags, "--ticket");
    if (ticket !== undefined) {
      where.push("ticket_id = ?");
      args.push(ticket);
    }
    const found = rows<ItemRow>(
      db,
      `SELECT * FROM item ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY needs_me DESC, changed_at DESC, id DESC`,
      ...args,
    );
    return found.map((i) => itemLine(db, i)).join("\n") || "no items";
  });
}

export function draftsText(dbFile: string, owner?: string): string {
  return read(dbFile, (db) => {
    if (owner === undefined) {
      const open = rows<DraftRow>(db, "SELECT * FROM draft WHERE status = 'draft' ORDER BY ticket_id, item, label");
      return (
        open
          .map((d) =>
            [d.ticket_id ?? d.item, d.label, d.ticket_id === null ? null : d.item, cut(d.body.split("\n")[0] ?? "", 80)]
              .filter((p) => p !== null)
              .join(" | "),
          )
          .join("\n") || "no open drafts"
      );
    }
    const byTicket = rows<{ id: string }>(db, "SELECT id FROM ticket WHERE id = ?", owner).length > 0;
    const found = byTicket
      ? rows<DraftRow>(db, "SELECT * FROM draft WHERE ticket_id = ? ORDER BY id", owner)
      : rows<DraftRow>(
          db,
          "SELECT * FROM draft WHERE item = ? ORDER BY id",
          owner.replace(/#.*$/, "").replace(/\/+$/, ""),
        );
    return (
      found
        .map((d) => {
          const comments =
            rows<{ n: number }>(db, "SELECT count(*) AS n FROM draft_comment WHERE draft_id = ?", d.id)[0]?.n ?? 0;
          const pending =
            d.status !== "draft" && d.status !== "dropped" && d.sent_text === null ? "wording pending" : null;
          const review =
            comments === 0 ? d.verdict : `${d.verdict ?? "review"}, ${comments} comment${comments === 1 ? "" : "s"}`;
          return [
            d.label,
            d.status,
            d.channel,
            byTicket ? d.item : d.ticket_id,
            review,
            d.posted_at,
            pending,
            d.match_ref === null ? null : "match proposed",
          ]
            .filter((p) => p !== null && p !== "")
            .join(" | ");
        })
        .join("\n") || "no drafts"
    );
  });
}

export function eventsText(dbFile: string, ticket: string, flags: string[] = []): string {
  const n = Number(flag(flags, "-n") ?? "20");
  const full = flags.includes("--full");
  return read(dbFile, (db) => {
    const found = rows<EventRow>(
      db,
      "SELECT * FROM event WHERE ticket_id = ? ORDER BY ts DESC, id DESC LIMIT ?",
      ticket,
      n,
    );
    return (
      found
        .map((e) => {
          const text = e.kind === "answer" ? e.text.replace("\n", " → ") : e.text;
          return `${e.ts} [${e.kind}] ${full ? text : cut(text, 120)}`;
        })
        .join("\n") || "no events"
    );
  });
}

export function stepsText(dbFile: string, ticket: string): string {
  return read(
    dbFile,
    (db) =>
      listSteps(db, ticket)
        .map((s, i) => stepLine(s, i + 1, stepDid(db, s)))
        .join("\n") || "no steps",
  );
}

export function waitsText(dbFile: string, now: Date): string {
  const shown = (iso: string) => nowTs(new Date(iso), "Asia/Tokyo");
  const open = waitsOpen(dbFile);
  return (
    open
      .map((w) =>
        [
          `#${w.id} ${w.ticket_id}`,
          w.who,
          `asked ${shown(w.asked_at)}`,
          w.ping_after === null
            ? null
            : w.ping_after <= now.toISOString()
              ? "ping now"
              : `ping after ${shown(w.ping_after)}`,
          w.url,
        ]
          .filter((p) => p !== null)
          .join(" | "),
      )
      .join("\n") || "no open waits"
  );
}

export function waitsOpen(dbFile: string): WaitRow[] {
  return read(dbFile, (db) => rows<WaitRow>(db, "SELECT * FROM wait WHERE closed_at IS NULL ORDER BY asked_at, id"));
}

export async function human(
  target: Target,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; text: string }> {
  const route = ROUTES.find((r) => r.name === name);
  if (route === undefined) throw new Error(`no route ${name}`);
  const rest = { ...args };
  let path = route.path;
  for (const p of params(route.path)) {
    path = path.replace(`{${p}}`, encodeURIComponent(String(rest[p])));
    delete rest[p];
  }
  const url = new URL(`/api/v1${path}`, target.url);
  const init: RequestInit = {
    method: route.method,
    headers: {
      authorization: `Bearer ${target.token}`,
      accept: "text/plain",
      "content-type": "application/json",
      "x-docket-actor": "human",
    },
  };
  if (route.method === "GET") {
    for (const [k, v] of Object.entries(rest)) url.searchParams.set(k, String(v));
  } else init.body = JSON.stringify(rest);
  const response = await fetch(url, init);
  const text = await response.text();
  if (response.ok) return { status: response.status, text };
  try {
    return { status: response.status, text: (JSON.parse(text) as { error: string }).error };
  } catch {
    return { status: response.status, text };
  }
}

export function listBody(html: string): string {
  return /<div class="list-body"[^>]*>([\s\S]*?)<\/div><\/section>/.exec(html)?.[1] ?? "";
}

export function drawerBody(html: string): string {
  return /<div class="drawer-body"[^>]*>([\s\S]*?)<\/div>\n<\/aside>/.exec(html)?.[1] ?? "";
}

export function needRows(html: string): string[] {
  return [...html.matchAll(/<li(?: data-open="[^"]*")? class="need[\s\S]*?\n<\/li>/g)].map((m) => m[0]);
}

export function verbRows(html: string, verb: string): string {
  return needRows(listBody(html))
    .filter((r) => r.includes(`<span class="verb verb-inline">${verb}</span>`))
    .join("");
}

export function keyRow(html: string, key: string): string {
  return needRows(html).find((r) => r.includes(` data-key="${key}"`)) ?? "";
}

export function rightPane(html: string): string {
  return /<section class="pane pane-ticket"[^>]*>([\s\S]*?)<\/section>\n<\/main>/.exec(html)?.[1] ?? "";
}

export function seed(dbFile: string, now: Date, timezone = "Asia/Tokyo"): void {
  const sql = readFileSync(join(import.meta.dirname, "fixtures", "seed.sql"), "utf8")
    .replaceAll("{{now}}", now.toISOString())
    .replaceAll("{{ts}}", nowTs(now, timezone))
    .replaceAll("{{today}}", today(now, timezone));
  const db = new DatabaseSync(dbFile);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`BEGIN; ${sql} COMMIT;`);
  } finally {
    db.close();
  }
}
