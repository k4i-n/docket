import type { Ctx, Result } from "./commands.ts";
import { all, type DraftRow, draftOwner, type ItemRow, one, type Ticket, type WaitRow } from "./db.ts";
import { dids } from "./did.ts";
import { itemLine, KIND_NAME, UNPLACED_HINT, unplacedItems, unplacedWhy } from "./items.ts";
import { sources as sourceList } from "./sources.ts";
import { cut, nowTs } from "./util.ts";

const MAX_ROWS = 40;
const MAX_LINE = 160;
const MAX_BODY = 1500;

function section(title: string, lines: string[], whole = false): string[] {
  if (lines.length === 0) return [`${title}: none`];
  const shown = lines.slice(0, MAX_ROWS).map((l) => `  ${whole ? l : cut(l, MAX_LINE)}`);
  const more = lines.length > MAX_ROWS ? [`  (+${lines.length - MAX_ROWS} more)`] : [];
  return [`${title}:`, ...shown, ...more];
}

function quoted(text: string | null): string {
  if (text === null) return "";
  return text
    .split("\n")
    .map((l) => `\n    > ${l}`)
    .join("");
}

function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim() !== "") ?? "";
}

export function sourceBrief(ctx: Ctx): Result {
  const sources = sourceList(ctx);
  const scripts = all<{ name: string }>(ctx.db, "SELECT name FROM script_source ORDER BY name").map((r) => r.name);
  const on = Object.keys(ctx.config.fetch).filter((k) => ctx.config.fetch[k] === true);
  const fetched = [...new Set(on.map((k) => (k.startsWith("slack-") ? "slack" : k))), ...scripts];
  const lines = [
    `docket fetches itself, do not read: ${fetched.join(", ") || "none"}`,
    ...section("sources", sources.text === "no sources synced yet" ? [] : sources.text.split("\n"), true),
  ];
  return { text: lines.join("\n"), json: { fetched, sources: sources.json } };
}

export function syncContext(ctx: Ctx, full = false): Result {
  const shown = (iso: string) => nowTs(new Date(iso), ctx.config.timezone);
  const ids = dids(ctx.db);
  const dirs = ctx.config.openDirs;
  const tickets = all<Pick<Ticket, "id" | "title">>(
    ctx.db,
    `SELECT id, title FROM ticket WHERE dir IN (${dirs.map(() => "?").join(", ")}) ORDER BY id`,
    ...dirs,
  );
  const drafts = all<DraftRow>(ctx.db, "SELECT * FROM draft WHERE status = 'draft' ORDER BY ticket_id, label");
  const pending = all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE status NOT IN ('draft', 'dropped') AND sent_text IS NULL ORDER BY ticket_id, label",
  );
  const waits = all<WaitRow>(ctx.db, "SELECT * FROM wait WHERE closed_at IS NULL ORDER BY asked_at, id");
  const loose = unplacedItems(ctx);
  const kinds = [...new Set(loose.map((i) => i.kind))]
    .map((kind) => {
      const mine = loose.filter((i) => i.kind === kind);
      return { kind, items: mine, open: mine.filter((i) => i.closed_at === null).length };
    })
    .sort((a, b) => b.open - a.open || b.items.length - a.items.length || a.kind.localeCompare(b.kind));

  const toJudge = all<ItemRow>(
    ctx.db,
    "SELECT * FROM item WHERE state = 'sent' AND closed_at IS NULL ORDER BY first_seen, id",
  );
  const fetched = all<ItemRow>(
    ctx.db,
    "SELECT * FROM item WHERE judge = 1 AND ignored IS NULL ORDER BY first_seen, id",
  );
  const comments = (d: DraftRow) => {
    const n = one<{ n: number }>(ctx.db, "SELECT count(*) AS n FROM draft_comment WHERE draft_id = ?", d.id)?.n ?? 0;
    return n === 0 ? [] : [`${n} comment${n === 1 ? "" : "s"}`];
  };
  const draftLine = (d: DraftRow) =>
    [
      ids.row("draft", d.id),
      draftOwner(d),
      d.label,
      d.channel ?? "-",
      ...(d.ticket_id !== null && d.item !== null ? [`for ${d.item}`] : []),
      ...(d.verdict === null ? [] : [d.verdict]),
      ...comments(d),
      ...(d.send_at ? [`send ${shown(d.send_at)}`] : []),
      firstLine(d.body),
    ].join(" | ");
  const lines = [
    ...section(
      "tickets",
      tickets.map((t) => `${t.id} ${t.title ?? ""}`),
    ),
    ...section("drafts not sent", drafts.map(draftLine)),
    ...(full || toJudge.length > 0
      ? section(
          "sent, wording pending",
          pending.map((d) => `${draftLine(d)} | posted ${d.posted_at ?? "-"}${d.match_ref ? " | match proposed" : ""}`),
        )
      : pending.length === 0
        ? []
        : [
            `sent, wording pending: ${pending.length}, listed when a sent message is to judge (--sync --full lists them)`,
          ]),
    ...section(
      "waits",
      waits.map((w) => `${ids.row("wait", w.id)} ${w.ticket_id} | ${w.who} | ${w.url} | asked ${shown(w.asked_at)}`),
    ),
    ...section(
      "to judge, the user's sent messages",
      toJudge.map(
        (i) => `${cut(`${ids.row("item", i.id)} | ${i.title ?? ""} | ${i.url ?? i.ref}`, MAX_LINE)}${quoted(i.body)}`,
      ),
      true,
    ),
    ...section(
      "to judge, fetched items, each against its ticket",
      fetched.map(
        (i) =>
          `${cut(`${ids.row("item", i.id)} | ${i.ticket_id ?? "unplaced"} | ${i.title ?? ""}`, MAX_LINE)}${quoted(i.body === null ? null : cut(i.body, MAX_BODY))}`,
      ),
      true,
    ),
    ...(kinds.length === 0 ? section("unplaced", []) : [`unplaced, each: ${UNPLACED_HINT}`]),
    ...kinds.flatMap((k) =>
      section(
        `unplaced ${KIND_NAME[k.kind] ?? k.kind} (${k.items.length}, ${k.open} open)`,
        k.items.map((i) => `${itemLine(ctx.db, i)} | why: ${unplacedWhy(ctx, i)}`),
      ),
    ),
  ];
  return {
    text: lines.join("\n"),
    json: {
      to_judge: toJudge,
      fetched_to_judge: fetched,
      tickets,
      drafts,
      pending,
      waits,
      loose: loose.slice(0, MAX_ROWS),
    },
  };
}
