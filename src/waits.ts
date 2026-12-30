import type { Ctx, Result } from "./commands.ts";
import { all, getTicket, one, transaction, type WaitRow } from "./db.ts";
import { didText, findLiveDid, isDid, rowDid } from "./did.ts";
import { afterDuration, DocketError, laterTime, nowIso, nowTs } from "./util.ts";

const MAX_WHO = 120;
const MAX_URL = 2048;

function waitDid(ctx: Ctx, id: number): string {
  const d = rowDid(ctx.db, "wait", id);
  return d === null ? "d#?" : didText(d);
}

function waitKey(ctx: Ctx, key: string): string {
  if (!isDid(key)) return key;
  const d = findLiveDid(ctx.db, key);
  if (d.kind !== "wait") throw new DocketError(`${didText(d.id)} is a ${d.kind}, not a wait`);
  return String(d.row);
}

function shown(ctx: Ctx, iso: string): string {
  return nowTs(new Date(iso), ctx.config.timezone);
}

export function wait(ctx: Ctx, id: string, who: string, url: string, ping: string | null): Result {
  if (!who.trim() || who.length > MAX_WHO) throw new DocketError(`who must be 1 to ${MAX_WHO} chars`);
  if (url.length > MAX_URL) throw new DocketError(`url is ${url.length} chars (max ${MAX_URL})`);
  getTicket(ctx.db, id);
  const after = ping === null ? null : afterDuration(ctx.now, ping, "until");
  const at = nowIso(ctx.now);
  const open = one<WaitRow>(
    ctx.db,
    "SELECT * FROM wait WHERE ticket_id = ? AND who = ? AND url = ? AND closed_at IS NULL",
    id,
    who,
    url,
  );
  const waitId = transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(at, id);
    if (open) {
      ctx.db.prepare("UPDATE wait SET ping_after = ? WHERE id = ?").run(after, open.id);
      return open.id;
    }
    const result = ctx.db
      .prepare("INSERT INTO wait(ticket_id, who, url, asked_at, ping_after) VALUES (?, ?, ?, ?, ?)")
      .run(id, who, url, at, after);
    return Number(result.lastInsertRowid);
  });
  const pingNote = after === null ? "" : `, ping after ${shown(ctx, after)}`;
  return {
    text: `${waitDid(ctx, waitId)} on ${id}: ${who}${pingNote}`,
    json: { id: waitId, did: waitDid(ctx, waitId), ticket_id: id, who, ping_after: after },
  };
}

function openWait(ctx: Ctx, given: string): WaitRow {
  const key = waitKey(ctx, given);
  const row = /^\d+$/.test(key)
    ? one<WaitRow>(ctx.db, "SELECT * FROM wait WHERE id = ?", Number(key))
    : one<WaitRow>(ctx.db, "SELECT * FROM wait WHERE url = ? ORDER BY closed_at IS NOT NULL, id DESC", key);
  if (!row) throw new DocketError(`no wait ${key} (plate and ticket list open waits)`);
  return row;
}

export function remind(ctx: Ctx, key: string, until: string | null): void {
  const w = openWait(ctx, key);
  if (w.closed_at !== null) throw new DocketError(`${waitDid(ctx, w.id)} is closed`);
  const after = until === null ? null : laterTime(ctx.now, until, ctx.config.timezone, ctx.config.laterHour, "until");
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE wait SET ping_after = ? WHERE id = ?").run(after, w.id);
    ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(nowIso(ctx.now), w.ticket_id);
  });
}

