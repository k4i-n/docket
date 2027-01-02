# Agents

Agents use docket the way people do: through the `docket` CLI. Any agent with a shell works (Claude Code, Codex, a headless `claude -p`); `docket help` lists every command, and [CLI](cli.md) explains each. The CLI talks to `docket service run` on `http://127.0.0.1:7420` (`DOCKET_URL` for another) with the token next to the database. That HTTP interface is docket's own plumbing between the CLI, the dashboard and the server, not an interface to build on.

## For agents

Put this in the instructions of an agent that uses docket:

```
docket keeps the engineer's tickets and what is on them: steps, gates, waits, drafts, notes, files, links (PRs, threads, alerts) and the log. Use it through the docket CLI: docket <kind> <verb> [key | parent] [field value]...; docket help lists every kind's fields. Output is YAML.
Keys are exact: FR-9 is a ticket; FR-9#4 under a step command is the ticket's fourth step (steps number 1..N in order and renumber on every change); under any other kind it is that kind's own number on the ticket (each kind counts on its own, never reused); a link is also owner/repo#12 or its url, and d#2440 (as the plate shows) names anything for good. Refer to a step by d# anywhere it must be found later (log, evidence, drafts). Never guess a key: read it from a list, show or the plate.
Cold start: docket item list (the plate: everything open, by group); --open (only what needs processing) and --new (only what changed since your last look) are cheaper; --all adds later rows and every Unplaced link. One ticket: docket ticket show FR-9.
Steps are what is next, in order: docket step add FR-9 title "<title>" [after <n>] [date tomorrow] [description @file]; docket step set FR-9#15 state done [evidence <url>] prints the next step; state started when work begins.
During work: docket log add FR-9 text "<what changed>" [ref <url>] [kind decision] [step 3 closes that step with it]; docket ticket set FR-9 summary "<where it stands>"; a decision waiting on the human is a gate: docket gate add FR-9 question "<yes/no question?>".
Waiting on someone: docket wait add FR-9 who <name> url <thread> until 1d; it shows under Due when the ping is due.
A Stalled row is a ticket that went quiet: do the step, date it (docket step set <key> date <day>), drop it, or add the wait it is held by.
Drafts for humans to post: docket draft add FR-9 label <label> text - (a reply to a PR or message: link <its url>, or the link's key as parent when there is no ticket; a PR review adds verdict and comments @file.json; text for your own use, such as a PR body: internal true). When sent: docket draft set FR-9#16 state sent ref <permalink> sent - with the wording actually sent.
Values: quote text; @path reads a file, - reads stdin (pass long text with a quoted heredoc, <<'EOF'), null clears. A set changes all its fields or none; an error says what to type in try.
A ticket's documents (plans, reports, data) are files in its folder (docket ticket show gives it); read and edit them there with your own file tools, never through docket.
Find anything: docket item find "<words>" [FR-9]. Never answer a draft match or a link's question for the human. When the human answers an open gate in chat, record it: docket gate set FR-9 state yes said "<a whole sentence they typed>"; ask when the words could mean something else.
```
What you click on the dashboard (done, later, answered, sent, a match answer) is recorded as a `human` event, and the plate lists those since the caller's last look under `From you:`, so an agent learns them without opening each ticket. An item answer reads `answered: #509 Review? yes (acme/web#1710)`, also on an item with no ticket, and the item's plate row shows `Review? yes`. An agent does not ask on review requests: docket asks "Review?" on each new one, and the agent acts on the answer. `docket link set <key> question "..."` stays for other questions. Every command takes `--json` for its JSON form, and its exit code says whether it worked. Config keys that run commands (`syncCommand`) are set from the terminal only.

## Claude Code plugin

The repository is a Claude Code plugin: session hooks and two skills.

- `docket-sync`: the judgment docket cannot do by rule: matches your sent Slack messages to drafts by meaning (`docket draft set <key> state sent` with the sent wording, or a match for you to confirm), places the Unplaced items (attach, a new ticket, or drop as not mine), and reads the sources docket does not fetch itself (mail, and any source with a connector but no built-in), read only, through the CLI.
- `docket-source`: writes a script source for a service docket has no built-in for.

```
/plugin install docket --marketplace k4i-n/docket
```

Allow the CLI in Claude Code's permissions with `Bash(docket:*)`.

The plugin's hooks show every Claude Code session what is on the plate, without a command: at session start a one-line count (`docket plate: 4 need you, 2 new. docket item list has the rest.`) with the rows new since the last look by any session, and before each prompt the rows new or changed since that session's last look and your dashboard clicks since then (nothing when nothing moved, or when docket is not running). Each session keeps its own look. The same from a shell: `docket item list --new --as <session id>`, or the whole plate with `docket item list --as <session id>`.

The prompt hook also keeps what you type for 24 hours in the local database, so an agent can record your answer to a gate: `docket gate set <key> state yes said "..."` is refused unless the quote is one or more whole sentences of a message typed in the same session after the gate opened. Slash commands do not count. This stops a mistaken or invented yes, not an agent set on forging one. Backups leave these messages out; only the quoted sentence stays, in the ticket's log. The answer shows on the dashboard with Undo, and the ticket's log keeps the sentence.

A Stop and SubagentStop hook (`docket hook run gate`) blocks a session that ran a command matching `recordActions` (by default `git push`, `gh pr create|merge|comment|review|close|edit` and `gh issue create|comment|close|edit`) and wrote nothing to docket after it (any `docket <kind> add`, `set` or `remove`), listing the last commands and asking it to log or link them and mark the ticket's step done or add the next step. It checks that a docket write came after the action, not that it was the right one, and it fires once per stop. Heredoc bodies are ignored, but other quoted text is not.

A PostToolUse hook (`docket hook run record`) records most of these without the agent: when a `recordActions` command prints a GitHub PR URL that no ticket has yet, and exactly one ticket has the checkout's current branch as its `branch`, it links the PR to that ticket and tells the agent so. An action whose printed PR is linked in docket no longer blocks the stop. Nothing is written when no ticket or more than one has that branch.

A Stop and SessionEnd hook (`docket hook run usage`) sends the session's new model calls, its subagents' included, from Claude Code's transcript to docket's usage record. It reads only what was added since its last run, uses no model, and skips calls made before this version of docket first opened the database. At the end of the session it also settles what found no ticket yet. [CLI](cli.md#usage-what-the-models-cost) says how calls find their item.

The PostToolUse hook also tells docket which ticket a session works on: a file read, edited or written in a ticket's folder, and a shell command that names the folder (a change when a file there really changed, else a read). When a session read several tickets and changed none, its next prompt carries one line, such as `cost pending: ENG-1 or ENG-2?`, and the agent answers with `docket usage set <ticket>` (or `triage`).

## Usage from another agent

Any agent can record what it spends: send `docket usage add -` one row per model call, from a hook or a script on a timer, and set `DOCKET_SESSION` to the same `session` in the environment its `docket` commands run in, so docket can match the calls to what the session wrote. An agent that cannot do that gives `item` in the row.
