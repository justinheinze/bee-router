# The classifier

Rules place most conversations: a phrase you said, a schedule, a saved place. The classifier
places the rest, and tells talk from noise. It is optional. Without one, what no rule places goes
to `rules.fallback`.

It is asked one of two questions:

- **Which route?** For a conversation no tag, schedule or forced place settled. It may also
  answer that nothing in it is worth keeping, and the conversation is skipped.
- **Is this only noise?** For a conversation recorded during a schedule or at a forced place,
  just before it is filed, so that ordering coffee at the expo doesn't become a document. Turn
  this off for one schedule or place with `"filterNoise": false`.

If the classifier fails, times out or isn't sure, the conversation goes to the fallback and its
reason says so ("Claude wasn't sure"). A conversation never waits for the classifier.

## What it is shown

Bee's summary, the time, the address, the name of a saved place nearby, your `about` text, and
your routes with their descriptions. **Not the transcript**, unless you write
`"sees": "transcript"`.

That matters when two parts of your life shouldn't meet. Sorting has to look at everything
before knowing where it belongs, so whatever sorts sees a little of both. With the summary only,
that little is a paragraph.

It sorts as well as it knows you:

```json
{
  "about": "I run partnerships at a logistics software company. Married, two kids in school.",
  "routes": {
    "Work": { "to": "docs", "description": "Customers, prospects, colleagues, the product." },
    "Personal": { "to": "agent", "description": "Family, friends, home, health, errands." }
  }
}
```

## Claude Code

```json
"classifier": { "type": "claude-cli", "model": "sonnet" }
```

This runs `claude -p` with no tools, no MCP servers and no saved session, and has it answer in a
fixed shape. It uses whoever is signed in to Claude Code on the machine.

| Option | What it does | If you leave it out |
|---|---|---|
| `model` | The model to ask | `sonnet` |
| `command` | The program, if `claude` isn't on the router's PATH: `"~/.local/bin/claude"` | `claude` |
| `sees` | `"transcript"` adds the transcript to the question | `"summary"` |
| `keepHint` | One sentence on what is never noise, for the noise question | "Any real conversation, meeting, follow-up, or idea is NOT noise." |
| `timeoutSeconds` | How long to wait for an answer | 240 |

## A program of yours

```json
"classifier": { "type": "command", "run": ["node", "classify.mjs"], "label": "the keyword script" }
```

The program gets the question as JSON on standard input and prints its answer on standard
output. It runs in the config's folder. `label` is who made the call, in the reason shown on
the conversation: "the keyword script's call". `timeoutSeconds` is 120 unless you set it.

What it reads:

```json
{
  "question": "route",
  "about": "I run partnerships at a logistics software company...",
  "routes": [
    { "name": "Work", "description": "Customers, prospects, colleagues, the product." },
    { "name": "Personal", "description": "Family, friends, home, health, errands." }
  ],
  "nothing": "Nothing",
  "context": null,
  "conversation": {
    "id": "9001",
    "title": "Booth chat with Northwind Logistics about a dispatcher pilot",
    "summary": "Dana Ruiz, head of operations at Northwind Logistics, wants...",
    "when": "Sun, Feb 7, 2027, 10:10 AM",
    "started_at": "2027-02-07T16:10:00.000Z",
    "minutes": 6,
    "address": "Riverside Convention Center, 100 Harbor Way, Springfield",
    "place_hint": null
  }
}
```

`place_hint` is `{ "name": "Home", "route": "Personal" }` when the conversation was recorded at a
saved place in hint mode. With `"sees": "transcript"`, `conversation.transcript_text` is there too.
For the noise question, `question` is `"noise"` and `context` is the schedule's or place's name.

What it prints:

| Question | Answer | Meaning |
|---|---|---|
| `route` | `{"route": "Work", "confident": true}` | Send it to Work |
| `route` | `Work` (the name alone, on the last line) | The same |
| `route` | `{"route": "Nothing", "confident": true}` | Nothing worth keeping: skip it |
| `route` | `{"confident": false}` | Can't tell: use the fallback |
| `noise` | `{"noise": true, "confident": true}` | Only noise: skip it |
| `noise` | `{"noise": false}` | Keep it |

Anything else, or a non-zero exit, counts as a failure: the conversation goes to the fallback
(or, for the noise question, is kept).

A complete one, with plain keyword rules:

```js
#!/usr/bin/env node
// classify.mjs: reads the question on standard input, prints the answer.
let input = "";
for await (const chunk of process.stdin) input += chunk;
const q = JSON.parse(input);
const text = `${q.conversation.title}\n${q.conversation.summary}`.toLowerCase();
const has = (...words) => words.some((w) => text.includes(w));

if (q.question === "noise") {
  const noise = has("television", "podcast playing", "ordering coffee", "ordering food");
  console.log(JSON.stringify({ noise, confident: true }));
} else {
  const work = has("customer", "pricing", "contract", "roadmap", "invoice", "demo");
  const home = has("school", "dinner", "dentist", "groceries", "birthday", "vacation");
  if (work !== home) console.log(JSON.stringify({ route: work ? "Work" : "Personal", confident: true }));
  else console.log(JSON.stringify({ confident: false }));
}
```

The same contract fits a local model, a call to a service of your own, or anything else that can
read a question and print an answer.

## See what it decides

```sh
bee-router dry-run 20
```

runs your rules and the classifier over the last twenty conversations and prints where each
would go and why. Nothing is sent.
