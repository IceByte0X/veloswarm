# Contributing to VeloSwarm

Thank you for your interest in contributing to **VeloSwarm**. This guide covers local setup, repository boundaries, coding redlines, and how to submit changes cleanly.

---

## 1. Local Development Setup

### Prerequisites
- **Node.js** 20+ (CI runs Node 22)
- **Git** 2.30+ (required for isolated `git worktree` sandboxes in Model Arena)
- **macOS 13+** with Xcode Command Line Tools if you are modifying `packages/agent-app/native/` or packaging `.app`/`.dmg`

### Commands

```bash
# Install dependencies
npm install

# Type-check all 5 workspace packages
npm run typecheck

# Build all packages (protocol, core, daemon, app, Obsidian bridge, MCP server, themes)
npm run build:all

# Run the full automated test suite
npm run test:all

# Run security, privacy, and Open-Core compliance audit
npm run audit:security

# Launch local web console during development
npm run start:app-web

# macOS: build and install /Applications/VeloSwarm.app
npm run install:mac-app

# macOS: package distributable DMG (supports optional Developer ID signing & notarization)
npm run package:mac-dmg
```

---

## 2. Repository Architecture

| Path | License | Responsibility |
| :--- | :--- | :--- |
| `packages/shared-protocol` | MIT | Host-agnostic types, REST DTOs, WS event frames, Fleet & Model Router contracts |
| `packages/agent-core` | MIT | Orchestrators, CLI/API adapters, Git Worktree isolation, ModelGateway, VeloVault, search index |
| `packages/bridge-obsidian` | MIT | Optional Obsidian thin client plugin |
| `mcp-server` | MIT | Zero-dependency standalone stdio MCP server |
| `packages/agent-daemon` | AGPL-3.0-only | Local `127.0.0.1` HTTP/WS daemon, FleetManager, quality gate, Mobile Remote bridge, MCP SSE |
| `packages/agent-app` | AGPL-3.0-only | Desktop/Web console UI, code-split bundler, and native macOS/Windows launchers |

---

## 3. Non-Negotiable Engineering Redlines

All pull requests are verified in CI against the following rules:

1. **Zero Unsafe DOM / Dynamic Execution**: Never use raw HTML string-injection properties or dynamic script evaluation APIs (enforced by `npm run audit:security`). Build DOM trees via `el()` and `replaceContent()` in `packages/agent-app/src/web/dom.ts`.
2. **Zero UI Emojis in Code/CSS**: Do not place raw Unicode emoji glyphs in `.ts`, `.js`, or `.css` source files; use the vector icon helpers in `packages/agent-app/src/web/icons.ts`.
3. **Zero Non-Bridge `obsidian` Imports**: Only `packages/bridge-obsidian` may import from `obsidian`.
4. **Zero Blocking Browser Dialogs**: Never call `alert()`, `confirm()`, or `prompt()` in frontend views; use in-app modals or inline confirmations.
5. **Bilingual Parity (`zh-CN` / `en-US`)**: Every new key added to `DICT_ZH` in `packages/agent-app/src/web/i18n.ts` must also be added to `DICT_EN` (enforced by `v1-commercial-smoke.test.mjs`).
6. **Open-Core Boundary**: Never introduce static imports referencing `ee/` inside `packages/` or `mcp-server/`.
7. **Privacy & Security**: Never commit personal paths, real API keys, private keys, or test credentials. Keep daemon listeners strictly bound to `127.0.0.1` unless explicitly opt-in (such as the paused-by-default Mobile Remote bridge).

---

## 4. Submitting a Pull Request

1. Fork the repository and create a focused feature or fix branch.
2. Add or update unit/integration tests covering your changes.
3. Verify all four gates pass locally:
   ```bash
   npm run typecheck && npm run build:all && npm run test:all && npm run audit:security
   ```
4. Open a pull request using the PR template and clearly describe the user-visible impact.

### Licensing Note
By submitting a contribution to a package in this repository, you agree that your contribution is licensed under that package's license (MIT for ecosystem/protocol packages, AGPL-3.0-only for `agent-daemon` and `agent-app`). See `LICENSE` and `docs/OPEN_SOURCE_LAUNCH.md` for details.
