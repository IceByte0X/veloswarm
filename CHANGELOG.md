# Changelog

## 1.1.0 — Obsidian Grain UI, Silky Explorer, Optical Voice & License Hardening (2026-12-24)

### Highlights
- **Obsidian Grain Flagship Default Theme (`obsidian-grain`)**: Replaced the legacy blue-purple gradient default with a matte anodized dark-charcoal palette (`#111215`–`#17181c`), studio-ivory primary actions, warm amber accents, and a static 1:1 physical-pixel monochrome film-grain layer (0% ongoing CPU). Includes automatic one-time migration for legacy default setups plus a matching warm stone-paper light mode.
- **Swiss Matrix Swarm Brand Identity**: Rolled out the minimalist dot-matrix Swarm icon across the macOS AppIcon, menu bar tray, titlebar, onboarding, and settings surfaces with automatic WebKit cache invalidation on build updates.
- **Crisp Sidebar File Explorer & Layout Streamlining**: Added hover-reveal explorer chrome, a tactile left ruler track with spring scrubber, 350ms dwell-to-expand folders, persistent drag-and-drop sibling reordering, and a Finder-style dual-pane mode (`tree | dual | flat`) with a resizable divider. Deduplicated the sidebar task list and collapsed the empty chat welcome card into a compact floating capsule by default.
- **Optical Voice Input Capsule**: Upgraded voice recording and transcription to a dark luminescent capsule displaying a live symmetric warm-gold WebAudio spectrum while recording and an optical scanline-to-text crystallization animation while transcribing (0% idle CPU, `prefers-reduced-motion` aware).
- **Open Multi-Agent Collaboration & Avatar Revival**: Removed rigid default role handcuffs, unsolicited writing-style rules, and unrequested deliverable bouncing unless explicitly configured. Fixed a WebKit canvas disposal race that caused Fleet Canvas & Inspector avatars to turn blank after switching tabs.
- **LicenseManager Security Hardening & CI Sync**: Removed runtime public-key env override, required Ed25519 signatures on online activation, added hardware device-fingerprint binding and tamper-evident trial anchors, stripped secrets from vault-sync allowlists, and resynced workspace `package-lock.json` for clean CI runs.

---

## 1.0.0 — VeloSwarm Open-Source Release (2026-12-18)

### Highlights
- **Focused 5-Entry Commercial Desktop UI + Extensions Center**: Consolidated the desktop console into 5 primary workspaces (**Swarm**, **Chat**, **Model Router**, **Vault**, **History**) with full `zh-CN` / `en-US` i18n parity, unified VeloSwarm branding, zero blocking browser dialogs, unified empty/recovery states, and on-demand lazy-loaded **Extensions & Labs** (Obsidian Bridge, IM Bots, Scheduled Workflows, Skills Hub, Memory Radar, Proposals, Today, Motion Lab).
- **3-Step First-Run Onboarding & Sandbox Demo**: Automated environment check (daemon, local CLIs, Git, browser runtime), 1-click safe sandbox repository scaffolding at `~/VeloSwarm-Demo`, and guided quick-start flows.
- **Heterogeneous Multi-Agent Swarm & Deterministic Quality Gate**: Freeform canvas, split-pane, and board views with live browser/sandbox Hover Live-Peek, one-click human takeover & handback, cross-engine dispatch, and deterministic deliverable verification before completion.
- **Isolated Git Worktree Model Arena & Shareable Report Cards**: Parallel 2–4 model comparison in isolated Git worktrees, line-anchored inline revision feedback, pre-merge Time Machine snapshots, and 1-click PNG / Markdown **Arena Report** export.
- **Bidirectional Model Router & CLI Sync**: Local OpenAI Chat/Responses <-> Anthropic Messages protocol translation with streaming SSE, multi-channel 429/503 automatic failover, and visual Diff preview / 1-click apply & restore for Claude Code, Codex, and sibling CLIs.
- **VeloVault Zero-Knowledge Autofill & Encrypted API Key Manager**: Local `scrypt(2^17)` + `AES-256-GCM` encryption, Bitwarden import, TOTP, Touch ID dual-factor export (macOS), live API key liveness/balance probes, domain-verified daemon-side blind autofill, and zero-leak audit logging.
- **Cross-Agent Session History & Smart Hibernation**: Unified scanner for Antigravity, Claude Code, and Codex local histories with project-session tree browsing, snapshot hibernation to free browser/sandbox memory, and lossless thaw/resume.
- **Deep-Sea Ocean Theme & Opt-In Mobile Remote PWA**: Curated `deep-ocean` sonar palette with physics-driven ASCII marine ambiance and an opt-in LAN/Tailscale Mobile Remote PWA (paused by default, offline QR pairing, 6-digit PIN + 256-bit Bearer token rotation, live monitor, and 1-tap approvals).
- **Open-Core Split Licensing & macOS DMG Packaging**: Applied split Open-Core licensing (`MIT` for `shared-protocol`, `agent-core`, `bridge-obsidian`, `mcp-server`; `AGPL-3.0-only` for `agent-daemon` and `agent-app`), ESM code-splitting (`-50%` entry bundle size), redacted diagnostics export (`GET /v1/diagnostics/export`), CI/Release GitHub Actions, and `npm run package:mac-dmg` (with optional Developer ID signing & notarization).

