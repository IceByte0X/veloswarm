# Synapse Agent 独立化演进总提示词（Plan + Goal + Swarm 生产级）

> **使用方式**：在 Antigravity 中打开当前仓库目录（`./synapse-agent`），新建对话后先输入 `/plan`（审阅完 Phase 0 契约与拆分清单），再用 `/goal` 配合 `/teamwork` 执行，直接整段粘贴下面 `---` 之间的内容即可。

---

你是本次重构的总架构师（Lead Agent）。请基于当前仓库（由 Synapse Bridge v5.0.0 迁移而来的独立项目基线），将现有「强耦合于 Obsidian 内的单体插件」平滑演进为 **「独立本地常驻 Agent App（大脑与后台中枢） + 笔记软件超轻量瘦客户端（首期完整兼容 Obsidian，并开放通用协议给思源 / Logseq / Notion / VS Code）」** 的 Monorepo 架构。

---

## 一、现状盘点（已核实的真实代码基线，禁止重新盲扫浪费上下文）

1. **已天然零 `obsidian` 依赖的核心资产（可直接平移进 `packages/agent-core`）**：
   - `src/engines/` 全部 8 个文件（`cli-agy.ts`、`cli-claude.ts`、`cli-codex.ts`、`openai-api.ts`、`api-providers.ts`、`native-daemon.ts`、`index.ts`、`types.ts`）
   - `src/bots/` 全部 4 个文件（`bot-profiles.ts`、`im-gateway.ts`、`feishu-proto.ts`、`wecom-crypto.ts`）
   - `src/core/` 零依赖子集：`diff.ts`、`env.ts`、`mcp-proposals.ts`、`snapshot.ts`、`tokenize.ts`、`vault-sync.ts`、`voice-stt.ts`
   - `mcp-server/src/index.ts`（已独立的 stdio MCP Server）
2. **仅轻量耦合 `obsidian` 类型/API、需通过适配层解耦的业务文件**：
   - `src/core/`：`graph-context.ts`、`memory-compiler.ts`、`privacy.ts`、`search-index.ts`、`session-store.ts`、`utils.ts`、`vault-isolation.ts`（仅 `import type { App, TFile }`）以及 `notifier.ts`（`Notice`）
   - `src/connectors/`：`http.ts`（运行时唯一 HTTP 桥接 `requestUrl`）、`evernote-enex.ts`、`feishu.ts`、`notion.ts`、`reading-importers.ts`（`TFile, type App`）
   - `src/workflows/`：`scheduler.ts`、`templates.ts`（`TFile, type App`）
3. **必须保留在编辑器瘦客户端层的 UI 文件**：
   - `src/ui/` 全部 10 个视图与弹窗（`chat-view.ts`、`diff-modal.ts`、`bot-manager-modal.ts`、`connector-modal.ts`、`note-picker-modal.ts`、`onboarding-modal.ts`、`pro-banner.ts`、`settings-tab.ts`、`timemachine-modal.ts`、`workflow-modal.ts`）与 `styles.css`。
4. **现有验收基线（零退化红线）**：
   - 现有 `tests/phase1/*.test.mjs`、`tests/phase2/*.test.mjs`、`tests/phase3/*.test.mjs` 共 **36 项自动化测试** 必须全部保持通过（可随模块路径迁移，严禁删减或放宽断言）。
   - 安全与商店合规审计 `scripts/audit.mjs` 必须持续保持全清（零敏感泄漏、零危险 DOM 注入或动态脚本求值、零 UI Emoji）。

---

## 二、目标 Monorepo 目录与职责边界

