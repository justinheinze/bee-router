import test from "node:test";
import assert from "node:assert/strict";
import {
  NOTHING, routesFor, spokenTag, metersBetween, scheduleFor, placeFor, activeOverride, decide, decideSimple, destinationsOf,
} from "../src/rules.mjs";
import { conv, said, words, sample, T0, EXPO, VENUE } from "../test-support/helpers.mjs";

const cfg = sample();
const rules = cfg.rules;
const yes = { label: "Claude", route: async () => ({ route: "Work", confident: true }), noise: async () => ({ noise: false, confident: true }) };

// ---------------------------------------------------------------- spoken tags

test("a skip tag wins wherever it was said, even over a routing tag at the start", () => {
  const filler = words(60);
  const m = spokenTag([
    { id: 1, text: `Bee work, let us review the roadmap. ${filler}` },
    { id: 2, text: `Actually keep this off the record please. ${filler}` },
    { id: 3, text: `Okay sounds good, see you next week. ${filler}` },
  ], rules);
  assert.equal(m.skip, true);
  assert.equal(m.matched, "off the record");
});

test("a routing tag counts at the start or the end, not in the middle", () => {
  const filler = words(60);
  assert.equal(spokenTag([{ id: 1, text: `Bee work. ${filler}` }], rules)?.route, "Work");
  assert.equal(spokenTag([{ id: 1, text: `${filler} and that was bee personal` }], rules)?.route, "Personal");
  assert.equal(spokenTag([{ id: 1, text: `${filler} bee work ${filler}` }], rules), null);
  // The window is rules.tagWindowWords wide.
  assert.equal(spokenTag([{ id: 1, text: `${words(8)} bee work ${filler}` }], { ...rules, tagWindowWords: 5 }), null);
  assert.equal(spokenTag([{ id: 1, text: `${words(8)} bee work ${filler}` }], { ...rules, tagWindowWords: 12 })?.route, "Work");
});

test("what speech recognition makes of \"bee\": \"b work\", \"be work\" at the start of a line, \"hey be personal\"", () => {
  assert.equal(spokenTag([{ id: 1, text: "B work, call with Northwind about EDI" }], rules)?.route, "Work");
  assert.equal(spokenTag([{ id: 1, text: "Be work, call with Northwind about EDI" }], rules)?.route, "Work");
  assert.equal(spokenTag([{ id: 1, text: "Hey be personal, pick up groceries" }], rules)?.route, "Personal");
  assert.equal(spokenTag([{ id: 1, text: "Yeah, that is going to be work to clean the garage." }], rules), null);
  assert.equal(spokenTag([{ id: 1, text: "It will be personal for him, I think." }], rules), null);
});

test("a tag carries its kind, and the first matching tag in the list wins", () => {
  const m = spokenTag([{ id: 1, text: "Bee prospect. Just talked with Robin at Globex about testing next month." }], rules);
  assert.equal(m.route, "Work");
  assert.equal(m.kind, "prospect");
  assert.equal(m.matched, "bee prospect");
  assert.equal(spokenTag([], rules), null);
  assert.equal(spokenTag([{ id: 1, text: "…" }], rules), null);
  assert.equal(spokenTag([{ id: 1, text: "bee work" }], { tags: [] }), null);
});

// ---------------------------------------------------------------- schedules, places, overrides

test("a schedule matches on dates, hours and venue, each read in the schedule's own time zone", () => {
  assert.equal(scheduleFor(conv({ start_time: EXPO, primary_location: VENUE }), cfg)?.name, "Trade Expo 2027");
  // 08:30 in New York: before it opens.
  assert.equal(scheduleFor(conv({ start_time: Date.parse("2027-02-07T13:30:00Z"), primary_location: VENUE }), cfg), null);
  // The day before, and the day after it ends.
  assert.equal(scheduleFor(conv({ start_time: Date.parse("2027-01-09T16:00:00Z"), primary_location: VENUE }), cfg), null);
  assert.equal(scheduleFor(conv({ start_time: Date.parse("2027-02-10T16:00:00Z"), primary_location: VENUE }), cfg), null);
  assert.equal(scheduleFor(conv({ start_time: Date.parse("2027-02-09T20:59:00Z"), primary_location: VENUE }), cfg)?.name, "Trade Expo 2027");
  // Two kilometres away, or nowhere Bee knows.
  assert.equal(scheduleFor(conv({ start_time: EXPO, primary_location: { latitude: 42.1195, longitude: -72.5898 } }), cfg), null);
  assert.equal(scheduleFor(conv({ start_time: EXPO, primary_location: null }), cfg), null);
  assert.equal(scheduleFor(conv({ start_time: undefined, end_time: undefined }), { ...cfg, rules: { ...rules } }), null);
});

