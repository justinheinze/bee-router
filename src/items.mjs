// Reading what the Bee CLI returns.
//
// Conversations are the main thing: they have a transcript, a place and a time, and the rules sort
// them. Todos, voice notes (journals), daily summaries and facts are simpler: they have a text,
// and go to every route that asks for their type.

/** Bee's times are epoch milliseconds, now and then seconds. */
export const ms = (v) => (v == null ? null : v < 1e12 ? v * 1000 : v);

export const iso = (v) => {
  const t = ms(typeof v === "string" ? Date.parse(v) : v);
  return t != null && Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** Lower case, no punctuation, single spaces: for matching what was said. */
export const norm = (s) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

export const systemTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// ---------------------------------------------------------------- conversations

/** The lines of a conversation, in order, from the finished transcript when there is one. */
export function utterances(c) {
  const ts = c.transcriptions ?? [];
  const t = ts.find((x) => !x.realtime && (x.utterances?.length ?? 0) > 0)
    ?? ts.find((x) => !x.realtime)
    ?? ts[0];
  if (!t) return [];
  const at = (u) => u.spoken_at ?? u.start ?? 0;
  return [...(t.utterances ?? [])].filter((u) => u.text?.trim()).sort((a, b) => at(a) - at(b) || (a.id ?? 0) - (b.id ?? 0));
}

export const wordCount = (utts) => utts.reduce((n, u) => n + u.text.trim().split(/\s+/).filter(Boolean).length, 0);

/** Bee's own name for a speaker, or null when it didn't recognise the voice. */
export const speakerOf = (u) => (u.speaker && u.speaker !== "Unknown" ? u.speaker : null);

/** Ended, summarised, and marked done by Bee (or ended ten minutes ago, if Bee never marks it). */
export function isFinished(c, nowMs = Date.now()) {
  if (c.end_time == null || !(c.summary || c.short_summary)) return false;
  if (c.state && String(c.state).toUpperCase() !== "COMPLETED") return (nowMs - ms(c.end_time)) > 10 * 60_000;
  return true;
}

/** True while a conversation that just ended still lacks its final transcript or full summary. */
export function needsFinalizeWait(c, graceSeconds = 120, nowMs = Date.now()) {
  if (!(graceSeconds > 0) || c.end_time == null) return false;
  if ((nowMs - ms(c.end_time)) / 1000 >= graceSeconds) return false;
  const hasFinalTranscript = (c.transcriptions ?? []).some((x) => !x.realtime && (x.utterances?.length ?? 0) > 0);
  const hasFullSummary = Boolean(c.summary && c.summary.trim().length > 0);
  return !hasFinalTranscript || !hasFullSummary;
}

/** The facts about a conversation that don't depend on where it is routed. */
export function about(c, timeZone) {
  const start = new Date(ms(c.start_time));
  const valid = Number.isFinite(start.getTime());
  return {
    day: valid ? start.toLocaleDateString("en-CA", { timeZone }) : "",
    when: valid ? start.toLocaleString("en-US", {
      timeZone, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    }) : "",
    startedAt: valid ? start.toISOString() : null,
    endedAt: iso(c.end_time),
    minutes: c.end_time ? Math.max(1, Math.round((ms(c.end_time) - ms(c.start_time)) / 60000)) : null,
    where: c.primary_location?.address ?? "",
    topic: (c.short_summary || `Conversation ${c.id}`).replace(/\s+/g, " ").trim().slice(0, 90).trim(),
  };
}

// ---------------------------------------------------------------- the other types

const first = (...vals) => vals.find((v) => v != null && v !== "");
const oneLine = (s, n = 90) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n).trim();

/**
 * How to list each type with the Bee CLI, how to get one, which stream events announce it, and how
 * to read one. read() returns { title, text, createdAt, fields }: fields are the type's own keys
 * in the payload.
 *
 * `bee <type> get <id>` answers with the item under a name of its own (a daily summary) or with
 * the item itself (a fact), so `one` lists the names to look under before taking the answer whole.
 */
