/**
 * md-math — carry the formulas of a markdown file through a markdown parser untouched.
 *
 * A markdown parser reads the TeX of a formula as markdown: in `c_s^*` the
 * asterisk goes to emphasis, `\{` loses its backslash, `_` turns into italics.
 * The saved markdown keeps formulas as LaTeX (math.mjs), so a page built from
 * that markdown has to take the formulas out before the parser runs and put
 * them back after it. render-pdf.mjs does that with these:
 *
 *   liftMath(md, lex)       formulas → `@@MATH<n>@@`; returns them as `[{ tex, display }]`
 *   putBackMath(html, …)    tokens → the wx-math markup math-svg.mjs typesets
 *   putBackText(html, …)    the characters stood in for meanwhile, back
 *
 * The parser's own lexer says what is text and what is code, a tag, a link
 * address — it is the parser about to render the page — so a `$` it would
 * print inside <code> stays a character. A single `$` pairs under
 * findStrictSpans(), the scanner of the saved HTML: prices stay text. The
 * TeX of a formula is cut from the markdown itself, never from what the
 * parser made of it. Raw HTML is left to math-svg.mjs, which typesets the
 * text of it once marked has printed the block as it is.
 */
import * as cheerio from 'cheerio';
import { findStrictSpans, protectMath } from './math.mjs';

export const TOKEN = '@@MATH'; // the token math.mjs uses between turndown and restoreMath()

// Blocks marked prints as it is. Raw HTML: math-svg.mjs typesets the text in
// it, never its code or attributes. Code and link definitions: no text at all.
const VERBATIM = new Set(['code', 'html', 'def']);
// Blocks whose tokens are one run of inline text.
const LEAF = new Set(['paragraph', 'heading', 'text']);
// Inline tokens that are not text: code, a tag, an image (its address, its alt text).
const OPAQUE = new Set(['codespan', 'html', 'image']);
// The elements protectMath() in math.mjs never scans. Between such tags
// marked's text is code as well (a raw <code> inside a paragraph).
const RAW = 'pre|code|kbd|samp|textarea|script|style|svg|math|noscript';
const RAW_TAG = new RegExp(`^<(\\/?)(${RAW})(?=[\\s/>])`, 'i');
// A link whose label is its own address: an autolink, a bare URL, a mail address.
const bareLink = (t) => t.type === 'link' && (t.href === t.text || t.href === `mailto:${t.text}` || t.href === `http://${t.text}`);
// A character of the text that the parser prints as a dollar sign or a backslash: never TeX.
const ESCAPE = { '\\$': '$', '\\\\': '\\' };

const raws = (list) => list.map((t) => t.raw).join('');
const escape = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

/**
 * Take the formulas out of a markdown text. `lex(md)` is the block lexer of the
 * parser that will render the text (`parser.lexer`). Returns `{ text, store }`:
 * `store[n]` is the `{ tex, display }` of token n in document order, and `text`
 * is `md` with each formula swapped for `@@MATH<n>@@`.
 *
 * Nothing is changed when there is nothing to typeset — no formula here and
 * none in raw HTML: `text` is then `md` itself and `store` empty. Otherwise
 * more comes with it. Every `$` of the prose and every backslash the parser
 * prints as one (`\$`, `\\`) stands in for a private-use character while the
 * page is built, so that math-svg.mjs cannot read two of them as TeX
 * afterwards: `standIns` lists them as `[standIn, character]`, and
 * putBackText() puts the characters back. `mark` is the start of the token,
 * `@@MATH` unless the article quotes one. `raw` is true when a block of raw
 * HTML holds a formula: math-svg.mjs typesets those, not this.
 */
