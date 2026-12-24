# VeloSwarm 1.0 Open-Core Release & Compliance Guide

This guide documents the licensing transition plan, commercial directory isolation boundary, macOS signing and notarization pipeline, and pre-launch hygiene verification required before publishing VeloSwarm 1.0.

> Status: The split-license layout (`LICENSE`, `LICENSE-MIT`, `LICENSE-AGPL-3.0`, and per-package `package.json` license fields) and CI/audit `ee/` boundary enforcement have been applied in this repository. Before tagging a public release, verify whether your legal policy prefers keeping **AGPL-3.0-only** or substituting **ELv2 / BSL 1.1** for `packages/agent-daemon` and `packages/agent-app`.

---

## 1. Open-Core Product Boundary

VeloSwarm follows a local-first Open-Core model:

- **Community Edition (Single-User Local)**: Ships every personal capability unlocked with no activation key required. This includes the Swarm canvas, heterogeneous multi-agent dispatch, deterministic deliverable quality gate, isolated Git worktree Model Arena and shareable report cards, local Model Router with 429/503 failover and CLI sync, VeloVault zero-knowledge autofill, cross-agent session history takeover, and optional extensions.
- **Commercial / Enterprise Edition (`ee/`)**: Targets multi-user organizations that require centralized governance, shared credentials, pooled team quotas, compliance audit trails, and enterprise identity federation.

---

## 2. License Strategy & Migration Diff Plan

To encourage protocol, plugin, and MCP ecosystem adoption while preventing closed-source white-label reselling of the VeloSwarm desktop app and orchestration daemon, adopt a split-license monorepo layout.

### Recommended Per-Package License Matrix

| Package | Workspace Path | Recommended License | Rationale |
| :--- | :--- | :--- | :--- |
| `@synapse/shared-protocol` | `packages/shared-protocol` | **MIT** | Enables third-party SDKs, protocol adapters, and external clients without copyleft friction. |
| `synapse-mcp-server` | `mcp-server` | **MIT** | Maximizes compatibility with standard stdio MCP hosts and community integrations. |
| `@synapse/bridge-obsidian` | `packages/bridge-obsidian` | **MIT** | Keeps the Obsidian bridge aligned with Obsidian Community Plugin store expectations. |
| `@synapse/agent-core` | `packages/agent-core` | **MIT** (or **AGPL-3.0-only**) | Keep **MIT** if shared with `bridge-obsidian` standalone fallback; move orchestration-specific internals to `agent-daemon` or dual-license if protecting core runtime IP. |
| `@synapse/agent-daemon` | `packages/agent-daemon` | **AGPL-3.0-only** *(or Elastic License 2.0 / BSL 1.1)* | Prevents hosted SaaS wrapping or proprietary rebranding of the local orchestration server without source disclosure or a commercial license. |
| `@synapse/agent-app` | `packages/agent-app` | **AGPL-3.0-only** *(or Elastic License 2.0 / BSL 1.1)* | Protects the VeloSwarm native macOS bundle and web command center against white-label reselling. |

### Alternative Source-Available Option

If enterprise legal teams prefer avoiding AGPL-3.0 altogether, substitute **Elastic License 2.0 (ELv2)** or **Business Source License 1.1 (BSL 1.1, converting to Apache-2.0 after 3–4 years)** for `packages/agent-daemon` and `packages/agent-app`. Both permit free self-hosting and source inspection while prohibiting competing commercial redistribution.

### Contributor License Agreement (CLA)

Before accepting external pull requests into AGPL-licensed packages, require a lightweight CLA or Apache-style inbound-outbound agreement so maintainers retain the right to distribute dual-licensed Commercial / Enterprise builds.

### Proposed Migration Diffs (For Maintainer Approval)

#### A. Root `LICENSE` and Dual-License Notice

Keep a copy of the MIT text at `LICENSE-MIT` (referenced by MIT packages) and place the full AGPL-3.0 text at `LICENSE-AGPL-3.0`, updating root `LICENSE` to clarify package boundaries:

```diff
--- a/LICENSE
+++ b/LICENSE
@@ -1,21 +1,22 @@
-MIT License
-
-Copyright (c) 2026 Antigravity Community
-
-Permission is hereby granted, free of charge, to any person obtaining a copy
-...
+VeloSwarm Multi-License Notice
+
+Copyright (c) 2026 VeloSwarm Contributors
+
+Unless otherwise noted inside an individual package directory:
+
+1. Ecosystem & Protocol Packages (MIT License — see LICENSE-MIT):
+   - packages/shared-protocol
+   - packages/bridge-obsidian
+   - mcp-server
+
+2. Core Runtime & Desktop Console (GNU AGPL v3.0 — see LICENSE-AGPL-3.0):
+   - packages/agent-daemon
+   - packages/agent-app
+   - (Optional: packages/agent-core, if separated from MIT bridge fallback)
+
+3. Commercial & Enterprise Extensions:
+   - Any files under ee/ are governed by COMMERCIAL_LICENSE.md and require
+     a valid VeloSwarm Enterprise license.
+
+Commercial dual-licensing inquiries: licensing@veloswarm.dev
```

