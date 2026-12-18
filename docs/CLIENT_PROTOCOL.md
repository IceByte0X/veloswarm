# Synapse Agent Client Integration Protocol (v1.0)

本协议规范定义了任意第三方笔记软件、IDE 插件或独立桌面前端如何通过本地环回接口与 **Synapse Agent Daemon (`@synapse/agent-daemon`)** 通信，复用统一的多工作区隔离内核、多引擎调度、Plan / Swarm / Goal 编排器、24x7 IM 网关以及 Diff 提案与时光机安全写回能力。

所有请求/响应 DTO 与事件帧类型的唯一权威定义位于 [`packages/shared-protocol/src/`](../packages/shared-protocol/src/index.ts)。

---

## 1. 服务发现与安全模型

### 1.1 连接信息文件 (`~/.synapse-agent/daemon.json`)

Daemon 启动后仅绑定本地环回地址 `127.0.0.1`（默认端口 `47831`），并在用户主目录下创建权限为 `0600` 的状态文件 `~/.synapse-agent/daemon.json`（目录权限 `0700`）：

```json
{
  "pid": 48210,
  "host": "127.0.0.1",
  "port": 47831,
  "token": "a1b2c3d4e5f6...64-hex-chars-256-bit-token...",
  "version": "6.0.0",
  "protocolVersion": "1.0",
  "startedAt": "2026-12-06T09:00:00.000Z"
}
```

客户端发现流程建议：
1. 读取 `~/.synapse-agent/daemon.json` 获取 `host`、`port`、`token`。
2. 调用 `GET http://127.0.0.1:<port>/v1/health` 确认 Daemon 存活（防止残留僵尸文件）。
3. 若探测失败，可由宿主客户端以 detached 模式拉起本地 `packages/agent-daemon/dist/daemon.mjs` 并轮询等待 `/v1/health` 就绪。

### 1.2 认证、Origin 校验与一次性 WS Ticket

- **REST 认证**：除健康探针 `GET /v1/health` 外，所有 `/v1/*` 接口必须携带 `Authorization: Bearer <token>`。
- **Origin 防护**：Daemon 与 `agent-app` 严格校验 HTTP `Origin` 请求头，仅允许无 `Origin`（本地桌面进程/CLI）或 `127.0.0.1` / `localhost` / `[::1]` / 受信任桌面应用 Scheme，拒绝一切外部网页跨域访问（返回 `403 ORIGIN_FORBIDDEN`）。
- **WebSocket 一次性票据（One-Time WS Ticket）**：
  - 浏览器前端（如独立 Web 控制台或嵌入式 WebView）不应长期持有 256-bit Bearer Token。
  - 本地后端/插件先通过 `POST /v1/auth/ws-ticket`（带 Bearer Token）申请短时一次性 `ticket`。
  - 前端使用 `ws://127.0.0.1:47831/v1/events?ticket=<ticket>&workspaceId=<id>` 建立 WebSocket 连接；票据在成功握手或超时后立即失效。

---

## 2. REST API 完整参考 (`/v1/*`)

统一错误响应格式 (`ApiErrorResponse`)：

```json
{
  "error": "Workspace not found",
  "code": "WORKSPACE_NOT_FOUND",
  "details": {}
}
```

