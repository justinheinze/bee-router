import { readFileSync, writeFileSync, copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { anchorOf, esc, inline, leftovers, parse, render } from './markdown.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const repo = 'https://github.com/justinheinze/bee-router';
const read = file => readFileSync(join(root, file), 'utf8');
const readme = 'README.md';

// Each entry starts a page at a README heading. Its subheadings follow it until the next split.
const groups = {
  'Getting started': [
    ['index', 'Your first delivery', 'Start'],
    ['how-it-works', 'How it works', 'How it works'],
    ['setup', 'Three ways to set it up', 'Three ways to set it up'],
    ['examples', 'Starter configurations', 'Starter configurations'],
    ['privacy', 'Privacy', 'Before you point it at something'],
  ],
  'Using Worker Bee': [
    ['console', 'Console', 'The console'],
    ['agents', 'AI agents (MCP)', 'Set it up with an AI agent'],
    ['config', 'Configuration', 'The config'],
    ['destinations', 'Destinations', 'Destinations'],
    ['routing', 'Routes and rules', 'Routes'],
    ['delivery', 'Delivery and retries', 'Delivery'],
    ['alerts', 'Alerts', 'Alerts'],
  ],
  'Recipes': [
    ['webhooks', 'Webhooks'], ['google-drive', 'Google Drive'], ['notes', 'Obsidian and notes'],
    ['agent', 'Command-line agents'], ['hermes', 'Hermes Agent'],
    ['classifier', 'Custom classifier'], ['alerts', 'Notifications'],
  ],
  'Reference': [
    ['commands', 'CLI commands', 'Commands'],
    ['http-api', 'HTTP API', 'HTTP API'],
    ['payload', 'Payload and templates', 'The payload'],
    ['storage', 'File locations', 'Where things are kept'],
    ['development', 'Development', 'Development'],
  ],
};

function pagesFromSources() {
  const pages = Object.entries(groups).flatMap(([group, entries]) =>
    entries.map(([slug, label, heading]) => ({
      group, label, heading, blocks: [],
      url: (heading ? '' : 'recipe-') + slug + '.html',
      file: heading ? readme : `recipes/${slug}.md`,
    })));
  const recipes = readdirSync(join(root, 'recipes')).filter(f => f.endsWith('.md'));
  for (const name of recipes) {
    if (!pages.some(p => p.file === 'recipes/' + name)) throw Error('Add a navigation entry for ' + name);
  }
  const sections = new Map(pages.filter(p => p.heading).map(p => [p.heading, p]));
  let page;
  for (const block of parse(read(readme))) {
    if (block.type === 'heading') {
      if (block.raw === 'Recipes') { page = null; continue; } // The navigation lists these.
      if (sections.has(block.raw)) page = sections.get(block.raw);
      else if (block.level === 2) throw Error('Unmapped README section: ' + block.raw);
    }
    if (page) page.blocks.push(block);
  }
  for (const p of pages) {
    if (p.file !== readme) p.blocks = parse(read(p.file));
    if (p.blocks[0]?.type !== 'heading') throw Error('Missing heading for ' + p.label);
    p.title = p.heading ? p.label : inline(p.blocks[0].raw).text;
    if (p.url === 'recipe-alerts.html') p.title = 'Alert notifications';
  }
  return pages;
}

function code(source, lang, label) {
  const names = {
    sh: 'Terminal', powershell: 'Windows (PowerShell)', prompt: 'Paste into your AI agent',
    json: 'JSON', jsonc: 'JSON with comments', js: 'JavaScript', python: 'Python', markdown: 'Markdown', yaml: 'YAML',
  };
  // Match tokens before escaping so both display and copy preserve the exact source.
  const tokens = lang.startsWith('json') ? /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\b(?:true|false|null|\d+)\b/g
    : lang === 'sh' ? /#[^\n]*|^[\w.-]+|--[\w-]+/gm
    : lang === 'powershell' ? /#[^\n]*|"(?:`.|[^"`])*"|'(?:''|[^'])*'|^[A-Za-z][\w.-]*|(?<=\s)--?[A-Za-z][\w-]*/gm : null;
  let html = '', last = 0;
  if (tokens) for (const m of source.matchAll(tokens)) {
    const end = m.index + m[0].length;
    const cls = /^(#|\/\/)/.test(m[0]) ? 'comment'
      : (m[0].startsWith('"') || m[0].startsWith("'")) && !/^\s*:/.test(source.slice(end)) ? 'value' : 'key';
    html += esc(source.slice(last, m.index)) + `<span class="${cls}">${esc(m[0])}</span>`;
    last = end;
  }
  return `<div class="snippet${lang === 'prompt' ? ' prompt' : ''}"><div><span>${label || names[lang] || 'Example'}</span><button class="copy" hidden><svg viewBox="0 0 20 20"><rect x="7" y="7" width="10" height="10" rx="2"/><path d="M12 4V3H3v9h1"/></svg><span aria-live="polite">Copy</span></button></div><pre tabindex="0"><code>${html + esc(source.slice(last))}</code></pre></div>`;
}

function codeGroup(unix, win) {
  return `<div class="os-tabs" data-os-tabs>` +
    `<div class="os-bar" role="tablist" aria-label="Operating system" hidden>` +
      `<button type="button" role="tab" data-os="unix" aria-selected="true">macOS / Linux</button>` +
      `<button type="button" role="tab" data-os="windows" aria-selected="false" tabindex="-1">Windows (PowerShell)</button>` +
    `</div>` +
    `<div class="os-panel" role="tabpanel" data-os="unix">${code(unix.code, unix.lang, 'macOS / Linux')}</div>` +
    `<div class="os-panel" role="tabpanel" data-os="windows">${code(win.code, win.lang, 'Windows (PowerShell)')}</div>` +
  `</div>`;
}

export function build(out) {
  const pages = pagesFromSources();
  const targets = new Map();
  for (const p of pages) {
    if (!targets.has(p.file)) targets.set(p.file, p.url);
    for (const b of p.blocks.filter(b => b.type === 'heading')) {
      const id = anchorOf(inline(b.raw).text);
      const key = p.file + '#' + id;
      if (targets.has(key)) throw Error('Duplicate heading: ' + key);
      targets.set(key, p.url + '#' + id);
    }
  }
  const search = [];
  const template = read('site/page.html');
  mkdirSync(out, { recursive: true });
  for (const [i, p] of pages.entries()) {
    const toc = [];
    const [first, ...rest] = p.blocks;
    const id = anchorOf(inline(first.raw).text);
    let section;
    function index(title, url) {
      section = { title, url, page: p.label, text: '' };
      search.push(section);
    }
    index(p.title, p.url);
    const body = render(rest, {
      code,
      codeGroup,
      text(s) { section.text += ' ' + s; },
      heading({ level, text }) {
        const id = anchorOf(text);
        toc.push(`<a href="#${id}">${esc(text)}</a>`);
        index(text, p.url + '#' + id);
        return { level: Math.max(2, level - first.level + 1), id };
      },
      link(href) {
        if (/^https?:\/\//.test(href)) return href;
        const [file, hash] = href.split('#');
        const key = (file ? posix.join(posix.dirname(p.file), file) : p.file) + (hash ? '#' + hash : '');
        if (!targets.has(key)) throw Error(`${p.file}: unresolved link ${href}`);
        return targets.get(key);
      },
    });
    const errors = leftovers(body);
    if (errors.length) throw Error(p.file + ': ' + errors.join(', '));
    const nav = Object.keys(groups).map(group => `<section><h2>${group}</h2>${pages.filter(q => q.group === group)
      .map(q => `<a href="${q.url}"${q === p ? ' aria-current="page"' : ''}>${esc(q.label)}</a>`).join('')}</section>`).join('');
    const turn = (q, label) => q ? `<a href="${q.url}"><small>${label}</small>${esc(q.label)}</a>` : '<span></span>';
    const values = {
      title: esc(p.title), id, nav, body,
      description: esc(sectionDescription(rest) || p.title + ' in the Worker Bee documentation.'),
      source: repo + '/blob/main/' + p.file + '#' + id,
      diagram: i === 0 ? read('site/delivery.svg') : '',
      toc: toc.length ? '<h2>On this page</h2>' + toc.join('') : '',
      pager: turn(pages[i - 1], 'Previous') + turn(pages[i + 1], 'Next'),
    };
    writeFileSync(join(out, p.url), template.replace(/%(\w+)%/g, (_, name) => values[name]));
  }
  writeFileSync(join(out, 'search.js'), 'window.docs = ' + JSON.stringify(search) + ';\n');
  writeFileSync(join(out, 'CNAME'), 'workerbee.marluni.com\n');
  copyFileSync(join(root, 'site/llms.txt'), join(out, 'llms.txt'));
  copyFileSync(join(root, 'src/icons/bee.svg'), join(out, 'bee.svg'));
  for (const file of ['style.css', 'docs.js']) copyFileSync(join(root, 'site', file), join(out, file));
  return pages.length;
}

function sectionDescription(blocks) {
  const raw = blocks.find(b => b.type === 'paragraph')?.raw;
  return raw && inline(raw).text.slice(0, 180);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`Built ${build(join(root, '_site'))} pages in _site/`);
}