export function liftMath(md, lex) {
  const lf = md.replace(/\r\n|\r/g, '\n'); // the form the lexer works on
  let mark = TOKEN;
  while (md.includes(mark)) mark += 'x';
  let code = 0xe0a0; // private-use characters: in no article
  const free = () => {
    while (md.includes(String.fromCharCode(code))) code++;
    return String.fromCharCode(code++);
  };
  const standIns = [[free(), '$'], [free(), '\\']];
  const found = []; // { start, end, tex, display } for a formula; { start, end, char } for a character stood in for; in lf
  const ctx = { html: [] }; // the blocks of raw HTML that may hold a formula, bracket escapes stood in for
  scanner(lf, found, standIns, ctx).blocks(lex(lf), (x) => x);
  const formula = found.some((f) => !f.char);
  // Whether raw HTML holds a formula is the say of the scanner that will
  // typeset it, on the text it will get.
  let raw = false;
  if (ctx.html.length) {
    const $ = cheerio.load(`<div id="wx-root">${ctx.html.join('\n')}</div>`);
    raw = protectMath($('#wx-root'), $, { findSpans: findStrictSpans }).length > 0;
  }
  if (!formula && !raw) return { text: md, store: [] };

  const store = [];
  let text = '';
  let at = 0;
  for (const f of found.sort((a, b) => a.start - b.start)) {
    if (f.start < at) continue; // inside the formula before it
    if (f.char) {
      text += lf.slice(at, f.start) + standIns.find(([, c]) => c === f.char)[0];
    } else {
      text += lf.slice(at, f.start) + mark + store.length + '@@';
      store.push({ tex: f.tex, display: f.display });
    }
    at = f.end;
  }
  return { text: text + lf.slice(at), store, mark, standIns, raw };
}

/**
 * The dollar signs and backslashes liftMath() stood in for, back in a page
 * that math-svg.mjs has typeset. A parser percent-encodes what it puts in a
 * link address, so that form of a stand-in comes back too.
 */
export function putBackText(html, lifted) {
  for (const [standIn, char] of lifted.standIns) {
    html = html.replaceAll(standIn, char).replace(new RegExp(encodeURIComponent(standIn), 'gi'), char);
  }
  return html;
}

/**
 * Put the formulas back into the html the parser built from the lifted text.
 * An inline formula is the span math-svg.mjs gives the formulas of a page,
 * and a `$$…$$` inside a sentence is left for math-svg.mjs to find, laid out
 * inline; a display formula that is a paragraph of its own takes the
 * paragraph's place as a block, as in wx2md.mjs. `lifted` is what liftMath()
 * returned.
 */
export function putBackMath(html, lifted) {
  const { store, mark = TOKEN } = lifted;
  const put = (n, block) => {
    const { tex, display } = store[n];
    if (!display) return `<span class="wx-math">$${escape(tex)}$</span>`;
    if (!block) return `$$ ${escape(tex)} $$`;
    return `<div class="wx-math-display">$$ ${escape(tex)} $$</div>`;
  };
  return html
    .replace(new RegExp(`<p>${mark}(\\d+)@@</p>`, 'g'), (whole, n) => (store[n].display ? put(n, true) : whole))
    .replace(new RegExp(`${mark}(\\d+)@@`, 'g'), (_whole, n) => put(n, false));
}

/**
 * Walks what the lexer made of `md` and collects its formulas. Token lists
 * come with two facts: their raws concatenate to the text they were lexed
 * from, and the tokens nested in a token were lexed from a part of it. So
 * `proj` maps an offset of the text at hand onto `md`, and descending into a
 * token means handing down a `proj` for its content.
 */