### 2.1 健康检查与认证

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/v1/health` | 探测 Daemon 状态、版本、协议版本、运行时长与已注册工作区数量 |
| `POST` | `/v1/auth/ws-ticket` | 签发一次性 WebSocket 握手票据 (`WsTicketResponse`) |

示例响应 `GET /v1/health`：

```json
{
  "ok": true,
  "version": "6.0.0",
  "protocolVersion": "1.0",
  "pid": 48210,
  "uptimeMs": 124500,
  "workspaceCount": 2
}
```

示例响应 `POST /v1/auth/ws-ticket`：

```json
{
  "ticket": "wst_9f8e7d6c5b4a3210",
  "expiresAt": "2026-12-06T09:05:00.000Z"
}
```

### 2.2 工作区注册中心与配置

| 方法 | 路径 | 请求 DTO | 响应 DTO |
| :--- | :--- | :--- | :--- |
| `GET` | `/v1/workspaces` | - | `WorkspaceListResponse` |
| `POST` | `/v1/workspaces/register` | `RegisterWorkspaceRequest` | `RegisterWorkspaceResponse` |
| `DELETE` | `/v1/workspaces/:id` | - | `{ ok: true, workspaceId }` |
| `GET` | `/v1/workspaces/:id/settings` | - | `WorkspaceSettingsResponse` |
| `PUT` | `/v1/workspaces/:id/settings` | `UpdateWorkspaceSettingsRequest` | `WorkspaceSettingsResponse` |

注册工作区示例 `POST /v1/workspaces/register`：

```json
{
  "basePath": "/path/to/my-knowledge-base",
  "name": "Engineering Knowledge",
  "kind": "siyuan",
  "bridgeDir": "_synapse_bridge"
}
```

支持的 `kind` 枚举：`obsidian-vault` | `folder` | `siyuan` | `logseq` | `vscode`。每个工作区的会话、隔离记忆、索引、提案和快照严格写入各自 `basePath/<bridgeDir>/` 内，保证零跨库泄漏。

### 2.3 会话管理与多模式对话执行

| 方法 | 路径 | 请求 DTO | 响应 DTO |
| :--- | :--- | :--- | :--- |
| `GET` | `/v1/workspaces/:id/sessions` | - | `SessionListResponse` |
| `POST` | `/v1/workspaces/:id/sessions` | `CreateSessionRequest` | `SessionDetailResponse` |
| `GET` | `/v1/workspaces/:id/sessions/:sid` | - | `SessionDetailResponse` |
| `DELETE` | `/v1/workspaces/:id/sessions/:sid` | - | `{ ok: true }` |
| `DELETE` | `/v1/workspaces/:id/sessions/:sid/messages/:mid` | - | `{ ok: true }` |
| `POST` | `/v1/workspaces/:id/chat/run` | `ChatRunRequest` | `ChatRunResponse` |
| `POST` | `/v1/workspaces/:id/chat/runs/:runId/approve-plan` | `ApprovePlanRequest` | `ApprovePlanResponse` |
| `POST` | `/v1/workspaces/:id/chat/runs/:runId/cancel` | - | `CancelRunResponse` |

发起对话示例 `POST /v1/workspaces/:id/chat/run`（支持 `direct` / `plan` / `swarm` / `goal`）：

```json
{
  "prompt": "梳理本周架构变更并生成评审检查表",
  "sessionId": "sess_01",
  "mode": "goal",
  "engineMode": "agy",
  "botId": "default",
  "writeProposalMode": true,
  "maxIterations": 4,
  "goalCriteria": [
    {
      "id": "c1",
      "label": "输出评审文档",
      "kind": "file_exists",
      "targetPath": "Reviews/Weekly-Arch.md"
    },
    {
      "id": "c2",
      "label": "包含风险清单章节",
      "kind": "contains_text",
      "targetPath": "Reviews/Weekly-Arch.md",
      "expected": "## Risks"
    }
  ],
  "editorContext": {
    "clientType": "siyuan",
    "activeFilePath": "Architecture/Overview.md",
    "selectionText": "需要补充降级策略",
    "oneHopLinks": ["Architecture/Gateway.md"],
    "updatedAt": "2026-12-06T09:10:00.000Z"
  }
}
```

Plan 模式审批示例 `POST /v1/workspaces/:id/chat/runs/:runId/approve-plan`：

```json
{
  "decision": {
    "action": "approve",
    "feedback": "保持现有目录结构不变"
  }
}
```

`action` 支持 `approve`（批准执行）、`modify`（携带 `feedback` 或 `modifiedSteps` 重新生成/调整计划）、`reject`（终止执行）。

### 2.4 工作区隔离记忆与产物笔记

| 方法 | 路径 | 请求 DTO | 响应 DTO |
| :--- | :--- | :--- | :--- |
| `GET` | `/v1/workspaces/:id/memory` | - | `MemoryListResponse` (`facts` + `outputs`) |
| `POST` | `/v1/workspaces/:id/memory` | `AddMemoryFactRequest` | `AddMemoryFactResponse` |
| `DELETE` | `/v1/workspaces/:id/memory/:factId` | - | `{ ok: true }` |

### 2.5 专职小助手与 24x7 IM 网关

| 方法 | 路径 | 请求 DTO | 响应 DTO |
| :--- | :--- | :--- | :--- |
| `GET` | `/v1/workspaces/:id/bots` | - | `BotsListResponse` |
| `PUT` | `/v1/workspaces/:id/bots` | `UpsertBotRequest` | `BotsListResponse` |
| `GET` | `/v1/gateways/status` | `?workspaceId=` | `GatewayStatusResponse` |
| `POST` | `/v1/gateways/toggle` | `ToggleGatewayRequest` | `ToggleGatewayResponse` |

### 2.6 定时工作流与知识连接器

| 方法 | 路径 | 请求 DTO | 响应 DTO |
| :--- | :--- | :--- | :--- |
| `GET` | `/v1/workflows` | `?workspaceId=` | `WorkflowListResponse` |
| `POST` | `/v1/workflows/:id/run` | `RunWorkflowRequest` | `RunWorkflowResponse` |
| `POST` | `/v1/workspaces/:id/connectors/sync` | `ConnectorSyncRequest` | `ConnectorSyncResponse` |

连接器同步请求体支持 `connector`: `'notion' | 'feishu' | 'evernote' | 'weread' | 'flomo'`。

### 2.7 Diff 提案与时光机快照

| 方法 | 路径 | 请求 DTO | 响应 DTO |
| :--- | :--- | :--- | :--- |
| `GET` | `/v1/workspaces/:id/proposals` | - | `ProposalListResponse` |
| `POST` | `/v1/workspaces/:id/proposals/:pid/resolve` | `ResolveProposalRequest` | `ResolveProposalResponse` |
| `POST` | `/v1/workspaces/:id/proposals/:pid/revise` | `ReviseProposalRequest` | `ReviseProposalResponse` |
| `POST` | `/v1/workspaces/:id/proposals/:pid/resolve` | `ResolveProposalRequest` | `ResolveProposalResponse` |
| `GET` | `/v1/workspaces/:id/snapshots` | - | `SnapshotListResponse` |
| `POST` | `/v1/workspaces/:id/snapshots/:snapId/rollback` | - | `RollbackSnapshotResponse` |

---

## 3. WebSocket 实时事件流 (`/v1/events`)

### 3.1 连接与生命周期

1. 调用 `POST /v1/auth/ws-ticket` 获取一次性 `ticket`。
2. 连接 `ws://127.0.0.1:47831/v1/events?ticket=<ticket>&workspaceId=<workspaceId>`。
3. 连接建立后发送 `subscribe` 帧锁定目标工作区，每隔 25 秒发送 `{ "type": "ping" }` 保活（服务端返回 `pong`）。
4. 断线重连时必须重新申请新的 `ws-ticket`，禁止复用已消费票据。

