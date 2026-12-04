import { DocketError } from "./util.ts";

export type RecurringRule = { ticket: string; source?: string; kind?: string; channel?: string; author?: string };

type Placed = { source: string; kind: string; title: string | null; author: string | null };

const MATCH_KEYS = ["source", "kind", "channel", "author"] as const;
const USAGE =
  'recurring takes a JSON array of {"ticket", and any of "source","kind","channel","author"}, e.g. [{"ticket":"OPS-1","source":"slack","kind":"alert","channel":"alerts"}]';
const CHANNEL = /^#([^\s·]+) · /;

export function recurringRules(value: unknown): RecurringRule[] {
  if (!Array.isArray(value)) throw new DocketError(USAGE);
  return value.map((v: unknown): RecurringRule => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new DocketError(USAGE);
    const given = v as Record<string, unknown>;
    const unknown = Object.keys(given).find((k) => k !== "ticket" && !(MATCH_KEYS as readonly string[]).includes(k));
    if (unknown !== undefined) throw new DocketError(`recurring rule has an unknown key ${unknown} (${USAGE})`);
    const { ticket } = given;
    if (typeof ticket !== "string" || ticket.trim() === "") throw new DocketError(USAGE);
    const rule: RecurringRule = { ticket: ticket.trim() };
    for (const key of MATCH_KEYS) {
      const value = given[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || value.trim() === "")
        throw new DocketError(`recurring ${key} is a non-empty string`);
      rule[key] = key === "channel" ? value.trim().replace(/^#/, "") : value.trim();
    }
    if (MATCH_KEYS.every((k) => rule[k] === undefined))
      throw new DocketError(`recurring rule for ${rule.ticket} matches nothing: give source, kind, channel or author`);
    return rule;
  });
}

function sameSource(rule: string, source: string): boolean {
  return source === rule || source.startsWith(`${rule}-`);
}

function same(a: string | null | undefined, b: string): boolean {
  return a !== null && a !== undefined && a.toLowerCase() === b.toLowerCase();
}

export function recurringTicket(rules: RecurringRule[], i: Placed): string | null {
  const channel = CHANNEL.exec(i.title ?? "")?.[1];
  const rule = rules.find(
    (r) =>
      (r.source === undefined || sameSource(r.source, i.source)) &&
      (r.kind === undefined || r.kind === i.kind) &&
      (r.channel === undefined || same(channel, r.channel)) &&
      (r.author === undefined || same(i.author, r.author)),
  );
  return rule?.ticket ?? null;
}