test("a schedule can repeat by weekday, and its hours can run past midnight", () => {
  const weekly = sample((c) => {
    c.rules.schedules = [
      { name: "Office hours", route: "Work", days: ["mon", "tue", "wed", "thu", "fri"], hours: "08:30-17:30" },
      { name: "Late shift", route: "Work", days: ["sat"], hours: "22:00-02:00" },
    ];
    return c;
  });
  // Tuesday 09:00 Chicago.
  assert.equal(scheduleFor(conv({ start_time: T0 }), weekly)?.name, "Office hours");
  // Tuesday 18:00 Chicago.
  assert.equal(scheduleFor(conv({ start_time: T0 + 9 * 3_600_000 }), weekly), null);
  // Saturday 6 March 2027, 23:15 Chicago.
  assert.equal(scheduleFor(conv({ start_time: Date.parse("2027-03-07T05:15:00Z") }), weekly)?.name, "Late shift");
  // Saturday 01:30 Chicago: inside the hours, and still Saturday there.
  assert.equal(scheduleFor(conv({ start_time: Date.parse("2027-03-06T07:30:00Z") }), weekly)?.name, "Late shift");
  // Saturday noon.
  assert.equal(scheduleFor(conv({ start_time: Date.parse("2027-03-06T18:00:00Z") }), weekly), null);
  // A one-day schedule: "to" is "from" when left out.
  const oneDay = sample((c) => { c.rules.schedules = [{ name: "Offsite", route: "Work", from: "2027-03-02" }]; return c; });
  assert.equal(scheduleFor(conv({ start_time: T0 }), oneDay)?.name, "Offsite");
  assert.equal(scheduleFor(conv({ start_time: T0 + 86_400_000 }), oneDay), null);
});

test("a place is the closest saved one within its radius", () => {
  const withPlaces = sample((c) => {
    c.rules.places = [
      { name: "Home", lat: 42.1500, lng: -72.5000, radiusMeters: 300, route: "Personal" },
      { name: "Office", lat: 42.1520, lng: -72.5000, radiusMeters: 300, route: "Work", mode: "force" },
    ];
    return c;
  });
  assert.equal(placeFor(conv({ primary_location: { latitude: 42.1501, longitude: -72.5 } }), withPlaces)?.name, "Home");
  assert.equal(placeFor(conv({ primary_location: { latitude: 42.1519, longitude: -72.5 } }), withPlaces)?.name, "Office");
  // Between the two, a little nearer the office.
  assert.equal(placeFor(conv({ primary_location: { latitude: 42.15105, longitude: -72.5 } }), withPlaces)?.name, "Office");
  assert.equal(placeFor(conv({ primary_location: { latitude: 42.25, longitude: -72.5 } }), withPlaces), null);
  assert.equal(placeFor(conv({ primary_location: null }), withPlaces), null);
  assert.ok(Math.abs(metersBetween({ lat: 0, lng: 0 }, { lat: 0, lng: 1 }) - 111_195) < 50);
});

test("a console override covers conversations recorded while it was on, not older ones", () => {
  const setAt = T0, until = T0 + 3_600_000;
  const ov = { mode: "Work", kind: "prospect", setAt: new Date(setAt).toISOString(), until };
  const during = conv({ start_time: setAt - 5 * 60_000, end_time: setAt + 2 * 60_000 });
  const before = conv({ start_time: setAt - 30 * 60_000, end_time: setAt - 10 * 60_000 });
  const after = conv({ start_time: until + 60_000, end_time: until + 120_000 });
  assert.ok(activeOverride(during, ov, setAt + 3 * 60_000));
  assert.equal(activeOverride(before, ov, setAt + 3 * 60_000), null);
  assert.equal(activeOverride(after, ov, until + 180_000), null);
  assert.equal(activeOverride(during, null), null);
  assert.equal(activeOverride(during, { mode: "Work" }), null);
});

