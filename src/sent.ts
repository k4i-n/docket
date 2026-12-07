import { type Ctx, log, match, posted } from "./commands.ts";
import { all, type DraftRow, draftOwner, type ItemRow } from "./db.ts";
import { startOfDayIso } from "./util.ts";

const PERMALINK = /^https:\/\/[^/]+\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?(?:.*&)?thread_ts=(\d+\.\d+))?/;
const HOUR = 3600;
const SAME_WORDS = 0.8;
const SAME_SIZE = 0.5;
const CHATTER = 20;

type Spot = { channel: string; ts: string; thread: string | null };
type Message = { item: ItemRow; spot: Spot; at: number; label: string };
export type Judged = { filled: number; proposed: number; logged: number; closed: number };

function spot(url: string | null): Spot | null {
  const m = PERMALINK.exec(url ?? "");
  if (m === null) return null;
  const [, channel = "", sec = "", micro = "", thread] = m;
  const ts = `${sec}.${micro}`;
  return { channel, ts, thread: thread === undefined || thread === ts ? null : thread };
}

function threadOf(s: Spot): string {
  return s.thread ?? s.ts;
}

function repliesTo(link: Spot, m: Spot): boolean {
  if (link.channel !== m.channel) return false;
  if (m.thread === null) return link.thread === null;
  return m.thread === threadOf(link);
}

function seconds(iso: string | null): number {
  return iso === null ? 0 : Date.parse(iso) / 1000;
}

function localSeconds(ctx: Ctx, ts: string | null): number | null {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})/.exec(ts ?? "");
  if (m === null) return null;
  const [, day = "", hour = "", minute = ""] = m;
  return seconds(startOfDayIso(day, ctx.config.timezone)) + Number(hour) * HOUR + Number(minute) * 60;
}

function channelName(text: string | null): string | null {
  return /(^|\s)(#[a-z0-9_-]+)/i.exec(text ?? "")?.[2]?.toLowerCase() ?? null;
}

function wording(m: Message): string {
  return m.item.body ?? m.item.title ?? "";
}

function words(text: string | null): Set<string> {
  return new Set(
    (text ?? "")
      .toLowerCase()
      .replace(/[’`]/g, "'")
      .match(/[a-z0-9][a-z0-9'.-]{2,}/g) ?? [],
  );
}

function sameText(draft: string | null, sent: string): boolean {
  const a = words(draft);
  const b = words(sent);
  const small = Math.min(a.size, b.size);
  if (small === 0 || small / Math.max(a.size, b.size) < SAME_SIZE) return false;
  return [...a].filter((w) => b.has(w)).length / small >= SAME_WORDS;
}

function candidates(ctx: Ctx, d: DraftRow, open: Message[]): Message[] {
  const link = spot(d.item);
  const after = seconds(d.created_at);
  const before = d.status === "draft" ? null : localSeconds(ctx, d.posted_at);
  return open.filter((m) => {
    if (m.at < after || (before !== null && m.at > before + HOUR) || d.match_no === m.item.url) return false;
    if (link !== null) return repliesTo(link, m.spot);
    const name = channelName(d.channel);
    return name !== null && name === channelName(m.label);
  });
}

function ticketOfThread(ctx: Ctx, m: Message): string | null {
  const rows = all<{ ticket_id: string; url: string | null }>(
    ctx.db,
    `SELECT ticket_id, url FROM item WHERE ticket_id IS NOT NULL AND instr(url, ?) > 0
     UNION ALL SELECT ticket_id, item FROM draft WHERE ticket_id IS NOT NULL AND instr(item, ?) > 0
     UNION ALL SELECT ticket_id, url FROM wait WHERE ticket_id IS NOT NULL AND instr(url, ?) > 0`,
    `/archives/${m.spot.channel}/`,
    `/archives/${m.spot.channel}/`,
    `/archives/${m.spot.channel}/`,
  );
  const thread = threadOf(m.spot);
  const found = rows.find((r) => {
    const s = spot(r.url);
    return s !== null && threadOf(s) === thread;
  });
  return found?.ticket_id ?? null;
}

export function judgeSent(ctx: Ctx): Judged {
  const done: Judged = { filled: 0, proposed: 0, logged: 0, closed: 0 };
  const open: Message[] = all<ItemRow>(
    ctx.db,
    "SELECT * FROM item WHERE source = 'slack' AND state = 'sent' AND closed_at IS NULL ORDER BY first_seen, id",
  ).flatMap((item) => {
    const s = spot(item.url);
    return s === null ? [] : [{ item, spot: s, at: Number(s.ts), label: (item.title ?? "").split(" · ")[0] ?? "" }];
  });
  if (open.length === 0) return done;
  const drafts = all<DraftRow>(
    ctx.db,
    "SELECT * FROM draft WHERE status <> 'dropped' AND sent_text IS NULL AND match_ref IS NULL ORDER BY id",
  );
  const claimed = new Set<number>();
  const unsure = new Set<number>();
  for (const d of drafts) {
    const near = candidates(
      ctx,
      d,
      open.filter((m) => !claimed.has(m.item.id)),
    );
    const found = near.filter((m) => sameText(d.body, wording(m)));
    const [only] = found;
    if (only === undefined || found.length > 1) {
      for (const m of near) unsure.add(m.item.id);
      continue;
    }
    claimed.add(only.item.id);
    if (d.status === "draft") {
      match(ctx, draftOwner(d), d.label, wording(only), only.item.url ?? "");
      done.proposed++;
      continue;
    }
    posted(ctx, draftOwner(d), d.label, {
      at: null,
      channel: null,
      answer: null,
      sentText: wording(only),
      sentRef: only.item.url,
    });
    done.filled++;
  }
  for (const m of open) {
    if (claimed.has(m.item.id) || unsure.has(m.item.id)) continue;
    const ticket = wording(m).trim().length < CHATTER ? null : ticketOfThread(ctx, m);
    if (ticket !== null) {
      const text = (m.item.title ?? "").replace(/^.*? · me: /, "");
      log(ctx, ticket, `${m.label}: ${text}`, { kind: "slack", source: "sync", ref: m.item.url });
      done.logged++;
      continue;
    }
    ctx.db.prepare("UPDATE item SET closed_at = ? WHERE id = ?").run(ctx.now.toISOString(), m.item.id);
    done.closed++;
  }
  return done;
}
