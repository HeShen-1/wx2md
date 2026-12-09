# wx2md

微信公众号 / 美团技术博客 / 掘金 / InfoQ / 英文技术博客文章 → 干净 Markdown(图片本地化)+ 原文 HTML/PDF,一条命令。

## 安装

需要 Node.js ≥ 18。

```bash
git clone https://github.com/HeShen-1/wx2md.git
cd wx2md
npm install
```

puppeteer 会把 Chrome 装到 `~/.cache/puppeteer`(免 sudo);官方 CDN 慢时可换镜像:

```bash
PUPPETEER_DOWNLOAD_BASE_URL=https://cdn.npmmirror.com/binaries/chrome-for-testing npm install
```

## 用法

```bash
node wx2md.mjs <文章URL> [--out <输出目录>] [--no-pdf]
```

同一个命令,五类来源都能存:

```bash
node wx2md.mjs 'https://mp.weixin.qq.com/s/xxxxxxxx' --out ./articles
node wx2md.mjs 'https://tech.meituan.com/2026/11/17/Agent-Evaluation-White-Paper-02.html' --out ./articles
node wx2md.mjs 'https://juejin.cn/post/7687893483974721587' --out ./articles
node wx2md.mjs 'https://www.infoq.cn/article/e0aglHW78pZuik3CWqdo' --out ./articles
node wx2md.mjs 'https://www.anthropic.com/research/effective-context-engineering-for-ai-agents' --out ./articles
```

### 支持的来源

页面里有 `#js_content` 就走原来的微信管线,行为和产物与以前完全一致;否则走通用文章管线(`sources.mjs`)。站点按域名识别(请求的域名和跳转后的最终域名,任一命中即可):先查站点表,查不到用通用兜底。

| 来源 | 正文容器 | 标题 / 作者 / 日期 | `platform` 与默认目录 |
| --- | --- | --- | --- |
| 微信公众号 `mp.weixin.qq.com` | `#js_content` | 原逻辑不变 | 没有 `platform`;`AI文章/微信公众号` |
| 美团技术博客 `tech.meituan.com` | `.vp-page-content`(去掉文章头:封面/标题/部门/日期/标签) | `<h1>` / 页头部门名 / 页头日期,其次 URL 里的 `/YYYY/MM/DD/` | 美团技术团队;`AI文章/美团技术团队` |
| 掘金 `juejin.cn/post/…` | `article .markdown-body` | JSON-LD / 发文用户 / JSON-LD `datePublished` | 掘金;`AI文章/掘金` |
| InfoQ `www.infoq.cn/article/…` | `article .ProseMirror` | `og:title` / 页头署名行 / 页头日期 | InfoQ;`AI文章/InfoQ` |
| Anthropic、OpenAI 开发者文档、Lil' Log | 站点表里的选择器(`article` / `.post-content`) | `og:title`、JSON-LD、页头 Team/作者、`article:published_time` | Anthropic / OpenAI / Lil' Log;`AI文章/英文博客` |
| Simon Willison 的 weblog、LangChain 博客 | `.entryPage` / `.blog-post-content`(页面没有 `<article>`/`<main>`,或正文被目录、推广块包着;`blog.langchain.com/<slug>` 现在跳转到 `www.langchain.com/blog/<slug>`,按跳转后的地址加路径识别) | `og:title` / 页头作者 / 页头日期 | `og:site_name` / LangChain Blog;`AI文章/英文博客` |
| 其他服务端渲染的文章页 | `article` → `[itemprop="articleBody"]` → `main`,取第一个有正文的 | `og:title` → JSON-LD headline → 第一个 `<h1>`;作者、日期依次查 JSON-LD、meta、页头、`<time>`、URL 路径 | 站点名(`og:site_name`,其次域名);`AI文章/英文博客`(anthropic.com、openai.com、lilianweng.github.io、simonwillison.net、blog.langchain.com 及其子域)或 `AI文章/网页` |

元数据只搬页面上有的:查不到的作者、日期留空,不编。日期统一成 `YYYY-MM-DD`。两条例外,都只针对站点表里配了页头选择器的站点:页头署名优先于 JSON-LD(有的站把作者写成一个通用账号,如 `LangChain Accounts`);页头日期与 JSON-LD 的日期只差一天时取页头日期(JSON-LD 是 UTC 时间,可能落到后一天)。

