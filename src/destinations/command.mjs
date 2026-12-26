// command: runs a program for each item. Covers a CLI agent (claude -p, codex exec, llm), a script
// of yours, anything that reads standard input.
//
//   "agent": {
//     "type": "command",
//     "run": ["claude", "-p", "File the follow-ups from the conversation on stdin."],
//     "stdin": "markdown",          "json" (default: the whole payload), "markdown", "text", "none", or a template
//     "env": { "API_KEY": "${MY_KEY}" },   optional, added to the program's environment
//     "cwd": "~/notes",                    optional
//     "timeoutSeconds": 300                optional
//   }
//
// The program is started directly, not through a shell, so text from a conversation can't run as
// a command. Placeholders in "run" each become one argument. The item is also described in the
// environment: BEE_ROUTER_EVENT, _TYPE, _ID, _ROUTE, _KIND, _TITLE, _DESTINATION, _DELIVERY_ID.
//
// Exit 0 means delivered; what it printed last becomes the result line (or print JSON
// {"result": "…", "link": "…"}). Exit 75 means "not now, try later" and uses no attempt.

import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { render, checkTemplate, redact } from "../template.mjs";
import { plain } from "../envelope.mjs";
import { run, commandLine, expandHome, ProcessError } from "../proc.mjs";
import { DeliveryError } from "./errors.mjs";

const isObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const FORMATS = ["json", "markdown", "text", "none"];
const TEMPFAIL = 75;

function stdinFor(d, env, opts) {
  const s = d.stdin ?? "json";
  if (s === "json") return JSON.stringify(plain(env));
  if (s === "markdown") return String(env.markdown ?? "");
  if (s === "text") return String(env.text ?? "");
  if (s === "none") return "";
  const out = render(s, env, opts);
  return typeof out === "string" ? out : JSON.stringify(out);
}

function build(d, env, ctx, spec = d) {
  const opts = { env: ctx.env, secrets: ctx.secrets };
  const list = Array.isArray(spec.run ?? d.run) ? (spec.run ?? d.run) : [spec.run ?? d.run];
  // The program's own path may use ~ and {latest}; every other argument is filled from the item.
  const { cmd } = commandLine([list[0]]);
  const args = list.slice(1).map((a) => {
    const v = render(a, env, opts);
    return typeof v === "string" ? v : JSON.stringify(v);
  });
  const extra = Object.fromEntries(Object.entries(render(d.env ?? {}, env, opts)).map(([k, v]) => [k, String(v ?? "")]));
  const vars = {
    BEE_ROUTER_EVENT: env.event ?? "", BEE_ROUTER_TYPE: env.type ?? "", BEE_ROUTER_ID: env.id ?? "",
    BEE_ROUTER_ROUTE: env.route ?? "", BEE_ROUTER_KIND: env.kind ?? "", BEE_ROUTER_TITLE: env.title ?? "",
    BEE_ROUTER_DESTINATION: env.destination ?? d.name ?? "", BEE_ROUTER_DELIVERY_ID: env.delivery_id ?? "",
    ...(env.link ? { BEE_ROUTER_LINK: String(env.link) } : {}),
    ...(env.type === "alert" ? { BEE_ROUTER_STATUS: env.status ?? "" } : {}),
    ...extra,
  };
  const cwd = d.cwd ? resolve(ctx.configDir ?? ".", expandHome(render(d.cwd, {}, opts))) : ctx.configDir;
  return { cmd, args, input: stdinFor({ ...d, stdin: spec.stdin ?? d.stdin }, env, opts), env: vars, cwd };
}

function specFor(d, env) {
  if (env.type !== "alert" || env.status !== "resolved") return d;
  if (!d.resolve) return null;
  return d.resolve === true ? d : { ...d.resolve };
}

