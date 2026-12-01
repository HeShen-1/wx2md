/**
 * sources — non-WeChat article sources.
 *
 * wx2md's WeChat pipeline reads one known container (#js_content) with its
 * own quirks. Everything else comes through here, in three stages:
 *
 *   1. pick the body — a small ordered per-site table for the supported
 *      channels, then generic fallbacks (article → [itemprop="articleBody"]
 *      → main); the first selector with a candidate holding real text wins;
 *   2. strip the chrome around and inside it (nav, share bars, author cards,
 *      comments, promos, screen-reader-only text, heading anchor links …);
 *   3. normalise what is left so the shared pipeline can treat it like a
 *      WeChat body: absolute links, one absolute src per image, a language
 *      class on every code block, markup formulas as LaTeX.
 *
 * Metadata is read before the chrome goes: the byline usually sits in the
 * header that is about to be dropped. Nothing here touches the network.
 */
import { normalizeCodeBlocks } from './code-blocks.mjs';
import { mathToTex } from './math.mjs';

const squash = (s) => (s || '').replace(/[​-‍﻿]/g, '').replace(/\s+/g, ' ').trim();
const nsp = (s) => (s || '').replace(/\s/g, '').length;
const http = (u) => (/^https?:\/\//i.test(u || '') ? u : '');

/** A container with fewer non-space chars than this is chrome, not an article. */
const MIN_BODY_CHARS = 100;
/** Tried after the per-site selectors, in this order. */
const FALLBACK_SELECTORS = ['article', '[itemprop="articleBody"]', 'main'];

// Where non-WeChat articles land when --out is not given: a sibling of the
// WeChat folder, mirroring how the Obsidian vault separates sources.
const ENGLISH_BLOG_HOSTS = ['anthropic.com', 'openai.com', 'lilianweng.github.io', 'simonwillison.net', 'blog.langchain.com'];
const ENGLISH_FOLDER = '英文博客';
const WEB_FOLDER = '网页';

// ---------------------------------------------------------------- sites ----
// Juejin wraps every external link in a redirector: link.juejin.cn?target=<url>.
function juejinLink(href) {
  const m = /^https?:\/\/link\.juejin\.cn\/?\?target=([^&#]+)/i.exec(href || '');
  if (!m) return href;
  try {
    return http(new URL(decodeURIComponent(m[1].replace(/\+/g, ' '))).href) || href;
  } catch {
    return href;
  }
}

// InfoQ byline row: "邱慧 | 策划: AICon… | 校验: 罗燕珊" — the author is the
// loose text, the other roles are lists.
function infoqAuthor($) {
  const $row = $('.author-detail').first().clone();
  $row.find('ul, div').remove();
  return $row.text();
}

// InfoQ editors append conference/course ads to the article itself, as plain
// blocks: <p>会议推荐</p><img><p>…报名…</p>. Cut from such a label to the end
// — but only when that tail is short; a long tail is still the author's text.
const INFOQ_PROMO_LABELS = new Set(['会议推荐', '活动推荐', '课程推荐', '直播推荐', '专题推荐']);
function trimInfoqPromo(content, $) {
  const kids = content.children().toArray();
  const MAX_BLOCKS = 6;
  const MAX_CHARS = 800;
  for (let i = kids.length - 1; i >= 0 && i >= kids.length - MAX_BLOCKS; i--) {
    if (!INFOQ_PROMO_LABELS.has(squash($(kids[i]).text()))) continue;
    if (nsp(kids.slice(i).map((el) => $(el).text()).join('')) > MAX_CHARS) return;
    kids.slice(i).forEach((el) => $(el).remove());
    return;
  }
}

/**
 * Supported channels, first match wins. `platform` is the label used in the
 * frontmatter; `folder` overrides the default output folder (the three Chinese
 * channels each get their own, English blogs share one — see folderFor);
 * `selectors` are tried in order before the generic fallbacks; `byline` names
 * the page's own author / date, ahead of its machine-readable metadata.
 */
export const SITES = [
  {
    id: 'meituan',
    hosts: ['tech.meituan.com'],
    platform: '美团技术团队',
    folder: '美团技术团队',
    selectors: ['.vp-page-content'],
    drop: ['.vp-post-header'], // cover, title, team/date row, tags
    byline: { author: '.vp-post-department', date: '.vp-post-date' },
  },
  {
    id: 'juejin',
    hosts: ['juejin.cn'],
    platform: '掘金',
    folder: '掘金',
    account: 'author', // a user feed: the poster is the account, like a 公众号
    selectors: ['article .markdown-body', '[itemprop="articleBody"]', 'article'],
    byline: { author: '.author-info-block .author-name' },
    rewriteLink: juejinLink,
  },
  {
    id: 'infoq',
    hosts: ['infoq.cn'],
    platform: 'InfoQ',
    folder: 'InfoQ',
    selectors: ['article .ProseMirror', 'article'],
    byline: { author: infoqAuthor, date: '.date-channel-detail' },
    trim: trimInfoqPromo,
  },
  { id: 'anthropic', hosts: ['anthropic.com'], platform: 'Anthropic', selectors: ['article'] },
  { id: 'openai', hosts: ['openai.com'], platform: 'OpenAI', selectors: ['article'] },
  { id: 'lillog', hosts: ['lilianweng.github.io'], platform: "Lil' Log", selectors: ['.post-content', 'article'] },
  // No <article>/<main> on this site: an entry is div.entryPage (a dated title,
  // the text, then a "Posted … Follow me on" footer).
  {
    id: 'simonwillison',
    hosts: ['simonwillison.net'],
    selectors: ['.entryPage'],
    drop: ['.entryFooter', '.mobile-date', '.mobile-date-eyebrow', '.beat-label', '.edit-page-link'],
    byline: { date: '.entryPage .mobile-date, .entryPage .mobile-date-eyebrow' }, // "2nd April 2026"
  },
  // blog.langchain.com/<slug> now redirects to www.langchain.com/blog/<slug>;
  // the path keeps the rest of that site out of this entry. Its JSON-LD names a generic
  // account ("LangChain Accounts") and a UTC date a day after the one the
  // page shows, so the header byline is read instead.
  {
    id: 'langchain',
    hosts: ['blog.langchain.com', 'www.langchain.com'],
    path: /^\/blog\//, // the redirect lands on www.langchain.com/blog/<slug>
    platform: 'LangChain Blog',
    folder: '英文博客', // the final host, www.langchain.com, is not in ENGLISH_BLOG_HOSTS
    selectors: ['.blog-post-content'],
    byline: { author: ($) => $('.blog-post-hero-section .blog-author-name-item').map((_, e) => squash($(e).text())).get().join(', '), date: '#date' },
  },
];

const hostnameOf = (u) => {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return '';
  }
};
const under = (host, base) => host === base || host.endsWith(`.${base}`);
const pathnameOf = (u) => {
  try {
    return new URL(u).pathname;
  } catch {
    return '';
  }
};

/** `path` (pathname) narrows a host whose whole domain is not one blog. */
export function matchSite(host, path = '') {
  return SITES.find((s) => s.hosts.some((h) => under(host, h)) && (!s.path || s.path.test(path))) || null;
}

/**
 * Default output folder (a sibling of the WeChat root). `requested` is the
 * address the user passed and `final` where the fetch ended: either may name
 * the site (blog.langchain.com lands on www.langchain.com).
 */
export function folderFor(final, requested = final, path = '') {
  const site = [final, requested].map((h) => matchSite(h, path)).find(Boolean);
  if (site?.folder) return site.folder;
  return [final, requested].some((h) => ENGLISH_BLOG_HOSTS.some((e) => under(h, e))) ? ENGLISH_FOLDER : WEB_FOLDER;
}

/** Thrown when no container holds an article body; the CLI reports it and exits 2. */
export class NoBodyError extends Error {}

// ------------------------------------------------------------------ body ----
const STRIP_TAGS = [
  // never article text
  'script', 'style', 'noscript', 'template', 'link', 'meta', 'base', 'title', 'nav', 'aside',
  'button', 'select', 'textarea', 'form', 'dialog', 'canvas', 'map', 'area',
  'label',
  'input:not([type="checkbox"])', // checked boxes are task-list items
  // media that mediaPlaceholders() could not turn into a link
  'iframe', 'object', 'embed', 'video', 'audio', 'source', 'track',
].join(', ');
const NOT_TEXT = 'script, style, noscript, template';

function bodyChars($el) {
  const $c = $el.clone();
  $c.find(NOT_TEXT).remove();
  return nsp($c.text());
}

function pickBody($, site) {
  const selectors = [...(site?.selectors || []), ...FALLBACK_SELECTORS];
  for (const [i, sel] of selectors.entries()) {
    let best = null;
    for (const el of $(sel).toArray()) {
      if (el.name === 'script' || el.name === 'style') continue; // JSON-LD may carry itemprop="articleBody"
      const chars = bodyChars($(el));
      if (chars >= MIN_BODY_CHARS && (!best || chars > best.chars)) best = { el, chars }; // several <article>s: the largest
    }
    // reached the generic fallbacks: the site table knows nothing about this page
    if (best) return { content: $(best.el), generic: i >= (site?.selectors || []).length };
  }
  return null;
}

// A site's front page is a list of articles, not one: <main> there has plenty
// of text, so without this it would be saved as an "article".
const siteRoot = (url) => {
  try {
    return /^\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
};

// ----------------------------------------------------------------- noise ----
// Class names are matched as whole words, never as substrings: `share`
// matches "article-share" and "shareButton", but not "shareholders".
const NOISE_ROLES = ['navigation', 'banner', 'complementary', 'contentinfo', 'search', 'form', 'dialog', 'alertdialog', 'menu', 'menubar', 'toolbar', 'tooltip'];
const SR_ONLY = '.sr-only, .visually-hidden, .visuallyhidden, .screen-reader, .screen-reader-text, .hidden-visually, .a11y-hidden';
const NOISE_TOKENS = new Set([
  // share / social
  'share', 'shares', 'sharing', 'shared', 'social', 'socials',
  // comments
  'comment', 'comments', 'disqus',
  // newsletter / signup
  'newsletter', 'subscribe', 'subscription', 'signup', 'mailinglist',
  // promo / ads / sponsors
  'promo', 'promos', 'promotion', 'promotions', 'sponsor', 'sponsored', 'banner',
  // sidebars, related, recommendations
  'sidebar', 'related', 'recommend', 'recommended', 'recommendation', 'recommendations', 'popular', 'trending',
  // byline rows, avatars
  'byline', 'avatar',
  // navigation, toc, pagination, toolbars, search
  'breadcrumb', 'breadcrumbs', 'pagination', 'pager', 'navbar', 'navigation', 'menu', 'toolbar', 'toc', 'skip', 'search', 'searchbox', 'logo',
  // widgets / overlays
  'widget', 'widgets', 'cookie', 'consent', 'popup', 'modal', 'overlay', 'tooltip', 'dropdown',
]);
const NOISE_NAMES = new Set([
  'post-header', 'postheader', 'article-header', 'articleheader', 'entry-header', 'entryheader', 'page-header', 'pageheader',
  'post-meta', 'postmeta', 'article-meta', 'articlemeta', 'entry-meta', 'entrymeta', 'post-info', 'postinfo', 'entry-info', 'entryinfo',
  'post-tags', 'posttags', 'article-tags', 'articletags', 'tag-list', 'taglist', 'post-nav', 'postnav', 'post-navigation',
  'author-bio', 'authorbio', 'author-box', 'authorbox', 'author-card', 'authorcard', 'author-info', 'authorinfo',
  'share-buttons', 'sharebuttons', 'share-bar', 'sharebar', 'related-posts', 'relatedposts', 'related-articles', 'relatedarticles',
  'read-next', 'readnext', 'code-header', 'codeheader', 'code-toolbar', 'codetoolbar', 'table-of-contents', 'tableofcontents',
  'copy-button', 'copybutton',
]);

function namesOf(el) {
  const names = [];
  for (const attr of ['class', 'id']) {
    for (const name of (el.attribs?.[attr] || '').toLowerCase().split(/\s+/)) {
      if (!name) continue;
      names.push(name.replace(/_/g, '-'), name.replace(/[-_\s]+/g, ''));
      for (const token of name.split(/[-_\s]+|(?<=[a-z0-9])(?=[A-Z])/)) names.push(token.toLowerCase());
    }
  }
  return names;
}
const isChromeName = (el) => namesOf(el).some((n) => NOISE_TOKENS.has(n) || NOISE_NAMES.has(n));

function stripNoise(content, $, site) {
  const total = Math.max(bodyChars(content), 1);
  // Structural wrappers are dropped only when they do not carry most of the
  // text: a page that wraps its article in <header> must not lose it.
  const drop = (els, share) =>
    els.each((_, el) => {
      if (share < 1 && bodyChars($(el)) > total * share) return;
      $(el).remove();
    });

  // <li><label><input type="checkbox"> text</label></li>: the task-list rule
  // only sees a checkbox that sits directly in the item — unwrap it.
  content.find('label').has('[type="checkbox"]').each((_, el) => {
    const $label = $(el);
    $label.contents().insertBefore($label);
    $label.remove();
  });
  content.find(STRIP_TAGS).remove();
  drop(content.find('header, footer'), 0.5);
  drop(content.find([...NOISE_ROLES.map((r) => `[role="${r}"]`), ...(site?.drop || [])].join(', ')), 0.5);
  // Text that only a screen reader would read is invisible on the page.
  drop(content.find(`${SR_ONLY}, [style*="clip-path:inset(50%)"], [style*="clip: rect(0"]`), 1);
  // Decorative markup: aria-hidden icons, bare "#" anchors.
  content.find('[aria-hidden="true"]').each((_, el) => {
    const $el = $(el);
    if (!/[\p{L}\p{N}]/u.test($el.text()) && !$el.find('img, svg, video, iframe').length) $el.remove();
  });
  // A promo block is small; a content wrapper that merely shares a word with
  // one ("shareholders-update") is not.
  const chunk = Math.max(600, total * 0.15);
  content
    .find('[class], [id]')
    .filter((_, el) => isChromeName(el))
    .each((_, el) => {
      if (bodyChars($(el)) <= chunk) $(el).remove();
    });
}

// --------------------------------------------------------------- metadata ----
const AUTHOR_LABELS = /^(?:authors?|by|written by|from|team|contributors?|作者|撰稿人|编辑|整理)$/i;
const DATE_LABELS = /^(?:published(?: on| in)?|publish(?:ed|ing)? date|publication date|date(?: published)?|posted(?: on)?|发布(?:时间|于|日期)?|发表(?:时间|于|日期)?|日期)$/i;
const META_AUTHOR = ['meta[name="author"]', 'meta[property="article:author"]'];
const META_DATE = [
  'meta[property="article:published_time"]', 'meta[name="publishdate"]', 'meta[name="publish_date"]',
  'meta[name="datePublished"]', 'meta[itemprop="datePublished"]', 'meta[name="publication_date"]',
  'meta[name="date"]', 'meta[property="og:article:published_time"]', 'meta[name="parsely-pub-date"]', 'meta[name="sailthru.date"]',
];

function readJsonLd($) {
  const nodes = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const j = JSON.parse($(el).text());
      for (const x of Array.isArray(j) ? j : j['@graph'] || [j]) if (x && typeof x === 'object') nodes.push(x);
    } catch {
      /* not JSON-LD (or malformed): ignore */
    }
  });
  const types = (x) => [].concat(x?.['@type'] || []).join('|');
  return { article: nodes.find((x) => /Article|Posting/.test(types(x))) || null, nodes };
}