### 已增强文章刷新 PDF

md 经手工视觉增强(callout / 内联 CSS 卡片 / details)后,**不能用 wx2md.mjs 重跑**(会覆盖 md)。用 `render-pdf.mjs` 直接从现有 md 重出 PDF:

```bash
node render-pdf.mjs '<文章目录>/<标题>.md' [out.pdf]
```

不给 `out.pdf` 时覆盖 md 旁边的同名 PDF;md 文件本身不会被改写。frontmatter 提供 title/account/author/date/source/fetched;非微信文章带 `platform` 时页头显示"来源"而不是"公众号"。Obsidian callout 转成带色条的 div,`<details>` 打印前强制展开。

md 里的 LaTeX 公式(`$…$`、`$$…$$`、`\(…\)`、`\[…\]`)在 PDF 里排成 SVG,与非微信文章的 HTML/PDF 相同(`math-svg.mjs`)。公式先换出 md、再过 marked(`md-math.mjs`),所以 `c_s^*`、`\{` 这类会被 markdown 读坏的 TeX 原样到达渲染器;callout、列表、表格、标题、`<details>` 和手写 HTML 里的公式都能找到,代码里的 `$` 与价格不是公式。md 里的 `\[1\]` 是字面方括号的转义(如文末参考文献),不算公式。排不了的公式留 LaTeX 源码并逐条列出,汇总多一行 `math   : N formulas typeset in pdf`;没有公式的 md 出的 PDF 与以前相同。

参数:

| 参数 | 说明 |
| --- | --- |
| `--out <dir>` | 输出根目录。不给时:微信文章进默认本机 Obsidian 目录 `AI文章/微信公众号`,其他来源进它的**同级目录** `AI文章/<platform>/`(三家中文站各一个目录,英文站合用 `英文博客`,其余 `网页`),对应 `AI文章/X`、`AI文章/GitHub` 的分法。默认根目录在源码里(`DEFAULT_OUT_ROOT`),可用 env `WX2MD_OUT` 覆盖 |
| `--no-pdf` | 只出 md + html + 图片,不出 PDF |

退出码:`0` 成功,`1` 用法错误或抓取失败,`2` 页面里找不到正文(此时不写任何文件)。

## 输出结构

```
<out>/<标题>/<标题>.md     # 干净 md,笔记用;frontmatter 带标题/公众号/日期/原文链接
<out>/<标题>/<标题>.html   # 原文配色渲染(品牌色/色块卡片/引用框),浏览器即读
<out>/<标题>/<标题>.pdf    # 从 html 渲染,A4,带页码,样式同 html
<out>/<标题>/assets/       # 全部图片,md 与 html 共用
```

md 是干净的文本源(纯 markdown,不携带样式);HTML/PDF 不由 md 渲染,而是直接采用转换前的原文 DOM,原文配色与卡片布局得以保留。三路产物文字内容一致。

frontmatter 的键和顺序(全部来源一致):

```yaml
---
title: "…"
account: "…"       # 发布方:公众号名 / 美团技术团队 / 掘金发文用户 / InfoQ / Anthropic …
author: "…"        # 署名作者或团队,与 account 相同或没有时不写
date: YYYY-MM-DD   # 页面上没有就不写
fetched: 2026-12-01
source: https://…
platform: "掘金"   # 仅非微信文章有,固定是最后一个键
---
```

微信文章的 frontmatter 与以前逐字相同(没有 `platform`)。正文以 `# <标题>` 开头,页面上重复的标题 `<h1>` 会被去掉。

## 代码结构

