#!/usr/bin/env node
// Re-render the PDF from an existing (possibly hand-enhanced) markdown file,
// without re-fetching the article. wx2md.mjs overwrites the md on re-run, so
// articles enhanced after conversion (callouts / inline-CSS cards / details)
// must refresh their PDF through this script instead.
//
// Usage: node render-pdf.mjs '<article.md>' [out.pdf]
// md 是唯一源:frontmatter 提供 title/account/author/date/source/fetched(非微信
// 文章多一个 platform,页头的"公众号"随之换成"来源")。
//
// 与 wx2md.mjs 的差异(刻意为之):
// - Obsidian callout(`> [!kind] title`)在 marked 里只是普通 blockquote,
//   这里转成带左侧色条的 div,视觉对齐 Obsidian;body 逐段过 marked,
//   与 Obsidian 的 callout 内 markdown 解析保持一致。
// - <details> 打印默认收起,渲染前强制 open,否则折叠内容在 PDF 里丢失。
// - 公式:md 里的 LaTeX 排成 SVG(math-svg.mjs,同 wx2md.mjs 的非微信文章)。
//   公式必须先换出 md 再过 marked,否则 marked 把 TeX 当 markdown 读
//   (`c_s^*` 丢星号、`\{` 丢反斜杠);这一步在 md-math.mjs。
// - pdfHtml 模板与 wx2md.mjs 保持一致;改版式请两处同步。
//
// Layout of the code: everything below is a function of its inputs,
// renderHtml() builds the page from the markdown text, `run()` is the whole
// script, and the CLI is the wrapper after it. test.mjs imports them and
// drives run() with a stand-in for the PDF step.
import { readFile, writeFile, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Marked } from 'marked';
import puppeteer from 'puppeteer';
import { typesetMath } from './math-svg.mjs';
import { liftMath, putBackMath, putBackText } from './md-math.mjs';

// --- callout → styled div (marked 只认 blockquote,渲染不出 Obsidian 效果) ---
const CALLOUT_COLORS = {
  abstract: '#0969da', info: '#0969da', note: '#0969da',
  tip: '#1a7f37', important: '#8250df',
  warning: '#9a6700', caution: '#cf222e', quote: '#57606a',
};
// callout 体内的 md(Obsidian 会解析)必须同样过 marked,否则 ** 与列表在 PDF 里失真
function transformCallouts(md, marked) {
  const lines = md.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^> \[!(\w+)\]\s*(.*)$/);
    if (!m) { out.push(lines[i++]); continue; }
    const color = CALLOUT_COLORS[m[1].toLowerCase()] || '#57606a';
    const title = m[2].trim();
    const body = [];
    i++;
    while (i < lines.length) {
      if (/^> \[!/.test(lines[i])) break; // 下一个 callout 从这里开始,不能吞进 body
      if (lines[i].startsWith('>')) { body.push(lines[i].replace(/^> ?/, '')); i++; continue; }
      if (lines[i].trim() === '' && lines[i + 1] !== undefined && lines[i + 1].startsWith('>') && !/^> \[!/.test(lines[i + 1])) { body.push(''); i++; continue; }
      break;
    }
    const paras = [];
    let cur = [];
    for (const l of body) {
      if (!l.trim()) { if (cur.length) { paras.push(cur.join('\n')); cur = []; } }
      else cur.push(l);
    }
    if (cur.length) paras.push(cur.join('\n'));
    out.push(
      `<div class="callout" style="border-left-color:${color}">` +
      `<div class="callout-title" style="color:${color}">${title}</div>` +
      paras.map((p) => marked.parse(p.trim())).join('\n') +
      `</div>`
    );
    if (lines[i] !== undefined && lines[i].trim() !== '') out.push(''); // keep HTML block separated
  }
  return out.join('\n');
}

