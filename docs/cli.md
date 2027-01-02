# CLI

## Commands

The CLI is docket's one interface for people, scripts and agents. It is a data interface: every command reads or writes entities by exact key. Lists print one line per row; one entity prints as YAML. `--full` prints every row and field as YAML, `--json` prints JSON. It never guesses: a key that names nothing, or something of another kind, is an error that says what to type instead.

```
docket <kind> <verb> [key | parent] [field value]... [--all] [--full] [--json]
```

`docket help` prints the grammar and every kind's fields.

### Kinds and keys

| Kind | Key | Parent |
|---|---|---|
| ticket | `FR-9` | none |
| step, gate, wait, draft, note, file | `FR-9#15` | its ticket |
| link (a PR, issue, thread, message or alert from a source) | `FR-9#15` once on a ticket; always also `owner/repo#12` or its url | a ticket, or none (unplaced) |
| log | none: lines are listed and added, never changed | its ticket |

Steps are numbered 1 to N in their order, and that number is their key: `FR-9#4` is the fourth step, the same number the dashboard shows. Every add, drop, remove, move and merge renumbers the steps in the same change, so the list never has a gap; a dropped step has no number and is named by its `d#`. Anything that must find a step later (a log line, evidence, a draft) names it by `d#`. Every other kind counts on its own: a ticket's waits are `#1, #2…`, its notes `#1, #2…`, and so on for drafts, gates, files and attached links. Their numbers never change and are never reused, even after a remove. The kind in the command says which one a key means (`docket step show FR-9#4`, `docket note show FR-9#4`); `docket item show FR-9#4` takes it when only one kind has that number and asks otherwise. A renamed ticket keeps its numbers, and the old keys answer with the new one (`FR-9#15 is now FR-12#15`). A merge appends the moved steps after the target's and gives the other moved things the next free numbers of the target; their old keys answer the same way, and an old step key answers with the ticket its steps are now on.

Every entity also has a d# (`d#2440`), the id the dashboard copies and the plate shows. Any verb takes it as the key.

### Verbs

| Verb | Does |
|---|---|
| `list [<parent>] [field value]... [-n 50] [--offset 0] [--all]` | the kind's open entities, one line each (`d#  key  state  title`, with a step's date, a wait's or link's url, a draft's channel), in the ticket's order for steps. Closed ones (done, dropped, sent, answered, gone, closed tickets) are counted with the command that lists them; `--all` or a `state` filter includes them. `parent <ticket>` works as the parent. Fields filter: different fields must all match, a field given twice matches either value (`state open state started`); a field the kind does not have, or a state it does not take, is an error. A page holds 50 by default (at most 500); `more` and `try` give the next page. `link list` with no parent lists the unplaced links. `log list` takes a ticket, `date YYYY-MM-DD` or `--since 7d` (or a date), and `kind`; it prints the newest 10 lines, one each |
| `show <key>` | one entity in full. A ticket also lists its open children by kind, one line each, the count of closed ones with the command that lists them, and its last 5 log lines; `--full` lists closed children too and the last 20 log lines |
| `add [<parent>] field value...` | creates one and prints it |
| `set <key> field value... [rev <n>]` | changes the fields all together or not at all, and prints the result. Closing a step (`state done` or `dropped`) also prints `next`: the ticket's next open step |
| `remove <key> [rev <n>]` | deletes one, if it can be: an empty ticket (no children and no log; otherwise set its state), a step, an unsent draft, a note, an open gate, an open wait. Sent drafts, closed gates, answered waits, links, files and log lines stay as the record |

Every entity prints `did`, `kind`, `key`, `parent`, `state`, `title` and its own fields, then `rev`, which goes up on every change. Give `rev <n>` to `set` or `remove` to refuse the write if someone changed it since you read it.

### Values

A value is one argument: quote text with spaces. `@path` reads the value from a file, `-` from stdin, `@@text` is the literal `@text`, and `null` clears the field.

### Fields

