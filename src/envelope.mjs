// The payload: what a destination receives for one item.
//
// A webhook with no body template gets this object as JSON. Templates read from the same object,
// plus a few larger forms that are only built when a template asks for them:
//
//   {{markdown}}      the whole item as a Markdown document
//   {{text}}          a few plain lines: title, when and where, summary
//   {{blocks}}        the document as a flat list of typed blocks, for Google Docs, Notion and the like
//   {{doc.title}}     a document title ("2027-02-07 · Topic", with the kind's prefix)
//   {{doc.subfolder}} the schedule's name, if it was recorded during one
//   {{bee}}           the object exactly as the Bee CLI returned it

import { about, utterances, wordCount, speakerOf, iso, systemTimeZone, TYPES } from "./items.mjs";

const cap = (s) => String(s ?? "").replace(/^./, (c) => c.toUpperCase());
const lazy = (obj, name, build) => {
  let done = false, value;
  Object.defineProperty(obj, name, { enumerable: false, get() { if (!done) { value = build(); done = true; } return value; } });
};

/** Lines of Bee's summary as blocks: bullets, headings, paragraphs. */
function summaryBlocks(summary) {
  const out = [];
  for (const l of (summary || "(no summary)").trim().split(/\r?\n/)) {
    const b = l.match(/^\s*[-*•]\s+(.*)/);
    const h = l.match(/^\s*#{1,6}\s+(.*)/);
    if (b) out.push({ type: "bullet", text: b[1].replace(/\*\*/g, "") });
    else if (h) out.push({ type: "heading", text: h[1].replace(/\*\*/g, "") });
    else if (l.trim()) out.push({ type: "text", text: l.trim().replace(/\*\*/g, "") });
  }
  return out;
}

const dropDoubleBlanks = (lines) => lines.filter((x, i, arr) => !(x === "" && arr[i - 1] === ""));

// ---------------------------------------------------------------- conversations

/**
 * decision: { route, kind, kindHint, why, schedule: { name } | null, place: { name } | null }
 * options:  the destination's own: { transcript: false, maxTranscriptChars: 80000 }
 */
export function conversationEnvelope(c, decision, cfg, {
  destination = null, options = {}, nowMs = Date.now(), attempt = 1, resend = false, queuedAt = null,
} = {}) {
  const a = about(c, cfg.timeZone);
  const utts = utterances(c);
  const withTranscript = options.transcript !== false;

  let lines = utts.map((u) => ({ speaker: speakerOf(u), text: u.text.trim(), at: iso(u.spoken_at) }));
  let transcriptText = lines.map((l) => `${l.speaker ?? "?"}: ${l.text}`).join("\n");
  let truncated = false;
  const max = Number(options.maxTranscriptChars);
  if (max > 0 && transcriptText.length > max) {
    truncated = true;
    let used = 0;
    lines = lines.filter((l) => (used += `${l.speaker ?? "?"}: ${l.text}`.length + 1) <= max + 1);
    transcriptText = `${transcriptText.slice(0, max)}\n[… transcript cut at ${max} characters]`;
  }

  const kind = decision.kind ?? decision.kindHint ?? null;
  const kindCertain = Boolean(decision.kind);
  const k = kind ? cfg.kinds?.[kind] ?? {} : null;
  const kindLabel = kind ? k.label ?? cap(kind) : null;
  const loc = c.primary_location ?? null;
  const placeName = decision.place?.name ?? null;
  const why = decision.why ?? "";
  // "override from the console (memo)" names the kind already: the label takes its place, not a second pair of brackets.
  const whyBare = kind && why.endsWith(` (${kind})`) ? why.slice(0, -(kind.length + 3)) : why;
  const key = `conversation-${c.id}`;

  const env = {
    event: "bee.conversation",
    type: "conversation",
    id: String(c.id),
    delivery_id: `${key}:${destination ?? "-"}:${queuedAt ? Date.parse(queuedAt) || queuedAt : nowMs}`,
    attempt,
    sent_at: new Date(nowMs).toISOString(),
    route: decision.route ?? null,
    destination,
    resend: Boolean(resend),
    kind,
    kind_certain: kind ? kindCertain : null,
    kind_label: kindLabel,
    kind_note: k?.note ?? null,
    why,
    why_text: kindCertain && kindLabel ? `${whyBare} (${kindLabel.toLowerCase()})` : why,
    title: a.topic,
    summary: (c.summary || c.short_summary || "").trim(),
    started_at: a.startedAt,
    ended_at: a.endedAt,
    day: a.day,
    when: a.when,
    minutes: a.minutes,
    time_zone: cfg.timeZone ?? systemTimeZone(),
    place: placeName || loc ? {
      name: placeName,
      address: loc?.address ?? null,
      latitude: loc?.latitude ?? null,
      longitude: loc?.longitude ?? null,
    } : null,
    place_text: placeName ? `${placeName}${a.where ? ` (${a.where})` : ""}` : (a.where || "unknown"),
    schedule: decision.schedule?.name ? { name: decision.schedule.name } : null,
    words: wordCount(utts),
    speakers: [...new Set(utts.map(speakerOf).filter(Boolean))],
  };
  if (withTranscript) {
    env.transcript = lines;
    env.transcript_text = transcriptText;
    if (truncated) env.transcript_truncated = true;
  }

  lazy(env, "markdown", () => conversationMarkdown(env));
  lazy(env, "text", () => [
    env.title,
    [env.when, env.minutes ? `${env.minutes} min` : "", env.place_text === "unknown" ? "" : env.place_text].filter(Boolean).join(" · "),
    "",
    env.summary,
  ].join("\n").trim());
  lazy(env, "blocks", () => conversationBlocks(env, k));
  lazy(env, "doc", () => ({
    title: `${k?.titlePrefix ?? ""}${env.day} · ${env.title}`,
    blocks: env.blocks,
    subfolder: env.schedule?.name ?? null,
  }));
  lazy(env, "bee", () => c);
  return env;
}

function conversationMarkdown(env) {
  const lines = (env.transcript ?? []).map((l) => `**${l.speaker ?? "?"}:** ${l.text}`);
  if (env.transcript_truncated) lines.push(`_[… transcript cut]_`);
  const facts = [
    `- **Conversation ID:** ${env.id}`,
    `- **When:** ${env.when}${env.minutes ? ` (${env.minutes} min)` : ""}`,
    env.place?.address ? `- **Location:** ${env.place.address}` : "",
    env.place?.name ? `- **Place:** ${env.place.name}` : "",
    env.schedule ? `- **During:** ${env.schedule.name}` : "",
    env.kind ? `- **Type:** ${env.kind_certain ? env.kind_label : `likely ${env.kind}`}` : "",
    `- **Routing:** ${env.why}`,
    env.kind_note ? `- **Note:** ${env.kind_note}` : "",
  ].filter(Boolean);
  return dropDoubleBlanks([
    `# ${env.title}`,
    "",
    ...facts,
    "",
    "## Summary",
    "",
    env.summary || "(no summary)",
    "",
    ...(env.transcript === undefined ? [] : ["## Transcript", "", lines.length ? lines.join("\n\n") : "(no transcript)", ""]),
  ]).join("\n");
}

function conversationBlocks(env, k) {
  const address = env.place?.address ?? "";
  const blocks = [
    { type: "title", text: `${k?.titlePrefix ?? ""}${env.day} · ${env.title}` },
    {
      type: "meta",
      text: [
        env.when,
        env.minutes ? `${env.minutes} min` : "",
        address,
        env.kind && env.kind_certain ? env.kind : "",
        env.schedule ? `during ${env.schedule.name}${env.kind && !env.kind_certain ? ` (likely ${env.kind})` : ""}` : "",
        env.place?.name && !env.schedule ? `at ${env.place.name}` : "",
        `recorded with Bee (conversation ${env.id})`,
      ].filter(Boolean).join(" · "),
    },
  ];

  if (env.kind || env.schedule) {
    blocks.push({ type: "heading", text: (env.kind && k?.heading) || "Context" });
    blocks.push({
      type: "kv",
      label: "Type",
      text: env.kind
        ? env.kind_certain
          ? env.kind_label
          : `Likely ${env.kind} (recorded during ${env.schedule?.name ?? env.place?.name ?? "event"})`
        : `Note (${env.schedule.name})`,
    });
    if (env.schedule) blocks.push({ type: "kv", label: "Event", text: env.schedule.name });
    blocks.push({ type: "kv", label: "When", text: `${env.when}${env.minutes ? ` (${env.minutes} min)` : ""}` });
    if (address) blocks.push({ type: "kv", label: "Location", text: address });
    blocks.push({ type: "kv", label: "Routing", text: env.why });
    if (env.kind && k?.note) blocks.push({ type: "kv", label: k.noteLabel ?? "Note", text: k.note });
  }

  blocks.push({ type: "heading", text: "Summary" }, ...summaryBlocks(env.summary));
  if (env.transcript !== undefined) {
    blocks.push({ type: "heading", text: "Transcript" });
    for (const l of env.transcript) blocks.push({ type: "line", who: l.speaker ?? "Unknown", text: l.text });
  }
  return blocks;
}

// ---------------------------------------------------------------- todos, voice notes, daily summaries, facts

export function simpleEnvelope(type, x, cfg, {
  route = null, destination = null, nowMs = Date.now(), attempt = 1, resend = false, queuedAt = null, timeZone = null,
} = {}) {
  const t = TYPES[type];
  if (!t?.read) throw new Error(`"${type}" isn't something Bee has`);
  const tz = cfg.timeZone ?? timeZone ?? undefined;
  const r = t.read(x, tz);
  const created = r.createdAt ? new Date(r.createdAt) : null;
  const key = `${type}-${x.id}`;
  const env = {
    event: `bee.${type}`,
    type,
    id: String(x.id),
    delivery_id: `${key}:${destination ?? "-"}:${queuedAt ? Date.parse(queuedAt) || queuedAt : nowMs}`,
    attempt,
    sent_at: new Date(nowMs).toISOString(),
    route,
    destination,
    resend: Boolean(resend),
    title: r.title,
    text: r.text,
    created_at: r.createdAt,
    day: created ? created.toLocaleDateString("en-CA", { timeZone: tz }) : "",
    when: created ? created.toLocaleString("en-US", {
      timeZone: tz, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    }) : "",
    time_zone: cfg.timeZone ?? timeZone ?? systemTimeZone(),
    ...r.fields,
  };
  lazy(env, "markdown", () => simpleMarkdown(env, t));
  lazy(env, "blocks", () => [
    { type: "title", text: env.title },
    { type: "meta", text: [env.when, `recorded with Bee (${t.label} ${env.id})`].filter(Boolean).join(" · ") },
    ...summaryBlocks(env.text),
  ]);
  lazy(env, "doc", () => ({ title: env.title, blocks: env.blocks, subfolder: null }));
  lazy(env, "bee", () => x);
  return env;
}

function simpleMarkdown(env, t) {
  const extra = [];
  if (env.type === "todo") {
    extra.push(`- **Done:** ${env.completed ? "yes" : "no"}`);
    if (env.alarm_at) extra.push(`- **Alarm:** ${env.alarm_at}`);
  }
  if (env.type === "fact") {
    if (env.tags?.length) extra.push(`- **Tags:** ${env.tags.join(", ")}`);
    extra.push(`- **Confirmed:** ${env.confirmed ? "yes" : "no"}`);
  }
  if (env.type === "daily" && env.conversations_count != null) extra.push(`- **Conversations:** ${env.conversations_count}`);
  const tail = [];
  if (env.type === "journal") {
    if (env.follow_up) tail.push("## Follow-up", "", env.follow_up, "");
    if (env.todos?.length) tail.push("## Todos", "", ...env.todos.map((x) => `- ${x}`), "");
  }
  if (env.type === "daily" && env.places?.length) tail.push("## Places", "", ...env.places.map((x) => `- ${x}`), "");
  const facts = [`- **${cap(t.label)} ID:** ${env.id}`, env.when ? `- **When:** ${env.when}` : "", ...extra].filter(Boolean);
  return dropDoubleBlanks([`# ${env.title}`, "", ...facts, "", env.text || "(empty)", "", ...tail]).join("\n");
}

// ---------------------------------------------------------------- alerts

/** What an alert destination receives when something is wrong, and again when it is fixed. */
export function alertEnvelope(problem, { status = "open", consoleUrl = null, opened = null, nowMs = Date.now() } = {}) {
  const since = new Date(problem.since);
  const env = {
    event: "bee-router.alert",
    type: "alert",
    status,
    key: problem.key,
    id: problem.key,
    delivery_id: `alert-${problem.key}:${problem.since}:${status}`,
    sent_at: new Date(nowMs).toISOString(),
    title: problem.title,
    body: problem.body,
    since: since.toISOString(),
    since_ms: problem.since,
    since_text: since.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }),
    console_url: consoleUrl,
    opened,
  };
  lazy(env, "text", () => `${status === "resolved" ? "Fixed: " : ""}${env.title}\n\n${env.body}`);
  lazy(env, "markdown", () => `# ${status === "resolved" ? "Fixed: " : ""}${env.title}\n\n${env.body}\n`);
  return env;
}

/** The payload as plain JSON: what a webhook with no body template sends. */
export const plain = (env) => JSON.parse(JSON.stringify(env));
