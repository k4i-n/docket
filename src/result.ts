import { basename } from "node:path";
import type { Ctx } from "./commands.ts";
import { one } from "./db.ts";
import type { Tokens } from "./prices.ts";
import { type Label, store } from "./usage.ts";
import { nowIso } from "./util.ts";

type Spent = Tokens & { model: string; cost: number | null };
export type RunResult = { text: string; session: string; spent: Spent[] };

type Counts = Record<string, number | undefined>;
type ClaudeResult = { type: "result"; session_id: string; result?: string; modelUsage: Record<string, Counts> };
type AgyResult = { conversation_id: string; response?: string; usage: Counts };

function parsed(stdout: string): Partial<ClaudeResult & AgyResult> | null {
  try {
    const value: unknown = JSON.parse(stdout);
    return typeof value === "object" && value !== null ? value : null;
  } catch {
    return null;
  }
}

// What a headless agent prints with --output-format json. agy names no model, so its program name stands for it.
export function runResult(program: string, stdout: string): RunResult | null {
  const r = parsed(stdout);
  if (r === null) return null;
  if (r.type === "result" && typeof r.session_id === "string")
    return {
      text: r.result ?? "",
      session: r.session_id,
      spent: Object.entries(r.modelUsage ?? {}).map(([model, u]) => ({
        model,
        input: u.inputTokens ?? 0,
        cache_write: u.cacheCreationInputTokens ?? 0,
        cache_write_1h: u.cacheCreationEphemeral1hInputTokens ?? 0,
        cache_read: u.cacheReadInputTokens ?? 0,
        output: u.outputTokens ?? 0,
        cost: u.costUSD ?? null,
      })),
    };
  if (typeof r.conversation_id === "string" && r.usage)
    return {
      text: r.response ?? "",
      session: r.conversation_id,
      spent: [
        {
          model: basename(program),
          input: r.usage.input_tokens ?? 0,
          cache_write: 0,
          cache_write_1h: 0,
          cache_read: r.usage.cache_read_tokens ?? 0,
          output: r.usage.output_tokens ?? 0,
          cost: null,
        },
      ],
    };
  return null;
}

// A run whose own hook already sent its calls has rows under its session.
export function storeRun(ctx: Ctx, program: string, run: RunResult, label: Label): void {
  if (one(ctx.db, "SELECT 1 FROM usage WHERE session = ?", run.session) !== undefined) return;
  const calls = run.spent.map((s) => ({
    ...s,
    agent: basename(program),
    id: `${run.session} ${s.model}`,
    session: run.session,
    thread: "",
    at: nowIso(ctx.now),
    speed: null,
    item: null,
  }));
  store(ctx, calls, () => 0, label);
}
