// Markdown for the docs site: the Markdown this project's docs are written in, and no more.
// Headings, paragraphs, fenced code, tables, lists, a quote, links, bold, emphasis, code spans.
// What it doesn't know is an error and never a guess, so a doc can't quietly render wrong.

const ENTITY = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ENTITY[c]);

/** A heading as the address GitHub gives it: "The payload" → "the-payload". */
export const anchorOf = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

// ---------------------------------------------------------------- inline

const OPENS_QUOTE = /[\s([{/\u2013\u2014-]/;

/** Straight quotes to the ones a typesetter would use. `before` is the character in front of the text. */
function curl(str, before) {
  return str.replace(/["']/g, (q, i) => {
    const prev = i ? str[i - 1] : before;
    const opens = prev === "" || OPENS_QUOTE.test(prev);
    if (q === '"') return opens ? "\u201C" : "\u201D";
    return opens ? "\u2018" : "\u2019";
  });
}

/** The code span that starts at s[i], or null: { code, end } where end is the index after it. */
function codeSpan(s, i) {
  let n = 0;
  while (s[i + n] === "`") n++;
  for (let j = i + n; j < s.length; ) {
    const k = s.indexOf("`", j);
    if (k === -1) return null;
    let m = 0;
    while (s[k + m] === "`") m++;
    if (m === n) {
      let code = s.slice(i + n, k);
      if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
      return { code, end: k + n };
    }
    j = k + m;
  }
  return null;
}

/** Where `mark` next stands outside a code span, from index `from`; -1 when it doesn't. */
function closer(s, from, mark) {
  for (let i = from; i < s.length; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === "`") {
      const c = codeSpan(s, i);
      if (c) { i = c.end - 1; continue; }
    }
    if (!s.startsWith(mark, i)) continue;
    if (mark === "*" && (s[i + 1] === "*" || s[i - 1] === "*")) { if (s[i + 1] === "*") i++; continue; }
    return i;
  }
  return -1;
}

/** The "]" that closes the "[" at s[i], or -1. */
function closingBracket(s, i) {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "\\") { j++; continue; }
    if (s[j] === "`") {
      const c = codeSpan(s, j);
      if (c) { j = c.end - 1; continue; }
    }
    if (s[j] === "[") depth++;
    else if (s[j] === "]" && --depth === 0) return j;
  }
  return -1;
}

