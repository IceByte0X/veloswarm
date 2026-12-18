---
title: Synapse Bridge 演示工作台
tags:
  - synapse
  - workflow
  - demo
status: active
---

# Synapse Bridge 演示工作台

打开这篇笔记的**阅读视图**或**实时预览视图**，下面的代码块会自动渲染为可点击的交互式任务卡片（同时兼容 `synapse-task` 与旧版 `antigravity-task`）。

---

## 1. 知识库巡检与整理任务

```synapse-task
id: vault-health-check
title: 扫描当前知识库结构与待办清单
prompt: 扫描当前工作区的所有 Markdown 笔记（跳过隐私围栏目录），统计文档总数、提取尚未完成的待办事项（- [ ]），并列出前 5 个最值得优先整理的文档。
auto_writeback: true
```

<!-- SYNAPSE_RESULT_START:vault-health-check -->
<!-- SYNAPSE_RESULT_END:vault-health-check -->

---

## 2. 划选文本 Diff 审阅与时光机回滚测试

选中下面这段草稿文本，右键选择 **「Synapse：润色并准备对比合并」**，确认 Diff 合并后可点击侧边栏顶部回滚图标体验一键时光机还原：

> 我们这个插件就是用来把 obsidian 和各种 AI 智能体连起来的，不需要装 python 也不需要配很复杂的东西，直接把置顶笔记同步成规则文件，改笔记前还有 Diff 对比和快照回滚，写文章和整理知识库都很安心。
