#!/usr/bin/env node
// The console over made-up data, so the page can be looked at and clicked through:
//
//   node test-support/fixtures/console-fixture.mjs [--port 4750] [--classifier claude-cli|command|none]
//                                          [--trouble] [--empty] [--bee login|down]
//
// It runs the real router and the real console server in a temp folder. Bee is the pretend CLI
// beside this file, and the destinations are pretend services that answer inside this process:
// a request to any other address is refused, so nothing leaves this machine. Every person,
// company, place and conversation below is invented.
//
// The router's clock is ours. It starts four days back, takes in the story below at the moments
// the story says, and from then on is the real clock, so the page reads "Today" and "Yesterday".
//
//   --classifier  who sorts what no rule places: Claude (the default), a program, or nobody
//   --trouble     adds what can go wrong: agent runs that stalled or never started, a destination
//                 that is down, and one taken out of the config with an item still queued for it
//   --empty       a new install with the smallest config: one destination, no rules, nothing taken in
//   --bee         "login": the Bee login has expired. "down": Bee isn't answering
//
// A plain run shows: deliveries to one, two and three destinations, a link, result lines, a
// delivery that failed for good (Retry works), one that is being retried, items waiting for a
// destination whose ${SETTING} is missing, an agent run that is still going, some that finished,
// one that failed (with an alert sent) and one that failed and was dismissed, every reason for
// skipping, todos, a voice note, a daily summary and a fact. Once it is up, the pretend services
// take about a second to answer, and a conversation sent to the agent gets its result line some
// twenty seconds later.

import { createServer } from "node:net";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRouter } from "../../src/router.mjs";
import { startConsole } from "../../src/console.mjs";
import { run } from "../../src/proc.mjs";
import { project, sleep, VENUE, FAKE_CLAUDE, FAKE_CLASSIFIER } from "../helpers.mjs";

const USAGE = "Usage: node test-support/fixtures/console-fixture.mjs [--port 4750] [--classifier claude-cli|command|none] [--trouble] [--empty] [--bee login|down]";
const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const valueOf = (name, fallback) => { const i = argv.indexOf(name); return i < 0 ? fallback : argv[i + 1]; };
if (has("--help") || has("-h")) { console.log(USAGE); process.exit(0); }
// A mistyped option would otherwise start the plain run and look as if it had worked.
const TAKES_VALUE = { "--port": true, "--classifier": true, "--bee": true, "--trouble": false, "--empty": false };
for (let i = 0; i < argv.length; i += 1) {
  if (!Object.hasOwn(TAKES_VALUE, argv[i])) { console.error(`"${argv[i]}" isn't an option.\n${USAGE}`); process.exit(2); }
  if (TAKES_VALUE[argv[i]]) i += 1;
}

const EMPTY = has("--empty");
const TROUBLE = has("--trouble") && !EMPTY;
const PORT = Number(valueOf("--port", 4750));
const SORTER = valueOf("--classifier", EMPTY ? "none" : "claude-cli");
const BEE = valueOf("--bee", "ok");
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535 || !["claude-cli", "command", "none"].includes(SORTER) || !["ok", "login", "down"].includes(BEE)) {
  console.error(USAGE);
  process.exit(2);
}

