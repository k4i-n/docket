---
name: docket-sync
description: Judge what docket fetched but cannot decide by rule (the engineer's sent Slack messages against drafts, the fetched items a source could not judge, the Unplaced items no ticket or rule claims), and read the sources docket does not fetch itself (mail, and any source with a connector but no built-in) into the local docket record with the `docket` CLI, read only. Use when asked to sync docket, refresh the dashboard or check what is new.
---

# docket-sync

docket fetches GitHub, Linear, Slack and script sources by itself every few minutes. This skill does only what needs judgment, and reads only the sources docket does not fetch. Use the `docket` CLI through Bash; `docket help` lists every command. Never write to a source: no posting, replying, reacting, commenting, marking read, assigning or changing state. The only writes are `docket` commands. Pass message text on stdin with a quoted heredoc (`<<'EOF'`), so nothing in it is run.

## 1. Context

Run `docket item list --sync`. It lists open tickets, unsent drafts, drafts sent with wording pending (counted only when there is nothing to judge), open waits, "to judge" (the engineer's own sent messages docket fetched, and fetched items a source could not judge), "maybe done" and Unplaced: items that need the engineer and that no ticket id, thread or `placement` rule placed, open ones first, then those handled within the horizon, each with why (the same set as the dashboard's Unplaced tab and `docket item list --all`).

Step 6 needs `docket config source list`: its first line names the sources docket fetches itself (never read those), then each source's cursor.

## 2. Judge the sent messages

docket already matched, logged or closed every sent message it could decide by thread and wording; the rows left under "to judge" are replies in a draft's thread whose words differ from the draft. For each row (`d#<n> | #channel author: text | permalink`, then the whole message quoted with `> `):

| The message | Record |
|---|---|
| Clearly an unsent draft's message: same channel or thread, same person, same ask, in any wording | `docket draft set <the draft's key> state sent channel <c> ref <permalink> sent -` with the quoted message on stdin, exactly, with nothing added |
| Fills a draft whose wording is pending | `docket draft set <the draft's key> ref <permalink> sent -`; it keeps the posted time and adds the wording |
| Might be a draft's message but you are not sure | `docket draft set <the draft's key> match - match_ref <permalink>` with the message on stdin; the engineer answers yes or no on the dashboard |
| No draft, but clearly about a known ticket | `docket log add <ticket> text "<one line: what was said, to whom>" kind slack ref <permalink>` |
| Anything else | `docket link set d#<n> state done` |

docket matches the engineer's own GitHub reviews to drafts on that PR itself; leave those drafts alone. Match by meaning, never by exact text: the engineer often rewrites drafts. A command that names the message's permalink (`ref`, `match_ref`) closes its row; otherwise close it as the table says, so it is not judged again.

## 3. Judge the fetched items

Each row under "to judge, fetched items" (`d#<n> | <ticket> | <title>`, then its text quoted with `> `) is an item its source could not judge. Read it against its ticket: the ticket's title in the list, `docket ticket show <ticket>` when that is not enough. Does the engineer need to see it?

| The item | Record |
|---|---|
| Yes, or you are not sure | `docket link set d#<n> needs_me true` |
| Clearly not | `docket link set d#<n> needs_me false` |

## 4. Close what is already done

Each row under "maybe done" is an open step or draft with later log lines on its subject. Read the lines against the row:

| The log lines | Record |
|---|---|
| Say the work was done, all of it | `docket step set d#<n> state done evidence "<the log line's date and result>"`; for a draft, name it in the finish line instead |
| Look like it, or cover only part | nothing; name it in the finish line as "looks done, close?" |
| Only mention the subject | nothing |

Never report a row as work to do without reading its lines first.

## 5. Place the Unplaced

Each Unplaced item gets one decision, or none when unsure:

| The item | Call |
|---|---|
| Clearly belongs to an open ticket | `docket link set d#<n> parent <ticket>` |
| Asks the engineer for new work that no open ticket covers | `docket ticket add id <id> title "<title>"`, then `docket link set d#<n> parent <id>` |
| Already handled (its line says `closed` just before `why:`) and no open ticket covers it | nothing; it leaves the list after the horizon |

Never drop an item that needs the engineer: whether it needs them is docket's rule, not yours. Items that recur (alerts from one channel, review requests, admin mail) belong on one standing ticket through a `placement` rule; say so in the finish line instead of attaching them one by one. `docket item show d#<n>` reads any row in full (an item's text, author, drafts and replies) when the title is not enough; a Slack message's `File:` line ends with the path of the saved copy when docket could read the file: open that path when the file matters. Never read the database.

docket asks "Review?" on every new review request itself; do not ask it. The engineer's answer shows on the item's plate row (`Review? yes`) and under "From you"; review only on yes, never answer it yourself.

## 6. Sources docket does not fetch

Only for sources not named in the first line of `docket config source list`, and only through a connector this session has. Read the delta since the source's cursor (no cursor: the last 2 days). A source with no connector: `docket config source set <name> error "no connector"`. A failed read: `docket config source set <name> error "<what failed>"` with no cursor, then go on.

- **mail** (Gmail or the mail connector): mail to the engineer since the cursor from a person, not a newsletter, notification or bulk sender: a `mail` item, `needs_me: true` when it asks for something; alert mail: an `alert` item. An item that needs no one (an alert that resolved, a notification that only informs) goes in with `handled` saying why in a few words, so it is kept on its ticket's handled rows and not on the plate. Cursor: the time this sync started.
- **github, slack, tracker** only when docket does not fetch them: the same items docket's built-ins write (review requests and the engineer's PRs; mentions, and the engineer's own messages judged as in step 2; issues assigned and mentions), through the connector.

Write each source's items in one `docket link add -` (one JSON object per line on stdin), then `docket config source set <name> cursor <c>`.

## 7. Finish

Reply with one line, for example `judged 3 (2 sent, 1 match) | fetched 5 (1 needs you) | placed 2 (1 attached, 1 new ticket) | mail: 2 new`, and nothing else.
