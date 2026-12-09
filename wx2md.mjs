#!/usr/bin/env node
/**
 * wx2md — convert a web article to Markdown (with local image assets) and a
 * typeset PDF. Built for WeChat official-account articles
 * (mp.weixin.qq.com/s/...); the same command also saves Meituan's tech blog,
 * Juejin, InfoQ and plain server-rendered article pages (sources.mjs).
 *
 * Usage:
 *   node wx2md.mjs <article-url> [--out <dir>] [--no-pdf]
 *
 *   Default --out: the Obsidian vault folder for WeChat saves
 *   (DEFAULT_OUT_ROOT below); other sources go to a sibling folder of it.
 *
 * Output layout:
 *   <out>/<title>/<title>.md         (clean markdown, images localized)
 *   <out>/<title>/assets/img-001.jpg ...
 *   <out>/<title>/<title>.html       (original article styling)
 *   <out>/<title>/<title>.pdf        (unless --no-pdf; rendered from the HTML)
 *
 * The markdown is the clean text source; the HTML/PDF render the ORIGINAL
 * styled DOM (brand colors, cards, quote boxes survive). Content is identical
 * across all three. Formulas of the other sources are LaTeX in the markdown
 * and typeset SVG in the HTML/PDF (math-svg.mjs).
 *
 * Layout of the code: everything below is a function of its inputs, `run()`
 * at the bottom is the whole pipeline, and the CLI is the wrapper after it.
 * test.mjs imports run() and drives it with a stubbed fetch.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { inferCodeLangs } from './code-lang.mjs';
import { normalizeCodeBlocks } from './code-blocks.mjs';
import { extractArticle, NoBodyError } from './sources.mjs';
import { protectMath, restoreMath } from './math.mjs';
import { typesetMath } from './math-svg.mjs';
import * as cheerio from 'cheerio';
import puppeteer from 'puppeteer';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://mp.weixin.qq.com/';
const WECHAT_HEADERS = { 'User-Agent': UA, Referer: REFERER };
// Other sites never see the WeChat Referer; none of the supported image hosts
// needs one.
const IMAGE_HEADERS = { 'User-Agent': UA, Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8' };
const DEFAULT_OUT_ROOT = process.env.WX2MD_OUT || '/home/river/ObsidianNote/work/AI文章/微信公众号';

// -------------------------------------------------------------- helpers ----
// WeChat pages are fetched exactly as before (same headers, no timeout).
async function fetchPage(u, { wechat, fetchImpl }) {
  const headers = wechat
    ? WECHAT_HEADERS
    : { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' };
  let res;
  try {
    res = await fetchImpl(u, { headers, ...(wechat ? {} : { signal: AbortSignal.timeout(30000) }) });
  } catch (e) {
    if (e?.name === 'TimeoutError') throw new Error(`fetch article failed: no response within 30s`);
    throw new Error(`fetch article failed: ${e?.cause?.code || e?.cause?.message || e.message}`);
  }
  if (!res.ok) throw new Error(`fetch article failed: HTTP ${res.status}`);
  return { html: await res.text(), finalUrl: res.url || u }; // res.url = where redirects ended
}

async function pool(items, size, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await Promise.resolve(fn(items[i], i)).catch((e) => ({ error: e }));
    }
  });
  await Promise.all(workers);
  return results;
}

function pickMeta(html, $) {
  const text = (sel) => $(sel).first().text().replace(/\s+/g, ' ').trim();
  let title = text('#activity-name') || text('.rich_media_title');
  if (!title) title = $('meta[property="og:title"]').attr('content')?.trim() || 'untitled';
  let account = text('#js_name') || text('.profile_nickname');
  if (!account) account = html.match(/var\s+nickname\s*=\s*"([^"]*)"/)?.[1] || '';
  let author =
    text('#js_author') ||
    $('meta[name="author"]').attr('content')?.trim() ||
    html.match(/var\s+author\s*=\s*"([^"]*)"/)?.[1] ||
    '';
  // WeChat often fills author with the account name itself — drop the duplicate.
  if (!author || author === account) author = '';
  let date = text('#publish_time');
  if (!date) {
    date =
      html.match(/var\s+(?:ct|createTime)\s*=\s*"([^"]+)"/)?.[1] ||
      html.match(/"publish_time"[^"]*"([^"]+)"/)?.[1] ||
      '';
  }
  if (/^\d{10,}$/.test(date)) date = new Date(Number(date) * 1000).toISOString().slice(0, 10);
  date = (date || '').slice(0, 16);
  return { title, account, author, date };
}

function slugify(title) {
  return (
    title
      .replace(/[\\/:*?"<>|`'’“”\s#]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'article'
  );
}

// ------------------------------------------- pre-turndown normalisation ----
// turndown's blank rule swallows empty custom elements before any custom rule
// can match them, so structural normalisation must happen on the DOM side.
function preprocessWeirdTags(content, url) {
  // mdnice-style horizontal rules live in empty <section data-role="hr">
  content.find('section[data-role="hr"]').replaceWith('<hr>');
  // all code-block shapes → single <pre><code> (see code-blocks.mjs)
  normalizeCodeBlocks(content);
  // media embeds are blank custom elements → leave a visible marker
  const kind = { mpvoice: '语音', mpvideo: '视频', mpaudio: '音频', video: '视频', audio: '音频' };
  content.find('mpvoice, mpvideo, mpaudio, video, audio').each((_, el) => {
    const $el = content.find(el);
    const k = kind[el.tagName.toLowerCase()] || '媒体';
    $el.replaceWith(`<p>（此段为${k}，<a href="${url}">原文查看</a>）</p>`);
  });
}

// Feishu exports rectangular data tables with keyed text leaves even in the
// label row. GFM only recognises that row if the cells are th elements.
function normalizeFeishuTables(content, $) {
  for (const table of content.find('table').get()) {
    const $table = $(table);
    const sections = $table.children();
    if (sections.length !== 1 || !sections.is('tbody') || $table.parents('table').length) continue;
    const rows = sections.children('tr');
    const labels = rows.first().children('td').get();
    if (rows.length < 2 || !labels.length ||
        !labels.every(cell => $(cell).find('span[key] span[leaf]').length && $(cell).text().trim())) continue;
    if ($table.find('th, [colspan]:not([colspan="1"]), [rowspan]:not([rowspan="1"])').length ||
        $table.find('td :not(span, p, section, br, a, code, em, i, strong, b, s, strike, del, u, sub, sup, mark, kbd)').length ||
        !rows.get().every(row => $(row).children('td').length === labels.length)) continue;
    for (const cell of labels) cell.name = 'th';
  }
}

// In a Feishu paste, a styled chapter title can be immediately followed by
// prose and a picture in identical h2 wrappers. Keep the title as the anchor
// and only demote its consecutive unstyled, sentence-ending or blank leaves.
function normalizeFeishuHeadings(content, $) {
  const heading = 'h2[data-pm-slice="0 0 []"]';
  for (const el of content.find(heading).get()) {
    const title = $(el);
    const styled = title.children('span[leaf]').children('span[textstyle]');
    const style = styled.attr('style') || '';
    if (!/font-size\s*:/i.test(style) || !/font-weight\s*:\s*(?:bold|700)\b/i.test(style) ||
        styled.text() !== title.text()) continue;
    for (let next = title.next(); next.is(heading); next = next.next()) {
      if (!next.find('span[leaf]').length || next.is('[style]') ||
          next.find('[textstyle], strong, b, [style*="font-size"], [style*="font-weight"]').length) break;
      const text = next.text().trim();
      if (text && !/[。：]$/.test(text)) break;
      next.get(0).name = 'p';
    }
  }
}

// ------------------------------------------------- styled emphasis ----
// The WeChat editor marks bold/italic with inline styles on <span>, not with
// <strong>/<em> (one article: 229 bold spans vs 10 <strong> tags). turndown
// drops styles, so the emphasis would vanish entirely. Promote styled spans
// to semantic tags before conversion; turndown turns them into **…** / *…*,
// and cjkSafeStrong later swaps ** for <strong> so CJK text renders.
function promoteStyledEmphasis(content) {
  const hasBold = (s) => /font-weight\s*:\s*(bold|[5-9]\d{2})/i.test(s || '');
  const hasItalic = (s) => /font-style\s*:\s*italic/i.test(s || '');
  // reverse document order = innermost first: nested bold spans collapse into
  // <strong><strong>… (renders bold, no data loss) instead of orphaning inner
  // spans on detached nodes.
  const spans = content.find('span').get().reverse();
  for (const el of spans) {
    const $el = content.find(el);
    const b = hasBold($el.attr('style'));
    const i = hasItalic($el.attr('style'));
    if (!b && !i) continue;
    if (!$el.text().trim()) continue; // whitespace wrapper → ** around nothing
    // never wrap block content in an inline tag; inner spans were already
    // promoted by the pass above
    if ($el.find('p, div, section, table, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, pre').length) continue;
    const inner = $el.html() || '';
    if (b) $el.replaceWith(`<strong>${i ? `<em>${inner}</em>` : inner}</strong>`);
    else $el.replaceWith(`<em>${inner}</em>`);
  }
}

// ------------------------------------------------------ caption marking ----
// Figure captions: WeChat editors emit <figure><img><figcaption> (semantic),
// but older ones leave a bare centered text paragraph after the image.
// Layer 1 (figcaption) is exact; layer 2 is a conservative heuristic —
// misses degrade to a normal paragraph (harmless), false positives eat real
// prose (harmful), so the structural conditions stay strict.
const CAPTION_SYMBOL = /^[▲△▼▽◇◆●○■□※◎]|^图\s*\d|^Fig\.?\s*\d/i;
const CAPTION_LEN = 100; // relaxed to 160 when a caption symbol leads the text

function markCaptions(content) {
  const root = content.get(0);
  content.find('p, section').each((_, el) => {
    const $el = content.find(el);
    if ($el.attr('data-wx-caption')) return;
    // leaf text block only — anything structural disqualifies
    if ($el.find('img, ul, ol, table, h1, h2, h3, h4, h5, h6, pre, blockquote, p, section').length) return;
    const text = $el.text().trim();
    if (!text) return;
    if (text.length > (CAPTION_SYMBOL.test(text) ? 160 : CAPTION_LEN)) return;
    // the block right before (skipping one blank sibling) must contain an image
    let prev = $el.prev();
    if (prev.length && !prev.text().trim() && !prev.find('img').length) prev = prev.prev();
    if (!prev.length || !prev.find('img').length) return;
    // centered: itself or any ancestor up to #js_content
    let n = $el;
    while (n.length && n.get(0) !== root) {
      if (/text-align\s*:\s*center/i.test(n.attr('style') || '')) {
        $el.attr('data-wx-caption', '1');
        return;
      }
      n = n.parent();
    }
  });
}

function extFor(src, attrs = {}) {
  const fmt = (attrs.type || attrs.format || '').replace('svg+xml', 'svg');
  const fromUrl = new URL(src, 'https://x.invalid').searchParams.get('wx_fmt') || '';
  const f = (fmt || fromUrl).toLowerCase();
  if (/^(jpg|jpeg|png|gif|webp|svg|bmp)$/.test(f)) return f === 'jpeg' ? 'jpg' : f;
  if (/\/(sz_)?mmbiz_(gif|png|jpg|jpeg|svg)\//.test(src)) return src.match(/mmbiz_(gif|png|jpg|jpeg|svg)/)[1].replace('jpeg', 'jpg');
  return 'jpg';
}

// ---------------------------------------------- inline svg / embed → asset ----
// WeChat renders MathJax formulas as inline <svg> (data-mjx-* attrs) and
// remote formulas as <embed data-type="svg+xml">. Both become local .svg
// assets so formulas survive as vector images in md and PDF.
async function saveFormulas(content, assetsDir, relPrefix, $) {
  await mkdir(assetsDir, { recursive: true });
  const writes = [];
  let n = 0;
  // inline <svg> → serialize to file
  content.find('svg').each((_, el) => {
    const $el = content.find(el);
    const html = $.html($el);
    if (!html || html.length < 40) return; // stray fragment
    const name = `formula-${String(++n).padStart(3, '0')}.svg`;
    writes.push(writeFile(path.join(assetsDir, name), html, 'utf8'));
    $el.replaceWith(`<img data-wx-local="${relPrefix}/${name}" alt="">`);
  });
  // <embed data-type="svg+xml" src="https://…svg"> → normal remote image
  content.find('embed').each((_, el) => {
    const $el = content.find(el);
    const src = $el.attr('src') || '';
    if (/^https?:\/\//.test(src) && /svg/i.test($el.attr('data-type') || '')) {
      $el.replaceWith(`<img data-src="${src}" alt="">`);
    } else {
      $el.replaceWith('<p>[嵌入内容已省略]</p>');
    }
  });
  await Promise.all(writes);
  return n;
}

// ----------------------------------------------------------- image fetch ----
// Other sites lie about image types (a `.png` path serving WebP), so for them
// the bytes decide the extension; WeChat keeps reading it off its own markup.
function sniffImageExt(buf) {
  const latin = (a, b) => buf.subarray(a, b).toString('latin1');
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (latin(0, 4) === 'RIFF' && latin(8, 12) === 'WEBP') return 'webp';
  if (latin(4, 8) === 'ftyp' && /avif|avis/.test(latin(8, 12))) return 'avif';
  if (buf[0] === 0x89 && latin(1, 4) === 'PNG') return 'png';
  if (/^GIF8[79]a$/.test(latin(0, 6))) return 'gif';
  if (latin(0, 2) === 'BM') return 'bmp';
  if (/^\s*(?:<\?xml|<!--|<svg)/i.test(buf.subarray(0, 512).toString('utf8'))) return 'svg';
  return '';
}

/**
 * `names` (other sources only): Map of image URL → file number, in document
 * order, one entry per distinct URL. Without it the WeChat behaviour applies:
 * files are numbered in the order downloads start.
 */
