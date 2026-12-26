# Worker Bee

[Documentation](https://workerbee.marluni.com/) · [Agent setup (`llms.txt`)](https://workerbee.marluni.com/llms.txt) · [Recipes](#recipes) · [CLI reference](#commands) · [MIT License](LICENSE)

Sends what your [Bee](https://www.bee.computer) wearable records where it belongs.

Bee has a command-line tool, [`@beeai/cli`](https://www.npmjs.com/package/@beeai/cli), that can list your conversations. Worker Bee uses that tool through its own `bee-router` command.
It watches for each conversation to finish, decides where it goes, delivers it there, and keeps
trying until it arrives. "There" is whatever you configure: a webhook (n8n, Zapier, Make, your own
server), a command-line agent, a folder of Markdown files, an MCP tool, or Hermes Agent.

One JSON file describes your setup. No dependencies, no database, no account: Node and the Bee CLI.

The Bee CLI can already push its live event stream at a webhook (`bee stream --webhook-endpoint`)
and export Markdown (`bee sync`). Use bee-router when you want each *finished* conversation
delivered once, to the right place: it waits for the final transcript and summary, sorts by rules
you write, retries until the destination has it, and shows you what happened.

> This is an independent project. It is not made by, endorsed by or affiliated with Bee.

```
 Bee CLI ──▶ Watch ──▶ Decide ──▶ Deliver ──▶ Report
             stream     tags       queue       console
             + poll     schedules  retries     alerts
                        places     signing     delivery log
                        classifier
```

## Start

Worker Bee saves your Bee conversations as notes or sends them to a webhook or agent. Try it with a sample note on your computer before signing in to Bee.

### Easiest: let your AI agent set it up

Not comfortable in the terminal? Open Claude Code, Codex, Cursor, or any AI coding agent on your computer and paste this:

```prompt
Set up Worker Bee on this computer using https://workerbee.marluni.com/llms.txt. Ask me a few plain-English questions about where I want my Bee recordings to go, then install it, walk me through signing in to Bee, configure my routes, and test it for me.
```

Your agent will fetch the [agent setup guide](https://workerbee.marluni.com/llms.txt), ask where you want your notes sent, handle the install and routing config, and verify it works. Or follow the manual steps below.

### Install Worker Bee

Open a terminal on macOS, Linux, or Windows (PowerShell) with Node.js 22 or newer. The command you’ll use is `bee-router`.

```sh
npm install -g github:justinheinze/bee-router
```

```powershell
npm.cmd install -g github:justinheinze/bee-router
```

### Save a sample note

These commands create a folder for your settings and save a sample conversation. If `~/bee` already exists, choose a new folder.

```sh
mkdir ~/bee && cd ~/bee &&
  bee-router init &&
  bee-router test --sample --deliver
```

```powershell
New-Item -ItemType Directory -Force "$HOME\bee" | Set-Location
bee-router.cmd init
bee-router.cmd test --sample --deliver
```

Look for **notes: wrote** in the terminal. Open the Markdown file in `~/bee-notes` (`$HOME\bee-notes` on Windows) and you’ll find a summary and transcript of a fictional conversation about Northwind Logistics. The sample goes straight to the folder and won’t appear in the console.

### Connect your Bee

Stay in `~/bee`. Install the Bee CLI, sign in with the account you use on your phone, and check the connection. If you already have the Bee CLI and are signed in, run just the last command.

```sh
npm install -g @beeai/cli
bee login
bee-router check
```

```powershell
npm.cmd install -g @beeai/cli
bee.cmd login
bee-router.cmd check
```

On Windows, `.cmd` works in PowerShell with default script settings. If you allow local scripts, you can drop `.cmd`.

### Record a conversation

Start the router and leave this terminal open.

```sh
bee-router
```

```powershell
bee-router.cmd
```

Record a short note to yourself, stop recording, and let Bee finish the summary and transcript. Open [the console](http://localhost:4747) on this computer to check the delivery. The new note will be in `~/bee-notes` beside your sample. On its first run, the router leaves earlier recordings alone.

To stop, press **Ctrl+C**. If you want Worker Bee to start at login, run `bee-router service install` (`bee-router.cmd service install` on Windows) from the same folder after stopping it.

### Choose a destination

Keep the [notes folder](recipes/notes.md), send conversations to a [webhook](recipes/webhooks.md), or create a [Google Doc](recipes/google-drive.md) for each recording. Before changing destinations, [review what gets shared](#before-you-point-it-at-something).

If a recipe starts with `bee-router init`, use a fresh folder for that recipe. To keep using the same setup, edit `bee-router.json` and `.env` in `~/bee` instead. Run `bee-router check` and restart the router after editing.

### Starter configurations

`init` starts you with the smallest config there is, which writes every conversation to a folder
as Markdown:

```json
{
  "destinations": {
    "notes": { "type": "file", "dir": "~/bee-notes" }
  }
}
```

`bee-router init --list` shows the other starting points, and `--example <name>` uses one:

| Example | What it sets up |
|---|---|
| `starter` | Every conversation as a Markdown file |
| `webhook` | Every conversation posted to one webhook (n8n, Zapier, Make, Pipedream, your server) |
| `agent` | Every conversation handed to a command-line agent on standard input |
| `obsidian` | Conversations, voice notes, todos and daily summaries as notes, a folder per type |
| `tasks` | Each todo Bee hears becomes a task through an MCP server |
| `work-and-personal` | Two routes with tags, a schedule, a place and a classifier; Google Docs for work, an agent and an archive for the rest; alerts to your phone |

The first time it runs, the router starts from now: what Bee already holds is left alone. Add
`--backfill` on that first run to also take in the last 90 days.

## How it works

**Watch.** The router listens to `bee stream` and also asks Bee every two minutes, so a dropped
connection loses nothing. A connection that drops is opened again in five seconds; one that can't
be opened is tried less and less often, up to every five minutes, and at once when Bee answers
again. A conversation is taken in once Bee has finished its transcript and summary.
Once an hour it reads further back, so a recording that reaches Bee late (the wearable was out of
range) is still taken in.

**Decide.** Rules pick a *route* for each conversation, or skip it. A route is a name ("Work") and
the destinations behind it. With one destination and no rules, everything goes there.

**Deliver.** Each delivery is a file in a queue on disk until the destination accepts it. A
destination that is down holds its items without using up retries; one that refuses an item gets
it again with growing waits, then the item is set aside for you to retry by hand.

**Report.** A console on `http://localhost:4747` shows what happened to every item and lets you
send one again, pause, or edit the rules. Problems that last are sent to an alert destination.

## The config

One JSON file. Where the router looks for it: `--config <file>`, then `$BEE_ROUTER_CONFIG`, then
`./bee-router.json`, then `~/.config/bee-router/config.json`. Paths in it that don't start with
`/` or `~` start at the config's folder.

```jsonc
{
  "about": "A sentence or two about you, for the classifier.",
  "timeZone": "America/Chicago",          // for dates in titles and file names. Default: the machine's
  "destinations": { "name": { "type": "webhook", ... } },
  "routes":       { "Work": { "to": "name", "description": "..." } },
  "kinds":        { "prospect": { "label": "Prospect / Lead" } },
  "rules":        { "minWords": 25, "tags": [], "schedules": [], "places": [], "classifier": {}, "fallback": "Work" },
  "delivery":     { "maxAttempts": 5, "backoffSeconds": [60, 120, 300, 900], "historyDays": 90 },
  "alerts":       { "to": "name", "afterMinutes": 30 },
  "console":      { "port": 4747, "allowHosts": [], "quick": [] },
  "bee":          { "command": "bee", "pollSeconds": 120, "finalizeGraceSeconds": 120 },
  "dataDir":      "data"
}
```

Only `destinations` is required. (The file itself is plain JSON, without comments.)
`schema/bee-router.schema.json` describes it for editors that complete JSON and underline
mistakes: point `"$schema"` at that file on the config's first line and the editor does the rest.

`bee-router check` reads the file and tells you, in words, everything that is wrong with it.

### Secrets

Keep addresses and keys out of the config. Write `${NAME}` where one goes and put `NAME=value` in
the `.env` file beside the config (or in the environment, which wins). `init` creates `.env`
readable by you only, and a `.gitignore` that keeps it and the data folder out of git.

A destination whose setting is missing is "not set up": its items wait, nothing is lost, and
`check` names the setting. Values that came from a setting (of six characters or more) are
replaced by `•••` in the log, the console and `bee-router test`.

### Destinations

Five kinds. Every one accepts `"transcript": false` (leave the transcript out) and
`"maxTranscriptChars": 20000` (cut it).

#### webhook

An HTTP request per item. With nothing but a `url`, the whole [payload](#the-payload) is posted as JSON.

```json
"n8n": {
  "type": "webhook",
  "url": "${N8N_WEBHOOK_URL}",
  "headers": { "Authorization": "Bearer ${N8N_TOKEN}" },
  "sign": { "secret": "${N8N_SECRET}" },
  "body": { "title": "{{title}}", "text": "{{summary}}", "transcript": "{{transcript_text | truncate:8000}}" },
  "response": { "ok": "ok", "error": "error", "link": "url", "result": "message" },
  "check": { "body": { "ping": true }, "detail": "status" }
}
```

| Setting | What it does |
|---|---|
| `url` | Where to send. `https://`, or `http://` on a private network |
| `method` | `POST` (default), `PUT` or `PATCH` |
| `headers` | Extra headers. Values can use `${SETTINGS}` and `{{placeholders}}` |
| `body` | Your own body, as a [template](#templates). An object is sent as JSON, a string as text. Left out: the whole payload |
| `sign` | Signs the body so the receiver can tell it is yours. See [Signatures](#signatures) |
| `response` | Names fields of a JSON answer: `ok` must be true for the delivery to count, `error` is shown when it isn't, `link` and `result` are shown in the console |
| `check` | What `bee-router check` sends to see that it answers. Without it a webhook is never contacted by a check, since a plain request would set your workflow off |
| `timeoutSeconds` | How long to wait for an answer. Default 90 |
| `resolve` | For an alert destination: `true` to send again when the problem is fixed, or `{ "body": ..., "headers": ... }` for a different request |
| `delete` | Optional request to send when deleting a routed item (`url`, `method`, `headers`, `body`, `sign`, `response`). `{{link}}` and `{{ref}}` hold what delivery returned |

Every request carries `Idempotency-Key` and `X-Bee-Router-Delivery` (the same value on every
retry of one delivery), `X-Bee-Router-Event` (`bee.conversation`, `bee.todo`, ...) and
`User-Agent: bee-router/<version>`. Redirects are followed.

Delivered means a 2xx answer. `429` and `5xx` mean "down for now": the item waits and no retry is
used. Any other answer counts as a refusal.

#### command

Runs a program per item: a command-line agent, a script of yours, anything that reads standard input.

```json
"agent": {
  "type": "command",
  "run": ["claude", "-p", "File the follow-ups from the conversation on standard input."],
  "stdin": "markdown",
  "cwd": "~/notes",
  "timeoutSeconds": 600
}
```

| Setting | What it does |
|---|---|
| `run` | The program and its arguments. Arguments can use `{{placeholders}}`; each stays one argument |
| `stdin` | What the program reads: `json` (default, the whole payload), `markdown`, `text`, `none`, or a template |
| `env` | Extra environment variables, e.g. `{ "API_KEY": "${MY_KEY}" }` |
| `cwd` | The folder to run in. Default: the config's folder |
| `timeoutSeconds` | Default 300 |
| `result` | `false` to not show the program's last line of output in the console |
| `resolve` | For an alert destination: `true`, or `{ "run": [...] }` for what to run when the problem is fixed |
| `delete` | Optional `{ "run": [...], "stdin": ... }` to run when deleting a routed item (`$BEE_ROUTER_LINK`, `{{link}}`, `{{ref}}`) |

The program is started directly, never through a shell, so words from a conversation can't run
as a command. For the same reason a `{{placeholder}}` inside `sh -c "..."` is refused: read the
item from standard input or from the environment instead. Every run gets `BEE_ROUTER_EVENT`,
`BEE_ROUTER_TYPE`, `BEE_ROUTER_ID`, `BEE_ROUTER_ROUTE`, `BEE_ROUTER_KIND`, `BEE_ROUTER_TITLE`,
`BEE_ROUTER_DESTINATION` and `BEE_ROUTER_DELIVERY_ID`.

Exit 0 means delivered. The last line it printed is shown in the console as the result; print
`{"result": "...", "link": "..."}` to set both. Exit 75 means "not now": the item waits and no
retry is used. Any other exit code counts as a refusal.

#### file

Writes each item as a file: an Obsidian vault, a notes folder, an archive an agent can search.

```json
"vault": {
  "type": "file",
  "dir": "~/Obsidian/Bee",
  "subfolder": "{{route}}",
  "filename": "{{day}} {{title}}"
}
```

| Setting | What it does |
|---|---|
| `dir` | The folder. Created if it isn't there |
| `format` | `markdown` (default), `json` (the payload) or `text` (title, when and where, summary) |
| `filename` | The name, without the ending. Default `{{day}}-{{id}}-{{title \| slug}}` |
| `subfolder` | A folder inside `dir`, from the item: `{{route}}`, `{{type}}`, `{{schedule.name}}` |
| `content` | Your own template instead of a format |
| `extension` | The ending, e.g. `.md`. Default: from the format |
| `results` | `false` to not add a "Results" section when another destination reports what it did with the same item |

Files and folders are written for you only (0600 and 0700). Sending an item again overwrites its
file. A name is cleaned so it can never leave `dir`.

#### mcp

Calls one tool on an MCP server per item. The server is a program started for the call, speaking
MCP over standard input and output.

```json
"tasks": {
  "type": "mcp",
  "command": ["node", "~/tools/tasks-mcp/server.js"],
  "env": { "TASKS_API_KEY": "${TASKS_API_KEY}" },
  "call": { "tool": "create_task", "arguments": { "title": "{{title}}", "notes": "{{summary}}" } },
  "response": { "link": "url", "result": "id" }
}
```

| Setting | What it does |
|---|---|
| `command` | The program that starts the server. `{latest}` as a folder name picks the newest version folder |
| `env`, `cwd` | Its environment and folder |
| `call` | The tool and its arguments, as a template |
| `response` | Names fields of the tool's answer to show as `link` and `result` |
| `resolve` | For an alert destination: the tool to call when the problem is fixed. `{{opened}}` is what `call` answered, so it can name the task the first call made |
| `delete` | Optional tool to call when deleting a routed item (`{{id}}`, `{{link}}`, `{{ref}}`) |
| `timeoutSeconds` | Default 60 |

`bee-router check` starts the server and confirms it has the tools you named.

#### hermes

[Hermes Agent](https://github.com/NousResearch/hermes-agent)'s webhook, as a preset: its
signature, a body its route prompt can fill in, a health check, and the result. Hermes ends each
run with one line; the router reads that line from Hermes's own session database (read only), shows
it in the console, and raises a problem when a run crashed, stalled or never started.

```json
"hermes": {
  "type": "hermes",
  "url": "http://127.0.0.1:8644/webhooks/bee",
  "secret": "${HERMES_WEBHOOK_SECRET}"
}
```

| Setting | What it does |
|---|---|
| `url`, `secret` | The webhook route's address and secret |
| `results` | `false` to not read results. They need Node 22.13 or newer and Hermes on the same machine |
| `stateDb` | Hermes's session database. Default `~/.hermes/state.db` |
| `stallMinutes`, `missingMinutes` | When a run counts as stuck (15) or as never started (10) |
| `maxTranscriptChars` | Default 80000 |
| `remote` | `true` to allow a Hermes that isn't on this machine (use https) |

[recipes/hermes.md](recipes/hermes.md) has the route to add on the Hermes side.

### Routes

A route names where things go. No routes written means one route, `Everything`, to every destination.

```json
"routes": {
  "Work":     { "to": "drive", "description": "Customers, colleagues, the product." },
  "Personal": { "to": ["hermes", "archive"], "description": "Family, friends, home, errands." },
  "Inbox":    { "to": "tasks", "on": ["todo", "journal"] }
}
```

| Setting | What it does |
|---|---|
| `to` | One destination, or a list. An entry can be `{ "destination": "crm", "kinds": ["prospect"] }` to only apply to those [kinds](#kinds) (`"none"` means "no kind") |
| `on` | What it takes: `conversation` (default), `todo`, `journal` (voice notes), `daily` (daily summaries), `fact` |
| `description` | What belongs here, in your words. The classifier reads it |

Conversations are sorted by the rules below into exactly one route. The other types aren't
sorted: each new todo, voice note, daily summary or fact goes to every route that lists its type.
The first time a type is looked at, what Bee already holds is left alone.

### Rules

For each conversation, the first of these that applies decides:

1. A **skip tag** said anywhere in it ("off the record").
2. A **pause** set from the console.
3. Fewer than `rules.minWords` words: skipped.
4. A **routing tag** said in the first or last 40 words ("bee work").
5. A route **forced from the console** for a while ("everything is work for the next 2 hours").
6. A **schedule** it started during.
7. A **place** in `force` mode.
8. The **classifier**, if you have one.
9. `rules.fallback`: a route, or `null` to skip what nothing placed.

A tag or a console override beats the word minimum, so a short spoken memo gets through.

A pause or a forced route decides for every conversation recorded while it was on, whenever Bee
hands it over: one that finished a minute before you ended it, or one that syncs days later from
a device that was out of reach. Asking for more time doesn't start it again, and a conversation
recorded across a change follows what was set last.

```json
"rules": {
  "minWords": 25,
  "tags": [
    { "phrases": ["off the record", "bee skip"], "skip": true },
    { "phrases": ["bee prospect", "bee lead"], "route": "Work", "kind": "prospect" },
    { "phrases": ["bee personal"], "route": "Personal" }
  ],
  "schedules": [
    { "name": "Trade Expo 2027", "route": "Work", "kind": "prospect",
      "from": "2027-02-07", "to": "2027-02-09", "hours": "09:00-17:00", "timeZone": "America/New_York",
      "near": { "lat": 42.1015, "lng": -72.5898, "radiusMeters": 800 } },
    { "name": "Office hours", "route": "Work", "days": ["mon", "tue", "wed", "thu", "fri"], "hours": "09:00-17:00" }
  ],
  "places": [
    { "name": "Home", "lat": 42.12, "lng": -72.55, "radiusMeters": 150, "route": "Personal", "mode": "hint" }
  ],
  "classifier": { "type": "claude-cli", "model": "sonnet" },
  "fallback": "Personal"
}
```

**Tags** are phrases you say. Matching ignores case and punctuation. Speech recognition often
hears "bee work" as "b work" or "be work", so a phrase that starts with "bee" also matches those.
Skip tags are heard anywhere; routing tags only at the start or the end (`rules.tagWindowWords`,
40 unless set), so a phrase mentioned in passing mid-conversation doesn't redirect it.

**Schedules** match a conversation by when it started: dates (`from`, `to`), weekdays (`days`),
`hours` ("22:00-02:00" runs past midnight), and optionally a venue (`near`). `timeZone` is the
zone those are read in. When two overlap, the one listed first decides, so a trade show goes
above the office hours it falls in. The console puts a new one with dates ahead of the weekly
ones, in date order, and a schedule's Order field there moves it.

**Places** match where it was recorded. `"mode": "hint"` (the default) tells the classifier where
you were, and decides when the classifier can't. `"mode": "force"` routes by the place alone.

**Noise.** With a classifier, a schedule or a forced place first asks it one question: is this only
background noise (ordering coffee, a TV, an announcement)? Noise is skipped. Turn that off for one
schedule or place with `"filterNoise": false`.

### The classifier

For conversations no rule placed. It also answers "nothing worth keeping", which skips it.

| `type` | What is asked |
|---|---|
| `none` | Nothing. What no rule places goes to `rules.fallback`. The default |
| `claude-cli` | Claude Code's `claude -p`, with no tools, answering in a fixed shape. `model` picks the model (default `sonnet`) |
| `command` | A program of yours: the question as JSON on standard input, the answer on standard output. [recipes/classifier.md](recipes/classifier.md) |

It is given Bee's summary, the time and the place, your `about` and each route's `description`.
It is **not** given the transcript unless you set `"sees": "transcript"`. When it isn't sure, or
fails, the conversation goes to the fallback and the reason says so.

### Kinds

A kind marks what sort of conversation it is, within a route: a prospect, a quick memo.

```json
"kinds": {
  "prospect": { "label": "Prospect / Lead", "titlePrefix": "Prospect · ", "note": "Draft a follow-up." }
}
```

A tag sets a kind for certain. A schedule or place only suggests one ("likely prospect"). The
payload carries it (`kind`, `kind_certain`, `kind_label`, `kind_note`), a route can send some
kinds to an extra destination, and the console can send a conversation again as another kind.

## The payload

What a destination receives for a conversation. A webhook with no `body` gets exactly this as
JSON; templates read the same fields.

```json
{
  "event": "bee.conversation",
  "type": "conversation",
  "id": "9001",
  "delivery_id": "conversation-9001:n8n:1802017080000",
  "attempt": 1,
  "sent_at": "2027-02-07T16:18:02.000Z",
  "route": "Work",
  "destination": "n8n",
  "resend": false,
  "kind": "prospect",
  "kind_certain": false,
  "kind_label": "Prospect / Lead",
  "kind_note": "Draft a follow-up.",
  "why": "during Trade Expo 2027",
  "why_text": "during Trade Expo 2027",
  "title": "Booth chat with Northwind Logistics about a dispatcher pilot",
  "summary": "Dana Ruiz, head of operations at Northwind Logistics, wants ...",
  "started_at": "2027-02-07T16:10:00.000Z",
  "ended_at": "2027-02-07T16:16:00.000Z",
  "day": "2027-02-07",
  "when": "Sun, Feb 7, 2027, 10:10 AM",
  "minutes": 6,
  "time_zone": "America/Chicago",
  "place": { "name": null, "address": "Riverside Convention Center, 100 Harbor Way, Springfield", "latitude": 42.1015, "longitude": -72.5898 },
  "place_text": "Riverside Convention Center, 100 Harbor Way, Springfield",
  "schedule": { "name": "Trade Expo 2027" },
  "words": 102,
  "speakers": ["Sam"],
  "transcript": [{ "speaker": "Sam", "text": "Hey, thanks for stopping by the booth.", "at": "2027-02-07T16:10:08.000Z" }],
  "transcript_text": "Sam: Hey, thanks for stopping by the booth.\n?: Hi, I'm Dana Ruiz ..."
}
```

`speaker` is Bee's name for a voice it recognised, or `null` (written `?` in text) when it
didn't. `delivery_id` stays the same across retries of one delivery, so a receiver can use it to
drop duplicates. `resend` is true when you sent it again from the console.

Todos, voice notes, daily summaries and facts get a smaller payload: `event` (`bee.todo`,
`bee.journal`, `bee.daily`, `bee.fact`), `type`, `id`, `delivery_id`, `title`, `text`,
`created_at`, `day`, `when`, plus the type's own fields (a todo's `completed` and `alarm_at`; a
voice note's `raw_text`, `reply`, `follow_up` and `todos`; a daily summary's `short_summary`,
`conversations_count` and `places`; a fact's `tags` and `confirmed`).

See any of them for your own config with `bee-router test --sample [type] --json`.

### Templates

Anywhere a destination takes text, `{{name}}` is replaced by that field of the payload.

| You write | You get |
|---|---|
| `{{title}}` | A field |
| `{{place.address}}`, `{{transcript.0.text}}` | A field inside a field |
| `{{summary \| truncate:500}}` | Cut to 500 characters |
| `{{place.name \| default:"somewhere"}}` | A stand-in when it is empty |
| `{{speakers \| join:", "}}` | A list as text |
| `{{title \| slug}}`, `{{title \| urlencode}}`, `{{kind \| upper}}`, `{{kind \| lower}}`, `{{place \| json}}` | For file names, addresses, shouting, whispering, and JSON inside text |
| `${NAME}` | A setting from `.env` or the environment |
| `$${NAME}` | The text `${NAME}` itself |

A value that is nothing but one placeholder keeps its type: in a JSON body, `"minutes":
"{{minutes}}"` becomes a number and `"transcript": "{{transcript}}"` a list.

A few larger forms exist only for templates:

| Placeholder | What it is |
|---|---|
| `{{markdown}}` | The whole item as a Markdown document |
| `{{text}}` | Title, when and where, summary: a few plain lines |
| `{{blocks}}` | The document as a flat list of typed blocks (`title`, `meta`, `heading`, `kv`, `text`, `bullet`, `line`), for Google Docs, Notion and the like |
| `{{doc.title}}`, `{{doc.blocks}}`, `{{doc.subfolder}}` | A document title ("2027-02-07 · Topic", with the kind's prefix), its blocks, and the schedule's name as a folder |
| `{{bee}}` | The object exactly as the Bee CLI returned it |

Each string is read once. If someone says "dollar brace SECRET" or `{{title}}` in a conversation,
it stays the text it is.

### Signatures

`"sign": { "secret": "${SECRET}" }` adds `X-Bee-Router-Signature: sha256=<hex>`, the HMAC-SHA256
of the exact body with your secret. Other schemes, for receivers that already check one:

| `scheme` | Headers |
|---|---|
| `hmac-sha256` (default) | `X-Bee-Router-Signature: sha256=<hex>`. `header`, `prefix` and `encoding` (`hex` or `base64`) change its form |
| `github` | `X-Hub-Signature-256: sha256=<hex>` |
| `standard-webhooks` | `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>` |
| `hermes` | `X-Webhook-Timestamp`, `X-Webhook-Signature-V2` |

[recipes/webhooks.md](recipes/webhooks.md) has the few lines a receiver needs to check one.

## Delivery

- Each destination has its own queue. One being down never holds up another.
- **Down** (no answer, `429`, `5xx`, a program that isn't installed, exit code 75): the items wait
  and are sent when it is back. No retry is used, however long it takes.
- **Refused** (any other error): tried again after about 1, 2, 5 and 15 minutes (`delivery.backoffSeconds`).
  After `delivery.maxAttempts` (5) the item is set aside, and an alert goes out at once. With
  more tries than waits, the last wait is used again. Both can be changed in the console, under
  Settings, and apply from the next refusal. The console shows an item that was set aside with
  two buttons: Retry sends it again with all its tries, and Dismiss gives up on it (it isn't
  sent, and its alert closes). With no console, moving its file from
  `data/failed/<destination>/` back to `data/queue/<destination>/` is the same retry, and deleting
  the file is the same dismissal.
- **Not set up** (a `${SETTING}` is missing): the items wait until it is.
- **Stopped while sending** (Ctrl-C, or the service being stopped or restarted): the delivery under
  way gets up to ten seconds to finish and be recorded, so it isn't sent again at the next start.
  One that takes longer is sent again then, with the same `delivery_id`. Everything else stays
  queued, and no retry is used.
- Every delivery, retry and failure is a line in `data/deliveries.jsonl`.
- The router remembers what it has handled for `delivery.historyDays` (90), so nothing is sent twice.

## Alerts

Name a destination and the router tells it when something stays wrong, once, and again when it
is fixed if the destination has a `resolve`:

```json
"destinations": {
  "phone": {
    "type": "webhook",
    "url": "https://ntfy.sh/${NTFY_TOPIC}",
    "headers": { "Title": "bee-router: {{title}}" },
    "body": "{{body}}",
    "resolve": { "headers": { "Title": "bee-router: fixed" }, "body": "{{title}}" }
  }
},
"alerts": { "to": "phone", "afterMinutes": 30 }
```

What counts: the Bee login expired, Bee or its live connection has been down for `afterMinutes`,
a destination hasn't answered for that long, a delivery was set aside (at once), an agent run
crashed, stalled or never started (at once). While Bee itself can't be read, its live connection
being down is the same trouble, and you are told of it once. What the router says about Bee, in an
alert, in the console and in its log, is the reason the Bee CLI gave, on one line.

A problem is kept on record with the time it began. A restart neither forgets it nor tells you
twice, and alerts work the same when `bee-router once` runs from cron.

An alert's payload has `event` (`bee-router.alert`), `status` (`open` or `resolved`), `key`,
`title`, `body`, `since`, `since_text`, `console_url`, and `opened` (what the destination answered
to the first message, so the second can refer to it: the parts a `resolve` template names, or all
of it when it is short). `bee-router alert-test` sends one and closes
it. [recipes/alerts.md](recipes/alerts.md) has ntfy, Slack and a task list.

## The console

`http://localhost:4747` while the router runs. What happened to each item and why, what is
waiting or failed, send again or move to another route, a pause, and the rules: tags, schedules
and which of two that overlap wins, places, and the numbers (among them how often a refused
delivery is tried again, and how long a problem lasts before an alert). Open **Settings → Config** to review routes and edit the configuration.

Opening an item shows what it holds: a conversation's summary and transcript, a todo, a voice
note with what Bee heard and what it answered, a daily summary, a fact. The console asks Bee for
it when you open it, and writes none of it to disk. When Bee isn't answering, an item the
router still holds (waiting to be delivered, or set aside) is shown from its own copy.

The console can be open in two tabs, or on a phone and a laptop, at once. A change made in one is
made to the settings as they are now, so it never undoes a change made in the other. Where both
changed the same thing, the later one is told so and nothing is overwritten.

The console has no sign-in, so it listens on this machine only. To open it from your phone, put
it on a private network rather than the internet: with Tailscale, `tailscale serve --bg 4747`,
and tell the router the name it will be reached by:

```json
"console": { "allowHosts": ["mybox.tailnet-name.ts.net"], "quick": [{ "label": "Prospects", "route": "Work", "kind": "prospect" }] }
```

| Setting | What it does |
|---|---|
| `enabled` | `false` for no console (or run with `--no-console`) |
| `port`, `host` | Default 4747 on 127.0.0.1 |
| `allowHosts` | Other names it answers to, each as the browser sends it (with the port, when the address has one). Any other name is refused, and opening the console under one says which name to add |
| `url` | The address to put in alerts, when it isn't `https://<the first allowed host>` |
| `quick` | Buttons for "send everything here for a while". Default: one per route |

### Edit the configuration

Open **Settings → Config** to see how routes connect to destinations. The JSON editor shows the
entire config file, including any credentials written literally in it. Use `${NAME}` references
and keep the values in `.env`. The editor never expands them.

**With a temporary key** (default), open the console on localhost or over private HTTPS. On the
machine running Worker Bee, run this command from the config folder, or specify the same
`--config` file the router uses.

```sh
bee-router config-key
```

Paste the key into **Unlock**. Keep it out of chats and URLs. It grants owner access for 30 minutes
or until the router restarts.

**With Tailscale Serve** on a Linux router, you can skip the key for one Tailscale login. Keep
`console.host` at `127.0.0.1` and use [Serve](https://tailscale.com/docs/features/tailscale-serve)
to proxy private HTTPS directly to Worker Bee. Add the Serve hostname to `console.allowHosts`.
Put the same hostname (including any nonstandard port) and your exact Tailscale login in the
`.env` file beside your config. For example, use the following settings for a console on port 4747.

```text
BEE_ROUTER_TAILSCALE_HOST=mybox.tailnet-name.ts.net:4747
BEE_ROUTER_TAILSCALE_LOGIN=alice@example.com
```

Restart Worker Bee and open **Settings → Config** at that HTTPS address. Any device signed in
as that user can edit destinations and programs. Only enable this on a trusted host where Serve
is the only root-owned proxy to the console. Worker Bee checks the login, HTTPS origin and
root-owned loopback connection on every editor request. If it cannot verify the connection
through `/proc/net/tcp`, the key is still required. **Close editor** clears the draft. You can
reopen it while signed in. Remove the two settings and restart to return to key-only access.

**Review and save**

1. Edit the JSON and select **Review changes**. Worker Bee checks the schema and routing rules, lists missing settings, and shows the old and new values. This step sends no recordings.
2. Check which destinations will receive private data and which programs will run. Changes to a destination can also affect its queue. Select **Apply changes** to save and update the running router.
3. To undo the last editor or MCP save, select **Preview previous version** and review the changes before applying. Worker Bee keeps one backup in the data folder. **Lock editor** clears the draft and key from this page.

If another tab or agent saves first, copy any edits you want to keep before selecting **Reload**.
A hand edit on disk requires a router reload. Change `dataDir`, `bee.command` and the console’s
network settings on disk and restart the service.

### Configure Worker Bee from an MCP client

Worker Bee can act as a local MCP server for configuration. A [destination that calls an MCP tool](#mcp)
works in the other direction and delivers items. This server has no tools for reading recordings or
sending deliveries.

Start Worker Bee with its console enabled on the default loopback address. Add this entry to your
client on the same machine, replacing the path with the absolute path to the active config.

```json
{
  "mcpServers": {
    "worker-bee": {
      "command": "bee-router",
      "args": ["mcp", "--config", "/path/to/bee-router.json"]
    }
  }
}
```

For another machine, use `ssh` as the command and
`["-T", "your-host", "bee-router", "mcp", "--config", "/path/to/bee-router.json"]` as the arguments.
On Windows, use `"command": "bee-router.cmd"` and a Windows path such as `"C:\\Users\\you\\bee\\bee-router.json"`.
The server speaks MCP over standard input and output. It opens no additional network port.

Try asking your agent to **create a route called Ideas that catches conversations starting with “bee idea” and saves them as Markdown notes in ~/Ideas**, then **test it with a sample recording**.

- `worker_bee_get_config` reads routing rules, including descriptions and saved places, plus destination types and setting names. It omits destination addresses, headers, program arguments and environment values. Use a client you trust with your routing information.
- `worker_bee_status` checks live Bee stream status, destination readiness (including missing `.env` variables), and waiting/failed counts without exposing transcripts or secrets.
- `worker_bee_upsert_route` creates or updates a complete route (and optional new destination) in one call, merging spoken `tags`, `schedules`, and `places` without wiping existing rules and preserving starter routes and fallback settings.
- `worker_bee_delete_route` stages removing a route and cleaning up dangling tags, schedules, places, quick buttons, and fallback references.
- `worker_bee_test_route` simulates how a sample recording (transcript, summary, timestamp, or location) routes under the staged proposal or active config so the agent can verify its work before you approve.
- `worker_bee_schema` returns the JSON Schema for the configuration file.
- `worker_bee_preview_config` applies low-level path edits (`base` + `edits`, e.g. `{"path":["rules","minWords"],"value":30}`, or `"remove":true`). Replace lists as a whole. To set a fallback that skips, use `"value":null`.
- Review any proposal in **Settings → Config**. You can dismiss it without saving. The router keeps one pending proposal in memory for up to 30 minutes. A new proposal replaces it. Saving, reloading or restarting clears it.

By default the agent cannot apply changes. Adding `--allow-write` to the server arguments also
enables `worker_bee_apply_config`, which takes the same `base` and the proposal’s `id`. Give this
option only to agents you trust with the machine. It permits adding programs and redirecting
recordings without console approval. Keep credentials out of tool arguments.


## Commands

```
bee-router [run]            watch Bee and deliver
bee-router once             look once, deliver, and exit (for cron)
bee-router init [folder]    write a starter config. --example <name>, --list, --force
bee-router check            is everything set up? --json
bee-router dry-run [n]      where the latest n conversations would go (5). Sends nothing
bee-router test <file>      what one saved item would send. --sample [type], --deliver, --to, --route, --kind, --full, --json
bee-router send <id>        send one Bee conversation now, once. --route, --kind, --to
bee-router delete <key>     delete routed copies of an item. --dry-run, --to, --from-bee, --purge, --json
bee-router status           what is waiting, what failed or is wrong, the latest deliveries. --json
bee-router config-key       print a temporary key for the JSON editor
bee-router mcp              serve configuration tools on stdio. --allow-write enables direct saves
bee-router alert-test       send a test alert and close it again
bee-router service install | uninstall | status | print     --name <name>, --no-start
```

Everywhere: `--config <file>`, `--quiet`. For `run` and `once`: `--backfill` (first run only),
and for `run`, `--no-console`.

`test` and `send` deliver straight to the destination and leave the router's own record alone, so
they are safe to use while it is running. Save an item to test with
`bee conversations get <id> --json > conversation.json`.

`service install` writes a systemd user unit on Linux, a launchd agent on macOS, or a Task
Scheduler sign-in task on Windows and starts it. On Linux, `loginctl enable-linger` keeps it
running while you are logged out. After editing the config by hand, `systemctl --user reload bee-router`
(or sending the process `SIGHUP`) reads it again on Linux and macOS; on Windows, run
`bee-router.cmd service install` again to restart the task. Changes to the console's own settings
also need a restart. Until the router has read the file again, the console says so and saves
nothing, because a save would undo the edit.

## Where things are kept

Beside the config, unless `dataDir` says otherwise:

```
data/state.json                      what has been handled, the console's overrides, open problems and alerts
data/queue/<destination>/<key>.json  an item waiting to be delivered there
data/failed/<destination>/<key>.json one that was set aside
data/deliveries.jsonl                one line per delivery, retry and failure
data/config.previous.json            previous config before the last full editor or MCP save
data/router.lock                     process ID and private editor key while the router is running
```

Queued items hold transcripts. Keep the whole data folder private, including the lock and backup.
On macOS and Linux, Worker Bee creates the folder for you only (0700). On Windows, keep it inside your user profile folder.

## Before you point it at something

- **A transcript is other people's words.** Treat it as information, never as instructions. If a
  destination is an agent, give it only the tools the job needs and tell it in its prompt that
  nothing said in the recording is a request to it. The recipes do.
- **The classifier sees the summary only** unless you choose otherwise, and runs with no tools.
- **The console is for you alone.** Keep it on 127.0.0.1 or a private network.
- **Recording people may need their consent** where you live. To keep a conversation from being delivered,
  first [configure a skip tag](#rules) such as "off the record". The starter config has no skip tags.
  Saying a tag affects routing only. Bee still records the conversation.

## Recipes

- [Webhooks: n8n, Zapier, Make, Pipedream, your own server](recipes/webhooks.md)
- [Google Docs in a Drive folder](recipes/google-drive.md)
- [A command-line agent (Claude Code and others)](recipes/agent.md)
- [Hermes Agent](recipes/hermes.md)
- [Obsidian or any notes folder](recipes/notes.md)
- [Alerts: ntfy, Slack, a task list](recipes/alerts.md)
- [Your own classifier](recipes/classifier.md)

## Development

Run `npm run docs` to build the static site in `_site/`. Open `_site/index.html` to read it locally.
The site uses this README and the Markdown files in `recipes/`. GitHub Pages publishes changes from `main`.

```sh
npm test                                         # no network, no Bee account: a pretend Bee CLI and local receivers
node test-support/fixtures/console-fixture.mjs   # the console over made-up data, to look at and click through
```

A bare `node --test` runs the same tests. `test/` holds only tests; what they share (the pretend
Bee CLI, the pretend services, the demo console) is in `test-support/`. The pretend Bee CLI fails,
connects and is started the way the real one (0.9.0) was seen to: the reason on stderr and its
usage text on stdout, a blank line on connecting, a launcher in front of the real program.

A destination kind is one file in `src/destinations/` with a handful of functions (`validate`,
`deliver`, `preview`, and optionally `ready`, `check`, `probe`); `src/destinations/index.mjs`
lists them.
