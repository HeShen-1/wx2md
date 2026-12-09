/**
 * math — formulas must survive as LaTeX.
 *
 * Server-rendered pages carry math in several shapes, and turndown damages
 * every one of them: it drops <script> elements, flattens KaTeX markup into
 * loose characters and escapes the TeX in raw `$…$` source
 * (`\mathbf{x}` → `\\mathbf{x}` with an escaped underscore). So formulas are
 * swapped for inert text tokens before turndown runs and restored afterwards
 * as `$…$` / `$$…$$`, which Obsidian renders.
 *
 * wx2md.mjs calls these in order:
 *   mathToTex(content)     markup formulas → <span class="wx-math[-display]">
 *                          (runs before the HTML snapshot, so the saved HTML
 *                          shows the LaTeX instead of mangled markup)
 *   protectMath(content)   wx-math spans + raw TeX in text → `@@MATH<n>@@`
 *   restoreMath(md, store) tokens → LaTeX
 *
 * math-svg.mjs typesets those formulas for the saved HTML/PDF: protectMath()
 * with findStrictSpans(), then every token becomes an SVG.
 *
 * Math that is only MathML with no TeX anywhere (annotation, alttext) is left
 * alone: the HTML/PDF render it, the markdown shows its plain text.
 */

const TOKEN = '@@MATH'; // inert: no markdown syntax, no TeX escapes
export const TOKEN_RE = /@@MATH(\d+)@@/g; // math-svg.mjs finds the same tokens in the saved html
const TOKEN_ENCODED_RE = /%40%40MATH(\d+)%40%40/g; // encodeURIComponent() of a token inside a TOC anchor

const STRIP_DELIM = /^\s*(?:\$\$([\s\S]*)\$\$|\\\[([\s\S]*)\\\]|\\\(([\s\S]*)\\\)|\$([^$]*)\$)\s*$/;

function unwrapTex(s) {
  const m = STRIP_DELIM.exec(s || '');
  return m ? m[1] ?? m[2] ?? m[3] ?? m[4] : s || '';
}

/**
 * Replace every markup formula under `content` (a cheerio element) with a
 * span holding its LaTeX. Returns the number of formulas found.
 */