async function downloadImages($, imgNodes, assetsDir, relPrefix, { headers = WECHAT_HEADERS, names = null, fetchImpl = fetch, warn = console.warn } = {}) {
  await mkdir(assetsDir, { recursive: true });
  const map = new Map(); // data-src -> relative local path
  let failures = 0;
  let seq = 0;
  await pool(imgNodes, 6, (node) => {
    const $n = $(node);
    const src = $n.attr('data-src') || $n.attr('src') || '';
    if (!src || !/^https?:\/\//.test(src) || map.has(src)) return;
    const slot = names ? names.get(src) : null;
    if (names && !slot) return; // the same picture twice: one file, named after its first occurrence
    const n = slot ? slot.n : ++seq;
    const ext = extFor(src, { type: $n.attr('data-type'), format: $n.attr('data-format') });
    const stem = `img-${String(n).padStart(3, '0')}`;
    const name = `${stem}.${ext}`;
    return (async () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const res = await fetchImpl(src, { headers });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length < 100) throw new Error(`suspicious tiny body (${buf.length}B)`);
          const file = names ? `${stem}.${sniffImageExt(buf) || slot.ext || 'jpg'}` : name;
          await writeFile(path.join(assetsDir, file), buf);
          map.set(src, `${relPrefix}/${file}`);
          return;
        } catch (e) {
          if (attempt === 3) {
            failures++;
            warn(`  ! image failed, keeping remote URL: ${src} (${e.message})`);
          } else {
            await new Promise((r) => setTimeout(r, 500 * attempt));
          }
        }
      }
    })();
  });
  return { map, total: names ? names.size : seq, failures };
}