### 3.2 客户端上行帧 (`ClientWsMessage`)

```json
{ "type": "subscribe", "workspaceId": "ws_abc123" }
```

```json
{ "type": "ping" }
```

```json
{
  "type": "editor.context_sync",
  "workspaceId": "ws_abc123",
  "context": {
    "clientId": "vscode-window-1",
    "clientType": "vscode",
    "activeFilePath": "src/index.ts",
    "selectionText": "export function main() {}",
    "oneHopLinks": ["docs/ARCHITECTURE.md"],
    "updatedAt": "2026-12-06T09:12:00.000Z"
  }
}
```

### 3.3 服务端下行事件帧 (`DaemonWsEvent`)

所有帧均包含公共字段 `{ "type": string, "workspaceId"?: string, "timestamp": string }`：

| 事件类型 | 关键载荷字段 | 用途 |
| :--- | :--- | :--- |
| `run.status` | `runId`, `sessionId`, `status`, `detail?` | 运行状态流转 (`queued`/`running`/`waiting_plan_approval`/`completed`/`error`/`aborted`) |
| `run.thinking` | `runId`, `sessionId`, `thinking` | 增量或最新推理链文本（前端建议默认折叠展示） |
| `run.tool_call` | `runId`, `sessionId`, `tool`, `summary`, `targetPath?` | 实时工具调用轨迹 |
| `run.delta` | `runId`, `sessionId`, `delta`, `accumulated` | 流式回复分片与累计文本 |
| `run.completed` | `runId`, `sessionId`, `message`, `durationMs` | 最终持久化的 `ChatMessage` |
| `run.error` | `runId`, `sessionId`, `error` | 执行错误详情 |
| `run.aborted` | `runId`, `sessionId`, `partialReply?`, `partialThinking?` | 用户中止后的部分结果 |
| `plan.ready` | `runId`, `sessionId`, `proposal: PlanProposal` | Plan 模式生成结构化计划，等待客户端调用 `approve-plan` |
| `swarm.worker_update` | `runId`, `sessionId`, `update: SwarmWorkerUpdate` | Swarm 子 Worker 角色、状态、独占写文件与进度更新 |
| `goal.iteration` | `runId`, `sessionId`, `record: GoalIterationRecord` | Goal 模式每轮迭代检查项结果、快照 ID 与回滚标记 |
| `proposal.created` | `proposal: McpEditProposal` | 新的文件 Diff 修改提案进入待审队列 |
| `proposal.resolved` | `proposalId`, `status` | Diff 提案被应用 (`applied`) 或忽略 (`dismissed`) |
| `gateway.status` | `status: GatewayStatusSnapshot` | IM 网关渠道连接状态及脱敏日志更新 |
| `notice` | `notice: NoticePayload` | 跨客户端同步系统通知 |
| `pong` | - | 心跳响应 |