export function mathToTex(content, $) {
  let n = 0;
  const swap = ($el, tex, display) => {
    tex = (tex || '').trim();
    if (!tex) return;
    const $span = $(display ? '<div></div>' : '<span></span>');
    $span.addClass(display ? 'wx-math-display' : 'wx-math');
    $span.text(display ? `$$ ${tex} $$` : `$${tex}$`);
    $el.replaceWith($span);
    n++;
  };
  const outermost = (sel) => content.find(sel).filter((_, el) => !$(el).parents(sel).length);
  const annotation = ($el) => $el.find('annotation[encoding="application/x-tex"]').first().text();

  // KaTeX server output: the TeX survives only in the MathML <annotation>.
  // Without one there is nothing to recover — leave the markup untouched.
  outermost('.katex').each((_, el) => {
    const tex = annotation($(el));
    if (!tex.trim()) return;
    const $block = $(el).closest('.katex-display');
    swap($block.length ? $block : $(el), tex, $block.length > 0);
  });
  // Pandoc: <span class="math inline|display">\(…\)</span>
  outermost('[class~="math"]').each((_, el) => {
    const $el = $(el);
    const $script = $el.find('script[type^="math/tex"]').first();
    const text = $el.text();
    if ($script.length) {
      swap($el, $script.text(), /display/.test($script.attr('type') || ''));
    } else {
      swap($el, unwrapTex(text), /\bdisplay\b/.test($el.attr('class') || '') || /^\s*(?:\$\$|\\\[)/.test(text));
    }
  });
  // MathJax v2 / kramdown: <script type="math/tex[; mode=display]">…</script>
  content.find('script[type^="math/tex"]').each((_, el) => {
    swap($(el), $(el).text(), /display/.test($(el).attr('type') || ''));
  });
  // Substack and friends keep the TeX in a data attribute.
  content.find('[data-tex]').each((_, el) => {
    const $el = $(el);
    if ($el.closest('.wx-math, .wx-math-display').length) return;
    swap($el, $el.attr('data-tex'), /\b(?:display|block)\b/.test($el.attr('class') || '') || $el.attr('data-display') === 'true');
  });
  // Pandoc webtex / gladtex: the TeX is the alt text of a placeholder image.
  content.find('img[class~="math"][alt]').each((_, el) => swap($(el), unwrapTex($(el).attr('alt')), false));
  // MathML that still knows its source (MediaWiki alttext, KaTeX/MathJax annotation).
  content.find('math').each((_, el) => {
    const $el = $(el);
    if ($el.closest('.wx-math, .wx-math-display').length) return;
    swap($el, unwrapTex($el.attr('alttext') || annotation($el)), ($el.attr('display') || '') === 'block');
  });
  return n;
}

/**
 * Scan a plain-text run for TeX delimiters. Returns
 * `[{ start, end, display, tex }]` in document order.
 *
 * `$$…$$`, `\[…\]` and `\(…\)` are unambiguous. A single `$` follows Pandoc's
 * rules: the opening `$` is followed by a non-space character, the closing
 * `$` directly follows a non-space character and is not followed by a digit —
 * so "costs $5 and $10" stays prose.
 */
export function findMathSpans(run) {
  const spans = [];
  let i = 0;
  while (i < run.length) {
    const ch = run[i];
    if (ch === '\\') {
      const open = run[i + 1];
      const close = open === '[' ? '\\]' : open === '(' ? '\\)' : null;
      const end = close ? run.indexOf(close, i + 2) : -1;
      if (end >= 0) {
        spans.push({ start: i, end: end + 2, display: open === '[', tex: run.slice(i + 2, end) });
        i = end + 2;
      } else {
        i += 2; // an escaped character (such as \$) is never a delimiter
      }
      continue;
    }
    if (ch !== '$') {
      i++;
      continue;
    }
    if (run[i + 1] === '$') {
      const end = run.indexOf('$$', i + 2);
      if (end < 0) {
        i += 2;
        continue;
      }
      spans.push({ start: i, end: end + 2, display: true, tex: run.slice(i + 2, end) });
      i = end + 2;
      continue;
    }
    if (!run[i + 1] || /\s/.test(run[i + 1])) {
      i++; // a lone currency sign
      continue;
    }
    let close = -1;
    for (let j = run.indexOf('$', i + 1); j >= 0; j = run.indexOf('$', j + 1)) {
      if (!/\s/.test(run[j - 1]) && !/\d/.test(run[j + 1] || '')) {
        close = j;
        break;
      }
    }
    const tex = close < 0 ? '' : run.slice(i + 1, close);
    if (close < 0 || /\n/.test(tex) || looksLikeProse(tex)) {
      i++;
      continue;
    }
    spans.push({ start: i, end: close + 1, display: false, tex });
    i = close + 1;
  }
  return spans;
}

// `$5, discount $x$` passes the delimiter rules but is a price, not a
// formula: no math syntax at all and a real word in it.
const MATH_SYNTAX = /[\\{}_^=+\-*/<>()[\]|]/;
function looksLikeProse(tex) {
  return !MATH_SYNTAX.test(tex) && /[A-Za-z]{4,}\s/.test(tex);
}

// Stricter still for the saved HTML, where a wrong formula disfigures the text.
// With no math syntax at all, a run of words is prose (a compact token such as
// `x`, `2x` or `i, j` is not), and so is CJK text that names no TeX command.
// Chinese needs no space before `$`, so "定价$9,其中$x$为变量" pairs the price
// with the opening `$` of $x$ by the delimiter rules alone.
const CJK = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|[\u{3000}-\u{303f}\u{ff00}-\u{ffef}]/u;
const isProse = (tex) => (CJK.test(tex) && !/\\[a-zA-Z]/.test(tex)) || (!MATH_SYNTAX.test(tex) && /\s/.test(tex) && /[A-Za-z]{2,}/.test(tex));

/**
 * findMathSpans() as the saved HTML needs it (math-svg.mjs). Two differences,
 * both about a single `$`:
 *
 * - It pairs only with the next `$` of the run. When that one cannot close — a
 *   space before it, a digit after it — the opening `$` is an ordinary
 *   character and the scan moves on to it. findMathSpans() looks further for a
 *   closing `$` instead, so in "costs $5 and $10, save $200. Math: $x_1 + x_2$"
 *   it takes "5 and $10, save $200. Math: $x_1 + x_2" for one formula. The
 *   markdown reads the same either way (the LaTeX comes back as the very text
 *   it replaced); typeset, it would turn the prose into math.
 * - What it holds must not be prose (isProse above).
 *
 * `$$…$$`, `\[…\]` and `\(…\)` are taken as they are.
 */
export function findStrictSpans(run) {
  const spans = [];
  let i = 0;
  while (i < run.length) {
    const ch = run[i];
    if (ch === '\\') {
      const open = run[i + 1];
      const close = open === '[' ? '\\]' : open === '(' ? '\\)' : null;
      const end = close ? run.indexOf(close, i + 2) : -1;
      if (end >= 0) {
        spans.push({ start: i, end: end + 2, display: open === '[', tex: run.slice(i + 2, end) });
        i = end + 2;
      } else {
        i += 2; // an escaped character (such as \$) is never a delimiter
      }
    } else if (ch === '$' && run[i + 1] === '$') {
      const end = run.indexOf('$$', i + 2);
      if (end < 0) {
        i += 2;
      } else {
        spans.push({ start: i, end: end + 2, display: true, tex: run.slice(i + 2, end) });
        i = end + 2;
      }
    } else if (ch === '$' && run[i + 1] && !/\s/.test(run[i + 1])) {
      const close = run.indexOf('$', i + 1);
      const tex = close < 0 ? '' : run.slice(i + 1, close);
      if (close < 0 || /\s/.test(run[close - 1]) || /\d/.test(run[close + 1] || '') || isProse(tex)) {
        i++; // a currency sign; the `$` that could not close is next looked at as an opening one
      } else {
        spans.push({ start: i, end: close + 1, display: false, tex });
        i = close + 1;
      }
    } else {
      i++;
    }
  }
  return spans;
}

// Text inside these is code, not prose: never scanned for TeX.
const SKIP = new Set(['code', 'pre', 'kbd', 'samp', 'textarea', 'script', 'style', 'svg', 'math', 'noscript']);
// TeX is matched within one block: `$` signs in two different paragraphs or
// list items never pair up. (math-svg.mjs uses the same blocks to tell a
// display formula of its own from one inside a sentence.)
export const BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'center', 'dd', 'details', 'div', 'dl', 'dt',
  'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'li', 'main', 'nav',
  'ol', 'p', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);

