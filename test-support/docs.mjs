// Reading the docs as data, for the tests that run what the docs show.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers.mjs";

/** README.md and every recipe, as paths from the project's folder. */
export const DOCS = ["README.md", ...readdirSync(join(ROOT, "recipes")).filter((f) => f.endsWith(".md")).sort().map((f) => `recipes/${f}`)];

/** A doc's text, with Unix line ends whatever the checkout gave it (git on Windows hands out \r\n for some files). */
export const read = (doc) => readFileSync(join(ROOT, doc), "utf8").replace(/\r\n/g, "\n");

/** The fenced code blocks of a Markdown file: [{ lang, code, line }]. A block inside a list keeps no indent. */
export function blocks(doc) {
  const out = [];
  let cur = null;
  read(doc).split("\n").forEach((l, i) => {
    const fence = l.match(/^(\s*)```(\w*)\s*$/);
    if (fence && !cur) cur = { lang: fence[2], lines: [], line: i + 1, indent: fence[1].length };
    else if (fence && cur) {
      out.push({ lang: cur.lang, code: cur.lines.map((x) => x.slice(Math.min(cur.indent, x.length - x.trimStart().length))).join("\n"), line: cur.line });
      cur = null;
    } else if (cur) cur.lines.push(l);
  });
  if (cur) throw new Error(`${doc}:${cur.line}: a code block is never closed`);
  return out;
}

/** The text with its code blocks taken out, so a "# comment" in a shell example isn't read as a heading. */
export function prose(doc) {
  let inside = false;
  return read(doc).split("\n").filter((l) => {
    if (/^\s*```/.test(l)) { inside = !inside; return false; }
    return !inside;
  }).join("\n");
}

/** A heading as the address GitHub gives it: "The payload" → "the-payload". */
export const anchorOf = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

export const anchors = (doc) => new Set(prose(doc).split("\n").filter((l) => /^#{1,6}\s/.test(l)).map((l) => anchorOf(l.replace(/^#+\s+/, ""))));

/** Parses a JSON example. One that starts with a key ("name": { … }) is a piece of an object. */
export function parseExample(code) {
  const text = code.trim();
  return JSON.parse(text.startsWith('"') ? `{${text}}` : text);
}