// ---------------------------------------------------------------- the decision

test("a spoken tag routes a conversation, kind and all, and beats the word minimum", async () => {
  const c = said("Bee prospect. Just talked with Robin at Globex about testing next month.");
  const r = await decide(c, { cfg });
  assert.equal(r.route, "Work");
  assert.equal(r.kind, "prospect");
  assert.equal(r.kindHint, null);
  assert.equal(r.why, 'said "bee prospect"');
  assert.equal(r.words, 12);
  const memo = await decide(said("Bee remind me to buy milk tomorrow"), { cfg });
  assert.equal(memo.route, "Personal");
  assert.equal(memo.kind, "memo");
});

test("too few words is skipped; a skip tag is skipped whatever else is true", async () => {
  assert.deepEqual(await decide(said("Hello there, how are you?"), { cfg }), { skip: "only 5 words", words: 5, place: null });
  const off = await decide(said(`Bee work. ${words(40)} off the record ${words(40)}`), { cfg, classifier: yes });
  assert.equal(off.skip, 'said "off the record"');
});

test("during a schedule: its route, its kind as a hint, and noise left out when the classifier is sure", async () => {
  const c = conv({ start_time: EXPO, primary_location: VENUE });
  const kept = await decide(c, { cfg, classifier: yes });
  assert.equal(kept.route, "Work");
  assert.equal(kept.kind, null);
  assert.equal(kept.kindHint, "prospect");
  assert.equal(kept.schedule.name, "Trade Expo 2027");
  assert.equal(kept.why, "during Trade Expo 2027");

  const coffee = await decide(c, { cfg, classifier: { ...yes, noise: async () => ({ noise: true, confident: true }) } });
  assert.equal(coffee.skip, "background noise during Trade Expo 2027 (Claude's call)");
  const unsure = await decide(c, { cfg, classifier: { ...yes, noise: async () => ({ noise: true, confident: false }) } });
  assert.equal(unsure.route, "Work");
  const broken = await decide(c, { cfg, classifier: { ...yes, noise: async () => { throw new Error("down"); } } });
  assert.equal(broken.route, "Work");
  // filterNoise: false never asks.
  const noFilter = sample((x) => { x.rules.schedules[0].filterNoise = false; return x; });
  let asked = 0;
  await decide(c, { cfg: noFilter, classifier: { ...yes, noise: async () => { asked++; return { noise: true, confident: true }; } } });
  assert.equal(asked, 0);
  // No classifier: nothing to ask, the schedule decides.
  assert.equal((await decide(c, { cfg })).route, "Work");
});

test("the console override: a route for a while, or a pause; a spoken tag still beats it", async () => {
  const setAt = T0, until = T0 + 3_600_000, now = setAt + 3 * 60_000;
  const short = said("Quick booth hello with Maria", { start_time: setAt - 5 * 60_000, end_time: setAt + 2 * 60_000 });
  const toWork = await decide(short, { cfg, override: { mode: "Work", kind: "prospect", setAt: new Date(setAt).toISOString(), until }, nowMs: now });
  assert.equal(toWork.route, "Work");
  assert.equal(toWork.kind, "prospect");
  assert.equal(toWork.why, "override from the console (prospect)");
  const plain = await decide(short, { cfg, override: { mode: "Work", kind: null, setAt: new Date(setAt).toISOString(), until }, nowMs: now });
  assert.equal(plain.why, "override from the console");

  const paused = { mode: "skip", kind: null, setAt: new Date(setAt).toISOString(), until };
  assert.equal((await decide(conv({ start_time: setAt + 1000 }), { cfg, override: paused, nowMs: now })).skip, "paused from the console");
  const tagged = said("Bee work, follow up with Acme.", { start_time: setAt + 60_000, end_time: setAt + 120_000 });
  assert.equal((await decide(tagged, { cfg, override: paused, nowMs: now })).route, "Work");
  // An override for a route that has since been removed is ignored: the word minimum counts again.
  const gone = { mode: "Hobby", setAt: new Date(setAt).toISOString(), until };
  assert.equal((await decide(conv({ start_time: setAt + 1000 }), { cfg, override: gone, nowMs: now })).route, "Personal");
  assert.equal((await decide(short, { cfg, override: gone, nowMs: now })).skip, "only 5 words");
});

