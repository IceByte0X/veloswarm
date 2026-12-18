<p align="center">
  <img src="assets/banner.png" alt="VeloSwarm 1.0 Banner" width="100%" />
</p>

<h1 align="center">VeloSwarm 1.0</h1>

<p align="center">
  <strong>本地多 Agent 指挥台与零知识安全工作台</strong><br/>
  统一编排本机 Antigravity、Claude Code、Codex、Ollama 与 OpenAI / Anthropic 兼容模型，在同一原生桌面工作台内完成多智能体协作、隔离 Worktree 对比、本地协议路由、零知识网页盲填与跨工具会话接管。
</p>

<p align="center">
  <strong>中文</strong> · <a href="README.en.md">English</a> · <a href="docs/OPEN_SOURCE_LAUNCH.md">Open-Core 发布指南</a> · <a href="CONTRIBUTING.md">参与贡献</a> · <a href="SECURITY.md">安全策略</a> · <a href="CHANGELOG.md">Changelog</a>
</p>

---

## 10 秒了解 VeloSwarm

开发者通常同时在终端里维护多套 AI CLI、多个 API 代理通道和不同的浏览器自动化脚本，上下文分散且密钥管理风险高。VeloSwarm 将这些本地工作流收拢到五个核心工作区，所有数据与推理调度均在 `127.0.0.1` 本机运行：

| 核心模块 | 英文入口 | 定位与职责 |
| :--- | :--- | :--- |
| **任务画布** | `Swarm` | 异构多 Agent 派发、岗位协同编排、隔离 Git Worktree 多模型对比、交付物质量门禁与可视化战报导出。 |
| **对话** | `Chat` | 单模型快速问答、本地工具执行、图片附件分析，并支持一句话直接拉起多 Agent 协同任务。 |
| **模型路由** | `Model Router` | 本地双向协议翻译（OpenAI / Anthropic 互转与 SSE 流式转发）、多通道 429/503 自动故障转移与本机 CLI 一键配置同步。 |
| **密码保险箱** | `Vault` | AES-256-GCM + scrypt 本地加密凭据库（VeloVault），支持域名校验与守护进程侧盲填，明文密码永不进入大模型上下文。 |
| **会话历史** | `History` | 自动扫描本机 Antigravity、Claude Code、Codex 历史对话，支持摘要检索与一键续跑接管。 |

默认采用精简模式，仅展示以上 5 个核心入口。其他能力归类在 **扩展中心（Extensions & Labs）**，按需在设置中开启或隐藏，包括 Obsidian 知识库连接器（`packages/bridge-obsidian`）、IM 机器人连接（飞书 / Telegram / Discord / Slack）、定时工作流、技能中心（Skills Hub）、长期记忆雷达、变更审阅、今日工作台与角色动效实验室。

---

## 3 分钟快速开始

### 环境要求

- **Node.js** 20 及以上
- **Git** 2.30 及以上（用于 Model Arena 的独立 `git worktree` 隔离）
- **操作系统**：macOS 13+ 提供原生 `VeloSwarm.app` / `.dmg` 安装包；Windows 10/11 提供自包含 `.exe` 安装程序（内置 Node.js 运行时、无框 Edge/Chrome 独立窗口与系统托盘）及绿色便携 `.zip`；Linux 可通过本地控制台运行

### 安装与构建

```bash
# 1. 安装依赖
npm install

# 2. 构建全部工作区包（协议、核心引擎、守护进程、桌面端、Obsidian 桥接、MCP 服务）
npm run build:all

# 3. macOS 安装本地原生应用到 /Applications/VeloSwarm.app
npm run install:mac-app

# 4. 可选：构建可分发的 macOS DMG 与 Windows x64 安装程序（.exe + Portable .zip）
npm run package:mac-dmg
npm run package:win
```

在 Linux、Windows 或仅需浏览器调试时，可直接启动本地控制台服务：

```bash
npm run start:app-web
```

### 内置示例项目与 3 步引导