| 文件 | 作用 |
| --- | --- |
| `wx2md.mjs` | 整条管线和 CLI。`run()` 可被 import(`test.mjs` 用桩替代网络与 PDF 渲染来驱动它),只有直接执行时才当命令行用 |
| `sources.mjs` | 非微信来源:站点表、正文提取、去页面杂物、元数据、链接/图片/代码归一化 |
| `math.mjs` | 公式保成 LaTeX:`<script type="math/tex">`、KaTeX、带 TeX 源的 MathML,以及正文里的裸 TeX。裸 TeX 有两个扫描器:md 用 `findMathSpans()`,HTML 排版用更严的 `findStrictSpans()` |
| `math-svg.mjs` | 非微信文章的 HTML/PDF 公式排版:在 Node 里用 MathJax 把 LaTeX 排成内联 SVG(字形轮廓,看页面和打印都不需要字体、样式表或脚本),不联网,不新增文件 |
| `code-blocks.mjs` / `code-lang.mjs` | 代码块归一化(微信修补 / 其他来源逐字保留)、围栏语言推断 |
| `render-pdf.mjs` | 从已有的 md 重出 PDF,公式排版。`renderHtml()` 和 `run()` 可被 import(`test.mjs` 用桩替代 PDF 渲染来驱动),只有直接执行时才当命令行用 |
| `md-math.mjs` | 已有 md 出 PDF 时的公式:借 marked 自己的 lexer 分清正文与代码、标签、链接地址,把公式换成占位符后再交给 marked,TeX 原文不动;代码里的 `$`、价格、转义的 `\[1\]` 不当公式 |
| `test.mjs` + `fixtures/` | 测试:`fixtures/` 是裁剪过的真实页面(只留结构和短摘录,图片地址保留但不下载) |

## 已知限制

微信公众号:

- 只处理免登录可见的文章(绝大多数公众号正文);需验证/付费的拿不到 `#js_content` 会直接报错。
- 微信视频嵌入(`mpvoice`/`mpvideo`)不转,正文保留文字部分。
- `var author` 常被微信填成公众号名,与公众号名相同时不写 author 字段。
- 防盗链图片下载失败时回退为保留远程 URL 并打警告,不会中断。

其他来源:

- 只读服务端返回的 HTML(plain fetch,不执行 JS)。需要登录、人机验证或靠 JS 才出正文的页面拿不到正文,报错退出(退出码 2),不写任何文件。
- 暂不支持的站点(2026-12-01 实测):知乎专栏 `zhuanlan.zhihu.com`(plain fetch 返回 403,headless Chrome 被重定向到"安全验证"页)、Hugging Face `huggingface.co`(连接被重置)、腾讯云开发者社区 `cloud.tencent.com/developer`(没有稳定的正文容器)。
- HTML/PDF 是"文章 DOM + 兜底样式":不保存站点自己的样式表,版式统一(标题、代码块、表格、引用、居中图片可读),不是原站的样子;页面上靠 JS 才显示的内容(淡入、折叠面板)直接展开。
- 公式在 md 里是 LaTeX(Obsidian 可渲染)。非微信文章的 HTML/PDF 用 MathJax 在 Node 里把它们排成内联 SVG(`math-svg.mjs`):离线、自包含 —— 打开 HTML、打印 PDF 都不加载字体、样式表或脚本,输出目录也不多出文件。渲染器排不了的公式原样显示 LaTeX 源码(浅红底标记),并在汇总里逐条列出(`! formula not typeset…`),不影响退出码。只有 MathML、没有任何 TeX 源的公式不转 LaTeX,也就不排版(由浏览器自己渲染)。
- 公式排版的边界:用到 `\href`、`\url`、`\class`、`\style`、`\includegraphics`、`\require` 的公式不排(这些宏能把链接、样式或外部资源带进保存的页面),按"排不了"处理;比版心还宽的行间公式整体缩小到页宽,不折行(MathJax 3 没有自动折行);`$5 and $10` 这类价格、`<code>`/`<pre>` 里的 `$` 永远不当公式,中文与价格紧挨着 `$x$` 写时也只排 `$x$`。依赖的 `mathjax-full@3` 在 npm 上标为 deprecated(官方转向 v4 的 `@mathjax/src`):选 3 是因为同步 API、安装体积约为 v4 的一半、对页面上不规范的 TeX 更宽容;换渲染器只动 `math-svg.mjs` 一个函数。
- 去杂物靠结构(标签、`role`、class 词元),站点改版后可能漏掉新的推广块。保护措施:占正文文字一半以上的节点不删,按 class 删只删小块,宁可多留也不误删正文。
- InfoQ 文末的"会议推荐/活动推荐/课程推荐/直播推荐/专题推荐"推广块会裁掉,但只裁短尾(最多 6 个块、800 字以内);作者自己写的长推荐文字保留。
- 站点首页(路径就是 `/`)不会当成文章保存:通用兜底在首页上能找到大段文字,但那是一列文章,报错退出。
- 默认输出根目录是本机路径(`DEFAULT_OUT_ROOT`),换机器请用 `--out` 或 `WX2MD_OUT`。

