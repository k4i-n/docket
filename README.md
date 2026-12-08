# docket

A local work record for one engineer's tickets, kept in one SQLite file and read and written by coding agents through a compact CLI, `docket`.

Agents that keep ticket state in markdown re-read the whole file for every edit, and a cold start costs thousands of tokens per ticket. `docket` keeps each ticket's state, steps, timeline, notes, drafts and the PRs, threads and alerts around it in one database, caps state fields at one line, and answers "what is on my plate" in one read: `docket item list` lists everything open by group. Every command reads or writes entities by exact key (`ENG-42`, `ENG-42#3`); lists print one line per row, open rows only unless `--all`.

![Dashboard](docs/images/dashboard.png)

## Install

```sh
brew install k4i-n/tap/docket
brew services start docket    # runs docket service run at login
docket item list
```

From source, with Node.js 24 or newer and no runtime dependencies:

```sh
git clone https://github.com/k4i-n/docket
ln -s "$PWD/docket/src/cli.ts" ~/.local/bin/docket
docket service add            # macOS; elsewhere run docket service run under a supervisor
```

`docket service run` is the only process that opens the database (`~/.docket/docket.db`); the CLI, the dashboard on `http://127.0.0.1:7420` and every agent go through it.

Agents use the same `docket` CLI as people. For Claude Code, the plugin adds session hooks that show what is new on the plate and keep work recorded, and the sync skill:

```
/plugin install docket --marketplace k4i-n/docket
```

## Example

```sh
docket ticket add id ENG-42 title "Sync login sessions across devices" state inprogress
docket step add ENG-42 title "write the migration for the sessions table"
docket gate add ENG-42 question "Merge #101 after the release?"
docket log add ENG-42 text "opened the PR" ref https://github.com/acme/web/pull/101
docket step add ENG-42 title "tell QA" date tomorrow
docket item list --open
```

```yaml
at: 2026-12-06T05:16:16.650Z
need_you: 1
groups:
- group: decide
  label: Decide
  items:
  - did: d#3
    kind: gate
    key: ENG-42#1
    state: open
    title: "Merge #101 after the release?"
```

Steps are numbered 1 to N in their order: the first step is `ENG-42#1`, the dated step `ENG-42#2`. The numbers close up when a step is dropped, removed or moved, so the number the dashboard shows is the key. Everything else on a ticket takes the next number of its own sequence and keeps it: the gate is `ENG-42#1` too, read with `docket gate show ENG-42#1`. A `d#` names anything for good. `docket step set ENG-42#1 state done` closes the step and prints the next one; `docket help` lists every kind and field.

## Dashboard

`docket service run` also serves a live dashboard on `http://127.0.0.1:7420`. A list on the left (Inbox, Tickets, Recurring, PRs, Unplaced) and the open ticket on the right, with its status, steps, items, notes, files and log; drag the line between them to resize. Log, which opens with a chart of how much you clear and the work you do each day, and Settings open as a panel over the right side. Search sits in the header, across everything or only the open ticket. Any write from the CLI or an agent shows within a second. Light and dark themes follow the system, or the choice in Settings:

![Dashboard in the dark theme](docs/images/dashboard-dark.png)

A phone on the same network can pair with a QR from Settings. See [Dashboard](docs/dashboard.md).

## Sources

GitHub, Linear and Slack are built in; any other tool joins as a script that prints items on a timer, or through an agent's connector. Tickets, steps, drafts and waits work the same whatever the tracker. See [Sources](docs/sources.md), including how Jira, GitHub Issues, Notion and monitoring tools fit.

## Docs

- [CLI](docs/cli.md): the plate, row ids and row actions, every command, field limits, config keys
- [Sources](docs/sources.md): built-in sources, script sources, items from agent connectors, setups
- [Dashboard](docs/dashboard.md): the page, the macOS service, Sync and auto sync, pings while you are away
- [Agents](docs/agents.md): instructions for agents, the Claude Code plugin and hooks

## Development

```sh
npm ci
npm run type-check && npm run lint && npm test
```

## License

Apache-2.0