test("overrides that ended still decide for what was recorded under them; across a change, the later one counts", async () => {
  const at = (minutes) => T0 + minutes * 60_000;
  const ov = (mode, from, to, kind = null) => ({ mode, kind, setAt: new Date(at(from)).toISOString(), until: at(to) });
  // Work for twenty minutes, then a pause that was ended at forty. Oldest first, as the router keeps them.
  const pastOverrides = [ov("Work", 0, 20, "prospect"), ov("skip", 20, 40)];
  const recorded = (from, to) => conv({ start_time: at(from), end_time: at(to) });
  const d = (c, more = {}) => decide(c, { cfg, pastOverrides, nowMs: at(45), ...more });

  assert.equal((await d(recorded(5, 15))).why, "override from the console (prospect)");
  assert.equal((await d(recorded(25, 35))).skip, "paused from the console");
  assert.equal((await d(recorded(15, 25))).skip, "paused from the console");   // across the change
  const after = await d(recorded(41, 44));
  assert.equal(after.route, "Personal");
  assert.equal(after.why, "no rule matched");

  // The one that is set comes before any that ended.
  const current = await d(recorded(35, 50), { override: ov("Personal", 45, 90) });
  assert.equal(current.route, "Personal");
  assert.equal(current.why, "override from the console");
  // One for a route that is gone is passed over, for an older one.
  assert.equal((await d(recorded(5, 15), { override: ov("Hobby", 0, 90) })).why, "override from the console (prospect)");
  // Days later, the time it was recorded is what counts, not the time it is looked at.
  assert.equal((await d(recorded(5, 15), { nowMs: at(4 * 24 * 60) })).route, "Work");
});

test("a saved place: \"force\" decides, \"hint\" is passed to the classifier and is the fallback", async () => {
  const withPlaces = sample((c) => {
    c.rules.places = [
      { name: "Home", lat: 42.15, lng: -72.5, radiusMeters: 300, route: "Personal", mode: "hint" },
      { name: "Office", lat: 42.105, lng: -72.59, radiusMeters: 250, route: "Work", mode: "force", kind: "note" },
    ];
    c.rules.fallback = "Work";
    return c;
  });
  const atOffice = conv({ primary_location: { address: "1 Example Plaza", latitude: 42.105, longitude: -72.59 } });
  const forced = await decide(atOffice, { cfg: withPlaces, classifier: yes });
  assert.equal(forced.route, "Work");
  assert.equal(forced.why, "at Office");
  assert.equal(forced.kindHint, "note");
  const noisy = await decide(atOffice, { cfg: withPlaces, classifier: { ...yes, noise: async () => ({ noise: true, confident: true }) } });
  assert.equal(noisy.skip, "background noise at Office (Claude's call)");

  const atHome = conv({ primary_location: { address: "12 Example Street", latitude: 42.1501, longitude: -72.5 } });
  let hinted = null;
  const sure = await decide(atHome, { cfg: withPlaces, classifier: { ...yes, route: async (c, { place }) => { hinted = place; return { route: "Work", confident: true }; } } });
  assert.equal(hinted.name, "Home");
  assert.equal(sure.route, "Work");
  assert.equal(sure.why, "Claude's call (at Home)");
  const unsure = await decide(atHome, { cfg: withPlaces, classifier: { ...yes, route: async () => ({ route: "Work", confident: false }) } });
  assert.equal(unsure.route, "Personal");
  assert.equal(unsure.why, "Claude wasn't sure (used Home)");
  // With no classifier a hinted place is simply where it goes.
  const none = await decide(atHome, { cfg: withPlaces });
  assert.equal(none.route, "Personal");
  assert.equal(none.why, "at Home");
});