```text
packages/
├── shared-protocol/      # 唯一真相源：DTO、REST/WS 事件帧、WorkspaceAdapter 接口、Plan/Swarm/Goal 状态机类型
├── agent-core/           # 0 依赖 obsidian：引擎池、专职小助手、Plan/Swarm/Goal 编排器、隐私防火墙、BM25/RAG 索引、时光机、记忆编译、多工作区隔离、IM 网关、连接器、定时工作流
├── agent-daemon/         # 本地 24x7 常驻守护进程（127.0.0.1 HTTP + WS + stdio/SSE MCP + 多工作区注册中心）
├── agent-app/            # 独立桌面控制端（系统托盘常驻 + 独立对话页 + Plan/Swarm 任务看板 + 多工作区/网关/工作流管理）
└── bridge-obsidian/      # Obsidian 瘦客户端插件（保留原全部交互，后端改为直连 agent-daemon，支持自动拉起与离线降级）
docs/
└── CLIENT_PROTOCOL.md    # 第三方笔记软件（思源 / Logseq / Notion / VS Code）标准接入协议与示例
```

---

## 三、强制冻结的核心接口契约（Phase 0 先落地 `packages/shared-protocol`，所有 Worker 严格遵守）

### 1. 宿主无关抽象（彻底解耦 `obsidian`）
- `WorkspaceAdapter`（由 `NodeFsWorkspaceAdapter` 在 Daemon 侧实现；由 `ObsidianWorkspaceAdapter` 在瘦插件单测/回退层实现）：
  - `getBasePath(): string` / `getWorkspaceId(): string`
  - `listMarkdownFiles(): Promise<WorkspaceFile[]>` / `getFileByPath(relPath): Promise<WorkspaceFile | null>`
  - `readText(relPath): Promise<string>` / `writeText(relPath, content): Promise<void>` / `ensureDir(relDir): Promise<void>`
  - `resolveOneHopLinks(relPath, maxLinks?): Promise<WorkspaceFile[]>`（Node 侧基于正则解析 `[[wikilink]]` + Frontmatter，无需依赖 Obsidian `metadataCache`）
  - `updateFrontmatter(relPath, mutator): Promise<void>`
- `HttpAdapter`：脱离 Obsidian 时默认走 Node 原生 `fetch` / `http(s)`，保留 `http.ts` 统一出口与超时/代理配置。
- `NotifierAdapter`：Daemon 侧广播 WS `notice` 事件 + 系统桌面通知（macOS/Windows），由已连接端侧决定是否弹端内 Toast。

### 2. 本地 Daemon 安全与通信协议（`packages/agent-daemon`）
- **绑定与鉴权**：
  - 仅监听 `127.0.0.1:<port>`（默认端口 `47831`，冲突时自动探活顺延），严禁绑定 `0.0.0.0`。
  - 首次启动生成 256-bit 随机 Bearer Token，权限 `0600` 写入 `~/.synapse-agent/daemon.json`（含 `{ pid, port, token, version, startedAt }`）；所有 HTTP 请求校验 `Authorization: Bearer <token>`，WS 校验握手 Token 或一次性 Ticket，拒绝非本机 Origin 跨站请求。
- **核心 REST API**：
  - `GET /v1/health`、`GET /v1/workspaces`、`POST /v1/workspaces/register`、`DELETE /v1/workspaces/:id`
  - `GET /v1/workspaces/:id/sessions`、`POST /v1/workspaces/:id/sessions`、`DELETE /v1/workspaces/:id/sessions/:sid`、`DELETE /v1/workspaces/:id/sessions/:sid/messages/:mid`
  - `POST /v1/workspaces/:id/chat`（支持 `mode: 'direct' | 'plan' | 'swarm' | 'goal'`、附带 `editorContext` / `images` / `botId`）
  - `POST /v1/workspaces/:id/runs/:runId/approve-plan`、`POST /v1/workspaces/:id/runs/:runId/cancel`
  - `GET /v1/workspaces/:id/memory`、`POST /v1/workspaces/:id/memory`、`DELETE /v1/workspaces/:id/memory/:factId`
  - `GET /v1/workspaces/:id/proposals`、`POST /v1/workspaces/:id/proposals/:pid/resolve`（Diff 变更提案闭环）
  - `GET /v1/gateways/status`、`POST /v1/gateways/toggle`、`GET /v1/workflows`、`POST /v1/workflows/:id/run`
