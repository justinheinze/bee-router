import test from "node:test";
import assert from "node:assert/strict";
import { conversationEnvelope, simpleEnvelope, alertEnvelope, plain } from "../src/envelope.mjs";
import { conv, said, sample, T0, EXPO, VENUE } from "../test-support/helpers.mjs";

const cfg = sample();
const NOW = T0 + 3_600_000;

test("a conversation's payload", () => {
  const c = conv({ primary_location: { address: "12 Example Street, Springfield", latitude: 42.15, longitude: -72.5 } });
  const env = conversationEnvelope(c, { route: "Personal", kind: null, kindHint: null, why: "Claude's call", schedule: null, place: { name: "Home" } }, cfg, {
    destination: "agent", nowMs: NOW, attempt: 2, queuedAt: "2027-03-02T15:20:00.000Z",
  });
  assert.deepEqual(plain(env), {
    event: "bee.conversation",
    type: "conversation",
    id: "5001",
    delivery_id: `conversation-5001:agent:${Date.parse("2027-03-02T15:20:00.000Z")}`,
    attempt: 2,
    sent_at: new Date(NOW).toISOString(),
    route: "Personal",
    destination: "agent",
    resend: false,
    kind: null,
    kind_certain: null,
    kind_label: null,
    kind_note: null,
    why: "Claude's call",
    why_text: "Claude's call",
    title: "Chat with Acme logistics lead about EDI",
    summary: c.summary,
    started_at: "2027-03-02T15:00:00.000Z",
    ended_at: "2027-03-02T15:10:00.000Z",
    day: "2027-03-02",
    when: env.when,
    minutes: 10,
    time_zone: "America/Chicago",
    place: { name: "Home", address: "12 Example Street, Springfield", latitude: 42.15, longitude: -72.5 },
    place_text: "Home (12 Example Street, Springfield)",
    schedule: null,
    words: 31,
    speakers: ["Sam"],
    transcript: [
      { speaker: "Sam", text: "Thanks for stopping by the booth today, what brings you to the show this year?", at: "2027-03-02T15:00:10.000Z" },
      { speaker: null, text: "We need modern EDI for fifty trading partners and want pricing by next week if possible.", at: "2027-03-02T15:00:30.000Z" },
    ],
    transcript_text: "Sam: Thanks for stopping by the booth today, what brings you to the show this year?\n?: We need modern EDI for fifty trading partners and want pricing by next week if possible.",
  });
  assert.match(env.when, /^Tue, Mar 2, 2027, 9:00\sAM$/);
});

test("the larger forms are there for templates, and stay out of the JSON", () => {
  const env = conversationEnvelope(conv(), { route: "Work", why: "said \"bee work\"" }, cfg, { destination: "docs", nowMs: NOW });
  for (const k of ["markdown", "text", "blocks", "doc", "bee"]) {
    assert.ok(!(k in plain(env)), k);
    assert.ok(env[k] != null, k);
  }
  assert.equal(env.bee.id, 5001);
  assert.equal(env.doc.title, "2027-03-02 · Chat with Acme logistics lead about EDI");
  assert.equal(env.doc.subfolder, null);
  assert.equal(env.doc.blocks, env.blocks);
  assert.match(env.text, /^Chat with Acme logistics lead about EDI\nTue, Mar 2, 2027, 9:00\sAM · 10 min\n\nSpoke with Dana/);
});

test("the place, said in words", () => {
  const d = (c, place = null) => conversationEnvelope(c, { route: "Work", why: "x", place }, cfg, { nowMs: NOW });
  assert.equal(d(conv()).place_text, "unknown");
  assert.equal(d(conv()).place, null);
  assert.equal(d(conv({ primary_location: { address: "5 Elm Road" } })).place_text, "5 Elm Road");
  assert.equal(d(conv(), { name: "Office" }).place_text, "Office");
  assert.deepEqual(d(conv(), { name: "Office" }).place, { name: "Office", address: null, latitude: null, longitude: null });
});