#### B. Per-Package `package.json` License Metadata

```diff
--- a/packages/shared-protocol/package.json
+++ b/packages/shared-protocol/package.json
@@ -2,6 +2,7 @@
   "name": "@synapse/shared-protocol",
   "version": "6.0.0",
+  "license": "MIT",
   "description": "Host-agnostic domain types, adapters, REST DTOs, and WebSocket event frames for Synapse Agent",
```

```diff
--- a/mcp-server/package.json
+++ b/mcp-server/package.json
@@ -2,6 +2,7 @@
   "name": "synapse-mcp-server",
   "version": "5.0.0",
+  "license": "MIT",
   "description": "Zero-dependency local MCP stdio server for Synapse Bridge Obsidian Second Brain",
```

```diff
--- a/packages/bridge-obsidian/package.json
+++ b/packages/bridge-obsidian/package.json
@@ -2,6 +2,7 @@
   "name": "@synapse/bridge-obsidian",
   "version": "6.0.0",
+  "license": "MIT",
   "private": true,
```

```diff
--- a/packages/agent-daemon/package.json
+++ b/packages/agent-daemon/package.json
@@ -2,6 +2,7 @@
   "name": "@synapse/agent-daemon",
   "version": "6.0.0",
+  "license": "AGPL-3.0-only",
   "description": "Local-first 24x7 Synapse Agent HTTP/WebSocket daemon, multi-workspace orchestrator, IM gateway, workflow scheduler, and MCP SSE bridge",
```

```diff
--- a/packages/agent-app/package.json
+++ b/packages/agent-app/package.json
@@ -2,6 +2,7 @@
   "name": "@synapse/agent-app",
   "version": "6.0.0",
+  "license": "AGPL-3.0-only",
   "description": "Synapse Agent standalone Desktop Web Control Console, local app server, and native tray launchers",
```

```diff
--- a/package.json
+++ b/package.json
@@ -51,7 +51,7 @@
     "pkm",
     "second-brain"
   ],
-  "license": "MIT",
+  "license": "SEE LICENSE IN LICENSE",
   "devDependencies": {
```

---

## 3. Future `ee/` Commercial Directory Isolation

Enterprise code must never leak into Community builds or require commercial dependencies to compile the open-source repository.

### Workspace Layout

```text
synapse-agent/
  packages/
    shared-protocol/    # Public types & ProFeatureId contract
    agent-core/         # Community core + offline Ed25519 LicenseManager
    agent-daemon/       # Community local daemon + optional EE extension hook
    agent-app/          # Community UI + Settings license slot
    bridge-obsidian/    # Community Obsidian plugin
  mcp-server/           # Community stdio MCP server
  ee/                   # Proprietary workspace (separate private git submodule or release overlay)
    package.json        # "license": "SEE LICENSE IN COMMERCIAL_LICENSE.md", "private": true
    src/
      index.ts          # registerEnterpriseModules(ctx)
      team-gateway.ts   # Feature: team_gateway
      team-vault.ts     # Feature: team_vault
      audit-log.ts      # Feature: enterprise_audit
      sso-auth.ts       # Feature: sso_auth
```

### Feature ID Mapping

`packages/shared-protocol/src/types.ts` already reserves the four enterprise `ProFeatureId` identifiers:

| `ProFeatureId` | Responsibility in `ee/` | Community Fallback Behavior |
| :--- | :--- | :--- |
| `team_gateway` | Shared multi-user model router pools, per-seat rate limits, and team cost budgets. | Local single-user Model Router remains fully functional. |
| `team_vault` | Encrypted team-shared credential collections with RBAC approval policies. | Local personal VeloVault remains fully functional. |
| `enterprise_audit` | Tamper-evident SIEM / JSONL export of agent tool invocations, diffs, and vault fills. | Local session history and redacted diagnostics export remain available. |
| `sso_auth` | SAML 2.0 / OIDC login and SCIM seat provisioning for organization deployments. | Local `127.0.0.1` Bearer-token security requires no account login. |

### Zero-Contamination Engineering Rules

1. **Dynamic Extension Loader**: `packages/agent-daemon` checks `process.env.VELOSWARM_EDITION === 'enterprise'` and resolves `ee/dist/index.mjs` at runtime only when present. When `ee/` is deleted from the tree, `npm run typecheck`, `npm run build:all`, and `npm run test:all` must succeed without modification.
2. **Offline Ed25519 License Verification**: `packages/agent-core/src/licensing/license-manager.ts` verifies signed keys offline using an immutable compiled-in SPKI public key (runtime environment override is intentionally disabled), enforces optional hardware device-fingerprint binding and tamper-evident trial anchors, and requires Ed25519-signed tokens for online activation. Never commit any signing private key into the repository.
3. **CI Import Boundary Check**: Enforce in CI that no file under `packages/` or `mcp-server/` contains a static import path referencing `ee/`.