function span(s, opts, state) {
  let html = "", text = "", buf = "";
  const flush = () => {
    if (!buf) return;
    const shown = opts.quotes === false ? buf : curl(buf, state.last);
    html += esc(shown);
    text += shown;
    state.last = buf.at(-1);
    buf = "";
  };
  for (let i = 0; i < s.length; ) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length && /[\\`*_{}[\]()#+\-.!|<>]/.test(s[i + 1])) { buf += s[i + 1]; i += 2; continue; }
    if (ch === "`") {
      const c = codeSpan(s, i);
      if (c) {
        flush();
        html += `<code>${esc(c.code)}</code>`;
        text += c.code;
        state.last = "a";
        i = c.end;
        continue;
      }
    }
    if (ch === "!" && s[i + 1] === "[") throw new Error(`an image isn't something the docs site can render: ${s.slice(i, i + 40)}`);
    if (ch === "[") {
      const close = closingBracket(s, i);
      if (close !== -1 && s[close + 1] === "(") {
        const end = s.indexOf(")", close + 2);
        if (end === -1) throw new Error(`a link is never closed: ${s.slice(i, i + 60)}`);
        const href = s.slice(close + 2, end);
        if (!href || /\s/.test(href)) throw new Error(`a link's address has a space or a title in it, which the docs site doesn't read: ${s.slice(i, end + 1)}`);
        flush();
        const to = opts.link ? opts.link(href) : href;
        const inner = span(s.slice(i + 1, close), opts, state);
        html += `<a href="${esc(to)}">${inner.html}</a>`;
        text += inner.text;
        i = end + 1;
        continue;
      }
    }
    if (s.startsWith("**", i)) {
      const end = closer(s, i + 2, "**");
      if (end !== -1) {
        flush();
        const inner = span(s.slice(i + 2, end), opts, state);
        html += `<strong>${inner.html}</strong>`;
        text += inner.text;
        i = end + 2;
        continue;
      }
    }
    if (ch === "*" && s[i + 1] && s[i + 1] !== "*" && !/\s/.test(s[i + 1])) {
      const end = closer(s, i + 1, "*");
      if (end !== -1 && !/\s/.test(s[end - 1])) {
        flush();
        const inner = span(s.slice(i + 1, end), opts, state);
        html += `<em>${inner.html}</em>`;
        text += inner.text;
        i = end + 1;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return { html, text };
}

/**
 * Inline Markdown as { html, text }. opts.link(href) rewrites an address; opts.quotes: false keeps
 * quotes straight. A line break inside a paragraph is a space.
 */
export const inline = (src, opts = {}) => span(src.replace(/\s*\n\s*/g, " ").trim(), opts, { last: "" });

// ---------------------------------------------------------------- blocks

const FENCE = /^(\s*)```(\w*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*$/;
const ITEM = /^( *)([-*]|\d+\.) +(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const indentOf = (line) => line.length - line.trimStart().length;

/** A table row as its cells. A pipe written \| belongs to the cell. */
function cells(row) {
  const out = [];
  let cur = "";
  const body = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && body[i + 1] === "|") { cur += "|"; i++; }
    else if (body[i] === "|") { out.push(cur.trim()); cur = ""; }
    else cur += body[i];
  }
  out.push(cur.trim());
  return out;
}

/** Markdown as a list of blocks: heading, paragraph, code, table, list, quote. */
export function parse(md) {
  return blocksOf(md.replace(/\r\n?/g, "\n").split("\n"));
}

function blocksOf(lines) {
  const out = [];
  let i = 0;
  const startsBlock = (line) => FENCE.test(line) || HEADING.test(line) || /^>/.test(line) || ITEM.test(line) || /^\s*\|/.test(line);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = FENCE.exec(line))) {
      const indent = m[1].length, body = [];
      let j = i + 1;
      while (j < lines.length && !/^\s*```\s*$/.test(lines[j])) body.push(lines[j++]);
      if (j === lines.length) throw new Error(`a code block is never closed: ${line.trim()} ${body[0] ?? ""}`);
      out.push({ type: "code", lang: m[2], code: body.map((l) => l.slice(Math.min(indent, indentOf(l)))).join("\n") });
      i = j + 1;
      continue;
    }
    if ((m = HEADING.exec(line))) {
      out.push({ type: "heading", level: m[1].length, raw: m[2] });
      i++;
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : null));
      const rows = [];
      let j = i + 2;
      while (j < lines.length && /^\s*\|/.test(lines[j])) rows.push(cells(lines[j++]));
      for (const r of rows) if (r.length !== head.length) throw new Error(`a table row has ${r.length} cells under ${head.length} headings: ${r.join(" | ").slice(0, 80)}`);
      out.push({ type: "table", head, align, rows });
      i = j;
      continue;
    }
    if (/^>/.test(line)) {
      const body = [];
      while (i < lines.length && /^>/.test(lines[i])) body.push(lines[i++].replace(/^> ?/, ""));
      out.push({ type: "quote", blocks: blocksOf(body) });
      continue;
    }
    if ((m = ITEM.exec(line))) {
      const indent = m[1].length, ordered = /\d/.test(m[2]);
      const list = { type: "list", ordered, start: ordered ? Number.parseInt(m[2], 10) : null, loose: false, items: [] };
      const sameList = (l) => { const x = ITEM.exec(l); return x && x[1].length === indent && /\d/.test(x[2]) === ordered ? x : null; };
      let x;
      while (i < lines.length && (x = sameList(lines[i]))) {
        const inside = indent + x[2].length + 1;   // where the item's own text starts
        const body = [x[3]];
        i++;
        while (i < lines.length) {
          const l = lines[i];
          if (!l.trim()) {
            let k = i;
            while (k < lines.length && !lines[k].trim()) k++;
            if (k === lines.length) break;
            if (indentOf(lines[k]) >= inside) { for (; i < k; i++) body.push(""); list.loose = true; continue; }
            if (sameList(lines[k])) { list.loose = true; i = k; }
            break;
          }
          if (indentOf(l) >= inside) { body.push(l.slice(inside)); i++; continue; }
          break;
        }
        list.items.push(blocksOf(body));
      }
      out.push(list);
      continue;
    }
    const para = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) para.push(lines[i++]);
    out.push({ type: "paragraph", raw: para.join("\n") });
  }
  return out;
}