- **WebSocket 事件帧协议（`/v1/events?workspaceId=...`）**：
  - `run.status` / `run.thinking` / `run.tool_call` / `run.delta` / `run.completed` / `run.error` / `run.aborted`
  - `plan.ready`（Plan 模式下输出结构化步骤与影响文件清单，等待客户端点击「批准执行」或「修改计划」）
  - `swarm.worker_update`（Swarm 模式下各子任务角色、状态、进度与汇总结果）
  - `goal.iteration`（Goal 模式下每轮目标检查结果、验证结论、剩余缺陷与自动收敛状态）
  - `proposal.created`（Agent 修改笔记前推送到在线笔记客户端，由编辑器直接弹出红绿 Diff 审阅合并）
  - `editor.context_sync`（端侧主动上报当前活动笔记路径、选区文本、1-Hop 双链摘要）

### 3. 独立 Agent 原生高阶编排能力（内置进 `packages/agent-core/src/orchestrator/`）
让剥离后的独立 Agent App 自身成为真正的智能体，而非仅转发对话：
1. **Plan 模式（`PlanOrchestrator`）**：先以只读权限扫描工作区/索引上下文，产出结构化 JSON/Markdown 执行计划（目标、步骤、涉及文件、风险点），挂起等待用户批准（或修改）后才开放写入与 Diff 提案。
2. **Swarm 模式（`SwarmOrchestrator`）**：将复杂多维任务（如多文档调研、跨模块重构、批量笔记审阅）拆解为带角色边界与并发上限（默认 `<= 4`）的子任务并行执行；写操作文件集合严格互斥，执行完毕由合成节点汇总输出并附带每子任务追踪轨迹。
3. **Goal 模式（`GoalOrchestrator`）**：给定终态验收标准与最大轮次上限（默认 `maxIterations = 5`，防死循环/预算熔断），自动执行「规划 -> 执行 -> 校验（规则/命令/检查项） -> 迭代修复」，每轮写入前由 `TimeMachine` 自动拍快照，失败可一键回滚。

---

## 四、独立桌面端选型与 MVP 约束（`packages/agent-app`）

1. **先探测本机工具链再定壳（严禁卡死在重装环境上）**：
   - 若本机已有 `cargo` / Tauri 工具链且可快速编译，使用 **Tauri 2（原生托盘 + 超低内存）**；否则优先采用 **轻量 Web 控制台 + macOS/Windows 系统托盘启动器（Electron 或原生本地 Web App + 托盘守护进程）**，确保当前环境可直接编译、启动并完成自动化端到端验证。
2. **独立桌面端必须具备的 5 个视图**：
   - **独立对话台**：无笔记软件时可直接选择任意已注册工作区对话，完整支持 Direct / Plan / Swarm / Goal 切换、默认折叠思考轨迹、单条/整段删除、截图粘贴与灯箱预览、智能追底、宽表横向滚动。
   - **工作区注册中心**：一键挂载多个 Obsidian Vault 或普通本地文件夹，强制每库独立记忆、独立历史会话与独立产出索引（零串库）。
   - **专职小助手 & IM 网关看板**：脱离 Obsidian 24x7 运行飞书长连接、Slack Socket Mode、企微回调，实时查看消息路由与脱敏日志。
   - **定时工作流 & 连接器中心**：定时任务调度、飞书/Notion/印象笔记/微信读书/Flomo 同步面板。
   - **Diff 提案 & 时光机**：即使笔记软件未打开，也能在独立 App 内审阅变更 Diff 与回滚快照。

---

## 五、Obsidian 瘦插件兼容与平滑迁移（`packages/bridge-obsidian`）

1. **零体验退化**：保留所有已验证交互（侧边栏聊天、当前笔记与 1-Hop 双链感知、红绿 Diff 合并弹窗、默认折叠思考轨迹、单条与整段删除、截图粘贴与大图灯箱、智能追底锁定、代码块右上角复制按钮、小助手与排队）。
2. **双态连接策略**：
   - 优先读取 `~/.synapse-agent/daemon.json` 探活并通过 WS/HTTP 直连本地 `agent-daemon`；
   - 若 Daemon 未运行，支持一键自动拉起本地守护进程，并在异常断连时给出明确状态指示与重连机制（不丢草稿与待发队列）。
