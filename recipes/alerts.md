# Alerts

The router runs unattended, so it has to be able to tell you when it needs you. Name a
destination for alerts and it gets one message when a problem starts and, if you ask, one when
the problem is fixed.

```json
"alerts": { "to": "phone", "afterMinutes": 30 }
```

`to` is the name of one of your destinations, or a list of them: a webhook, a command or an MCP
tool. Give alerts a destination of their own, because they need a different message than a
conversation does.

## What you hear about

| Problem | When |
|---|---|
| Bee isn't answering, or its login has expired | after `afterMinutes` |
| The live connection to Bee is down, while Bee itself answers | after `afterMinutes` |
| A destination isn't answering, with items waiting for it | after `afterMinutes` |
| Items are waiting for a destination that is no longer in the config | after `afterMinutes` |
| An item failed for good (five tries, unless you changed `delivery.maxAttempts`) | at once |
| A destination accepted an item and then didn't finish with it (a [Hermes](hermes.md) run that crashed or never started) | at once |

A blip that clears by itself within `afterMinutes` never reaches you. Each problem is sent once.
While Bee isn't answering or its login has expired, the live connection is down for the same
reason, so you hear of the one and not of both.
Every problem shows in the console straight away, whether or not it has been sent, and
`bee-router status` lists them.

The router keeps each problem on record with the time it began. So restarting it doesn't start
the half hour over or send a second alert, and all of this works the same when you run
`bee-router once` from cron in place of keeping `bee-router run` going (there is no live
connection to watch then, so that one row doesn't apply).

A destination that isn't set up yet (a `${SETTING}` is missing) is not a problem: its items wait,
and the console and `bee-router check` say what is missing.

## What an alert carries

| Placeholder | Example |
|---|---|
| `{{title}}` | `hermes isn't answering` |
| `{{body}}` | A few sentences: what is wrong, what happens meanwhile, what to do |
| `{{status}}` | `open`, or `resolved` when it is fixed |
| `{{key}}` | `dest:hermes`. The same for the open and the resolved message |
| `{{since}}`, `{{since_text}}` | When it started: a timestamp, and "Feb 7, 2027, 10:10 AM" |
| `{{console_url}}` | Your console's address, if you set `console.url` |
| `{{text}}`, `{{markdown}}` | Title and body together |
| `{{opened}}` | In the resolved message: what this destination answered to the open one |

With no template, a webhook gets all of it as JSON, with `"event": "bee-router.alert"`.

## Hearing that it's fixed

A destination hears about a fix only if it says so with `resolve`:

- `"resolve": true` (a webhook or a command) sends the same request again, now with `status`
  `resolved`.
- `"resolve": { ... }` sends what you write there in its place: another `body` and other
  `headers` for a webhook, another `run` for a command, another `tool` for MCP.

## A phone notification with ntfy

[ntfy](https://ntfy.sh) turns a web request into a push notification. Pick a topic name nobody
could guess (it is the only thing protecting the topic), subscribe to it in the ntfy app, and
put it in `.env` as `NTFY_TOPIC`.

```json
"phone": {
  "type": "webhook",
  "url": "https://ntfy.sh/${NTFY_TOPIC}",
  "headers": { "Title": "bee-router: {{title}}", "Tags": "warning" },
  "body": "{{body}}",
  "resolve": {
    "headers": { "Title": "bee-router: fixed", "Tags": "white_check_mark" },
    "body": "{{title}}"
  }
}
```

The body of an alert names a conversation's title when one failed. If that shouldn't pass
through someone else's server, run ntfy yourself or send only `"body": "Open the console"`.

The **A notification on your phone** preset writes a destination like this one and points your
alerts at it. In the console, it is under **Destinations → Add a destination**. In a terminal:

```sh
bee-router destination add phone --preset phone
bee-router alert-test
```

You are asked for the topic, and it is kept in `.env` as `PHONE_TOPIC`. The second command sends a
test alert, then closes it.

## Slack or Discord

Both take a JSON message at an incoming-webhook address. Keep the address in `.env`.

```json
"slack": {
  "type": "webhook",
  "url": "${SLACK_WEBHOOK_URL}",
  "body": { "text": "*bee-router: {{title}}*\n{{body}}" },
  "resolve": { "body": { "text": "bee-router, fixed: {{title}}" } }
}
```

For Discord, the field is `content` where Slack has `text`.

The **A Slack or Discord channel** preset writes either one:

```sh
bee-router destination add slack --preset chat
bee-router destination add discord --preset chat --set app=discord
```

You are asked for the incoming-webhook address, and it is kept in `.env` as `SLACK_WEBHOOK_URL` or
`DISCORD_WEBHOOK_URL`.

## A task in your task list

With an [MCP](../README.md#mcp) destination, a problem becomes a task, and the task is closed
when the problem is fixed. `{{opened}}` is what the first call answered, so the second call can
name the task the first one made.

```json
"tasks": {
  "type": "mcp",
  "command": ["node", "~/tools/tasks-mcp/server.js"],
  "call": {
    "tool": "create_task",
    "arguments": { "title": "bee-router: {{title}}", "notes": "{{body}}" }
  },
  "response": { "result": "id" },
  "resolve": {
    "tool": "complete_task",
    "arguments": { "id": "{{opened.id}}" }
  }
}
```

A server that answers with a list of what it made is read the same way: `{{opened.items.0.id}}`
is the id of the first one. The router keeps the parts of the answer your `resolve` names, so it
doesn't matter how much else the server sends back.

The tool names and their arguments are your server's. `bee-router check` starts the server and
makes sure both tools exist.

## A notification on this machine

```json
"desktop": {
  "type": "command",
  "run": ["notify-send", "bee-router: {{title}}", "{{body}}"],
  "stdin": "none"
}
```

Each placeholder stays one argument, whatever it contains. A command also gets
`BEE_ROUTER_STATUS` (`open` or `resolved`) in its environment.

## Try it

```sh
bee-router alert-test
```

sends a test alert to every alert destination and then resolves it, so you see both halves. The
console's Settings page has the same button.
