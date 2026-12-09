/**
 * math-svg — typeset LaTeX as inline SVG for the HTML/PDF of non-WeChat articles.
 *
 * math.mjs keeps formulas as LaTeX for the markdown, which Obsidian renders; the
 * saved HTML used to show that LaTeX as plain text. This pass finds the formulas
 * in the HTML body with the markdown pipeline's own detector (protectMath, with
 * the stricter `$` pairing of findStrictSpans()), so the HTML typesets the
 * formulas the markdown carries, and swaps each one for an SVG typeset by
 * MathJax in Node. An SVG holds glyph outlines: no web font, stylesheet or
 * script is needed to view or print the page, and the folder gains no file.
 *
 * A formula MathJax rejects stays as LaTeX source, marked, and is reported so
 * the caller can list it. Nothing here touches the network.
 */
import * as cheerio from 'cheerio';
import { BLOCK, TOKEN_RE, findStrictSpans, protectMath } from './math.mjs';

// TeX extensions that could put a link, a style or a remote resource into the
// saved page (\href, \url, \class, \style, \includegraphics, \require) stay
// off: a formula that needs one falls back to its source. noundefined and
// noerrors would draw an unknown macro or a TeX error in red instead of
// reporting it.
const UNSAFE_PACKAGES = new Set(['html', 'noundefined', 'noerrors']);

// Styles the typeset body needs. wx2md.mjs adds them only when a formula exists.
export const MATH_CSS = `
  /* Typeset formulas are inline SVG with glyph outlines: nothing to load. One wider
     than its container is scaled down instead of running off the page. */
  .wx-math-svg svg { max-width: 100%; height: auto; }
  /* a formula the renderer rejected: its LaTeX source, marked */
  .wx-math-failed { background: #fff1f0; }
`;

let typesetter = null; // one MathJax document per process, loaded on first use

/** Resolves to `(tex, display) => svgMarkup`; throws when MathJax cannot be loaded. */
async function loadTypesetter() {
  if (typesetter) return typesetter;
  const [{ mathjax }, { TeX }, { SVG }, { AllPackages }, { liteAdaptor }, { RegisterHTMLHandler }] = await Promise.all([
    import('mathjax-full/js/mathjax.js'),
    import('mathjax-full/js/input/tex.js'),
    import('mathjax-full/js/output/svg.js'),
    import('mathjax-full/js/input/tex/AllPackages.js'),
    import('mathjax-full/js/adaptors/liteAdaptor.js'),
    import('mathjax-full/js/handlers/html.js'),
  ]);
  const adaptor = liteAdaptor();
  RegisterHTMLHandler(adaptor);
  const doc = mathjax.document('', {
    InputJax: new TeX({
      packages: AllPackages.filter((name) => !UNSAFE_PACKAGES.has(name)),
      formatError: (_jax, err) => {
        throw err;
      },
    }),
    OutputJax: new SVG({ fontCache: 'local' }), // every SVG carries the glyphs it uses
  });
  typesetter = (tex, display) => adaptor.outerHTML(adaptor.tags(doc.convert(tex, { display, em: 16, ex: 8 }), 'svg')[0]);
  return typesetter;
}

const attr = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const text = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

/**
 * Typeset the formulas in an article body. `bodyHtml` is the markup the saved
 * HTML is about to carry.
 *
 * Returns `{ html, css, rendered, failed, error }` and never throws: `html`
 * replaces `bodyHtml` (the same string when there is no formula), `css` is ''
 * exactly when nothing changed, `failed` lists the formulas left as LaTeX
 * source as `[{ tex, display, error }]`, and `error` is set when the renderer
 * itself could not be used — the body is then returned unchanged.
 */