---

## 5.0.0 — Phase 3 Commercial Closure & Automation Engine (2026-12-01)
- **Feishu Docx / Wiki Connector (`FeishuBridgeClient`)**: `App ID + App Secret` `tenant_access_token` auto-cache, Wiki space & hierarchy browser, paginated Docx block -> Obsidian Markdown conversion (`feishu_doc_id` / `feishu_revision` incremental skip), and Diff-reviewed Markdown -> Docx publishing (`overwriteDocxBlocks`).
- **WeRead & Flomo Reading Importers**: Incremental per-book WeRead (`.md` / `.json`) highlight+thought importer and Flomo (`.html` / `.json`) monthly archive importer preserving nested `#tag/subtag` tags with SHA-1 deduplication and instant `LocalSearchIndex` updates.
- **Scheduled Vault Workflow Engine (`WorkflowScheduler`) & Modal**: 4 built-in templates (**Daily Knowledge Review**, **Orphan Note Linker**, **Weekly Asset Digest**, **Long-Form Writing Draft**) plus custom Markdown templates in `<workflowsFolder>/_templates/*.md`, automatic pre-write `TimeMachine` snapshots, and strict `PrivacyGuard` filtering.
- **Offline Ed25519 Pro License System (`LicenseManager`) + Trial**: Open Core MIT foundation + offline cryptographic Ed25519 license key (`SYN1.<payload>.<sig>`) verification, 1-click 14-day Pro trial toggle, optional online activation adapter, and `scripts/keygen-pro.mjs` issuer CLI.
- **Zero-Dependency Product Website (`site/`)**: Bilingual ZH/EN, Dark/Light landing page with Pain-Point comparison, interactive 4-pillar capability explorer, Open Core vs Pro pricing matrix, install guide, and FAQ.

## 4.5.0 — Phase 2 Cross-Platform Knowledge Hub (2026-12-01)
- **Local Hybrid Search Engine (`LocalSearchIndex`) & Auto-RAG**: Zero-native-C++ bilingual BM25 (CJK unigram/bigram + English suffix stemming + field weighting) persisted to `_synapse_bridge/search-index.json` with incremental updates, strict `PrivacyGuard` filtering, optional Ollama/OpenAI `/embeddings` cosine RRF hybrid rerank, and a composer **Auto-RAG** toggle chip.
- **Standalone Local MCP Server (`mcp-server/dist/synapse-mcp.mjs`)**: Zero-dependency stdio JSON-RPC 2.0 server exposing `search_vault`, `read_note`, `get_note_graph`, `list_pinned_memory`, `propose_note_edit`, and `get_bridge_status`, paired with an interactive Obsidian Diff review queue (`McpProposalStore`) and 1-click Antigravity/Claude/Cursor config snippets.
- **Evernote `.enex` Streaming Migration & AI Smart Wash**: Incremental chunked `.enex` XML parser, full ENML -> Obsidian Markdown converter (tables, checkboxes, formatting, `<pre>` code), Base64 MD5 attachment extractor, SHA-256 duplicate prevention, and optional AI cleanup + `[[wikilink]]` injection.
- **Notion Mirror Pull & Diff-Reviewed Publish**: Direct Notion REST API (`2022-06-28`) integration supporting paginated database & page mirroring with YAML property preservation and Diff-reviewed Markdown -> Notion Blocks publishing.

