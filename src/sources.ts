import type { Ctx, Result } from "./commands.ts";
import { all, one, type ScriptRow, type SourceRow } from "./db.ts";
import * as items from "./items.ts";
import { cut, DocketError, nowIso, nowTs } from "./util.ts";

export const SOURCE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_CURSOR = 2048;
const MAX_ERROR = 240;

export type SyncOptions = { cursor: string | null; error: string | null; warning?: string | null };

function sourceAlert(ctx: Ctx, name: string, error: string | null): void {
  const ref = `docket:source/${name}`;
  const open = one<{ id: number }>(ctx.db, "SELECT id FROM item WHERE ref = ? AND closed_at IS NULL", ref);
  if (error === null) {
    if (open !== undefined) ctx.db.prepare("UPDATE item SET closed_at = ? WHERE id = ?").run(nowIso(ctx.now), open.id);
    return;
  }
  if (open === undefined)
    ctx.db.prepare("UPDATE item SET closed_at = NULL, snoozed_until = NULL WHERE ref = ? AND ignored IS NULL").run(ref);
  const argv = one<{ argv: string }>(ctx.db, "SELECT argv FROM script_source WHERE name = ?", name)?.argv;
  items.put(
    ctx,
    JSON.stringify({
      source: "docket",
      kind: "alert",
      ref,
      title: `source ${name} failing: ${error}`,
      needs_me: true,
      ...(argv === undefined ? {} : { context: (JSON.parse(argv) as string[]).join(" ") }),
    }),
  );
}

export function synced(ctx: Ctx, name: string, options: SyncOptions): Result {
  if (!SOURCE_NAME.test(name))
    throw new DocketError(`source must be a lowercase name such as github or slack, not ${name}`);
  if (options.cursor !== null && options.cursor.length > MAX_CURSOR) {
    throw new DocketError(`--cursor is ${options.cursor.length} chars (max ${MAX_CURSOR})`);
  }
  const error = options.error === null ? null : cut(options.error, MAX_ERROR);
  const warning = options.warning == null ? null : cut(options.warning, MAX_ERROR);
  ctx.db
    .prepare(
      `INSERT INTO source(name, cursor, last_sync, last_error, warning) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET cursor = coalesce(excluded.cursor, source.cursor),
         last_sync = excluded.last_sync, last_error = excluded.last_error, warning = excluded.warning`,
    )
    .run(name, options.cursor, nowIso(ctx.now), error, warning);
  sourceAlert(ctx, name, error);
  const row = one<SourceRow>(ctx.db, "SELECT * FROM source WHERE name = ?", name);
  return { text: `source ${name} synced${error === null ? "" : ", with error"}`, json: row };
}

export function sources(ctx: Ctx): Result {
  const rows = all<SourceRow>(ctx.db, "SELECT * FROM source ORDER BY name");
  const lines = rows.map((s) =>
    [
      s.name,
      `last sync ${nowTs(new Date(s.last_sync), ctx.config.timezone)}`,
      s.cursor === null ? null : `cursor ${cut(s.cursor, 60)}`,
      s.last_error === null ? null : `error: ${s.last_error}`,
      s.warning === null ? null : `warning: ${s.warning}`,
    ]
      .filter((part) => part !== null)
      .join(" | "),
  );
  const scripts = all<ScriptRow>(ctx.db, "SELECT * FROM script_source ORDER BY name");
  for (const sc of scripts) {
    const parts = [
      `script ${sc.name}: ${(JSON.parse(sc.argv) as string[]).join(" ")}`,
      `every ${sc.every}`,
      sc.enabled === 1 ? null : "off",
    ];
    lines.push(parts.filter((part) => part !== null).join(" | "));
  }
  return { text: lines.join("\n") || "no sources synced yet", json: { sources: rows, scripts } };
}