| Kind | add | set | states |
|---|---|---|---|
| ticket | `id`, `title`, `state` (a folder, default todo) | `state` (moves it to that folder), `id` (renames it; its folder, log and keys follow), `title`, `summary` (one line on where it stands), `owner`, `repo`, `worktree`, `branch`, `priority` (Urgent, High, Medium, Low), `updated`, `after` (place it after that ticket in its folder; `0` is the top), `into` (merges it into that ticket, after a backup) | the folders in `taskDirs`, and `unfiled` |
| step | `title` (at most 80 characters; the detail goes in `description`), `after` (a step's number, `0` is first), `date` (`YYYY-MM-DD`, `today`, `tomorrow`, `2d`: on the plate from that day), `description` | the same, `state`, and `evidence` (with `state done`) | open, started, done, dropped |
| gate | `question` (a yes/no question; one open gate per ticket) | `state dropped`; `state yes` or `no` with `said` (a whole sentence the human typed in this Claude Code session after the gate opened; else they answer on the dashboard) | open, yes, no, dropped |
| wait | `who`, `url`, `until` (when to ping, `1d`) | `state`, `until` | open, later, answered, dropped |
| draft | parent: a ticket or a link. `label`, `text`, `channel`, `at` (send time: `30m`, `tomorrow 12:00`, a date and time), `link` (the PR or message it answers), `verdict` (approve, request_changes, comment), `comments` (JSON list of `{path, line, body}`), `internal` (true for text an agent uses itself, such as a PR body) | the same, `state`, `sent` (the wording actually sent) and `ref` (its permalink) with `state sent`, `match` and `match_ref` together to propose a sent message for the human to confirm | open, sent, dropped |
| note | `title`, `text` | `title`, `text` | none |
| file | list and show only: the files in the ticket's folder | none | present, gone |
| link | `add -` with one JSON object per line on stdin ([format](sources.md#items-from-connectors)) | `state`, `parent` (a ticket; `null` takes it off), `question` (a yes/no question only the human answers), `until` (snooze) | open, later, handled (a PR marked done that GitHub still has open; it stays open until merged or closed), done, dropped |
| log | parent ticket, `text`, `kind`, `ref` (a url it links to the ticket too), `question` (with `kind answer`), `step` (a step's number or `d#`: closes it in the same call, with `ref` as its evidence) | none | none |

### Items: any kind

| Command | Does |
|---|---|
| `docket item show <key>` | any entity by any key |
| `docket item find "<words>" [<ticket>] [-n 10]` | an exact key first, then entities and log lines that hold every word, in any order (`"in quotes"` keeps a phrase): title matches first, then the rest, each newest first within its kind, one line each with the matching text |
| `docket item list [--new \| --open \| --all] [--as <session>]` | the plate: everything open, by group |
| `docket item list --sync [--full]` | what a sync judges: open tickets, unsent drafts, open waits, the user's sent messages to judge, the plate's open steps and drafts that later log lines may already cover ("maybe done"), and the Unplaced items. Drafts sent with wording pending are listed when there is a sent message to judge, and counted otherwise; `--full` always lists them |

The plate lists, in this order: **Alerts** (alerts that need you; an alert that reports recovery closes the open alerts of its source with the same subject), **Ready to ship** (my approved PRs), **Fix PR** (my PRs with changes requested, failing checks or comments), **Review**, **Reply** (messages, threads, mail and other items that need you), **Unplaced** (issues that need you and have no ticket), **Due** (unsent drafts whose send time has come, waits past their ping time, steps whose title names a day that has come and that are not dated ahead, such as "before 2026-12-05"), **Stalled** (tickets in progress with no progress for `stalledDays`: the first open step and the day it went quiet; a step, a log line, a PR that opens or merges, or a step's day arriving counts as progress; a fetched update or a new summary does not; a ticket with an open gate, an open wait or a step whose date or title names a day ahead never stalls), **Send later** (drafts with a send time ahead), **Decide** (open gates, proposed draft matches), **Doing** (started steps), **Dated** (steps dated today or earlier), **Next** (for each ticket in progress, and to-do tickets marked Urgent or High: its first open step that is not started or dated; with no open step, its summary; with neither, Planning), **Fix ticket** (in-progress and to-do tickets missing summary or owner). Each row is one line under its group: the entity's `did` and `key`, `new` when it is new or changed since the caller's last look, and the plate's note. `--full` prints each row's `did`, `kind`, `key`, `state`, `title`, `note` and `new` as YAML. `also` counts what it does not list. `--new` lists only what is new since the caller's last look (the whole plate on a session's first look), `--open` only the groups that need processing, `--all` adds what `also` counts. `--as <session>` names the caller.

### Usage: what the models cost

| Command | |
|---|---|
| `docket usage list [--since 7d]` | API price and tokens by ticket, dearest first, then the lines that are no ticket, then by model |
| `docket usage list <key>` | the same for one ticket, split by item, or for one item |
| `docket usage list unassigned` | the sessions that found no ticket, with date and cost; `pending` lists those still open |
| `docket usage set <ticket> [session <id>]` | puts a session's pending and unassigned cost on a ticket, or on `triage`; your own session without `session` |
| `docket usage add -` | one JSON object per model call on stdin |

`ticket show` and `item show` carry the total as `cost`. A row for `usage add`:

```json
{"agent":"my-agent","id":"msg_01","session":"5f1c","at":"2026-12-30T10:15:00Z","model":"claude-opus-5-6","input":2,"cache_write":9272,"cache_write_1h":9272,"cache_read":18387,"output":51}
```

`agent` and `id` name the call: one docket already has is skipped, so sending twice is safe. `input` leaves out cached tokens, and `cache_write_1h` is the part of `cache_write` kept for an hour. `speed` is `fast` for fast mode. `item` (a key; prefer a d#) puts the call on that item. `cost` in dollars replaces docket's own price, for a model docket has no price for; without either, only tokens show.

A call without `item` goes to what its session wrote to docket next: a draft, note, link, or a step it closed. Adding or starting a step, a gate, a wait and a plain log line count on the ticket. Changing a file in a [ticket's folder](#ticket-files) counts as a write on the ticket. Calls after the session's last write are `pending` until it writes again. So a call's tokens are exact, and their split between items is an estimate.

When the session ends, or nothing came from it for an hour, docket settles what is pending, and a settled call moves only by `docket usage set`:

1. The session changed a ticket before: the last one it changed.
2. It changed none and read exactly one (`docket ticket show`, or a file in its folder): that one. The plate and searches do not count as reading.
3. Otherwise: `unassigned`.

A subagent's calls go to the ticket the subagent changed; one that changed none follows its main session.

Lines that are no ticket: `triage`, a turn whose prompt starts with `/triage` or "triage", whatever it changes; `sync`, docket's [agent sync](dashboard.md); `judge`, the away judge; `pending`; and `unassigned`. The price is the public API price, not what a subscription costs.

### Errors

An error prints YAML on stderr and exits 1: `error` says what is wrong, `try` the command to type, `field` the field at fault and `allowed` its allowed values or fields. A bad flag exits 2. The commands of earlier versions (`plate`, `done`, `ticket-new`, `step add <id> <title>`, `item put`, …) are refused with the new form in `try`.

```yaml
error: FR-9#15 is a note
try: docket note show FR-9#15
```

### Setup

| Command | Does |
|---|---|
| `docket config show [key]`, `docket config set <key> <json>` | prints the effective config, or stores a value checked against the default's type |
| `docket config source list` | the sources docket fetches itself, then each source's last sync, cursor, error or warning |
| `docket config source add slack <workspace>` | adds a [Slack workspace](sources.md#sources-docket-fetches-itself) as the source `slack-<workspace>` |
| `docket config source add script <name> every 5m -- <program> [args]` | adds a [script source](sources.md#script-sources) |
| `docket config source set <name> [on true\|false] [every 5m] [cursor <c>] [error <text>]` | turns a script source on or off, changes its interval, or records a sync of any source |
| `docket config source remove <name>`, `docket config source run [<name>]` | removes a source; fetches the sources that are on, or one, now |
| `docket config backup list \| add \| restore <name>` | lists the backups newest first; backs up the database and files folder now; restores one (after backing up the current state as `…-before-restore.db`) while docket keeps running |
| `docket service add [--port 7420] [--lan-host <name>.local] \| show \| remove \| run` | see [Dashboard](dashboard.md) |
| `docket hook run plate \| record \| gate \| usage` | the Claude Code hooks, see [Agents](agents.md) |

Answering gates, item questions and draft matches are dashboard actions, not commands.

## Ticket files

Each ticket owns a folder of real files, `files/<id>/` next to the database (`~/.docket/files/ENG-42/`): plans, images, scripts, CSV, JSON, delivered HTML reports, in any subfolders. Agents read and edit them in place with their own file tools; docket never passes file content through its commands. `docket ticket show` gives the absolute folder path, and `docket file list <ticket>` lists them. A rename moves the folder, a merge moves its files into the other ticket's, a delete removes it (after the backup), and a ticket moved to done keeps it. Names starting with `.` are left out of the list. Search covers the text files (`.md`, `.txt`, `.csv`, `.tsv`, `.json`, and `.html` without its tags, scripts and styles; the first 1 MB of each), re-read by modified time on each search and sync. For version history, run `git init` in the `files` folder.


## Limits

State fields are one line. Summary, repo and gate are capped at 240 characters and owner at 120. `docket ticket set` refuses longer values and names the place for the detail:

```
status is 300 chars (max 240): put the detail in a note (docket note add) or the log (docket log add) and keep status to one line
```

Change a limit with `docket config set limits '{"status":300}'`. There is no `next` field: what is next is the ticket's first open step. A database from before keeps its old `next` text in `status` and in the log.

## Config

Config lives in the database. `docket config show` lists every key with its value:

| Key | Default | Used for |
|---|---|---|
| `timezone` | the computer's zone | event timestamps and "today" |
| `ticketIdPattern` | `"[A-Z]+-\\d+"` | tracker ids such as `ENG-42` |
| `localIdPrefixes` | `["DRAFT-","NEW-"]` | ids of tickets that exist only locally |
| `taskDirs` | `["inprogress","todo","triage","backlog","done"]` | ticket dirs; the first two are in progress and to do, which the plate's Next and Fix ticket read |
| `openDirs` | `["inprogress","todo","triage","backlog","unfiled"]` | open dirs, in order, as the dashboard shows them |
| `ticketGroups` | `[]` | named groups inside each dir, as `[{"name":"Family","match":"^FML-"}]`; `match` is a case-insensitive regex on the id or title, the first matching rule wins, and a ticket no rule matches is grouped by its id prefix (`ENG`). Groups show only when open tickets span more than one, each in the order of its first ticket |
| `placement` | `[]` | rules that place a new item on a ticket when no ticket id, explicit ticket or thread does, as `[{"ticket":"OPS-1","source":"slack","kind":"alert","channel":"alerts"}]`; a rule names any of `source` (`slack` also matches `slack-acme`), `kind`, `channel` (the Slack channel the title starts with) and `author`, never the text; the first matching rule wins, and a rule whose ticket does not exist places nothing. What no rule places is Unplaced |
| `limits` | see Limits | write-time field limits |
| `trackerHosts` | `["linear.app"]` | URLs whose links count as the tracker |
| `syncCommand` | `claude -p /docket:docket-sync …` | the agent run that Sync → Agent, Sync → All and auto sync start; any headless agent CLI |
| `autoSync` | `false` | run the agent every `syncEvery` after its last run |
| `syncEvery` | `4h` | 5m to 8h |
| `fetchEvery` | `1m` | how often built-in sources fetch, 1m to 60m |
| `horizon` | `"week"` | the period of the Log's chart and the Tickets Done tab, switched above the chart: `week`, `month` or `all` |
| `githubReviewQuery` | `"is:pr is:open review-requested:@me archived:false draft:false"` | the GitHub search for review requests |
| `issueRepo` | `""` | `owner/name` a note's "Open as GitHub issue" files into when the ticket's `repo` is not one |
| `githubPrQuery` | `"is:pr author:@me"` | the GitHub search for your PRs (docket adds `updated:>=` the last fetch) |
| `skipRepos` | `[]` | repos (`owner/name`) left out of both GitHub searches as `-repo:` terms |
| `slackAlertChannels` | `[]` | Slack channels whose new messages are alerts (Alerts); give names or ids, stored as `{"id","name"}` |
| `slackIgnoreChannels` | `[]` | Slack channels docket pulls nothing from; same form as `slackAlertChannels` |
| `slackGroupChannels` | `[]` | the only Slack channels where a mention of a user group you are in is pulled; empty pulls none; same form as `slackAlertChannels` |
| `slackWatchChannels` | `[]` | Slack channels whose every new message from others needs you (Reply), with or without a mention; same form as `slackAlertChannels` |
| `laterHour` | `9` | the hour "later until tomorrow" means |
| `listWidth` | `30` | the dashboard list's share of the page in percent, 20 to 60; dragging the line between list and ticket sets it |
| `recordActions` | `git push`, `gh pr create\|merge\|comment\|review\|close\|edit`, `gh issue create\|comment\|close\|edit` | regular expressions for shell commands a session must record in docket before it stops, and whose printed PR the PostToolUse hook links to the ticket on the current branch; `[]` switches the Stop hook off |
| `awayPing` | `false` | page a webhook while you are away when someone is blocked on you or an incident is happening (see Dashboard) |
| `awayAfter` | `"10m"` | idle time that counts as away, 1m to 60m; a locked screen is away at once |
| `awayEvery` | `"30m"` | at most one page per this long for blocked-on-you entries (incidents page at once), 5m to 4h |
| `judgeCommand` | `claude -p --model haiku --max-turns 1 --tools "" …` | the one-shot command that decides which new items page you while away (terminal only); `[]` lets the rules decide |
| `judgePrompt` | page for blocked (a person asked and waits) or incident (a real alert that is yours); never thanks, FYI, bot posts or a one-off routine alert | the rules the judge gets |
| `watchFor` | `"3h"` | how far back the judge sees your merged PRs, 30m to 24h |
| `autoBackup` | `true` | back up the database on a schedule |
| `backupEvery` | `"1d"` | how often, 1h to 7d |
| `backupDir` | `""` | backup folder, absolute or `~/…`; empty means `backups/` next to the database |
| `stalledDays` | `14` | days without progress before a ticket in progress shows under Stalled, 1 to 365 |
| `backupKeep` | `14` | backups kept, 1 to 100; older ones are deleted |