/**
 * Replace formulas under `content` with tokens and return the store that
 * restoreMath() needs: `[{ tex, display }]`. `findSpans` is the scanner for
 * raw TeX in text: findMathSpans() for the markdown, findStrictSpans() for the
 * saved HTML (math-svg.mjs).
 */
export function protectMath(content, $, { findSpans = findMathSpans } = {}) {
  const store = [];
  const token = (tex, display) => `${TOKEN}${store.push({ tex, display }) - 1}@@`;

  // 1. formulas that arrived as markup (mathToTex ran before the snapshot)
  content.find('.wx-math-display, .wx-math').each((_, el) => {
    const $el = $(el);
    const display = $el.hasClass('wx-math-display');
    const text = $el.text();
    $el.replaceWith(token(display ? text.replace(/^\$\$\s*/, '').replace(/\s*\$\$$/, '') : text.replace(/^\$/, '').replace(/\$$/, ''), display));
  });

  // 2. raw TeX in text nodes. A formula may straddle inline elements
  //    (`$x<em>i</em>$`), so each block's text nodes are scanned as one run.
  const groups = new Map();
  const visit = (el, block) => {
    if (SKIP.has(el.name)) return;
    for (const child of el.children || []) {
      if (child.type === 'text') {
        if (block) groups.get(block).push(child);
      } else if (child.type === 'tag') {
        if (child.name === 'br') {
          if (block) groups.get(block).push({ barrier: true });
        } else if (BLOCK.has(child.name)) {
          groups.set(child, []);
          visit(child, child);
        } else {
          visit(child, block);
        }
      }
    }
  };
  const rootEl = content.get(0);
  if (rootEl) {
    groups.set(rootEl, []);
    visit(rootEl, rootEl);
  }
  for (const nodes of groups.values()) {
    const starts = [];
    let run = '';
    nodes.forEach((node, k) => {
      starts[k] = run.length;
      run += node.barrier ? '\n' : node.data;
    });
    if (!run.includes('$') && !run.includes('\\')) continue;
    for (const { start, end, display, tex } of findSpans(run).reverse()) {
      // node holding a run offset (the last node that starts at or before it)
      const at = (offset) => {
        let k = -1;
        for (let t = 0; t < starts.length && starts[t] <= offset; t++) k = t;
        return k;
      };
      const i = at(start);
      const j = at(end - 1);
      // a barrier is a "\n": a span can start or end on one only by mistake
      if (i < 0 || j < i || nodes[i].barrier || nodes[j].barrier) continue;
      const head = nodes[i].data.slice(0, start - starts[i]);
      const tail = j === i ? nodes[i].data.slice(end - starts[i]) : nodes[j].data.slice(end - starts[j]);
      if (i === j) {
        nodes[i].data = head + token(tex, display) + tail;
      } else {
        nodes[i].data = head + token(tex, display);
        for (let k = i + 1; k < j; k++) if (!nodes[k].barrier) nodes[k].data = '';
        nodes[j].data = tail;
      }
    }
  }
  return store;
}

// A token that is the only thing on its line (after an optional list or quote
// prefix) becomes a block; anything else stays inline.
const TOKEN_LINE = /^([ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?)(@@MATH(\d+)@@)[ \t]*$/;

/**
 * Put the formulas back into the markdown produced from the protected body.
 * Call it after every other md post-processing step.
 */
export function restoreMath(md, store) {
  if (!md.includes(TOKEN)) return md;
  const inline = (entry) => {
    const tex = (entry?.tex || '').replace(/\s*\n\s*/g, ' ').trim();
    return !tex ? '' : entry.display ? `$$${tex}$$` : `$${tex}$`;
  };
  const out = [];
  for (const line of md.split('\n')) {
    const m = TOKEN_LINE.exec(line);
    const tex = m && store[Number(m[3])]?.display ? store[Number(m[3])].tex.trim() : '';
    if (tex) {
      const indent = m[1].replace(/[^\s>]/g, ' '); // continuation lines line up under the list item
      const lead = /^\s*$/.test(indent) ? '' : m[1]; // a bare paragraph has no prefix to keep
      out.push('', `${lead}$$`, ...tex.split('\n').map((l) => indent + l), `${indent}$$`, '');
      continue;
    }
    // TOKEN_ENCODED_RE: a TOC item linkTocItems() pointed at a heading with math
    out.push(line.replace(TOKEN_RE, (_w, k) => inline(store[Number(k)])).replace(TOKEN_ENCODED_RE, (_w, k) => encodeURIComponent(inline(store[Number(k)]))));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}