// ---------------------------------------------------------------- rendering

/**
 * Blocks as HTML. `ctx` supplies what depends on the page:
 *   link(href)            an address as it should be on the site
 *   code(code, lang)      the HTML of a code block
 *   heading({ level, raw, html, text })  → { level, id, plain }  the level to give it and its address
 *   text(str)             told every piece of text, for the search index
 */
export function render(blocks, ctx) {
  const say = (t) => { if (t && ctx.text) ctx.text(t); };
  const inl = (raw) => { const r = inline(raw, { link: ctx.link }); say(r.text); return r.html; };
  const one = (b) => {
    if (b.type === "heading") {
      const r = inline(b.raw, { link: ctx.link });
      const h = ctx.heading({ level: b.level, raw: b.raw, html: r.html, text: r.text });
      const anchor = h.plain ? "" : `<a class="anchor" href="#${esc(h.id)}" aria-label="Link to this section: ${esc(r.text)}">#</a>`;
      return `<h${h.level} id="${esc(h.id)}">${r.html}${anchor}</h${h.level}>`;
    }
    if (b.type === "paragraph") return `<p>${inl(b.raw)}</p>`;
    if (b.type === "code") { say(b.code); return ctx.code(b.code, b.lang); }
    if (b.type === "quote") return `<blockquote>${render(b.blocks, ctx)}</blockquote>`;
    if (b.type === "table") {
      const at = (i) => (b.align[i] ? ` class="a-${b.align[i]}"` : "");
      const head = b.head.map((c, i) => `<th scope="col"${at(i)}>${inl(c)}</th>`).join("");
      const rows = b.rows.map((r) => `<tr>${r.map((c, i) => `<td${at(i)}>${inl(c)}</td>`).join("")}</tr>`).join("\n");
      // A first column of short names (a setting, a header, an exit code) is kept on one line.
      const keyed = b.rows.length > 0 && b.rows.every((r) => inline(r[0]).text.length <= 26);
      return `<div class="table"><table${keyed ? ' class="keyed"' : ""}><thead><tr>${head}</tr></thead>\n<tbody>\n${rows}\n</tbody></table></div>`;
    }
    if (b.type === "list") {
      const tag = b.ordered ? "ol" : "ul";
      const start = b.ordered && b.start !== 1 ? ` start="${b.start}"` : "";
      const items = b.items.map((item) => {
        if (!b.loose && item.length && item[0].type === "paragraph") return `<li>${inl(item[0].raw)}${render(item.slice(1), ctx)}</li>`;
        return `<li>${render(item, ctx)}</li>`;
      });
      return `<${tag}${start}>\n${items.join("\n")}\n</${tag}>`;
    }
    throw new Error(`a block of the kind "${b.type}" can't be rendered`);
  };
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (ctx.codeGroup && b.type === "code" && b.lang === "sh" && blocks[i + 1]?.type === "code" && blocks[i + 1].lang === "powershell") {
      say(b.code);
      say(blocks[i + 1].code);
      out.push(ctx.codeGroup(b, blocks[i + 1]));
      i++;
      continue;
    }
    out.push(one(b));
  }
  return out.join("\n");
}

/** Text that reached the page as Markdown and not as what it means: a sign the renderer missed something. */
export function leftovers(html) {
  const text = html.replace(/<pre[\s\S]*?<\/pre>/g, " ").replace(/<code>[\s\S]*?<\/code>/g, " ").replace(/<[^>]+>/g, " ");
  const found = [];
  for (const [what, re] of [["bold", /\*\*/], ["a code span", /`/], ["a link", /\]\(/], ["a table", /\|\s*-{3,}/], ["a heading", /(^|\n)\s*#{1,6}\s/]]) {
    const m = re.exec(text);
    if (m) found.push(`${what} near "${text.slice(Math.max(0, m.index - 30), m.index + 30).replace(/\s+/g, " ").trim()}"`);
  }
  return found;
}
