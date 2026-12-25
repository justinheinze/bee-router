// Deciding where a conversation goes. First match wins:
//
//   1. a skip tag said anywhere in it ("off the record")
//   2. a pause set from the console
//   3. too few words (rules.minWords)
//   4. a routing tag said at the start or the end ("bee work")
//   5. a route forced from the console for a while
//   6. a schedule: a date range or weekdays, optional hours and venue
//   7. a saved place in "force" mode
//   8. the classifier, from Bee's summary (a place in "hint" mode is passed along)
//   9. rules.fallback
//
// Tags and overrides beat the word minimum, so a short spoken memo still gets through.

import { ms, norm, utterances, wordCount } from "./items.mjs";

/** What the classifier answers when nothing is worth keeping. Not a name a route can have. */
export const NOTHING = "Nothing";

export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** The routes that take a type of item, in config order. */
export const routesFor = (cfg, type = "conversation") =>
  Object.entries(cfg.routes ?? {}).filter(([, r]) => (r.on ?? ["conversation"]).includes(type)).map(([name]) => name);

// ---------------------------------------------------------------- spoken tags

function matchPhrase(phrase, paddedText, uttNorms) {
  const p = norm(phrase);
  if (!p) return false;
  if (paddedText.includes(` ${p} `)) return true;
  if (p.startsWith("bee ")) {
    const rest = p.slice(4);
    if (!rest) return false;
    // Speech recognition often writes "bee <x>" as "b <x>" or "hey be <x>".
    if (paddedText.includes(` b ${rest} `) || paddedText.includes(` hey be ${rest} `)) return true;
    // A bare "be <x>" counts only at the very start of a line, so "…going to be work" never does.
    const startPrefix = `be ${rest}`;
    for (const u of uttNorms) {
      if (u === startPrefix || u.startsWith(`${startPrefix} `) || u === `hey ${startPrefix}` || u.startsWith(`hey ${startPrefix} `)) return true;
    }
  }
  return false;
}

/**
 * The tag that was said, if any.
 * Skip tags are looked for in the whole transcript and win. Routing tags are looked for in the
 * first and last rules.tagWindowWords words (40 unless set).
 */
export function spokenTag(utts, rules = {}) {
  const tags = rules.tags ?? [];
  if (!tags.length || !utts.length) return null;

  const uttNorms = utts.map((u) => norm(u.text)).filter(Boolean);
  const allWords = uttNorms.flatMap((t) => t.split(" ").filter(Boolean));
  if (!allWords.length) return null;

  const fullPadded = ` ${allWords.join(" ")} `;
  for (const tag of tags) {
    if (!tag.skip) continue;
    for (const phrase of tag.phrases ?? []) {
      if (matchPhrase(phrase, fullPadded, uttNorms)) return { ...tag, matched: phrase };
    }
  }

  const n = rules.tagWindowWords ?? 40;
  const edgePadded = ` ${allWords.slice(0, n).join(" ")} | ${allWords.slice(-n).join(" ")} `;
  // The lines that overlap the first or last n words, for the start-of-line "be <x>" check.
  const edgeUtts = [];
  let seen = 0;
  const total = allWords.length;
  for (const u of uttNorms) {
    const len = u.split(" ").filter(Boolean).length;
    const startIdx = seen, endIdx = seen + len;
    seen = endIdx;
    if (startIdx < n || endIdx > Math.max(0, total - n)) edgeUtts.push(u);
  }
  for (const tag of tags) {
    if (tag.skip) continue;
    for (const phrase of tag.phrases ?? []) {
      if (matchPhrase(phrase, edgePadded, edgeUtts)) return { ...tag, matched: phrase };
    }
  }
  return null;
}

// ---------------------------------------------------------------- when and where

function localParts(date, timeZone) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: String(p.weekday).toLowerCase().slice(0, 3) };
}

