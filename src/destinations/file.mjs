// file: writes each item as a file. Covers an Obsidian vault, a notes folder, a folder that a
// sync program uploads, an archive an agent can search.
//
//   "notes": {
//     "type": "file",
//     "dir": "~/notes/bee",                       a folder; relative ones start at the config's folder
//     "format": "markdown",                       "markdown" (default), "json" or "text"
//     "filename": "{{day}}-{{id}}-{{title | slug}}",  optional: the file's name, without the ending
//     "subfolder": "{{route}}",                   optional: a folder inside dir, from the item
//     "content": "…{{summary}}…",                 optional: your own template instead of a format
//     "transcript": false                         optional: leave the transcript out
//   }
//
// Files are written for the owner only (0600, folders 0700). Sending an item again overwrites its
// file. When another destination later reports a result for the same item, a Markdown file gets a
// "Results" section with it.

import { mkdirSync, writeFileSync, renameSync, readFileSync, existsSync, unlinkSync, realpathSync, lstatSync } from "node:fs";
import { join, resolve, dirname, basename, sep } from "node:path";
import { render, checkTemplate } from "../template.mjs";
import { plain } from "../envelope.mjs";
import { expandHome } from "../proc.mjs";
import { DeliveryError } from "./errors.mjs";

const EXT = { markdown: ".md", json: ".json", text: ".txt" };
const DEFAULT_NAME = "{{day}}-{{id}}-{{title | slug}}";
const UNDATED_NAME = "{{type}}-{{id}}-{{title | slug}}";
const RESULTS = "\n## Results\n";

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/** One safe file or folder name: no separators, no leading dots, nothing a file system refuses. */
export const safeName = (s) => {
  const out = String(s ?? "")
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^[. ]+/, "").slice(0, 120).replace(/[. ]+$/, "");
  return RESERVED.test(out) ? `_${out}`.slice(0, 120) : out;
};

function target(d, env, ctx) {
  const opts = { env: ctx.env, secrets: ctx.secrets };
  const base = resolve(ctx.configDir ?? ".", expandHome(String(render(d.dir, {}, opts))));
  const sub = d.subfolder ? String(render(d.subfolder, env, opts) ?? "").split(/[\\/]+/).map(safeName).filter(Boolean) : [];
  const format = d.format ?? "markdown";
  // An item Bee gives no date for is named by its type, so sending it again lands on the same file.
  const name = safeName(render(d.filename ?? (env.day ? DEFAULT_NAME : UNDATED_NAME), env, opts)) || `${env.type}-${env.id}`;
  return { base, path: join(base, ...sub, `${name}${d.extension ?? EXT[format]}`), format };
}

function contentFor(d, env, format, ctx) {
  if (d.content !== undefined) {
    const out = render(d.content, env, { env: ctx.env, secrets: ctx.secrets });
    return typeof out === "string" ? out : JSON.stringify(out, null, 2) + "\n";
  }
  if (format === "json") return JSON.stringify(plain(env), null, 2) + "\n";
  if (format === "text") return `${env.text ?? ""}\n`;
  return String(env.markdown ?? "");
}

function writePrivate(path, content) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

export default {
  type: "file",

  validate(d, where) {
    if (typeof d.dir !== "string" || !d.dir.trim()) throw new Error(`${where}.dir: which folder? Like "~/notes/bee"`);
    if (/\{\{/.test(d.dir)) throw new Error(`${where}.dir: the folder is fixed. Use "subfolder" for a part that depends on the item`);
    if (d.format != null && !Object.hasOwn(EXT, d.format)) throw new Error(`${where}.format: one of ${Object.keys(EXT).join(", ")}`);
    for (const k of ["filename", "subfolder", "extension"]) if (d[k] != null && typeof d[k] !== "string") throw new Error(`${where}.${k}: write text`);
    if (d.extension != null && !/^\.[A-Za-z0-9]{1,8}$/.test(d.extension)) throw new Error(`${where}.extension: like ".md"`);
    if (d.transcript != null && typeof d.transcript !== "boolean") throw new Error(`${where}.transcript: true or false`);
    if (d.maxTranscriptChars != null && !(d.maxTranscriptChars >= 100)) throw new Error(`${where}.maxTranscriptChars: 100 or more`);
    try { checkTemplate([d.filename, d.subfolder, d.content]); } catch (e) { throw new Error(`${where}: ${e.message}`); }
    return [];
  },

  describe: (d) => `Files · ${d.dir}`,
  options: (d) => ({ transcript: d.transcript, maxTranscriptChars: d.maxTranscriptChars }),
  canRemove: () => true,

  async remove(d, delivery, ctx) {
    if (!delivery?.link) return { removed: false, detail: "no file path recorded" };
    const opts = { env: ctx.env, secrets: ctx.secrets };
    const base = resolve(ctx.configDir ?? ".", expandHome(String(render(d.dir, {}, opts))));
    const path = resolve(delivery.link);
    const within = (parent, child) => {
      const p = parent.endsWith(sep) ? parent : parent + sep;
      return process.platform === "win32" ? child.toLowerCase().startsWith(p.toLowerCase()) : child.startsWith(p);
    };
    if (!within(base, path)) throw new DeliveryError(`${d.name}: refuses to delete a file outside ${base}`);
    if (!existsSync(path)) return { removed: true, detail: "already gone" };
    const st = lstatSync(path);
    if (!st.isFile()) throw new DeliveryError(`${d.name}: ${path} isn't a regular file`);
    const realBase = realpathSync(base);
    const realParent = realpathSync(dirname(path));
    if (realParent !== realBase && !within(realBase, realParent)) {
      throw new DeliveryError(`${d.name}: refuses to delete through a link outside ${base}`);
    }
    try { unlinkSync(path); }
    catch (e) { throw new DeliveryError(`${d.name} couldn't delete ${path}: ${e.message}`); }
    return { removed: true, detail: `deleted ${basename(path)}` };
  },

  async deliver(d, env, ctx) {
    if (env.type === "alert") throw new DeliveryError(`${d.name} writes files and can't take alerts`);
    const t = target(d, env, ctx);
    if (!t.path.startsWith(t.base.endsWith(sep) ? t.base : t.base + sep)) throw new DeliveryError(`${d.name}: the file would land outside ${t.base}`);
    try { writePrivate(t.path, contentFor(d, env, t.format, ctx)); }
    catch (e) { throw new DeliveryError(`${d.name} couldn't write ${t.path}: ${e.message}`, { transient: e.code === "ENOSPC" || e.code === "EROFS" }); }
    return { link: t.path, result: null, detail: `wrote ${basename(t.path)}` };
  },

  preview(d, env, ctx) {
    const t = target(d, env, ctx);
    return { path: t.path, content: contentFor(d, env, t.format, ctx) };
  },

  /**
   * Adds or replaces the "Results" section of a Markdown file this destination wrote.
   * results: [{ destination, result }]
   */
  annotate(d, path, results) {
    if ((d.format ?? "markdown") !== "markdown" || d.content !== undefined || d.results === false) return false;
    if (!path || !existsSync(path) || !results.length) return false;
    const content = readFileSync(path, "utf8");
    const i = content.indexOf(RESULTS);
    const base = (i >= 0 ? content.slice(0, i) : content).trimEnd();
    writePrivate(path, `${base}\n${RESULTS}\n${results.map((r) => `- **${r.destination}:** ${String(r.result).replace(/\s+/g, " ").trim()}`).join("\n")}\n`);
    return true;
  },
};
