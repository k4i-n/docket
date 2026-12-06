import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DEFAULTS } from "../src/config.ts";
import { gate } from "../src/gate.ts";

const ACTIONS = DEFAULTS.recordActions;

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docket-gate-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function bash(command: string): object {
  return { name: "Bash", input: { command } };
}

function tool(name: string): object {
  return { name: `mcp__plugin_docket_docket__${name}`, input: {} };
}

function transcript(...uses: object[]): string {
  const path = join(dir, "session.jsonl");
  const lines = [
    { type: "user", message: { content: "ship it" } },
    ...uses.map((use) => ({ type: "assistant", message: { content: [{ type: "tool_use", ...use }] } })),
  ];
  writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\nnot json\n`);
  return path;
}

function stop(...uses: object[]): string {
  return gate({ hook_event_name: "Stop", transcript_path: transcript(...uses) }, ACTIONS);
}

test("an action followed by a docket write passes; a tool call named like one does not count", () => {
  assert.equal(stop(bash("git push -u origin feat/x"), bash("docket ticket set ENG-7 summary 'PR open'")), "");
  assert.equal(stop(bash("gh pr create --title x"), bash("docket log add ENG-7 text 'opened the PR'")), "");
  assert.equal(stop(bash("git push && docket log add ENG-7 text pushed ref https://example.com/pr/1")), "");
  for (const write of [
    "step add ENG-7 title x",
    "draft add ENG-7 label reply text -",
    "step set ENG-7#2 state done",
    "link set acme/web#12 parent ENG-7",
    "link add -",
    "note remove ENG-7#4",
  ])
    assert.equal(stop(bash("git push"), bash(`docket ${write}`)), "", write);
  assert.notEqual(stop(bash("git push"), tool("log")), "");
});

test("an action with no docket write after it blocks, naming the last commands", () => {
  const result = JSON.parse(
    stop(
      tool("log"),
      bash("git push"),
      bash("gh pr comment 1 --body ok"),
      bash("docket draft list ENG-7"),
      bash("docket note show ENG-7#4"),
      bash("gh pr merge 1\n--merge"),
      bash("gh issue close 2"),
    ),
  ) as { decision: string; reason: string };
  assert.equal(result.decision, "block");
  assert.equal(
    result.reason,
    [
      "Nothing was recorded in docket after:",
      "- gh pr comment 1 --body ok",
      "- gh pr merge 1",
      "- gh issue close 2",
      "Record them before stopping: log or link them on their ticket, then mark its step done or add the next step. If they belong to no ticket, open one with docket ticket add and add its first step.",
    ].join("\n"),
  );
});

test("an action whose printed PR docket already links passes", () => {
  const path = join(dir, "linked.jsonl");
  const pr = "https://github.com/acme/web/pull/140";
  const lines = [
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "gh pr create" } }] },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: pr }] }] },
    },
  ];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n"));
  const input = { hook_event_name: "Stop", transcript_path: path };
  assert.equal(
    gate(input, ACTIONS, (url) => url === pr),
    "",
  );
  assert.match(
    gate(input, ACTIONS, () => false),
    /gh pr create/,
  );
});

test("a read-only session passes", () => {
  assert.equal(stop(bash("git status"), bash("gh pr view 1"), tool("board"), { name: "Read", input: {} }), "");
});

test("an action named inside a heredoc body is not an action", () => {
  const note = "cat > notes.md <<'EOF'\nthen git push and gh pr merge 1\nEOF";
  assert.equal(stop(bash(note)), "");
  const result = stop(bash("git push"), bash("cat > notes.md <<EOF\ndocket log add ENG-7 text pushed\nEOF"));
  assert.match(result, /"decision":"block"/);
});

test("no actions configured, a stop already blocked once, or no transcript passes", () => {
  const path = transcript(bash("git push"));
  assert.equal(gate({ transcript_path: path }, []), "");
  assert.equal(gate({ transcript_path: path, stop_hook_active: true }, ACTIONS), "");
  assert.equal(gate({ hook_event_name: "SubagentStop", transcript_path: path }, ACTIONS), "");
  assert.match(gate({ hook_event_name: "SubagentStop", agent_transcript_path: path }, ACTIONS), /block/);
});
