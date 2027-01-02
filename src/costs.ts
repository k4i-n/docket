import type { Ctx, Result } from "./commands.ts";
import { one } from "./db.ts";
import { type DidRow, didRow, didText } from "./did.ts";
import { entity, keyOf, resolveKey, sinceDay } from "./entity.ts";
import { modelName } from "./prices.ts";
import * as usage from "./usage.ts";
import { cut, DocketError, nowTs, startOfDayIso } from "./util.ts";

export type CostRow = usage.Sum & { did: string | null; key: string | null; kind: string; title: string };

const MAX_TITLE = 100;
const REST: Pick<CostRow, "did" | "key" | "kind" | "title"> = {
  did: null,
  key: null,
  kind: "ticket",
  title: "not tied to one item",
};

function named(ctx: Ctx, d: DidRow): Pick<CostRow, "did" | "key" | "kind" | "title"> {
  const e = entity(ctx, d);
  const kind = e.kind === "link" && e.type === "pr" ? "PR" : String(e.kind);
  return { did: didText(d.id), key: keyOf(ctx, d), kind, title: cut(String(e.title ?? ""), MAX_TITLE) };
}

export function costRows(ctx: Ctx, ticket: string): CostRow[] {
  return usage.ticketItems(ctx.db, ticket).map(({ did, ...sum }) => {
    const d = did === null ? undefined : didRow(ctx.db, did);
    return { ...sum, ...(d === undefined ? REST : named(ctx, d)) };
  });
}

function figures(sum: usage.Sum): string {
  return sum.cost === null ? usage.amount(sum.tokens) : `${usage.money(sum.cost)}  ${usage.amount(sum.tokens)}`;
}

function report(total: usage.Sum | null, rows: string[], models: (usage.Sum & { model: string })[]): string {
  if (total === null) return "no usage";
  return [
    usage.pair(total),
    ...rows.map((r) => `- ${r}`),
    ...(models.length === 0 ? [] : ["models:", ...models.map((m) => `- ${modelName(m.model)}  ${figures(m)}`)]),
    usage.tokenTypes(total),
  ].join("\n");
}

function sessionList(ctx: Ctx, line: usage.LooseLine): Result {
  const sessions = usage.looseSessions(ctx.db, line);
  const rows = sessions.map((s) => `- ${s.session}  ${nowTs(new Date(s.at), ctx.config.timezone)}  ${figures(s)}`);
  return { text: rows.length === 0 ? `nothing ${line}` : rows.join("\n"), json: { sessions } };
}

export function usageSet(ctx: Ctx, target: string, session: string, named: boolean): Result {
  const did = target === "triage" ? null : resolveKey(ctx, target, "ticket").id;
  if (named && one(ctx.db, "SELECT 1 FROM usage WHERE session = ?", session) === undefined)
    throw new DocketError(`no usage of session ${session}`, { try: "docket usage list unassigned" });
  const sum = usage.placeByHand(ctx, session, did);
  const moved = sum === null ? "nothing was waiting" : usage.pair(sum, ", ");
  return { text: `${target}: ${moved}`, json: { target, session, moved: sum } };
}

export function usageList(ctx: Ctx, key: string | null, since: string | null): Result {
  if (key === null) {
    const from = since === null ? "" : startOfDayIso(sinceDay(ctx, since), ctx.config.timezone);
    const total = usage.totalSum(ctx.db, from);
    const tickets = usage.ticketSums(ctx.db, from);
    const models = usage.modelSums(ctx.db, { from });
    const rows = tickets.map((t) =>
      [t.ticket ?? t.line, figures(t), t.title === null ? "" : cut(t.title, MAX_TITLE)].join("  ").trimEnd(),
    );
    return { text: report(total, rows, models), json: { total, tickets, models } };
  }
  if (key === "unassigned" || key === "pending") return sessionList(ctx, key);
  const d = resolveKey(ctx, key, "item");
  if (d.kind !== "ticket") {
    const total = usage.itemSum(ctx.db, d.id);
    return { text: report(total, [], []), json: { total } };
  }
  const ticket = d.ticket ?? "";
  const total = usage.ticketSum(ctx.db, ticket);
  const items = costRows(ctx, ticket);
  const models = usage.modelSums(ctx.db, { ticket });
  const rows = items.map((r) => [r.did, r.key, r.kind, figures(r), r.title].filter((p) => p !== null).join("  "));
  return { text: report(total, rows, models), json: { total, items, models } };
}

export function usageAdd(ctx: Ctx, input: string): Result {
  const counts = usage.store(ctx, usage.parseCalls(input), (key) => resolveKey(ctx, key, "item").id);
  return { text: `usage: ${counts.new} new, ${counts.known} already known`, json: counts };
}