## 标签映射(通用能力)

输入是微信生态实际出现的 HTML 标签全集(基于多篇真实文章盘点,腾讯/美团两种排版风格),逐类映射:

| 输入 | 输出 | 方式 |
| --- | --- | --- |
| `img[data-src]` | `![](assets/…)`(下载) | turndown 规则 |
| inline `<svg>`(MathJax 公式) | `![](assets/formula-NNN.svg)` | 预处理序列化 |
| `<embed data-type="svg+xml">`(远程公式) | `![](assets/…svg)`(下载) | 预处理转 img |
| `figcaption` / 启发式图名 | `<p align="center">…</p>` | turndown 规则 |
| `th/td`(内容包块级元素) | 压平单行的 GFM 表格 | turndown 规则 |
| 源码里无 `<tr>` 的空 `<table></table>` | 不输出(表内非行的文字按普通段落保留) | turndown 规则(gfm 的 table 规则和 keep 过滤器都直接读 `rows[0]`,空表抛 TypeError 使整篇中断;后加的规则先匹配,绕开 gfm 过滤器) |
| `sup/sub/u/mark/kbd` | 保留 HTML 内联标签 | turndown 规则(去 md 转义) |
| `s/strike/del` | `~~删除线~~` | turndown 规则 + gfm |
| `mpvoice/mpvideo/mpaudio/video/audio` | `（此段为X，[原文查看](…)）` 占位 | 预处理(空元素会被 turndown blank 规则吞掉) |
| `section[data-role="hr"]` | `---` | 预处理(同上) |
| `mp-common-profile/mpprofile/mp-style-type/iframe` | 移除 | turndown remove |
| 标题/列表/引用/代码/表格/链接/粗斜体 | 原生 md 语法 | turndown + gfm(`emDelimiter:'*'`,中文安全) |
| `pre` 含多个 `<code>`(微信 code-snippet) | 合并为单个 `<code>`,行间补 `\n` | 预处理(gfm 的 fencedCodeBlock 只读 firstChild,不合并则第 2 行起全部丢失;同时删 `code-snippet__line-index` 行号列表、空 `<code>` 过滤、nbsp 转空格) |
| | `pre` 首子元素非 `<code>`(mdnice 装饰条) + 单 `<code>` | 删装饰 span、`<br/>`→`\n`、nbsp→空格、按 token 边界补回被微信剥掉的关键词空格(`def__init__`→`def __init__`,词表覆盖 py/go/java/c/js/sql,逻辑在 `code-blocks.mjs`) | 预处理(gfm fencedCodeBlock 要求 pre.firstChild 是 `<code>`,否则整块退化为一行行内代码);嵌套 `<section><code>` 一并下钻恢复 |
| 裸 `<pre>`(无 `<code>`) | 按内容分派:CJK 标点散文(文末推广语/诗句)→还原段落;代码样文本(ASCII 图)→围栏 | 预处理(旧版:含 code 的 pre 未命中规则时静默丢弃/降级,纯装饰 pre 删除) |
| 围栏代码块语言标注 | 内容启发式推断(python/json/js/go/java/sql/bash/yaml),推断不出保持裸围栏 | `code-lang.mjs`,turndown 后处理 |
| `<strong>`(输出后处理) | `<strong>…</strong>` | `**` 贴中文标点违反 CommonMark 侧翼规则(如 `的**“x”**` 打不开、`】：**` 闭不上,Obsidian 显示原始星号),换 HTML 标签;行内代码与围栏代码块跳过 |
| `<span style="font-weight: bold/600…">` | `<strong>`(预处理) | 公众号编辑器用行内样式而非 `<strong>` 表达加粗(实测一篇文章 229 处样式加粗 vs 10 个 `<strong>`),turndown 会剥掉样式导致加粗整体丢失;`font-style: italic` 同理升为 `<em>`;纯空白与包块级元素的 span 跳过 |

