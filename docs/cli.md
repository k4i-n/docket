# CLI

## Commands

The CLI and the MCP server offer the same 25 commands for agents; the CLI adds setup commands for the terminal. Every read takes `--json`. Errors are one line on stderr with exit 1; an unknown command prints usage and exits 2.

### The plate and row ids

`docket plate` is everything open in one read, by group in this order: **Alerts** (alerts that need you; an alert that reports recovery (resolved, recovered, ok, works again, cancelled) closes the open alerts of its source with the same subject), **Ready to ship** (my approved PRs), **Fix PR** (my PRs with changes requested, failing checks or comments), **Review**, **Reply** (messages, threads, mail and other items that need you), **Unplaced** (issues that need you and have no ticket, with state and assignee; attach to a ticket, `ticket_new` then `attach`, or drop with why), **Due** (unsent drafts whose send time has come, waits past their ping time), **Send later** (drafts with a send time ahead; not counted as needing you), **Decide** (open gates, proposed draft matches), **Doing** (started steps), **Dated** (steps dated today or earlier), **Next** (for each ticket in progress, and to-do tickets marked Urgent or High: its first open step that is not started or dated, with the step's id so `done` takes it; with no open step, its status; with neither, Planning), **Fix ticket** (in-progress and to-do tickets missing status or owner). Rows waiting for you (Alerts to Decide) go oldest first, so stale ones surface; Doing and Next go newest moved first; the rest by ticket priority, then your board order. A step row shows its place in the ticket's steps, `(3/7) name`; an item row with no ticket says `unplaced` where the ticket id goes. The `Also:` line counts what it does not list: other to-do tickets, what waits for later (snoozed items, waits not due, steps dated later), snoozed rows back today, failing or stale sources, sent messages waiting for a draft match, and what was handled today (replies answered, drafts sent). `--all` lists those too. A row new or changed since your last look says `new`; human clicks since then show under `From you:`.

Each row starts with its id, the same one the dashboard copies and every row action takes:

| Row | Id |
|---|---|
| item | `item 1913` (also `#1913`, its url, or `owner/repo#12` for a GitHub item) |
| wait | `wait 13` |
| gate | `gate ENG-42` |
| step | `ENG-42#3`; a step keeps its number for life |
| draft | `ENG-42/<label>`, or `<item url>/<label>` for a draft on an item with no ticket |
| ticket | `ENG-42` |

| Row action | Does |
|---|---|
| `docket done <row> [--file <sent text> \| --stdin] [--ref <permalink>] [--channel <c>] [--at <when>] [--answer <reply>] [--evidence <url>]` | a step done (with evidence), an item handled, a wait answered, a draft sent with the wording actually sent and its permalink (or the reply it got, which marks it answered). A draft on an open review request also marks the request done |
| `docket later <row> [--for 1d]` | an item snoozed, a wait pinged (remind again later), a draft sent later (`30m`, `4h`, `tomorrow`, `12:00`, `tomorrow 12:00`, a date and time), a dated step moved (`tomorrow`, `2d`, `YYYY-MM-DD`) |
| `docket drop <row> [--why <text>]` | an item dropped (never shown again, whatever changes), a draft that will not be sent, a wait that needs no answer, a step that will not be done; `--why` is logged on its ticket |
| `docket reopen <row>` | undoes done, later or drop |
| `docket start <step>` | marks a step doing when work on it begins; several can be doing, and one waiting on review or merge is still doing |

Each answers with the row's new line (`ENG-42#3  write the migration · done`). Acting on a row already in that state says so and changes nothing. A gate is answered by the human on the dashboard; `docket set <id> gate ""` clears it.

### Read

| Command | Prints |
|---|---|
| `docket plate [--all]` | see above |
| `docket ticket <id> [-n <log lines>] [--full] [--draft <label>]` | state with each attached PR's state, tracker fields, the steps in order (`3. #4 [ ] name`: place, number for life, `[ ]` open, `[>]` doing, `[x]` done, with their day and evidence, and the description indented below), open rows with their ids (items, waits, drafts with their channel and first line), note titles, the file count with the ticket's folder, and the last 5 log lines (`-n` for more, `--full` uncut). `--draft` prints one draft whole: its text, review verdict and comments, and the wording actually sent; `<id>` may be the item url a draft answers |
| `docket item <item>` | one item in full: source, kind, state, author, ticket, url, times, alert repeats, why it was handled automatically, its question, the drafts on it, and its text, or every reply of a thread (`item 1913`, the number, its url or `owner/repo#12`) |
| `docket note <id> <title>` | one note |
| `docket search <query> [-n 10]` | full-text search over tickets, notes, events, drafts and the text of [ticket files](#ticket-files) |
| `docket day [YYYY-MM-DD\|yesterday] [--show work\|attention\|auto\|all]` | what happened on a day (default today), by ticket, with the previous and next day that has any. `work` (the default): steps done, decisions and answers, PRs, drafts sent, tickets moved, and one line counting the rest. `attention`: alerts, reviews and replies handled, drafts sent, decisions. `auto`: items handled automatically, with why. `all`: every line |
| `docket sources` | what a sync needs: the sources docket fetches itself, each source's last sync, cursor, error or warning (and each script source), open tickets, unsent drafts, drafts sent with wording pending, open waits, the user's sent messages to judge, and the Unplaced items by kind, each with why it is unplaced (`no ticket ENG-9`: an id with no such ticket, `new thread`, `no ticket id`) (each section capped at 40 lines) |

### Write

| Command | Does |
|---|---|
| `docket ticket-new <id> <title> [--dir todo]` | creates a ticket |
| `docket set <id> <field> <value> [<field> <value> ...]` | all or nothing. Fields: title, status, repo, worktree, branch, gate (a yes/no question ending in `?`; `""` clears it), owner, priority (Urgent, High, Medium or Low; empty clears it, and a Linear ticket's priority follows Linear), recurring (`yes` for standing work such as alerts, reviews or admin: the dashboard lists it under Recurring instead of Tickets; `no` ends it), updated (when the ticket last moved, `YYYY-MM-DD` or `YYYY-MM-DD HH:MM`, not in the future), dir (a move drops its place in the order and is logged), order (its place in its dir, 1 the top; `0` or `-` takes it out; tickets above keep their places), rename (a new id, such as a `NEW-` ticket's tracker id; its timeline, notes, drafts, steps, items, waits, pins and files folder follow, and a later write to the old id fails naming the new one) |
| `docket step add <id> <title> [--after <n>] [--date <day>] [--description <text>]`, `docket step edit <id> <n> [title] [--after <n>] [--date <day>] [--description <text>]` | adds a step (at the end, or after step n; `0` is first) or changes one; numbers never change, `--after` only moves it. A title is a short name of at most 80 characters (longer ones kept from before stay); the details go in `--description` (`""` clears it), shown by `ticket` and under the step on the dashboard. `--date` (`YYYY-MM-DD`, `today`, `tomorrow`, `2d`; `""` clears) puts it on the plate from that day: a meeting, a reminder, anything with no other row |
| `docket log <id> [text] [--kind log] [--source agent] [--ref <url>] [--question <q>]` | adds an event stamped in the configured timezone; `--ref` links the PR, issue, thread or doc to the ticket too (`--ref` alone only links it; `--kind` then sets the link kind). `--kind answer` takes the one-line `--question` it answers and shows on the ticket page under Answers |
| `docket note-save <id> <title> (--file <path> \| --stdin) [--kind detail]` | adds or replaces a note |
| `docket draft <id> <label> (--file \| --stdin) [--channel <c>] [--send-at <when>] [--item <url>] [--internal]` | adds or replaces a draft; `--send-at` takes `30m`, `4h`, `tomorrow`, `12:00`, `tomorrow 12:00` or `2026-08-07 12:00`. `--item` names the PR, review request or message it answers (kept when left out, `""` clears it); that row shows the draft with Copy and Sent while it is open; any other unsent draft is a Send row under Reply. `--internal` marks text an agent uses itself (a PR body): it shows on the ticket page only and is kept on a later save without the flag (API and MCP `internal: false` clears it). A new draft whose first line is `Title: …`, or whose channel names a PR or branch, is internal without the flag. When a PR attached to the ticket has that title, the draft is marked sent with the PR's url and body. With no ticket, `<id>` is the item's url or ref. A PR review also takes `--verdict approve\|request_changes\|comment` and `--comments <file>`, a JSON list of `{"path", "line", "body"}` that replaces the draft's comments (`[]` clears them, `--verdict ""` clears the verdict). Docket never posts the review |
| `docket wait <id> <who> <url> [--ping-after 1d]` | records a question asked of someone; it shows under Due once the ping time passes |
| `docket ask <item> <question>` | puts a one-line yes/no question on an item (an empty question removes it); only the human answers, on the dashboard. Review requests ask "Review this?" by themselves (No closes them) |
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
| `docket source add <name> --every 5m -- <program> [args]`, `docket source set <name> [--on \| --off] [--every 5m] [--section <title>]`, `docket source remove <name>` | adds a [script source](sources.md#script-sources), turns one off or on, changes its interval or the dashboard card its items go to, removes one |
| `docket backups`, `docket restore <name>` | lists the backups newest first; backs up the current database and files as `…-before-restore.db`, then replaces both with the named backup while docket keeps running |
| `docket import --root <dir> [--apply]`, `docket file import-refs --from <root> [--apply]` | [imports a markdown ticket folder](#import-from-a-markdown-ticket-folder); moves plan files notes point at into their tickets |
| `docket serve`, `docket service install\|status\|uninstall` | see [Dashboard](dashboard.md) |
| `docket plate --hook`, `docket record-gate --hook`, `docket record --hook`, `docket mcp-headers` | the Claude Code hooks and the MCP headers helper, see [Agents](agents.md) |

Merging, deleting and renaming notes or drafts, answering gates, item questions and draft matches are dashboard actions (the JSON API's own routes), not commands.

## Ticket files

Each ticket owns a folder of real files, `files/<id>/` next to the database (`~/.docket/files/ENG-42/`): plans, images, scripts, CSV, JSON, delivered HTML reports, in any subfolders. Agents read and edit them in place with their own file tools; docket never passes file content through the API or MCP. `ticket` (MCP or CLI) gives the absolute folder path. A rename moves the folder, a merge moves its files into the other ticket's, a delete removes it (after the backup), and a ticket moved to done keeps it. Names starting with `.` are left out of the list. Search covers the text files (`.md`, `.txt`, `.csv`, `.tsv`, `.json`, and `.html` without its tags, scripts and styles; the first 1 MB of each), re-read by modified time on each search and sync. For version history, run `git init` in the `files` folder.

`docket file import-refs --from <root> [--apply]` (terminal only, not an MCP tool) moves plan files that notes only point at into their tickets. It reads each note's `Plan files (source of truth stays in …):` block and its list of `` - `path` `` lines, resolved against `<root>`, and moves each path (a folder recursively) into that ticket's folder under its own name, or under `<parent folder>/<name>` when the name is taken. The block leaves the note, and a note left empty is deleted. A path several tickets list goes to the first, and the others get `see <id>/files/<name>` in its place. Without `--apply` it only prints each path with its destination, plus paths missing on disk, paths shared by tickets and name clashes; `--apply` refuses while any path is missing or clashes, then prints the notes that still name `.claude/plan`. A re-run after a partial apply skips what already moved.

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
| `timezone` | `"Asia/Tokyo"` | event timestamps and "today" |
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
| `layout` | `{"top":["overview"],"left":[…],"right":[…]}` | where each dashboard card sits |
| `hiddenBlocks` | `[]` | dashboard cards that are hidden |
| `progressStyle` | `"ring"` | step progress as `ring`, `half` or `bar` |
| `horizon` | `"14d"` | the period for Steps done, the Done tab, the done count and Activity: `7d`, `14d`, `30d`, `week`, `month` or `all` |
| `githubReviewQuery` | `"is:pr is:open review-requested:@me archived:false draft:false"` | the GitHub search for review requests |
| `issueRepo` | `""` | `owner/name` a note's "Open as GitHub issue" files into when the ticket's `repo` is not one |
| `githubPrQuery` | `"is:pr author:@me"` | the GitHub search for your PRs (docket adds `updated:>=` the last fetch) |
| `skipRepos` | `[]` | repos (`owner/name`) left out of both GitHub searches as `-repo:` terms |
| `slackAlertChannels` | `[]` | Slack channels whose new messages are alerts (Alerts); give names or ids, stored as `{"id","name"}` |
| `slackIgnoreChannels` | `[]` | Slack channels docket pulls nothing from; same form as `slackAlertChannels` |
| `slackGroupChannels` | `[]` | the only Slack channels where a mention of a user group you are in is pulled; empty pulls none; same form as `slackAlertChannels` |
| `slackWatchChannels` | `[]` | Slack channels whose every new message from others needs you (Reply), with or without a mention; same form as `slackAlertChannels` |
| `laterHour` | `9` | the hour "later until tomorrow" means |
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
| `stateFields`, `sections`, `trackerSyncMarkers` | | markdown conventions the importer reads |

## Import from a markdown ticket folder

```sh
docket import --root ~/work/agent           # dry run: counts and findings
docket import --root ~/work/agent --apply   # writes; a second --apply reports changes: 0
```

The importer reads, and never writes:

- `tasks/<dir>/**/<id>*.md`: a `Status:` / `Repo:` / `Next:` … state block (`Order: 2` or `Order: P2` is the ticket's place, as `docket set <id> order` sets it), `## Log` entries (`- 2026-07-30 14:20: text`), `## Messages` drafts (`### label`), and a tracker block between the sync markers.
- every other file under `tasks/<dir>/` that names a ticket id or sits in a folder named after one (`ENG-42-baseline.md` next to `ENG-42-session-sync.md`, `ENG-7-notes-draft.md`, `ENG-7-scripts/notes.md`): one markdown file per id is the ticket (the one with a state block, else the first), each other markdown file becomes a note on it titled with its path, and other files are listed by path in its `Other files` note. The dry run lists what it folded and every file that matched no ticket.

Every section lands in the database. Other headings become notes. A state field over its limit is cut and its full text kept in a `State notes` note. A ticket file that does not start with `# <id> - <title>` is titled from its file name without the id (`ENG-9-retire-old-watch.md` → "retire old watch"), and the report lists those tickets; Linear's title replaces such a title on the next fetch. After the import, move the markdown folder to a backup: from then on the database is the only source of truth.
