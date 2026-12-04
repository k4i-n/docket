# docket

A local work record for one engineer's tickets, kept in one SQLite file and read and written by coding agents through a compact CLI, `docket`.

Agents that keep ticket state in markdown re-read the whole file for every edit, and a cold start costs thousands of tokens per ticket. `docket` keeps each ticket's state, steps, timeline, notes, drafts and the PRs, threads and alerts around it in one database, caps state fields at one line, and answers "what is on my plate" in one read: `docket plate` lists everything open by group, each row with the id the row actions take.

![Dashboard](docs/images/dashboard.png)

## Install

```sh
brew install k4i-n/tap/docket
brew services start docket    # runs docket serve at login
docket plate
```

From source, with Node.js 24 or newer and no runtime dependencies:

```sh
git clone https://github.com/k4i-n/docket
ln -s "$PWD/docket/src/cli.ts" ~/.local/bin/docket
docket service install        # macOS; elsewhere run docket serve under a supervisor
```

`docket serve` is the only process that opens the database (`~/.docket/docket.db`); the CLI, the dashboard on `http://127.0.0.1:7420` and every agent go through it.

Agents use the same `docket` CLI as people. For Claude Code, the plugin adds session hooks that show what is new on the plate and keep work recorded, and the sync skill:

```
/plugin install docket --marketplace k4i-n/docket
```

## Example

```sh
docket ticket-new ENG-42 "Sync login sessions across devices" --dir inprogress
docket step add ENG-42 "write the migration for the sessions table"
docket set ENG-42 gate "Merge #101 after the release?"
docket log ENG-42 "opened the PR" --ref https://github.com/acme/web/pull/101
docket step add ENG-42 "tell QA" --date tomorrow
docket plate
```

```
plate 09:12 · 1 need you
Decide 1
  gate ENG-42  Merge #101 after the release?
Next 1
  ENG-42#1  (1/2) write the migration for the sessions table
Also: later: 1 dated step (all: true)
```

`docket done ENG-42#1`, `docket later "item 1913" --for 4h` and `docket drop ENG-42/<draft label>` act on a row by its id; `docket reopen` undoes any of them.

## Dashboard

`docket serve` also serves a live dashboard on `http://127.0.0.1:7420`. On top, the Overview: what needs you as a circle by kind, what is stale, what arrived against what you cleared, and what you did on each day you did something. Below it, a list on the left (Inbox, Tickets, Recurring, PRs, Unplaced) and the open ticket on the right, with Log and Settings opening as a panel over the right side, with its status, steps, items, notes, files and log; drag the line between them to resize. Search sits in the header, across everything or only the open ticket. Any write from the CLI or an agent shows within a second. Light and dark themes follow the system, or the choice in Settings:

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
