<p align="center">
  <img src="assets/banner.png" alt="VeloSwarm 1.0 Banner" width="100%" />
</p>

<h1 align="center">VeloSwarm 1.0</h1>

<p align="center">
  <strong>Local Multi-Agent Command Center & Zero-Knowledge Workspace</strong><br/>
  Orchestrate Antigravity, Claude Code, Codex, Ollama, and OpenAI/Anthropic-compatible models from a single local desktop workspace with isolated Git worktree comparisons, bidirectional model routing, zero-knowledge browser autofill, and cross-agent session takeover.
</p>

<p align="center">
  <a href="README.md">中文</a> · <strong>English</strong> · <a href="docs/OPEN_SOURCE_LAUNCH.md">Open-Core Guide</a> · <a href="CONTRIBUTING.md">Contributing</a> · <a href="SECURITY.md">Security</a> · <a href="CHANGELOG.md">Changelog</a>
</p>

---

## VeloSwarm in 10 Seconds

Developers running multiple AI CLIs, upstream API relays, and browser scripts often end up juggling fragmented terminals and fragile credential files. VeloSwarm consolidates those workflows into five core local workspaces running strictly on `127.0.0.1`:

| Core Module | Focus |
| :--- | :--- |
| **Swarm** | Heterogeneous multi-agent dispatch, role squads, isolated Git worktree Model Arena, deterministic deliverable quality gates, and shareable Arena Report cards. |
| **Chat** | Fast single-model conversation, local tool execution, image attachments, and one-sentence escalation into a coordinated multi-agent run. |
| **Model Router** | Local bidirectional protocol gateway (OpenAI Chat / Responses <-> Anthropic Messages with streaming SSE), automatic 429/503 failover, and one-click Claude Code / Codex CLI sync. |
| **Vault** | VeloVault local AES-256-GCM + scrypt credential store with domain-verified daemon-side blind autofill so plaintext passwords never reach model context. |
| **History** | Unified scanner for local Antigravity, Claude Code, and Codex sessions with search, digest inspection, and one-click session resume. |

Clean mode displays only these five core entries by default. Optional modules live under **Extensions & Labs** in Settings and can be enabled or hidden at any time: Obsidian Knowledge Hub (`packages/bridge-obsidian`), IM Bots (Feishu, Telegram, Discord, Slack), Scheduled Workflows, Skills Hub, Long-Term Memory Radar, Change Proposals, Today Workspace, and Motion Lab.

---

## 3-Minute Quickstart

### Requirements

- **Node.js** 20+
- **Git** 2.30+ (used for isolated `git worktree` sandboxes in Model Arena)
- **OS**: macOS 13+ ships a native `VeloSwarm.app` & `.dmg`; Windows 10/11 ships a self-contained `.exe` installer (bundled Node.js runtime, chromeless Edge/Chrome app window & system tray) plus a portable `.zip`; Linux runs via the local web console server

### Install & Build

```bash
# 1. Install dependencies
npm install

# 2. Build all workspace packages (protocol, core, daemon, desktop app, Obsidian bridge, MCP server)
npm run build:all

# 3. Install the native macOS bundle to /Applications/VeloSwarm.app
npm run install:mac-app

# 4. Optional: package distributable macOS DMG and Windows x64 installer (.exe + Portable .zip)
npm run package:mac-dmg
npm run package:win
```

To launch the local browser console on Linux, Windows, or during macOS development:

```bash
npm run start:app-web
```

### Built-In Onboarding & Sandbox Demo (`~/VeloSwarm-Demo`)

First launch walks through a 3-step local setup:

1. **Environment Check**: Scans local daemon health, installed Agent CLIs, Git, and browser runtime, offering direct remediation steps for anything missing.
2. **Project Binding**: Open any local repository, or click **Load Built-in Sandbox Demo** to scaffold a lightweight TypeScript repository with unit tests at `~/VeloSwarm-Demo` (never overwrites existing files).
3. **First Flow**: Jump straight into a Model Arena diff run, a 429-resilient CLI Router pool, or a Zero-Knowledge Vault setup.

---

## Key Capabilities

### Heterogeneous Multi-Agent Dispatch & Deterministic Quality Gate

Dispatch different specialist models in parallel across research, implementation, review, and verification roles. Switch between freeform canvas, split-pane, and board views, step in whenever a worker hits an approval checkpoint, and rely on a deterministic deliverable quality gate that checks actual output files, command exit statuses, and diff summaries before accepting a run as complete.

### Isolated Git Worktree Model Arena & Shareable Report Cards

Run 2 to 4 engines against the same task simultaneously. Each candidate receives an isolated `git worktree` so the main working tree stays untouched. Compare line-level `+ins / -del` stats, inspect file-by-file diffs, and send line-anchored revision feedback back to a specific candidate inside its preserved worktree.

Export results as a shareable **Arena Report** (downloadable PNG card, clipboard image, or Markdown summary). Adopting a winner automatically captures a Time Machine rollback snapshot before merging and removes all temporary worktrees.

