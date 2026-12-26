# Notes: Obsidian, a folder, an archive

A file destination writes each item as a file. Point it at an Obsidian vault and conversations
show up as notes. Point it at a plain folder and you have an archive that you, a search tool or
an agent can read.

```sh
bee-router init --example obsidian
```

```json
{
  "destinations": {
    "vault": { "type": "file", "dir": "~/Obsidian/Bee", "subfolder": "{{type}}" }
  },
  "routes": {
    "Vault": { "to": "vault", "on": ["conversation", "journal", "todo", "daily"] }
  }
}
```

That gives you:

```
~/Obsidian/Bee/
  conversation/2027-02-07-9001-booth-chat-with-northwind-logistics-about-a-dispat.md
  todo/2027-02-07-101-send-dana-ruiz-pricing-for-forty-seats-by-friday.md
  journal/...
  daily/...
```

Already running Worker Bee? Add a folder to the setup you have. In the console, open
**Destinations**, select **Add a destination** and pick **A folder of notes**. Or in a terminal:

```sh
bee-router destination add vault --preset notes --set dir=~/Obsidian/Bee --set 'subfolder={{type}}' --route Everything
```

`--route` names the route that sends to the folder. `Everything` is the one a setup has until you
write routes of your own, and `bee-router routes` lists yours.

## What a note looks like

```markdown
# Booth chat with Northwind Logistics about a dispatcher pilot

- **Conversation ID:** 9001
- **When:** Sun, Feb 7, 2027, 10:10 AM (6 min)
- **Location:** Riverside Convention Center, 100 Harbor Way, Springfield
- **Routing:** the only route

## Summary

Dana Ruiz, head of operations at Northwind Logistics, wants one shared notes system...

## Transcript

**Sam:** Hey, thanks for stopping by the booth. What brings you over?

**?:** Hi, I'm Dana Ruiz, I run operations at Northwind Logistics...
```

See yours without writing anything: `bee-router test --sample`.

## Options

| Option | What it does | If you leave it out |
|---|---|---|
| `dir` | The folder. `~` is your home; a relative folder starts at the config's folder | required |
| `subfolder` | A folder inside it, from the item: `"{{route}}"`, `"{{type}}"`, `"{{route}}/{{schedule.name}}"` | none |
| `filename` | The file's name, without the ending | `{{day}}-{{id}}-{{title \| slug}}` |
| `format` | `markdown`, `json` (the whole payload) or `text` (title, when and where, summary) | `markdown` |
| `content` | Your own template for the file, in place of a format | the format's |
| `extension` | The ending, like `".txt"` | from the format |
| `transcript` | `false` leaves the transcript out | `true` |
| `results` | `false` stops results being added (below) | `true` |

Files are written for you alone (mode 600, folders 700). Sending an item again overwrites its
file. Nothing an item says can put a file outside `dir`: names are cleaned of slashes and dots
first.

## Front matter for Obsidian

Write the top of the note yourself and put the standard document under it:

```json
"vault": {
  "type": "file",
  "dir": "~/Obsidian/Bee",
  "subfolder": "{{type}}",
  "content": "---\ntitle: {{title | json}}\ndate: {{day}}\nroute: {{route | json}}\nplace: {{place_text | json}}\ntags: [bee]\n---\n\n{{markdown}}"
}
```

`| json` puts the value in quotes, so a title with a colon in it can't break the front matter.

## One folder per route

```json
"archive": { "type": "file", "dir": "~/bee-archive", "subfolder": "{{route}}" }
```

During a schedule, `"subfolder": "{{route}}/{{schedule.name}}"` gives the event a folder of its
own. Outside one, that part is empty and the file lands in the route's folder.

## Results from other destinations

When a route sends an item to a file and to something that reports a result later (a
[Hermes](hermes.md) run, say), the file gets the result once it is in:

```markdown
## Results

- **hermes:** Saved two facts and added "Send Dana pricing" to the task list.
```

So the archive holds what was said and what was done about it. This applies to the standard
Markdown format; a `content` template of your own is left as you wrote it.

## An archive for an agent

One conversation per file with a stable name is easy for an agent to search. Give the agent
read access to the folder and nothing else. If the archive is for one route only, send only that
route to it: a route's conversations go exactly where the route says and nowhere else.

## Where the folder lives matters

A folder that syncs (iCloud, Dropbox, Syncthing, a shared drive) carries every transcript to
wherever it syncs. Leave the transcript out with `"transcript": false` if the summary is enough
there.