fixture 测试 `test.mjs` 覆盖映射表每一行:`node test.mjs`。

## 非微信来源的处理(通用文章管线)

非微信文章走同一套 turndown 规则(居中图片、图名、压平表格、代码语言推断、中文安全的 `<strong>`、TOC 锚点),进 turndown 之前先由 `sources.mjs` 归一化,出来之后的后处理略有不同。微信管线不应用下面任何一条。

| 输入 | 输出 | 方式 |
| --- | --- | --- |
| 站点表里的选择器 → `article` → `[itemprop="articleBody"]` → `main` | 第一个有正文的容器(不足 100 个非空白字符算页面框架);都没有则报错退出 | `sources.mjs` |
| 站点域名跳转到别处(如 `blog.langchain.com` → `www.langchain.com/blog/`) | 请求域名和最终域名任一命中站点表或英文站名单即可 | `sources.mjs` |
| `nav`/`aside`/`header`/`footer`/`form`/`button`,分享、评论、订阅、推荐、作者卡等块 | 移除(按标签、`role`、class 词元;class 按整词匹配,`share` 不会误伤 `shareholders`) | `sources.mjs` |
| InfoQ 文末的会议/课程推广块 | 移除(仅短尾) | 站点专属 `trim` |
| 标题里的 `#` 锚点、包住标题文字的锚点 | 纯标题文字 | 预处理 |
| 正文开头与标题相同的 `<h1>` | 删除(md 已以 `# 标题` 开头) | 预处理 |
| `a[href]`(相对路径、协议相对、掘金跳转链 `link.juejin.cn?target=`) | 绝对 URL(按重定向后的最终地址解析);`javascript:` 链接只留文字 | 预处理 |
| `img` 的 `src` 为空 / `data:` / 懒加载占位图 | 改取 `data-src`、`data-original`、`data-actualsrc`、`data-lazy-src`,解析成绝对地址 | 预处理 |
| `data:` 图片、追踪像素、1×1 图片 | 丢弃,不下载 | 预处理 |
| `srcset`、`<picture><source>` | 移除(保存的是 `src` 本身) | 预处理 |
| 图片扩展名 | 按文件头判断(美团/InfoQ 的 `.png` 地址实际是 WebP → `.webp`) | 下载阶段 |
| 句子中间的小图(表情、图标) | 行内 `![](assets/…)`,不拆断句子 | turndown 规则 `inline-image` |
| 正文里的 inline `<svg>`(图表、MathJax SVG 公式) | `![](assets/formula-NNN.svg)`;导航、分享图标和雪碧图引用不保存 | `sources.mjs` + 预处理序列化 |
| 只给屏幕阅读器的文字(`sr-only` 等)、`aria-hidden` 的图标 | 移除 | 预处理 |
| 包住复选框的 `<label>`(任务列表) | 拆开,复选框保留为 `[x]` / `[ ]` | 预处理 |
| `<iframe>`/`video`/`audio`/`<embed>` | `(嵌入内容:[域名](地址))` 链接(YouTube embed 换成可观看地址) | 预处理 |
| `hidden`、`visibility:hidden`、`opacity:0` 等隐藏样式 | 内容保留,去掉隐藏声明 | 预处理 |
| `<script type="math/tex">`、KaTeX、带 TeX 源的 MathML | `$…$` / `$$…$$` | `math.mjs` |
| 正文里的裸 TeX(`$…$`、`$$…$$`、`\(…\)`、`\[…\]`,MathJax 页面常见) | 原样保留为 LaTeX:先换成占位符,绕过 turndown 的转义;`$5 and $10` 这类价格不会误判 | `math.mjs` |
| 以上公式在非微信文章的 HTML/PDF 里 | 排成内联 SVG(`<span class="wx-math-svg" data-tex="…">`,独占一块的行间公式加 `wx-math-display`),TeX 留在 `data-tex` 里;裸 TeX 的判定比 md 严(单个 `$` 只和下一个 `$` 配对),排不了的留 LaTeX 源码 | `math-svg.mjs` |
| `<pre>` 带 language 类 / `data-language`(highlight.js、Prism、Shiki、rouge) | 围栏带上声明的语言;声明为 `text`/`plaintext` 的保持裸围栏,再按内容推断 | `sources.mjs` + `code-lang.mjs` |
| 代码块文本 | 逐字保留:不补关键词空格(`super()` 不会被改写),不去行尾空白,空行不合并 | `code-blocks.mjs`(`verbatim`) |
| 裸 `<pre>`(无 `<code>`) | 一律按围栏代码(不做微信那种"中文散文降级为段落") | `code-blocks.mjs` |
| 行号 gutter(Hugo/Chroma、Pygments) | 删除 | 预处理 |
| 表格单元格里的 `\|` | 转义成 `\|`,不会多出一列 | turndown 规则 `article-table-cell` |
| 围栏代码块 | 后处理期间整体跳过(空行合并、`----` 装饰线、`#` 标题等启发式不碰代码) | `wx2md.mjs` |
| 同一行里指向同一 URL 的多个链接 | 原样保留(去重只针对微信"往期回顾"小部件) | — |