---

## 4. macOS Distribution, Code Signing & Notarization Runbook

Unsigned `.app` and `.dmg` builds trigger macOS Gatekeeper warnings when downloaded from GitHub Releases. Follow these steps on a macOS build host with Xcode Command Line Tools installed.

### Prerequisites

- Active Apple Developer Program membership.
- A valid **Developer ID Application** certificate and private key imported into your macOS login keychain (or CI temporary keychain).
- An App-Specific Password generated at `appleid.apple.com` for `xcrun notarytool`.

### Step 1: Identify Your Signing Certificate

```bash
security find-identity -v -p codesigning
```

Copy the full identity string, for example:

```bash
export APPLE_SIGN_IDENTITY="Developer ID Application: Example Corp (TEAMID1234)"
```

### Step 2: Store Notarization Credentials in Keychain (One-Time Setup)

Use `xcrun notarytool store-credentials` so your Apple ID password never sits in shell history or scripts:

```bash
xcrun notarytool store-credentials "VeloSwarmNotary" \
  --apple-id "release@example.com" \
  --team-id "TEAMID1234" \
  --password "xxxx-xxxx-xxxx-xxxx"
```

Then export the profile name:

```bash
export APPLE_NOTARY_PROFILE="VeloSwarmNotary"
```

### Step 3: Build, Sign, Package, Notarize & Staple the DMG

```bash
npm run package:mac-dmg
```

When `APPLE_SIGN_IDENTITY` is set, the packager signs the nested daemon/runtime binaries and `VeloSwarm.app` with Hardened Runtime (`--options runtime --timestamp`) before creating the compressed `.dmg` and signing the disk image. When `APPLE_NOTARY_PROFILE` is also set, it submits the DMG via `xcrun notarytool submit --wait` and staples the ticket via `xcrun stapler staple`.

If neither variable is set, `npm run package:mac-dmg` still produces a locally testable unsigned DMG for internal QA.

### Step 4: Post-Build Verification

Run these three checks before uploading the DMG to GitHub Releases:

```bash
# 1. Verify deep code signature inside the app bundle
codesign --verify --deep --strict --verbose=2 "packages/agent-app/dist/VeloSwarm.app"

# 2. Verify Gatekeeper acceptance on the packaged DMG
spctl --assess --type open --context context:primary-signature -vv dist/VeloSwarm-*.dmg

# 3. Verify stapled notarization ticket
xcrun stapler validate dist/VeloSwarm-*.dmg
```

Compute and publish SHA-256 checksums alongside the release asset:

```bash
shasum -a 256 dist/VeloSwarm-*.dmg > dist/SHA256SUMS.txt
```

---

## 5. Pre-Launch Privacy & Hygiene Checklist

Complete every item before tagging a public release:

- [ ] **Security & Compliance Audit**: Run `npm run audit:security` and confirm `AUDIT CLEAN` (0 personal path or handle leaks, 0 unsafe DOM injection calls, 0 dynamic code execution calls, 0 UI emojis).
- [ ] **Typecheck & Full Test Suite**: Run `npm run typecheck`, `npm run build:all`, and `npm run test:all` (including `packages/agent-daemon/tests/v1-commercial-smoke.test.mjs`).
- [ ] **Strip Untracked Scratch Files**: Run `git status --short --ignored` and delete or archive any local draft notes, presentation outlines, `reports/`, or local `_synapse_bridge/` workspace state so no personal project names or scratch transcripts are bundled into source archives.
- [ ] **Verify Redacted Diagnostics Output**: Start VeloSwarm with at least one registered workspace and one configured Model Router API key, call `GET /v1/diagnostics/export` (or click **Export Redacted Diagnostics** in Settings -> About & Diagnostics), and inspect the JSON to verify:
  - `report.product === "VeloSwarm"`
  - Zero API keys, Bearer tokens, or Vault passphrases appear anywhere in the payload
  - Zero local absolute paths or private workspace names appear anywhere in the payload
- [ ] **Fresh-Machine Onboarding Test**: On a clean macOS user account (or clean home directory), launch `VeloSwarm.app`, run the 3-step onboarding flow, click **Load Built-in Sandbox Demo** (`~/VeloSwarm-Demo`), and verify Swarm, Chat, Model Router, Vault, and History all render cleanly in both `zh-CN` and `en-US`.
- [ ] **License & Third-Party Notices**: Confirm the approved `LICENSE` diff from Section 2 has been committed, third-party notice files match `package-lock.json`, and no secret keys exist in git history (`git log --all -S "BEGIN PRIVATE KEY"`).