export function metersBetween(a, b) {
  const r = (d) => (d * Math.PI) / 180, R = 6_371_000;
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** The schedule this conversation started during, if any. */
export function scheduleFor(c, cfg) {
  const start = new Date(ms(c.start_time));
  if (!Number.isFinite(start.getTime())) return null;
  for (const s of cfg.rules?.schedules ?? []) {
    const { day, time, weekday } = localParts(start, s.timeZone ?? cfg.timeZone);
    if (s.from && day < s.from) continue;
    const to = s.to ?? s.from;
    if (to && day > to) continue;
    if (s.days?.length && !s.days.includes(weekday)) continue;
    if (s.hours) {
      const [open, close] = s.hours.split("-").map((x) => x.trim());
      // "22:00-02:00" runs past midnight.
      const inside = open <= close ? (time >= open && time <= close) : (time >= open || time <= close);
      if (!inside) continue;
    }
    if (s.near) {
      const loc = c.primary_location;
      if (!loc || loc.latitude == null || loc.longitude == null) continue;
      if (metersBetween({ lat: loc.latitude, lng: loc.longitude }, s.near) > (s.near.radiusMeters ?? 1000)) continue;
    }
    return s;
  }
  return null;
}

/** The closest saved place this conversation was recorded at, if any. */
export function placeFor(c, cfg) {
  const loc = c.primary_location;
  if (!loc || loc.latitude == null || loc.longitude == null) return null;
  let best = null, bestDist = Infinity;
  for (const p of cfg.rules?.places ?? []) {
    if (p.lat == null || p.lng == null) continue;
    const dist = metersBetween({ lat: loc.latitude, lng: loc.longitude }, p);
    if (dist <= (p.radiusMeters ?? 250) && dist < bestDist) { best = p; bestDist = dist; }
  }
  return best;
}

/** The console override, if it was in force at any point while this conversation was recorded. */
export function activeOverride(c, override, nowMs = Date.now()) {
  if (!override || !override.mode || !override.until) return null;
  const setAtMs = override.setAt ? Date.parse(override.setAt) : 0;
  const convStart = ms(c.start_time) ?? nowMs;
  const convEnd = ms(c.end_time) ?? nowMs;
  return convEnd >= setAtMs && convStart <= override.until ? override : null;
}

// ---------------------------------------------------------------- the decision

/**
 * Where a conversation goes and why.
 *   { skip: "why", words, place }                                        or
 *   { route, kind, kindHint, why, schedule, place, words }
 * kind is certain (a tag or the console said so); kindHint comes from the schedule or place.
 *
 * classifier: { label, route(c, { place }) → { route, confident }, noise(c, name) → { noise, confident } } or null.
 * label is who made the call, for the reason shown to people: "Claude's call".
 */
export async function decide(c, { cfg, override = null, pastOverrides = [], classifier = null, nowMs = Date.now() } = {}) {
  const rules = cfg.rules ?? {};
  const names = routesFor(cfg, "conversation");
  const utts = utterances(c);
  const words = wordCount(utts);
  const tag = spokenTag(utts, rules);
  const place = placeFor(c, cfg);
  // The console override: the one that is set, then the ones that ended (pastOverrides, oldest
  // first), from the latest back, so a conversation recorded across a change follows what was set
  // last. One for a route that has since been removed is passed over.
  const means = (o) => o?.mode === "skip" || names.includes(o?.mode);
  const ov = [override, ...[...pastOverrides].reverse()].find((o) => means(o) && activeOverride(c, o, nowMs)) ?? null;
  if (classifier && classifier.enabled === false) classifier = null;
  const who = classifier?.label ?? "the classifier";

  // A config that only takes todos, say: there is nowhere for a conversation to go, whatever was said.
  if (!names.length) return { skip: "no route takes conversations", words, place };
  if (tag?.skip) return { skip: `said "${tag.matched}"`, words, place };
  if (!tag && ov?.mode === "skip") return { skip: "paused from the console", words, place };
  if (!tag && !ov && words < (rules.minWords ?? 0)) return { skip: `only ${words} words`, words, place };

  if (tag) {
    return { route: tag.route, kind: tag.kind ?? null, kindHint: null, why: `said "${tag.matched}"`, schedule: scheduleFor(c, cfg), place, words };
  }

  if (ov) {
    return {
      route: ov.mode,
      kind: ov.kind ?? null,
      kindHint: null,
      why: ov.kind ? `override from the console (${ov.kind})` : "override from the console",
      schedule: scheduleFor(c, cfg),
      place,
      words,
    };
  }

  const noisy = async (name) => {
    if (!classifier?.noise) return false;
    try {
      const n = await classifier.noise(c, name);
      return Boolean(n?.noise && n?.confident);
    } catch { return false; }   // can't tell: keep it
  };

  const schedule = scheduleFor(c, cfg);
  if (schedule) {
    if (schedule.filterNoise !== false && await noisy(schedule.name)) {
      return { skip: `background noise during ${schedule.name} (${who}'s call)`, words, place };
    }
    return { route: schedule.route, kind: null, kindHint: schedule.kind ?? null, why: `during ${schedule.name}`, schedule, place, words };
  }

  if (place && place.mode === "force") {
    if (place.filterNoise !== false && await noisy(place.name)) {
      return { skip: `background noise at ${place.name} (${who}'s call)`, words, place };
    }
    return { route: place.route, kind: null, kindHint: place.kind ?? null, why: `at ${place.name}`, schedule: null, place, words };
  }

  const fallback = place?.route ?? rules.fallback ?? (names.length === 1 ? names[0] : null);
  const toFallback = (why) => (fallback
    ? { route: fallback, kind: null, kindHint: null, why, schedule: null, place, words }
    : { skip: "no rule matched", words, place });

  // Asked even when there is one route: it can still answer that nothing is worth keeping.
  if (classifier?.route) {
    try {
      const ai = await classifier.route(c, { place });
      if (ai.route === NOTHING && ai.confident) return { skip: `nothing worth keeping (${who}'s call)`, words, place };
      if (ai.confident && names.includes(ai.route)) {
        return { route: ai.route, kind: null, kindHint: null, why: place ? `${who}'s call (at ${place.name})` : `${who}'s call`, schedule: null, place, words };
      }
      return toFallback(place ? `${who} wasn't sure (used ${place.name})` : `${who} wasn't sure`);
    } catch (e) {
      return toFallback(`${who} failed (${String(e.message).slice(0, 80)})`);
    }
  }

  return toFallback(place ? `at ${place.name}` : names.length === 1 ? "the only route" : "no rule matched");
}

/** Todos, voice notes, daily summaries and facts aren't sorted: they go to every route that lists their type. */
export const decideSimple = (type, cfg) => routesFor(cfg, type);

/** The destinations of a route for this kind: [{ destination, options… }]. */
export function destinationsOf(cfg, route, kind = null) {
  const r = cfg.routes?.[route];
  if (!r) return [];
  const seen = new Set();
  const out = [];
  for (const entry of r.to ?? []) {
    const e = typeof entry === "string" ? { destination: entry } : entry;
    if (e.kinds?.length && !e.kinds.includes(kind ?? "none")) continue;
    if (seen.has(e.destination)) continue;
    seen.add(e.destination);
    out.push(e.destination);
  }
  return out;
}