export default {
  type: "command",

  validate(d, where) {
    const warnings = [];
    const list = typeof d.run === "string" ? [d.run] : d.run;
    if (!Array.isArray(list) || !list.length || list.some((x) => typeof x !== "string") || !list[0]) {
      throw new Error(`${where}.run: the program and its arguments, like ["claude", "-p", "File this"]`);
    }
    if (d.stdin != null && typeof d.stdin !== "string") throw new Error(`${where}.stdin: one of ${FORMATS.join(", ")}, or a template`);
    if (typeof d.stdin === "string" && !FORMATS.includes(d.stdin) && !/\{\{/.test(d.stdin)) {
      throw new Error(`${where}.stdin: "${d.stdin}" isn't one of ${FORMATS.join(", ")}, and has no {{placeholder}} in it`);
    }
    if (d.env != null && (!isObject(d.env) || Object.values(d.env).some((v) => typeof v !== "string"))) throw new Error(`${where}.env: write it as { "NAME": "value" }`);
    if (d.cwd != null && typeof d.cwd !== "string") throw new Error(`${where}.cwd: a folder`);
    if (d.timeoutSeconds != null && !(d.timeoutSeconds >= 1 && d.timeoutSeconds <= 3600)) throw new Error(`${where}.timeoutSeconds: 1 to 3600`);
    if (d.transcript != null && typeof d.transcript !== "boolean") throw new Error(`${where}.transcript: true or false`);
    if (d.maxTranscriptChars != null && !(d.maxTranscriptChars >= 100)) throw new Error(`${where}.maxTranscriptChars: 100 or more`);
    if (d.resolve != null && d.resolve !== true && d.resolve !== false && !isObject(d.resolve)) throw new Error(`${where}.resolve: true, or { "run": […] } for what to run when an alert is fixed`);
    if (d.delete != null) {
      if (!isObject(d.delete)) throw new Error(`${where}.delete: write it as { "run": […] }`);
      const dlist = typeof d.delete.run === "string" ? [d.delete.run] : d.delete.run;
      if (!Array.isArray(dlist) || !dlist.length || dlist.some((x) => typeof x !== "string") || !dlist[0]) {
        throw new Error(`${where}.delete.run: the program and its arguments`);
      }
      if (d.delete.stdin != null && typeof d.delete.stdin !== "string") throw new Error(`${where}.delete.stdin: one of ${FORMATS.join(", ")}, or a template`);
      if (typeof d.delete.stdin === "string" && !FORMATS.includes(d.delete.stdin) && !/\{\{/.test(d.delete.stdin)) {
        throw new Error(`${where}.delete.stdin: "${d.delete.stdin}" isn't one of ${FORMATS.join(", ")}, and has no {{placeholder}} in it`);
      }
      const dshell = /(^|\/)(sh|bash|zsh|dash|fish|ksh)$/.test(dlist[0]);
      const dscript = dshell ? dlist[dlist.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a)) + 1] : null;
      if (dshell && dscript && /\{\{/.test(dscript)) {
        throw new Error(`${where}.delete.run: a {{placeholder}} inside a shell script would run words from a conversation as commands. Read the item from standard input or from $BEE_ROUTER_ID and the other variables instead`);
      }
    }
    try { checkTemplate([list, d.stdin, d.env, d.cwd, isObject(d.resolve) ? d.resolve : null, isObject(d.delete) ? d.delete : null]); } catch (e) { throw new Error(`${where}: ${e.message}`); }
    // A shell reads its script as code, so a placeholder there would let spoken words run as commands.
    const shell = /(^|\/)(sh|bash|zsh|dash|fish|ksh)$/.test(list[0]);
    const script = shell ? list[list.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a)) + 1] : null;
    if (shell && script && /\{\{/.test(script)) {
      throw new Error(`${where}.run: a {{placeholder}} inside a shell script would run words from a conversation as commands. Read the item from standard input or from $BEE_ROUTER_TITLE and the other variables instead`);
    }
    return warnings;
  },

  ready(d, ctx) {
    commandLine([Array.isArray(d.run) ? d.run[0] : d.run]);
    if (d.cwd) {
      const dir = resolve(ctx?.configDir ?? ".", expandHome(String(render(d.cwd, {}, { env: ctx.env, secrets: ctx.secrets }))));
      if (!existsSync(dir)) throw new Error(`the folder ${d.cwd} isn't there`);
    }
  },

  describe: (d) => `Command · ${String(Array.isArray(d.run) ? d.run[0] : d.run).split("/").at(-1)}`,
  options: (d) => ({ transcript: d.transcript, maxTranscriptChars: d.maxTranscriptChars }),
  canRemove: (d) => Boolean(d.delete),

  async remove(d, delivery, ctx) {
    if (!d.delete) return { skipped: true, detail: "no delete handler configured" };
    const env = {
      event: "bee-router.delete",
      type: delivery.type,
      id: delivery.id,
      key: delivery.key,
      route: delivery.route ?? null,
      kind: delivery.kind ?? null,
      title: delivery.title ?? "",
      destination: d.name,
      delivery_id: `delete:${delivery.key}:${d.name}:${ctx.nowMs?.() ?? Date.now()}`,
      link: delivery.link ?? null,
      result: delivery.result ?? null,
      ref: delivery.ref ?? null,
    };
    const b = build(d, env, ctx, { run: d.delete.run, stdin: d.delete.stdin ?? "json" });
    let out;
    try {
      out = await (ctx.run ?? run)(b.cmd, b.args, { input: b.input, env: b.env, cwd: b.cwd, timeoutMs: (d.timeoutSeconds ?? 300) * 1000 });
    } catch (e) {
      if (e instanceof ProcessError && e.code === TEMPFAIL) throw new DeliveryError(`${d.name} said to try again later`, { transient: true });
      if (e instanceof ProcessError && e.notFound) throw new DeliveryError(e.message, { transient: true });
      throw new DeliveryError(redact(e.message, ctx.secrets));
    }
    const lastLine = out.trim().split(/\r?\n/).filter((l) => l.trim()).at(-1)?.trim().slice(0, 200);
    return { removed: true, detail: lastLine || "exited 0" };
  },

  async deliver(d, env, ctx) {
    const spec = specFor(d, env);
    if (!spec) return { skipped: true };
    const b = build(d, env, ctx, spec);
    let out;
    try {
      out = await (ctx.run ?? run)(b.cmd, b.args, { input: b.input, env: b.env, cwd: b.cwd, timeoutMs: (d.timeoutSeconds ?? 300) * 1000 });
    } catch (e) {
      if (e instanceof ProcessError && e.code === TEMPFAIL) throw new DeliveryError(`${d.name} said to try again later`, { transient: true });
      // A program that isn't there is a setup problem, not this item's fault: wait for it.
      if (e instanceof ProcessError && e.notFound) throw new DeliveryError(e.message, { transient: true });
      throw new DeliveryError(redact(e.message, ctx.secrets));
    }
    const text = out.trim();
    let link = null, result = null;
    try {
      const j = JSON.parse(text);
      if (j && typeof j === "object" && !Array.isArray(j)) {
        if (typeof j.link === "string") link = j.link;
        if (j.result != null) result = String(j.result);
        return { link, result: result?.slice(0, 400) ?? null, detail: "exited 0", ref: j };
      }
    } catch {}
    if (d.result !== false) result = text.split(/\r?\n/).filter((l) => l.trim()).at(-1)?.trim().slice(0, 400) ?? null;
    return { link, result, detail: "exited 0" };
  },

  preview(d, env, ctx) {
    const b = build(d, env, ctx, specFor(d, env) ?? d);
    return { run: [b.cmd, ...b.args], cwd: b.cwd, env: b.env, stdin: b.input };
  },
};