3. **存量数据平滑兼容**：
   - 自动识别并迁移现有 Vault 下 `data.json`、`_synapse_bridge/`（或 `_antigravity_bridge/`）中的 `vault_memory.json`、`vault_history.json`、`sessions_state.json`、`last_session.json`，不覆盖用户原有设置与密钥；
   - 保持多 Vault 同步脚本与视图 ID（`agent-chat-view`）兼容，并在每轮修改同步后自动热重载当前打开的演示 Vault（严禁误开其他未打开的私有 Vault）。

---

## 六、执行编排：Plan 门禁 -> Swarm 并行分工 -> Goal 闭环验收

### 阶段 0：Plan 门禁（必须先完成并确认）
- 先完成本机工具链探测与 `packages/shared-protocol` 接口定稿，输出一页精简执行计划（含技术栈选型、接口清单、各 Worker 独占文件目录表），确认后再启动并行实现。

### 阶段 1–4：Swarm 多智能体并行分工（严格按目录锁边界，禁止跨界改文件）
- **Worker A（`packages/shared-protocol` + `packages/agent-core`）**：抽离核心业务与 `WorkspaceAdapter`/`HttpAdapter`，实现 `PlanOrchestrator`、`SwarmOrchestrator`、`GoalOrchestrator`，保证 **0 `obsidian` 导入**，补齐单元测试。
- **Worker B（`packages/agent-daemon`）**：实现本地安全 HTTP/WS 守护进程、`~/.synapse-agent/daemon.json` 生命周期、多工作区严格隔离注册表、24x7 IM 网关与工作流常驻托管、MCP Server 接入及集成测试。
- **Worker C（`packages/bridge-obsidian`）**：将现有 Obsidian 插件瘦身接入 `agent-daemon` 客户端协议，保留全部既有 UI 体验、数据兼容与多库同步能力。
- **Worker D（`packages/agent-app` + `docs/CLIENT_PROTOCOL.md`）**：落地独立桌面控制端与托盘常驻启动器，输出第三方笔记软件（思源 / Logseq / Notion / VS Code）标准对接协议与最小接入 Demo。
- **Worker E（QA / 回归 / 安全审计）**：严审零 `obsidian` 残留导入、迁移原 36 项测试并新增 Daemon / Plan / Swarm / Goal / 独立 App / 瘦插件联调测试，执行安全审计与实机验证。

### Goal 终态验收清单（全部打勾前不得结束任务）
- [ ] 检查 `packages/shared-protocol`、`packages/agent-core`、`packages/agent-daemon` 对 `obsidian` 模块的引用数为 **0**；
- [ ] `agent-daemon` 可脱离 Obsidian 独立启动，健康检查、Token 鉴权拒绝未授权访问、多工作区记忆/历史/产出严格隔离实测通过；
- [ ] `Plan`（先出计划等待审批）、`Swarm`（多子任务并行汇总）、`Goal`（多轮校验收敛 + TimeMachine 快照回滚）均有自动化测试覆盖并通过；
- [ ] `agent-app` 独立桌面端可正常启动、挂载本地目录完成对话与工作区切换，无控制台报错；
- [ ] `bridge-obsidian` 瘦插件成功构建、同步并连接 `agent-daemon` 跑通端到端对话、Diff 审阅、单条/整段删除与思考折叠，原有 **36 项核心能力零退化**；
- [ ] 全仓 `typecheck`、全量构建、全量测试（0 fail / 0 skip）、`scripts/audit.mjs` 安全审计全部通过；
- [ ] 最终交付一份精简验证报告：列出实际运行命令、测试通过数、启动方式与已知限制（严禁编造未执行的检查结果）。
