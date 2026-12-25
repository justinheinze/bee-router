#!/usr/bin/env node
// A stand-in for the Bee CLI, for tests. It answers from a JSON file ("the world"):
//
//   node fake-bee.mjs --world world.json conversations list --limit 20 --json
//
// world.json: { timezone, conversations: [full conversation objects], todos, journals,
//               daily_summaries, facts, clusters, fail: "login" | "down" | null, failOnly: "todos" | … | null,
//               streamExit: code | null }
// Everything is made up. Nothing here talks to Bee.

import { readFileSync, appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
let worldPath = process.env.FAKE_BEE_WORLD ?? null;
if (argv[0] === "--world") { worldPath = argv[1]; argv.splice(0, 2); }
const world = () => JSON.parse(readFileSync(worldPath, "utf8"));
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const out = (v) => { process.stdout.write(JSON.stringify(v) + "\n"); };
const w = world();
if (w.log) appendFileSync(w.log, argv.join(" ") + "\n");

if (w.fail === "login" && argv[0] !== "stream") { process.stderr.write("Error: Not logged in. Run `bee login`.\n"); process.exit(1); }
if (w.fail === "down" && argv[0] !== "stream") { process.stderr.write("Error: request failed (503)\n"); process.exit(1); }
// failOnly: "todos" makes that one group of commands fail, and leaves the rest working.
if (w.failOnly && argv[0] === w.failOnly) { process.stderr.write("Error: request failed (500)\n"); process.exit(1); }

const page = (items, key) => {
  const limit = Number(flag("--limit") ?? 20);
  const start = Number(flag("--cursor") ?? 0);
  const slice = items.slice(start, start + limit);
  return { [key]: slice, next_cursor: start + limit < items.length ? String(start + limit) : null, timezone: w.timezone ?? "America/Chicago" };
};
const summaryOf = ({ transcriptions, suggested_links, ...rest }) => ({ ...rest, utterances_count: (transcriptions ?? []).reduce((n, t) => n + (t.utterances?.length ?? 0), 0) });
const timezone = w.timezone ?? "America/Chicago";
const byId = (items, id) => (items ?? []).find((x) => String(x.id) === String(id));
// The Bee CLI says what is missing in one line, prints how the command is used, and exits 1.
const missing = (what, group) => { process.stderr.write(`${what} not found\nbee ${group} list [--limit N] [--cursor <cursor>] [--json]\nbee ${group} get <id> [--json]\n`); process.exit(1); };

const [group, verb, arg] = argv;
if (group === "conversations" && verb === "list") {
  const all = [...(w.conversations ?? [])].sort((a, b) => b.start_time - a.start_time);
  out(page(all.map(summaryOf), "conversations"));
} else if (group === "conversations" && verb === "get") {
  const c = byId(w.conversations, arg);
  if (!c) missing("Conversation", group);
  out({ conversation: c, timezone });
} else if (group === "todos" && verb === "list") {
  out(page(w.todos ?? [], "todos"));
} else if (group === "journals" && verb === "list") {
  out(page(w.journals ?? [], "journals"));
} else if (group === "daily" && verb === "list") {
  out(page(w.daily_summaries ?? [], "daily_summaries"));
} else if (group === "facts" && verb === "list") {
  out(page(w.facts ?? [], "facts"));
} else if (group === "todos" && verb === "get") {
  // One item: Bee answers a daily summary under a name of its own and a fact bare. Here a todo is
  // answered the first way and a voice note the second, so the router is tried on both.
  const x = byId(w.todos, arg);
  if (!x) missing("Todo", group);
  out({ todo: x, timezone });
} else if (group === "journals" && verb === "get") {
  const x = byId(w.journals, arg);
  if (!x) missing("Journal", group);
  out({ ...x, timezone });
} else if (group === "daily" && verb === "get") {
  const x = byId(w.daily_summaries, arg);
  if (!x) missing("Daily summary", group);
  // Got one at a time, a summary lists its conversations instead of counting them.
  const { conversations_count: count, ...rest } = x;
  out({ daily_summary: { ...rest, conversations: Array.from({ length: count ?? 0 }, (_, i) => ({ id: i + 1 })) }, timezone });
} else if (group === "facts" && verb === "get") {
  const x = byId(w.facts, arg);
  if (!x) missing("Fact", group);
  out({ ...x, timezone });
} else if (group === "locations" && verb === "clusters") {
  out({ clusters: w.clusters ?? [] });
} else if (group === "me") {
  out({ id: 1, first_name: "Test", last_name: "Person", timezone: w.timezone ?? "America/Chicago" });
} else if (group === "stream") {
  // One line at once, then one more each time the world's streamTick changes. Ends if the world says so.
  if (w.streamExit != null) process.exit(w.streamExit);
  out({ timestamp: Date.now() });
  let tick = w.streamTick ?? 0;
  setInterval(() => {
    let now;
    try { now = world(); } catch { return; }
    if (now.streamExit != null) process.exit(now.streamExit);
    if ((now.streamTick ?? 0) !== tick) { tick = now.streamTick ?? 0; out({ conversation_id: now.streamId ?? 0, short_summary: "updated" }); }
  }, 50);
} else {
  process.stderr.write(`fake-bee: unknown command ${argv.join(" ")}\n`);
  process.exit(2);
}
