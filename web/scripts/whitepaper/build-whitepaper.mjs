// Builds web/public/whitepaper.html from WHITEPAPER.md (a small converter for the subset of Markdown used there).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [mdPath, outPath] = process.argv.slice(2);
const md = readFileSync(mdPath, 'utf8').replace(/\r\n/g, '\n');
const svg = readFileSync(join(here, 'diagram.svg'), 'utf8').trim();
const css = readFileSync(join(here, 'page.css'), 'utf8').trim();

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const slug = (s) => s.toLowerCase().replace(/<[^>]+>/g, '').replace(/[^a-z0-9 -]/g, '').trim().replace(/ /g, '-');

function badge(text) {
  const t = text.toLowerCase();
  let cls = 'st-open';
  if (t.startsWith('built, tested, reviewed')) cls = 'st-rev';
  else if (t.startsWith('built, tested, not reviewed')) cls = 'st-built';
  else if (t.startsWith('built')) cls = 'st-built';
  else if (t.startsWith('in progress')) cls = 'st-prog';
  else if (t.startsWith('decided')) cls = 'st-dec';
  return `<span class="st ${cls}">${text}</span>`;
}

function inline(s) {
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => { codes.push(`<code>${esc(c)}</code>`); return `\u0000${codes.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/\*\*\[([^\]]+)\]\*\*/g, (_, t) => badge(t));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => `<a href="${u}">${t}</a>`);
  s = s.replace(/(^|[\s(])(https:\/\/[^\s<)]+)/g, (_, p, u) => `${p}<a href="${u}">${u}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
  return s;
}

const lines = md.split('\n');
let i = 0;
const out = [];
const toc = [];
let title = '';

function parseList(indent) {
  const ordered = /^\s*\d+\.\s/.test(lines[i]);
  const tag = ordered ? 'ol' : 'ul';
  const items = [];
  while (i < lines.length) {
    const line = lines[i];
    const m = /^(\s*)(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    if (!m) break;
    const ind = m[1].length;
    if (ind < indent) break;
    if (ind > indent) { items[items.length - 1].children += parseList(ind); continue; }
    let text = m[2];
    i++;
    while (i < lines.length && lines[i].trim() !== '' && !/^\s*(?:[-*]|\d+\.)\s+/.test(lines[i])) { text += ' ' + lines[i].trim(); i++; }
    items.push({ text, children: '' });
    if (i < lines.length && lines[i].trim() === '' && i + 1 < lines.length && /^\s+(?:[-*]|\d+\.)\s+/.test(lines[i + 1])) i++;
  }
  return `<${tag}>` + items.map((it) => `<li>${inline(it.text)}${it.children}</li>`).join('') + `</${tag}>`;
}

let skipContents = false;
while (i < lines.length) {
  const line = lines[i];
  if (line.trim() === '') { i++; continue; }
  if (line.startsWith('```')) {
    const lang = line.slice(3).trim();
    const body = [];
    i++;
    while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++]);
    i++;
    if (lang === 'mermaid') {
      out.push(`<figure class="figure"><div class="figure-scroll">${svg}</div><figcaption>Components and data flow. Solid arrows: data or transactions; dashed box: offline or testnet only.</figcaption></figure>`);
    } else out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
    continue;
  }
  const h = /^(#{1,4})\s+(.*)$/.exec(line);
  if (h) {
    const level = h[1].length;
    const text = h[2];
    i++;
    if (level === 1) { title = text; continue; }
    if (text === 'Contents') { skipContents = true; while (i < lines.length && !lines[i].startsWith('---')) i++; continue; }
    const id = slug(text);
    if (level <= 3) toc.push({ level, text, id });
    out.push(`<h${level} id="${id}">${inline(text)}</h${level}>`);
    continue;
  }
  if (line.startsWith('---')) { out.push('<hr>'); i++; continue; }
  if (line.startsWith('>')) {
    const body = [];
    while (i < lines.length && lines[i].startsWith('>')) body.push(lines[i++].replace(/^>\s?/, ''));
    const paras = body.join('\n').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    const [head, ...rest] = paras;
    out.push(`<aside class="status-box" aria-label="Status of this document"><p class="status-title">${inline(head.replace(/\*\*/g, ''))}</p>${rest.map((p) => `<p>${inline(p.replace(/\n/g, ' '))}</p>`).join('')}</aside>`);
    continue;
  }
  if (line.startsWith('|')) {
    const rows = [];
    while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]);
    const cells = (r) => r.replace(/^\|/, '').replace(/\|\s*$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
    const head = cells(rows[0]);
    const body = rows.slice(2).map(cells);
    const label = (k) => esc((head[k] || '').replace(/[*`\[\]]/g, '')).replace(/"/g, '&quot;');
    out.push(`<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c, k) => `<td data-label="${label(k)}">${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    continue;
  }
  if (/^\s*(?:[-*]|\d+\.)\s+/.test(line)) { out.push(parseList(0)); continue; }
  const para = [];
  while (i < lines.length && lines[i].trim() !== '' && !/^(#|```|\||>|---|\s*(?:[-*]|\d+\.)\s)/.test(lines[i])) para.push(lines[i++].trim());
  out.push(`<p>${inline(para.join(' '))}</p>`);
}

let tocHtml = '<nav class="toc" aria-label="Contents"><p class="toc-title">Contents</p><ol>';
let open = false;
for (const t of toc) {
  if (t.text === 'How to read the status markers') continue;
  if (t.level === 2) { if (open) tocHtml += '</ol></li>'; tocHtml += `<li><a href="#${t.id}">${inline(t.text.replace(/^\d+\.\s*/, ''))}</a>`; open = false; tocHtml += '<ol>'; open = true; }
  else if (t.level === 3 && open) tocHtml += `<li><a href="#${t.id}">${inline(t.text.replace(/^\d+\.\d+\s*/, ''))}</a></li>`;
}
if (open) tocHtml += '</ol></li>';
tocHtml += '</ol></nav>';
tocHtml = tocHtml.replace(/<ol><\/ol>/g, '');

let body = out.join('\n').replace(/<p>The same diagram is drawn in [^\n]*<\/p>\n?/, '');
// put the table of contents after the status-marker legend
body = body.replace(/(<h2 id="how-to-read-the-status-markers">[\s\S]*?)(\n<hr>)/, (_, a, b) => a + '\n' + tocHtml + b);
const subtitleMatch = /<p>(Open-source DeFi for Monero[^<]*)<\/p>\n/.exec(body);
if (subtitleMatch) body = body.replace(subtitleMatch[0], '');

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>OPEN XMR DEX whitepaper</title>
<style>
${css}
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to the text</a>
<header class="topbar"><div class="topbar-inner"><span class="brand"><svg class="brand-mark" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M4.6 13.6h14.8A7.6 7.6 0 0 1 4.6 13.6z" fill="currentColor"/></svg>OPEN XMR DEX</span><span class="topbar-note">Technical whitepaper</span></div></header>
<main id="main" class="doc">
<h1>${inline(title)}</h1>
<p class="lede">${subtitleMatch ? inline(subtitleMatch[1]) : ''}</p>
${body}
</main>
<footer class="footer"><div class="footer-inner">OPEN XMR DEX · GPL-3.0-or-later · The same text is in <code>WHITEPAPER.md</code> at the repository root.</div></footer>
</body>
</html>
`;
writeFileSync(outPath, html.replace(/\r\n/g, '\n'), 'utf8');
console.log('written', outPath, html.length, 'bytes');