`plan.ready` 示例帧：

```json
{
  "type": "plan.ready",
  "workspaceId": "ws_abc123",
  "timestamp": "2026-12-06T09:15:00.000Z",
  "runId": "run_901",
  "sessionId": "sess_01",
  "proposal": {
    "runId": "run_901",
    "workspaceId": "ws_abc123",
    "goal": "重构周报模板并归档历史记录",
    "summary": "涉及 2 个文件的增量更新，风险低。",
    "steps": [
      {
        "id": "step_1",
        "title": "更新模板字段",
        "description": "补充下周风险评估小节",
        "targetFiles": ["Templates/Weekly.md"],
        "operation": "modify",
        "estimatedRisk": "low"
      }
    ],
    "affectedFiles": ["Templates/Weekly.md"],
    "risks": [],
    "markdown": "...",
    "status": "pending_approval",
    "createdAt": "2026-12-06T09:15:00.000Z",
    "updatedAt": "2026-12-06T09:15:00.000Z"
  }
}
```

---

## 4. Diff 提案与时光机安全写回流程

为保证笔记库与代码库零误改，推荐所有客户端遵循“提案 -> 审阅 -> 自动快照 -> 可回滚”闭环：

1. **发起受保护写回**：调用 `POST /v1/workspaces/:id/chat/run` 时设置 `"writeProposalMode": true`，或由 MCP 工具创建提案。
2. **实时感知提案**：客户端订阅 `/v1/events`，收到 `proposal.created` 后弹出 Diff 审阅视图（或在独立控制台「Diff 与时光机」面板展示）。
3. **行级对比与微调**：将 `proposal.targetPath` 当前内容与 `proposal.proposedContent` 做行级对比；用户可直接修改内容作为 `editedContent`。
4. **应用并自动打点**：调用 `POST /v1/workspaces/:id/proposals/:pid/resolve`（`{ "action": "apply", "editedContent": "..." }`）。Daemon 在落盘前自动创建一条 TimeMachine `SnapshotRecord` 并返回 `snapshotId`。
5. **随时一键回滚**：若对结果不满意，调用 `POST /v1/workspaces/:id/snapshots/:snapId/rollback` 即可原子恢复变更前的文件内容。

