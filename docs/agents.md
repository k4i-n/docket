# Agents

## Claude Code plugin

The repository is a Claude Code plugin: the docket MCP server, session hooks and two skills.

- `.mcp.json` connects to `${DOCKET_URL:-http://127.0.0.1:7420}/mcp`; its `headersHelper` runs `docket mcp-headers`, which prints the bearer header from the token next to the database (`DOCKET_DB`), so no token sits in a config file or the environment. `alwaysLoad` makes a headless `claude -p` wait for the docket tools before it starts.
- `docket-sync`: the judgment docket cannot do by rule: matches your sent Slack messages to drafts by meaning (`done` with the sent wording, or a match for you to confirm), places the Unplaced items (attach, a new ticket, or drop as not mine), and reads the sources docket does not fetch itself (mail, and any source with a connector but no built-in), read only, through the docket tools.
- `docket-source`: writes a script source for a service docket has no built-in for.

```
/plugin install docket --marketplace k4i-n/docket
```

Tools show as `mcp__plugin_docket_docket__<tool>`; allow the whole server with `mcp__plugin_docket_docket`.

The plugin's hooks show every Claude Code session what is on the plate, without a tool call: at session start a one-line count (`docket plate: 4 need you, 2 new. The docket plate tool has the rest.`) with the rows new since the last look by any session, and before each prompt the rows new or changed since that session's last look and your dashboard clicks since then (nothing when nothing moved, or when docket is not running). Each session keeps its own look. The same from a shell: `docket plate --as <session id>`.

A Stop and SubagentStop hook (`docket record-gate --hook`) blocks a session that ran a command matching `recordActions` (by default `git push`, `gh pr create|merge|comment|review|close|edit` and `gh issue create|comment|close|edit`) and wrote nothing to docket after it, listing the last commands and asking it to log or link them and mark the ticket's step done or add the next step. It checks that a docket write came after the action, not that it was the right one, and it fires once per stop. Heredoc bodies are ignored, but other quoted text is not.

A PostToolUse hook (`docket record --hook`) records most of these without the agent: when a `recordActions` command prints a GitHub PR URL that no ticket has yet, and exactly one ticket has the checkout's current branch as its `branch`, it links the PR to that ticket and tells the agent so. An action whose printed PR is linked in docket no longer blocks the stop. Nothing is written when no ticket or more than one has that branch.

## For agents

The MCP server's instructions say this in short; put it in the instructions of an agent that uses the CLI:

```
Cold start: plate (everything open, by group, in one read); one ticket: ticket.
Act on a row by the id plate shows: done, later, drop, reopen, start (item 1913, wait 13, ENG-42#3, ENG-42/<draft label>). Each answers with the row's new line; doing it twice changes nothing.
During work: log what changed, readings and decisions (with url to link a PR, thread or doc); steps are what is next, in order: step adds, orders (after) or dates one (on), done marks it; ticket_set status says where the ticket stands (a trigger, rule or wait included), and gate (a decision waiting on the human, as a question ending in "?"; gate "" clears it; a standing rule such as "go per deploy" is not a gate: it shows as a plain Rule line and asks nothing); a step dated with on shows on the plate that day, for a meeting or reminder with no other row.
Waiting on someone: wait_add with ping_after; it shows under Due when the ping is due.
Drafts for humans to post: draft_save; a reply to a PR, review request or message gets item (its url; for a Slack reply, the thread's permalink, so the dashboard can open it), and id is that url when there is no ticket; a PR review adds verdict and comments [{path, line, body}]; text for the agent's own use (a PR body) gets internal: true. When sent: done with the wording actually sent and its permalink. ticket with draft shows one draft whole.
A ticket's documents (plans, reports, data) are files in its folder, which ticket shows; read and edit them there with your own file tools, never through docket.
What happened on a day: day. State fields are one line each; docket refuses more and says where the text belongs. Never answer a gate, a draft match or an item question for the human.
```

Without MCP, the same through the CLI: `docket plate`, `docket ticket`, `docket item`, `docket done`, `docket later`, `docket drop`, `docket reopen`, `docket start`, `docket set`, `docket step add`, `docket log`, `docket draft`, `docket wait`, `docket note-save` (see [CLI](cli.md)).

## MCP

`docket serve` is also an MCP server (streamable HTTP) at `http://127.0.0.1:7420/mcp`, with the same bearer token. It offers 26 tools, the same as the CLI:

| Purpose | Tools |
|---|---|
| Read | `plate`, `ticket`, `item`, `note`, `search`, `day`, `sources` |
| Act on a row by its id | `done`, `later`, `drop`, `reopen`, `start` |
| Write | `ticket_new`, `ticket_set`, `step`, `log`, `note_save`, `draft_save`, `wait_add`, `ask`, `attach` |
| Sync | `item_put`, `fetch`, `source_status`, `match` |
| Admin | `backup` |

Each is read-only or marked when it replaces data. Tools never answer for the human: there is no gate answer, no match answer, no pin, config or Sync. The Claude Code plugin above connects it for you. For any other agent that speaks MCP:

```json
{ "mcpServers": { "docket": { "type": "http", "url": "http://127.0.0.1:7420/mcp", "headers": { "Authorization": "Bearer ${DOCKET_TOKEN}" } } } }
```

with `DOCKET_TOKEN=$(cat ~/.docket/token)` in the environment, or a `headersHelper` of `docket mcp-headers` where the client has one.

## API

`docket serve` answers a JSON API at `http://127.0.0.1:7420/api/v1/`: the 26 commands with the same checks and limits, and the dashboard's own routes (answering a gate, an item question or a draft match, pins, merge and delete, renaming notes and drafts, config and Sync). `/api/v1/openapi.json` lists every route. Send the token file next to the database as a bearer token:

```sh
curl -H "Authorization: Bearer $(cat ~/.docket/token)" -H "Accept: text/plain" http://127.0.0.1:7420/api/v1/plate
curl -H "Authorization: Bearer $(cat ~/.docket/token)" http://127.0.0.1:7420/api/v1/tickets/ENG-42
curl -X POST -H "Authorization: Bearer $(cat ~/.docket/token)" -H "Content-Type: application/json" \
  -d '{"row":"ENG-42#3"}' http://127.0.0.1:7420/api/v1/rows/done
curl -X PATCH -H "Authorization: Bearer $(cat ~/.docket/token)" -H "Content-Type: application/json" \
  -d '{"status":"PR open, waiting on review","gate":""}' http://127.0.0.1:7420/api/v1/tickets/ENG-42
```

What you click on the dashboard (done, later, answered, sent, a match answer) is recorded as a `human` event, and the plate lists those since the caller's last look under `From you:`, so an agent learns them without opening each ticket. An item answer reads `answered: #509 Review this? yes (acme/web#1710)`, also on an item with no ticket, and the item's plate row shows `Review this? yes`. An agent does not ask on review requests: docket asks "Review this?" on each new one, and the agent acts on the answer. `ask` stays for other questions. Responses are the CLI's `--json` output, or its text with `Accept: text/plain` (the CLI's exit code is in `x-docket-exit`). Writes take a JSON body; an unknown, missing or mistyped field is refused with `400 {"error": ...}`. A ticket `PATCH` applies all its fields or none. Config keys that run commands (`syncCommand`) are set from the terminal only.