export const TYPES = {
  conversation: {
    label: "conversation", plural: "conversations",
    stream: ["update-conversation-summary", "update-conversation"],
  },
  todo: {
    label: "todo", plural: "todos",
    list: ["todos", "list"], key: "todos", get: ["todos", "get"], delete: ["todos", "delete"], one: ["todo"],
    stream: ["todo-created", "todo-updated"],
    read: (x) => ({
      title: oneLine(x.text) || `Todo ${x.id}`,
      text: String(x.text ?? ""),
      createdAt: iso(first(x.created_at, x.createdAt)),
      fields: { completed: Boolean(x.completed), alarm_at: iso(first(x.alarm_at, x.alarmAt)) },
    }),
  },
  journal: {
    label: "voice note", plural: "voice notes",
    list: ["journals", "list"], key: "journals", get: ["journals", "get"], one: ["journal"],
    stream: ["journal-created", "journal-updated"],
    read: (x) => {
      const ai = first(x.ai_response, x.aiResponse) ?? {};
      const clean = first(ai.cleaned_up_text, ai.cleanedUpText);
      const text = String(first(clean, x.text) ?? "");
      return {
        title: oneLine(text) || `Voice note ${x.id}`,
        text,
        createdAt: iso(first(x.created_at, x.createdAt)),
        fields: {
          raw_text: String(x.text ?? ""),
          reply: first(ai.message) ?? null,
          follow_up: first(ai.follow_up, ai.followUp) ?? null,
          todos: Array.isArray(ai.todos) ? ai.todos.map(String) : [],
        },
      };
    },
    // A voice note is ready once Bee has finished with it. If Bee never says so, ten minutes after we first saw it.
    ready: (x, firstSeenMs, nowMs) => {
      const hasText = Boolean(String(first(x.text, x.ai_response?.cleaned_up_text, x.aiResponse?.cleanedUpText) ?? "").trim());
      if (!hasText) return false;
      const state = String(x.state ?? "").toLowerCase();
      if (!state || /^(processed|completed|done|ready)$/.test(state)) return true;
      return nowMs - firstSeenMs > 10 * 60_000;
    },
  },
  daily: {
    label: "daily summary", plural: "daily summaries",
    list: ["daily", "list"], key: "daily_summaries", get: ["daily", "get"], one: ["daily_summary", "daily"],
    stream: [],
    read: (x, timeZone) => {
      const t = ms(first(x.date_time, x.created_at));
      // Bee dates a summary with the last moment of its day in the account's time zone
      // (2026-12-18T05:59:59.999Z is December 17 in Chicago), so the day is read in that zone.
      const day = t != null && Number.isFinite(t) ? new Date(t).toLocaleDateString("en-CA", { timeZone }) : "";
      return {
        title: `Daily summary${day ? ` · ${day}` : ""}`,
        text: String(first(x.summary, x.short_summary) ?? ""),
        createdAt: iso(first(x.created_at, x.date_time)),
        fields: {
          day,
          short_summary: String(x.short_summary ?? ""),
          conversations_count: x.conversations_count ?? (Array.isArray(x.conversations) ? x.conversations.length : null),
          places: (x.locations ?? []).map((l) => l.address).filter(Boolean),
          email_summary: x.email_summary ?? null,
          calendar_summary: x.calendar_summary ?? null,
        },
      };
    },
    ready: (x) => Boolean(String(first(x.summary, x.short_summary) ?? "").trim()),
  },
  fact: {
    label: "fact", plural: "facts",
    list: ["facts", "list"], key: "facts", get: ["facts", "get"], delete: ["facts", "delete"], one: ["fact"],
    stream: [],
    read: (x) => ({
      title: oneLine(x.text) || `Fact ${x.id}`,
      text: String(x.text ?? ""),
      createdAt: iso(first(x.created_at, x.createdAt)),
      fields: { tags: Array.isArray(x.tags) ? x.tags.map(String) : [], confirmed: Boolean(x.confirmed) },
    }),
  },
};

export const TYPE_NAMES = Object.keys(TYPES);
export const SIMPLE_TYPES = TYPE_NAMES.filter((t) => t !== "conversation");

/** The key an item is known by in the state file and the queue. */
export const keyOf = (type, id) => `${type}-${String(id).replace(/[^A-Za-z0-9_-]/g, "_")}`;

/** "conversation-123" → { type: "conversation", id: "123" } */
export function parseKey(key) {
  const i = String(key).indexOf("-");
  return i < 0 ? { type: "conversation", id: String(key) } : { type: key.slice(0, i), id: key.slice(i + 1) };
}

/** When a simple item was created, in ms, or null when Bee doesn't say. */
export function createdMs(type, x) {
  const t = type === "daily" ? first(x.created_at, x.date_time) : first(x.created_at, x.createdAt);
  const v = typeof t === "string" ? Date.parse(t) : ms(t);
  return v != null && Number.isFinite(v) ? v : null;
}

export function simpleReady(type, x, firstSeenMs, nowMs = Date.now()) {
  const ready = TYPES[type]?.ready;
  return ready ? ready(x, firstSeenMs, nowMs) : true;
}

/**
 * The item in what `bee <type> get <id>` answered, or null when it isn't there: under one of the
 * type's own names, or the answer itself, or the one thing in the answer that has an id.
 */
export function oneOf(type, answer) {
  const isItem = (x) => x != null && typeof x === "object" && !Array.isArray(x);
  if (!isItem(answer)) return null;
  for (const name of TYPES[type]?.one ?? []) if (isItem(answer[name])) return answer[name];
  if (answer.id != null) return answer;
  const inside = Object.values(answer).filter((x) => isItem(x) && x.id != null);
  return inside.length === 1 ? inside[0] : null;
}