test("a kind that a tag or the console set is certain; one from a schedule is a hint", () => {
  const tagged = conversationEnvelope(said("Bee prospect. Talked with Robin at Globex."), { route: "Work", kind: "prospect", why: 'said "bee prospect"' }, cfg, { nowMs: NOW });
  assert.equal(tagged.kind, "prospect");
  assert.equal(tagged.kind_certain, true);
  assert.equal(tagged.kind_label, "Prospect / Lead");
  assert.equal(tagged.kind_note, "Create or update this prospect and draft a follow-up.");
  assert.equal(tagged.why_text, 'said "bee prospect" (prospect / lead)');

  const hinted = conversationEnvelope(conv({ start_time: EXPO, primary_location: VENUE }), { route: "Work", kind: null, kindHint: "prospect", why: "during Trade Expo 2027", schedule: { name: "Trade Expo 2027" } }, cfg, { nowMs: NOW });
  assert.equal(hinted.kind, "prospect");
  assert.equal(hinted.kind_certain, false);
  assert.equal(hinted.why_text, "during Trade Expo 2027");
  assert.deepEqual(hinted.schedule, { name: "Trade Expo 2027" });

  // A kind with nothing written about it still has a readable label.
  const bare = conversationEnvelope(conv(), { route: "Work", kind: "followup", why: "override from the console (followup)" }, cfg, { nowMs: NOW });
  assert.equal(bare.kind_label, "Followup");
  assert.equal(bare.kind_note, null);
  // The console's reason names the kind already, so it is said once.
  assert.equal(bare.why, "override from the console (followup)");
  assert.equal(bare.why_text, "override from the console (followup)");
  const forced = conversationEnvelope(conv(), { route: "Personal", kind: "memo", why: "override from the console (memo)" }, cfg, { nowMs: NOW });
  assert.equal(forced.why_text, "override from the console (quick voice memo)");
  const memo = conversationEnvelope(said("Bee remind me to buy milk tomorrow"), { route: "Personal", kind: "memo", why: 'said "bee remind me"' }, cfg, { nowMs: NOW });
  assert.equal(memo.why_text, 'said "bee remind me" (quick voice memo)');
});

test("the document blocks: a title, a line of facts, a context section for a kind or a schedule, the summary, the transcript", () => {
  const c = said("Bee prospect. Just talked with Robin at Globex about testing next month.", { summary: "## Next steps\n- **Send** pricing\n* Book a demo\nRobin wants a pilot." });
  const env = conversationEnvelope(c, { route: "Work", kind: "prospect", why: 'said "bee prospect"' }, cfg, { nowMs: NOW });
  assert.equal(env.doc.title, "Prospect · 2027-03-02 · Chat with Acme logistics lead about EDI");
  assert.deepEqual(env.blocks, [
    { type: "title", text: "Prospect · 2027-03-02 · Chat with Acme logistics lead about EDI" },
    { type: "meta", text: `${env.when} · 10 min · prospect · recorded with Bee (conversation 5001)` },
    { type: "heading", text: "Prospect & Context" },
    { type: "kv", label: "Type", text: "Prospect / Lead" },
    { type: "kv", label: "When", text: `${env.when} (10 min)` },
    { type: "kv", label: "Routing", text: 'said "bee prospect"' },
    { type: "kv", label: "For the assistant", text: "Create or update this prospect and draft a follow-up." },
    { type: "heading", text: "Summary" },
    { type: "heading", text: "Next steps" },
    { type: "bullet", text: "Send pricing" },
    { type: "bullet", text: "Book a demo" },
    { type: "text", text: "Robin wants a pilot." },
    { type: "heading", text: "Transcript" },
    { type: "line", who: "Sam", text: "Bee prospect. Just talked with Robin at Globex about testing next month." },
  ]);

  const expo = conversationEnvelope(conv({ start_time: EXPO, primary_location: VENUE }), { route: "Work", kindHint: "prospect", why: "during Trade Expo 2027", schedule: { name: "Trade Expo 2027" } }, cfg, { nowMs: NOW });
  assert.equal(expo.doc.subfolder, "Trade Expo 2027");
  assert.equal(expo.doc.title, "Prospect · 2027-02-07 · Chat with Acme logistics lead about EDI");
  assert.ok(expo.blocks.some((b) => b.type === "kv" && b.label === "Type" && b.text === "Likely prospect (recorded during Trade Expo 2027)"));
  assert.ok(expo.blocks.some((b) => b.type === "kv" && b.label === "Event" && b.text === "Trade Expo 2027"));
  assert.ok(expo.blocks.some((b) => b.type === "kv" && b.label === "Location" && b.text === VENUE.address));
  assert.match(expo.blocks[1].text, /during Trade Expo 2027 \(likely prospect\)/);
  assert.ok(expo.blocks.some((b) => b.type === "line" && b.who === "Unknown"));

  // Nothing special about it: no context section.
  const ordinary = conversationEnvelope(conv(), { route: "Work", why: "Claude's call" }, cfg, { nowMs: NOW });
  assert.deepEqual(ordinary.blocks.filter((b) => b.type === "heading").map((b) => b.text), ["Summary", "Transcript"]);
  assert.ok(!ordinary.blocks.some((b) => b.type === "kv"));
});

