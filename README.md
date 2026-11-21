# docket

A local work record for one engineer's tickets, kept in one SQLite file and read and written by coding agents through a compact CLI, `docket`.

Agents that keep ticket state in markdown re-read the whole file for every edit, and a cold start costs thousands of tokens per ticket. `docket` keeps each ticket's state, timeline, notes, drafts, day plans and the PRs, threads and alerts around it in one database, caps state fields at one line, and answers "status" and "what is next" in a few short lines.

![Dashboard](docs/images/dashboard.png)

## Install

```sh
brew install k4i-n/tap/docket
brew services start docket    # runs docket serve at login
docket board
```

From source, with Node.js 24 or newer and no runtime dependencies:

```sh
git clone https://github.com/k4i-n/docket
ln -s "$PWD/docket/src/cli.ts" ~/.local/bin/docket
docket service install        # macOS; elsewhere run docket serve under a supervisor
```

`docket serve` is the only process that opens the database (`~/.docket/docket.db`); the CLI, the dashboard on `http://127.0.0.1:7420` and every agent go through it.

For Claude Code, the plugin adds the docket MCP tools and the sync and plan skills:

```
/plugin install docket --marketplace k4i-n/docket
```

## Example

```sh
docket ticket-new ENG-42 "Sync login sessions across devices" --dir inprogress
docket set ENG-42 next "write the migration for the sessions table"
docket link ENG-42 https://github.com/acme/web/pull/101
docket board
```

```
== inprogress
  [-] ENG-42 | - | next: write the migration for the sessions table
```

Light and dark themes:

![Settings in the dark theme](docs/images/settings-dark.png)

## Sources

GitHub, Linear and Slack are built in; any other tool joins as a script that prints items on a timer, or through an agent's connector. Tickets, steps, drafts, waits and the day plan work the same whatever the tracker. See [Sources](docs/sources.md), including how Jira, GitHub Issues, Notion and monitoring tools fit.

## Docs

- [CLI](docs/cli.md): every command, field limits, config keys, importing a markdown ticket folder
- [Sources](docs/sources.md): built-in sources, script sources, items from agent connectors, setups
- [Dashboard](docs/dashboard.md): the page, the macOS service, Sync and auto sync, pings while you are away
- [Agents](docs/agents.md): the Claude Code plugin and hooks, the MCP server and the JSON API

## Development

```sh
npm ci
npm run type-check && npm run lint && npm test
```

## License

Apache-2.0