test("the classifier: a sure answer is used, \"Nothing\" skips, anything else falls back", async () => {
  const c = conv();
  const sure = await decide(c, { cfg, classifier: yes });
  assert.equal(sure.route, "Work");
  assert.equal(sure.why, "Claude's call");
  const nothing = await decide(c, { cfg, classifier: { ...yes, route: async () => ({ route: NOTHING, confident: true }) } });
  assert.equal(nothing.skip, "nothing worth keeping (Claude's call)");
  const maybeNothing = await decide(c, { cfg, classifier: { ...yes, route: async () => ({ route: NOTHING, confident: false }) } });
  assert.equal(maybeNothing.route, "Personal");
  assert.equal(maybeNothing.why, "Claude wasn't sure");
  const unknown = await decide(c, { cfg, classifier: { ...yes, route: async () => ({ route: "Elsewhere", confident: true }) } });
  assert.equal(unknown.route, "Personal");
  const failed = await decide(c, { cfg, classifier: { ...yes, route: async () => { throw new Error("the model is on holiday"); } } });
  assert.equal(failed.route, "Personal");
  assert.equal(failed.why, "Claude failed (the model is on holiday)");
  // Its name in the reason is its label; a classifier that is switched off isn't asked.
  const named = await decide(c, { cfg, classifier: { ...yes, label: "the sorter" } });
  assert.equal(named.why, "the sorter's call");
  const off = await decide(c, { cfg, classifier: { ...yes, enabled: false } });
  assert.equal(off.why, "no rule matched");
});

test("with no classifier, what no rule places goes to the fallback, or is skipped when there is none", async () => {
  const c = conv();
  assert.deepEqual(await decide(c, { cfg }), { route: "Personal", kind: null, kindHint: null, why: "no rule matched", schedule: null, place: null, words: 31 });
  const none = sample((x) => { x.rules.fallback = null; return x; });
  assert.equal((await decide(c, { cfg: none })).skip, "no rule matched");
  // One route and nothing else written: everything goes there.
  const single = sample((x) => ({ destinations: { hook: { type: "webhook", url: "https://example.com/h" } } }));
  assert.deepEqual(routesFor(single), ["Everything"]);
  const r = await decide(c, { cfg: single });
  assert.equal(r.route, "Everything");
  assert.equal(r.why, "the only route");
});

test("the other types aren't sorted: they go to every route that lists them", () => {
  const multi = sample((c) => {
    c.routes.Personal.on = ["conversation", "todo", "journal"];
    c.routes.Notes = { to: "agent", on: ["journal", "daily"] };
    return c;
  });
  assert.deepEqual(routesFor(multi, "conversation"), ["Work", "Personal"]);
  assert.deepEqual(decideSimple("todo", multi), ["Personal"]);
  assert.deepEqual(decideSimple("journal", multi), ["Personal", "Notes"]);
  assert.deepEqual(decideSimple("daily", multi), ["Notes"]);
  assert.deepEqual(decideSimple("fact", multi), []);
});

test("a route's destinations, and the ones that only take some kinds", () => {
  const c = sample((x) => {
    x.destinations.crm = { type: "webhook", url: "https://crm.example.com/h" };
    x.destinations.log = { type: "webhook", url: "https://log.example.com/h" };
    x.routes.Work.to = ["docs", { destination: "crm", kinds: ["prospect"] }, { destination: "log", kinds: ["none"] }, "docs"];
    return x;
  });
  assert.deepEqual(destinationsOf(c, "Work", "prospect"), ["docs", "crm"]);
  assert.deepEqual(destinationsOf(c, "Work", null), ["docs", "log"]);
  assert.deepEqual(destinationsOf(c, "Work", "memo"), ["docs"]);
  assert.deepEqual(destinationsOf(c, "Personal"), ["agent"]);
  assert.deepEqual(destinationsOf(c, "Nowhere"), []);
});