---

## 5. 第三方笔记软件与 IDE 最小适配示例

以下示例均采用标准 Fetch + WebSocket 与安全 DOM 文本接口，可直接作为插件骨架使用。

### 5.1 思源笔记 (SiYuan) 插件适配器

思源插件运行在 Electron/桌面环境中，可通过其后端或本地节点读取 `~/.synapse-agent/daemon.json`，将思源数据目录注册为 `kind: "siyuan"` 工作区并同步当前打开文档上下文：

```ts
// siyuan-synapse-adapter.ts
export interface DaemonInfo {
  host: string;
  port: number;
  token: string;
}

export class SiYuanSynapseAdapter {
  private readonly baseUrl: string;
  private readonly token: string;
  private workspaceId = '';
  private ws: WebSocket | null = null;

  constructor(info: DaemonInfo) {
    this.baseUrl = `http://${info.host}:${info.port}`;
    this.token = info.token;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.token}`,
    };
  }

  async connectWorkspace(siyuanDataDir: string, name = 'SiYuan Notebook'): Promise<string> {
    const res = await fetch(`${this.baseUrl}/v1/workspaces/register`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ basePath: siyuanDataDir, name, kind: 'siyuan' }),
    });
    const data = await res.json();
    this.workspaceId = data.workspace.id;

    const ticketRes = await fetch(`${this.baseUrl}/v1/auth/ws-ticket`, {
      method: 'POST',
      headers: this.headers(),
      body: '{}',
    });
    const { ticket } = await ticketRes.json();
    const wsUrl = this.baseUrl.replace(/^http/, 'ws') + `/v1/events?ticket=${encodeURIComponent(ticket)}&workspaceId=${encodeURIComponent(this.workspaceId)}`;
    this.ws = new WebSocket(wsUrl);
    return this.workspaceId;
  }

  syncActiveDoc(docRelPath: string, selectionText: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: 'editor.context_sync',
        workspaceId: this.workspaceId,
        context: {
          clientType: 'siyuan',
          activeFilePath: docRelPath,
          selectionText,
          updatedAt: new Date().toISOString(),
        },
      })
    );
  }

  async askAgent(prompt: string, mode: 'direct' | 'plan' | 'swarm' | 'goal' = 'direct') {
    const res = await fetch(`${this.baseUrl}/v1/workspaces/${encodeURIComponent(this.workspaceId)}/chat/run`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ prompt, mode, writeProposalMode: true }),
    });
    return res.json();
  }
}
```

### 5.2 Logseq 插件适配器

Logseq 插件（基于 `@logseq/libs`）可将当前 Graph 目录注册为 `kind: "logseq"`，在用户选中 Block 时一键发送给 Synapse Agent 并以安全 Diff 提案回写：