首次启动 VeloSwarm 后，内置引导流程会自动完成三步初始化：

1. **环境自检**：检测本地守护进程状态、已安装的 AI CLI、Git 与浏览器运行时，缺失项给出一步修复建议。
2. **加载项目**：打开本机已有的 Git 仓库，或点击 **加载内置示例项目** 在 `~/VeloSwarm-Demo` 自动生成带测试脚本的轻量 TypeScript 沙箱仓库（不会覆盖你已有的同名文件）。
3. **发起首个任务**：直接选择「多模型对比 (Model Arena)」、「接入本机 CLI 防 429」或「体验零知识密码箱」，三分钟内跑通真实任务。

---

## 核心特性

### 异构多 Agent 派发与确定性质量门禁

任务画布默认支持跨引擎异构协作：你可以让不同模型分别承担调研、编码、审查与验证角色，在自由画布、分屏和看板视图之间切换进度，并在 Worker 遇到人工决策点时介入审批。每个交付任务在标记完成前都要经过确定性质量门禁校验（校验目标产物、命令退出码与变更摘要），避免模型口头宣称完成却遗漏真实改动。

### 隔离 Git Worktree 多模型对比与可分享战报

在 Model Arena 模式下，选定 2 至 4 个引擎并行实现同一需求，每个候选 Worker 都在独立的 `git worktree` 中执行，互不干扰且不污染主工作区。完成后可在审阅面板查看真实文件增删行数、逐文件 Diff 并对指定行号发出修订意见。

选定方案后可一键导出 **Arena Report 对比战报**（支持下载 PNG 卡片、复制图片到剪贴板或复制 Markdown 汇总），采纳合并前会自动创建时光机回滚快照并清理临时 Worktree。

### 本地模型路由、429/503 故障转移与 CLI 一键同步

内置本地协议网关在 OpenAI Chat / Responses 与 Anthropic Messages 协议之间实时双向转换（含流式 SSE），把多个上游渠道聚合成稳定可用的本地端点。当主通道触发 429 限流或 503 服务异常时，网关自动按优先级切换至备用通道。针对 Claude Code 与 Codex CLI，界面提供配置文件可视化 Diff 预览、一键写入接管和无损还原，无需手改环境变量或配置文件。

### VeloVault 零知识域名校验盲填

VeloVault 使用 AES-256-GCM 与 scrypt 在本地加密保存账号、密码与 TOTP 验证码，支持 Bitwarden 导出文件导入。需要浏览器自动登录时，Agent 只能读取脱敏后的条目元数据，实际填充由本地守护进程在校验当前页面域名匹配后直接注入浏览器输入框，明文凭据全程不经过大模型上下文。支付、后台管理等高风险域名默认触发人工二次确认。

### 跨 Agent 会话历史接管与可选局域网手机遥控

无论你之前在 Claude Code、Codex 还是 Antigravity 中开展了一半的工作，都可以在 **会话历史** 中统一扫描、检索对话上下文并直接接管续跑，把零散终端会话沉淀到同一工作区。

此外，VeloSwarm 内置默认关闭的 **局域网手机遥控 PWA（Mobile Remote）** 与 **深水海洋声纳（Deep Ocean）** 主题：需要离开工位时手动开启，使用离线二维码 + 6 位 PIN 配对即可在手机端实时查看任务进度、语音发送指令并一键审批。

---

## 系统架构

```mermaid
flowchart LR
  UI["VeloSwarm Desktop / Web Console (127.0.0.1)"] --> AppServer["Local App Server (packages/agent-app)"]
  AppServer -->|"Loopback HTTP / WS + Bearer Auth"| Daemon["VeloSwarm Daemon (packages/agent-daemon)"]
  Daemon --> Core["Orchestration Core (packages/agent-core)"]
  Core --> Engines["Local CLIs & APIs (Antigravity / Claude Code / Codex / Ollama)"]
  Core --> Arena["Isolated Git Worktrees (Model Arena & Time Machine)"]
  Core --> Router["Model Router (OpenAI <-> Anthropic + 429/503 Failover)"]
  Core --> Vault["VeloVault (AES-256-GCM Blind Autofill)"]
  Core --> MCP["Unified MCP Bus (/v1/mcp/sse & stdio)"]
  Daemon -.->|"Optional Extensions"| Ext["Obsidian Bridge / IM Bots / Workflows / Skills Hub"]
```