function ldNames(article, key, nodes) {
  if (!article) return [];
  const byId = new Map(nodes.filter((x) => x['@id']).map((x) => [x['@id'], x]));
  return [...[].concat(article[key] || [])]
    .map((a) => (typeof a === 'string' ? a : (a?.['@id'] && byId.get(a['@id']))?.name || a?.name || ''))
    .map(squash)
    .filter(Boolean);
}

// Label/value lists in the page header: <dl><dt>Team</dt><dd>…</dd>.
function labelledMeta($) {
  const out = {};
  $('dl').each((_, dl) => {
    let dt = null;
    for (const child of dl.children || []) {
      // plain pages alternate dt/dd; Anthropic wraps each pair in a <div>
      for (const item of child.name === 'div' ? child.children.filter((c) => c.name === 'dt' || c.name === 'dd') : [child]) {
        if (item.name === 'dt') dt = item;
        else if (item.name === 'dd' && dt) {
          const label = squash($(dt).text()).replace(/:\s*$/, '');
          const value = squash($(item).text());
          if (value) {
            if (!out.author && AUTHOR_LABELS.test(label)) out.author = value;
            if (!out.date && DATE_LABELS.test(label)) out.date = value;
          }
          dt = null;
        }
      }
    }
    if (out.author || out.date) return false;
  });
  return out;
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/**
 * Any published date a page carries — ISO, `2026/9/10`, `2026年9月10日`,
 * `Sep 29, 2025`, `29 September 2025`, a unix timestamp — as `YYYY-MM-DD`.
 * The calendar date is read off the string, never computed through a Date
 * object, so the result does not depend on the machine's timezone. Returns ''
 * when nothing plausible is there.
 */
export function normaliseDate(input) {
  const s = squash(input);
  if (!s) return '';
  const ok = (y, m, d) => (y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : '');
  const stamp = /^(\d{13}|\d{10})$/.exec(s);
  if (stamp) return normaliseDate(new Date(stamp[1].length === 13 ? Number(stamp[1]) : Number(stamp[1]) * 1000).toISOString()); // ms or s
  let m = /(\d{4})(?:[-/.]|年)(\d{1,2})(?:[-/.]|月)(\d{1,2})日?/.exec(s);
  if (m) return ok(+m[1], +m[2], +m[3]);
  m = /([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/.exec(s); // September 29, 2025
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return ok(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2]);
  m = /(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/.exec(s); // 29 Sep 2025
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return ok(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]);
  return '';
}

// A `/YYYY/MM/DD/` segment of the path.
function dateFromPath(url) {
  const m = /(?:^|\/)(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\/|\.|$)/.exec((url || '').replace(/^https?:\/\/[^/]+/, '').split(/[?#]/)[0]);
  return m ? normaliseDate(`${m[1]}-${m[2]}-${m[3]}`) : '';
}

function bylineText($, spec) {
  if (!spec) return '';
  if (typeof spec === 'function') return squash(spec($));
  return squash($(spec).first().clone().find('svg, button').remove().end().text());
}

function readMeta($, { site, host, finalUrl, publication }) {
  const { article: ld, nodes } = readJsonLd($);
  const meta = (sel) => squash($(sel).first().attr('content'));

  // title: og:title → JSON-LD headline/name → first <h1> → <title>
  let title = meta('meta[property="og:title"]') || squash(ld?.headline || ld?.name);
  if (!title) {
    for (const h1 of $('h1').toArray()) {
      title = squash($(h1).text());
      if (title) break;
    }
  }
  if (!title) {
    // "<title>Post title | Site name</title>": drop the trailing site name
    const full = squash($('title').first().text());
    const tail = /\s*[|｜–—\\/_»:]\s*(\S.{0,60})$/.exec(full);
    const name = tail ? tail[1].trim().toLowerCase() : '';
    const known = [publication, host, host.replace(/^www\./, '')].map((s) => s.toLowerCase());
    title = tail && known.includes(name) ? full.slice(0, tail.index).trim() : full;
  }
  title ||= 'untitled';

  // author: the site's own byline (a selector curated in the site table) →
  // JSON-LD → meta → a labelled list → generic byline markup. A name that is
  // just the publication itself ("Anthropic" on anthropic.com) says nothing
  // about who wrote the piece — fall through.
  const plain = (s) => squash(s).toLowerCase().replace(/\s+/g, '');
  const isOther = (name) => !!name && !/^https?:/i.test(name) && plain(name) !== plain(publication);
  const labelled = labelledMeta($);
  const genericByline = $('[rel="author"], .byline, .author-name, [itemprop="author"] [itemprop="name"]').first();
  let author = '';
  for (const cand of [
    bylineText($, site?.byline?.author),
    ldNames(ld, 'author', nodes).join(', '),
    META_AUTHOR.map(meta).find(isOther),
    labelled.author,
    squash(genericByline.clone().find('svg, img').remove().end().text()),
  ]) {
    if (isOther(cand) && cand.length <= 80) {
      author = cand;
      break;
    }
  }

  // date: JSON-LD → publish metas → the site's visible header date → the
  // first <time> → a labelled list → the URL path
  const $time = $('time[datetime]').first().length ? $('time[datetime]').first() : $('time').first();
  const headerDate = normaliseDate(bylineText($, site?.byline?.date));
  let date = '';
  for (const raw of [ld?.datePublished, ...META_DATE.map(meta), bylineText($, site?.byline?.date), $time.attr('datetime') || $time.text(), labelled.date]) {
    date = normaliseDate(raw);
    if (date) break;
  }
  if (!date) date = dateFromPath(finalUrl);
  // Machine dates are UTC and can fall on the day after the one the page
  // shows its readers ("November 24, 2026" for 2026-11-25T01:30Z). When the
  // site's own header date is within a day of it, the header wins.
  if (headerDate && date && Math.abs(Date.parse(headerDate) - Date.parse(date)) <= 86400000) date = headerDate;

  // account: the publication, except on a user feed where the poster is the
  // account; `author` is only written when it differs from `account`.
  const account = site?.account === 'author' ? author || publication : publication;
  return { title, account, author: author !== account ? author : '', date, platform: publication };
}

// ------------------------------------------------------ body normalisation ----
const LAZY_ATTRS = ['data-src', 'data-original', 'data-actualsrc', 'data-lazy-src'];
const PLACEHOLDER_SRC = /(?:^|[/?=])[\w-]*(?:lazy|placeholder|loading|spacer|blank)[\w-]*\.(?:gif|png|jpe?g|svg|webp)(?:[?#]|$)/i;
const PIXEL_SRC =
  /^(?:[\w-]+-)?(?:pixel|spacer|blank|transparent|1x1)(?:-?[\w]*)?\.(?:gif|png|jpe?g|webp|svg)(?:[?#]|$)|\/tr\?(?:[^#]*&)?id=|\/collect\?(?:[^#]*&)?tid=/i;

/**
 * The image to save for an <img>: `src`, unless it is empty, a data: URI or
 * visibly a lazy-loading placeholder while a lazy attribute holds the real
 * one. Returns '' when there is no candidate.
 */
function imageSource($img) {
  const src = ($img.attr('src') || '').trim();
  const lazy = LAZY_ATTRS.map((a) => ($img.attr(a) || '').trim()).find((v) => v && !/^data:/i.test(v)) || '';
  if (!src || /^data:/i.test(src) || (lazy && PLACEHOLDER_SRC.test(src))) return lazy;
  return src;
}

const BLOCKISH = new Set([
  'address', 'article', 'aside', 'blockquote', 'caption', 'center', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'li', 'main', 'nav', 'ol',
  'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);

// Text on the same line right before / after `el`; '' at a line or block break.
function sideText(el, before) {
  let node = el;
  let sib = before ? node.prev : node.next;
  while (!sib && node.parent && !BLOCKISH.has(node.parent.name)) {
    node = node.parent; // first child of an inline wrapper: look at the wrapper's sibling
    sib = before ? node.prev : node.next;
  }
  if (!sib || (sib.type === 'tag' && BLOCKISH.has(sib.name))) return '';
  let text = '';
  const visit = (n) => {
    if (n.type === 'text') text += n.data;
    else if (n.name === 'br') text += '\n';
    else for (const c of before ? [...(n.children || [])].reverse() : n.children || []) visit(c);
  };
  visit(sib);
  return before ? text.trimEnd().split('\n').pop() : text.trimStart().split('\n').shift();
}

// An image is inline when it sits between words (an emoji, an icon, a small
// formula) and a block when it stands on its own. The markdown image rule
// emits a block, which would shred a sentence around an inline image.
function isInlineImage($img) {
  const w = parseInt($img.attr('width'), 10);
  const h = parseInt($img.attr('height'), 10);
  if (w > 0 && w <= 48 && (!h || h <= 48)) return true;
  if (/(?:^|\s)(?:emoji|emoticon|icon|inline)(?:\s|$)/i.test($img.attr('class') || '')) return true;
  return !!sideText($img.get(0), true) && !!sideText($img.get(0), false);
}

const extFromUrl = (src) => (/\.(jpe?g|png|gif|webp|svg|avif|bmp)$/i.exec(new URL(src).pathname) || ['', ''])[1].toLowerCase().replace(/^jpeg$/, 'jpg');

/**
 * Give every content image one absolute `src` and drop the rest: data: URIs,
 * tracking pixels, placeholders with no fetchable source. Returns
 * `[{ src, ext }]` in document order, one entry per distinct URL — the order
 * the asset files are named in.
 */
function normaliseImages(content, $, base) {
  const order = [];
  const seen = new Set();
  content.find('picture > source').remove(); // the browser would prefer srcset over the local file
  content.find('img').each((_, el) => {
    const $img = $(el);
    let abs = '';
    const src = imageSource($img);
    if (src) {
      // only with a candidate: new URL('') would resolve to the page itself
      try {
        abs = http(new URL(src, base).href);
      } catch {
        abs = '';
      }
    }
    const w = parseInt($img.attr('width'), 10);
    const h = parseInt($img.attr('height'), 10);
    if (!abs || PIXEL_SRC.test(src) || (w >= 1 && w <= 2 && h >= 1 && h <= 2)) {
      $img.remove(); // tracking pixel or placeholder
      return;
    }
    if (isInlineImage($img)) $img.attr('data-wx-inline', '1');
    else {
      // an image alone in its link: the markdown image is a block and would
      // land inside the link's brackets — unwrap it, the picture is saved anyway
      const $a = $img.parent('a');
      if ($a.length && !nsp($a.clone().find('img').remove().end().text())) {
        $a.contents().insertBefore($a);
        $a.remove();
      }
    }
    for (const a of [...LAZY_ATTRS, 'srcset', 'sizes', 'data-srcset', 'data-sizes', 'loading', 'decoding', 'fetchpriority']) $img.removeAttr(a);
    $img.attr('src', abs);
    if (!seen.has(abs)) {
      seen.add(abs);
      order.push({ src: abs, ext: extFromUrl(abs) });
    }
  });
  return order;
}

function normaliseLinks(content, $, base, site) {
  content.find('a[href]').each((_, el) => {
    const $a = $(el);
    const original = ($a.attr('href') || '').trim();
    const href = site?.rewriteLink ? site.rewriteLink(original) ?? original : original;
    if (!href || /^(?:javascript|vbscript|data):/i.test(href)) {
      $a.removeAttr('href'); // the link rule then keeps just the text
      return;
    }
    if (href !== original) $a.attr('href', href);
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(href)) return; // absolute, an in-page anchor, a mailto
    try {
      $a.attr('href', new URL(href, base).href); // relative → absolute
    } catch {
      $a.removeAttr('href');
    }
  });
}

// Media and embeds cannot move into a note; leave a link to the source.
function mediaPlaceholders(content, $, base, lang) {
  const abs = (src) => {
    try {
      return http(new URL((src || '').trim(), base).href);
    } catch {
      return '';
    }
  };
  content.find('embed[data-type="svg+xml"][src], object[data$=".svg"]').each((_, el) => {
    const $el = $(el);
    const src = abs($el.attr('src') || $el.attr('data'));
    $el.replaceWith(src ? $('<img>').attr('src', src) : ''); // a remote formula: fetch it like any other image
  });
  content.find('iframe, video, audio, embed, object').each((_, el) => {
    const $el = $(el);
    const src = abs($el.attr('src') || $el.attr('data') || $el.children('source[src]').first().attr('src'));
    if (!src) {
      $el.remove();
      return;
    }
    const yt = /^https:\/\/www\.youtube(?:-nocookie)?\.com\/embed\/([\w-]+)/.exec(src);
    const target = yt ? `https://www.youtube.com/watch?v=${yt[1]}` : src; // the watchable address
    const zh = /^zh/i.test(lang);
    $el.replaceWith($('<p>').append(zh ? '（嵌入内容：' : '(Embedded content: ').append($('<a>').attr('href', target).text(hostnameOf(target))).append(zh ? '）' : ')'));
  });
}

// ------------------------------------------------------------------ code ----
const LANG_ALIAS = { py: 'python', js: 'javascript', ts: 'typescript', sh: 'bash', zsh: 'bash', console: 'bash', shell: 'bash', yml: 'yaml', 'c++': 'cpp', 'c#': 'csharp', golang: 'go', rb: 'ruby', md: 'markdown' };
const PLAIN_LANG = new Set(['text', 'plaintext', 'plain', 'txt', 'none', 'output', '']);
const BARE_LANGS = new Set(['python', 'javascript', 'typescript', 'go', 'java', 'c', 'cpp', 'bash', 'sql', 'yaml', 'json', 'html', 'css', 'xml', 'rust', 'kotlin', 'swift', 'ruby', 'php']);
const normaliseLang = (raw) => {
  const lang = raw.trim().toLowerCase().replace(/^language-/, '');
  return PLAIN_LANG.has(lang) ? '' : Object.hasOwn(LANG_ALIAS, lang) ? LANG_ALIAS[lang] : lang;
};

// The language a page declares for a code block ('' when it says "plain",
// null when it says nothing): Astro/Shiki data attributes, highlight.js,
// Prism and rouge class names, a bare <pre class="python">.
function declaredLang(pre, $) {
  const $code = $(pre).children('code').first();
  const classes = [$(pre).attr('class') || '', $code.attr('class') || ''].flatMap((c) => c.toLowerCase().split(/\s+/));
  for (const c of [
    $(pre).attr('data-language'), $(pre).attr('data-lang'), $code.attr('data-lang'), $code.attr('lang'), $(pre).attr('lang'),
    ...classes.map((c) => c.match(/^(?:language|lang|highlight-source|brush)[-:](.+)$/)?.[1]),
    ...classes.filter((c) => BARE_LANGS.has(c)),
  ]) {
    if (c != null && c.trim()) return normaliseLang(c);
  }
  return null;
}

function normaliseCode(content, $) {
  // line-number gutters (Hugo/Chroma, Pygments): digits-only cells and spans
  content.find('pre .ln, pre .lineno, pre .line-number, td.linenos').remove();
  content.find('table').each((_, table) => {
    const $table = $(table);
    if (!$table.find('pre').length) return;
    let gutter = false;
    $table.find('td, th').each((_, cell) => {
      if ($(cell).find('pre').length || !/^\s*\d+(?:\s+\d+)+\s*$/.test($(cell).text())) return;
      $(cell).remove();
      gutter = true;
    });
    if (gutter) {
      $table.find('pre').insertBefore($table); // what is left is a table around code
      $table.remove();
    }
  });

  const langs = new Map();
  content.find('pre').each((_, pre) => {
    const lang = declaredLang(pre, $);
    if (lang !== null) langs.set(pre, lang);
  });
  // Other sources keep their code text exactly as the page has it (the
  // WeChat-only repairs are switched off); a declared language beats guessing one.
  normalizeCodeBlocks(content, { verbatim: true });
  for (const [pre, lang] of langs) {
    if (lang) $(pre).children('code').first().attr('class', `language-${lang}`);
  }
}

// ------------------------------------------------------------ svg / hidden ----
// An inline SVG is content (a diagram, a MathJax formula) unless it is a UI
// glyph. saveFormulas() in wx2md.mjs saves whatever is left as an asset.
function dropIconSvgs(content, $) {
  content.find('svg').each((_, el) => {
    const $svg = $(el);
    const attrs = `${Object.keys(el.attribs || {}).join(' ')} ${$svg.attr('class') || ''} ${$svg.attr('id') || ''}`;
    // MathJax writes its source into the markup and sizes formulas in "ex"
    // units: that is a formula, never an icon.
    const formula = /data-latex|data-mjx|data-mml-node|mathjax|mjx/i.test(attrs);
    if (formula) {
      $svg.attr('xmlns', 'http://www.w3.org/2000/svg'); // a saved file needs it to render in <img>
      return;
    }
    // Icons carry pixel sizes or a small box. A formula's "1.929ex" is not a
    // pixel size, so only plain numbers count; with none, the viewBox decides.
    const px = (v) => (/^\d+(?:\.\d+)?(?:px)?$/.test(v || '') ? parseFloat(v) : NaN);
    const box = ($svg.attr('viewBox') || '').split(/\s+/).map(Number);
    const boxW = box.length === 4 && box.every(Number.isFinite) ? box[2] : NaN;
    const boxH = box.length === 4 && box.every(Number.isFinite) ? box[3] : NaN;
    const w = px($svg.attr('width'));
    const h = px($svg.attr('height'));
    const small = Math.min(Number.isNaN(w) ? boxW : w, Number.isNaN(h) ? boxH : h) <= 48;
    // an icon sprite reference points at a symbol defined elsewhere on the page
    const ownIds = new Set($svg.find('[id]').map((_, e) => $(e).attr('id')).get());
    const sprite = $svg
      .find('use')
      .toArray()
      .some((u) => {
        const ref = ($(u).attr('href') || $(u).attr('xlink:href') || '').replace(/^#/, '');
        return ref && !ownIds.has(ref);
      });
    const $link = $svg.parent('a');
    const icon =
      $svg.attr('aria-hidden') === 'true' ||
      /icon|logo|sprite|emoji/i.test(attrs) ||
      sprite ||
      (small && $svg.find('image, foreignObject, text').length === 0) ||
      ($link.length > 0 && nsp($link.clone().find('svg').remove().end().text()) > 0);
    if (icon) $svg.remove();
    else $svg.attr('xmlns', 'http://www.w3.org/2000/svg'); // a saved file needs it to render in <img>
  });
}

// Style declarations that hide or move content until the page's JavaScript
// reveals it (fade-ins, collapsed panels). The note is static, so they are
// dropped and the content stays; `[hidden]` is treated the same way.
const STRIP_ALWAYS = /^(?:visibility|opacity|position|top|right|bottom|left|z-index|transform|translate|rotate|scale|transition|animation|clip|clip-path|pointer-events)$/;
const STRIP_WHEN_OFF = /^(?:display|max-height|height)$/;

function sanitiseStyle(style) {
  return (style || '')
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean)
    .filter((d) => {
      const colon = d.indexOf(':');
      const prop = d.slice(0, colon).trim().toLowerCase();
      const value = d.slice(colon + 1).trim();
      return colon < 0 || !(STRIP_ALWAYS.test(prop) || (STRIP_WHEN_OFF.test(prop) && /^(?:none|0(?:px|%)?)$/.test(value)));
    })
    .join('; ');
}

function revealHidden(content, $) {
  const all = (sel) => content.find(sel).add(content.filter(sel));
  all('[hidden]').removeAttr('hidden');
  all('details').attr('open', '');
  all('[style]').each((_, el) => {
    const style = sanitiseStyle($(el).attr('style'));
    if (style) $(el).attr('style', style);
    else $(el).removeAttr('style');
  });
  content.find('*').addBack().contents().filter((_, n) => n.type === 'comment').remove(); // Vue/SSR markers
}

// `#` / link icons appended to headings, and headings whose text is wrapped
// in their own in-page anchor (VuePress, Hugo doc themes).
function cleanHeadingAnchors(content, $) {
  content.find('a[href]').each((_, el) => {
    const $a = $(el);
    if (!/[\p{L}\p{N}]/u.test($a.text()) && !$a.find('img').length) {
      $a.remove(); // a bare "#", an arrow, a link glyph
      return;
    }
    const $heading = $a.parent('h1, h2, h3, h4, h5, h6');
    if (!$heading.length || !$a.attr('href').startsWith('#')) return;
    if (!$heading.attr('id') && $a.attr('id')) $heading.attr('id', $a.attr('id'));
    $a.contents().insertBefore($a);
    $a.remove();
  });
}

const plainTitle = (s) => squash(s).toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');

// The markdown opens with `# <title>`: drop a heading at the top of the body
// saying it again.
function dropTitleHeading(content, $, title) {
  const key = plainTitle(title);
  if (key.length < 4) return;
  let blocks = 0;
  for (const el of content.find('*').toArray()) {
    if (!(el.children || []).some((c) => c.type === 'text' && c.data.trim())) continue; // a wrapper: its first text-bearing descendant counts
    if (/^h[1-4]$/.test(el.name)) {
      const text = plainTitle($(el).text());
      const shorter = Math.min(text.length, key.length);
      if (shorter >= 0.8 * Math.max(text.length, key.length) && (text.includes(key) || key.includes(text))) $(el).remove();
      return;
    }
    if (++blocks >= 3 || nsp($(el).text()) > 100) return; // the article proper started
  }
}

const pageLang = ($) => {
  const lang = squash($('html').attr('lang'));
  return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*$/.test(lang) ? lang : 'zh-CN';
};

// ----------------------------------------------------------------- entry ----
/**
 * Extract the article from a fetched page.
 *
 * `$`        cheerio instance of the page
 * `finalUrl` where the fetch ended after redirects (base for relative URLs)
 * `url`      the address the user passed; either host may name the site
 *
 * Returns `{ platform, folder, meta, content, images, lang }`: `content` is
 * the cleaned article element, `meta` the frontmatter fields, `images` the
 * distinct image URLs in document order. Throws NoBodyError when no container
 * holds an article.
 */
export function extractArticle($, { finalUrl, url = finalUrl }) {
  const hosts = [hostnameOf(finalUrl), hostnameOf(url)];
  const [host, requested] = hosts;
  const site = hosts.map((h) => matchSite(h, pathnameOf(finalUrl))).find(Boolean) || null;
  const { article: ld, nodes } = readJsonLd($);
  const publication = site?.platform || squash($('meta[property="og:site_name"]').first().attr('content')) || ldNames(ld, 'publisher', nodes)[0] || host.replace(/^www\./, '');
  const picked = pickBody($, site);
  if (!picked) {
    throw new NoBodyError(`no article found on ${host || 'the page'}: no <article>/<main> container with text (the page may need JavaScript rendering, or it is not an article)`);
  }
  const { content } = picked;
  if (picked.generic && siteRoot(finalUrl)) {
    throw new NoBodyError(`${finalUrl} is a site front page, not an article: pass the address of one article`);
  }

  const meta = readMeta($, { site, host, finalUrl, publication });
  let base = finalUrl;
  try {
    const tag = new URL($('base[href]').first().attr('href') || '', finalUrl);
    if (/^https?:$/.test(tag.protocol)) base = tag.href; // relative URLs resolve against <base>
  } catch {
    /* no usable <base> */
  }
  const lang = pageLang($);

  mathToTex(content, $); // before the scripts that carry formulas are stripped
  mediaPlaceholders(content, $, base, lang);
  stripNoise(content, $, site);
  site?.trim?.(content, $);
  dropTitleHeading(content, $, meta.title);
  cleanHeadingAnchors(content, $);
  normaliseLinks(content, $, base, site);
  const images = normaliseImages(content, $, base);
  normaliseCode(content, $);
  dropIconSvgs(content, $);
  revealHidden(content, $);
  return { platform: publication, folder: folderFor(host, requested, pathnameOf(finalUrl)), meta, content, images, lang };
}