### Bidirectional Model Router, 429/503 Failover & One-Click CLI Sync

The embedded local router translates between OpenAI Chat / Responses and Anthropic Messages APIs in real time (including streaming SSE). Group upstream endpoints into prioritized pools so 429 rate limits and 503 outages fail over automatically. For Claude Code and Codex CLI, preview config diffs visually, apply local routing in one click, and restore original configuration without data loss.

### VeloVault Zero-Knowledge Domain-Verified Autofill

Credentials and TOTP secrets are encrypted at rest with AES-256-GCM and scrypt (with Bitwarden import support). Agents only see sanitized entry metadata. When browser login is requested, the local daemon verifies that the active browser tab matches the entry's registered domain and injects credentials directly into the page without exposing plaintext secrets to model prompts. High-risk domains require explicit human approval.

### Cross-Agent Session History Takeover & Opt-In Mobile Remote

Scan local session archives from Claude Code, Codex, and Antigravity from one panel, review structured turn digests, and resume stalled or partial work directly inside VeloSwarm.

When you step away from your desk, VeloSwarm also includes an opt-in **LAN Mobile Remote PWA** (paused by default with zero passive LAN exposure, paired via offline QR + 6-digit PIN and rotatable 256-bit Bearer token) alongside the **Deep Ocean** sonar theme.

---

## Architecture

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

### Visual Previews

| Area | Preview | Notes |
| :--- | :--- | :--- |
| Overview & Core Modules | ![VeloSwarm Features](assets/features.png) | Multi-engine coordination, local model routing, and desktop console overview |
| Worktree Diff Review | ![Diff Review](assets/preview-diff-review.png) | Side-by-side candidate diff inspection with pre-merge Time Machine snapshots |
| Knowledge & Memory Extension | ![Memory Radar](assets/preview-memory-radar.png) | Optional Extensions & Labs view for hybrid search and wikilink graphs |

> Dedicated VeloSwarm 1.0 screenshot slots (`assets/v1-swarm-canvas.png`, `assets/v1-arena-report.png`, `assets/v1-model-router.png`, `assets/v1-vault-autofill.png`) will be populated from the clean `~/VeloSwarm-Demo` workspace before final release tagging.

---

## Repository Layout

- `packages/shared-protocol`: Host-agnostic domain types, REST / WebSocket / Fleet / Model Router contracts
- `packages/agent-core`: Orchestration runtime, CLI/API adapters, Git worktree isolation, ModelGateway, VeloVault, and hybrid search
- `packages/agent-daemon`: Local `127.0.0.1` daemon, FleetManager, quality gate, terminal bridge, redacted diagnostics, and MCP SSE server
- `packages/agent-app`: VeloSwarm desktop/web UI, split-chunk bundler, local app server, and native macOS bundle builder
- `packages/bridge-obsidian`: Optional Obsidian vault bridge plugin
- `mcp-server`: Zero-dependency standalone stdio MCP server

---

## Security & Privacy Guarantees

- **Loopback-Only Transport**: Both the app server and daemon bind exclusively to `127.0.0.1`, enforcing Origin checks and per-session Bearer tokens on REST, WebSocket, and MCP SSE routes.
- **Privacy Firewall & Redaction**: Enforces `.synapseignore`, `private: true`, and `#private` boundaries and redacts common API keys, tokens, and private keys before prompts leave the machine.
- **Time Machine Snapshots**: Captures automatic pre-write snapshots before batch edits, diff applies, or Arena merges for one-click rollback.
- **Redacted Diagnostics Export**: `GET /v1/diagnostics/export` (available in Settings -> About & Diagnostics) strips all API keys, Bearer tokens, vault secrets, and local absolute paths for safe GitHub issue reporting.
- **Verification Suite**: Run `npm run typecheck`, `npm run test:all`, and `npm run audit:security` to verify type safety, runtime behavior, and security hygiene locally.

---

## Licensing & Open-Core Architecture

All local single-user capabilities ship unlocked in VeloSwarm Community with no license key required. This repository uses a split Open-Core license model (see [LICENSE](LICENSE)):

- **MIT License** ([LICENSE-MIT](LICENSE-MIT)): `packages/shared-protocol`, `packages/agent-core`, `packages/bridge-obsidian`, and `mcp-server`
- **GNU AGPL v3.0** ([LICENSE-AGPL-3.0](LICENSE-AGPL-3.0)): `packages/agent-daemon` and `packages/agent-app`
- **Enterprise Extensions (planned in an isolated `ee/` directory)**: Shared team gateway (`team_gateway`), shared team vault (`team_vault`), tamper-evident audit logs (`enterprise_audit`), and SSO (`sso_auth`)

See [docs/OPEN_SOURCE_LAUNCH.md](docs/OPEN_SOURCE_LAUNCH.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) for commercial licensing, macOS notarization, contribution rules, and vulnerability reporting.
