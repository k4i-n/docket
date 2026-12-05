# Agents

Agents use docket the way people do: through the `docket` CLI. Any agent with a shell works (Claude Code, Codex, a headless `claude -p`); `docket help` lists every command, and [CLI](cli.md) explains each. The CLI talks to `docket serve` on `http://127.0.0.1:7420` (`DOCKET_URL` for another) with the token next to the database. That HTTP interface is docket's own plumbing between the CLI, the dashboard and the server, not an interface to build on.

## For agents

Put this in the instructions of an agent that uses docket:

```
docket keeps the engineer's tickets, steps, drafts, waits and items from sources. Use it through the docket CLI; docket help lists the commands.
Cold start: docket plate (everything open, by group, in one read); docket plate --open (only what needs processing) and docket plate --new (only what changed since your last look) are cheaper; docket plate --all adds later rows and every Unplaced item; one ticket: docket ticket <id> (done steps fold into one line; --all lists them).
Act on a row by the d# plate shows: docket done | later | drop | reopen | start d#2047 (an item also by its url). Every command that takes a ticket id also takes the ticket's d#. docket item <d#> reads any row in full, whatever its kind. Each answers with the row's new line; doing it twice changes nothing. drop takes --why.
During work: docket log <id> "<what changed>" (--ref links a PR, thread or doc; --kind decision|reading); steps are what is next, in order: docket step add <id> "<title>" (--after <d#>, --date) prints the step's d#, docket done <d#> marks one; docket set <id> status "<where it stands>" (a trigger, rule or wait included), and gate (a decision waiting on the human, as a question ending in "?"; gate "" clears it; a standing rule such as "go per deploy" is not a gate: it shows as a plain Rule line and asks nothing); a step dated with --date shows on the plate that day, for a meeting or reminder with no other row.
Waiting on someone: docket wait <id> <who> <url> --ping-after 1d; it shows under Due when the ping is due.
Drafts for humans to post: docket draft <id> <label> --stdin; a reply to a PR, review request or message gets --item (its url; for a Slack reply, the thread's permalink, so the dashboard can open it), and <id> is that url when there is no ticket; a PR review adds --verdict and --comments; text for the agent's own use (a PR body) gets --internal. When sent: docket done <the draft's d#> --ref <permalink> --stdin with the wording actually sent. docket ticket <id> --draft <label> shows one draft whole.
Pass any long or quoted text on stdin with a quoted heredoc (<<'EOF').
A ticket's documents (plans, reports, data) are files in its folder, which docket ticket shows; read and edit them there with your own file tools, never through docket.
State fields are one line each; docket refuses more and says where the text belongs. Never answer a gate, a draft match or an item question for the human.
```

What you click on the dashboard (done, later, answered, sent, a match answer) is recorded as a `human` event, and the plate lists those since the caller's last look under `From you:`, so an agent learns them without opening each ticket. An item answer reads `answered: #509 Review this? yes (acme/web#1710)`, also on an item with no ticket, and the item's plate row shows `Review this? yes`. An agent does not ask on review requests: docket asks "Review this?" on each new one, and the agent acts on the answer. `docket ask` stays for other questions. Every command takes `--json` for its JSON form, and its exit code says whether it worked. Config keys that run commands (`syncCommand`) are set from the terminal only.

## Claude Code plugin

The repository is a Claude Code plugin: session hooks and two skills.

- `docket-sync`: the judgment docket cannot do by rule: matches your sent Slack messages to drafts by meaning (`docket done` with the sent wording, or a match for you to confirm), places the Unplaced items (attach, a new ticket, or drop as not mine), and reads the sources docket does not fetch itself (mail, and any source with a connector but no built-in), read only, through the CLI.
- `docket-source`: writes a script source for a service docket has no built-in for.

```
/plugin install docket --marketplace k4i-n/docket
```

Allow the CLI in Claude Code's permissions with `Bash(docket:*)`.

The plugin's hooks show every Claude Code session what is on the plate, without a command: at session start a one-line count (`docket plate: 4 need you, 2 new. docket plate has the rest.`) with the rows new since the last look by any session, and before each prompt the rows new or changed since that session's last look and your dashboard clicks since then (nothing when nothing moved, or when docket is not running). Each session keeps its own look. The same from a shell: `docket plate --new --as <session id>`, or the whole plate with `docket plate --as <session id>`.

A Stop and SubagentStop hook (`docket record-gate --hook`) blocks a session that ran a command matching `recordActions` (by default `git push`, `gh pr create|merge|comment|review|close|edit` and `gh issue create|comment|close|edit`) and wrote nothing to docket after it (`docket log`, `set`, `ticket-new`, `step add|edit`, `draft`, `note-save`, `wait`, `ask`, `attach`, `item put`, `done` or `match`), listing the last commands and asking it to log or link them and mark the ticket's step done or add the next step. It checks that a docket write came after the action, not that it was the right one, and it fires once per stop. Heredoc bodies are ignored, but other quoted text is not.

A PostToolUse hook (`docket record --hook`) records most of these without the agent: when a `recordActions` command prints a GitHub PR URL that no ticket has yet, and exactly one ticket has the checkout's current branch as its `branch`, it links the PR to that ticket and tells the agent so. An action whose printed PR is linked in docket no longer blocks the stop. Nothing is written when no ticket or more than one has that branch.
