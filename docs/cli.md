# CLI

## Commands

The CLI is docket's one interface for people, scripts and agents: the commands below, and setup commands for the terminal. Every read takes `--json`. Errors are one line on stderr with exit 1; an unknown command prints usage and exits 2.

### The plate and row ids

`docket plate` is everything open in one read, by group in this order: **Alerts** (alerts that need you; an alert that reports recovery (resolved, recovered, ok, works again, cancelled) closes the open alerts of its source with the same subject), **Ready to ship** (my approved PRs), **Fix PR** (my PRs with changes requested, failing checks or comments), **Review**, **Reply** (messages, threads, mail and other items that need you), **Unplaced** (issues that need you and have no ticket, with state and assignee; attach to a ticket, `ticket_new` then `attach`, or drop with why), **Due** (unsent drafts whose send time has come, waits past their ping time), **Send later** (drafts with a send time ahead; not counted as needing you), **Decide** (open gates, proposed draft matches), **Doing** (started steps), **Dated** (steps dated today or earlier), **Next** (for each ticket in progress, and to-do tickets marked Urgent or High: its first open step that is not started or dated, with the step's id so `done` takes it; with no open step, its status; with neither, Planning), **Fix ticket** (in-progress and to-do tickets missing status or owner). Rows waiting for you (Alerts to Decide) go newest first, as do Doing and Next (newest moved first); the rest by ticket priority, then your board order. A step row shows its place in the ticket's steps, `(3/7) name`; an item row with no ticket says `unplaced` where the ticket id goes. The `Also:` line counts what it does not list: other to-do tickets, what waits for later (snoozed items, waits not due, steps dated later), snoozed rows back today, failing or stale sources, sent messages waiting for a draft match, and what was handled today (replies answered, drafts sent). A row new or changed since your last look says `new`; human clicks since then show under `From you:`.

The plate reads at four levels, cheapest first, all with the same rows and ids. `--new` lists only the rows new or changed since the caller's last look and the clicks under `From you:`, as the prompt hook does (`Nothing new since your last look.` when nothing moved). `--open` lists only the groups that need processing: Alerts to Unplaced, Due and Decide. The plain plate is as above. `--all` adds what the `Also:` line counts, and its Unplaced group lists every item with no ticket that needs you, open or handled within `horizon`, not dropped and not detached: the same set as the dashboard's Unplaced tab and `docket sources`. Without `--all`, an open item with no ticket stays in its kind's group with `unplaced` as its ticket. `--as <session>` names the caller whose look `new` is measured from.

Each row starts with its d# (`d#2047`), the one id the dashboard copies and every row action takes. Every ticket, item, wait, draft, step, note and answer gets one when it is created and keeps it for life: a renamed ticket keeps its d#, and a merged one says where it went. An item's d# is its item number, so an item is also taken as `item 1913`, `#1913`, its url or `owner/repo#12`. A gate gets a new d# each time its question is set, and answering an older one is refused. A step's place in its ticket (`(3/7)`) is display only. Every command that takes a ticket `<id>` also takes the ticket's d#. The old forms `wait 13`, `gate ENG-42`, `ENG-42#3` and `ENG-42/<label>` are refused with the d# to use.

| Row action | Does |
|---|---|
| `docket done <row> [--file <sent text> \| --stdin] [--ref <permalink>] [--channel <c>] [--at <when>] [--answer <reply>] [--evidence <url>]` | a step done (with evidence), an item handled, a wait answered, a draft sent with the wording actually sent and its permalink (or the reply it got, which marks it answered). A draft on an open review request also marks the request done |
| `docket later <row> [--for 1d]` | an item snoozed, a wait pinged (remind again later), a draft sent later (`30m`, `4h`, `tomorrow`, `12:00`, `tomorrow 12:00`, a date and time), a dated step moved (`tomorrow`, `2d`, `YYYY-MM-DD`) |
| `docket drop <row> [--why <text>]` | an item dropped (never shown again, whatever changes), a draft that will not be sent, a wait that needs no answer, a step that will not be done; `--why` is logged on its ticket |
| `docket reopen <row>` | undoes done, later or drop |
| `docket start <step>` | marks a step doing when work on it begins; several can be doing, and one waiting on review or merge is still doing |

Each answers with the row's new line (`d#2047  ENG-42  write the migration · done`). Acting on a row already in that state says so and changes nothing. A gate is answered by the human on the dashboard; `docket set <id> gate ""` clears it.

### Read

| Command | Prints |
|---|---|
| `docket plate [--new \| --open \| --all] [--as <session>]` | see above |
| `docket ticket <id> [-n <log lines>] [--full] [--all] [--draft <label or d#>]` | state with each attached PR's state, tracker fields, the open steps in order (`3. d#4 [ ] name`: place, d#, `[ ]` open, `[>]` doing, with their day and the description indented below) and the done ones folded into one line (`17 done, last 2026-12-02`; `--all` lists them, `[x]` with their evidence), open rows with their ids (items, waits, drafts with their channel and first line), note titles, the file count with the ticket's folder, and the last 5 log lines (`-n` for more, `--full` uncut). `--draft` prints one draft whole: its text, review verdict and comments, and the wording actually sent; `<id>` may be the item url a draft answers |
| `docket item <d# or item>` | any row in full by its d#. An item: source, kind, state, author, ticket, url, times, alert repeats, why it was handled automatically, its question, the drafts on it, and its text, or every reply of a thread (also by `item 1913`, the number, its url or `owner/repo#12`). A ticket: what `docket ticket` shows. A step: its line, its place, when it started and was done, its evidence and description. A wait: its line, url and times. A draft: its line, the item it answers, its channel, its text, review and the wording sent. A gate: its question, or once answered or replaced, the ticket's gate answers. A note: its title and body. An answer: its question and answer. A deleted row says so, and a merged ticket says where it went |
| `docket note <id> <title>` | one note |
| `docket search <query> [-n 10]` | full-text search over tickets, notes, events, drafts and the text of [ticket files](#ticket-files) |
| `docket sources` | what a sync needs: the sources docket fetches itself, each source's last sync, cursor, error or warning (and each script source), open tickets, unsent drafts, drafts sent with wording pending, open waits, the user's sent messages to judge, and the Unplaced items by kind (the set `plate --all` lists), each with why it is unplaced (`no ticket ENG-9`: an id with no such ticket, `new thread`, `no ticket id`) (each section capped at 40 lines) |

### Write

| Command | Does |
|---|---|
| `docket ticket-new <id> <title> [--dir todo]` | creates a ticket |
| `docket set <id> <field> <value> [<field> <value> ...]` | all or nothing. Fields: title, status, repo, worktree, branch, gate (a yes/no question ending in `?`; `""` clears it), owner, priority (Urgent, High, Medium or Low; empty clears it, and a Linear ticket's priority follows Linear), recurring (`yes` for standing work such as alerts, reviews or admin: the dashboard lists it under Recurring instead of Tickets; `no` ends it), updated (when the ticket last moved, `YYYY-MM-DD` or `YYYY-MM-DD HH:MM`, not in the future), dir (a move drops its place in the order and is logged), order (its place in its dir, 1 the top; `0` or `-` takes it out; tickets above keep their places), rename (a new id, such as a `NEW-` ticket's tracker id; its timeline, notes, drafts, steps, items, waits, pins and files folder follow, and a later write to the old id fails naming the new one) |
| `docket step add <id> <title> [--after <d#>] [--date <day>] [--description <text>]`, `docket step edit <d#> [title] [--after <d#>] [--date <day>] [--description <text>]` | adds a step and prints its d# (at the end, or after the step with that d#; `--after 0` is first), or changes one; `--after` only moves it. A title is a short name of at most 80 characters (longer ones kept from before stay); the details go in `--description` (`""` clears it), shown by `ticket` and under the step on the dashboard. `--date` (`YYYY-MM-DD`, `today`, `tomorrow`, `2d`; `""` clears) puts it on the plate from that day: a meeting, a reminder, anything with no other row |
| `docket log <id> [text] [--kind log] [--source agent] [--ref <url>] [--question <q>]` | adds an event stamped in the configured timezone; `--ref` links the PR, issue, thread or doc to the ticket too (`--ref` alone only links it; `--kind` then sets the link kind). `--kind answer` takes the one-line `--question` it answers and shows on the ticket page under Answers |
| `docket note-save <id> <title> (--file <path> \| --stdin) [--kind detail]` | adds or replaces a note |
| `docket draft <id> <label> (--file \| --stdin) [--channel <c>] [--send-at <when>] [--item <url>] [--internal]` | adds or replaces a draft; `--send-at` takes `30m`, `4h`, `tomorrow`, `12:00`, `tomorrow 12:00` or `2026-08-07 12:00`. `--item` names the PR, review request or message it answers (kept when left out, `""` clears it); that row shows the draft while it is open, its copy icon copies it and its ✓ marks it sent; any other unsent draft is a Send row under Reply. `--internal` marks text an agent uses itself (a PR body): it shows on the ticket page only and is kept on a later save without the flag. A new draft whose first line is `Title: …`, or whose channel names a PR or branch, is internal without the flag. When a PR attached to the ticket has that title, the draft is marked sent with the PR's url and body. With no ticket, `<id>` is the item's url or ref. A PR review also takes `--verdict approve\|request_changes\|comment` and `--comments <file>`, a JSON list of `{"path", "line", "body"}` that replaces the draft's comments (`[]` clears them, `--verdict ""` clears the verdict). Docket never posts the review |
| `docket wait <id> <who> <url> [--ping-after 1d]` | records a question asked of someone; it shows under Due once the ping time passes |
| `docket ask <item> <question>` | puts a one-line yes/no question on an item (an empty question removes it); only the human answers, on the dashboard. Review requests ask "Review?" by themselves (No closes them); an answer stays until the review is requested again. An unanswered question needs no answer: `drop` on the row closes it and nothing more is asked |
| `docket attach <item> [ticket]` | attaches an item to a ticket, or without a ticket takes it off (a later fetch does not match it back by id; attach does) |

### Sync and admin

| Command | Does |
|---|---|
| `docket item put --stdin` | stores items read from a source, one JSON object per line ([format](sources.md#items-from-connectors)) |
| `docket fetch [source]` | fetches the sources that are on, or one, now |
| `docket source <name> [--cursor <c>] [--error <text>]` | records a sync of a source |
| `docket match <id> <label> --ref <url> (--file \| --stdin)` | proposes a sent message as the wording of a draft when the agent is unsure; the human answers yes or no on the dashboard |
| `docket backup` | backs up the database and the files folder now (`docket-….db` with `docket-….files` beside it) |

### Terminal only

| Command | Does |
|---|---|
| `docket config [key] [<json>]` | prints the effective config, or stores a value checked against the default's type |
| `docket slack add <workspace>`, `docket slack remove <workspace>` | adds a [Slack workspace](sources.md#sources-docket-fetches-itself) as the source `slack-<workspace>` with the key `slack-<workspace>` (also Settings → Sources), removes one |
| `docket source add <name> --every 5m -- <program> [args]`, `docket source set <name> [--on \| --off] [--every 5m]`, `docket source remove <name>` | adds a [script source](sources.md#script-sources), turns one off or on, changes its interval, removes one; a `recurring` rule with its `source` puts its items on a ticket |
| `docket backups`, `docket restore <name>` | lists the backups newest first; backs up the current database and files as `…-before-restore.db`, then replaces both with the named backup while docket keeps running |
| `docket serve`, `docket service install\|status\|uninstall` | see [Dashboard](dashboard.md) |
| `docket plate --hook`, `docket record-gate --hook`, `docket record --hook` | the Claude Code hooks, see [Agents](agents.md) |

Merging, deleting and renaming notes or drafts, answering gates, item questions and draft matches are dashboard actions, not commands.

## Ticket files

Each ticket owns a folder of real files, `files/<id>/` next to the database (`~/.docket/files/ENG-42/`): plans, images, scripts, CSV, JSON, delivered HTML reports, in any subfolders. Agents read and edit them in place with their own file tools; docket never passes file content through its commands. `docket ticket` gives the absolute folder path. A rename moves the folder, a merge moves its files into the other ticket's, a delete removes it (after the backup), and a ticket moved to done keeps it. Names starting with `.` are left out of the list. Search covers the text files (`.md`, `.txt`, `.csv`, `.tsv`, `.json`, and `.html` without its tags, scripts and styles; the first 1 MB of each), re-read by modified time on each search and sync. For version history, run `git init` in the `files` folder.


## Limits

State fields are one line. Status, repo and gate are capped at 240 characters and owner at 120. `docket set` refuses longer values and names the place for the detail:

```
status is 300 chars (max 240): put the detail in a note (note_save) or the log (log) and keep status to one line
```

Change a limit with `docket config limits '{"status":300}'`. There is no `next` field: what is next is the ticket's first open step, and `set next` says so. A database from before keeps its old `next` text in `status` and in the log.

## Config

Config lives in the database. `docket config` lists every key with its value:

| Key | Default | Used for |
|---|---|---|
| `timezone` | the computer's zone | event timestamps and "today" |
| `ticketIdPattern` | `"[A-Z]+-\\d+"` | tracker ids such as `ENG-42` |
| `localIdPrefixes` | `["DRAFT-","NEW-"]` | ids of tickets that exist only locally |
| `taskDirs` | `["inprogress","todo","triage","backlog","done"]` | ticket dirs; the first two are in progress and to do, which the plate's Next and Fix ticket read |
| `openDirs` | `["inprogress","todo","triage","backlog","unfiled"]` | open dirs, in order, as the dashboard shows them |
| `ticketGroups` | `[]` | named groups inside each dir, as `[{"name":"Family","match":"^FML-"}]`; `match` is a case-insensitive regex on the id or title, the first matching rule wins, and a ticket no rule matches is grouped by its id prefix (`ENG`). Groups show only when open tickets span more than one, each in the order of its first ticket |
| `recurring` | `[]` | rules that place a new item on a ticket when no ticket id, explicit ticket or thread does, as `[{"ticket":"OPS-1","source":"slack","kind":"alert","channel":"alerts"}]`; a rule names any of `source` (`slack` also matches `slack-acme`), `kind`, `channel` (the Slack channel the title starts with) and `author`, never the text; the first matching rule wins, and a rule whose ticket does not exist places nothing. What no rule places is Unplaced |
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
| `backupKeep` | `14` | backups kept, 1 to 100; older ones are deleted |