export function pinged(ctx: Ctx, key: string, again: string): Result {
  const w = openWait(ctx, key);
  if (w.closed_at !== null) throw new DocketError(`${waitDid(ctx, w.id)} is closed`);
  const after = laterTime(ctx.now, again, ctx.config.timezone, ctx.config.laterHour, "--for");
  const at = nowIso(ctx.now);
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE wait SET ping_after = ?, pinged_at = ? WHERE id = ?").run(after, at, w.id);
    ctx.db
      .prepare(
        "INSERT INTO event(ticket_id, ts, kind, text, source, ref, created_at) VALUES (?, ?, 'log', ?, 'human', ?, ?)",
      )
      .run(w.ticket_id, nowTs(ctx.now, ctx.config.timezone), `Pinged ${w.who}`, w.url, at);
    ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(at, w.ticket_id);
  });
  return {
    text: `${waitDid(ctx, w.id)}: pinged ${w.who}, next ping after ${shown(ctx, after)}`,
    json: {
      id: w.id,
      did: waitDid(ctx, w.id),
      ping_after: after,
      before: { ping_after: w.ping_after, pinged_at: w.pinged_at },
    },
  };
}

export function unpinged(ctx: Ctx, key: string, pingAfter: string | null, pingedAt: string | null): Result {
  const w = openWait(ctx, key);
  if (w.closed_at !== null) throw new DocketError(`${waitDid(ctx, w.id)} is closed`);
  if (w.pinged_at === null) throw new DocketError(`${waitDid(ctx, w.id)} was not pinged`);
  for (const value of [pingAfter, pingedAt])
    if (value !== null && Number.isNaN(Date.parse(value))) throw new DocketError(`not a time: ${value}`);
  const at = nowIso(ctx.now);
  transaction(ctx.db, () => {
    ctx.db.prepare("UPDATE wait SET ping_after = ?, pinged_at = ? WHERE id = ?").run(pingAfter, pingedAt, w.id);
    ctx.db
      .prepare(
        `DELETE FROM event WHERE id = (SELECT id FROM event WHERE ticket_id = ? AND kind = 'log' AND source = 'human'
           AND text = ? AND ref = ? AND created_at = ?)`,
      )
      .run(w.ticket_id, `Pinged ${w.who}`, w.url, w.pinged_at);
    ctx.db.prepare("UPDATE ticket SET updated_at = ? WHERE id = ?").run(at, w.ticket_id);
  });
  return {
    text: `${waitDid(ctx, w.id)}: ping taken back`,
    json: { id: w.id, did: waitDid(ctx, w.id), ping_after: pingAfter },
  };
}

export function reopenWait(ctx: Ctx, key: string): Result {
  const w = openWait(ctx, key);
  ctx.db
    .prepare("UPDATE wait SET closed_at = NULL, dropped_at = NULL, reopened_at = ? WHERE id = ?")
    .run(nowIso(ctx.now), w.id);
  return { text: `${waitDid(ctx, w.id)} reopened`, json: { id: w.id, did: waitDid(ctx, w.id) } };
}

export function closeWait(ctx: Ctx, given: string): Result {
  const key = waitKey(ctx, given);
  const rows = /^\d+$/.test(key)
    ? all<WaitRow>(ctx.db, "SELECT * FROM wait WHERE id = ? AND closed_at IS NULL", Number(key))
    : all<WaitRow>(ctx.db, "SELECT * FROM wait WHERE url = ? AND closed_at IS NULL", key);
  if (rows.length === 0) throw new DocketError(`no open wait ${key} (plate and ticket list open waits)`);
  const at = nowIso(ctx.now);
  transaction(ctx.db, () => {
    for (const w of rows) ctx.db.prepare("UPDATE wait SET closed_at = ? WHERE id = ?").run(at, w.id);
  });
  return { text: `closed ${rows.map((w) => waitDid(ctx, w.id)).join(", ")}`, json: rows.map((w) => w.id) };
}

export function dropWait(ctx: Ctx, key: string): Result {
  const w = openWait(ctx, key);
  if (w.closed_at !== null) throw new DocketError(`${waitDid(ctx, w.id)} is closed`);
  const at = nowIso(ctx.now);
  ctx.db.prepare("UPDATE wait SET closed_at = ?, dropped_at = ? WHERE id = ?").run(at, at, w.id);
  return { text: `${waitDid(ctx, w.id)} dropped`, json: { id: w.id, did: waitDid(ctx, w.id) } };
}
