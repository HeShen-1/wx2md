#!/usr/bin/env node
// Fixture test for wx2md — covers the full WeChat tag map (mirrored rules,
// independent of any single real article) and, at the bottom, the real
// pipeline over saved pages for every other source. Run: node test.mjs
import { strict as assert } from 'node:assert';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import * as cheerio from 'cheerio';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalizeCodeBlocks } from './code-blocks.mjs';
import { inferCodeLang, inferCodeLangs } from './code-lang.mjs';

// Mirror of the rules in wx2md.mjs. Kept in sync deliberately: if this test
// and the tool drift apart, the tool is the source of truth — update both.
const url = 'https://mp.weixin.qq.com/s/TEST';

function mdInlineToHtml(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\*([^*\s][^*]*?)\*/g, '<i>$1</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>');
}

function buildTurndown(imgMap) {
  const td = new TurndownService({ headingStyle: 'atx', hr: '---', bulletListMarker: '-', codeBlockStyle: 'fenced', br: '  ', emDelimiter: '*' });
  td.use(gfm);
  td.remove(['script','style','noscript','mpchecktext','iformix','mp-common-profile','mpprofile','mp-style-type','iframe']);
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
  const keepInline = (tag) => td.addRule(`keep-${tag}`, {
    filter: tag,
    replacement: (c) => {
      const t = c.trim().replace(/\\([[\]`*_])/g, '$1'); // inside HTML, markdown escapes show literally
      return t ? `<${tag}>${t}</${tag}>` : '';
    },
  });
  ['sup','sub','u','mark','kbd'].forEach(keepInline);
  td.addRule('strikethrough-s', {
    filter: ['s','strike'],
    replacement: (c) => (c.trim() ? `~~${c.trim()}~~` : ''),
  });
  td.addRule('wechat-figcaption', {
    filter: (node) => node.nodeName === 'FIGCAPTION' || node.getAttribute?.('data-wx-caption') === '1',
    replacement: (content) => {
      const t = mdInlineToHtml(content.replace(/\s*\n+\s*/g, ' ').trim());
      return t ? `\n\n<p align="center">${t}</p>\n\n` : '';
    },
  });
  td.addRule('rowless-table', {
    filter: (node) => node.nodeName === 'TABLE' && node.rows.length === 0,
    replacement: (content) => `\n\n${content}\n\n`,
  });
  td.addRule('wechat-table-cell', {
    filter: ['th','td'],
    replacement: (content, node) =>
      `${node.previousElementSibling ? '' : '| '}${content.replace(/\s*\n+\s*/g, ' ').trim().replace(/(?<!\\)\|/g, '\\|')} |`,
  });
  return td;
}

const imgMap = new Map([['https://mmbiz.qpic.cn/x/640?wx_fmt=png', 'assets/img-001.png']]);
const td = buildTurndown(imgMap);
// Mirror of preprocessWeirdTags() in wx2md.mjs. Code-block normalisation is
// imported from code-blocks.mjs — shared, not mirrored.
function preprocessWeirdTags($) {
  $('#js_content').find('section[data-role="hr"]').replaceWith('<hr>');
  normalizeCodeBlocks($('#js_content'));
  const kind = { mpvoice: '语音', mpvideo: '视频', mpaudio: '音频', video: '视频', audio: '音频' };
  $('#js_content').find('mpvoice, mpvideo, mpaudio, video, audio').each((_, el) => {
    const k = kind[el.tagName.toLowerCase()] || '媒体';
    $(el).replaceWith(`<p>（此段为${k}，<a href="${url}">原文查看</a>）</p>`);
  });
}

// Mirror of promoteStyledEmphasis() in wx2md.mjs.
function promoteStyledEmphasis($) {
  const hasBold = (s) => /font-weight\s*:\s*(bold|[5-9]\d{2})/i.test(s || '');
  const hasItalic = (s) => /font-style\s*:\s*italic/i.test(s || '');
  const spans = $('#js_content').find('span').get().reverse();
  for (const el of spans) {
    const $el = $(el);
    const b = hasBold($el.attr('style'));
    const i = hasItalic($el.attr('style'));
    if (!b && !i) continue;
    if (!$el.text().trim()) continue;
    if ($el.find('p, div, section, table, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, pre').length) continue;
    const inner = $el.html() || '';
    if (b) $el.replaceWith(`<strong>${i ? `<em>${inner}</em>` : inner}</strong>`);
    else $el.replaceWith(`<em>${inner}</em>`);
  }
}

// Mirror of the md post-processing in wx2md.mjs.
function normalizeDecorativeLines(md) {
  return md
    .replace(
      /^[ \t]*\\?[ \t]*[-—=_*·~]{3,}[ \t ]+(\S[^\n]{0,28}?)[ \t ]+[-—=_*·~]{3,}[ \t]*$/gm,
      (_f, mid) => `\n<p align="center">${mdInlineToHtml(mid.trim())}</p>\n`,
    )
    .replace(/^[ \t]*\\?[-—=_*·~]{3,}[ \t ]*$/gm, '---');
}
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

const cases = [
  ['figcaption', '<figure><img data-src="https://mmbiz.qpic.cn/x/640?wx_fmt=png" alt="▲ 图一"><figcaption><span leaf="">▲ 图一</span></figcaption></figure>',
    (o) => { assert.ok(o.includes('<div align="center"><img src="assets/img-001.png" alt="▲ 图一"></div>'), 'centered img'); assert.ok(o.includes('<p align="center">▲ 图一</p>'), 'caption line'); }],
  ['native img data-src', '<p><img data-src="https://mmbiz.qpic.cn/x/640?wx_fmt=png"></p>',
    (o) => assert.match(o, /<div align="center"><img src="assets\/img-001\.png" alt=""><\/div>/)],
  ['local formula img', '<p><img data-wx-local="assets/formula-001.svg" alt=""></p>',
    (o) => assert.match(o, /<div align="center"><img src="assets\/formula-001\.svg" alt=""><\/div>/)],
  ['empty anchor with textvalue', '<p><a href="https://example.com/x" textvalue="标题文字" linktype="text"></a></p>',
    (o) => assert.ok(o.includes('[标题文字](https://example.com/x)'))],
  ['empty anchor without textvalue dropped', '<p>前文 <a href="https://example.com/y"></a> 后文</p>',
    (o) => { assert.ok(!o.includes('](')); assert.ok(o.includes('前文')); assert.ok(o.includes('后文')); }],
  ['caption bold becomes HTML', '<figure><img data-src="https://mmbiz.qpic.cn/x/640?wx_fmt=png"><figcaption><p><strong>总第 494</strong><strong>篇</strong></p></figcaption></figure>',
    (o) => { assert.ok(o.includes('<p align="center"><b>总第 494</b> <b>篇</b></p>') || o.includes('<b>总第 494</b>'), JSON.stringify(o)); assert.ok(!o.includes('**'), 'no literal ** inside HTML'); }],
  ['caption with link becomes HTML anchor', '<figcaption><a href="https://x.com">说明</a> 详见</figcaption>',
    (o) => { assert.ok(o.includes('<a href="https://x.com">说明</a>')); assert.ok(!o.includes('](https://x.com)')); }],
  ['sup', '<p>X<sup>2</sup> 系数</p>', (o) => assert.ok(o.includes('<sup>2</sup>'))],
  ['sub', '<p>H<sub>2</sub>O</p>', (o) => assert.ok(o.includes('<sub>2</sub>'))],
  ['u', '<p><u>下划线</u></p>', (o) => assert.ok(o.includes('<u>下划线</u>'))],
  ['mark', '<p><mark>高亮</mark></p>', (o) => assert.ok(o.includes('<mark>高亮</mark>'))],
  ['kbd', '<p>按 <kbd>Ctrl</kbd></p>', (o) => assert.ok(o.includes('<kbd>Ctrl</kbd>'))],
  ['s strike', '<p><s>旧</s> 和 <strike>更旧</strike></p>', (o) => { assert.ok(o.includes('~~旧~~')); assert.ok(o.includes('~~更旧~~')); }],
  ['link', '<p>见 <a href="https://example.com/a?b=1&amp;c=2">文档</a></p>', (o) => assert.ok(o.includes('[文档](https://example.com/a?b=1&c=2)'))],
  ['code block', '<pre><code class="language-go">func main() {}</code></pre>', (o) => assert.ok(o.includes('```\nfunc main() {}\n```') || o.includes('```go'))],
  ['wechat code snippet (multi <code> per <pre>)',
    '<section class="code-snippet__fix"><ul class="code-snippet__line-index"><li></li><li></li><li></li></ul><pre class="code-snippet__js"><code><span leaf="">┌──────────┐</span></code><code><span leaf=""></span></code><code><span leaf="">&nbsp; │ hi there │</span></code><code><span leaf="">└──────────┘</span></code></pre></section>',
    (o) => { assert.ok(o.includes('┌──────────┐\n  │ hi there │\n└──────────┘'), JSON.stringify(o)); assert.ok(!o.includes('code-snippet')); }],
  ['wechat code snippet single code untouched', '<pre class="code-snippet__js"><code><span leaf="">just one line</span></code></pre>',
    (o) => assert.ok(o.includes('just one line'))],
  ['inline code', '<p>运行 <code>npm test</code> 即可</p>', (o) => assert.ok(o.includes('`npm test`'))],
  ['blockquote', '<blockquote><p>引用内容</p></blockquote>', (o) => assert.ok(o.includes('> 引用内容'))],
  ['list', '<ul><li>甲</li><li>乙</li></ul>', (o) => { assert.match(o, /-\s+甲/); assert.match(o, /-\s+乙/); }],
  ['ordered list', '<ol><li>一</li><li>二</li></ol>', (o) => { assert.match(o, /1\.\s+一/); assert.match(o, /2\.\s+二/); }],
  ['heading', '<h2>标题</h2>', (o) => assert.ok(o.includes('## 标题'))],
  ['hr', '<hr>', (o) => assert.ok(o.includes('---'))],
  ['mdnice hr', '<section data-role="hr"></section>', (o) => assert.ok(o.includes('---'))],
  ['table (WeChat style, p-wrapped cells)', '<table><thead></thead><tbody><tr><th style="x"><p><span leaf="">列A</span></p></th><th><p><span leaf="">列B</span></p></th></tr><tr><td><p><span leaf="">1</span></p></td><td><p><span leaf="">2</span></p></td></tr></tbody></table>',
    (o) => { assert.ok(o.includes('| 列A |列B |'), JSON.stringify(o)); assert.ok(o.includes('| --- |')); assert.ok(o.includes('| 1 |2 |')); }],
  ['row-less <table> shells do not crash gfm', '<p>前文</p><table style="width: 100%"></table><table><tbody></tbody></table><p>后文</p>',
    (o) => { assert.ok(o.includes('前文') && o.includes('后文')); assert.ok(!o.includes('<table'), JSON.stringify(o)); }],
  ['row-less table keeps non-row text', '<p>前文</p><table><caption>表1 说明</caption></table><p>后文</p>',
    (o) => assert.ok(o.includes('表1 说明'), JSON.stringify(o))],
  ['empty tables around a real table leave it intact', '<table></table><table><thead><tr><th>甲</th><th>乙</th></tr></thead><tbody><tr><td><p>1</p></td><td><p>2</p></td></tr></tbody></table><table><tbody></tbody></table>',
    (o) => { assert.ok(o.includes('| 甲 |乙 |'), JSON.stringify(o)); assert.ok(o.includes('| --- |')); assert.ok(o.includes('| 1 |2 |')); }],
  ['table with rows but no header row still kept as html', '<p>前文</p><table><tbody><tr><td>1</td></tr></tbody></table><p>后文</p>',
    (o) => assert.ok(o.includes('<table><tbody><tr><td>1</td></tr></tbody></table>'), JSON.stringify(o))],
  ['mp-voice placeholder', '<p>听这段：</p><mpvoice src="x"></mpvoice>', (o) => assert.ok(o.includes('（此段为语音，[原文查看](https://mp.weixin.qq.com/s/TEST)）'))],
  ['mpvideo placeholder', '<mpvideo src="x"></mpvideo>', (o) => assert.ok(o.includes('（此段为视频，[原文查看]'))],
  ['profile card removed', '<p>正文</p><mpprofile data-id="x"></mpprofile>', (o) => { assert.ok(!o.includes('mpprofile')); assert.ok(o.includes('正文')); }],
  ['old profile card removed', '<mp-common-profile></mp-common-profile>', (o) => assert.ok(o.trim() === '')],
  ['mp-style-type removed', '<p>文</p><mp-style-type></mp-style-type>', (o) => assert.ok(o.includes('文'))],
  ['iframe removed', '<p>文</p><iframe src="https://x"></iframe>', (o) => assert.ok(!o.includes('iframe'))],
  ['bold/italic', '<p><strong>粗</strong> 和 <em>斜</em></p>', (o) => { assert.ok(o.includes('**粗**')); assert.ok(o.includes('*斜*'), `em should use *: ${JSON.stringify(o)}`); }],
  ['styled bold span promoted', '<p><span style="font-weight: bold;">关键结论</span></p>', (o) => assert.ok(o.includes('**关键结论**'), JSON.stringify(o))],
  ['styled numeric weight promoted', '<p>前<span style="letter-spacing: 0.034em;font-weight: 600;">中权重</span>后</p>', (o) => assert.ok(o.includes('**中权重**'), JSON.stringify(o))],
  ['styled italic span promoted', '<p><span style="font-style: italic;">着重</span></p>', (o) => assert.ok(o.includes('*着重*'), JSON.stringify(o))],
  ['normal weight span untouched', '<p><span style="font-weight: normal;">普通</span></p>', (o) => assert.ok(!o.includes('**'), JSON.stringify(o))],
  ['nested bold spans keep text', '<p><span style="font-weight: bold;">外层<span style="font-weight: bold;">内层</span></span></p>', (o) => { assert.ok(o.includes('外层')); assert.ok(o.includes('内层')); assert.ok(o.includes('**'), JSON.stringify(o)); }],
  ['whitespace bold span skipped', '<p>甲<span style="font-weight: bold;"> </span>乙</p>', (o) => { assert.ok(!o.includes('****')); assert.ok(o.includes('甲')); assert.ok(o.includes('乙')); }],
  ['mdnice single-code: decoration + token spans + br → fenced, keywords repaired',
    '<pre data-tool="mdnice编辑器"><span data-cacheurl="" style="display: block;background-image: url(https://mmbiz.qpic.cn/x.svg)"></span><code style="display: -webkit-box;"><span style="color: #5c6370;font-style: italic;line-height: 26px;"><span leaf=""># 框架</span></span><span leaf=""><br  /></span><span style="line-height: 26px;"><span style="color: #c678dd;line-height: 26px;"><span leaf="">class</span></span></span><span style="color: #e6c07b;line-height: 26px;"><span leaf="">Demo</span></span><span leaf="">:</span></span><span leaf=""><br  /></span><span leaf="">&nbsp;&nbsp;&nbsp;&nbsp;</span><span style="line-height: 26px;"><span style="color: #c678dd;"><span leaf="">def</span></span></span><span leaf="">__init__</span><span leaf="">(self):</span><span leaf=""><br  /></span><span leaf="">&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;self.x = 1</span></code></pre>',
    (o) => {
      assert.ok(o.includes('```\n# 框架\nclass Demo:\n    def __init__(self):\n        self.x = 1\n```'), JSON.stringify(o));
      assert.ok(!o.includes('classDemo') && !o.includes('def__init__'), 'keyword spacing repaired');
      assert.ok(!o.includes('*'), 'italic comment spans not promoted inside code');
    }],
  ['mdnice decoration after code still removed',
    '<pre><code><span leaf="">ok(1)</span></code><span style="display: block;background-image: url(https://mmbiz.qpic.cn/x.svg)"></span></pre>',
    (o) => assert.ok(o.includes('```\nok(1)\n```'), JSON.stringify(o))],
  ['bare <pre> without <code> keeps text as fenced block',
    '<pre>┌─────┐\n│ box │\n└─────┘</pre>',
    (o) => assert.ok(o.includes('```\n┌─────┐\n│ box │\n└─────┘\n```'), JSON.stringify(o))],
  ['decoration-only <pre> dropped silently',
    '<p>前文</p><pre><span style="background-image: url(https://x/y.svg)"></span></pre><p>后文</p>',
    (o) => { assert.ok(o.includes('前文') && o.includes('后文')); assert.ok(!o.includes('```')); }],
  ['section-wrapped <code> inside <pre> recovered',
    '<pre><section><code><span leaf="">hi()</span></code></section></pre>',
    (o) => assert.ok(o.includes('```\nhi()\n```'), JSON.stringify(o))],
  ['multi-code lines: <br/> inside a line-code keeps both lines',
    '<section class="code-snippet__fix"><pre><code><span leaf="">a</span><br><span leaf="">b</span></code><code><span leaf="">c</span></code></pre></section>',
    (o) => assert.ok(o.includes('a\nb\nc'), JSON.stringify(o))],
  ['java int[] must not gain a space',
    '<pre><code><span leaf="">int</span><span leaf="">[</span><span leaf="">]</span><span leaf=""> x = 1;</span></code></pre>',
    (o) => assert.ok(o.includes('int[] x = 1;'), JSON.stringify(o))],
  ['go func repaired at token boundary',
    '<pre><code><span leaf="">func</span><span leaf="">main()</span></code></pre>',
    (o) => assert.ok(o.includes('func main()'), JSON.stringify(o))],
  ['sql uppercase repaired',
    '<pre><code><span leaf="">SELECT</span><span leaf="">id</span></code></pre>',
    (o) => assert.ok(o.includes('SELECT id'), JSON.stringify(o))],
  ['inline code with span children stays inline',
    '<p>运行 <code><span leaf="">npm test</span></code> 即可</p>',
    (o) => assert.ok(o.includes('`npm test`'), JSON.stringify(o))],
  ['bare <pre> with CJK promo prose degrades to paragraph, not fence',
    '<p>正文完</p><pre><span leaf="">👆👆👆欢迎关注，一起进步👆👆👆欢迎留言讨论哈🧐点赞、分享、推荐，一键三连，养成习惯👍</span></pre>',
    (o) => { assert.ok(o.includes('欢迎关注，一起进步'), JSON.stringify(o)); assert.ok(!o.includes('```')); }],
  ['html entities in bare pre stay escaped',
    '<pre>a &lt; b &amp;&amp; c &gt; d</pre>',
    (o) => assert.ok(o.includes('a < b && c > d'), JSON.stringify(o))],
];

let failed = 0;
for (const [name, html, check] of cases) {
  try {
    // mimic main(): strip junk, then normalise empty custom elements, as the tool does
    const $ = cheerio.load(`<div id="js_content">${html}</div>`);
    $('#js_content').find('script, style, noscript, mpchecktext, iformix, mp-common-profile, mpprofile, mp-style-type, iframe').remove();
    preprocessWeirdTags($);
    promoteStyledEmphasis($);
    const out = td.turndown($('#js_content').html() || '');
    check(out.replace(/\n{3,}/g, '\n\n'));
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}: ${e.message.split('\n')[0]}`);
  }
}

// post-processing tests (plain md text, no turndown)
function dedupeInlineLinks(md) {
  return md
    .split('\n')
    .map((line) => {
      if (line.startsWith('| ') && line.endsWith(' |')) return line;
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
const postCases = [
  ['decorative END line', '\\----------\u00A0 END\u00A0 ----------',
    (o) => { assert.ok(o.includes('<p align="center">END</p>'), JSON.stringify(o)); assert.ok(!o.includes('----------')); }],
  ['escaped bare rule', '\\---  ', (o) => assert.equal(o.trim(), '---')],
  ['bare rule', '------', (o) => assert.equal(o.trim(), '---')],
  ['plain text untouched', '价格是 100-200 元', (o) => assert.equal(o, '价格是 100-200 元')],
  ['toc item linked', '## 1 背景\n\n正文。\n\n- 1 背景\n- 2 无关项',
    (o) => { assert.ok(o.includes('[1 背景](#1%20%E8%83%8C%E6%99%AF)'), JSON.stringify(o)); assert.ok(o.includes('- 2 无关项')); }],
  ['already-linked item untouched', '## 1 背景\n\n- [外部](https://x.com/y)', (o) => assert.ok(o.includes('[外部](https://x.com/y)'))],
  ['duplicate-url links deduped, longer label kept',
    '**| [标题甲](https://x.com/a)** [标题甲](https://x.com/a)',
    (o) => { assert.equal((o.match(/https:\/\/x\.com\/a/g) || []).length, 1); assert.ok(o.includes('[标题甲](https://x.com/a)')); }],
  ['different urls untouched', '[a](https://x.com/1) [b](https://x.com/2)',
    (o) => { assert.ok(o.includes('[a](https://x.com/1)')); assert.ok(o.includes('[b](https://x.com/2)')); }],
];
for (const [name, md, check] of postCases) {
  try {
    check(dedupeInlineLinks(linkTocItems(normalizeDecorativeLines(md))));
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}: ${e.message.split('\n')[0]}`);
  }
}

// strong → <strong>: `**` flanking CJK text breaks CommonMark, mirror of the
// post-turndown pass in wx2md.mjs.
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
const strongCases = [
  ['cjk-punct open (的**“x”**)', '残酷的**“淘汰赛”**。', (o) => assert.ok(o.includes('残酷的<strong>“淘汰赛”</strong>。'))],
  ['cjk-punct close (】：**后文)', '**结论：**感知层', (o) => assert.ok(o.includes('<strong>结论：</strong>感知层'))],
  ['plain pair still swapped', '这是**加粗**文本', (o) => assert.ok(o.includes('这是<strong>加粗</strong>文本'))],
  ['inline code protected', '运行 `a ** b` 与 **粗**', (o) => assert.ok(o.includes('`a ** b`') && o.includes('<strong>粗</strong>'))],
  ['fenced block protected', '```go\nx := a ** b\n```\n后文**粗**', (o) => assert.ok(o.includes('a ** b') && o.includes('<strong>粗</strong>'))],
];
for (const [name, md, check] of strongCases) {
  try {
    check(cjkSafeStrong(md));
    console.log(`  ok   strong: ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL strong: ${name}: ${e.message.split('\n')[0]}`);
  }
}
// code-lang: language inference from block text — shared module, exercised
// directly. Bare-safe default: unknown/prose blocks must return ''.
const langCases = [
  ['chinese prompt prose → bare', '介绍一下李白', ''],
  ['numbered prompt prose → bare', '1. 先分析用户的请求', ''],
  ['comment-led prompt prose → bare', '# 思考步骤\n首先观察以下案例', ''],
  ['triple-quote assignment → python', 'prompt = """\n# 角色\n你是一位专家\n"""', 'python'],
  ['strict json → json', '{"a": 1, "b": [2, 3]}', 'json'],
  ['smart-quoted json → json', '{\n  ”session_id”: ”abc123”,\n  ”user_id”: ”user_456”\n}', 'json'],
  ['jsonl multi-line → json', '{"data":{"instruction": "a"}}\n{"data":{"instruction": "b"}}', 'json'],
  ['wrapped/truncated json → json', '{"data":{"instruction":"我想听音乐\n","_itag_index":""},"label-1":{"results":[]}}', 'json'],
  ['cjk unicode arrow prose → bare', '用户消息 → 意图识别 → 记忆维护', ''],
  ['cjk ascii-arrow prose → bare', '输入 => 处理 => 输出', ''],
  ['capitalized prose colon lines → bare', 'Note: hello there\nWarning: it may fail', ''],
  ['lowercase yaml pairs → yaml', 'server_name: demo\nport: 8080', 'yaml'],
  ['shell verbs → bash', 'cd /data && export TMPDIR=/tmp\npip install requests', 'bash'],
  ['go → go', 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hi")\n}', 'go'],
  ['java → java', 'public class Demo {\n    public static void main(String[] args) {}\n}', 'java'],
  ['python class not stolen by java', 'class A:\n    def b(self):\n        pass', 'python'],
  ['chatml template → bare', '<|im_start|>system\n你是一个意图识别专家', ''],
];
for (const [name, code, want] of langCases) {
  try {
    assert.equal(inferCodeLang(code), want, `got ${JSON.stringify(inferCodeLang(code))}`);
    console.log(`  ok   lang: ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL lang: ${name}: ${e.message.split('\n')[0]}`);
  }
}

// inferCodeLangs: full-document fence tagging
const docCases = [
  ['bare python fence tagged, prose fence untouched',
    '```\nclass A:\n    def b(self):\n        pass\n```\n\n```\n介绍一下李白\n```',
    (o) => { assert.ok(o.includes('```python\nclass A:'), JSON.stringify(o)); assert.ok(o.includes('```\n介绍一下李白\n```')); }],
  ['already-tagged fences untouched',
    '```json\n{"a": 1}\n```\n```\nplain\n```',
    (o) => { assert.ok(o.includes('```json\n{"a": 1}\n```')); assert.ok(o.includes('```\nplain\n```')); }],
];
for (const [name, md, check] of docCases) {
  try {
    check(inferCodeLangs(md));
    console.log(`  ok   langs: ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL langs: ${name}: ${e.message.split('\n')[0]}`);
  }
}

// ------------------------------------------------------- other sources ----
// Everything above mirrors the WeChat rules. The cases below run the REAL
// pipeline: run() from wx2md.mjs over the saved pages in fixtures/, with the
// network stubbed out — the stub serves the page for the article URL and a
// synthetic image (whose real format the host decides, as in production:
// a `.png` path on Meituan or InfoQ serves WebP) for every other request.
// WX2MD_OUT must be set before wx2md.mjs is imported: the "no --out" cases
// below rely on its default root, which must never be the real vault — an
// exported WX2MD_OUT is ignored here for that reason. The temp vault mirrors
// the real layout (<root>/AI文章/微信公众号) so the sibling folders other
// sources get (掘金, InfoQ, …) land inside the temp directory too.
const ROOT = mkdtempSync(path.join(tmpdir(), 'wx2md-test-'));
const CLEANUP = [ROOT]; // removed after the last case
const VAULT = path.join(ROOT, 'vault', 'AI文章', '微信公众号');
mkdirSync(VAULT, { recursive: true }); // the WeChat folder exists, as in the real vault
process.env.WX2MD_OUT = VAULT;
const FIX = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');
const nsp = (s) => (s || '').replace(/\s/g, '').length;
const MAGIC = {
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  webp: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]),
};
const IMAGE_KIND = (url) => (/\.(jpe?g)([?#]|$)/i.test(url) ? 'jpg' : /\.(webp)([?#]|$)/i.test(url) || /[?&]fm=webp/.test(url) ? 'webp' : 'png');

/**
 * One conversion with the network stubbed. Returns what the run produced:
 * { code, log, requests, rendered, dir, out, md, html, assets, entries }.
 * `defaultRoot: true` omits --out, so the article lands where it would for a
 * real user (the vault folder for WeChat, a sibling of it for other sources).
 * `finalUrl` emulates a redirect.
 */
async function convert({ file, html, url, finalUrl, args = [], serve = {}, fail = () => false, pdf = false, defaultRoot = false }) {
  const out = path.join(ROOT, `out-${CLEANUP.length}`);
  CLEANUP.push(out);
  const siblings = path.dirname(VAULT);
  const known = new Set([...readdirSync(siblings), ...readdirSync(VAULT)]);
  const log = [];
  const requests = [];
  const rendered = [];
  const fetchStub = async (u, init = {}) => {
    const target = String(u);
    requests.push({ url: target, headers: init.headers || {} });
    if (target === url) {
      const page = new Response(html ?? FIX(file), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (finalUrl) Object.defineProperty(page, 'url', { value: finalUrl }); // what fetch reports after a redirect
      return page;
    }
    if (fail(target)) return new Response('nope', { status: 404 });
    const kind = serve[new URL(target).hostname] || IMAGE_KIND(target);
    const body = Buffer.concat([MAGIC[kind], createHash('sha256').update(target).digest(), Buffer.alloc(200, 1)]);
    return new Response(body, { status: 200, headers: { 'content-type': `image/${kind}` } });
  };
  const logger = { log: (l) => log.push(String(l)), warn: (l) => log.push(String(l)), error: (l) => log.push(String(l)) };
  const code = await run(defaultRoot ? [url, ...args] : [url, '--out', out, ...args], {
    fetch: fetchStub,
    now: new Date('2026-12-01T00:00:00Z'),
    log: logger,
    // the HTML is only written on a PDF run: a stand-in renderer avoids the browser
    renderPdf: async (h, p) => { rendered.push([h, p]); },
  });
  const dir = (log.find((l) => l.startsWith('out    : ')) || '').slice('out    : '.length); // the run reports it
  const files = dir && existsSync(dir) ? readdirSync(dir) : [];
  const read = (ext) => (files.includes(path.basename(dir) + ext) ? readFileSync(path.join(dir, path.basename(dir) + ext), 'utf8') : '');
  return {
    code, log, requests, rendered, dir, out,
    md: read('.md'),
    html: read('.html'),
    assets: files.includes('assets') ? readdirSync(path.join(dir, 'assets')).sort() : [],
    // what the run created: entries of --out, or new folders around the vault
    entries: defaultRoot
      ? [...readdirSync(siblings), ...readdirSync(VAULT)].filter((e) => !known.has(e))
      : existsSync(out) ? readdirSync(out) : [],
  };
}
// The WeChat golden files carry the date they were generated; only the
// `fetched` date and the "抓取于" header may differ between two runs.
const undated = (s) => s.replace(/^fetched: .*$/m, 'fetched: X').replace(/（抓取于 \d{4}-\d{2}-\d{2}）/g, '（抓取于 X）');
const hasLine = (md, line) => md.split('\n').includes(line);
// fingerprint of a whole file (first 16 hex digits of its sha256): a value taken
// from the build before formula typesetting (d5ad275) locks a file byte for byte
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const WX = 'https://mp.weixin.qq.com/s/tfTjNsRMB3EpHmQpBaOkgw';
const failMissing = (u) => /missing_image/.test(u);

const e2eCases = [
  ['WeChat fixture converts exactly as before (golden md + html from the build before multi-source)', async () => {
    const r = await convert({ file: 'wechat/sample.html', url: WX, fail: failMissing, pdf: true });
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.equal(undated(r.md), undated(FIX('wechat/expected.md')), 'markdown drifted from the pre-change output');
    assert.equal(undated(r.html), undated(FIX('wechat/expected.html')), 'html drifted from the pre-change output');
    assert.deepEqual(r.assets, ['formula-001.svg', 'img-001.png', 'img-002.png', 'img-003.png', 'img-004.png', 'img-005.svg', 'img-006.png', 'img-007.jpg'], 'failed image not written');
    assert.ok(!/^platform:/m.test(r.md), 'no platform key for WeChat');
    assert.ok(hasLine(r.md, 'account: "HelloTech技术派"') && hasLine(r.md, 'author: "Yezhiwei"') && hasLine(r.md, 'date: 2025-07-14'));
    assert.ok(r.html.includes('公众号：<b>HelloTech技术派</b>') && !r.html.includes('wx-math') && !r.html.includes('<html lang="en'));
    assert.ok(r.log.some((l) => l.includes('image failed, keeping remote URL')), 'failed download is reported');
    assert.equal(r.requests.length, 11, 'page + 7 images + 3 attempts for the failing one');
    assert.ok(r.requests.every((q) => q.headers.Referer === 'https://mp.weixin.qq.com/'), 'every WeChat request keeps the WeChat Referer');
    assert.equal(r.rendered.length, 1, 'pdf step reached');
  }],
  ['WeChat Feishu tables use the first td row as labels and keep cell boundaries', async () => {
    const r = await convert({ file: 'wechat/feishu.html', url: WX });
    assert.equal(r.code, 0);
    assert.ok(r.md.includes([
      '| 做法 |目的 |', '| --- | --- |',
      '| <strong>稳定内容</strong> |A \\| B |', '|  |*运行* `ls \\| grep x` |',
      '| [来源甲](https://example.org/) |[来源乙](https://example.org/) |',
    ].join('\n')), 'table labels, order, emphasis, literal pipes and empty cells');
    assert.ok(r.md.includes('<table id="merged">') && r.md.includes('rowspan="2"'));
    assert.ok(r.md.includes('<table id="plain">') && hasLine(r.md, '空表说明'));
    assert.ok(r.html.includes('<td><span key="434">'), 'the styled HTML keeps the original td');
  }],
  ['WeChat Feishu heading runs preserve real headings, prose formatting and image-only paragraphs', async () => {
    const r = await convert({ file: 'wechat/feishu.html', url: WX });
    assert.equal(r.code, 0);
    assert.deepEqual(r.md.split('\n').filter(line => /^##(?: |$)/.test(line)), [
      '## <strong>第一层</strong>', '## <strong>第二层</strong>', '## 相邻的小标题',
      '## 独立标题：', '## 没有排版标记的长标题也应当完整保留。',
    ]);
    assert.ok(hasLine(r.md, '这一层适合用会话启动快照来理解。'));
    assert.ok(hasLine(r.md, '`当前源码`，默认路径：'));
    assert.ok(hasLine(r.md, '<div align="center"><img src="assets/img-001.jpg" alt="快照"></div>'));
    assert.ok(r.html.includes('<h2 data-pm-slice="0 0 []"><code><span leaf="">当前源码'));
  }],
  ['WeChat URL without #js_content still fails with the original error', async () => {
    const r = await convert({ html: '<html><body><div>环境异常</div></body></html>', url: 'https://mp.weixin.qq.com/s/verify' });
    assert.equal(r.code, 2);
    assert.match(r.log.join('\n'), /#js_content not found/);
    assert.deepEqual(r.entries, [], 'nothing written');
  }],
  ['a page without an article body exits 2 and writes nothing', async () => {
    const r = await convert({ html: '<html><body><main><h1>Site</h1><p>Short.</p></main></body></html>', url: 'https://example.org/' });
    assert.equal(r.code, 2);
    assert.match(r.log.join('\n'), /ERROR: no article found on example\.org/);
    assert.deepEqual(r.entries, [], 'no output directory');
  }],
  ['a site front page is not an article', async () => {
    const r = await convert({ file: 'generic.html', url: 'https://notes.example.org/', args: ['--no-pdf'] });
    assert.equal(r.code, 2);
    assert.match(r.log.join('\n'), /site front page, not an article/);
    assert.deepEqual(r.entries, []);
  }],
  ['default output root: WeChat stays in the vault folder, other sources go to a sibling per channel', async () => {
    const base = path.dirname(VAULT);
    for (const [file, url, folder] of [
      ['wechat/sample.html', WX, path.basename(VAULT)],
      ['meituan.html', 'https://tech.meituan.com/2026/11/17/Agent-Evaluation-White-Paper-02.html', '美团技术团队'],
      ['juejin.html', 'https://juejin.cn/post/7687893483974721587', '掘金'],
      ['infoq.html', 'https://www.infoq.cn/article/e0aglHW78pZuik3CWqdo', 'InfoQ'],
      ['anthropic.html', 'https://www.anthropic.com/research/effective-context-engineering-for-ai-agents', '英文博客'],
      ['lilianweng.html', 'https://lilianweng.github.io/posts/2026-07-04-harness/', '英文博客'],
      ['generic.html', 'https://notes.example.org/2024/03/05/hello', '网页'],
    ]) {
      const r = await convert({ file, url, args: ['--no-pdf'], defaultRoot: true });
      assert.equal(r.code, 0, `${file}: ${r.log.join('\n')}`);
      assert.equal(path.dirname(r.dir), path.join(base, folder), `${file} → ${folder}`);
    }
    assert.deepEqual(readdirSync(base).sort(), ['InfoQ', '英文博客', '微信公众号', '美团技术团队', '掘金', '网页'].sort(), 'exactly the expected sibling folders');
  }],
  ['--out <dir> is honoured for every source; platform is the last frontmatter key', async () => {
    const r = await convert({ file: 'juejin.html', url: 'https://juejin.cn/post/7687893483974721587', args: ['--no-pdf'] });
    assert.equal(path.dirname(r.dir), r.out, 'directly under --out');
    assert.deepEqual(
      r.md.split('\n---\n')[0].split('\n'),
      ['---', 'title: "Agent 记忆系统的分层设计"', 'account: "AI小老六"', 'date: 2026-09-22', 'fetched: 2026-12-01', 'source: https://juejin.cn/post/7687893483974721587', 'platform: "掘金"'],
      'key order: title, account, author, date, fetched, source, platform',
    );
    assert.deepEqual(readdirSync(r.out).length && ['--out'], ['--out'], 'output root used');
  }],
  ['Meituan: publication as account, team as author, header/sidebar dropped, WebP saved under its real type', async () => {
    const url = 'https://tech.meituan.com/2026/11/17/Agent-Evaluation-White-Paper-02.html';
    const r = await convert({ file: 'meituan.html', url, serve: { 'p0.meituan.net': 'webp' }, args: ['--no-pdf'] });
    assert.equal(r.code, 0, r.log.join('\n'));
    for (const line of ['title: "《Agent评测白皮书》系列02：商家 AI 助手的评测与优化闭环实践"', 'account: "美团技术团队"', 'author: "图灵评测×商增"', 'date: 2026-11-17', `source: ${url}`, 'platform: "美团技术团队"']) assert.ok(hasLine(r.md, line), line);
    assert.ok(bodyOf(r.md).startsWith('\n# 《Agent评测白皮书》系列02：商家 AI 助手的评测与优化闭环实践\n\n《Agent评测白皮书》系列关注'), 'title once, then the article');
    for (const chrome of ['图灵评测×商增', 'LongCat广告', '微信扫码关注', '技术招聘', 'Agent评测大模型']) assert.ok(!bodyOf(r.md).includes(chrome), `chrome leaked: ${chrome}`);
    assert.ok(hasLine(r.md, '## 一、背景') && !r.md.includes('](#一、背景)'), 'heading text unwrapped from its anchor');
    assert.ok(r.md.includes('[Agent评测全览](https://tech.meituan.com/2026/09/10/Agent-Evaluation-White-Paper-01.html)'), 'root-relative link made absolute');
    assert.ok(hasLine(r.md, '<div align="center"><img src="assets/img-001.webp" alt=""></div>') && r.assets.includes('img-001.webp'), 'WebP bytes under a .png URL saved as .webp');
    assert.ok(r.requests.every((q) => !q.headers.Referer), 'no WeChat Referer');
    assert.ok(hasLine(r.log.join('\n'), 'platform: 美团技术团队'), 'console summary names the platform');
  }],
  ['Juejin: poster as account, tables and code kept, redirect links unwrapped', async () => {
    const r = await convert({ file: 'juejin.html', url: 'https://juejin.cn/post/7687893483974721587', args: ['--no-pdf'] });
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.ok(!/^author:/m.test(r.md), 'author equals account → not written');
    for (const row of ['| 问题 |表现 |需要的记忆 |', '| --- | --- | --- |', '| 任务中断后难恢复 |忘记进度、重复调用工具、重新分析旧问题 |工作记忆 |']) assert.ok(hasLine(r.md, row), row);
    assert.ok(r.md.includes('```json\n{\n  "problem_signature"'), 'declared language on the fence');
    assert.ok(r.md.includes('<div align="center"><img src="assets/img-001.png" alt="inline-01.png"></div>\n\n*图：分层记忆要先按权威性和作用域摆正位置*'), 'image then its caption');
    assert.ok(!r.md.includes('link.juejin.cn') && r.md.includes('[大模型迎合评测要测什么](https://mp.weixin.qq.com/s?__biz=Mzg2OTcxMDIzNA==&mid=2247484642'), 'redirector links point at the target');
    for (const chrome of ['Agent 开发工程师', '@字节跳动', 'GMT+0000']) assert.ok(!r.md.includes(chrome), `chrome leaked: ${chrome}`);
    assert.ok(r.requests.some((q) => q.url === 'http://openwrite.cn/uploads/21331/66888/f9052e88-3215-447a-89b4-e99442bed182.png'), 'http image URL fetched as given');
  }],
  ['InfoQ: byline row, AI summary and the 会议推荐 promo left out', async () => {
    const r = await convert({ file: 'infoq.html', url: 'https://www.infoq.cn/article/e0aglHW78pZuik3CWqdo', serve: { 'static001.geekbang.org': 'webp' }, args: ['--no-pdf'] });
    assert.equal(r.code, 0, r.log.join('\n'));
    for (const line of ['title: "智能互动 Agent 在快手商业场景的落地实践"', 'account: "InfoQ"', 'author: "邱慧"', 'date: 2026-11-13', 'platform: "InfoQ"']) assert.ok(hasLine(r.md, line), line);
    for (const chrome of ['会议推荐', '报名立减', 'AI摘要', '不可能三角”中寻求平衡', '罗燕珊', '本文字数', '阅读完需', '创作场景']) assert.ok(!r.md.includes(chrome), `chrome leaked: ${chrome}`);
    assert.ok(r.md.includes('随着大语言模型能力的持续演进'), 'article body present');
    assert.ok(r.assets.length === 1 && r.assets[0] === 'img-001.webp' && r.md.includes('assets/img-001.webp'), 'only article images, poster excluded');
  }],
  ['InfoQ: an author bio at the end stays, a promo tail goes, a long tail under a promo label stays', async () => {
    const url = 'https://www.infoq.cn/article/TESTPROMO';
    const head = '<html lang="zh-CN"><body><meta property="og:title" content="测试文章"><div class="article-widget-head"><h1 class="article-title">测试文章</h1></div><article><div><div class="ProseMirror">';
    const tail = '</div></div></article></body></html>';
    const intro = '<p>这是一段足够长的正文，用来让容器通过"有正文"的判断：' + '正文内容。'.repeat(20) + '</p>';
    const bio = '<p><strong>作者介绍</strong></p><p>张三，某公司工程师，长期从事 Agent 相关工作。</p>';
    const promo = '<p>会议推荐</p><img src="https://static001.geekbang.org/infoq/aa/poster.png"><p>12 月 18–19 日，某大会将在北京举办，现在报名立减 1000 元。</p>';
    const long = '<p>活动推荐</p><p>' + '作者自己写的很长的一段推荐文字。'.repeat(100) + '</p>';
    const a = await convert({ html: `${head}${intro}${bio}${tail}`, url, args: ['--no-pdf'] });
    assert.equal(a.code, 0, a.log.join('\n'));
    assert.ok(a.md.includes('作者介绍') && a.md.includes('张三'), 'author bio kept');
    const b = await convert({ html: `${head}${intro}${promo}${tail}`, url, args: ['--no-pdf'] });
    assert.ok(b.md.includes('正文内容') && !b.md.includes('会议推荐') && !b.md.includes('报名立减') && b.assets.length === 0, 'promo cut, poster not downloaded');
    const c = await convert({ html: `${head}${intro}${long}${tail}`, url, args: ['--no-pdf'] });
    assert.ok(c.md.includes('活动推荐') && c.md.includes('作者自己写的很长的一段推荐文字。'), 'a long tail is still the author\'s text');
  }],
  ['Anthropic: og/JSON-LD metadata, team byline, related panel and TOC dropped, acknowledgements kept', async () => {
    const r = await convert({ file: 'anthropic.html', url: 'https://www.anthropic.com/research/effective-context-engineering-for-ai-agents', pdf: true });
    assert.equal(r.code, 0, r.log.join('\n'));
    for (const line of ['title: "Effective context engineering for AI agents"', 'account: "Anthropic"', 'author: "Engineering"', 'date: 2025-09-29', 'platform: "Anthropic"']) assert.ok(hasLine(r.md, line), line);
    for (const chrome of ['Related articles', 'View more', 'Context engineering vs. prompt engineering01', 'Code execution with MCP', 'Sep 29, 2025', 'Published']) assert.ok(!r.md.includes(chrome), `chrome leaked: ${chrome}`);
    assert.ok(hasLine(r.md, '## Authors & acknowledgements') && r.md.includes("Written by Anthropic's Applied AI team"), 'acknowledgements are content');
    assert.ok(r.md.includes('<div align="center"><img src="assets/img-001.webp" alt="Prompt engineering vs. context engineering"></div>\n\n<p align="center">In contrast to the discrete task'), 'figure + caption');
    assert.ok(r.md.includes('[memory and context …](https://platform.claude.com/cookbook/tool-use-memory-cookbook)'), 'links absolute');
    assert.ok(r.html.startsWith('<!doctype html>\n<html lang="en">'), 'page language in the saved html');
    assert.ok(r.html.includes('来源：<b>Anthropic</b>') && r.html.includes('作者：Engineering') && !r.html.includes('公众号：'), 'source label instead of 公众号');
    assert.ok(r.html.includes('.wx-math-display') && r.html.includes('img[data-wx-inline]'), 'fallback stylesheet for pages without inline styles');
    assert.ok(r.html.includes('src="assets/img-001.webp"') && !r.html.includes('assets.claude.com') && !r.html.includes('srcset'), 'images localised, srcset dropped');
    assert.ok(r.log.some((l) => l.startsWith('html   : ')) && r.rendered.length === 1, 'html written and pdf step reached');
    assert.ok(r.requests.every((q) => !q.headers.Referer), 'no WeChat Referer');
  }],
  ['OpenAI: no date or author invented, code verbatim with its declared language', async () => {
    const url = 'https://developers.openai.com/cookbook/examples/agents_sdk/context_personalization';
    const r = await convert({ file: 'openai.html', url, args: ['--no-pdf'] });
    assert.equal(r.code, 0, r.log.join('\n'));
    for (const line of ['title: "Context Engineering for Personalization - State Management with Long-Term Memory Notes"', 'account: "OpenAI"', 'fetched: 2026-12-01', `source: ${url}`, 'platform: "OpenAI"']) assert.ok(hasLine(r.md, line), line);
    assert.ok(!/^date:/m.test(r.md) && !/^author:/m.test(r.md), 'empty values stay empty');
    const $ = cheerio.load(FIX('openai.html'));
    const codes = $('article pre code').toArray().map((c) => $(c).text());
    assert.equal(codes.length, 3);
    assert.ok(r.md.includes('```json\n' + codes[0] + '\n```'), 'declared language, text byte-for-byte');
    assert.ok(r.md.includes('\n```\n' + codes[1] + '\n```'), '"plaintext" stays a bare fence, byte-for-byte');
    assert.ok(r.md.includes('```python\n' + codes[2] + '\n```'), 'and a bare fence gets its language inferred from the code');
    for (const chrome of ['Model catalog', 'Showcase', 'Plugins']) assert.ok(!r.md.includes(chrome), `chrome leaked: ${chrome}`);
    assert.ok(hasLine(r.md, '## Why Context Personalization Matters'), 'anchor button dropped from headings');
    assert.ok(hasLine(r.md, '-   <strong>State object</strong> = your local-first memory store (structured profile + notes)'), 'list + bold');
  }],
  ["Lil' Log: relative images resolved, every formula kept as LaTeX", async () => {
    const r = await convert({ file: 'lilianweng.html', url: 'https://lilianweng.github.io/posts/2026-07-04-harness/', args: ['--no-pdf'] });
    assert.equal(r.code, 0, r.log.join('\n'));
    for (const line of ['title: "Harness Engineering for Self-Improvement"', "account: \"Lil' Log\"", 'author: "Lilian Weng"', 'date: 2026-07-04', "platform: \"Lil' Log\""]) assert.ok(hasLine(r.md, line), line);
    assert.ok(hasLine(r.md, 'An MCE skill $s \\in \\mathcal{S}$ defines a context function $c_s=(\\rho_s,F_s)$ and maps an input $x$ to context $c = F_s(x;\\rho_s)$, where:'), 'inline TeX survives turndown unescaped');
    assert.ok(r.md.includes('\n$$\n\\text{Inner: }c_s^*=\\arg\\max_{c_s}J_\\text{train}(c_s;s)\\quad\n\\text{Outer: }s^*=\\arg\\max_{s\\in\\mathcal{S}}J_\\text{val}(c_s^*)\n$$\n'), 'display TeX as its own $$ block');
    assert.ok(!/@@MATH\d+@@/.test(r.md) && !/\\\\[a-zA-Z]/.test(r.md), 'no leftover token, no escaped TeX');
    assert.ok(r.log.some((l) => /^math   : 5 formulas kept as LaTeX$/.test(l)), '4 inline + 1 display formula counted');
    assert.deepEqual(r.requests.slice(1).map((q) => q.url), ['https://lilianweng.github.io/posts/2026-07-04-harness/openai-agent-loop.png', 'https://lilianweng.github.io/posts/2026-07-04-harness/ace.png'], 'relative image paths resolved against the final URL (after its redirect)');
    assert.deepEqual(r.assets, ['img-001.png', 'img-002.png']);
    assert.ok(r.md.includes('<div align="center"><img src="assets/img-001.png" alt=""></div>\n\n<p align="center">A simplified Codex agent loop'), 'figure + caption');
    assert.ok(hasLine(r.md, '# Harness Design Patterns') && hasLine(r.md, '## Pattern 2: File System as Persistent Memory') && !r.md.includes('Patterns#'), '"#" anchors gone, headings plain');
    assert.ok(hasLine(r.md, '| Group |Tool definitions |') && r.md.includes('`glob`'), 'table intact');
    assert.ok(r.md.includes('[I. J. Good (1965)](https://philpapers.org/rec/GOOSCT)'), 'links absolute');
    for (const chrome of ['Table of Contents', 'Scaling Laws, Carefully', 'Estimated Reading Time', 'Language-Model']) assert.ok(!r.md.includes(chrome), `chrome leaked: ${chrome}`);
  }],
  ['generic fallback: itemprop body, lazy images, markup math, code languages, hidden text, escaped cell pipes', async () => {
    const r = await convert({ file: 'generic.html', url: 'https://notes.example.org/2024/03/05/hello', pdf: true });
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.equal(path.basename(r.dir), 'Hello-world');
    assert.deepEqual(
      r.md.split('\n---\n')[0].split('\n'),
      ['---', 'title: "Hello world"', 'account: "Example Notes"', 'author: "Ada Lovelace"', 'date: 2024-03-06', 'fetched: 2026-12-01', 'source: https://notes.example.org/2024/03/05/hello', 'platform: "Example Notes"'],
      'og:site_name as platform, meta author, the <time> date (URL path only as a last resort)',
    );
    assert.ok(bodyOf(r.md).startsWith('\n# Hello world\n\nFirst paragraph with a [relative link](https://notes.example.org/relative/doc), a [protocol-relative link](https://cdn.example.org/x), an inline link and an anchor [jump](#section-2).'), 'title once; relative links absolute; javascript: link reduced to text');
    assert.ok(hasLine(r.md, 'Currency: costs $5 and $10, save $200 today. Math: $x_1 + x_2$ and $a<b$.'), 'prices stay prose, TeX stays TeX');
    assert.ok(hasLine(r.md, 'Straddling math $ni$ and display:') && r.md.includes('\n$$\n\\begin{aligned}\n    a &= b \\\\\n    c &= d\n    \\end{aligned}\n$$\n'), 'a formula across inline elements; a $$ block');
    assert.ok(hasLine(r.md, 'Script formula $E = mc^2$ and display$$\\sum_{i=1}^n i$$in one paragraph.') && hasLine(r.md, 'KaTeX $x^2$ and MathML $$y_3$$.'), 'script / KaTeX / MathML formulas recovered');
    assert.ok(hasLine(r.md, 'Code with `super()` and x\\_1 and $not\\_math\\_here') && hasLine(r.md, 'Inline dollars that are prose $TIME\\_HOME, export $X'), 'code is never scanned for TeX');
    assert.ok(r.md.includes('<div align="center"><img src="assets/img-001.png" alt="Figure one"></div>\n\n<p align="center">Figure one: <a href="https://notes.example.org/static/fig-1.png">full size</a></p>'), 'data: placeholder swapped for the lazy attribute');
    assert.ok(hasLine(r.md, '![:)](assets/img-002.png) smile after'), 'inline image stays inline, tracking pixel dropped');
    assert.ok(hasLine(r.md, '<div align="center"><img src="assets/img-003.jpg" alt=""></div>'), 'placeholder src gives way to data-lazy-src');
    assert.deepEqual(r.assets, ['formula-001.svg', 'formula-002.svg', 'img-001.png', 'img-002.png', 'img-003.jpg'], 'data: URI dropped, the MathJax SVG and the diagram saved, icons not');
    assert.ok(r.md.includes('MathJax svg \n\n<div align="center"><img src="assets/formula-001.svg" alt=""></div>\n\n formula and a sprite icon in one line'), 'a MathJax SVG formula (ex-sized, <use> to its own defs) is an asset; a sprite icon is dropped');
    assert.ok(hasLine(r.md, '-   [x]  label wrapped task') && !r.md.includes('A bare form label'), 'a label wrapping a checkbox keeps its text, a form label goes');
    assert.ok(hasLine(r.md, '## Section two') && hasLine(r.md, '## Wrapped heading'), 'anchor icons removed, wrapped heading unwrapped');
    assert.ok(hasLine(r.md, 'Revealed text') && hasLine(r.md, 'Hidden panel text') && !r.md.includes('Skip to content'), 'hidden content revealed, sr-only text dropped');
    assert.ok(r.md.includes('```python\ndef f():\n    "a | b"\n    return super()\n```'), 'highlight.js language kept, `super()` not rewritten');
    assert.ok(r.md.includes('\n```\nnot really a language\n```') && r.md.includes('\n```\n┌─────┐\n│ raw │\n└─────┘\n```') && r.md.includes('\n```\n你好，世界。\n```'), '"text" stays bare; bare <pre> always fenced, CJK punctuation included');
    assert.ok(hasLine(r.md, '(Embedded content: [www.youtube.com](https://www.youtube.com/watch?v=dQw4w9WgXcQ))') && hasLine(r.md, '(Embedded content: [www.youtube.com](https://www.youtube.com/watch?v=abc123))'), 'iframe → link to the watchable address (youtube.com and youtube-nocookie.com)');
    assert.ok(hasLine(r.md, '(Embedded content: [notes.example.org](https://notes.example.org/local/player))'), 'relative embed resolved against the final URL');
    assert.ok(hasLine(r.md, '-   Task [x]  done') && hasLine(r.md, '-   icon item'), 'task-list checkbox kept, icon svg dropped');
    assert.ok(hasLine(r.md, '| 1 |2 \\| 3 |'), 'a pipe inside a cell is escaped');
    assert.ok(hasLine(r.md, 'Real content whose class merely shares a word with "share"') && hasLine(r.md, 'Last paragraph'), 'content kept');
    for (const chrome of ['Share this post', 'Home', 'About', 'Related post title', 'About the author', 'Subscribe to the newsletter', 'A comment', '© Example Notes']) assert.ok(!bodyOf(r.md).includes(chrome), `chrome leaked: ${chrome}`);
    assert.ok(!hasLine(r.md, 'Notes') && !hasLine(r.md, 'Posted March 6, 2024 by Ada'), 'kicker and byline row are not the article');
    assert.equal(r.requests.length, 4, 'page + 3 images; the pixel and the data: URI are never fetched');
    assert.ok(r.requests.every((q) => q.headers.Referer === undefined), 'no Referer leaves the machine');
    assert.ok(r.html.startsWith('<!doctype html>\n<html lang="en">') && r.html.includes('来源：<b>Example Notes</b>'), 'saved html: page language and source label');
    assert.ok(!r.html.includes('visibility:hidden') && !/\shidden[\s>]/.test(r.html) && r.html.includes('Revealed text') && r.html.includes('Hidden panel text'), 'hidden content revealed in the saved html');
    assert.ok(r.html.includes('src="assets/img-001.png"') && !r.html.includes('src="https://cdn.example.org') && !r.html.includes('srcset'), 'images localised');
  }],
  ['a failed image keeps its remote URL; a WeChat page mirrored elsewhere is still WeChat', async () => {
    const r = await convert({ file: 'generic.html', url: 'https://notes.example.org/2024/03/05/hello', fail: (u) => u.includes('real.jpg'), args: ['--no-pdf'] });
    assert.equal(r.code, 0);
    assert.ok(hasLine(r.md, '<div align="center"><img src="https://cdn.example.org/real.jpg" alt=""></div>'), 'remote URL kept');
    assert.ok(r.log.some((l) => l.includes('image failed, keeping remote URL: https://cdn.example.org/real.jpg')), 'with a warning');
    assert.ok(r.log.some((l) => /^images : \d+\/\d+ downloaded \(1 kept as remote URL\)$/.test(l)));
    const w = await convert({ file: 'wechat/sample.html', url: 'https://mirror.example.org/article', args: ['--no-pdf'] });
    assert.equal(w.code, 0, w.log.join('\n'));
    assert.ok(!/^platform:/m.test(w.md) && w.md.includes('assets/formula-001.svg'), '#js_content decides, not the host');
    assert.equal(w.requests[0].headers.Referer, undefined, 'a non-WeChat host is fetched without the WeChat Referer');
  }],
  ['Simon Willison: entries that are neither <article> nor <main>, dated from the page header', async () => {
    const r = await convert({ file: 'simonwillison.html', url: 'https://simonwillison.net/2026/Nov/23/datasette-charts/', serve: { 'static.simonwillison.net': 'webp' }, args: ['--no-pdf'] });
    assert.equal(r.code, 0, r.log.join('\n'));
    for (const line of ['title: "Release: datasette-charts 0.1a0"', 'account: "Simon Willison’s Weblog"', 'author: "Simon Willison"', 'date: 2026-11-23', 'platform: "Simon Willison’s Weblog"']) assert.ok(hasLine(r.md, line), line);
    assert.ok(bodyOf(r.md).startsWith('\n# Release: datasette-charts 0.1a0\n\n[datasette-charts 0.1a0](https://github.com/datasette/datasette-charts/releases/tag/0.1a0) — A charting plugin for Datasette'), 'title once; the entry keeps its link and description');
    for (const chrome of ['Follow me on', 'Posted 23rd November 2026', 'subscribe to my newsletter']) assert.ok(!r.md.includes(chrome), `chrome leaked: ${chrome}`);
    assert.ok(r.md.includes('<div align="center"><img src="assets/img-001.webp" alt="Screenshot of a Datasette table page'), 'image saved under its real type');
    const e = await convert({ file: 'simonwillison-entry.html', url: 'https://simonwillison.net/2026/Apr/2/lennys-podcast/', args: ['--no-pdf'] });
    assert.equal(e.code, 0, e.log.join('\n'));
    for (const line of ['title: "Highlights from my conversation about agentic engineering on Lenny’s Podcast"', 'author: "Simon Willison"', 'date: 2026-04-02']) assert.ok(hasLine(e.md, line), line);
    assert.ok(bodyOf(e.md).startsWith('\n# Highlights from my conversation about agentic engineering on Lenny’s Podcast\n\nI was a guest on Lenny Rachitsky’s podcast'), 'the in-body h2 title is not repeated');
    assert.ok(!e.md.includes('April 2026') && !e.md.includes('Posted'), 'date line and footer are metadata, not the article');
  }],
  ['LangChain: blog.langchain.com redirects to www.langchain.com; the site is still recognised and its header byline beats generic JSON-LD', async () => {
    const r = await convert({ file: 'langchain.html', url: 'https://blog.langchain.com/the-agent-lake', finalUrl: 'https://www.langchain.com/blog/the-agent-lake', args: ['--no-pdf'] });
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.deepEqual(
      r.md.split('\n---\n')[0].split('\n'),
      ['---', 'title: "The Agent Lake"', 'account: "LangChain Blog"', 'author: "Sam Crowder"', 'date: 2026-11-24', 'fetched: 2026-12-01', 'source: https://blog.langchain.com/the-agent-lake', 'platform: "LangChain Blog"'],
      'author and date from what the page shows, not from "LangChain Accounts" / 2026-11-25T01:30Z',
    );
    assert.ok(bodyOf(r.md).startsWith('\n# The Agent Lake\n\nThe trace of an agent'), 'title once');
    assert.ok(r.md.includes('[SmithDB](https://www.langchain.com/blog/introducing-smithdb)'), 'links absolute');
    for (const chrome of ['See what', 'Get a demo', 'Go back to blog', 'Arthur Stromquist', 'AUTHOR_NAME_EXCEPTIONS', 'min read']) assert.ok(!r.md.includes(chrome), `chrome leaked: ${chrome}`);
  }],
  // ------------------------------------------------- typeset formulas (html/pdf) ----
  // Non-WeChat formulas stay LaTeX in the markdown and are typeset into the html
  // (math-svg.mjs, MathJax in Node, inline SVG). The cases below run the real
  // renderer; the pdf step is stubbed as everywhere else.
  ['formulas: markdown byte-identical to the build before typesetting, and the html too wherever the page has no formula', async () => {
    // sha256 of what d5ad275 wrote for the same page: typesetting may change the
    // html only where a formula is, and never the markdown.
    for (const [file, url, md, html] of [
      ['lilianweng.html', 'https://lilianweng.github.io/posts/2026-07-04-harness/', '114d369567865aad', ''],
      ['generic.html', 'https://notes.example.org/2024/03/05/hello', '84b51753b7361397', ''],
      ['anthropic.html', 'https://www.anthropic.com/research/effective-context-engineering-for-ai-agents', 'b1af8942c91689fc', '7822af39b940b3e6'],
      ['openai.html', 'https://developers.openai.com/cookbook/examples/agents_sdk/context_personalization', '51f2d24a47b1c2db', 'da69b1b2b57a9ced'],
    ]) {
      const r = await convert({ file, url, pdf: true });
      assert.equal(r.code, 0, r.log.join('\n'));
      assert.equal(sha(r.md), md, `${file}: markdown drifted`);
      if (!html) continue;
      assert.equal(sha(r.html), html, `${file}: html of a page without formulas drifted`);
      assert.ok(!/wx-math-svg|wx-math-failed|Typeset formulas|formulas typeset/.test(r.html + r.log.join('\n')), `${file}: nothing typeset, nothing added`);
    }
  }],
  ["Lil' Log: the html shows every formula typeset as inline SVG; the markdown still carries the LaTeX", async () => {
    const r = await convert({ file: 'lilianweng.html', url: 'https://lilianweng.github.io/posts/2026-07-04-harness/', pdf: true });
    assert.equal(r.code, 0, r.log.join('\n'));
    const body = r.html.split('</header>')[1];
    assert.ok(body.includes('<p>An MCE skill <span class="wx-math-svg" data-tex="s \\in \\mathcal{S}"><svg aria-label="s \\in \\mathcal{S}"') && body.includes('</svg></span> defines a context function'), 'an inline formula sits in its sentence, the TeX kept in an attribute (and as the image\'s name)');
    assert.ok(body.includes('<div>\n<span class="wx-math-svg wx-math-display" data-tex="\\text{Inner: }c_s^*=\\arg\\max_{c_s}J_\\text{train}(c_s;s)\\quad\n\\text{Outer: }s^*=\\arg\\max_{s\\in\\mathcal{S}}J_\\text{val}(c_s^*)"><svg'), 'a display formula alone in its block');
    assert.equal((body.match(/<span class="wx-math-svg" data-tex="/g) || []).length, 4, '4 inline formulas');
    assert.equal((body.match(/<span class="wx-math-svg wx-math-display" data-tex="/g) || []).length, 1, '1 display formula');
    assert.equal((body.match(/<svg /g) || []).length, 5, 'one SVG per formula');
    assert.ok(!/@@MATH|\$|\\(mathcal|rho|arg|max|text)/.test(body.replace(/<svg [\s\S]*?<\/svg>/g, '').replace(/ data-tex="[^"]*"/g, '')), 'no LaTeX left as text');
    assert.ok(r.html.includes('.wx-math-svg svg { max-width: 100%; height: auto; }'), 'the stylesheet of typeset formulas');
    assert.ok(hasLine(r.log.join('\n'), 'math   : 5 formulas typeset in html/pdf'), 'summary line');
    assert.equal(r.rendered.length, 1, 'pdf step reached');
  }],
  ['generic page: formulas that came as markup and raw TeX are all typeset; the prices around them stay text', async () => {
    const r = await convert({ file: 'generic.html', url: 'https://notes.example.org/2024/03/05/hello', pdf: true });
    assert.equal(r.code, 0, r.log.join('\n'));
    const body = r.html.split('</header>')[1];
    const typeset = [...body.matchAll(/<span class="wx-math-svg[^"]*" data-tex="([^"]*)">/g)].map((m) => m[1]);
    assert.deepEqual(typeset, ['x_1 + x_2', 'a&lt;b', 'ni', '\\begin{aligned}\n    a &amp;= b \\\\\n    c &amp;= d\n    \\end{aligned}', 'E = mc^2', '\\sum_{i=1}^n i', 'x^2', 'y_3'], 'the 8 formulas of the page, in document order');
    assert.ok(body.includes('<p>Currency: costs $5 and $10, save $200 today. Math: <span class="wx-math-svg" data-tex="x_1 + x_2"><svg'), 'prices stay text; the formula between them is typeset');
    assert.ok(body.includes('<span class="wx-math-svg wx-math-display" data-tex="\\begin{aligned}'), 'a $$ block gets a block of its own');
    assert.ok(body.includes('Straddling math <span class="wx-math-svg" data-tex="ni"><svg'), 'a formula across inline elements');
    assert.ok(body.includes('and display</p><div><span class="wx-math-svg wx-math-display" data-tex="\\sum_{i=1}^n i"><svg') && body.includes('<div><span class="wx-math-svg wx-math-display" data-tex="y_3"><svg'), 'a display formula that came as markup (script, MathML) keeps its block');
    assert.ok(!body.includes('$$') && !body.includes('wx-math-display">'), 'formulas that came as markup (script, KaTeX, MathML) are typeset too');
    assert.ok(body.includes('Inline dollars that are prose $TIME_HOME, export $X') && body.includes('<code>super()</code> and <samp>x_1</samp> and $not_math_here'), 'prose dollars and code untouched');
    assert.ok(hasLine(r.log.join('\n'), 'math   : 8 formulas typeset in html/pdf'));
  }],
  ['literal dollars stay text — prices, a lone $, an escaped \\$, code, neighbouring table cells — while the formulas around them are typeset', async () => {
    const r = await convert({
      html: `<html lang="en"><head><meta property="og:title" content="Pricing notes"></head><body><article>
<p>Plans cost $9, $124.70 and $2,000 a month; pay $5-$10 or $5–$10. A lone $ sign, an escaped \\$ sign, and shell like $TIME_HOME, export $X are prose.</p>
<p>Each $x_i$ costs $a&lt;b$ when $n \\ge 2$; "costs $5 and $x^2$ today" keeps its price.</p>
<p>Run <code>echo $HOME</code>; <code>$x^2$</code> stays code, and so do <kbd>$</kbd> and <samp>$a_1$</samp>.</p>
<pre><code class="language-bash">total=$(($9 + $124.70)); echo "$$"</code></pre>
<table><tr><th>Plan</th><th>Fee</th></tr><tr><td>$3</td><td>$5</td><td>$2,000</td></tr></table>
<p>定义$9,其中$x$为变量。</p>
<p>Last paragraph, long enough to pass as an article body.</p>
</article></body></html>`,
      url: 'https://notes.example.org/2026/06/01/pricing',
      pdf: true,
    });
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.equal(sha(r.md), 'ceae4dd11a789767', 'markdown as before typesetting');
    for (const piece of [
      '<p>Plans cost $9, $124.70 and $2,000 a month; pay $5-$10 or $5–$10. A lone $ sign, an escaped \\$ sign, and shell like $TIME_HOME, export $X are prose.</p>',
      '"costs $5 and <span class="wx-math-svg" data-tex="x^2"><svg',
      '<code>$x^2$</code> stays code, and so do <kbd>$</kbd> and <samp>$a_1$</samp>',
      '<pre><code class="language-bash">total=$(($9 + $124.70)); echo "$$"</code></pre>',
      '<td>$3</td><td>$5</td><td>$2,000</td>',
      '定义$9,其中<span class="wx-math-svg" data-tex="x"><svg',
    ]) assert.ok(r.html.includes(piece), piece);
    assert.deepEqual([...r.html.matchAll(/data-tex="([^"]*)"/g)].map((m) => m[1]), ['x_i', 'a&lt;b', 'n \\ge 2', 'x^2', 'x'], 'exactly the formulas, in document order');
    assert.ok(hasLine(r.log.join('\n'), 'math   : 5 formulas typeset in html/pdf'));
  }],
  ['a formula MathJax rejects stays as LaTeX source, marked and listed; the conversion still succeeds', async () => {
    const r = await convert({
      html: `<html lang="en"><head><meta property="og:title" content="Broken math"></head><body><article>
<p>Good $x^2$, then a broken one $\\frac{1}{2$ and a link $\\href{https://example.com}{x}$ that is not carried over.</p>
<div>$$\\undefinedmacro + 1$$</div>
<p>Last paragraph, long enough to pass as an article body.</p>
</article></body></html>`,
      url: 'https://notes.example.org/2026/06/01/broken',
      pdf: true,
    });
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.equal(sha(r.md), 'e00a477f76de0d78', 'markdown as before typesetting: LaTeX kept');
    const body = r.html.split('</header>')[1];
    assert.ok(body.includes('<p>Good <span class="wx-math-svg" data-tex="x^2"><svg'), 'the good formula is typeset');
    assert.equal((body.match(/<svg /g) || []).length, 1, 'only that one');
    assert.ok(body.includes('<span class="wx-math wx-math-failed" data-tex="\\frac{1}{2" title="wx2md: not typeset, LaTeX source shown (Missing close brace)">$\\frac{1}{2$</span>'), 'inline: LaTeX source, marked, the reason on hover');
    assert.ok(body.includes('<span class="wx-math wx-math-failed" data-tex="\\href{https://example.com}{x}" title="wx2md: not typeset, LaTeX source shown (Undefined control sequence \\href)">$\\href{https://example.com}{x}$</span>'), 'a link inside a formula is not carried into the page');
    assert.ok(body.includes('<div><span class="wx-math wx-math-failed wx-math-display" data-tex="\\undefinedmacro + 1" title="wx2md: not typeset, LaTeX source shown (Undefined control sequence \\undefinedmacro)">$$ \\undefinedmacro + 1 $$</span></div>'), 'display: LaTeX source in a block of its own');
    assert.ok(!r.html.includes('<a href="https://example.com">{x}'), 'no link from TeX');
    assert.ok(hasLine(r.log.join('\n'), 'math   : 1 formula typeset in html/pdf, 3 shown as LaTeX source'), 'counted');
    for (const line of [
      '  ! formula not typeset, LaTeX source kept: \\frac{1}{2 (Missing close brace)',
      '  ! formula not typeset, LaTeX source kept: \\href{https://example.com}{x} (Undefined control sequence \\href)',
      '  ! formula not typeset, LaTeX source kept: \\undefinedmacro + 1 (Undefined control sequence \\undefinedmacro)',
    ]) assert.ok(hasLine(r.log.join('\n'), line), `listed in document order: ${line}`);
    assert.equal(r.rendered.length, 1, 'pdf step still reached');
  }],
  ['typeset html is self-contained: no script, stylesheet, web font or remote resource, and nothing is fetched for it', async () => {
    const url = 'https://lilianweng.github.io/posts/2026-07-04-harness/';
    const r = await convert({ file: 'lilianweng.html', url, pdf: true });
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.deepEqual(r.requests.map((q) => q.url), [url, 'https://lilianweng.github.io/posts/2026-07-04-harness/openai-agent-loop.png', 'https://lilianweng.github.io/posts/2026-07-04-harness/ace.png'], 'the page and its images: typesetting fetches nothing');
    assert.ok(!/<script|<link|@font-face|@import|url\(|<image\b/i.test(r.html), 'no script, stylesheet, font face, CSS url or image element');
    for (const [, ref] of r.html.matchAll(/\bsrc="([^"]*)"/g)) assert.ok(/^assets\//.test(ref), `the page loads local files only: ${ref}`);
    for (const [, ref] of r.html.matchAll(/<use [^>]*xlink:href="([^"]*)"/g)) assert.ok(ref.startsWith('#MJX-'), `glyphs are defined in the page itself: ${ref}`);
    assert.ok(r.html.includes('stroke="currentColor"') && r.html.includes('fill="currentColor"'), 'formulas follow the text colour');
  }],
  ['WeChat page with dollar signs: markdown and html exactly as before typesetting; the math pass never runs', async () => {
    const r = await convert({
      html: '<html><body><meta property="og:title" content="价格与公式"><div id="activity-name">价格与公式</div><div id="js_name">测试号</div><div id="js_content"><section><p>套餐 $9 起，另一档 $124.70；预算 $2,000。公式 $x^2$ 和 $$y$$ 原样保留，转义 \\$ 也一样， lone $ 也是。</p><p>运行 <code>echo $HOME</code>，单价 <code>$5</code>。</p><pre><code>price = $1 + $2  # $$x$$</code></pre></section></div></body></html>',
      url: 'https://mp.weixin.qq.com/s/DOLLARS',
      pdf: true,
    });
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.equal(
      undated(r.md).trimEnd(),
      [
        '---', 'title: "价格与公式"', 'account: "测试号"', 'fetched: X', 'source: https://mp.weixin.qq.com/s/DOLLARS', '---', '',
        '# 价格与公式', '',
        '套餐 $9 起，另一档 $124.70；预算 $2,000。公式 $x^2$ 和 $$y$$ 原样保留，转义 \\\\$ 也一样， lone $ 也是。', '',
        '运行 `echo $HOME`，单价 `$5`。', '',
        '```', 'price = $1 + $2  # $$x$$', '```',
      ].join('\n'),
      'markdown: every dollar sign kept as text',
    );
    assert.equal(sha(r.html), '908e9ff30d53a93d', 'html as before typesetting');
    assert.ok(r.html.includes('<p>套餐 $9 起，另一档 $124.70；预算 $2,000。公式 $x^2$ 和 $$y$$ 原样保留，转义 \\$ 也一样， lone $ 也是。</p>'), 'prices, $x^2$ and $$y$$ as text');
    assert.ok(!/<svg|wx-math|typeset/.test(r.html + r.log.join('\n')), 'the math pass did not run');
    assert.equal(r.assets.length, 0, 'no assets');
  }],
  ['typesetMath: a body without a formula comes back as the same string and the renderer is never loaded', async () => {
    for (const body of [
      '<p>Plans cost $9, $124.70 and $2,000; a lone $ and an escaped \\$ sign.</p>',
      '<p>Shell prose: $TIME_HOME, export $X</p>',
      '<p><code>$x^2$</code></p><pre>$$x$$</pre><p><kbd>$</kbd><samp>$a_1$</samp></p>',
      '<table><tr><td>$3</td><td>$5</td></tr></table>',
      '<p>No math at all, just <strong>text</strong> &amp; entities.</p>',
    ]) {
      const r = await typesetMath(body, { load: () => { throw new Error('the renderer must not be loaded'); } });
      assert.deepEqual(r, { html: body, css: '', rendered: 0, failed: [], error: '' }, body);
    }
  }],
  ['typesetMath: a display formula on a line of its own gets a block (the <br>s around it go); one in a sentence stays inline', async () => {
    const r = await typesetMath('<p>Before:<br>\n$$c = d$$\n<br>After the formula.</p><p>Then $$e = f$$ in a sentence.</p><p><img src="x.png"> $$g = h$$</p><li>$$k = l$$</li>');
    assert.deepEqual({ rendered: r.rendered, failed: r.failed.length, error: r.error }, { rendered: 4, failed: 0, error: '' });
    assert.equal(
      r.html.replace(/<svg [\s\S]*?<\/svg>/g, '<SVG>'),
      '<p>Before:\n<span class="wx-math-svg wx-math-display" data-tex="c = d"><SVG></span>\nAfter the formula.</p><p>Then <span class="wx-math-svg" data-tex="e = f"><SVG></span> in a sentence.</p><p><img src="x.png"> <span class="wx-math-svg" data-tex="g = h"><SVG></span></p><li><span class="wx-math-svg wx-math-display" data-tex="k = l"><SVG></span></li>',
      'block layout only where the formula has a line to itself',
    );
  }],
  ['typesetMath: without the renderer the body is returned untouched and the error is reported', async () => {
    const body = '<p>Value $x^2$ here.</p>';
    const r = await typesetMath(body, { load: async () => { throw new Error('Cannot find module'); } });
    assert.deepEqual(r, { html: body, css: '', rendered: 0, failed: [], error: 'Cannot find module' });
  }],
  ['date, folder and delimiter helpers', async () => {
    for (const [input, want] of [
      ['2026-09-22T02:39:53.000Z', '2026-09-22'], ['2025-09-29T00:00:00+00:00', '2025-09-29'], ['2026-07-04', '2026-07-04'],
      ['2026/11/17', '2026-11-17'], ['2026年9月10日', '2026-09-10'], ['Sep 29, 2025', '2025-09-29'], ['July 4, 2026', '2026-07-04'],
      ['29 September 2025', '2025-09-29'], ['2026-11-13北京本文字数：8020 字', '2026-11-13'], ['1752507143', '2025-07-14'], ['1752507143000', '2025-07-14'],
      ['', ''], ['yesterday', ''], ['2199-01-01', ''], ['2026-13-40', ''],
    ]) assert.equal(normaliseDate(input), want, `normaliseDate(${JSON.stringify(input)})`);
    for (const [host, want] of [
      ['tech.meituan.com', '美团技术团队'], ['juejin.cn', '掘金'], ['www.infoq.cn', 'InfoQ'],
      ['www.anthropic.com', '英文博客'], ['developers.openai.com', '英文博客'], ['lilianweng.github.io', '英文博客'], ['simonwillison.net', '英文博客'], ['blog.langchain.com', '英文博客'],
      ['example.org', '网页'], ['mp.weixin.qq.com', '网页'],
    ]) assert.equal(folderFor(host), want, `folderFor(${host})`);
    assert.equal(folderFor('www.langchain.com', 'blog.langchain.com'), '英文博客', 'a redirect away from the listed host still lands in 英文博客');
    assert.equal(folderFor('www.langchain.com', 'www.langchain.com', '/blog/x'), '英文博客');
    assert.equal(folderFor('www.langchain.com', 'www.langchain.com', '/pricing'), '网页', 'only the blog is a blog');
    assert.equal(matchSite('developers.openai.com')?.id, 'openai', 'subdomains match');
    assert.equal(matchSite('notopenai.com'), null, 'no substring matches');
    assert.equal(matchSite('www.langchain.com', '/')?.id ?? null, null, 'site entries with a path stay off the rest of the host');
    const spans = (run) => findMathSpans(run).map((s) => `${s.display ? '$$' : '$'}${s.tex}${s.display ? '$$' : '$'}`);
    assert.deepEqual(spans('costs $5 and $10, save $200'), [], 'prices are not math');
    assert.deepEqual(spans('$TIME_HOME, export $X'), [], 'no formula syntax and a real word');
    assert.deepEqual(spans('an $x_i$ and \\(a<b\\) then \\[c\\] $$d$$'), ['$x_i$', '$a<b$', '$$c$$', '$$d$$']);
    assert.deepEqual(spans('a \\$5 sign $x$'), ['$x$'], 'an escaped dollar is never a delimiter');
    assert.deepEqual(spans('across\nlines $x\ny$'), [], 'inline math does not cross a line break');
    // the scanner of the saved html: a single `$` pairs only with the next one, and prose is never math
    const tight = (run) => findStrictSpans(run).map((s) => `${s.display ? '$$' : '$'}${s.tex}${s.display ? '$$' : '$'}`);
    assert.deepEqual(tight('costs $5 and $10, save $200. Math: $x_1 + x_2$'), ['$x_1 + x_2$'], 'a price never swallows the formula behind it');
    assert.deepEqual(tight('定价$9,其中$x$为变量'), ['$x$'], 'CJK text that names no TeX command is not math');
    assert.deepEqual(tight('costs $9, $124.70 and $2,000; a lone $ and \\$5'), [], 'prices stay prose');
    assert.deepEqual(tight('$x_i$ and \\(a<b\\) then \\[c\\] $$d$$'), ['$x_i$', '$a<b$', '$$c$$', '$$d$$'], 'the other delimiters as before');
    assert.deepEqual(tight('$\\text{损失} = \\sum_i x_i$'), ['$\\text{损失} = \\sum_i x_i$'], 'CJK inside a TeX command is math');
    assert.deepEqual(tight('for all $i, j$ and $k$'), ['$i, j$', '$k$'], 'a list of variables is math, not prose');
  }],
];
// what follows the frontmatter (the markdown opens with `# <title>`)
const bodyOf = (md) => md.replace(/^---\n[\s\S]*?\n---\n/, '');

const { run } = await import('./wx2md.mjs'); // after WX2MD_OUT is set: the module reads it on import
const { normaliseDate, folderFor, matchSite } = await import('./sources.mjs');
const { findMathSpans, findStrictSpans } = await import('./math.mjs');
const { typesetMath } = await import('./math-svg.mjs'); // imports MathJax lazily, on the first formula
for (const [name, fn] of e2eCases) {
  try {
    await fn();
    console.log(`  ok   e2e: ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL e2e: ${name}: ${e.message.split('\n').slice(0, 6).join('\n       ')}`);
  }
}
rmSync(ROOT, { recursive: true, force: true });

// ---------------------------------------------------------- render-pdf.mjs ----
// The PDF of a saved markdown file: run() from render-pdf.mjs over files in
// a temp directory, with the PDF step stubbed as everywhere else — the
// stand-in keeps the html it is handed instead of printing it. The formulas
// go through the real MathJax. The sha256 fingerprints are of the html the
// script wrote before formulas were typeset (e9ea3c6): a file without a
// formula, and one whose renderer is missing, must give that same page.
import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PDFROOT = mkdtempSync(path.join(tmpdir(), 'wx2md-pdf-test-'));
CLEANUP.push(PDFROOT);
const { run: runPdf } = await import('./render-pdf.mjs');
const { liftMath, putBackMath, TOKEN } = await import('./md-math.mjs');
const { Marked } = await import('marked');
const SCRIPT = fileURLToPath(new URL('./render-pdf.mjs', import.meta.url));
const L = (...lines) => lines.join('\n');
const pdfFront = (title) => L('---', `title: "${title}"`, 'account: "Test Account"', 'author: "Ada Lovelace"', 'date: 2026-12-09', 'fetched: 2026-12-09', 'source: https://notes.example.org/post', 'platform: "Example Notes"', '---', '');
// 51 literal `$` and no formula: prices, escaped dollars, code of every kind, a tag, a link destination.
const NO_FORMULAS = L(
  '---', 'title: "No formulas here"', 'account: "Test Account"', 'author: "Ada Lovelace"', 'date: 2026-12-09', 'fetched: 2026-12-09',
  'source: https://notes.example.org/no-formulas', 'platform: "Example Notes"', '---', '',
  '# No formulas here', '',
  'Plans cost $9, $124.70 and $2,000 a month; pay $5-$10 or $5–$10. A lone $ sign, an escaped \\$ sign, and shell like $TIME_HOME, export $X are prose. An escaped pair \\$literal\\$ too.', '',
  '定价$9,其中"价格"为变量。', '',
  '## Code $ not math', '',
  'Inline `$x^2$` and ``a ` $y$`` stay code.', '',
  '```js', 'const a = "$z$"; // $$w$$', '```', '',
  '    indented $c$ block', '',
  'Text with <code>$d_1$</code>, <pre>$e$</pre> and <kbd>$f$</kbd> stays. A tag with a dollar: <span style="content:\'$g$\'" title="h $i$ j">k</span>, a [link](https://e.org/?q=$m$ "n $o$"), ![alt $p$](assets/a.png), <https://e.org/$q$> and https://e.org/$r$.', '',
  '## Lists and tables', '',
  '-   top *item* with **strong**', '    -   nested item', '        1.  deeper', '',
  '| Symbol | Value |', '| --- | --- |', '| a \\| b | `$y$` |', '',
  '> [!note] First kind', '> Body with $5 and `code`.', '>', '> -   item one', '> -   item two', '',
  '> [!warning] Second kind', '> Another body.', '',
  '<details>', '<summary>Summary</summary>', '', '-   inside details', '', '</details>', '',
  '<div style="border:1px solid #d0d7de;padding:10px 16px;">', '<span style="color:#57606a;">CARD</span>', '<p style="margin:4px 0 0;">Card text for $3.</p>', '</div>', '',
  '\\[1\\] Good, I. J. ["Speculations."](https://philpapers.org/rec/GOOSCT) *Advances in Computers*, 1965.',
);
// What a WeChat article comes out as: images, a caption, a table, task lists, code.
const WECHAT_MD = L(
  '---', 'title: "价格与任务"', 'account: "测试号"', 'date: 2025-07-14', 'fetched: 2026-12-01', 'source: https://mp.weixin.qq.com/s/TEST', '---', '',
  '# 价格与任务', '',
  '**加粗** 与 *斜体*，价格 $9 起，另一档 $124.70；预算 $2,000。转义 \\$ 也一样， lone $ 也是。', '',
  '<div align="center"><img src="assets/img-001.png" alt=""></div>', '',
  '<p align="center">图一：见 <a href="https://example.com/x">说明</a></p>', '',
  '| Group |Tool definitions |', '| --- | --- |', '| File system |\\- File discovery: `glob`, `grep`, `ls` \\- File read: `read` |', '| Shell |Run commands: `bash` |', '',
  '-   [x]  label wrapped task', '-   <strong>[PaperBench](https://arxiv.org/abs/2504.01848)</strong>: replicate 20 papers.', '    -   Each replication task is decomposed.', '',
  '1.  Initialize the archive.', '',
  '> 引用内容', '',
  '```python', 'def f():', '    "a | b"', '    return super()', '```', '',
  '<strong>1\\. Weak and fuzzy evaluators.</strong> Many claims have no fast verifier.', '',
  '\\[1\\] Good, I. J. 1965.',
);
// Formulas in a callout, a list, a table and details — and prices and code between them.
const WITH_FORMULAS = L(
  '---', 'title: "With formulas"', 'account: "Test Account"', 'author: "Ada Lovelace"', 'date: 2026-12-09', 'fetched: 2026-12-09',
  'source: https://notes.example.org/with-formulas', 'platform: "Example Notes"', '---', '',
  '# With formulas', '',
  'An MCE skill maps an input $x$ to a context $c = F_s(x;\\rho_s)$.', '',
  '> [!note] Key idea', '> The context function is $c_s^*=\\arg\\max_{c_s}J_\\text{train}(c_s;s)$ and the history is $\\mathcal{H}_{k-1} = \\{(s_i,c_i,J_i^\\text{train}, J_i^\\text{val})\\}_{i=1}^{k-1}$.', '>', '> -   static parts $\\rho_s$', '',
  '> [!warning] Prices are not math', '> Plans cost $5 and $10; code `$x^2$` stays.', '',
  '$$', '\\mathcal{T}=\\{\\texttt{Read},\\texttt{Write}\\}', '$$', '',
  '| Symbol | Meaning |', '| --- | --- |', '| $\\tau$ | the task |', '',
  '<details>', '<summary>Derivation</summary>', '', '1.  Start from $c_{k-1}^*$.', '', '</details>',
);

let pdfN = 0;
/**
 * One run of render-pdf.mjs over a markdown text, written to a temp folder.
 * Returns what it did: { code, log, html, pdfPath, mdSame, tempLeft }. The
 * PDF step is the stand-in; it keeps the html it was handed. `typeset` stands
 * in for MathJax, `noOut` omits the output path.
 */
async function pdfRun(md, { typeset, noOut = false } = {}) {
  const dir = path.join(PDFROOT, `case-${pdfN++}`);
  mkdirSync(dir);
  const mdPath = path.join(dir, 'article.md');
  const pdfPath = path.join(dir, 'article.pdf');
  writeFileSync(mdPath, md);
  const log = [];
  const kept = [];
  const code = await runPdf(noOut ? [mdPath] : [mdPath, pdfPath], {
    log: { log: (l) => log.push(String(l)), warn: (l) => log.push(String(l)), error: (l) => log.push(String(l)) },
    typeset,
    renderPdf: async (htmlPath, to) => { kept.push({ html: readFileSync(htmlPath, 'utf8'), pdfPath: to, htmlPath }); },
  });
  return {
    code, log, html: kept[0]?.html ?? '', pdfPath: kept[0]?.pdfPath, dir,
    mdSame: readFileSync(mdPath).equals(Buffer.from(md)), // the file is still there, byte for byte
    tempLeft: kept[0] ? existsSync(kept[0].htmlPath) : null,
  };
}
// The formulas of a page, in order: `tex`, `[] tex` for a display layout, `! …` for one left as LaTeX source.
const entity = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const formulas = (html) => [...html.matchAll(/<span class="(wx-math[^"]*)" data-tex="([^"]*)"/g)].map((m) => `${m[1].includes('wx-math-failed') ? '!' : ''}${m[1].includes('wx-math-display') ? '[] ' : ''}${entity(m[2])}`);
const EXACT = pdfFront('Exact') + L(
  'The best context is $c_s^*$; the history is $\\mathcal{H}_{k-1} = \\{(s_i,c_i,J_i^\\text{train}, J_i^\\text{val})\\}_{i=1}^{k-1}$; rollout feedback $\\mathcal{R}_k$; and $a<b$.', '',
  '$$', '\\text{Inner: }c_s^*=\\arg\\max_{c_s}J_\\text{train}(c_s;s)\\quad', '\\text{Outer: }s^*=\\arg\\max_{s\\in\\mathcal{S}}J_\\text{val}(c_s^*)', '$$', '',
  '$$', '\\begin{aligned}', '    a &= b \\\\', '    c &= d', '\\end{aligned}', '$$', '',
  'A quote mark in TeX: $\\texttt{`ls`}$ and $p_{s^*}$.',
);
const EXACT_TEX = [
  'c_s^*',
  '\\mathcal{H}_{k-1} = \\{(s_i,c_i,J_i^\\text{train}, J_i^\\text{val})\\}_{i=1}^{k-1}',
  '\\mathcal{R}_k',
  'a<b',
  '[] \\text{Inner: }c_s^*=\\arg\\max_{c_s}J_\\text{train}(c_s;s)\\quad\n\\text{Outer: }s^*=\\arg\\max_{s\\in\\mathcal{S}}J_\\text{val}(c_s^*)',
  '[] \\begin{aligned}\n    a &= b \\\\\n    c &= d\n\\end{aligned}',
  '\\texttt{`ls`}',
  'p_{s^*}',
];
const NO_RENDERER = async () => ({ html: '', css: '', rendered: 0, failed: [], error: 'Cannot find module' });

const { register } = await import('node:module'); // the stand-in for the browser module is loaded through it
const skipped = []; // what this Node cannot run
const pdfCases = [
  ['inline and display math in all four delimiter forms', async () => {
    const r = await pdfRun(pdfFront('Delimiters') + L(
      'Inline $a_1 + b_2$ and \\(c^3\\) in one line.', '',
      '$$', 'd = e', '$$', '',
      '\\[', 'f = g', '\\]', '',
      'Then $$h$$ inside a sentence, and', '',
      '\\[ i = j \\]',
    ));
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.deepEqual(formulas(r.html), ['a_1 + b_2', 'c^3', '[] d = e', '[] f = g', 'h', '[] i = j'], 'the six formulas, inline and display');
    assert.ok(r.html.includes('<p>Inline <span class="wx-math-svg" data-tex="a_1 + b_2"><svg') && r.html.includes('<span class="wx-math-svg" data-tex="c^3"><svg'), 'inline formulas sit in their sentence');
    for (const tex of ['d = e', 'f = g', 'i = j']) assert.ok(r.html.includes(`<div><span class="wx-math-svg wx-math-display" data-tex="${tex}"><svg`), `a block of its own: ${tex}`);
    assert.ok(r.html.includes('<p>Then <span class="wx-math-svg" data-tex="h"><svg') && r.html.includes('</svg></span> inside a sentence, and</p>'), '$$ inside a sentence is laid out inline');
    assert.equal((r.html.match(/<svg /g) || []).length, 6, 'one SVG per formula');
    assert.ok(hasLine(r.log.join('\n'), 'math   : 6 formulas typeset in pdf'));
  }],
  ['TeX that markdown would read as syntax arrives exactly as written', async () => {
    const r = await pdfRun(EXACT);
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.deepEqual(formulas(r.html), EXACT_TEX, 'asterisks, braces, underscores, backslashes, a backtick and < as the markdown has them');
    const text = r.html.split('</header>')[1].replace(/<svg [\s\S]*?<\/svg>/g, '').replace(/ (?:data-tex|aria-label)="[^"]*"/g, '');
    assert.ok(!/<em>|<\/em>|\$|\\\\[a-zA-Z]/.test(text), `no emphasis made of TeX, no LaTeX left as text: ${text.slice(0, 200)}`);
    assert.ok(hasLine(r.log.join('\n'), 'math   : 8 formulas typeset in pdf'));
  }],
  ['code is never math: a code span, a fenced block, an indented block, raw <code> and <pre>', async () => {
    const r = await pdfRun(NO_FORMULAS);
    assert.equal(r.code, 0, r.log.join('\n'));
    for (const piece of [
      '<code>$x^2$</code>', '<code>a ` $y$</code>',
      '<pre><code class="language-js">const a = &quot;$z$&quot;; // $$w$$\n</code></pre>',
      '<pre><code>indented $c$ block\n</code></pre>',
      '<code>$d_1$</code>', '<pre>$e$</pre>', '<kbd>$f$</kbd>',
      '<span style="content:\'$g$\'" title="h $i$ j">k</span>',
      '<a href="https://e.org/?q=$m$" title="n $o$">link</a>', '<img src="assets/a.png" alt="alt $p$">',
      '<a href="https://e.org/$q$">https://e.org/$q$</a>', '<a href="https://e.org/$r$">https://e.org/$r$</a>',
    ]) assert.ok(r.html.includes(piece), piece);
    assert.ok(!/wx-math|typeset/.test(r.html + r.log.join('\n')), 'the math pass found nothing to do');
  }],
  ['a formula is found in a callout, a list item, a table cell, a heading, <details> and an inline-style HTML card', async () => {
    const r = await pdfRun(pdfFront('Places') + L(
      '## Heading with $h_1$', '',
      '> [!note] Callout with $t_0$ in the title', '> Body line with $c_s^*$ and', '>', '> -   item $\\rho_s$', '> -   second item $F_s$', '',
      '> [!tip] Second kind', '> Tip body with $n_1$.', '',
      '-   top item $a$', '    -   nested item $b$', '        1.  deeper $c$', '',
      '| Symbol | Value |', '| --- | --- |', '| $\\tau$ | the task |', '| price $5 | $J_\\text{val}$ |', '',
      '<details>', '<summary>Summary text</summary>', '', '-   inside details $d_1$', '', '$$', 'e = f', '$$', '', '</details>', '',
      '<div style="border:1px solid #d0d7de;padding:10px 16px;">', '<p style="margin:4px 0 0;">Card text with $k_1$ and $s_k$.</p>', '</div>',
    ));
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.deepEqual(formulas(r.html), ['h_1', 't_0', 'c_s^*', '\\rho_s', 'F_s', 'n_1', 'a', 'b', 'c', '\\tau', 'J_\\text{val}', 'd_1', '[] e = f', 'k_1', 's_k'], 'in document order; the price in the next cell stays text');
    assert.ok(r.html.includes('<h2 id="Heading with $h_1$">Heading with <span class="wx-math-svg" data-tex="h_1"><svg'), 'the heading is named by its LaTeX');
    assert.ok(r.html.includes('<div class="callout-title" style="color:#0969da">Callout with <span class="wx-math-svg" data-tex="t_0"><svg'), 'in a callout title');
    assert.ok(r.html.includes('<div class="callout-title" style="color:#1a7f37">Second kind</div><p>Tip body with <span class="wx-math-svg" data-tex="n_1"><svg'), 'in the body of a second kind of callout');
    assert.ok(r.html.includes('<li>nested item <span class="wx-math-svg" data-tex="b"><svg'), 'in a nested list item');
    assert.ok(r.html.includes('<td><span class="wx-math-svg" data-tex="\\tau"><svg') && r.html.includes('<td>price $5</td>') && r.html.includes('<td><span class="wx-math-svg" data-tex="J_\\text{val}"><svg'), 'in table cells');
    assert.ok(r.html.includes('<li>inside details <span class="wx-math-svg" data-tex="d_1"><svg') && r.html.includes('<div><span class="wx-math-svg wx-math-display" data-tex="e = f"><svg'), 'inside <details>');
    assert.ok(r.html.includes('Card text with <span class="wx-math-svg" data-tex="k_1"><svg'), 'inside hand-written HTML');
    assert.ok(hasLine(r.log.join('\n'), 'math   : 15 formulas typeset in pdf'));
  }],
  ['a file whose only formulas are inside raw HTML has them typeset too', async () => {
    const r = await pdfRun(pdfFront('Card only') + L(
      'A paragraph with a price, $5.', '',
      '<div style="border:1px solid #d0d7de;padding:10px 16px;">', '<p style="margin:4px 0 0;">Card text with $k_1$ and \\(s_k\\).</p>', '</div>',
    ));
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.deepEqual(formulas(r.html), ['k_1', 's_k']);
    assert.ok(r.html.includes('A paragraph with a price, $5.'), 'the price of the markdown stays text');
    assert.ok(hasLine(r.log.join('\n'), 'math   : 2 formulas typeset in pdf'));
  }],
  ['raw HTML: a bracket escape is not display math there either', async () => {
    const r = await pdfRun(pdfFront('Regex') + L(
      '<div>', 'Use the pattern \\d+\\[a-z\\] and cite \\[1\\]; on display:', '\\[', 'x = y', '\\]', '</div>', '',
      'And $z$ after it.',
    ));
    assert.deepEqual(formulas(r.html), ['x = y', 'z']); // inside the block the formula shares its text with the rest: laid out inline
    assert.ok(r.html.includes('Use the pattern \\d+\\[a-z\\] and cite \\[1\\]; on display:'), 'the bracket escapes as written');
    assert.ok(!/[\u{e000}-\u{f8ff}]/u.test(r.html), 'no placeholder left in the page');
  }],
  ['a file without any formula is left to the old page even when a raw HTML block has a dollar in it', async () => {
    const md = pdfFront('Caption price') + L('<div align="center"><img src="assets/img-001.png" alt=""></div>', '', '<p align="center">图一：价格 $5 元</p>', '', 'And \\\\[f\\\\] stays.');
    const legacy = await pdfRun(md, { typeset: NO_RENDERER }); // no formula lifted: the renderer is never asked for
    const r = await pdfRun(md);
    assert.equal(r.html, legacy.html, 'the page is the one built without the formula pass');
    assert.ok(r.html.includes('<p align="center">图一：价格 $5 元</p>') && r.html.includes('And \\[f\\] stays.'), 'price and escaped brackets as text');
    assert.deepEqual(r.log, [`pdf    : ${r.pdfPath}`]);
  }],
  ['literal dollars stay text: prices, a lone $, an escaped \\$, shell prose, CJK next to a price', async () => {
    const r = await pdfRun(pdfFront('Dollars') + L(
      'Plans cost $9, $124.70 and $2,000 a month; pay $5-$10 or $5–$10. A lone $ sign, an escaped \\$ sign, and shell like $TIME_HOME, export $X are prose. An escaped pair \\$literal\\$ too.', '',
      '定价$9,其中$x$为变量。"costs $5 and $x^2$ today" keeps its price.', '',
      'Run <code>echo $HOME</code>; the pattern \\$y\\$ stays text.',
    ));
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.deepEqual(formulas(r.html), ['x', 'x^2'], 'only the two formulas');
    assert.ok(r.html.includes('<p>Plans cost $9, $124.70 and $2,000 a month; pay $5-$10 or $5–$10. A lone $ sign, an escaped $ sign, and shell like $TIME_HOME, export $X are prose. An escaped pair $literal$ too.</p>'), 'prices as text, the escaped dollars as dollars');
    assert.ok(r.html.includes('定价$9,其中<span class="wx-math-svg" data-tex="x"><svg') && r.html.includes('"costs $5 and <span class="wx-math-svg" data-tex="x^2"><svg'), 'the formulas between them');
    assert.ok(r.html.includes('<code>echo $HOME</code>; the pattern $y$ stays text.'), 'code, and dollars the markdown escaped, are never paired into TeX');
    const link = await pdfRun(pdfFront('Link') + L('See https://e.org/$x$ and <https://e.org/$w$>, then $y$.'));
    assert.deepEqual(formulas(link.html), ['y'], 'a dollar in an address is not TeX');
    assert.ok(link.html.includes('<a href="https://e.org/$x$">https://e.org/$x$</a> and <a href="https://e.org/$w$">https://e.org/$w$</a>, then <span class="wx-math-svg" data-tex="y"><svg'), 'the links come out as they were written');
    assert.ok(!/[\u{e000}-\u{f8ff}]/u.test(r.html), 'no placeholder left in the page');
    assert.ok(hasLine(r.log.join('\n'), 'math   : 2 formulas typeset in pdf'));
  }],
  ['a formula MathJax rejects keeps its LaTeX source, unmangled and marked; it is counted and listed, and the exit code stays 0', async () => {
    const r = await pdfRun(pdfFront('Broken math') + L(
      'Good $x^2$, then a broken one $\\frac{1}{2$ and a link $\\href{https://example.com}{x}$ that is not carried over.', '',
      '$$', '\\undefinedmacro + 1', '$$', '',
      'Last paragraph.',
    ));
    assert.equal(r.code, 0, r.log.join('\n'));
    assert.ok(r.html.includes('<p>Good <span class="wx-math-svg" data-tex="x^2"><svg'), 'the good formula is typeset');
    assert.equal((r.html.match(/<svg /g) || []).length, 1, 'only that one');
    for (const piece of [
      '<span class="wx-math wx-math-failed" data-tex="\\frac{1}{2" title="wx2md: not typeset, LaTeX source shown (Missing close brace)">$\\frac{1}{2$</span>',
      '<span class="wx-math wx-math-failed" data-tex="\\href{https://example.com}{x}" title="wx2md: not typeset, LaTeX source shown (Undefined control sequence \\href)">$\\href{https://example.com}{x}$</span>',
      '<div><span class="wx-math wx-math-failed wx-math-display" data-tex="\\undefinedmacro + 1" title="wx2md: not typeset, LaTeX source shown (Undefined control sequence \\undefinedmacro)">$$ \\undefinedmacro + 1 $$</span></div>',
    ]) assert.ok(r.html.includes(piece), piece);
    assert.ok(!r.html.includes('<a href="https://example.com">{x}'), 'no link from TeX');
    assert.ok(r.html.includes('.wx-math-failed { background: #fff1f0; }') && r.html.includes('.wx-math-display { display: block; text-align: center; margin: 1em 0; overflow-x: auto; }'), 'the stylesheet of a page with formulas');
    assert.ok(hasLine(r.log.join('\n'), 'math   : 1 formula typeset in pdf, 3 shown as LaTeX source'), 'counted');
    for (const line of [
      '  ! formula not typeset, LaTeX source kept: \\frac{1}{2 (Missing close brace)',
      '  ! formula not typeset, LaTeX source kept: \\href{https://example.com}{x} (Undefined control sequence \\href)',
      '  ! formula not typeset, LaTeX source kept: \\undefinedmacro + 1 (Undefined control sequence \\undefinedmacro)',
    ]) assert.ok(hasLine(r.log.join('\n'), line), `listed: ${line}`);
    assert.equal(r.log.at(-1), `pdf    : ${r.pdfPath}`, 'the pdf line still comes last');
  }],
  ['without the renderer the page is the one from before formulas were typeset, plus one warning line', async () => {
    const r = await pdfRun(WITH_FORMULAS, { typeset: NO_RENDERER });
    assert.equal(r.code, 0);
    assert.equal(sha(r.html), '327eec6d5ec91285', 'the page of LaTeX source as the script wrote it on e9ea3c6');
    assert.ok(!/wx-math|Typeset formulas|[\u{e000}-\u{f8ff}]/u.test(r.html), 'nothing of the formulas in it');
    assert.deepEqual(r.log, ['  ! formulas not typeset, LaTeX shown as before typesetting: Cannot find module', `pdf    : ${r.pdfPath}`]);
  }],
  ['a markdown file without formulas gives the html of the build before, byte for byte', async () => {
    for (const [md, want, label] of [[NO_FORMULAS, '98908fc9c6afb839', '51 dollars of prose and code'], [WECHAT_MD, '7231dc8445203bec', 'a WeChat article']]) {
      const r = await pdfRun(md);
      assert.equal(r.code, 0, r.log.join('\n'));
      assert.equal(sha(r.html), want, label);
      assert.deepEqual(r.log, [`pdf    : ${r.pdfPath}`], 'the output lines as before');
    }
  }],
  ['escaped brackets are not display math: a reference list stays a reference list', async () => {
    const r = await pdfRun(pdfFront('References') + L(
      '\\[1\\] Good, I. J. "Speculations." 1965.', '',
      'The \\[global\\] option, array\\[0\\], and \\\\[f\\\\] with an escaped backslash.', '',
      '\\[ E = mc^2 \\]', '',
      'thus', '\\[', '  x = y', '\\]', 'holds',
    ));
    assert.deepEqual(formulas(r.html), ['[] E = mc^2', 'x = y'], 'only the two display blocks');
    assert.ok(r.html.includes('<p>[1] Good, I. J. "Speculations." 1965.</p>') && r.html.includes('<p>The [global] option, array[0], and \\[f\\] with an escaped backslash.</p>'), 'the escaped brackets as brackets');
    assert.ok(r.html.includes('<p>thus\n<span class="wx-math-svg" data-tex="x = y"><svg') && r.html.includes('</svg></span>\nholds</p>'), 'a \\[ … \\] block inside a paragraph stays inline');
  }],
  ['the markdown file is not touched, the temporary html is removed, and without an output path the pdf lands next to the md', async () => {
    for (const md of [WITH_FORMULAS, WECHAT_MD]) {
      const r = await pdfRun(md, { noOut: true });
      assert.equal(r.code, 0, r.log.join('\n'));
      assert.equal(r.pdfPath, path.join(r.dir, 'article.pdf'), 'the pdf that sits next to the md');
      assert.ok(r.mdSame, 'the md file is byte-identical after the run');
      assert.equal(r.tempLeft, false, 'no .render.html left behind');
    }
  }],
  ['the generated html is self-contained: no script, stylesheet, web font or remote resource', async () => {
    const r = await pdfRun(EXACT);
    assert.ok(!/<script|<link|@font-face|@import|url\(|<image\b/i.test(r.html), 'nothing to load');
    for (const [, ref] of r.html.matchAll(/\bsrc="([^"]*)"/g)) assert.ok(/^assets\//.test(ref), `the page loads local files only: ${ref}`);
    for (const [, ref] of r.html.matchAll(/<use [^>]*xlink:href="([^"]*)"/g)) assert.ok(ref.startsWith('#MJX-'), `glyphs are defined in the page itself: ${ref}`);
    assert.ok(r.html.includes('stroke="currentColor"') && r.html.includes('fill="currentColor"'), 'formulas follow the text colour');
    assert.equal((r.html.match(/<svg /g) || []).length, 8, 'one SVG per formula');
  }],
  ['the CLI: exit 1 without an argument or without frontmatter, exit 0 and the pdf line otherwise', async () => {
    const dir = path.join(PDFROOT, 'cli');
    mkdirSync(dir);
    const mdPath = path.join(dir, 'article.md');
    const pdfPath = path.join(dir, 'article.pdf');
    const run = (args, stub) => spawnSync(process.execPath, [...(stub ? ['--import', stub] : []), SCRIPT, ...args], { encoding: 'utf8' });
    const usage = run([]);
    assert.equal(usage.status, 1, usage.stderr);
    assert.equal(usage.stderr.trim(), 'usage: node render-pdf.mjs <article.md> [out.pdf]');
    writeFileSync(mdPath, '# no frontmatter\n');
    const bare = run([mdPath, pdfPath]);
    assert.equal(bare.status, 1, bare.stderr);
    assert.equal(bare.stderr.trim(), 'no frontmatter found');
    assert.ok(!existsSync(pdfPath), 'nothing written');
    // the run that gets to the PDF step would need Chrome: a stand-in takes the place of that module
    if (typeof register !== 'function') { skipped.push('the exit-0 run of the CLI (its stand-in needs module.register: Node 18.19 / 20.6)'); return; }
    const files = {
      'puppeteer.mjs': 'export default { launch: async () => ({ newPage: async () => ({ goto: async () => {}, evaluate: async () => {}, pdf: async () => {} }), close: async () => {} }) };\n',
      'hooks.mjs': 'export async function resolve(specifier, context, next) { return specifier === \'puppeteer\' ? { url: new URL("./puppeteer.mjs", import.meta.url).href, shortCircuit: true } : next(specifier, context); }\n',
      'register.mjs': 'import { register } from \'node:module\';\nregister(\'./hooks.mjs\', import.meta.url);\n',
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
    writeFileSync(mdPath, WITH_FORMULAS);
    const ok = run([mdPath, pdfPath], path.join(dir, 'register.mjs'));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, `math   : 8 formulas typeset in pdf\npdf    : ${pdfPath}\n`);
    assert.equal(readFileSync(mdPath, 'utf8'), WITH_FORMULAS, 'the md file is byte-identical after the run');
    assert.ok(!existsSync(pdfPath.replace(/\.pdf$/, '.render.html')), 'no .render.html left behind');
  }],
  ['liftMath: what it takes out of markdown, and what it leaves alone', async () => {
    const lex = (md) => new Marked().lexer(md);
    const take = (md) => liftMath(md, lex).store.map((f) => `${f.display ? '[] ' : ''}${f.tex}`);
    for (const [md, want] of [
      ['-   item $a$\n    -   nested $b$', ['a', 'b']],
      ['> [!note] Title\n> body $x$\n>\n> -   item $y$', ['x', 'y']],
      ['> $$\n> a\n> $$\n>\n> tail $y$', ['[] \na\n', 'y']],
      ['-   a $x$\n\n    ```\n    $code$\n    ```\n\n        indented $c$\n\n    after $y$', ['x', 'y']],
      ['- [x] done $a$\n  - [ ] open $b$\n    1.  deeper $c$', ['a', 'b', 'c']],
      ['-\titem $a$\n\t- tabbed $b$', ['a', 'b']],
      ['-\titem\n\t- nested $x$\n\t\t- deeper $y$', ['x', 'y']], // the indentation Obsidian writes
      ['-\titem\n\n\t$$\n\ta = b\n\t$$', ['[] \n   a = b\n   ']], // the lexer's spaces for the tabs
      ['| a | b |\n| --- | --- |\n| $x$ \\| c | d $y$ |', ['x', 'y']],
      ["`$a$`, <code>$b$</code>, <pre>$c$</pre> and <kbd>$d$</kbd>, then $e$", ['e']],
      ['[label $a$](https://e.org/?q=$b$ "t $c$"), ![alt $d$](x.png), then $e$', ['a', 'e']],
      ['$\\href{https://example.com}{x}$ and https://e.org/$y$ then $z$', ['\\href{https://example.com}{x}', 'z']],
      ['see https://e.org/$x$ and $y$', ['y']],
      ['<https://e.org/$q$> and $x$', ['x']],
      ['an escaped \\$y\\$ pair, \\$5 and a \\\\[f\\\\] bracket', []],
      ['costs $5 and $10, save $200. Math: $x_1 + x_2$', ['x_1 + x_2']],
      ['定价$9,其中$x$为变量', ['x']],
      ['$a*b*c$ and $x<em>i</em>$', ['a*b*c', 'x<em>i</em>']],
      ['a $x$ and \\(y\\)', ['x', 'y']],
      ['[1] plain, \\[1\\] escaped and \\[x\\] stay text', []],
      ['text \\[ a \\]', []],
      ['\\[ a \\]', ['[]  a ']],
      ['-   \\[ a \\]', ['[]  a ']],
      ['2*3 $a*b$ and _foo $c_d$', ['a*b', 'c_d']],
    ]) assert.deepEqual(take(md), want, JSON.stringify(md));
    const crlf = liftMath('a $x$\r\n\r\nb \\(y\\)\r\n', lex);
    assert.deepEqual(crlf.store, [{ tex: 'x', display: false }, { tex: 'y', display: false }]);
    assert.equal(crlf.text, 'a @@MATH0@@\n\nb @@MATH1@@\n', 'line endings as the parser sees them');
    const quoted = liftMath('the token @@MATH0@@ and $x$', lex);
    assert.equal(quoted.text, 'the token @@MATH0@@ and @@MATHx0@@', 'an article that quotes a token keeps it');
    assert.equal(TOKEN, '@@MATH'); // the token math.mjs uses
    const plain = 'no formula, a $5 price and \\(no closing';
    assert.equal(liftMath(plain, lex).text, plain, 'nothing found: the very text comes back');
    assert.equal(
      putBackMath('<p>@@MATH1@@</p><p>a @@MATH0@@ b</p><h2 id="d @@MATH2@@">d @@MATH2@@</h2>', { store: [{ tex: 'x<y', display: false }, { tex: 'd = e', display: true }, { tex: 'c', display: true }] }),
      '<div class="wx-math-display">$$ d = e $$</div><p>a <span class="wx-math">$x&lt;y$</span> b</p><h2 id="d $$ c $$">d $$ c $$</h2>',
      'putBackMath: a block for a display formula alone in a paragraph, a span inline, raw $$ for the rest',
    );
  }],
];
for (const [name, fn] of pdfCases) {
  try {
    await fn();
    console.log(`  ok   pdf: ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL pdf: ${name}: ${e.message.split('\n').slice(0, 6).join('\n       ')}`);
  }
}
for (const what of skipped) console.log(`  skip pdf: ${what}`);
rmSync(PDFROOT, { recursive: true, force: true });

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
