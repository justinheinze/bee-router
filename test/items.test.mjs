import test from "node:test";
import assert from "node:assert/strict";
import {
  ms, iso, norm, utterances, wordCount, speakerOf, isFinished, needsFinalizeWait, about,
  TYPES, TYPE_NAMES, SIMPLE_TYPES, keyOf, parseKey, createdMs, simpleReady, oneOf,
} from "../src/items.mjs";
import { conv, T0 } from "../test-support/helpers.mjs";

test("times: Bee sends milliseconds, now and then seconds", () => {
  assert.equal(ms(1_800_000_000), 1_800_000_000_000);
  assert.equal(ms(1_800_000_000_000), 1_800_000_000_000);
  assert.equal(ms(null), null);
  assert.equal(iso(T0), "2027-03-02T15:00:00.000Z");
  assert.equal(iso("2027-03-02T15:00:00Z"), "2027-03-02T15:00:00.000Z");
  assert.equal(iso(undefined), null);
  assert.equal(iso("not a date"), null);
});

test("norm lowers, drops punctuation, keeps letters of any alphabet", () => {
  assert.equal(norm("  Bee,   WORK! "), "bee work");
  assert.equal(norm("Übung macht's — gut"), "übung macht s gut");
});

test("utterances: the finished transcript, in the order things were said, blanks dropped", () => {
  const c = conv({
    transcriptions: [
      { id: 1, realtime: true, utterances: [{ id: 9, spoken_at: 1, text: "live draft" }] },
      { id: 2, realtime: false, utterances: [
        { id: 3, spoken_at: T0 + 3000, text: "third" },
        { id: 1, spoken_at: T0 + 1000, text: "first" },
        { id: 2, spoken_at: T0 + 2000, text: "   " },
        { id: 4, spoken_at: T0 + 2000, text: "second" },
      ] },
    ],
  });
  assert.deepEqual(utterances(c).map((u) => u.text), ["first", "second", "third"]);
  // Only a live transcript so far: use it.
  assert.deepEqual(utterances(conv({ transcriptions: [{ id: 1, realtime: true, utterances: [{ id: 1, text: "hello there" }] }] })).map((u) => u.text), ["hello there"]);
  assert.deepEqual(utterances(conv({ transcriptions: [] })), []);
  assert.deepEqual(utterances({ id: 1 }), []);
});

test("wordCount and speakerOf", () => {
  assert.equal(wordCount(utterances(conv())), 31);
  assert.equal(speakerOf({ speaker: "Sam" }), "Sam");
  assert.equal(speakerOf({ speaker: "Unknown" }), null);
  assert.equal(speakerOf({}), null);
});

test("isFinished: ended, summarised and marked done, or ten minutes past its end", () => {
  const now = T0 + 60_000;
  assert.equal(isFinished(conv({ end_time: now - 30_000 }), now), true);
  assert.equal(isFinished(conv({ end_time: null }), now), false);
  assert.equal(isFinished(conv({ end_time: now - 30_000, summary: "", short_summary: "" }), now), false);
  const processing = conv({ state: "PROCESSING", end_time: now - 30_000 });
  assert.equal(isFinished(processing, now), false);
  assert.equal(isFinished(processing, now + 11 * 60_000), true);
  assert.equal(isFinished(conv({ state: "completed", end_time: now - 1 }), now), true);
  assert.equal(isFinished(conv({ state: undefined, end_time: now - 1 }), now), true);
});

test("needsFinalizeWait: waits for the final transcript and the full summary, but only for the grace period", () => {
  const now = T0;
  const liveOnly = conv({
    end_time: now - 20_000, summary: "", short_summary: "Quick title",
    transcriptions: [{ id: 1, realtime: true, utterances: [{ id: 1, text: "hello" }] }],
  });
  assert.equal(needsFinalizeWait(liveOnly, 120, now), true);
  assert.equal(needsFinalizeWait(liveOnly, 120, now + 130_000), false);
  assert.equal(needsFinalizeWait(liveOnly, 0, now), false);
  assert.equal(needsFinalizeWait(conv({ end_time: now - 20_000 }), 120, now), false);
  assert.equal(needsFinalizeWait(conv({ end_time: now - 20_000, summary: "  " }), 120, now), true);
});