function scanner(md, found, standIns, ctx) {
  const [dollar, slash] = standIns.map(([standIn]) => standIn);

  const blocks = (tokens, proj) => {
    let v = 0;
    for (const t of tokens) {
      const from = v;
      v += t.raw.length;
      if (VERBATIM.has(t.type)) {
        if (t.type === 'html') shieldBrackets(t.raw, proj);
        continue;
      }
      if (t.type === 'list') { blocks(t.items || [], (x) => proj(from + x)); continue; }
      if (t.type === 'table') { table(t, from, proj); continue; }
      const kids = t.tokens;
      if (!kids?.length) continue;
      const inner = raws(kids);
      const k = inner ? t.raw.indexOf(inner) : -1;
      if (k >= 0) descend(t, kids, (x) => proj(from + k + x));
      else {
        // a blockquote or a list item: its content is its lines without `> ` or the bullet
        const lines = lineMap(inner, proj(from), proj(from + t.raw.length));
        if (lines) descend(t, kids, lines);
      }
    }
  };
  const descend = (t, kids, proj) => (LEAF.has(t.type) ? inline : blocks)(kids, proj);

  // Raw HTML is printed as it is, and math-svg.mjs scans its text as html —
  // where a backslash is no escape, so a `\[1\]` of the block would read as
  // TeX there. A bracket escape that is not display math, by the rule of
  // bracketMath(), has its backslash stand in as a character of the text. A
  // block without a dollar sign or a backslash left holds no formula.
  const shieldBrackets = (html, proj) => {
    let text = '';
    let at = 0;
    for (const m of html.matchAll(/\\[\[\]]/g)) {
      const rest = html.slice(m.index + 2);
      const end = rest.indexOf('\n');
      const line = html.lastIndexOf('\n', m.index) + 1;
      const lastOnLine = !rest.slice(0, end < 0 ? rest.length : end).trim();
      const firstOnLine = !html.slice(line, m.index).trim();
      if (m[0] === '\\[' ? lastOnLine : firstOnLine) continue;
      text += html.slice(at, m.index) + slash;
      at = m.index + 1;
      found.push({ start: proj(m.index), end: proj(m.index + 1), char: '\\' });
    }
    text += html.slice(at);
    if (/[$\\]/.test(text)) ctx.html.push(text);
  };

  // A table's cells have no raw of their own: their text sits in the table's raw, in order.
  const table = (t, from, proj) => {
    let at = 0;
    for (const cell of [...t.header, ...t.rows.flat()]) {
      const key = cell.text.includes('|') ? cell.text.replace(/\|/g, '\\|') : cell.text;
      const hit = key ? t.raw.indexOf(key, at) : -1;
      if (hit < 0 || !cell.tokens?.length) continue;
      at = hit + key.length;
      inline(cell.tokens, (x) => proj(from + hit + x));
    }
  };

  // Each line of a blockquote's or a list item's content is a line of the
  // markdown without its prefix. Blank lines carry nothing. A line that does
  // not match — the lexer expands tabs on the way — leaves the block alone.
  const lineMap = (inner, r0, r1) => {
    const starts = [0];
    for (let i = inner.indexOf('\n'); i >= 0; i = inner.indexOf('\n', i + 1)) starts.push(i + 1);
    const real = md.slice(r0, r1).split('\n');
    const empty = (line) => !line.replace(/>/g, '').trim(); // a blank line of a quote is `>`
    const at = new Array(starts.length).fill(-1); // where the text of each content line begins in the markdown
    const lead = new Array(starts.length).fill(0); // the whitespace that line starts with
    let offset = r0;
    let r = 0;
    for (let j = 0; j < starts.length; j++) {
      const line = inner.slice(starts[j], starts[j + 1] ?? inner.length);
      const body = line.trim();
      if (!body) continue;
      while (r < real.length && empty(real[r])) offset += real[r++].length + 1;
      if (r >= real.length || !real[r].trimEnd().endsWith(body)) return null;
      at[j] = offset + real[r].trimEnd().length - body.length;
      lead[j] = line.length - line.trimStart().length;
      offset += real[r++].length + 1;
    }
    return (x) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= x) lo = mid;
        else hi = mid - 1;
      }
      if (at[lo] < 0) return -1;
      return Math.max(at[lo], at[lo] + x - starts[lo] - lead[lo]); // within the indentation: the line's first character
    };
  };

  // A paragraph, a heading or a table cell: the text marked would print, as
  // one run. Code spans, tags and link addresses are not in it, a line break
  // is a barrier no formula may begin or end on (protectMath()'s rule for
  // <br>), and `\$` and `\\` are the characters they print as. So a formula
  // is paired where a reader would see it end, even through inline markup —
  // `$x<em>i</em>$` is one — and its TeX is then read from the markdown
  // itself, markup and all. The address of an autolink is in the run, since a
  // formula may hold one (`\href{…}`), but it is text unless a formula opened
  // before it: one that starts inside it is no formula.
  const inline = (tokens, proj) => {
    const s = raws(tokens);
    const at = []; // offset in the run → the [from, to) it is in s; null for a line break
    const links = []; // [from, to) in the run: the address of an autolink or a bare URL
    let run = '';
    let raw = ''; // the element whose content is code, while it is open
    const flatten = (list, base) => {
      let v = base;
      for (const t of list) {
        const from = v;
        v += t.raw.length;
        const kids = t.tokens;
        const inner = kids?.length ? raws(kids) : '';
        const k = inner ? t.raw.indexOf(inner) : -1;
        const tag = t.type === 'html' ? RAW_TAG.exec(t.raw) : null;
        if (raw || OPAQUE.has(t.type) || (inner && k < 0)) {
          if (tag) raw = tag[1] && tag[2].toLowerCase() === raw ? '' : raw || tag[2].toLowerCase();
          continue;
        }
        if (bareLink(t) || t.type === 'autolink' || t.type === 'url') links.push([run.length, run.length + t.raw.length]);
        const standIn = t.type === 'escape' && ESCAPE[t.raw];
        if (standIn) {
          run += standIn === '$' ? dollar : slash;
          at.push([from, v]);
        } else if (inner) {
          flatten(kids, from + k);
        } else if (t.type === 'br') {
          run += '\n';
          at.push(null);
        } else {
          for (let i = 0; i < t.raw.length; i++) {
            run += t.raw[i];
            at.push([from + i, from + i + 1]);
          }
        }
      }
    };
    flatten(tokens, 0);

    const inLink = (i) => links.some(([a, b]) => i >= a && i < b);
    const open = ({ start, end }) => at[start] && at[end - 1] && !inLink(start) && bracketMath(s, at[start][0], at[end - 1][1]);
    const taken = new Set(); // run offsets that belong to a formula
    for (const { start, end, display } of findStrictSpans(run).filter(open)) {
      const a = proj(at[start][0]);
      const b = proj(at[end - 1][1]);
      if (a < 0 || b < 0) continue;
      for (let i = start; i < end; i++) taken.add(i);
      const pad = run[start] === '\\' || run[start + 1] === '$' ? 2 : 1;
      found.push({ start: a, end: b, tex: s.slice(at[start][0] + pad, at[end - 1][1] - pad), display });
    }
    // a `$` that is no formula's is a character of the text
    for (let i = 0; i < run.length; i++) {
      if ((run[i] !== '$' && run[i] !== dollar && run[i] !== slash) || taken.has(i)) continue;
      found.push({ start: proj(at[i][0]), end: proj(at[i][1]), char: run[i] === slash ? '\\' : '$' });
    }
  };

  return { blocks };
}

// `\[ … \]` is also how markdown escapes a pair of brackets, and turndown
// writes it for every literal `[` of a page (`\[1\] Good, I. J.` in a
// reference list). It is a formula only where display math is written: the
// `\[` last on its line and the `\]` first on the line that closes it.
function bracketMath(s, start, end) {
  if (s[start] !== '\\' || s[start + 1] !== '[') return true;
  const rest = s.slice(end);
  const before = s.slice(s.lastIndexOf('\n', start - 1) + 1, start);
  const after = rest.slice(0, rest.includes('\n') ? rest.indexOf('\n') : rest.length);
  return !before.trim() && !after.trim();
}