// Inline markdown renders literally inside HTML blocks — map it to HTML tags
// for the caption/decoration lines we emit as raw HTML.
function mdInlineToHtml(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\*([^*\s][^*]*?)\*/g, '<i>$1</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>');
}

// `**bold**` flanking CJK text breaks CommonMark flanking rules: 的**“x”** cannot
// open (letter before, punctuation after) and ：**后文 cannot close (punctuation
// before, letter after), so Obsidian shows raw asterisks. Swap strong for
// <strong> — renders everywhere. Inline code and fenced blocks are skipped.
function cjkSafeStrong(md) {
  const lines = md.split('\n');
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { inFence = !inFence; continue; }
    if (inFence) continue;
    lines[i] = lines[i]
      .split(/(`[^`]*`)/g)
      .map((p) => (p.startsWith('`') ? p : p.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')))
      .join('');
  }
  return lines.join('\n');
}

// ------------------------------------------------------------- markdown ----
function buildTurndown(imgMap) {
  const td = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    br: '  ',
    emDelimiter: '*', // '_' breaks next to CJK text in CommonMark renderers
  });
  td.use(gfm);
  td.remove([
    'script', 'style', 'noscript', 'mpchecktext', 'iformix',
    'mp-common-profile', // author card at article end (old tag)
    'mpprofile',         // author card at article end (new tag)
    'mp-style-type',     // empty style container
    'iframe',            // embeds (music cards etc.) — page context won't carry over
  ]);
  // WeChat images: real src lives in data-src (lazily loaded);
  // formulas serialized by saveFormulas carry a local path in data-wx-local.
  // Centered via <div align="center"> — works in Obsidian, Chrome and most renderers.
  td.addRule('wechat-image', {
    filter: 'img',
    replacement: (_c, node) => {
      const alt = (node.getAttribute('alt') || '').replace(/[\[\]\n"]/g, ' ').trim();
      const localAttr = node.getAttribute('data-wx-local');
      if (localAttr) return `\n\n<div align="center"><img src="${localAttr}" alt="${alt}"></div>\n\n`;
      const src = node.getAttribute('data-src') || node.getAttribute('src') || '';
      if (!src) return '';
      const target = imgMap.get(src) || src;
      return `\n\n<div align="center"><img src="${target}" alt="${alt}"></div>\n\n`;
    },
  });
  // Other sources: an image between words (an emoji, an icon) stays inline —
  // the block above would cut its sentence in three. sources.mjs marks those.
  td.addRule('inline-image', {
    filter: (node) => node.nodeName === 'IMG' && node.getAttribute('data-wx-inline') === '1',
    replacement: (_c, node) => {
      const alt = (node.getAttribute('alt') || '').replace(/[\[\]\n"]/g, ' ').trim();
      const src = node.getAttribute('src') || '';
      return src ? `![${alt}](${imgMap.get(src) || src})` : '';
    },
  });
  // WeChat "maybe you also want to read" anchors carry the title in textvalue
  // with no text content — use it instead of emitting an empty []() link.
  td.addRule('wechat-link', {
    filter: 'a',
    replacement: (content, node) => {
      const href = node.getAttribute('href') || '';
      let text = content.trim();
      if (!text) text = (node.getAttribute('textvalue') || '').trim();
      if (!href) return text;
      if (!text) return '';
      return `[${text}](${href})`;
    },
  });
  // Media embeds and mdnice hr sections are EMPTY custom elements: turndown's
  // blank rule fires before any custom rule can match, so they are normalized
  // in preprocessWeirdTags() instead — no rules here for them.
  // Inline semantics with no markdown syntax → keep as HTML (Obsidian & Chrome render both).
  const keepInline = (tag) =>
    td.addRule(`keep-${tag}`, {
      filter: tag,
      replacement: (c) => {
        const t = c.trim().replace(/\\([[\]`*_])/g, '$1'); // inside HTML, markdown escapes show literally
        return t ? `<${tag}>${t}</${tag}>` : '';
      },
    });
  keepInline('sup');
  keepInline('sub');
  keepInline('u');
  keepInline('mark');
  keepInline('kbd');
  // gfm's strikethrough only covers <del>; editors also emit <s>/<strike>.
  td.addRule('strikethrough-s', {
    filter: ['s', 'strike'],
    replacement: (c) => (c.trim() ? `~~${c.trim()}~~` : ''),
  });
  // Figure captions: native <figcaption> or blocks marked by markCaptions().
  // Inline markdown inside an HTML block renders literally — convert to HTML tags.
  td.addRule('wechat-figcaption', {
    filter: (node) =>
      node.nodeName === 'FIGCAPTION' || node.getAttribute?.('data-wx-caption') === '1',
    replacement: (content) => {
      const t = mdInlineToHtml(content.replace(/\s*\n+\s*/g, ' ').trim());
      return t ? `\n\n<p align="center">${t}</p>\n\n` : '';
    },
  });
  // turndown-plugin-gfm's table rule and its keep filter both evaluate
  // isHeadingRow(node.rows[0]) without checking that the table has a row, so a
  // row-less <table></table> shell (published article source carries them)
  // throws and aborts the whole conversion. Rules added after gfm are tried
  // first: a table without rows is no GFM table — its contents, if any, pass
  // through as ordinary blocks.
  td.addRule('rowless-table', {
    filter: (node) => node.nodeName === 'TABLE' && node.rows.length === 0,
    replacement: (content) => `\n\n${content}\n\n`,
  });
  // WeChat wraps cell contents in block elements (<p>/<section>), so the gfm
  // plugin emits newlines inside cells and GFM rows shatter. Flatten to one
  // line and protect literal pipes ("ls | grep") from opening another cell.
  td.addRule('wechat-table-cell', {
    filter: ['th', 'td'],
    replacement: (content, node) =>
      `${node.previousElementSibling ? '' : '| '}${content.replace(/\s*\n+\s*/g, ' ').trim().replace(/(?<!\\)\|/g, '\\|')} |`,
  });
  return td;
}

// title, account, author, date, fetched, source — and `platform` as the last
// key for everything that is not a WeChat article (sources.mjs sets it).
function frontmatter(meta, { url, fetched }) {
  const lines = [
    '---',
    `title: "${meta.title.replace(/"/g, '\\"')}"`,
    `account: "${meta.account.replace(/"/g, '\\"')}"`,
  ];
  if (meta.author) lines.push(`author: "${meta.author.replace(/"/g, '\\"')}"`);
  if (meta.date) lines.push(`date: ${meta.date}`);
  lines.push(`fetched: ${fetched}`, `source: ${url}`);
  if (meta.platform) lines.push(`platform: "${meta.platform.replace(/"/g, '\\"')}"`);
  lines.push('---');
  return lines.join('\n');
}

// ------------------------------------------------ md post-processing ----
// Decorative separator lines: "----------  END  ----------" or bare "----"
// arrive as (escaped) literal text; normalize to a centered label or an hr.
function normalizeDecorativeLines(md) {
  return md
    .replace(
      /^[ \t]*\\?[ \t]*[-—=_*·~]{3,}[ \t ]+(\S[^\n]{0,28}?)[ \t ]+[-—=_*·~]{3,}[ \t]*$/gm,
      (_f, mid) => `\n<p align="center">${mdInlineToHtml(mid.trim())}</p>\n`,
    )
    .replace(/^[ \t]*\\?[-—=_*·~]{3,}[ \t ]*$/gm, '---');
}

// mdnice/WeChat lists carry a literal bullet glyph ("<li><span>•&nbsp;</span>…")
// inside every item; turndown adds the real md marker, so the glyph renders as
// a doubled bullet ("- • text"). Strip the glyph only right after a list
// marker — bare "• text" paragraphs outside lists stay untouched.
function dedupeListGlyphs(md) {
  return md.replace(
    /^(\s*(?:[-*+]|\d+[.)])[ \t]+)[•·●○■□▪◆◇▲△▼▽][ \t ]*/gm,
    '$1',
  );
}

// Turn list items that exactly match a heading into in-page anchor links.
// Obsidian resolves `#heading text`; anchors live in Obsidian only — the
// styled PDF renders the original DOM, not the markdown.
function linkTocItems(md) {
  const heads = [...md.matchAll(/^#{2,6} (.+)$/gm)].map((m) => m[1].trim());
  if (!heads.length) return md;
  const norm = (s) => s.replace(/[\s ]+/g, '');
  const byKey = new Map(heads.map((h) => [norm(h), h]));
  return md.replace(/^(\s*(?:[-*+]|\d+[.)])[ \t]+)(.+?)[ \t]*$/gm, (full, pre, text) => {
    const t = text.trim();
    if (/[[\]]/.test(t)) return full;
    const hit = byKey.get(norm(t));
    if (!hit) return full;
    return `${pre}[${t}](#${encodeURIComponent(hit)})`;
  });
}

// WeChat's "maybe you also want to read" widgets emit the SAME url twice per
// item (an empty anchor with textvalue + a real text anchor). Keep one link
// per url per line — the one with the longer label.
function dedupeInlineLinks(md) {
  return md
    .split('\n')
    .map((line) => {
      if (line.startsWith('| ') && line.endsWith(' |')) return line; // distinct cells can link to the same URL
      const re = /\[([^\]]*)\]\((https?:[^)\s]+)\)/g;
      const urls = new Map();
      for (const m of line.matchAll(re)) {
        const prev = urls.get(m[2]);
        if (!prev || m[1].length > prev.length) urls.set(m[2], m[1]);
      }
      if (!urls.size) return line;
      let out = line;
      for (const [url, keepText] of urls) {
        const esc = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        let kept = false;
        out = out.replace(new RegExp(`\\[[^\\]]*\\]\\(${esc}\\)`, 'g'), () => {
          if (kept) return '';
          kept = true;
          return `[${keepText}](${url})`;
        });
      }
      return out.replace(/\*\*\s*\*\*/g, '').replace(/(?<=\S) {2,}(?=\S)/g, ' ');
    })
    .join('\n');
}

// ------------------------------------------------------------------ pdf ----
// HTML/PDF render the ORIGINAL WeChat DOM snapshot (brand colors, cards, quote
// boxes survive), not the clean markdown. Our CSS is a fallback layer that the
// article's inline styles override — except font-family, which is forced back
// onto every element (zero-glyph note below).
function localizeStyledImages(src, map) {
  const $s = cheerio.load(`<div id="wx-root">${src}</div>`);
  $s('#wx-root img').each((_, el) => {
    const $img = $s(el);
    const key = $img.attr('data-src') || $img.attr('src') || '';
    const target = map.get(key) || key;
    if (target) $img.attr('src', target);
    $img.removeAttr('data-src');
  });
  return $s('#wx-root').html();
}

function styledHtml(bodyHtml, meta, { url, fetched, sourceLabel = '公众号', lang = 'zh-CN', extraCss = '' } = {}) {
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8">
<title>${escapeHtml(meta.title)}</title>
<style>
  @page { size: A4; }
  * { box-sizing: border-box; }
  body {
    font-family: "Noto Sans CJK SC","WenQuanYi Micro Hei","WenQuanYi Zen Hei","PingFang SC","Microsoft YaHei",sans-serif;
    font-size: 16px; line-height: 1.8; color: #1f2328; margin: 0;
    text-rendering: optimizeLegibility;
  }
  /* WeChat inline styles bring their own font stacks (mp-quote, "PingFang SC", …)
     with no installed match; headless Chrome then draws ZERO glyphs instead of
     falling back — whole blocks go blank. Force the doc font back on every
     element; code/pre (and their children) keep the mono stack. Colors and
     backgrounds from the article survive untouched. */
  .doc :not(pre):not(code):not(pre *):not(code *) { font-family: inherit !important; }
  .doc { max-width: 720px; margin: 0 auto; padding: 6px 2px 24px; overflow-wrap: break-word; }
  header.doc-head { border-bottom: 2px solid #d0d7de; margin-bottom: 28px; padding-bottom: 14px; }
  h1.doc-title { font-size: 24px; line-height: 1.45; margin: 0 0 10px; }
  .doc-meta { font-size: 11.5px; color: #57606a; line-height: 1.7; }
  .doc-meta a { color: #0969da; text-decoration: none; }
  /* fallbacks only — the article's inline styles override all of this */
  p { margin: 0.65em 0; }
  img { max-width: 100%; height: auto !important; }
  hr { border: none; border-top: 1px solid #d0d7de; margin: 1.6em auto; width: 60%; }
  blockquote { margin: 1em 0; padding: 2px 14px; border-left: 3px solid #d0d7de; }
  pre { background: #f6f8fa; padding: 12px 14px; border-radius: 6px; overflow-x: hidden; white-space: pre-wrap; word-break: break-word; line-height: 1.6; }
  code { font-family: "WenQuanYi Micro Hei Mono","Noto Sans Mono CJK SC",ui-monospace,monospace; font-size: 0.88em; background: #f6f8fa; padding: 2px 5px; border-radius: 4px; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: 13px; }
  th, td { border: 1px solid #d8dee4; padding: 6px 10px; text-align: left; }
  a { color: #0969da; }
${extraCss}</style></head>
<body><div class="doc">
<header class="doc-head">
  <h1 class="doc-title">${escapeHtml(meta.title)}</h1>
  <div class="doc-meta">
    ${meta.account ? `${sourceLabel}：<b>${escapeHtml(meta.account)}</b>　` : ''}
    ${meta.author ? `作者：${escapeHtml(meta.author)}　` : ''}
    ${meta.date ? `发布：${escapeHtml(meta.date)}<br>` : '<br>'}
    原文：<a href="${url}">${escapeHtml(url)}</a>（抓取于 ${fetched}）
  </div>
</header>
${bodyHtml}
</div></body></html>`;
}

// Other sources bring no inline styles (their look lives in stylesheets that
// are not saved), so the fallback layer above has to carry the whole layout:
// headings, lists, tables, centered pictures, and LaTeX shown as source (a
// formula MathJax could not typeset — the others are SVG, see math-svg.mjs).
const ARTICLE_CSS = `
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial, "Noto Sans", "Noto Sans CJK SC", "WenQuanYi Micro Hei", "PingFang SC", "Microsoft YaHei", sans-serif; }
  h1, h2, h3, h4, h5, h6 { line-height: 1.4; margin: 1.6em 0 0.6em; font-weight: 600; }
  h1 { font-size: 24px; }
  h2 { font-size: 20px; padding-bottom: 4px; border-bottom: 1px solid #eaeef2; }
  h3 { font-size: 17px; }
  h4 { font-size: 15.5px; }
  h5, h6 { font-size: 14.5px; }
  figure { margin: 1.4em 0; }
  img { display: block; margin: 1.2em auto; }
  img[data-wx-inline] { display: inline; margin: 0; vertical-align: -0.2em; }
  figcaption { font-size: 12.5px; color: #57606a; line-height: 1.6; margin-top: 6px; text-align: center; }
  ul, ol { padding-left: 1.7em; }
  li { margin: 0.25em 0; }
  li > p { margin: 0.2em 0; }
  table { font-size: 13.5px; }
  th { background: #f6f8fa; }
  blockquote { color: #57606a; background: #f6f8fa; }
  .doc .wx-math { font-family: "Latin Modern Math", "STIX Two Math", "Cambria Math", "Times New Roman", serif !important; }
  .wx-math-display { display: block; text-align: center; margin: 1em 0; overflow-x: auto; }
`;

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

async function renderPdf(htmlPath, pdfPath) {
  const browser = await puppeteer.launch({
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--font-render-hinting=none'],
  });
  try {
    const page = await browser.newPage();
    await page.goto('file://' + htmlPath, { waitUntil: 'networkidle0', timeout: 60000 });
    await page.pdf({
      path: pdfPath,
      format: 'A4',
      printBackground: true,
      margin: { top: '16mm', bottom: '18mm', left: '15mm', right: '15mm' },
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate:
        '<div style="font-family:\'WenQuanYi Micro Hei\',\'Noto Sans CJK SC\',sans-serif;font-size:10px;width:100%;text-align:center;color:#8a94a0;"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    });
    return page.pdf ? undefined : undefined;
  } finally {
    await browser.close();
  }
}

// --------------------------------------------------------- md finishing ----
// Fenced code is parked behind a one-line token while the md post-processing
// runs. Those heuristics were written for WeChat prose and would otherwise
// touch code as well (blank-line collapse, the "----" rule, `#` lines read as
// headings). Only other sources need this; WeChat keeps its original order.
function stashFences(md) {
  const blocks = [];
  const lines = md.split('\n');
  let open = null; // { ch, len, at }
  for (let i = 0; i < lines.length; i++) {
    const m = /^[ \t]*(`{3,}|~{3,})/.exec(lines[i]);
    if (!open) {
      if (m) open = { ch: m[1][0], len: m[1].length, at: i };
      continue;
    }
    if (m && m[1][0] === open.ch && m[1].length >= open.len && /^[ \t]*(?:`{3,}|~{3,})[ \t]*$/.test(lines[i])) {
      blocks.push(lines.slice(open.at, i + 1).join('\n'));
      lines.splice(open.at, i - open.at + 1, `@@WX2MDCODE${blocks.length - 1}@@`);
      i = open.at;
      open = null;
    }
  }
  return { text: lines.join('\n'), blocks };
}
const unstashFences = (md, blocks) => md.replace(/@@WX2MDCODE(\d+)@@/g, (whole, k) => blocks[Number(k)] ?? whole);

// ------------------------------------------------------------------ main ----
/**
 * The whole pipeline. `argv` is what follows `node wx2md.mjs`; `fetch` (the
 * global fetch by default), `now` (the `fetched:` date), `log` and `renderPdf`
 * are seams for test.mjs. Returns the exit code: 0 ok, 1 bad usage or fetch,
 * 2 no article.
 */
export async function run(argv, { fetch: fetchImpl = fetch, now = new Date(), log = console, renderPdf: render = renderPdf } = {}) {
  const url = argv.find((a) => !a.startsWith('--') && !/^\/?$/.test(a));
  if (!url || !/^https?:\/\//.test(url)) {
    log.error('Usage: node wx2md.mjs <article-url> [--out <dir>] [--no-pdf] [--keep-html]');
    return 1;
  }
  const opt = (name, dflt) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
  };
  const outArg = opt('--out', null);
  const WANT_PDF = !argv.includes('--no-pdf');
  const fetched = now.toISOString().slice(0, 10);

  // A page with #js_content is a WeChat article and takes the original
  // pipeline below, unchanged. Anything else goes through sources.mjs.
  const wechatUrl = /(^|\.)weixin\.qq\.com$/i.test(new URL(url).hostname);
  const { html, finalUrl } = await fetchPage(url, { wechat: wechatUrl, fetchImpl });
  const $ = cheerio.load(html);
  const wechat = $('#js_content').length > 0;
  if (wechatUrl && !wechat) {
    log.error('ERROR: #js_content not found — page may require JS rendering or the URL is not an article.');
    log.error('Tip: pass the rendered DOM via browser if this persists.');
    return 2;
  }
  let article = null;
  if (!wechat) {
    try {
      article = extractArticle($, { finalUrl, url });
    } catch (e) {
      if (!(e instanceof NoBodyError)) throw e;
      log.error(`ERROR: ${e.message}`);
      return 2; // nothing was written
    }
  }

  let content;
  let meta;
  let styledBodySrc;
  let outRoot;
  let imgOpts = {};
  let htmlOpts = {};
  let mathStore = null;
  let finish;
  if (wechat) {
    content = $('#js_content').first();
    content.find('script, style, noscript, mpchecktext, iformix').remove();
    preprocessWeirdTags(content, url);
    // Snapshot BEFORE promoteStyledEmphasis/saveFormulas rewrite emphasis and
    // formulas: the styled HTML/PDF render this original DOM (inline colors,
    // cards, inline SVGs), while the markdown pipeline continues on the mutated
    // tree below.
    styledBodySrc = content.html() || '';
    normalizeFeishuTables(content, $);
    normalizeFeishuHeadings(content, $);
    promoteStyledEmphasis(content);

    meta = pickMeta(html, $);
    outRoot = path.resolve(outArg ?? DEFAULT_OUT_ROOT);
    imgOpts = { fetchImpl, warn: log.warn }; // everything else about the image fetch stays as it was
    finish = (bodyMd) => {
      // collapse the runaway blank lines WeChat markup produces
      bodyMd = bodyMd
        .replace(/\n[ \t]+\n/g, '\n\n') // whitespace-only lines from <br> chains
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      bodyMd = normalizeDecorativeLines(bodyMd);
      bodyMd = dedupeListGlyphs(bodyMd);
      bodyMd = linkTocItems(bodyMd);
      bodyMd = dedupeInlineLinks(bodyMd).replace(/\n{3,}/g, '\n\n') + '\n';
      return cjkSafeStrong(bodyMd);
    };
  } else {
    content = article.content;
    meta = article.meta;
    // Same snapshot rule: the styled HTML/PDF show the extracted article DOM
    // before the markdown-only rewrites (emphasis, formulas, math tokens).
    styledBodySrc = content.html() || '';
    promoteStyledEmphasis(content);

    outRoot = outArg ? path.resolve(outArg) : path.resolve(path.dirname(DEFAULT_OUT_ROOT), article.folder);
    imgOpts = {
      headers: IMAGE_HEADERS, // never the WeChat Referer
      names: new Map(article.images.map((img, i) => [img.src, { n: i + 1, ext: img.ext }])), // files numbered in document order
      fetchImpl,
      warn: log.warn,
    };
    htmlOpts = { sourceLabel: '来源', lang: article.lang, extraCss: ARTICLE_CSS };
    // The WeChat-only fixes stay off: code keeps its blank lines (stashed
    // above), repeated links are left alone, formulas come back as LaTeX.
    finish = (bodyMd) => {
      const { text, blocks } = stashFences(bodyMd);
      let out = text
        .replace(/\n[ \t]+\n/g, '\n\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      out = normalizeDecorativeLines(out);
      out = dedupeListGlyphs(out);
      out = linkTocItems(out);
      out = cjkSafeStrong(out);
      return unstashFences(restoreMath(out, mathStore), blocks) + '\n';
    };
  }
  const outDir = path.join(outRoot, slugify(meta.title));
  const assetsDir = path.join(outDir, 'assets');
  await mkdir(assetsDir, { recursive: true });

  // svg/embed formulas become <img> first, so captions that follow them can match.
  const formulaCount = await saveFormulas(content, assetsDir, 'assets', $);
  markCaptions(content);
  const captionCount = content.find('[data-wx-caption]').length;

  log.log(`title  : ${meta.title}`);
  log.log(`account: ${meta.account}${meta.author ? ` | author: ${meta.author}` : ''}${meta.date ? ` | date: ${meta.date}` : ''}`);
  if (article) log.log(`platform: ${article.platform}`);
  log.log(`out    : ${outDir}`);

  const imgNodes = content.find('img').not('[data-wx-local]').toArray();
  log.log(`images : ${imgNodes.length} <img> found`);
  log.log(`formulas: ${formulaCount} inline svg saved as assets`);
  log.log(`captions: ${captionCount} heuristically marked (+ native figcaption handled in turndown)`);
  const { map: imgMap, total: imgTotal, failures: imgFailures } = await downloadImages($, imgNodes, assetsDir, 'assets', imgOpts);
  log.log(`images : ${imgTotal - imgFailures}/${imgTotal} downloaded${imgFailures ? ` (${imgFailures} kept as remote URL)` : ''}`);

  if (article) {
    mathStore = protectMath(content, $); // turndown escapes TeX: swap formulas for inert tokens first
    if (mathStore.length) log.log(`math   : ${mathStore.length} formulas kept as LaTeX`);
  }
  const td = buildTurndown(imgMap);
  let bodyMd = td.turndown(content.html() || '');
  // WeChat editors never carry the code language — infer it per fenced block
  // (code-lang.mjs) so the md ships tagged fences; unknown blocks stay bare.
  // Other sources already carry a language class when the page declares one.
  bodyMd = inferCodeLangs(bodyMd);
  bodyMd = finish(bodyMd);

  const mdPath = path.join(outDir, `${slugify(meta.title)}.md`);
  await writeFile(mdPath, `${frontmatter(meta, { url, fetched })}\n\n# ${meta.title}\n\n${bodyMd}`, 'utf8');
  const mdChars = bodyMd.replace(/\s/g, '').length;
  log.log(`md     : ${mdPath} (${mdChars} non-space chars)`);

  if (WANT_PDF) {
    const htmlPath = path.join(outDir, `${slugify(meta.title)}.html`);
    let bodyHtml = localizeStyledImages(styledBodySrc, imgMap);
    let math = null;
    if (article) {
      // Other sources keep LaTeX in the markdown; the HTML/PDF show it typeset.
      // WeChat never comes here: its formulas are SVG assets in the original DOM.
      math = await typesetMath(bodyHtml);
      bodyHtml = math.html;
      if (math.css) htmlOpts.extraCss += math.css;
    }
    await writeFile(htmlPath, styledHtml(bodyHtml, meta, { url, fetched, ...htmlOpts }), 'utf8');
    log.log(`html   : ${htmlPath}`);
    if (math?.error) {
      log.warn(`  ! formulas not typeset, LaTeX source kept in html: ${math.error}`);
    } else if (math?.rendered || math?.failed.length) {
      const left = math.failed.length;
      log.log(`math   : ${math.rendered} ${math.rendered === 1 ? 'formula' : 'formulas'} typeset in html/pdf${left ? `, ${left} shown as LaTeX source` : ''}`);
      for (const f of math.failed) log.warn(`  ! formula not typeset, LaTeX source kept: ${f.tex.replace(/\s+/g, ' ').slice(0, 80)} (${f.error})`);
    }
    const pdfPath = path.join(outDir, `${slugify(meta.title)}.pdf`);
    try {
      await render(htmlPath, pdfPath);
      log.log(`pdf    : ${pdfPath}`);
    } catch (e) {
      log.warn(`! pdf rendering failed: ${e.message}`);
      log.warn(`  styled html + markdown + assets are complete; re-run without --no-pdf later.`);
    }
  }

  log.log('done.');
  return 0;
}

// ------------------------------------------------------------------- cli ----
// Imported (test.mjs) the module only exports run(); executed it is the CLI.
const isMain = (() => {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href;
  } catch {
    return false;
  }
})();
if (isMain) {
  run(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(`ERROR: ${e.message}`);
      process.exit(1);
    });
}
