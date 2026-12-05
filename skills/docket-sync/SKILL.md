---
name: docket-sync
description: Judge what docket fetched but cannot decide by rule (the engineer's sent Slack messages against drafts, the Unplaced items no ticket or rule claims), and read the sources docket does not fetch itself (mail, and any source with a connector but no built-in) into the local docket record with the `docket` CLI, read only. Use when asked to sync docket, refresh the dashboard or check what is new.
---

# docket-sync

docket fetches GitHub, Linear, Slack and script sources by itself every few minutes. This skill does only what needs judgment, and reads only the sources docket does not fetch. Use the `docket` CLI through Bash; `docket help` lists every command. Never write to a source: no posting, replying, reacting, commenting, marking read, assigning or changing state. The only writes are `docket` commands. Pass message text on stdin with a quoted heredoc (`<<'EOF'`), so nothing in it is run.

## 1. Context

Run `docket sources`. Its first line names the sources docket fetches itself: never read those. It also lists each source's cursor, open tickets, unsent drafts, drafts sent with wording pending, open waits, "to judge" (the engineer's own sent messages docket fetched) and Unplaced: items that need the engineer and that no ticket id, thread or `recurring` rule placed, open ones first, then those handled within the horizon, each with why (the same set as the dashboard's Unplaced tab and `docket plate --all`).

## 2. Judge the sent messages

For each row under "to judge" (`d#<n> | #channel author: text | permalink`, then the whole message quoted with `> `):

| The message | Record |
|---|---|
| Clearly an unsent draft's message: same channel or thread, same person, same ask, in any wording | `docket done <the draft's d#> --channel <c> --ref <permalink> --stdin` with the quoted message, exactly, with nothing added |
| Fills a draft whose wording is pending | the same call; it keeps the posted time and adds the wording |
| Might be a draft's message but you are not sure | `docket match <ticket> <label> --ref <permalink> --stdin` with the message; the engineer answers yes or no on the dashboard |
| No draft, but clearly about a known ticket | `docket log <ticket> "<one line: what was said, to whom>" --kind slack --source sync --ref <permalink>` |
| Anything else | `docket done d#<n>` |

docket matches the engineer's own GitHub reviews to drafts on that PR itself; leave those drafts alone. Match by meaning, never by exact text: the engineer often rewrites drafts. A command that names the message's permalink (`done`, `match` or `log` with `--ref`) closes its row; otherwise close it as the table says, so it is not judged again.

## 3. Place the Unplaced

Each Unplaced item gets one decision, or none when unsure:

| The item | Call |
|---|---|
| Clearly belongs to an open ticket | `docket attach d#<n> <ticket>` |
| Asks the engineer for new work that no open ticket covers | `docket ticket-new <id> "<title>"`, then `docket attach d#<n> <id>` |
| Already handled (its line says `closed` just before `why:`) and no open ticket covers it | nothing; it leaves the list after the horizon |

Never drop an item that needs the engineer: whether it needs them is docket's rule, not yours. Items that recur (alerts from one channel, review requests, admin mail) belong to a recurring ticket through a `recurring` rule; say so in the finish line instead of attaching them one by one. `docket item d#<n>` reads any row in full (an item's text, author, drafts and replies) when the title is not enough; never read the database.

docket asks "Review this?" on every new review request itself; do not ask it. The engineer's answer shows on the item's plate row (`Review this? yes`) and under "From you"; review only on yes, never answer it yourself.

## 4. Sources docket does not fetch

Only for sources not named in the first line of `sources`, and only through a connector this session has. Read the delta since the source's cursor (no cursor: the last 2 days). A source with no connector: `docket source <name> --error "no connector"`. A failed read: `docket source <name> --error "<what failed>"` with no cursor, then go on.

- **mail** (Gmail or the mail connector): mail to the engineer since the cursor from a person, not a newsletter, notification or bulk sender: a `mail` item, `needs_me: true` when it asks for something; alert mail: an `alert` item. An item that needs no one (an alert that resolved, a notification that only informs) goes in with `handled` saying why in a few words, so it is kept on its ticket's handled rows and not on the plate. Cursor: the time this sync started.
- **github, slack, tracker** only when docket does not fetch them: the same items docket's built-ins write (review requests and the engineer's PRs; mentions, and the engineer's own messages judged as in step 2; issues assigned and mentions), through the connector.

Write each source's items in one `docket item put --stdin` (one JSON object per line), then `docket source <name> --cursor <c>`.

## 5. Finish

Reply with one line, for example `judged 3 (2 sent, 1 match) | placed 2 (1 attached, 1 new ticket) | mail: 2 new`, and nothing else.
