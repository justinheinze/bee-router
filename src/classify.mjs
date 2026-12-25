// The classifier: places a conversation that no rule placed, and tells talk from noise.
//
//   "none"         nothing is asked: what no rule places goes to rules.fallback
//   "claude-cli"   Claude Code's `claude -p`, answering with a fixed JSON shape
//   "command"      any program of yours: the question as JSON on stdin, the answer as JSON on stdout
//
// It is given Bee's summary, the time and the place. It is not given the transcript, unless
// classifier.sees is "transcript".

import { about, utterances, speakerOf } from "./items.mjs";
import { NOTHING, routesFor } from "./rules.mjs";
import { run, commandLine } from "./proc.mjs";

const routeSchema = (names) => ({
  type: "object", additionalProperties: false, required: ["space", "confident"],
  properties: {
    space: { type: "string", enum: [...names, NOTHING] },
    confident: { type: "boolean", description: "False when you can't tell." },
  },
});

const noiseSchema = () => ({
  type: "object", additionalProperties: false, required: ["noise", "confident"],
  properties: {
    noise: { type: "boolean", description: "True only when clearly background noise, TV, ordering food or coffee, or empty small talk." },
    confident: { type: "boolean", description: "False when you can't tell." },
  },
});

const transcriptText = (c) => utterances(c).map((u) => `${speakerOf(u) ?? "?"}: ${u.text.trim()}`).join("\n");

/** The question "which route?", as text. The transcript is in it only when sees is "transcript". */
export function routePrompt(c, cfg, { place = null } = {}) {
  const a = about(c, cfg.timeZone);
  const names = routesFor(cfg, "conversation");
  const described = names.filter((n) => cfg.routes[n]?.description).map((n) => `- ${n}: ${cfg.routes[n].description}`);
  const meta = [
    a.when ? `When: ${a.when}${a.minutes ? ` (${a.minutes} min)` : ""}` : "",
    a.where ? `Location: ${a.where}` : "",
    place ? `Saved place hint: recorded at "${place.name}" (usually ${place.route})` : "",
  ].filter(Boolean);
  return [
    ...(cfg.about ? [`About the user: ${cfg.about}`] : []),
    `Which of the user's spaces does this recorded conversation belong in: ${names.join(", ")}?`,
    ...described,
    `Answer "${NOTHING}" only when there is clearly nothing in it worth keeping: a TV show or video playing, kids playing,`,
    "background chatter, or small talk with no plans, decisions, promises, facts about people, or anything to do.",
    `When in doubt, pick a space, not "${NOTHING}".`,
    "",
    ...meta,
    `Summary: ${c.short_summary ?? ""}\n${c.summary ?? ""}`,
    ...(cfg.rules?.classifier?.sees === "transcript" ? ["", `Transcript:\n${transcriptText(c)}`] : []),
  ].join("\n");
}

/** The question "is this only noise?", asked during a schedule or at a forced place. */
export function noisePrompt(c, cfg, name) {
  const a = about(c, cfg.timeZone);
  const keep = cfg.rules?.classifier?.keepHint ?? "Any real conversation, meeting, follow-up, or idea is NOT noise.";
  return [
    ...(cfg.about ? [`About the user: ${cfg.about}`] : []),
    `This conversation was recorded during "${name}" and is about to be filed.`,
    "Is it clearly background noise with zero useful information: ordering food or coffee, walking past loud chatter, TV or announcements, kids playing, or brief empty small talk?",
    keep,
    "When in doubt, answer noise: false.",
    "",
    a.when ? `When: ${a.when}${a.minutes ? ` (${a.minutes} min)` : ""}` : "",
    a.where ? `Location: ${a.where}` : "",
    `Summary: ${c.short_summary ?? ""}\n${c.summary ?? ""}`,
    ...(cfg.rules?.classifier?.sees === "transcript" ? ["", `Transcript:\n${transcriptText(c)}`] : []),
  ].filter(Boolean).join("\n");
}