test("about: the day and the time are told in the given time zone", () => {
  const c = conv({ start_time: Date.parse("2027-03-03T03:30:00Z"), end_time: Date.parse("2027-03-03T03:42:20Z"), primary_location: { address: "12 Example Street, Springfield" } });
  const chicago = about(c, "America/Chicago");
  assert.equal(chicago.day, "2027-03-02");
  assert.match(chicago.when, /^Tue, Mar 2, 2027, 9:30\sPM$/);
  assert.equal(about(c, "Asia/Tokyo").day, "2027-03-03");
  assert.equal(chicago.minutes, 12);
  assert.equal(chicago.where, "12 Example Street, Springfield");
  assert.equal(chicago.startedAt, "2027-03-03T03:30:00.000Z");
  assert.equal(chicago.endedAt, "2027-03-03T03:42:20.000Z");
  assert.equal(chicago.topic, "Chat with Acme logistics lead about EDI");
  assert.equal(about(conv({ short_summary: "" })).topic, "Conversation 5001");
  assert.equal(about(conv({ short_summary: `a\n  b ${"x".repeat(200)}` })).topic.length, 90);
  assert.equal(about(conv({ end_time: null })).minutes, null);
  assert.equal(about(conv({ end_time: T0 + 5000 })).minutes, 1);
});

test("the types Bee has", () => {
  assert.deepEqual(TYPE_NAMES, ["conversation", "todo", "journal", "daily", "fact"]);
  assert.deepEqual(SIMPLE_TYPES, ["todo", "journal", "daily", "fact"]);
  for (const t of SIMPLE_TYPES) {
    assert.ok(Array.isArray(TYPES[t].list) && TYPES[t].key && TYPES[t].read, t);
    assert.deepEqual(TYPES[t].get, [TYPES[t].list[0], "get"], t);
  }
});

test("one item, as `bee <type> get <id>` answers: under a name, or bare", () => {
  const fact = { id: 4, text: "Prefers window seats", tags: ["travel"], confirmed: true, created_at: T0 };
  const day = { id: 12, date_time: T0, short_summary: "A quiet day.", conversations: [{ id: 1 }, { id: 2 }] };
  // The two the Bee CLI has been seen to answer.
  assert.equal(oneOf("fact", { ...fact, timezone: "America/Chicago" }).text, "Prefers window seats");
  assert.equal(oneOf("daily", { daily_summary: day, timezone: "America/Chicago" }), day);
  assert.equal(TYPES.daily.read(day, "America/Chicago").fields.conversations_count, 2, "counted, when Bee lists them instead");
  // Either way works for every type.
  for (const t of SIMPLE_TYPES) {
    assert.equal(oneOf(t, { [TYPES[t].one[0]]: fact }), fact, t);
    assert.equal(oneOf(t, fact), fact, t);
  }
  // Its own name comes first, so something else in the answer that has an id is never taken for it.
  assert.equal(oneOf("todo", { todo: fact, account: { id: 1 } }), fact);
  assert.equal(oneOf("todo", { data: fact, timezone: "America/Chicago" }), fact, "under a name nobody expected");
  assert.equal(oneOf("todo", { a: { id: 1 }, b: { id: 2 } }), null, "which of them it is can't be known");
  for (const no of [null, undefined, "x", 5, [], [fact], {}, { timezone: "America/Chicago" }, { todo: null }]) assert.equal(oneOf("todo", no), null, JSON.stringify(no));
});

test("a todo, as Bee lists it or as its stream announces it", () => {
  const listed = TYPES.todo.read({ id: 10, text: "Send the contract\nto Dana", completed: false, alarm_at: T0, created_at: T0 - 1000 });
  assert.equal(listed.title, "Send the contract to Dana");
  assert.equal(listed.text, "Send the contract\nto Dana");
  assert.equal(listed.createdAt, new Date(T0 - 1000).toISOString());
  assert.deepEqual(listed.fields, { completed: false, alarm_at: new Date(T0).toISOString() });
  const streamed = TYPES.todo.read({ id: 11, text: "", completed: true, alarmAt: null });
  assert.equal(streamed.title, "Todo 11");
  assert.deepEqual(streamed.fields, { completed: true, alarm_at: null });
  assert.equal(streamed.createdAt, null);
});

