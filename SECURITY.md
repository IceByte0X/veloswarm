# Security Policy

VeloSwarm handles local source repositories, model API keys, browser sessions, and encrypted user credentials. Security and local-first privacy are core design invariants.

---

## Security Architecture Summary

- **Loopback-Only Core Transport**: Both the local app server and daemon (`packages/agent-daemon`) bind exclusively to `127.0.0.1`, enforcing strict `Origin` header validation and a per-session 256-bit Bearer token stored with `0600` permissions.
- **VeloVault Zero-Knowledge Blind Autofill**: Credentials, API keys, and TOTP secrets are encrypted at rest with `scrypt` (`N=2^17`) and `AES-256-GCM`. Agents receive metadata only; plaintext credentials never enter LLM context and are injected daemon-side only after strict `eTLD+1` domain verification (with mandatory human approval on high-risk domains).
- **Privacy Firewall & Redaction**: `.synapseignore`, `private: true`, and `#private` boundaries prevent sensitive files from entering prompts or indexes, while outbound secret redaction strips common API keys and private key blocks.
- **Opt-In LAN Mobile Remote**: Disabled by default (`0` passive LAN exposure). When explicitly started by the user, requires a 6-digit pairing PIN or 256-bit Bearer token with one-click token rotation and immediate pause/stop.
- **Redacted Diagnostics Export**: `GET /v1/diagnostics/export` automatically strips all API keys, Bearer tokens, vault secrets, and local absolute paths before creating support bundles.

---

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.0.x` (current release line) | Yes |
| Legacy `< 1.0` prototypes | No |

---

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report vulnerabilities privately via one of the following channels:
1. **GitHub Security Advisories** (preferred): Use the repository's **Security -> Advisories -> Report a vulnerability** flow.
2. **Private Maintainer Contact**: If advisories are unavailable, open a minimal issue asking for a private security contact channel without disclosing exploit details.

When reporting, please include:
- A clear description of the vulnerability and potential impact (e.g., plaintext secret exposure, origin bypass, path traversal, privilege escalation).
- Minimal reproduction steps or a proof-of-concept test case.
- Affected OS, Node.js version, and VeloSwarm version (attach redacted diagnostics if helpful).

We aim to acknowledge reports within **48 hours** and provide a remediation plan or patch timeline within **7 days**.