test("the Markdown document", () => {
  const c = conv({ primary_location: { address: "12 Example Street, Springfield", latitude: 42.15, longitude: -72.5 } });
  const env = conversationEnvelope(c, { route: "Personal", why: "Claude's call", place: { name: "Home" } }, cfg, { nowMs: NOW });
  assert.equal(env.markdown, [
    "# Chat with Acme logistics lead about EDI",
    "",
    "- **Conversation ID:** 5001",
    `- **When:** ${env.when} (10 min)`,
    "- **Location:** 12 Example Street, Springfield",
    "- **Place:** Home",
    "- **Routing:** Claude's call",
    "",
    "## Summary",
    "",
    c.summary,
    "",
    "## Transcript",
    "",
    "**Sam:** Thanks for stopping by the booth today, what brings you to the show this year?",
    "",
    "**?:** We need modern EDI for fifty trading partners and want pricing by next week if possible.",
    "",
  ].join("\n"));
  const bare = conversationEnvelope(conv({ summary: "", short_summary: "", transcriptions: [] }), { route: "Personal", why: "no rule matched" }, cfg, { nowMs: NOW });
  assert.match(bare.markdown, /^# Conversation 5001\n\n- \*\*Conversation ID:\*\* 5001\n- \*\*When:\*\* .*\n- \*\*Routing:\*\* no rule matched\n\n## Summary\n\n\(no summary\)\n\n## Transcript\n\n\(no transcript\)\n$/);
});

test("a destination can ask for no transcript, or a shorter one", () => {
  const without = conversationEnvelope(conv(), { route: "Work", why: "x" }, cfg, { nowMs: NOW, options: { transcript: false } });
  assert.ok(!("transcript" in without) && !("transcript_text" in without));
  assert.equal(without.words, 31);
  assert.ok(!without.markdown.includes("## Transcript"));
  assert.ok(!without.blocks.some((b) => b.type === "line"));

  const cut = conversationEnvelope(conv(), { route: "Work", why: "x" }, cfg, { nowMs: NOW, options: { maxTranscriptChars: 100 } });
  assert.equal(cut.transcript_truncated, true);
  assert.equal(cut.transcript_text, `${"Sam: Thanks for stopping by the booth today, what brings you to the show this year?\n?: We need modern EDI for fifty trading partners and want pricing by next week if possible.".slice(0, 100)}\n[… transcript cut at 100 characters]`);
  assert.equal(cut.transcript.length, 1);
  assert.match(cut.markdown, /_\[… transcript cut\]_/);
  const whole = conversationEnvelope(conv(), { route: "Work", why: "x" }, cfg, { nowMs: NOW, options: { maxTranscriptChars: 80_000 } });
  assert.equal(whole.transcript_truncated, undefined);
});

test("a delivery's id stays the same across retries and changes for a resend", () => {
  const d = { route: "Work", why: "x" };
  const first = conversationEnvelope(conv(), d, cfg, { destination: "docs", nowMs: NOW, attempt: 1, queuedAt: "2027-03-02T15:20:00.000Z" });
  const retry = conversationEnvelope(conv(), d, cfg, { destination: "docs", nowMs: NOW + 60_000, attempt: 2, queuedAt: "2027-03-02T15:20:00.000Z" });
  const again = conversationEnvelope(conv(), d, cfg, { destination: "docs", nowMs: NOW + 60_000, attempt: 1, resend: true, queuedAt: "2027-03-02T16:00:00.000Z" });
  const other = conversationEnvelope(conv(), d, cfg, { destination: "agent", nowMs: NOW, queuedAt: "2027-03-02T15:20:00.000Z" });
  assert.equal(first.delivery_id, retry.delivery_id);
  assert.notEqual(first.delivery_id, again.delivery_id);
  assert.notEqual(first.delivery_id, other.delivery_id);
  assert.equal(again.resend, true);
});

test("todos, voice notes, daily summaries and facts have simpler payloads", () => {
  const todo = simpleEnvelope("todo", { id: 10, text: "Send the contract to Dana", completed: false, alarm_at: T0 + 86_400_000, created_at: T0 }, cfg, { route: "Personal", destination: "agent", nowMs: NOW, queuedAt: "2027-03-02T15:20:00.000Z" });
  assert.deepEqual(plain(todo), {
    event: "bee.todo", type: "todo", id: "10",
    delivery_id: `todo-10:agent:${Date.parse("2027-03-02T15:20:00.000Z")}`,
    attempt: 1, sent_at: new Date(NOW).toISOString(), route: "Personal", destination: "agent", resend: false,
    title: "Send the contract to Dana", text: "Send the contract to Dana",
    created_at: "2027-03-02T15:00:00.000Z", day: "2027-03-02", when: todo.when, time_zone: "America/Chicago",
    completed: false, alarm_at: "2027-03-03T15:00:00.000Z",
  });
  assert.equal(todo.markdown, `# Send the contract to Dana\n\n- **Todo ID:** 10\n- **When:** ${todo.when}\n- **Done:** no\n- **Alarm:** 2027-03-03T15:00:00.000Z\n\nSend the contract to Dana\n`);
  assert.equal(todo.doc.title, "Send the contract to Dana");
  assert.equal(todo.bee.id, 10);

  const note = simpleEnvelope("journal", { id: 7, text: "um buy milk", created_at: T0, aiResponse: { cleanedUpText: "Buy milk.", followUp: "Which store?", todos: ["Buy milk"] } }, cfg, { nowMs: NOW });
  assert.equal(note.event, "bee.journal");
  assert.equal(note.markdown, `# Buy milk.\n\n- **Voice note ID:** 7\n- **When:** ${note.when}\n\nBuy milk.\n\n## Follow-up\n\nWhich store?\n\n## Todos\n\n- Buy milk\n`);

  const daily = simpleEnvelope("daily", { id: 3, date_time: Date.parse("2026-12-18T05:59:59.999Z"), summary: "A long day.", conversations_count: 4, locations: [{ address: "Main Street Cafe" }], created_at: Date.parse("2026-12-18T07:10:00Z") }, cfg, { nowMs: NOW });
  assert.equal(daily.day, "2026-12-17");
  assert.equal(daily.title, "Daily summary · 2026-12-17");
  assert.match(daily.markdown, /- \*\*Conversations:\*\* 4\n\nA long day\.\n\n## Places\n\n- Main Street Cafe\n$/);

  const fact = simpleEnvelope("fact", { id: 4, text: "Prefers window seats", tags: ["travel"], confirmed: true }, cfg, { nowMs: NOW });
  assert.equal(fact.day, "");
  assert.equal(fact.when, "");
  assert.match(fact.markdown, /- \*\*Fact ID:\*\* 4\n- \*\*Tags:\*\* travel\n- \*\*Confirmed:\*\* yes\n/);
  assert.throws(() => simpleEnvelope("conversation", { id: 1 }, cfg), /isn't something Bee has/);
  // No time zone in the config: the account's own is used.
  const tz = simpleEnvelope("daily", { id: 3, date_time: Date.parse("2026-12-18T05:59:59.999Z"), summary: "x" }, { ...cfg, timeZone: undefined }, { nowMs: NOW, timeZone: "America/Chicago" });
  assert.equal(tz.day, "2026-12-17");
  assert.equal(tz.time_zone, "America/Chicago");
});

test("an alert's payload, when something is wrong and when it is fixed", () => {
  const problem = { key: "dest:agent", title: "agent isn't answering", body: "Items for agent are waiting.", since: T0 };
  const open = alertEnvelope(problem, { status: "open", consoleUrl: "http://localhost:4747", nowMs: NOW });
  assert.deepEqual(plain(open), {
    event: "bee-router.alert", type: "alert", status: "open", key: "dest:agent", id: "dest:agent",
    delivery_id: `alert-dest:agent:${T0}:open`, sent_at: new Date(NOW).toISOString(),
    title: "agent isn't answering", body: "Items for agent are waiting.",
    since: "2027-03-02T15:00:00.000Z", since_ms: T0, since_text: open.since_text,
    console_url: "http://localhost:4747", opened: null,
  });
  assert.equal(open.text, "agent isn't answering\n\nItems for agent are waiting.");
  const fixed = alertEnvelope(problem, { status: "resolved", opened: { items: [{ id: "TASK-9" }] }, nowMs: NOW });
  assert.equal(fixed.opened.items[0].id, "TASK-9");
  assert.equal(fixed.text, "Fixed: agent isn't answering\n\nItems for agent are waiting.");
  assert.notEqual(fixed.delivery_id, open.delivery_id);
});