```ts
// logseq-synapse-adapter.ts
export async function attachLogseqGraph(
  daemonUrl: string,
  token: string,
  graphPath: string,
  graphName: string
) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };

  const regRes = await fetch(`${daemonUrl}/v1/workspaces/register`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ basePath: graphPath, name: graphName, kind: 'logseq' }),
  });
  const { workspace } = await regRes.json();

  return {
    workspaceId: workspace.id as string,
    async runOnCurrentBlock(pageFilePath: string, blockContent: string, instruction: string) {
      const res = await fetch(`${daemonUrl}/v1/workspaces/${encodeURIComponent(workspace.id)}/chat/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          prompt: instruction,
          mode: 'plan',
          writeProposalMode: true,
          editorContext: {
            clientType: 'logseq',
            activeFilePath: pageFilePath,
            selectionText: blockContent,
            updatedAt: new Date().toISOString(),
          },
        }),
      });
      return res.json();
    },
  };
}
```

### 5.3 Notion (Bridge) 同步与检索适配器

Notion 为云端工作区，推荐使用 Synapse Agent 内置的本地目录镜像 + Notion Connector 增量同步方案：将本地目录注册给 Daemon，并通过 `POST /v1/workspaces/:id/connectors/sync` 触发 Notion 拉取，再对该镜像执行 Plan / Swarm / Goal 编排。

```ts
// notion-bridge-adapter.ts
export async function syncNotionAndSummarize(
  daemonUrl: string,
  token: string,
  workspaceId: string,
  notionDatabaseId?: string
) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };

  // 1. 增量同步 Notion 页面至当前工作区
  const syncRes = await fetch(
    `${daemonUrl}/v1/workspaces/${encodeURIComponent(workspaceId)}/connectors/sync`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceId,
        connector: 'notion',
        payload: notionDatabaseId ? { targetId: notionDatabaseId } : {},
      }),
    }
  );
  const syncSummary = await syncRes.json();

  // 2. 基于最新同步的 Markdown 镜像发起任务
  const runRes = await fetch(
    `${daemonUrl}/v1/workspaces/${encodeURIComponent(workspaceId)}/chat/run`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt: '汇总本次从 Notion 同步的最新变更并提炼本周关键行动项。',
        mode: 'direct',
      }),
    }
  );

  return { syncSummary, run: await runRes.json() };
}
```

### 5.4 VS Code Extension 适配器

VS Code 扩展运行在本地 Node Extension Host 中，可以直接安全读取 `~/.synapse-agent/daemon.json`，自动注册当前打开的 `workspaceFolders[0]`（`kind: "vscode"`），并在编辑器光标/选区变化时推送 `editor.context_sync`：

```ts
// vscode-synapse-client.ts (Node Extension Host)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface DaemonConn {
  host: string;
  port: number;
  token: string;
}

export function loadDaemonConn(): DaemonConn {
  const file = path.join(os.homedir(), '.synapse-agent', 'daemon.json');
  return JSON.parse(fs.readFileSync(file, 'utf-8')) as DaemonConn;
}

export class VsCodeSynapseClient {
  private readonly conn: DaemonConn;
  private readonly baseUrl: string;
  private workspaceId = '';

  constructor(conn = loadDaemonConn()) {
    this.conn = conn;
    this.baseUrl = `http://${conn.host}:${conn.port}`;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.conn.token}`,
    };
  }

  async registerFolder(folderFsPath: string, name: string): Promise<string> {
    const res = await fetch(`${this.baseUrl}/v1/workspaces/register`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ basePath: folderFsPath, name, kind: 'vscode' }),
    });
    const data = (await res.json()) as { workspace: { id: string } };
    this.workspaceId = data.workspace.id;
    return this.workspaceId;
  }

  async runSwarmTask(prompt: string, activeRelPath: string, selectionText: string) {
    const res = await fetch(
      `${this.baseUrl}/v1/workspaces/${encodeURIComponent(this.workspaceId)}/chat/run`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          prompt,
          mode: 'swarm',
          maxSwarmConcurrency: 3,
          writeProposalMode: true,
          editorContext: {
            clientType: 'vscode',
            activeFilePath: activeRelPath,
            selectionText,
            updatedAt: new Date().toISOString(),
          },
        }),
      }
    );
    return res.json();
  }

  async listPendingProposals() {
    const res = await fetch(
      `${this.baseUrl}/v1/workspaces/${encodeURIComponent(this.workspaceId)}/proposals`,
      { headers: this.headers() }
    );
    return res.json();
  }
}
```