## 测试

`node test.mjs` 不出网,约 5 秒:

1. 微信规则的镜像测试:标签映射表每一行、md 后处理、代码语言推断。
2. 真实管线端到端:`fixtures/` 里是 2026-12-01 抓下来再裁剪的真实页面(只留页面结构和每块的短摘录,图片地址保留但不下载),每个来源一个用例(美团、掘金、InfoQ、Anthropic、OpenAI、Lil' Log、Simon Willison、LangChain);`fixtures/generic.html` 是手写的合成页面,覆盖通用兜底的各种构造。
3. 微信回归:`fixtures/wechat/expected.md` 和 `expected.html` 是加入多来源支持**之前**的构建(`cc0448d`)对同一份页面产出的结果,测试断言现在的输出除 `fetched:` 日期外逐字相同。
4. 公式排版:真跑 MathJax —— 行内与行间公式、由标记(KaTeX / MathML / `math/tex`)来的公式都被排成 SVG;价格、代码里的 `$` 原样不动;排不了的公式回退成 LaTeX 源码并列在汇总里;无公式的页面和微信页面与加入排版**之前**的构建(`d5ad275`)逐字节相同(sha256 指纹断言,md 也是);生成的 HTML 里没有脚本、样式表、字体或远程资源。
5. 已有 md 出 PDF(`render-pdf.mjs`):真跑 MathJax,PDF 那一步用桩顶替 —— 四种定界符;会被 markdown 读坏的 TeX 原样到达渲染器;代码与价格不是公式;callout、列表、表格、标题、`<details>`、手写 HTML 里的公式;排不了的公式留源码并列出;渲染器缺失时页面与以前逐字节相同(sha256 指纹);md 不被改写;CLI 退出码;生成的 HTML 自包含。

## 图名(caption)识别规则

图片下方的图名会被转成居中灰字(`<p align="center">…</p>`),识别分两层:

1. **语义标签(精确,优先)**:编辑器输出的原生 `<figcaption>` —— 现代微信编辑器(mdnice/135/秀米新版)基本都是这种。非微信文章的原生 `<figcaption>` 走同一条规则,同样居中。
2. **结构启发式(保守,兜底)**:没有 figcaption 时,满足**全部**条件才算图名:
   - 纯文本叶子段落(不含列表/表格/图片/标题等结构)
   - 紧邻的前一个兄弟(跳过一个空段)子树里含图片
   - 自身或祖先链 `text-align: center`
   - 短文本:默认 ≤100 字;以 `▲ △ ▼ ▽ ◇ ◆ ● ○ ■ □ ※ ◎` 或 `图 N`/`Fig. N` 开头放宽到 160 字

设计取向:**漏判无害**(降级为普通段落,内容不丢),**误判有害**(正文被错标成图名)—— 所以结构条件从严,不依赖任何特定符号。识别不了的老文章图名会留在正文里,内容零损失。

## License

[MIT](LICENSE)