// ---------------------------------------------------------------- the clock

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T = Date.now();                       // the story ends now
let behind = 4 * DAY;                       // how far the router's clock is behind the real one
const now = () => Date.now() - behind;
const setClock = (t) => { behind = Date.now() - t; };
const dayOf = (t) => { const d = new Date(t); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-"); };

/** The latest weekday at this time of day by which a conversation of this length has ended. */
function lastWeekdayAt(hour, minute, minutes) {
  const d = new Date(T);
  d.setHours(hour, minute, 0, 0);
  while ([0, 6].includes(d.getDay()) || d.getTime() + (minutes + 5) * MIN > T) d.setDate(d.getDate() - 1);
  return d.getTime() - T;
}

// ---------------------------------------------------------------- the story

const HOME = { address: "14 Example Lane, Springfield", latitude: 42.12, longitude: -72.55 };
const OFFICE = { address: "Tailspin Freight, 200 Sample Avenue, Springfield", latitude: 42.08, longitude: -72.62 };
const GYM = { address: "Summit Climbing, 31 Sample Road, Springfield", latitude: 42.14, longitude: -72.57 };

// Jo wears the Bee. "?" is a voice Bee didn't recognise.
//   at       when it started, counted from now
//   sorter   what the pretend classifier answers if it is asked: a route, "nothing", "noise" or "unsure"
//   agent    what the pretend agent does with it: ["ok", its last line], ["failed", why], ["running"] or ["none"]
//   crm      the CRM's result line
//   refuse   what a service answers while the story is told: { host: [status, text] }. Afterwards it accepts.
const TALKS = [
  // ---- three days ago
  {
    // The agent's run died. That was dealt with by hand and dismissed from the console half an hour later.
    id: 7000, at: -76 * HOUR, minutes: 4, sorter: "Personal",
    title: "Renewing the library books",
    summary: "The library books are due on Thursday. Jo renews most of them online and returns the two that are finished.",
    lines: [
      "Sam: The library books are due on Thursday, and two of them we have finished.",
      "Jo: I will renew the rest online tonight and drop those two off on the way to work.",
    ],
    agent: ["failed", "interrupted"], dismissed: true,
  },
  {
    id: 7001, at: -74 * HOUR, minutes: 22,
    title: "Kickoff with the Contoso onboarding team",
    summary: "Kickoff call with Contoso's onboarding team about the January go-live.\n\n## Decisions\n- Go-live moves to the week of January 11\n- Contoso sends its carrier list by Friday\n\n## To do\n- **Jo:** share the onboarding checklist today",
    lines: [
      "Jo: Bee work. Thanks for making the time, I know this week is full for everyone.",
      "?: No problem. We would like to go live the week of January eleventh, if the carrier list is ready by then.",
      "Jo: That works. Send the list by Friday and I will share the onboarding checklist today.",
      "?: Perfect. You will have it by Friday.",
    ],
  },
  {
    id: 7002, at: -71 * HOUR, minutes: 9, where: HOME, sorter: "Personal",
    title: "Vet appointment for Biscuit",
    summary: "Biscuit is due for a check-up and a booster before the end of the month. Sam can take him on Friday morning if it is before ten.\n\n- Ask the vet for Friday at 9:30",
    lines: [
      "Jo: The vet called. Biscuit is due for a check-up and the booster before the end of the month.",
      "Sam: Friday morning works for me. I can take him if it is before ten.",
      "Jo: Then I will ask for nine thirty on Friday.",
    ],
    agent: ["ok", "Booked Biscuit’s check-up for Friday at 9:30 and put it on the shared calendar."],
  },
  {
    id: 7003, at: -69 * HOUR, minutes: 3, sorter: "nothing",
    title: "Ordering lunch at the counter",
    summary: "Ordering a sandwich to go.",
    lines: [
      "?: What can I get you today?",
      "Jo: A turkey sandwich and a sparkling water, please, and could I have it to go? I need to be back at my desk in ten minutes.",
      "?: Sure, that will be right out.",
    ],
  },

  // ---- two days ago
  {
    id: 7004, at: -52 * HOUR, minutes: 6, where: GYM,
    title: "Swapping belay partners for Thursday",
    summary: "Thursday's climbing session moves to 6:30. Jo belays for Nadia this week.",
    lines: [
      "?: Can we move Thursday to six thirty? I have a late meeting.",
      "Jo: Six thirty is fine. I will belay for you this week and we swap next time.",
      "?: Deal. I will bring the long rope.",
    ],
    agent: ["ok", "Moved Thursday’s climbing to 6:30 in the calendar."],
  },
  {
    id: 7005, at: -49 * HOUR, minutes: 8,
    title: "Call with the accountant about the refund",
    summary: "A call about this year's tax refund.",
    lines: [
      "Jo: Before we start, this one is off the record, please.",
      "?: Of course. So, about the refund: the amended return went in last week and you should hear back within a month.",
      "Jo: Good. Let's talk again when the letter arrives.",
    ],
  },
  {
    id: 7006, at: -47 * HOUR, minutes: 1,
    title: "Pick up the dry cleaning before six",
    summary: "A reminder to pick up the dry cleaning before six tomorrow.",
    lines: ["Jo: Bee memo. Pick up the dry cleaning before six tomorrow."],
    agent: ["ok", "Reminder set for tomorrow at 5:15 PM: pick up the dry cleaning."],
  },

  // ---- yesterday, at the expo
  {
    id: 7007, at: -28 * HOUR, minutes: 14, where: VENUE,
    title: "Northwind Traders wants a pilot in March, with two warehouses and a go-live before the spring peak",
    summary: "Dana from Northwind Traders stopped by the booth. They run two warehouses on spreadsheets and want a pilot before the spring peak.\n\n## What they need\n- A pilot in March, starting with the Riverside warehouse\n- Carrier rates imported from their spreadsheets\n- A price for 25 users by next Wednesday\n\n## Next steps\n- **Jo:** send pricing and the pilot plan by Wednesday\n- **Dana:** introduce the operations lead",
    lines: [
      "?: Hi, I am Dana, I run operations at Northwind Traders. Your sign says you replace spreadsheets.",
      "Jo: That is the idea. How are you scheduling carriers today?",
      "?: Two warehouses, one shared spreadsheet, and a lot of phone calls. It falls apart every spring.",
      "Jo: When does the spring peak start for you?",
      "?: Middle of April. So if we tried something, it would have to run in March.",
      "Jo: A March pilot is doable if we start with one warehouse. Which one hurts more?",
      "?: Riverside. It has the most carriers and the oldest process.",
      "Jo: Then we start there. We can import your carrier rates straight from the spreadsheet.",
      "?: That would save us weeks. How many people can use it during the pilot?",
      "Jo: As many as you need. Most teams your size start with about twenty-five.",
      "?: Twenty-five sounds right. What would that cost?",
      "Jo: I will send you pricing and a pilot plan by Wednesday.",
      "?: Good. I will introduce you to our operations lead, she will want to see it.",
      "Jo: Perfect. Thanks for stopping by, Dana.",
    ],
    crm: "Lead created: Northwind Traders",
  },
  {
    id: 7008, at: -27.5 * HOUR, minutes: 4, where: VENUE, sorter: "noise",
    title: "Announcements over the hall speakers",
    summary: "Public announcements in the exhibition hall.",
    lines: ["?: Attention exhibitors, the keynote in hall B starts in ten minutes. Please keep the aisles clear, and remember that the loading dock closes at six tonight."],
  },
  {
    // Text that would be markup if the page didn't escape it.
    id: 7009, at: -26 * HOUR, minutes: 11, where: VENUE,
    title: "Fabrikam asks for a quote: 40 seats & a <2 week> rollout",
    summary: "Lee from Fabrikam wants a quote for 40 seats & a rollout in under two weeks (\"<2 weeks>\" in their words).\n\n- Send the quote by Monday\n- They compare us with one other vendor",
    lines: [
      "Jo: Bee prospect. So it is forty seats to start, and the rollout has to be done in under two weeks?",
      "?: Yes. We are comparing you with one other vendor, and speed matters more than price. <b>Really</b>.",
      "Jo: Understood. You will have a quote from me by Monday.",
    ],
    refuse: { "crm.example.com": [400, "A lead needs a contact email"] },
  },
  {
    // Bee gave it no title, and it is too short to keep.
    id: 7010, at: -25.5 * HOUR, minutes: 1, where: VENUE,
    summary: "A quick hello in the coffee line.",
    lines: ["Jo: Hey Lee, good to see you again. Coffee later?"],
  },
  {
    id: 7011, at: -22 * HOUR, minutes: 17, where: HOME, sorter: "Personal",
    title: "Dinner on Saturday with Priya and Marcus",
    summary: "Priya and Marcus come for dinner on Saturday at seven. Sam cooks, Jo gets wine and dessert.\n\n- Marcus doesn't eat shellfish",
    lines: [
      "Sam: Priya and Marcus can do Saturday. Seven o'clock?",
      "Jo: Seven is good. You cook and I get the wine and something for dessert.",
      "Sam: Remember that Marcus doesn't eat shellfish.",
      "Jo: Right. No shellfish, then.",
    ],
    agent: ["ok", "Added dinner with Priya and Marcus on Saturday at 7, and put wine and dessert on the shopping list."],
  },

  // ---- today
  {
    // Recorded while "everything goes to Work as a prospect" was set from the console.
    id: 7012, at: -9 * HOUR + 10 * MIN, minutes: 10,
    title: "Wingtip Toys: an introduction over breakfast",
    summary: "Met Arjun from Wingtip Toys at breakfast. They ship most of their volume in ten weeks and are unhappy with their current tool.\n\n- Wants a demo in January",
    lines: [
      "?: We ship most of our volume in ten weeks, and the tool we have cannot keep up with that.",
      "Jo: That is exactly the kind of peak we plan for. Could I show you a demo in January?",
      "?: January works. Send me a few dates.",
    ],
    crm: "Lead created: Wingtip Toys",
  },
  {
    // Recorded while the console was paused.
    id: 7013, at: -8 * HOUR + 5 * MIN, minutes: 5,
    title: "Talking through the parking options",
    summary: "Small talk about where to park near the venue.",
    lines: [
      "?: The garage on the corner is full by nine, so I would try the lot behind the hall.",
      "Jo: Good to know. I will try that one tomorrow.",
    ],
  },
  ...(TROUBLE ? [
    {
      id: 7014, at: -6 * HOUR, minutes: 7, sorter: "Personal",
      title: "The neighbour's quote for the fence",
      summary: "The neighbour got a quote for replacing the shared fence and suggests splitting the cost.",
      lines: [
        "?: I got a quote for the fence, it comes to about eighteen hundred for the whole length.",
        "Jo: That sounds fair. We are happy to split it. When would they start?",
        "?: Early spring, as soon as the ground has thawed.",
      ],
      agent: ["none"],      // never starts: the router calls that missing
    },
    {
      id: 7015, at: -5 * HOUR, minutes: 9, where: HOME, sorter: "Personal",
      title: "Insurance renewal options",
      summary: "The home insurance renews next month. Two options: keep the current plan, or raise the deductible and pay about a fifth less.",
      lines: [
        "Sam: The renewal letter came. We can keep the plan as it is, or raise the deductible and pay about a fifth less.",
        "Jo: Let's look at what we claimed in the last five years before we decide.",
        "Sam: Nothing, as far as I remember.",
      ],
      agent: ["running"],   // never ends: the router calls that stalled
    },
  ] : []),
  {
    id: 7016, at: -3.5 * HOUR, minutes: 12, sorter: "unsure",
    title: "Planning the cabin weekend",
    summary: "Plans for a weekend at the cabin in February: who drives, what to bring, and whether the dog comes along.",
    lines: [
      "Sam: If we leave Friday at four we are at the cabin before dark.",
      "Jo: I can take Friday afternoon off. Does Biscuit come along, or do we ask the sitter?",
      "Sam: Let's ask the sitter. The cabin has no fence.",
    ],
    agent: ["failed", "timeout"],
  },
  {
    id: 7017, at: -2 * HOUR, minutes: 2,
    title: "Idea: let carriers onboard themselves",
    summary: "An idea for the product: a page where a carrier enters its own lanes and rates, so onboarding doesn't wait for a call.",
    lines: [
      "Jo: Bee idea. What if carriers could onboard themselves? A page where they enter their own lanes and rates, and we only review it.",
      "Jo: That would take a week out of every rollout.",
    ],
  },
  {
    id: 7018, at: lastWeekdayAt(10, 30, 31), minutes: 31, where: OFFICE,
    title: "Roadmap review: carrier integrations",
    summary: "Reviewed the first-quarter roadmap for carrier integrations with the product team.\n\n- Rate import ships in January\n- Tracking webhooks move to February\n- Jo collects the three carriers the expo leads ask for most",
    lines: [
      "?: Rate import is on track for January. Tracking webhooks slip to February.",
      "Jo: That is fine as long as rate import holds. Which carriers do we build first?",
      "?: Tell us which three your prospects ask for most and we start there.",
      "Jo: I will have that list after the expo.",
    ],
  },
  {
    id: 7019, at: -75 * MIN, minutes: 18, where: VENUE,
    title: "Contoso Cold Chain: follow-up on the pilot pricing",
    summary: "Follow-up with Mei from Contoso Cold Chain at the booth. The pilot price is fine; they want temperature alerts included.\n\n- Add temperature alerts to the pilot scope",
    lines: [
      "?: The pilot price works for us. The one thing we need in it is the temperature alerts.",
      "Jo: We can include those in the pilot. I will update the scope and send it tonight.",
      "?: Then I think we have a deal.",
    ],
    crm: "Lead updated: Contoso Cold Chain",
  },
  {
    id: 7020, at: -24 * MIN, minutes: 9, sorter: "Work",
    title: "Contoso wants the API docs before signing",
    summary: "Contoso's IT lead wants to read the API documentation before the contract is signed.\n\n- Send the API docs and a sandbox key",
    lines: [
      "?: Before we sign, our IT lead wants to read the API documentation and try it in a sandbox.",
      "Jo: Of course. I will send the docs and a sandbox key this afternoon.",
    ],
    refuse: { "docs.example.com": [409, "The document is being edited"] },
  },
  {
    id: 7021, at: -11 * MIN, minutes: 2,
    title: "Dentist moved to the 14th",
    summary: "The dentist appointment moves to the 14th at 8:30.",
    lines: ["Jo: Bee remind me. The dentist moved my appointment to the fourteenth at eight thirty, put that in the calendar."],
    agent: ["running"],
  },
  ...(TROUBLE ? [{
    id: 7022, at: -6 * MIN, minutes: 3,
    title: "Call the landlord about the heating",
    summary: "A note to call the landlord about the heating in the hallway.",
    lines: ["Jo: Bee personal. Call the landlord about the heating in the hallway, it has been off since Tuesday."],
    agent: ["none"],        // not started yet: the router calls that pending
  }] : []),
];

const TODOS = [
  // Longer than the 90 characters the router keeps of a title.
  // Ticked off in Bee a day after the router took it in: the row shows it as Bee has it now.
  { id: 301, at: -68 * HOUR, doneAt: -40 * HOUR, text: "Send Contoso the onboarding checklist, the carrier list template and the sandbox credentials before Friday" },
  { id: 302, at: -3 * HOUR, alarm: 21 * HOUR, text: "Book the dog sitter for the cabin weekend" },
  ...(TROUBLE ? [{ id: 303, at: -44 * MIN, text: "Renew the parking permit" }] : []),
];
const NOTES = [{
  id: 41, at: -25 * HOUR,
  text: "remember to send the booth photos to marketing and ask about the banner for the spring event",
  clean: "Send the booth photos to marketing, and ask about the banner for the spring event.",
  reply: "Got it. I added a todo for the photos.",
  followUp: "Do you want a reminder about the banner a week before the spring event?",
  todos: ["Send the booth photos to marketing"],
}];
const FACTS = [{ id: 88, at: -73 * HOUR, text: "Biscuit is allergic to chicken." }];
const DAILIES = [{
  id: 12, at: -9.5 * HOUR,
  short: "A day on the expo floor, then dinner plans at home.",
  text: "Spent the day at the Riverside Freight Expo and met Northwind Traders and Fabrikam, who both want pricing. In the evening, planned Saturday's dinner with Sam.",
  email: "Two threads are waiting for an answer:\n- Contoso asked for onboarding dates\n- The hotel sent the invoice for the expo",
}];

/** A conversation as `bee conversations get` prints it. */
function conversation(t) {
  const start = T + t.at, end = start + t.minutes * MIN;
  const gap = (end - start) / (t.lines.length + 1);
  return {
    id: t.id, start_time: start, end_time: end, device_type: "Bee", state: "COMPLETED",
    ...(t.title ? { short_summary: t.title } : {}),
    summary: t.summary,
    primary_location: t.where ?? null,
    transcriptions: [{
      id: 1, realtime: false,
      utterances: t.lines.map((line, i) => {
        const cut = line.indexOf(": ");
        const who = line.slice(0, cut);
        return { id: i + 1, spoken_at: Math.round(start + (i + 1) * gap), speaker: who === "?" ? "Unknown" : who, text: line.slice(cut + 2) };
      }),
    }],
  };
}

// ---------------------------------------------------------------- the pretend classifier

const verdicts = new Map(TALKS.filter((t) => t.title && t.sorter).map((t) => [t.title, t.sorter]));

/**
 * Runs a program for the router. The classifier's question is answered here, from the story, so no
 * program is started for it (and the real `claude` never is). Everything else, which is the
 * pretend Bee CLI, runs as usual.
 */
function pretendRun(cmd, args = [], options = {}) {
  const schemaAt = args.indexOf("--json-schema");
  if (schemaAt >= 0) {      // asked the way `claude -p` is, and answered in the shape it prints
    const input = String(options.input ?? "");
    const verdict = [...verdicts].find(([title]) => input.includes(`Summary: ${title}\n`))?.[1] ?? "unsure";
    const schema = JSON.parse(args[schemaAt + 1]);
    const structured_output = schema.properties.noise
      ? { noise: verdict === "noise", confident: true }
      : {
        space: ["noise", "nothing"].includes(verdict) ? "Nothing" : verdict === "unsure" ? schema.properties.space.enum[0] : verdict,
        confident: verdict !== "unsure",
      };
    return Promise.resolve(JSON.stringify({ type: "result", is_error: false, result: "", structured_output }));
  }
  if (args.includes(FAKE_CLASSIFIER)) {   // asked the way a "command" classifier is
    const q = JSON.parse(options.input);
    const verdict = [...verdicts].find(([title]) => title.startsWith(q.conversation.title))?.[1] ?? "unsure";
    if (q.question === "noise") return Promise.resolve(JSON.stringify({ noise: verdict === "noise", confident: true }));
    return Promise.resolve(JSON.stringify({
      route: ["noise", "nothing"].includes(verdict) ? q.nothing : verdict === "unsure" ? q.routes[0].name : verdict,
      confident: verdict !== "unsure",
    }));
  }
  return run(cmd, args, options);
}

const classifierConfig = () => ({
  "claude-cli": { type: "claude-cli", command: ["node", FAKE_CLAUDE] },
  command: { type: "command", run: ["node", FAKE_CLASSIFIER] },
  none: { type: "none" },
}[SORTER]);

// ---------------------------------------------------------------- the pretend destinations

let live = false;             // the story has been told: answer the way a service would, a little slowly
let incidents = 0;
const down = new Set();       // hosts that answer 503
const crmSays = new Map(TALKS.filter((t) => t.crm).map((t) => [String(t.id), t.crm]));
const refusals = new Map(TALKS.flatMap((t) => Object.entries(t.refuse ?? {}).map(([host, answer]) => [`${host}/${t.id}`, answer])));

const SERVICES = {
  "docs.example.com": ({ body }) => (body.ping ? { ok: true, folder: "Team notes" } : { ok: true, url: `https://docs.example.com/d/${body.type}-${body.id}` }),
  "crm.example.com": ({ body }) => ({ ok: true, message: crmSays.get(String(body.id)) ?? `Lead saved: ${body.title}` }),
  "tasks.example.com": ({ body }) => ({ ok: true, message: { todo: "Added to Today", journal: "Filed under Notes" }[body.type] ?? "Saved" }),
  "agent.example.com": ({ url, body }) => {
    if (url.pathname === "/health") return { status: "ok" };
    agentRun(body.id, body.title);
    return { status: "accepted" };
  },
  "pager.example.com": ({ body }) => (body.status === "resolved" ? { ok: true } : { id: `INC-${++incidents}` }),
  "board.example.com": () => ({ ok: true }),
  "tracker.example.com": () => ({ ok: true }),
};

/** What the router uses for fetch. Only the pretend services exist: any other address refuses the connection. */
async function pretendFetch(input, init = {}) {
  const url = new URL(String(input));
  const service = SERVICES[url.hostname];
  if (!service) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect ECONNREFUSED ${url.host}`), { code: "ECONNREFUSED" }) });
  if (live) await sleep(800);
  let body = null;
  try { body = JSON.parse(init.body); } catch {}
  const refused = !live && body?.id != null ? refusals.get(`${url.hostname}/${body.id}`) : null;
  const [status, answer] = down.has(url.hostname) ? [503, "Service Unavailable"] : refused ?? [200, service({ url, body: body ?? {} })];
  const text = typeof answer === "string";
  return new Response(text ? answer : JSON.stringify(answer), { status, headers: { "Content-Type": text ? "text/plain" : "application/json" } });
}

// The agent keeps its runs where Hermes does, in a SQLite file. The router reads it to tell how a run went.
let db = null, runs = 0;
const agentDoes = new Map(TALKS.filter((t) => t.agent).map((t) => [String(t.id), t.agent]));

async function openAgentDb(dir) {
  let sqlite;
  try { sqlite = await import("node:sqlite"); } catch { return; }   // a Node without it: deliveries to the agent just read "Delivered"
  mkdirSync(join(dir, "agent"), { recursive: true });
  db = new sqlite.DatabaseSync(join(dir, "agent", "state.db"));
  db.exec(`create table sessions (id text primary key, source text, started_at real, ended_at real, end_reason text);
           create table messages (id integer primary key autoincrement, session_id text, role text, content text, finish_reason text);`);
}

/** The agent takes a conversation. During the story a run ends at once; afterwards it takes twenty seconds. */
function agentRun(id, title) {
  if (!db) return;
  const [outcome, text] = agentDoes.get(String(id)) ?? ["ok", "Filed it. Nothing to follow up."];
  agentDoes.delete(String(id));   // sent again from the page, it just works
  if (outcome === "none") return;
  const session = `run-${++runs}`;
  const say = db.prepare("insert into messages (session_id, role, content, finish_reason) values (?, ?, ?, ?)");
  db.prepare("insert into sessions values (?, ?, ?, ?, ?)").run(session, "webhook", now() / 1000 + 1, null, null);
  say.run(session, "user", `A Bee conversation just finished.\nConversation ${id}: ${title}`, null);
  if (outcome === "running") return;
  const end = () => {
    if (!db) return;
    if (outcome === "ok") say.run(session, "assistant", text, "stop");
    db.prepare("update sessions set ended_at = ?, end_reason = ? where id = ?").run(now() / 1000 + 2, outcome === "ok" ? "webhook_complete" : text, session);
  };
  if (live) setTimeout(end, 20_000).unref(); else end();
}

// ---------------------------------------------------------------- the config

const ENV = { DOCS_TOKEN: "docs-token-made-up-1234", CRM_TOKEN: "crm-token-made-up-5678", ASSISTANT_SECRET: "assistant-secret-made-up-9012" };

const fullConfig = () => ({
  about: "Runs partnerships at Tailspin Freight, a logistics software company. Lives with Sam and a dog called Biscuit.",
  destinations: {
    Docs: { type: "webhook", url: "https://docs.example.com/hooks/bee", headers: { Authorization: "Bearer ${DOCS_TOKEN}" }, response: { link: "url" }, check: { body: { ping: true }, detail: "folder" } },
    CRM: { type: "webhook", url: "https://crm.example.com/api/leads", headers: { Authorization: "Bearer ${CRM_TOKEN}" }, response: { result: "message" } },
    // An agent whose runs can be followed. The limits are long, so "still going" stays that way while you look.
    Assistant: { type: "hermes", url: "https://agent.example.com/webhooks/bee", secret: "${ASSISTANT_SECRET}", remote: true, stateDb: "agent/state.db", stallMinutes: 240, missingMinutes: 240 },
    Archive: { type: "file", dir: "archive", subfolder: "{{route}}" },
    Tasks: { type: "webhook", url: "https://tasks.example.com/api/inbox", response: { result: "message" }, check: {} },
    // BOARD_TOKEN is in no .env: what goes here waits until it is.
    "Family board": { type: "webhook", url: "https://board.example.com/api/cards", headers: { Authorization: "Bearer ${BOARD_TOKEN}" } },
    Pager: { type: "webhook", url: "https://pager.example.com/api/incidents", response: { result: "id" }, resolve: true },
    ...(TROUBLE ? { "Old tracker": { type: "webhook", url: "https://tracker.example.com/hook", headers: { Authorization: "Bearer ${TRACKER_TOKEN}" } } } : {}),
  },
  routes: {
    Work: { to: ["Docs", { destination: "CRM", kinds: ["prospect"] }], description: "Customers, prospects, colleagues, the product." },
    Personal: { to: ["Assistant", "Archive", { destination: "Family board", kinds: ["memo"] }], description: "Family, friends, home, health, errands." },
    Inbox: { on: ["todo", "journal"], to: TROUBLE ? ["Tasks", "Old tracker"] : ["Tasks"] },
    Diary: { on: ["daily", "fact"], to: ["Archive"] },
  },
  kinds: {
    prospect: { label: "Prospect / Lead", titlePrefix: "Prospect · ", heading: "Prospect & Context", noteLabel: "For the assistant", note: "Create or update this prospect and draft a follow-up." },
    memo: { label: "Quick voice memo" },
    idea: {},   // no label: the page shows the name
  },
  rules: {
    minWords: 25,
    tagWindowWords: 40,
    fallback: "Personal",
    tags: [
      { phrases: ["off the record", "bee skip"], skip: true },
      { phrases: ["bee prospect", "bee lead"], route: "Work", kind: "prospect" },
      { phrases: ["bee work", "bee for work"], route: "Work" },
      { phrases: ["bee idea"], route: "Work", kind: "idea" },
      { phrases: ["bee remind me", "bee memo"], route: "Personal", kind: "memo" },
      { phrases: ["bee personal"], route: "Personal" },
    ],
    schedules: [
      { name: "Sales kickoff", route: "Work", from: dayOf(T - 20 * DAY), to: dayOf(T - 18 * DAY) },
      { name: "Riverside Freight Expo", route: "Work", kind: "prospect", from: dayOf(T - 2 * DAY), to: dayOf(T + DAY), near: { lat: 42.1014, lng: -72.5899, radiusMeters: 800 } },
      { name: "Partner summit", route: "Work", from: dayOf(T + 12 * DAY), to: dayOf(T + 13 * DAY), timeZone: "Europe/Berlin", hours: "08:00-19:00" },
      { name: "Office hours", route: "Work", days: ["mon", "tue", "wed", "thu", "fri"], hours: "09:00-17:00", filterNoise: false, near: { lat: OFFICE.latitude, lng: OFFICE.longitude, radiusMeters: 300 } },
    ],
    places: [
      { name: "Home", lat: HOME.latitude, lng: HOME.longitude, radiusMeters: 150, route: "Personal", mode: "hint" },
      { name: "Climbing gym", lat: GYM.latitude, lng: GYM.longitude, radiusMeters: 120, route: "Personal", mode: "force" },
    ],
    classifier: classifierConfig(),
  },
  alerts: { to: "Pager", afterMinutes: 30 },
  // Two tries, half an hour apart: the story has a delivery that gave up, and one waiting for its second try.
  delivery: { maxAttempts: 2, backoffSeconds: [1800] },
  bee: { pollSeconds: 30, finalizeGraceSeconds: 120 },
  console: {
    port: PORT,
    quick: [{ label: "Work", route: "Work" }, { label: "Prospects", route: "Work", kind: "prospect" }, { label: "Personal", route: "Personal" }],
  },
});

/** What `bee-router init` would leave you with, more or less: one place to send everything, and no rules. */
const smallestConfig = () => ({
  destinations: { Notes: { type: "file", dir: "notes" } },
  ...(SORTER === "none" ? {} : { rules: { classifier: classifierConfig() } }),
  bee: { pollSeconds: 120, finalizeGraceSeconds: 120 },
  console: { port: PORT },
});

const WORLD = {
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  clusters: [
    { cluster_id: 1, representative_address: HOME.address, latitude: HOME.latitude, longitude: HOME.longitude, visit_count: 212, last_visit_at: T - 3 * HOUR },
    { cluster_id: 2, representative_address: OFFICE.address, latitude: OFFICE.latitude, longitude: OFFICE.longitude, visit_count: 148, last_visit_at: T - 26 * HOUR },
    { cluster_id: 3, representative_address: VENUE.address, latitude: VENUE.latitude, longitude: VENUE.longitude, visit_count: 3, last_visit_at: T - 75 * MIN },
    { cluster_id: 4, representative_address: "", latitude: 42.16, longitude: -72.52, visit_count: 1, last_visit_at: T - 9 * DAY },
  ],
};

// ---------------------------------------------------------------- telling the story

/** Everything that happens, as [when, what]. */
function story(p, router) {
  const steps = [];
  const at = (offset, what) => steps.push([T + offset, what]);
  const bee = (change) => () => p.setWorld(change);

  for (const t of TALKS) at(t.at + (t.minutes + 2) * MIN, bee((w) => w.conversations.push(conversation(t))));
  for (const x of TODOS) {
    at(x.at + MIN, bee((w) => w.todos.unshift({ id: x.id, text: x.text, completed: false, alarm_at: x.alarm == null ? null : T + x.alarm, created_at: T + x.at })));
    if (x.doneAt != null) at(x.doneAt, bee((w) => { w.todos.find((t) => t.id === x.id).completed = true; }));
  }
  for (const x of NOTES) {
    at(x.at + MIN, bee((w) => w.journals.unshift({
      id: x.id, text: x.text, state: "PROCESSED", created_at: T + x.at,
      ai_response: { cleaned_up_text: x.clean, message: x.reply, follow_up: x.followUp, todos: x.todos },
    })));
  }
  for (const x of FACTS) at(x.at + MIN, bee((w) => w.facts.unshift({ id: x.id, text: x.text, tags: ["pets"], confirmed: true, created_at: T + x.at })));
  for (const x of DAILIES) {
    const midnight = new Date(T + x.at); midnight.setHours(0, 0, 0, 0);
    at(x.at + MIN, bee((w) => w.daily_summaries.unshift({
      id: x.id, date_time: midnight.getTime() - 1, created_at: T + x.at, short_summary: x.short, summary: x.text,
      conversations_count: 5, locations: [{ address: VENUE.address }, { address: HOME.address }, { address: OFFICE.address }, { address: GYM.address }],
      email_summary: x.email, calendar_summary: null,
    })));
  }

  // From the console: an hour of "everything is a prospect", then half an hour paused.
  at(-9 * HOUR, () => router.setOverride({ mode: "Work", kind: "prospect", minutes: 60 }));
  at(-8 * HOUR, () => router.setOverride({ mode: "skip", minutes: 30 }));
  // Also from the console: a run the agent didn't finish is dismissed, once the router has seen that it failed.
  for (const t of TALKS.filter((t) => t.dismissed)) {
    at(t.at + (t.minutes + 32) * MIN, async () => { await router.once(); router.dismiss(`run:conversation-${t.id}:Assistant`); });
  }

  if (TROUBLE) {
    // A destination is taken out of the config while a todo is still queued for it.
    at(-50 * HOUR, () => {
      const raw = JSON.parse(readFileSync(p.configPath, "utf8"));
      delete raw.destinations["Old tracker"];
      raw.routes.Inbox.to = ["Tasks"];
      writeFileSync(p.configPath, JSON.stringify(raw, null, 2));
      router.reload();
    });
    at(-45 * MIN, () => down.add("tasks.example.com"));
  }
  return steps.sort((a, b) => a[0] - b[0]);
}

// ---------------------------------------------------------------- running

const portIsFree = (port) => new Promise((resolve) => {
  const probe = createServer();
  probe.once("error", () => resolve(false));
  probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
});

let router = null, server = null, p = null, stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  try { await router?.stop(); } catch {}
  try { server?.closeAllConnections?.(); server?.close(); } catch {}
  try { db?.close(); } catch {}
  db = null;
  await sleep(150);   // the pretend Bee's stream needs a moment to go
  try { p?.cleanup(); } catch {}
  process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

try {
  if (!await portIsFree(PORT)) {
    console.error(`Port ${PORT} is in use. Stop what is using it, or pass --port with another.`);
    process.exit(1);
  }
  p = project({ config: EMPTY ? smallestConfig() : fullConfig(), env: ENV, world: WORLD });
  await openAgentDb(p.dir);

  setClock(T - 4 * DAY);
  router = createRouter(p.load(), { fetch: pretendFetch, run: pretendRun, now, echo: false });
  await router.once();   // the first look at Bee: what is recorded from here on is taken in

  if (!EMPTY) {
    console.log("Taking in four made-up days…");
    for (const [when, what] of story(p, router)) {
      setClock(when);
      await what();
      await router.once();
    }
    setClock(T - 30_000);
    await router.once();
  }
  // With Bee out of reach its live stream fails as well, and says why, as the real CLI does.
  if (BEE !== "ok") p.setWorld((w) => { w.fail = BEE; w.streamFail = BEE === "login" ? 'Not logged in. Run "bee login" first.' : "Stream failed: 503 Service Unavailable"; });

  behind = 0;
  live = true;
  server = startConsole(router, { port: PORT });
  const port = await server.ready;
  if (port == null) throw new Error(router.snapshot().log.at(-1) ?? "the console couldn't start");
  await router.start();

  const feed = router.snapshot().activity;
  const count = (type, one, many = `${one}s`) => {
    const n = feed.filter((x) => x.type === type).length;
    return `${n} ${n === 1 ? one : many}`;
  };
  console.log(`\nBee Router console, over made-up data:\n\n  http://localhost:${port}\n`);
  console.log(`In the feed: ${count("conversation", "conversation")}, ${count("todo", "todo")}, ${count("journal", "voice note")}, ${count("daily", "daily summary", "daily summaries")}, ${count("fact", "fact")}.`);
  console.log(`Its files are in ${p.dir} (removed when this stops). Ctrl-C stops it.`);
} catch (e) {
  console.error(e?.stack ?? String(e));
  await stop(1);
}
