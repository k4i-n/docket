# Sources

## Sources docket fetches itself

docket fetches its built-in sources on a timer (every minute; Settings → Sources, config `fetch` and `fetchEvery`), with no Claude session and no plan quota. `docket config source run [<name>]` runs them now.

| Source | Fetches | Credential |
|---|---|---|
| `github` (on by default) | review requests found by the `githubReviewQuery` search (closed when no longer found), your PRs found by the `githubPrQuery` search and updated since the last fetch, plus every stored PR not yet merged or closed (looked up by URL, 50 to a call, so a merge search missed and a PR linked to a ticket still get their state; someone else's PR never needs you), each attached to the ticket whose id is in its title, branch name or body, with a status from draft, review decision (or, in a repo with no required reviews, the latest reviews: any changes requested, else any approval) and checks: changes requested, checks failing, approved and commented need you; draft and in review do not. A PR with an open draft (`docket draft --item <pr url>`) is also looked up for your latest submitted review: one submitted after the draft was saved marks the draft sent with the review's link and text when it is the PR's only open draft, the verdicts match and the draft has no inline comments; otherwise it is proposed as that draft's Sent?, which you answer Yes or No; No is not asked again for that review | none in docket: it runs your signed-in `gh` |
| `linear` | issues assigned to you updated since the last fetch (a new one with no docket ticket needs you; done and canceled do not), mentions of you in issues and comments, and new comments from others on issues assigned to you or whose id is a docket ticket (state `comment`, a Reply that needs you, on the ticket's timeline; Linear's own "This comment thread is synced to a corresponding thread in Slack" note is not a comment: its Slack thread is added to the issue's ticket as a thread item that needs no one). A reply on a comment thread you wait on (`docket wait` with the comment's link) is the wait's thread item, not a comment item: `answered` when its author matches the wait's who (the wait closes), else `replied`; an issue whose id is a docket ticket also sets that ticket's tracker state, priority, assignee, link and update time (what `board`, `next` and the `[TRACKER: …]` warning read), and its title when the ticket's title still came from a file name or starts with its own id | a personal API key with read access |
| `slack-<name>`, one per workspace | messages that mention you, or a user group you are in when posted in a channel listed in `slackGroupChannels` (state `mention @group`; one more `search.messages` call per group, none with the list empty, so a message that mentions both you and the group shows as a plain `mention`), DMs and group DMs sent to you by people (state `dm`; DMs from apps, bots and Slackbot are left out, mentions in them too, which needs `users:read` for apps posting as a bot user) and replies from others in threads you posted in during the last 3 days (state `reply`, the 20 latest threads), all needing you; new messages in the channels listed in `slackAlertChannels` (Alerts, until your ✅ or a message reporting recovery), messages you sent (state `sent`; after each fetch docket matches them itself: a reply in a draft's thread, sent after the draft was written and within an hour of its posted time, with the draft's words, fills a sent draft's wording or is proposed as an unsent draft's Sent?; a message in a thread a ticket holds is logged on that ticket; one too short to log or in no known thread closes; a reply in a draft's thread whose words differ stays for an agent to judge), and replies or a reaction from someone else on your message in threads you wait on, in the token's own workspace (the wait closes and the answer needs you, named by who replied; when the wait's who matches a Slack user by id, handle, display, real or first name, via `users.list`, only that user's reply closes it and another reply shows as `replied` with the wait still open; after `docket wait reopen` only replies after the reopen count and reactions no longer close it). A reply in a waited thread shows only on that thread item: no `reply` or `mention` message item is made for it, and one already stored leaves your list as `in thread`. Slack markup reads as text: `<@U…>` as `@name`, `<#C…>` as `#channel`, groups, `@here` and links; DMs and group DMs are named. A message's text keeps each link's address, as `[label](url)`, and ends with one `File:` line per attached file (the first 10): its name and Slack link, type and size and, with the optional scope `files:read` and a key docket holds itself, the path of a copy saved in `slack/<file id>/` next to the database (up to 20 MB each; not through sealcall, whose route reaches only `slack.com`). Alerts keep plain text, so repeats still fold into one row, and your own sent messages list no files. Your own ✅ (`white_check_mark`, `heavy_check_mark`, `ballot_box_with_check`, `done`) on a mention takes it off your list; another reaction of yours shows as its state. Your later reply in its thread, or any later message of yours in that DM, also takes it off, with state `replied`; `docket item put` with `needs_me: true` puts it back. DMs come from a `to:` search and group mentions from a `<!subteam^S…>` search, neither of which Slack's help lists | a user token (`xoxp-`) |

Settings → Sources → Skip repos (config `skipRepos`, `owner/name` entries) leaves repos out of both searches: docket adds a `-repo:` term for each. It also hides the review requests and PRs from those repos docket already has, and taking a repo out shows them again.

The review request search defaults to `is:pr is:open review-requested:@me archived:false draft:false` and the search for your PRs to `is:pr author:@me`. For other filters (`org:`, a `-repo:` on one search only) set them from the terminal; Settings then shows the custom search, and a button moves its `-repo:` terms into Skip repos:

```sh
docket config set githubPrQuery '"is:pr author:@me org:acme"'
```

A source that fails shows its reason in Settings and in the header, with the command that fixes it. Sources with an API key call through sealcall when `sealcall routes` lists a route named after the source, so docket never sees the key; otherwise docket reads its own Keychain item `docket/<source>` (`DOCKET_<SOURCE>_KEY` off macOS), which any process running as you can read. For Linear:

```sh
security add-generic-password -U -s docket -a linear -w  # docket's own item; paste the key at the prompt
sealcall add linear --host api.linear.app --header 'Authorization: {key}' --allow 'POST /graphql'   # or sealcall
docket config set fetch '{"github":true,"linear":true}'
```

Every Slack workspace is its own source, `slack-<name>`, with the key `slack-<name>`; none is the default. For each workspace, create an app (api.slack.com/apps → From scratch), add the user token scopes `search:read`, `channels:history`, `groups:history`, `im:history`, `mpim:history`, plus for names, DMs, group mentions and reactions `users:read`, `usergroups:read`, `channels:read`, `groups:read`, `im:read`, `mpim:read` and `reactions:read`, and for the files in messages `files:read`, install it to the workspace (some workspaces need an admin to approve), add the workspace by a short name (Settings → Sources → Add → Slack workspace, or the terminal) and store the User OAuth Token from the install page under that name:

```sh
docket config source add slack acme                                    # source slack-acme, on
security add-generic-password -U -s docket -a slack-acme -w   # paste the xoxp- token
docket config source remove slack-acme                                 # the key stays where you stored it
sealcall add slack-acme --host slack.com --header 'Authorization: Bearer {key}' \
  --allow 'GET /api/auth.test' --allow 'GET /api/search.messages' --allow 'GET /api/conversations.replies' \
  --allow 'GET /api/conversations.info' --allow 'GET /api/conversations.list' --allow 'GET /api/users.info' \
  --allow 'GET /api/users.list' --allow 'GET /api/files.info' \
  --allow 'GET /api/usergroups.list' --allow 'GET /api/reactions.get'   # or sealcall
```

Each workspace has its own on/off switch, sync position, status and Remove button in Settings → Sources. A database from before v30 that used the single `slack` source turns it into a workspace named by its Slack address (`up-sider` for `up-sider.slack.com`), keeping its sync position, switch and channel lists; store the key again under the new name (`slack-up-sider`, the row shows the command) and rename a sealcall route the same way. One that never fetched has no address: add the workspace again.

Items from every workspace are `source: slack`; each sync rechecks only the items and waits whose permalink is on its own workspace. A channel typed into a list below is looked up in every workspace and kept with the one that has it, so each workspace searches only its own channels; a name two workspaces have is refused until you write which one, as `beta:#general`. In Settings a channel not tied to a workspace docket reads shows red with the reason, and a listed channel a fetch cannot find is named in that source's warning. With two or more workspaces, a Slack row or wait names its workspace; a click on that name shows only that workspace's Slack rows (other rows stay), and the `Slack: acme ×` chip in the header shows every workspace again.

To watch alert channels, list them in Settings → Sources → Alert channels, or:

```sh
docket config set slackAlertChannels '["alerts-prod","oncall"]'
```

Every new message there from someone other than you, bot posts included, is an alert that needs you; a message with no text (a bot post) is named by the first attachment text it has, else its block text, else its file names, else "(no text)" after the sender. Your ✅ on it takes it off; replying in its thread does not. Each channel is one more `search.messages` call per fetch (Slack allows about 20 a minute), and a private channel needs you to be a member.

To pull nothing from a channel (no mentions, replies, sent messages or alerts there), list it in Settings → Sources → Ignore channels, or `docket config set slackIgnoreChannels '["random"]'`. Ignore wins over alert.

To see every message in a channel, with or without a mention, list it in Settings → Sources → Watch channels, or `docket config set slackWatchChannels '["eng"]'`. Each new message there from someone other than you needs you, in Reply (state `channel`, or `mention` when it mentions you); your ✅ or your later reply in its thread takes it off, as for a mention. Each channel is one more `search.messages` call per fetch.

To see group mentions, list the channels where they matter in Settings → Sources → Group channels, or `docket config set slackGroupChannels '["backend"]'`; with the list empty, docket pulls no group mentions.

All four lists take channel names or ids (spaces around them are dropped) and store each channel as `{"id","name"}`. When you save, an id (`C…` or `G…`) is looked up by id (`conversations.info`) and, if Slack does not know it, as a name; a name is looked up in `conversations.list` (needs `channels:read`, and `groups:read` for private channels). An unknown channel, or a lookup that fails, is refused with Slack's reason; without a Slack key the list is stored as typed and looked up on the next fetch. Every Slack fetch reads each channel's current name by id (`conversations.info`), so a renamed channel keeps working and shows its new name. Settings shows each channel's name and id under the input.

The second group of scopes is optional: a scope the token lacks (or an endpoint the sealcall route does not allow) only leaves that detail out, ids stay ids, and the source shows an amber warning naming the missing scopes in the header and in Settings → Sources. Adding a scope to an installed app needs a reinstall, which issues a new token; store it again (`sealcall rotate slack` keeps the route). A rate limit or Slack error while checking a DM's sender holds that DM, and the cursor, for the next fetch; the warning names the failed call.

### Script sources

For a service docket has no built-in for, a small script of yours runs on its own timer:

```sh
docket config source add script pagerduty every 5m -- node examples/sources/pagerduty.mjs
docket config source run pagerduty
docket config source remove pagerduty
```

docket runs the program and its arguments with no shell, a 2 minute timeout and `DOCKET_SINCE` set to the start of its last good run, and reads one item JSON object per line from stdout (`source` defaults to the script's name). A non-zero exit or a bad line writes nothing and is the source error (with the last stderr line). Any source's error is also one alert row, `source <name> failing: <error>` (ref `docket:source/<name>`), on the ticket whose id the source's command names, else Unplaced; a later error updates or reopens that row and the next clean run closes it. Only the terminal sets the command docket runs: the API and the dashboard cannot. Settings → Sources turns a script source on or off, changes its interval, fetches it now or removes it (`docket config source set <name> [on true|false] [every 5m]` from the terminal), and its Add row shows the `docket config source add script` command to run in a terminal. To keep a script source's items on one ticket, add a `placement` rule with the source's name (`[{"ticket":"OPS-1","source":"pagerduty"}]`). `examples/sources/` has PagerDuty, incident.io and Cloudflare scripts to copy; each calls through sealcall when a route with its name exists, else reads its own Keychain item, so docket never sees their keys (written from the vendors' API docs, not run against live accounts). The `docket-source` skill writes one for a named service.

## Items from connectors

For everything else an agent reads each source (Slack, the tracker, mail, alerts) through the connector it already has, and writes what it found with `docket link add -`, one object per line on stdin:

```json
{"source":"github","kind":"review_request","url":"https://github.com/acme/web/pull/130","title":"ENG-7: cap exports","state":"open","needs_me":true}
{"source":"grafana","kind":"alert","ref":"alert-991","title":"API 5xx above 2%","needs_me":true}
```

| Key | |
|---|---|
| `source` | lowercase name, required |
| `kind` | `pr`, `issue`, `review_request`, `thread`, `message`, `mail`, `alert`, `doc`, `run` or `other`, required |
| `ref` | the item's identity; defaults to `url`, one of the two is required |
| `title`, `url`, `state`, `author` | optional; a missing key keeps the stored value |
| `ticket` | attach to this ticket; without it an id matching `ticketIdPattern` in the title or URL attaches it, else one in `context` |
| `context` | text searched for a ticket id after the title and URL, such as a PR's branch name and body; not stored (max 8000 chars) |
| `detail` | short facts shown after the state under the row, such as a PR's size and reviews (cut to 240 chars) |
| `body` | the full text behind a one-line title (a message, a description), markdown; its first line shows under the row and a click unfolds it (max 8000 chars) |
| `needs_me` | `true` when the item waits on you |
| `judge` | `true` when the source cannot tell whether the item needs you (with `needs_me` left out): the agent sync judges it against its ticket and sets `needs_me`. A reworded item is judged again |
| `handled` | why the item needs no one, such as `comment on someone else's issue` (max 120 chars): stored with `needs_me` false, it shows in its ticket's handled rows and `docket item show`. A later `needs_me: true` clears it. Docket marks some itself: an alert that arrives not needing you, an alert closed by a recovery message (`resolved`), and Linear comments on issues not assigned to you that do not mention you |
| `asked_at` | when the need arose, an ISO time: with `needs_me` true, an item closed before it opens again even when nothing else changed (a second review that asks for changes) |
| `avatar` | https URL of the author's picture, shown before the row's source line; the dashboard loads images only from GitHub, Slack and Gravatar hosts |

The batch is checked whole before anything is written. An unchanged item changes nothing. A new item on a ticket, an attach and a state change become `sync` events on the ticket. A state change or a new `needs_me` reopens a closed item.

## Setups

Docket's core doesn't depend on any one tool. Tickets, steps, drafts, waits and notes live in your local database, and sources only feed **items** into it. A different setup changes which sources you have, not how you work. There are three ways in:

1. **Built-in source:** GitHub (review requests and your PRs), Linear and Slack. These carry docket-specific logic, such as closing a review request once it's gone and writing tracker state onto tickets.
2. **Script source:** your script prints item lines on a timer. It can be on/off and have an interval, in Settings; a `placement` rule with its name puts its items on one ticket. Docket only stores what the script prints.
3. **Agent path:** Claude reads through a connector and writes items with `item_put`, only while a session runs.

One gap applies to every non-Linear tracker: **tracker sync is Linear-only.** Only the Linear built-in writes the tracker's state, priority and assignee onto the matching docket ticket; that's what the board and the `[TRACKER: ...]` warning read. A script source can only print items, so with another tracker the ticket's own fields are the only state docket has.

**Issue trackers**

| Setup | How it fits | Ticket id | Gap |
|---|---|---|---|
| GitHub Issues | The built-in GitHub source fetches PRs only, not issues. Add a script source using `gh search issues assignee:@me` (no key needed). | `#123` doesn't fit the default `[A-Z]+-\d+`. Use ids like `GH-123` or `web-123`, and set `ticketIdPattern` to match. | PRs attach to tickets by branch or body only if they use the same id form. No tracker sync. |
| Jira | Script source on the Jira REST search (`assignee = currentUser() AND updated > -1d`). Comments and mentions are a second query. | `ABC-123` fits the default pattern as-is. | No tracker sync, so Jira status doesn't show on the board. |
| Notion database | Script source querying the database (filter: assignee is me, edited since `DOCKET_SINCE`), or the agent path through the Notion connector. | Needs Notion's Unique ID property (for example `TASK-42`); without it there's no id to match PRs and threads. | No tracker sync; comments are a separate API call. |

**Monitoring stack**

All of these become script sources that print `kind: "alert"` and land in Alerts, or on one ticket by a `placement` rule.

| Tool | Feed | Note |
|---|---|---|
| Grafana alerting | Firing alerts API with a read-only token | Has resolved state. The script must print resolved alerts with `needs_me: false` so they leave the inbox. |
| Better Stack | Uptime incidents API (open incidents) | Same pattern as the bundled incident.io example. |
| PagerDuty / incident.io | Bundled examples | Untested against live accounts. |
| Slack alert channels | Built in (`slackAlertChannels`) | Easiest if alerts already post to Slack. No resolved state; your ✅ clears one. |

**What stays the same in every setup**

- The plate, steps, drafts and waits work the same, whatever the tracker.
- A wait closes on reply only through the Slack built-in. With Teams or Discord you'd close waits by hand or write a script for it.
- If a source has no API or token, the agent path through a connector still works, just not in the background.

What makes a setup work well is a **ticket id that appears in branch names, PR bodies and threads**. With that, items attach themselves. Without it, as with GitHub `#123` or a Notion database with no unique ID, you attach by hand.
