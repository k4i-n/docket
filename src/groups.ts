import { DocketError } from "./util.ts";

export type GroupRule = { name: string; match: string };

type Grouped = { id: string; title: string | null };

export type TicketGroup<T> = { name: string; tickets: T[] };

const MAX_NAME = 40;

export function groupRules(value: unknown): GroupRule[] {
  const usage = 'ticketGroups takes a JSON array of {"name","match"}, e.g. [{"name":"Family","match":"^FML-"}]';
  if (!Array.isArray(value)) throw new DocketError(usage);
  const rules = value.map((v: unknown): GroupRule => {
    const { name, match } = (v ?? {}) as { name?: unknown; match?: unknown };
    if (typeof name !== "string" || typeof match !== "string") throw new DocketError(usage);
    const label = name.trim();
    if (label === "" || label.length > MAX_NAME || /\n/.test(label))
      throw new DocketError(
        `a ticket group name is one line of 1 to ${MAX_NAME} characters, not ${JSON.stringify(name)}`,
      );
    try {
      new RegExp(match, "i");
    } catch {
      throw new DocketError(`ticket group ${label} has match ${match}, which is not a valid regular expression`);
    }
    return { name: label, match };
  });
  if (new Set(rules.map((r) => r.name)).size !== rules.length)
    throw new DocketError("ticketGroups names a group twice");
  return rules;
}

function prefix(id: string): string {
  return id.split("-")[0] || id;
}

export function groupOf(rules: GroupRule[], t: Grouped): string {
  const rule = rules.find((r) => {
    const re = new RegExp(r.match, "i");
    return re.test(t.id) || re.test(t.title ?? "");
  });
  return rule?.name ?? prefix(t.id);
}

export function groupTickets<T extends Grouped>(rules: GroupRule[], tickets: T[]): TicketGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const t of tickets) {
    const name = groupOf(rules, t);
    groups.set(name, [...(groups.get(name) ?? []), t]);
  }
  return [...groups].map(([name, list]) => ({ name, tickets: list }));
}

export function isGrouped(rules: GroupRule[], tickets: Grouped[]): boolean {
  return new Set(tickets.map((t) => groupOf(rules, t))).size > 1;
}
