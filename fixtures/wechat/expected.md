---
title: "AI 应用开发，还需要意图识别吗？"
account: "HelloTech技术派"
author: "Yezhiwei"
date: 2025-07-14
fetched: 2026-12-01
source: https://mp.weixin.qq.com/s/tfTjNsRMB3EpHmQpBaOkgw
---

# AI 应用开发，还需要意图识别吗？

<strong>**👆👆👆欢迎关注，一起进步👆👆👆</strong>**

## <strong>1\. 概述</strong>

在大语言模型（LLM）快速发展的今天，传统的意图识别技术面临着新的挑战和机遇。本文将深入分析意图识别在不同应用场景下的必要性，探讨 LLM 对传统意图识别的影响，并从技术维度和场景维度提供实用的技术选型和实施建议。

> 本文提供了一些伪代码，代码即文档的原则，尽量通过这些代码把流程表达清晰

### <strong>1.1 核心问题</strong>

-   在 LLM 时代，传统意图识别是否仍然必要？

-   不同应用场景下应该如何选择技术方案？

-   混合架构如何设计和实施？

<strong>原因分析：</strong>

1.  <strong>LLM 直接理解能力足够</strong>：现代 LLM 可以直接理解用户意图

2.  <strong>开发成本更低</strong>：无需额外的意图识别模块

3.  <strong>维护简单</strong>：减少系统复杂度

<div align="center"><img src="assets/img-001.png" alt=""></div>

<div align="center"><img src="assets/img-002.png" alt=""></div>

<div align="center"><img src="assets/img-003.png" alt=""></div>

<div align="center"><img src="assets/img-004.png" alt=""></div>

| 当前准确率 |推荐策略 |实施建议 |
| --- | --- | --- |
| <strong>\> 90%</strong> |继续使用，考虑LLM增强 |• 保持现有系统稳定运行 • … |
| <strong>85-90%</strong> |实施混合架构 |• 设计混合架构方案 • 在低置信度场景使用LLM |
| <strong>< 85%</strong> |迁移到LLM方案 |• 制定详细迁移计划 • 并行运行对比效果 • … |

[从零开始学 Dify - 一文搞懂 Dify 消息队列与任务调度的设计精髓](https://mp.weixin.qq.com/s?__biz=MzA5Njk3Njc5Mw==&mid=2247499205&idx=1&sn=49dce52a1ab6ac3eb1f596d570f940bf&scene=21#wechat_redirect)

[AI Agent 的数据架构：数据库、语料库、知识库与 LLM 的关系和协作](https://mp.weixin.qq.com/s?__biz=MzA5Njk3Njc5Mw==&mid=2247499144&idx=1&sn=d2804239788530debf62d4cb251df72c&scene=21#wechat_redirect)

---

行内公式：

<div align="center"><img src="assets/formula-001.svg" alt=""></div>

 是输入特征，满足约束。

<div align="center"><img src="assets/img-005.svg" alt=""></div>

（此段为语音，[原文查看](https://mp.weixin.qq.com/s/tfTjNsRMB3EpHmQpBaOkgw)）

<div align="center"><img src="assets/img-006.png" alt=""></div>

<p align="center">▲ 图 1 一个居中的图名</p>

<div align="center"><img src="assets/img-007.jpg" alt=""></div>

<p align="center">图 2 原生 figcaption</p>

<strong>样式加粗</strong> 与普通文字，*样式斜体*，以及 <u>下划线</u>、~~删除线~~、<mark>高亮</mark>、X<sup>2</sup>、H<sub>2</sub>O、<kbd>Ctrl</kbd>、行内代码 `npm test`。

<div align="center"><img src="https://mmbiz.qpic.cn/mmbiz_png/missing_image/640?wx_fmt=png" alt=""></div>

 上面这张图会下载失败