## 4.1.0 — Experience & Craft Polish (2026-12-01)
- **Full Bilingual Localization (ZH / EN)**: Unified every screen (`SettingsTab`, `OnboardingModal`, `ChatView`, Diagnostics, Context Menus, Notices) under `I18N` with Obsidian Sentence-case English strings and locale-matched starter prompts.
- **Session Fidelity & Live Sync**: `SessionStore` now hydrates all `truncated_fields` (`content`, `thinking`, `tool_calls`) from `transcript_full.jsonl` and formats tool summaries; `openHistorySession()` keeps 100% of messages for export while rendering the latest 40 fast; added 1-click active session sync (`↻`) and auto-refresh on window focus; persisted `artifacts` & `brainDir` across restarts.
- **Obsidian-Native Chat Ergonomics**: Clickable `[[wikilinks]]` and hover previews inside AI replies (`openLinkText` / `hover-link`), drag-and-drop Markdown notes into the composer, `Regenerate` button on latest assistant replies, instant `Copied` feedback, bulk clear for extra attached notes, `Cmd/Ctrl+Enter` send, `Escape` stop, and `ArrowUp` prompt recall.
- **Settings & CLI Controls**: Added model override inputs for `agy` (`--model` + `--effort`), `claude`, and `codex`, plus Windows command-line prompt truncation safety guard in `cli-agy.ts`.
- **Security & FBP Hardening**: Added strict vault-root path-traversal containment in `TimeMachine`, expanded `PrivacyGuard` secret patterns (Anthropic, Notion, Slack, HuggingFace, Groq), added real-time `cancelled` abort propagation + streaming status text in `NativeBridgeDaemon`, and added line-number gutters + responsive narrow-sidebar CSS for Light and Dark themes.

## 4.0.0 — Phase 1 Foundation (2026-12-01)
- Rebranded universal multi-agent product as **Synapse Bridge** (`synapse-bridge`), refactored into strict **TypeScript + esbuild** modular architecture compliant with Obsidian Community Plugin Store requirements.
- **Multi-Agent Long-Term Memory Compiler**: Compiles pinned notes simultaneously to `.agents/rules/synapse-memory.md` (Antigravity 24 KB budget), `CLAUDE.md` (managed block), `.cursor/rules/synapse-memory.mdc` (Cursor), and `AGENTS.md` (Codex / Universal).
- **Unified Multi-CLI Streaming Engines**: Native support for `agy` (Antigravity), `claude` (Claude Code via stdin + stream-json), `codex` (OpenAI Codex via exec --json), OpenAI/Ollama SSE + JSON fallback, and FBP.
- **Zero-Python Runtime**: Embedded Node.js `NativeBridgeDaemon` replaces Python watcher; 3-tier `SessionStore` (`node:sqlite` -> `sqlite3` -> direct filesystem `brain/` scan) removes all Python dependencies.
- **Privacy Firewall (`PrivacyGuard`)**: Blocks `.synapseignore` / `.agignore`, blocked folders, `private: true`, `#private`, and redacts API keys/tokens/private keys before outbound dispatch.
- **Time Machine (`TimeMachine`)**: Automatic pre-write snapshots and 1-click full rollback modal (`/rollback`).
- **3-Step First-Run Onboarding Wizard**: Auto-detects CLIs, proxy, configures rule targets and privacy folders, and runs 1-second environment diagnostics.

## 3.0.0 (2026-11-29)
- Symbiosis Edition: 24 KB Antigravity memory compiler, 1-hop wikilink expansion, visual LCS Diff modal, live brain radar, and 3-tab UI.