// heading renderer 与 wx2md.mjs 相同,供文内锚点跳转。`put` 把公式从占位符
// 放回标记:标题里的公式先回来,id 才按它的 LaTeX 取名。
function createParser(put = (html) => html) {
  return new Marked({
    renderer: {
      heading({ tokens, depth }) {
        const text = put(this.parser.parseInline(tokens));
        const id = text.replace(/<[^>]+>/g, '').replace(/"/g, '&quot;').replace(/\s+/g, ' ').trim();
        return `<h${depth} id="${id}">${text}</h${depth}>\n`;
      },
    },
  });
}

// --- md → html ---
// The page of a markdown text, built from nothing but that text: null when
// it has no frontmatter. `typeset` is typesetMath() of math-svg.mjs; a test
// can stand in for it. Returns `{ html, math }`: `math` is what the renderer
// reported, null without a formula.
export async function renderHtml(md, { typeset = typesetMath, log = console } = {}) {
  const fm = md.match(/^---\n([\s\S]*?)\n---\n/);
  if (!fm) return null;
  const meta = {};
  for (const line of fm[1].split('\n')) {
    const kv = line.match(/^(\w+):\s*"?(.*?)"?\s*$/);
    if (kv) meta[kv[1]] = kv[2];
  }
  const url = meta.source || '';
  const fetched = meta.fetched || '';
  const bodyMd = md.slice(fm[0].length).trim();
  const parser = createParser();
  const plain = () => parser.parse(transformCallouts(bodyMd, parser)); // the formulas as LaTeX source

  // The formulas leave the markdown before marked reads it and come back after
  // it, as the markup typesetMath() starts from. A `$` or `\` of the prose
  // stands in as a placeholder meanwhile, so that nothing reads two prices, or
  // an escaped bracket, as TeX once the page is scanned. Formulas inside raw
  // HTML are left for that scan: marked prints the block as it is.
  // Without the renderer the page is the one the parser makes of the LaTeX.
  let bodyHtml = plain();
  let mathCss = '';
  let math = null;
  const lifted = liftMath(bodyMd, (src) => parser.lexer(src));
  if (lifted.store.length || lifted.raw) {
    const put = (html) => putBackMath(html, lifted);
    const withMath = createParser(put);
    math = await typeset(put(withMath.parse(transformCallouts(lifted.text, withMath))));
    if (math.error) {
      log.warn(`  ! formulas not typeset, LaTeX shown as before typesetting: ${math.error}`);
    } else {
      const left = math.failed.length;
      if (math.rendered || left) {
        log.log(`math   : ${math.rendered} ${math.rendered === 1 ? 'formula' : 'formulas'} typeset in pdf${left ? `, ${left} shown as LaTeX source` : ''}`);
        for (const f of math.failed) log.log(`  ! formula not typeset, LaTeX source kept: ${f.tex.replace(/\s+/g, ' ').slice(0, 80)} (${f.error})`);
      }
      bodyHtml = putBackText(math.html, lifted);
      // the two rules ARTICLE_CSS of wx2md.mjs has for formulas, then what the typeset ones need —
      // both only when a formula is there, as in wx2md.mjs
      mathCss = math.css ? `
  /* LaTeX shown as source (a formula MathJax rejected); a display formula as a block of its own */
  .doc .wx-math { font-family: "Latin Modern Math", "STIX Two Math", "Cambria Math", "Times New Roman", serif !important; }
  .wx-math-display { display: block; text-align: center; margin: 1em 0; overflow-x: auto; }
${math.css}` : '';
    }
  }

  const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>${escapeHtml(meta.title || '')}</title>
<style>
  @page { size: A4; }
  * { box-sizing: border-box; }
  body {
    font-family: "Noto Sans CJK SC","WenQuanYi Micro Hei","WenQuanYi Zen Hei","PingFang SC","Microsoft YaHei",sans-serif;
    font-size: 14.5px; line-height: 1.9; color: #1f2328; margin: 0;
    text-rendering: optimizeLegibility;
  }
  /* WeChat inline styles bring their own font stacks (mp-quote, "PingFang SC", …)
     with no installed match; headless Chrome then draws ZERO glyphs instead of
     falling back — table cells go completely blank. Force the doc font back on
     every element; code/pre (and their children) keep the mono stack. */
  .doc :not(pre):not(code):not(pre *):not(code *) { font-family: inherit !important; }
  .doc { padding: 6px 2px 24px; }
  header.doc-head { border-bottom: 2px solid #d0d7de; margin-bottom: 28px; padding-bottom: 14px; }
  h1.doc-title { font-size: 24px; line-height: 1.45; margin: 0 0 10px; }
  .doc-meta { font-size: 11.5px; color: #57606a; line-height: 1.7; }
  .doc-meta a { color: #0969da; text-decoration: none; }
  h1,h2,h3,h4 { line-height: 1.5; margin: 1.5em 0 0.6em; }
  h2 { font-size: 19px; border-bottom: 1px solid #eaeef2; padding-bottom: 6px; }
  h3 { font-size: 16.5px; }
  p { margin: 0.65em 0; text-align: justify; }
  img { max-width: 88%; display: block; margin: 14px auto 4px; }
  p[align="center"] { color: #57606a; font-size: 12.5px; line-height: 1.6; margin: 2px auto 22px; }
  a { color: #0969da; }
  blockquote { margin: 1em 0; padding: 2px 14px; border-left: 3px solid #d0d7de; color: #57606a; background: #f6f8fa; }
  code { font-family: "WenQuanYi Micro Hei Mono","Noto Sans Mono CJK SC",ui-monospace,monospace; font-size: 0.88em; background: #f6f8fa; padding: 2px 5px; border-radius: 4px; }
  pre { background: #f6f8fa; padding: 12px 14px; border-radius: 6px; overflow-x: hidden; line-height: 1.6; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: 13px; }
  th, td { border: 1px solid #d8dee4; padding: 6px 10px; text-align: left; }
  th { background: #f6f8fa; }
  hr { border: none; border-top: 1px solid #d0d7de; margin: 1.6em auto; width: 60%; }
  ul, ol { padding-left: 1.6em; }
  li { margin: 0.3em 0; }
  strong { color: #111; }
  details { margin: 1em 0; }
  summary { cursor: pointer; color: #57606a; font-size: 13px; }
  .callout { border-left: 4px solid #57606a; border-radius: 8px; background: #f6f8fa; padding: 10px 16px; margin: 1em 0; }
  .callout p { margin: 0.45em 0; }
  .callout-title { font-weight: 700; margin: 4px 0 6px; }
${mathCss}</style></head>
<body><div class="doc">
<header class="doc-head">
  <h1 class="doc-title">${escapeHtml(meta.title || '')}</h1>
  <div class="doc-meta">
    ${meta.account ? `${meta.platform ? '来源' : '公众号'}：<b>${escapeHtml(meta.account)}</b>　` : ''}
    ${meta.author ? `作者：${escapeHtml(meta.author)}　` : ''}
    ${meta.date ? `发布：${escapeHtml(meta.date)}<br>` : '<br>'}
    ${url ? `原文：<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>${fetched ? `（抓取于 ${escapeHtml(fetched)}）` : ''}<br>` : ''}
  </div>
</header>
${bodyHtml}
</div></body></html>`;
  return { html, math };
}

// --- html → pdf ---
async function printPdf(htmlPath, pdfPath) {
  const browser = await puppeteer.launch({
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--font-render-hinting=none'],
  });
  try {
    const page = await browser.newPage();
    await page.goto('file://' + htmlPath, { waitUntil: 'networkidle0', timeout: 60000 });
    await page.evaluate(() => document.querySelectorAll('details').forEach((d) => { d.open = true; }));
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
  } finally {
    await browser.close();
  }
}

/**
 * The whole script. `argv` is what follows `node render-pdf.mjs`; `log`,
 * `renderPdf(htmlPath, pdfPath)` and `typeset(bodyHtml)` are seams for
 * test.mjs. Returns the exit code: 0 ok, 1 bad usage or no frontmatter.
 */
export async function run(argv, { log = console, renderPdf = printPdf, typeset = typesetMath } = {}) {
  const mdPath = argv[0];
  if (!mdPath) { log.error('usage: node render-pdf.mjs <article.md> [out.pdf]'); return 1; }
  const pdfPath = argv[1] || mdPath.replace(/\.md$/, '.pdf');

  const raw = await readFile(mdPath, 'utf8');
  const page = await renderHtml(raw, { typeset, log });
  if (!page) { log.error('no frontmatter found'); return 1; }
  const htmlPath = pdfPath.replace(/\.pdf$/, '.render.html');
  await writeFile(htmlPath, page.html, 'utf8');

  try {
    await renderPdf(htmlPath, pdfPath);
    log.log(`pdf    : ${pdfPath}`);
  } finally {
    await rm(htmlPath, { force: true });
  }
  return 0;
}

// ------------------------------------------------------------------- cli ----
// Imported (test.mjs) the module only exports renderHtml() and run(); executed it is the CLI.
const isMain = (() => {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href;
  } catch {
    return false;
  }
})();
if (isMain) {
  run(process.argv.slice(2)).then((code) => process.exit(code));
}