test("a voice note prefers Bee's cleaned-up text and carries its follow-up and todos", () => {
  const r = TYPES.journal.read({
    id: 7, state: "PROCESSED", text: "um so buy uh milk", created_at: T0,
    aiResponse: { message: "Noted.", cleanedUpText: "Buy milk.", followUp: "Which store?", todos: ["Buy milk"] },
  });
  assert.equal(r.title, "Buy milk.");
  assert.equal(r.text, "Buy milk.");
  assert.deepEqual(r.fields, { raw_text: "um so buy uh milk", reply: "Noted.", follow_up: "Which store?", todos: ["Buy milk"] });
  const snake = TYPES.journal.read({ id: 8, text: "raw", ai_response: { cleaned_up_text: "Clean.", follow_up: "More?" } });
  assert.equal(snake.text, "Clean.");
  assert.equal(snake.fields.follow_up, "More?");
  assert.equal(TYPES.journal.read({ id: 9, text: "just this" }).text, "just this");
});

test("a voice note is ready once Bee has finished with it, or ten minutes after it was first seen", () => {
  const first = T0;
  assert.equal(simpleReady("journal", { id: 1, text: "", state: "PROCESSED" }, first, first), false);
  assert.equal(simpleReady("journal", { id: 1, text: "hello", state: "PROCESSED" }, first, first), true);
  assert.equal(simpleReady("journal", { id: 1, text: "hello" }, first, first), true);
  assert.equal(simpleReady("journal", { id: 1, text: "hello", state: "PROCESSING" }, first, first + 60_000), false);
  assert.equal(simpleReady("journal", { id: 1, text: "hello", state: "PROCESSING" }, first, first + 11 * 60_000), true);
  assert.equal(simpleReady("todo", { id: 1, text: "" }, first, first), true);
  assert.equal(simpleReady("daily", { id: 1, summary: "" }, first, first), false);
  assert.equal(simpleReady("daily", { id: 1, short_summary: "A quiet day." }, first, first), true);
});

test("a daily summary's day is read in the account's time zone, not in UTC", () => {
  // Bee dates a summary with the last moment of its day where the account lives.
  const d = { id: 3, date_time: Date.parse("2026-12-18T05:59:59.999Z"), short_summary: "Errands and a long call.", summary: "Full text.", conversations_count: 4, locations: [{ address: "Main Street Cafe" }, {}], created_at: Date.parse("2026-12-18T07:10:00Z") };
  const r = TYPES.daily.read(d, "America/Chicago");
  assert.equal(r.fields.day, "2026-12-17");
  assert.equal(r.title, "Daily summary · 2026-12-17");
  assert.equal(r.text, "Full text.");
  assert.deepEqual(r.fields.places, ["Main Street Cafe"]);
  assert.equal(r.fields.conversations_count, 4);
  assert.equal(r.createdAt, "2026-12-18T07:10:00.000Z");
  assert.equal(TYPES.daily.read(d, "Europe/Berlin").fields.day, "2026-12-18");
});

test("a fact", () => {
  const r = TYPES.fact.read({ id: 4, text: "Prefers window seats", tags: ["travel"], confirmed: true, created_at: T0 });
  assert.equal(r.title, "Prefers window seats");
  assert.deepEqual(r.fields, { tags: ["travel"], confirmed: true });
  assert.deepEqual(TYPES.fact.read({ id: 5, text: "x" }).fields, { tags: [], confirmed: false });
});

test("keys name an item in the state file and the queue", () => {
  assert.equal(keyOf("conversation", 8675309), "conversation-8675309");
  assert.equal(keyOf("todo", "a/b..c"), "todo-a_b__c");
  assert.deepEqual(parseKey("conversation-8675309"), { type: "conversation", id: "8675309" });
  assert.deepEqual(parseKey("todo-abc-def"), { type: "todo", id: "abc-def" });
  assert.deepEqual(parseKey("8675309"), { type: "conversation", id: "8675309" });
});

test("createdMs", () => {
  assert.equal(createdMs("todo", { created_at: T0 }), T0);
  assert.equal(createdMs("todo", { createdAt: "2027-03-02T15:00:00Z" }), T0);
  assert.equal(createdMs("todo", { text: "x" }), null);
  assert.equal(createdMs("daily", { date_time: T0 }), T0);
  assert.equal(createdMs("daily", { date_time: T0, created_at: T0 + 5 }), T0 + 5);
});