export async function typesetMath(bodyHtml, { load = loadTypesetter } = {}) {
  const unchanged = { html: bodyHtml, css: '', rendered: 0, failed: [], error: '' };
  try {
    const $ = cheerio.load(`<div id="wx-root">${bodyHtml}</div>`);
    const root = $('#wx-root');
    // A formula that came as markup sits in a wx-math-display block of its own.
    // protectMath() replaces that block along with its content, so a plain block
    // is put around each one to carry the layout.
    root.find('.wx-math-display').wrap('<div></div>');
    const store = protectMath(root, $, { findSpans: findStrictSpans }); // the formulas the markdown carries, as tokens here
    if (!store.length) return unchanged;

    const convert = await load();
    const done = [];
    for (const { tex, display } of store) {
      try {
        const svg = await convert(tex, display);
        if (typeof svg !== 'string' || !svg.startsWith('<svg')) throw new Error('no SVG returned');
        done.push({ svg });
      } catch (e) {
        done.push({ error: String(e?.message || e).split('\n')[0] });
      }
    }

    // A display formula that has a line to itself is laid out as a block of its
    // own; one inside a sentence stays inline, as in the markdown. The lines of
    // a block are its text between the <br>s; anything that is not inline text
    // (an image, a nested block, …) counts as content of its line. The breaks
    // around such a formula go: beside a block they would leave empty lines.
    const rootEl = root.get(0);
    const TOKEN = new RegExp(TOKEN_RE.source); // without /g: .test() keeps no state
    const tokenText = (n) => TOKEN_RE.source.replace('(\\d+)', n);
    const rawText = (el) => (el.children || []).map((c) => (c.type === 'text' ? c.data : rawText(c))).join('');
    const OBJECT = new Set(['img', 'svg', 'video', 'audio', 'iframe', 'picture', 'object', 'embed', 'canvas', 'hr', 'input', 'button', 'select', 'textarea', 'template']);
    const linesCache = new Map(); // block element → [{ text, br }], br being the <br> that ends the line
    const linesOf = (block) => {
      if (!linesCache.has(block)) {
        const lines = [{ text: '', br: null }];
        const walk = (el) => {
          for (const child of el.children || []) {
            if (child.type === 'text') lines[lines.length - 1].text += child.data;
            else if (child.type === 'tag') {
              if (child.name === 'br') {
                lines[lines.length - 1].br = child;
                lines.push({ text: '', br: null });
              } else if (BLOCK.has(child.name) || OBJECT.has(child.name)) lines[lines.length - 1].text += '\u{fffc}';
              else walk(child);
            }
          }
        };
        walk(block);
        linesCache.set(block, lines);
      }
      return linesCache.get(block);
    };
    const breaks = []; // the <br>s that flank a formula of its own
    const layoutOf = (node, n) => {
      if (!store[n].display) return 'inline';
      let block = rootEl;
      for (let up = node.parent; up; up = up.parent) {
        if (up === rootEl || BLOCK.has(up.name)) {
          block = up;
          break;
        }
      }
      const lines = linesOf(block);
      const k = lines.findIndex(({ text }) => text.includes(tokenText(n)));
      const line = lines[k];
      if (!line || (line.text.match(TOKEN_RE) || []).length !== 1 || line.text.replace(TOKEN_RE, '').trim() !== '') return 'inline';
      breaks.push(line.br, lines[k - 1]?.br);
      return 'block';
    };
    // Every token becomes a sentinel that comes through the serializer as plain
    // text; the typeset markup goes in afterwards, unparsed. A sentinel is a pair
    // of private-use code points, which article text does not contain.
    const code = [0xe000, 0xe002, 0xe004].find((cp) => !rawText(rootEl).includes(String.fromCharCode(cp)));
    if (code === undefined) throw new Error('cannot mark the formulas in this page');
    const open = String.fromCharCode(code);
    const close = String.fromCharCode(code + 1);
    const SENTINEL = new RegExp(`${open}(\\d+)${close}`, 'g');
    const marks = []; // { n, layout } for every token, in document order
    const visit = (el) => {
      for (const child of el.children || []) {
        if (child.type === 'text') {
          if (!TOKEN.test(child.data)) continue;
          child.data = child.data.replace(TOKEN_RE, (_whole, id) => {
            marks.push({ n: Number(id), layout: layoutOf(child, Number(id)) });
            return `${open}${marks.length - 1}${close}`;
          });
        } else if (child.type === 'tag') visit(child);
      }
    };
    visit(rootEl);
    for (const br of breaks) if (br) $(br).remove();
    const markup = ({ n, layout }) => {
      const source = store[n].tex.trim();
      const latex = store[n].display ? `$$ ${source} $$` : `$${source}$`;
      if (done[n].error) {
        const cls = `wx-math wx-math-failed${layout === 'block' ? ' wx-math-display' : ''}`;
        return `<span class="${cls}" data-tex="${attr(source)}" title="${attr(`wx2md: not typeset, LaTeX source shown (${done[n].error})`)}">${text(latex)}</span>`;
      }
      // MathJax's SVG is role="img": the TeX becomes its name, so assistive
      // technology still gets what the plain LaTeX source used to say.
      return `<span class="wx-math-svg${layout === 'block' ? ' wx-math-display' : ''}" data-tex="${attr(source)}">${done[n].svg.replace('<svg ', `<svg aria-label="${attr(source)}" `)}</span>`;
    };
    // in document order: protectMath() numbers the formulas of a block from its end
    const failed = marks.flatMap(({ n }) => (done[n].error ? [{ tex: store[n].tex.trim(), display: store[n].display, error: done[n].error }] : []));
    return {
      html: root.html().replace(SENTINEL, (_whole, k) => markup(marks[Number(k)])),
      css: MATH_CSS,
      rendered: done.length - failed.length,
      failed,
      error: '',
    };
  } catch (e) {
    return { ...unchanged, error: String(e?.message || e).split('\n')[0] };
  }
}