/** What a "command" classifier reads on stdin. */
export function commandQuestion(question, c, cfg, { place = null, context = null } = {}) {
  const a = about(c, cfg.timeZone);
  const names = routesFor(cfg, "conversation");
  return {
    question,
    about: cfg.about ?? "",
    routes: names.map((name) => ({ name, description: cfg.routes[name]?.description ?? "" })),
    nothing: NOTHING,
    context,
    conversation: {
      id: String(c.id),
      title: a.topic,
      summary: (c.summary || c.short_summary || "").trim(),
      when: a.when,
      started_at: a.startedAt,
      minutes: a.minutes,
      address: a.where,
      place_hint: place ? { name: place.name, route: place.route } : null,
      ...(cfg.rules?.classifier?.sees === "transcript" ? { transcript_text: transcriptText(c) } : {}),
    },
  };
}

/** Reads a command's answer: JSON, or for a route just its name on a line. */
export function readCommandAnswer(question, stdout, names) {
  const text = String(stdout).trim();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  if (question === "noise") {
    if (j && typeof j === "object") return { noise: Boolean(j.noise), confident: j.confident !== false };
    if (/^(true|yes|noise)$/i.test(text)) return { noise: true, confident: true };
    if (/^(false|no|keep)$/i.test(text)) return { noise: false, confident: true };
    throw new Error(`the classifier answered "${text.slice(0, 80)}", not {"noise": true|false}`);
  }
  const named = j && typeof j === "object" ? j.route : j ?? text.split(/\r?\n/).at(-1).trim();
  const confident = j && typeof j === "object" ? j.confident !== false : true;
  if (named == null || named === "" || String(named).toLowerCase() === NOTHING.toLowerCase() || named === "skip") return { route: NOTHING, confident };
  const match = names.find((n) => n.toLowerCase() === String(named).toLowerCase());
  if (!match) throw new Error(`the classifier answered "${String(named).slice(0, 80)}", which isn't a route (${names.join(", ")})`);
  return { route: match, confident };
}

/**
 * The classifier this config asks for, or null.
 * getConfig is called each time, so a change from the console applies to the next conversation.
 * cwd: the folder the program runs in (the config's folder), so a relative path to a script works from anywhere.
 */
export function createClassifier(getConfig, { runner = run, cwd = undefined } = {}) {
  const settings = () => getConfig().rules?.classifier ?? {};
  const type = () => settings().type ?? "none";

  async function claude(prompt, schema, instruction) {
    const s = settings();
    const { cmd, args } = commandLine(s.command ?? "claude");
    const out = await runner(cmd, [
      ...args, "-p", "--model", s.model ?? "sonnet", "--output-format", "json",
      "--tools", "", "--strict-mcp-config", "--no-session-persistence",
      "--json-schema", JSON.stringify(schema), instruction,
    ], { input: prompt, timeoutMs: (s.timeoutSeconds ?? 240) * 1000, cwd });
    const res = JSON.parse(out);
    if (res.is_error || !res.structured_output) throw new Error(`claude: ${String(res.result).slice(0, 300)}`);
    return res.structured_output;
  }

  async function program(question, c, extra) {
    const cfg = getConfig();
    const s = settings();
    const { cmd, args } = commandLine(s.run);
    const out = await runner(cmd, args, {
      input: JSON.stringify(commandQuestion(question, c, cfg, extra)),
      timeoutMs: (s.timeoutSeconds ?? 120) * 1000,
      cwd,
    });
    return readCommandAnswer(question, out, routesFor(cfg, "conversation"));
  }

  return {
    get enabled() { return type() !== "none"; },
    get label() { return settings().label ?? (type() === "claude-cli" ? "Claude" : "the classifier"); },
    async route(c, { place = null } = {}) {
      const cfg = getConfig();
      if (type() === "claude-cli") {
        const names = routesFor(cfg, "conversation");
        const a = await claude(routePrompt(c, cfg, { place }), routeSchema(names), "Pick the space for the conversation on stdin.");
        return { route: a.space, confident: Boolean(a.confident) };
      }
      if (type() === "command") return program("route", c, { place });
      throw new Error("no classifier");
    },
    async noise(c, name) {
      const cfg = getConfig();
      if (type() === "claude-cli") return claude(noisePrompt(c, cfg, name), noiseSchema(), "Say whether the conversation on stdin is clearly noise.");
      if (type() === "command") return program("noise", c, { context: name });
      throw new Error("no classifier");
    },
  };
}