### 界面预览

| 模块 | 预览图 | 说明 |
| :--- | :--- | :--- |
| 架构与核心特性总览 | ![VeloSwarm Features](assets/features.png) | 多引擎协同、本地协议网关与工作台能力概览 |
| Diff 变更审阅 | ![Diff Review](assets/preview-diff-review.png) | 隔离工作树对比、行级审阅与时光机快照合并 |
| 长期记忆与知识扩展 | ![Memory Radar](assets/preview-memory-radar.png) | 可选扩展中心内的混合检索与双链知识库协同 |

> VeloSwarm 1.0 新版截图位（`assets/v1-swarm-canvas.png`、`assets/v1-arena-report.png`、`assets/v1-model-router.png`、`assets/v1-vault-autofill.png`）将在正式 Release 打包前替换为干净示例项目录制图。

---

## 仓库结构

- `packages/shared-protocol`：宿主机无关的领域类型、REST / WebSocket / Fleet / Model Router 协议契约
- `packages/agent-core`：核心编排引擎、CLI/API 驱动、Git Worktree 隔离、ModelGateway、VeloVault 与混合检索
- `packages/agent-daemon`：本地 `127.0.0.1` 守护进程、FleetManager、质量门禁、终端桥接、诊断导出与 MCP SSE 服务
- `packages/agent-app`：VeloSwarm 桌面端与 Web 控制台前端、代码分割构建脚本及原生 macOS 应用封装
- `packages/bridge-obsidian`：可选的 Obsidian 知识库桥接插件
- `mcp-server`：独立零依赖 stdio MCP Server

---

## 安全与隐私保障

- **纯本机回环通信**：App Server 与 Daemon 仅绑定 `127.0.0.1`，所有写操作与 WebSocket 升级均执行 Origin 白名单校验与随机 Bearer Token 鉴权。
- **隐私围栏与密钥脱敏**：支持 `.synapseignore`、`private: true` 与 `#private` 硬拦截，并在进入模型前自动脱敏常见 API Key、Token 与私钥。
- **时光机无损回滚**：每次批量修改、Diff 应用或 Arena 方案合并前均自动保存快照，支持一键恢复。
- **脱敏诊断导出**：通过设置页或 `GET /v1/diagnostics/export` 导出排查报告时，系统自动剔除所有 API 密钥、Bearer Token、密码和本机绝对路径，可直接附在 GitHub Issue 中排查问题。
- **自动化验证**：执行 `npm run typecheck`、`npm run test:all` 与 `npm run audit:security` 可在本地复现全部安全红线与商业发布冒烟校验。

---

## 开源协议与 Open-Core 路线

VeloSwarm 个人单机版（Community）的全部核心能力完整开放，无需激活码。项目采用清晰的分包 Open-Core 许可（详见 [LICENSE](LICENSE)）：

- **MIT License**（[LICENSE-MIT](LICENSE-MIT)）：`packages/shared-protocol`、`packages/agent-core`、`packages/bridge-obsidian`、`mcp-server`
- **GNU AGPL v3.0**（[LICENSE-AGPL-3.0](LICENSE-AGPL-3.0)）：`packages/agent-daemon`、`packages/agent-app`
- **Enterprise 扩展（规划于独立 `ee/` 目录）**：团队共享网关、团队加密凭据库、企业审计日志与 SSO 身份认证

关于企业双授权、macOS 公证签名与发布规范，请参阅 [docs/OPEN_SOURCE_LAUNCH.md](docs/OPEN_SOURCE_LAUNCH.md)、[CONTRIBUTING.md](CONTRIBUTING.md) 与 [SECURITY.md](SECURITY.md)。
