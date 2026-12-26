#!/usr/bin/env node
// A stand-in for the Bee CLI, for tests. It answers from a JSON file ("the world"):
//
//   node fake-bee.mjs --world world.json conversations list --limit 20 --json
//
// world.json: { timezone, conversations: [full conversation objects], todos, journals,
//               daily_summaries, facts, clusters,
//               fail: "login" | "down" | any other reason, word for word | null, failOnly: "todos" | … | null,
//               hang: true (a command that isn't the stream never answers),
//               streamHello: what is printed on connecting: nothing given → a blank line, "json" → an
//                            event, "none" → nothing at all, any other text → that text,
//               streamFail: reason | null (the stream fails with it), streamExit: code | null (it ends without a word),
//               log: file each call is written to, pids: file each call's process id is written to }
// Everything is made up. Nothing here talks to Bee.
//
// It fails the way the real CLI does (0.9.0, watched against a made-up server): the reason on
// stderr, then how the command is used on stdout (its usage lines, a blank line, what the command
// is for), and exit code 1. So a caller that reads answers from stdout is handed the usage text.

import { readFileSync, appendFileSync, writeSync } from "node:fs";

const argv = process.argv.slice(2);
let worldPath = process.env.FAKE_BEE_WORLD ?? null;
if (argv[0] === "--world") { worldPath = argv[1]; argv.splice(0, 2); }
const world = () => JSON.parse(readFileSync(worldPath, "utf8"));
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const out = (v) => { process.stdout.write(JSON.stringify(v) + "\n"); };
const w = world();
if (w.log) appendFileSync(w.log, argv.join(" ") + "\n");
if (w.pids) appendFileSync(w.pids, `${argv[0]} ${process.pid}\n`);

const usage = (group) => (group === "stream"
  ? "bee stream\nbee stream --types <list>\nbee stream --json\n\nStream events as they happen.\n"
  : `bee ${group} list [--limit N] [--cursor <cursor>] [--json]\nbee ${group} get <id> [--json]\n\nList ${group}.\n`);
/** Fails as the real CLI does: the reason on stderr, the usage on stdout, exit code 1. */
const fail = (reason, group = argv[0]) => { writeSync(2, `${reason}\n`); writeSync(1, usage(group)); process.exit(1); };
const REASONS = { login: 'Not logged in. Run "bee login" first.', down: "Request failed with status 503" };

if (w.fail && argv[0] !== "stream") fail(REASONS[w.fail] ?? w.fail);
// failOnly: "todos" makes that one group of commands fail, and leaves the rest working.
if (w.failOnly && argv[0] === w.failOnly) fail("Request failed with status 500");
// A request Bee never answers. It gives up by itself in the end, so a test that fails leaves nothing running.
if (w.hang && argv[0] !== "stream") { await new Promise((r) => setTimeout(r, 20_000)); process.exit(0); }

const page = (items, key) => {
  const limit = Number(flag("--limit") ?? 20);
  const start = Number(flag("--cursor") ?? 0);
  const slice = items.slice(start, start + limit);
  return { [key]: slice, next_cursor: start + limit < items.length ? String(start + limit) : null, timezone: w.timezone ?? "America/Chicago" };
};
const summaryOf = ({ transcriptions, suggested_links, ...rest }) => ({ ...rest, utterances_count: (transcriptions ?? []).reduce((n, t) => n + (t.utterances?.length ?? 0), 0) });
const timezone = w.timezone ?? "America/Chicago";
const byId = (items, id) => (items ?? []).find((x) => String(x.id) === String(id));
const missing = (what, group) => fail(`${what} not found`, group);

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
} else if (group === "todos" && verb === "delete") {
  const x = byId(w.todos, arg);
  if (!x) missing("Todo", group);
  out({ deleted: true, id: x.id });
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
} else if (group === "facts" && verb === "delete") {
  const x = byId(w.facts, arg);
  if (!x) missing("Fact", group);
  out({ deleted: true, id: x.id });
} else if (group === "locations" && verb === "clusters") {
  out({ clusters: w.clusters ?? [] });
} else if (group === "me") {
  out({ id: 1, first_name: "Test", last_name: "Person", timezone: w.timezone ?? "America/Chicago" });
} else if (group === "stream") {
  // What the real CLI prints: on connecting, whatever the server's hello carries, which is a blank
  // line when that is nothing; then one line of JSON an event. Here an event comes each time the
  // world's streamTick changes. It fails, or ends, when the world says so: at the start or later.
  const over = (now) => {
    if (now.streamFail != null) fail(now.streamFail, "stream");
    if (now.streamExit != null) process.exit(now.streamExit);
  };
  over(w);
  if (w.streamHello === "json") out({ timestamp: Date.now() });
  else if (w.streamHello !== "none") process.stdout.write(`${w.streamHello ?? ""}\n`);
  let tick = w.streamTick ?? 0;
  setInterval(() => {
    let now;
    try { now = world(); } catch { return; }
    over(now);
    if ((now.streamTick ?? 0) !== tick) { tick = now.streamTick ?? 0; out({ conversation_id: now.streamId ?? 0, short_summary: "updated" }); }
  }, 50);
} else {
  process.stderr.write(`fake-bee: unknown command ${argv.join(" ")}\n`);
  process.exit(2);
}
