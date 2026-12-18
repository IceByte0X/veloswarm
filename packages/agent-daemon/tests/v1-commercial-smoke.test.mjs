import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startAgentDaemon } from '../dist/daemon.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function authHeaders(token, extra = {}) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

function rawHttpGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: rawPath,
        method: 'GET',
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf-8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function walkTsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkTsFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strip line and block comments while preserving string/template literals
 * so URLs like "https://..." inside strings are never misclassified as comments.
 */
function stripTsComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let state = 'code'; // code | single | double | template | lineComment | blockComment

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'lineComment';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'blockComment';
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = 'single';
        out += ch;
        i += 1;
        continue;
      }
      if (ch === '"') {
        state = 'double';
        out += ch;
        i += 1;
        continue;
      }
      if (ch === '`') {
        state = 'template';
        out += ch;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    if (state === 'lineComment') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      }
      i += 1;
      continue;
    }

    if (state === 'blockComment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += ' ';
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
      continue;
    }

    if (state === 'single') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") state = 'code';
      i += 1;
      continue;
    }

    if (state === 'double') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') state = 'code';
      i += 1;
      continue;
    }

    if (state === 'template') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '`') state = 'code';
      i += 1;
      continue;
    }
  }
  return out;
}

function extractConstObjectKeys(source, constName) {
  const declRe = new RegExp(`const\\s+${constName}\\b[^=]*=\\s*\\{`);
  const match = declRe.exec(source);
  assert.ok(match, `Could not locate ${constName} declaration in i18n.ts`);
  const startIdx = match.index + match[0].length;
  let depth = 1;
  let i = startIdx;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    i += 1;
  }
  const block = stripTsComments(source.slice(startIdx, i - 1));
  const keys = new Set();
  const keyRe = /['"]([a-zA-Z0-9_.-]+)['"]\s*:/g;
  let km;
  while ((km = keyRe.exec(block)) !== null) {
    keys.add(km[1]);
  }
  return keys;
}

describe('VeloSwarm 1.0 Commercial Release Smoke & Hygiene Gates', () => {
  it('1. GET /v1/diagnostics/export returns VeloSwarm report with zero secret/path leaks', async () => {
    const stateDir = makeTempDir('vs-diag-state-');
    const uniqueSuffix = crypto.randomBytes(6).toString('hex');
    const secretWorkspaceFolder = `private-client-project-${uniqueSuffix}`;
    const secretWorkspaceName = `Confidential Client Repo ${uniqueSuffix}`;
    const secretWorkspaceDir = path.join(makeTempDir('vs-diag-ws-'), secretWorkspaceFolder);
    fs.mkdirSync(secretWorkspaceDir, { recursive: true });
    fs.writeFileSync(path.join(secretWorkspaceDir, 'README.md'), '# Private\n', 'utf-8');

    const secretApiKey = `sk-veloswarm-diag-secret-${uniqueSuffix}-XYZ987`;

    const daemon = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
    });

    try {
      const wsRes = await fetchJson(`${daemon.url}/v1/workspaces`, {
        method: 'POST',
        headers: authHeaders(daemon.token),
        body: JSON.stringify({
          basePath: secretWorkspaceDir,
          name: secretWorkspaceName,
          kind: 'folder',
        }),
      });
      assert.equal(wsRes.status, 200, `Expected workspace register 200, got ${wsRes.status}: ${wsRes.text}`);

      const poolRes = await fetchJson(`${daemon.url}/v1/gateway/pools`, {
        method: 'PUT',
        headers: authHeaders(daemon.token),
        body: JSON.stringify({
          pools: [
            {
              id: 'diag-secret-pool',
              name: 'Secret Provider Pool',
              isDefault: true,
              channels: [
                {
                  id: 'ch-secret-1',
                  name: 'Secret Channel',
                  protocol: 'openai',
                  baseUrl: 'https://api.example.invalid/v1',
                  apiKey: secretApiKey,
                  priority: 1,
                  enabled: true,
                },
              ],
            },
          ],
        }),
      });
      assert.equal(poolRes.status, 200, `Expected pools PUT 200, got ${poolRes.status}: ${poolRes.text}`);

      const diagRes = await fetchJson(`${daemon.url}/v1/diagnostics/export`, {
        method: 'GET',
        headers: authHeaders(daemon.token),
      });
      assert.equal(diagRes.status, 200, `Expected diagnostics 200, got ${diagRes.status}: ${diagRes.text}`);
      assert.equal(diagRes.json?.ok, true);
      assert.equal(diagRes.json?.report?.product, 'VeloSwarm');
      assert.ok(diagRes.json.report.workspaceCount >= 1);
      assert.ok(diagRes.json.report.gatewayPoolCount >= 1);
      assert.equal(typeof diagRes.json.report.redactionNotice, 'string');

      const raw = diagRes.text;
      assert.ok(!raw.includes(secretApiKey), 'Diagnostics export must never leak API keys');
      assert.ok(!raw.includes(daemon.token), 'Diagnostics export must never leak daemon Bearer token');
      assert.ok(!raw.includes(secretWorkspaceDir), 'Diagnostics export must never leak workspace absolute paths');
      assert.ok(!raw.includes(secretWorkspaceFolder), 'Diagnostics export must never leak workspace folder names');
      assert.ok(!raw.includes(secretWorkspaceName), 'Diagnostics export must never leak private workspace names');
      assert.ok(!raw.includes(stateDir), 'Diagnostics export must never leak daemon stateDir path');
    } finally {
      await daemon.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(path.dirname(secretWorkspaceDir), { recursive: true, force: true });
    }
  });

  it('2. POST /v1/workspaces/create-demo scaffolds VeloSwarm Demo safely without deleting pre-existing files', async () => {
    const stateDir = makeTempDir('vs-demo-state-');
    const demoRoot = path.join(os.homedir(), 'VeloSwarm-Demo');
    const existedBefore = fs.existsSync(demoRoot);
    const readmePath = path.join(demoRoot, 'README.md');
    const calcPath = path.join(demoRoot, 'src', 'calc.ts');
    const prevReadmeContent = existedBefore && fs.existsSync(readmePath)
      ? fs.readFileSync(readmePath, 'utf-8')
      : null;

    const daemon = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
    });

    try {
      const res = await fetchJson(`${daemon.url}/v1/workspaces/create-demo`, {
        method: 'POST',
        headers: authHeaders(daemon.token),
        body: JSON.stringify({}),
      });

      assert.equal(res.status, 200, `Expected create-demo 200, got ${res.status}: ${res.text}`);
      assert.equal(res.json?.ok, true);
      assert.equal(res.json?.workspace?.name, 'VeloSwarm Demo');
      assert.equal(path.resolve(res.json?.path || ''), path.resolve(demoRoot));
      assert.ok(fs.existsSync(readmePath), 'Demo README.md should exist');
      assert.ok(fs.existsSync(calcPath), 'Demo src/calc.ts should exist');

      if (prevReadmeContent !== null) {
        assert.equal(
          fs.readFileSync(readmePath, 'utf-8'),
          prevReadmeContent,
          'Pre-existing user README.md in ~/VeloSwarm-Demo must not be overwritten'
        );
      }
    } finally {
      await daemon.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      if (!existedBefore) {
        fs.rmSync(demoRoot, { recursive: true, force: true });
      }
    }
  });

  it('3. Frontend static hygiene gates: zero blocking dialogs, zero legacy jargon, full i18n parity', () => {
    const webSrcDir = path.join(REPO_ROOT, 'packages', 'agent-app', 'src', 'web');
    const tsFiles = walkTsFiles(webSrcDir);
    assert.ok(tsFiles.length > 0, 'Expected TypeScript files under packages/agent-app/src/web');

    // 3a. Zero alert(, confirm(, prompt( outside comments
    const blockingDialogRe = /(?<![.\w$])(?:window\.)?(alert|confirm|prompt)\s*\(/g;
    const dialogViolations = [];
    for (const file of tsFiles) {
      const stripped = stripTsComments(fs.readFileSync(file, 'utf-8'));
      const lines = stripped.split(/\r?\n/);
      lines.forEach((line, idx) => {
        blockingDialogRe.lastIndex = 0;
        const m = blockingDialogRe.exec(line);
        if (m) {
          dialogViolations.push(`${path.relative(REPO_ROOT, file)}:${idx + 1}: ${m[0].trim()}`);
        }
      });
    }
    assert.deepEqual(
      dialogViolations,
      [],
      `Found blocking browser dialogs in frontend web sources:\n${dialogViolations.join('\n')}`
    );

    // 3b. Zero legacy internal jargon in core views
    const legacyTerms = ['弹药池', '墓碑调度', '12 态演武场'];
    const checkedViews = [
      'fleet-view.ts',
      'fleet-canvas.ts',
      'chat-view.ts',
      'gateway-pool-view.ts',
      'vault-view.ts',
      'history-view.ts',
    ];
    const jargonViolations = [];
    for (const viewName of checkedViews) {
      const viewPath = path.join(webSrcDir, 'views', viewName);
      assert.ok(fs.existsSync(viewPath), `Expected view file to exist: ${viewName}`);
      const content = fs.readFileSync(viewPath, 'utf-8');
      for (const term of legacyTerms) {
        if (content.includes(term)) {
          jargonViolations.push(`${viewName} contains legacy jargon "${term}"`);
        }
      }
    }
    assert.deepEqual(
      jargonViolations,
      [],
      `Found legacy jargon in primary views:\n${jargonViolations.join('\n')}`
    );

    // 3c. i18n zh-CN and en-US key parity
    const i18nPath = path.join(webSrcDir, 'i18n.ts');
    assert.ok(fs.existsSync(i18nPath), 'Expected packages/agent-app/src/web/i18n.ts to exist');
    const i18nSrc = fs.readFileSync(i18nPath, 'utf-8');
    const zhKeys = extractConstObjectKeys(i18nSrc, 'DICT_ZH');
    const enKeys = extractConstObjectKeys(i18nSrc, 'DICT_EN');

    assert.ok(zhKeys.size > 0, 'DICT_ZH must define at least one translation key');
    const missingInEn = [...zhKeys].filter((k) => !enKeys.has(k));
    const missingInZh = [...enKeys].filter((k) => !zhKeys.has(k));
    assert.deepEqual(missingInEn, [], `Keys present in zh-CN but missing in en-US: ${missingInEn.join(', ')}`);
    assert.deepEqual(missingInZh, [], `Keys present in en-US but missing in zh-CN: ${missingInZh.join(', ')}`);
  });

  it('4. Build split artifacts and static /chunks/ serving with path-traversal protection', async (t) => {
    const appDistDir = path.join(REPO_ROOT, 'packages', 'agent-app', 'dist');
    const webDistDir = path.join(appDistDir, 'web');
    const appJsPath = path.join(webDistDir, 'app.js');
    const serverEntryPath = path.join(appDistDir, 'server.mjs');

    if (!fs.existsSync(appJsPath) || !fs.existsSync(serverEntryPath)) {
      t.skip('packages/agent-app/dist not built yet; run npm run build:app first');
      return;
    }

    assert.ok(fs.statSync(appJsPath).size > 0, 'packages/agent-app/dist/web/app.js must be non-empty');

    const chunksDir = path.join(webDistDir, 'chunks');
    const hasChunksDir = fs.existsSync(chunksDir) && fs.statSync(chunksDir).isDirectory();
    let chunkFiles = [];
    if (hasChunksDir) {
      chunkFiles = fs.readdirSync(chunksDir).filter((f) => f.endsWith('.js'));
      assert.ok(
        chunkFiles.length > 0,
        'Expected at least one split chunk (*.js) inside packages/agent-app/dist/web/chunks'
      );
    }

    const appServerMod = await import(pathToFileURL(serverEntryPath).href);
    assert.equal(typeof appServerMod.startAgentAppServer, 'function', 'server.mjs must export startAgentAppServer');

    const stateDir = makeTempDir('vs-chunks-state-');
    const daemon = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
    });
    const appServer = await appServerMod.startAgentAppServer({
      port: 0,
      daemonUrl: daemon.url,
      daemonToken: daemon.token,
      autoLaunch: false,
      webDistDir,
    });

    try {
      const appJsRes = await rawHttpGet(appServer.port, '/app.js');
      assert.equal(appJsRes.status, 200);
      assert.match(String(appJsRes.headers['content-type'] || ''), /application\/javascript/i);

      if (chunkFiles.length > 0) {
        const chunkRes = await rawHttpGet(appServer.port, `/chunks/${chunkFiles[0]}`);
        assert.equal(
          chunkRes.status,
          200,
          `Expected GET /chunks/${chunkFiles[0]} to return 200, got ${chunkRes.status}`
        );
        assert.match(
          String(chunkRes.headers['content-type'] || ''),
          /application\/javascript/i,
          'Chunk response must use application/javascript Content-Type'
        );
        assert.ok(chunkRes.text.length > 0, 'Served chunk file must be non-empty');
      }

      const traversalRaw = await rawHttpGet(appServer.port, '/chunks/../secret.js');
      assert.equal(traversalRaw.status, 404, 'Raw path traversal /chunks/../secret.js must return 404');

      const traversalEncoded = await rawHttpGet(appServer.port, '/chunks/..%2Fsecret.js');
      assert.equal(traversalEncoded.status, 404, 'Encoded path traversal /chunks/..%2Fsecret.js must return 404');
    } finally {
      await appServer.close();
      await daemon.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('5. Open-Source launch readiness: split licenses, governance docs, CI/Release workflows & VeloSwarm site', () => {
    const requiredFiles = [
      'LICENSE',
      'LICENSE-MIT',
      'LICENSE-AGPL-3.0',
      'CONTRIBUTING.md',
      'SECURITY.md',
      'CODE_OF_CONDUCT.md',
      'CHANGELOG.md',
      'docs/OPEN_SOURCE_LAUNCH.md',
      'scripts/release-mac.mjs',
      'scripts/release-win.mjs',
      'packages/agent-app/native/VeloSwarm-Launch.ps1',
      'packages/agent-app/native/VeloSwarm.vbs',
      'packages/agent-app/native/win-tray.ps1',
      '.github/workflows/ci.yml',
      '.github/workflows/release.yml',
      '.github/pull_request_template.md',
      '.github/ISSUE_TEMPLATE/bug_report.md',
      '.github/ISSUE_TEMPLATE/feature_request.md',
    ];
    for (const rel of requiredFiles) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `Missing required open-source file: ${rel}`);
    }

    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8'));
    assert.equal(rootPkg.license, 'SEE LICENSE IN LICENSE');

    const expectedLicenses = {
      'packages/shared-protocol/package.json': 'MIT',
      'packages/agent-core/package.json': 'MIT',
      'packages/bridge-obsidian/package.json': 'MIT',
      'mcp-server/package.json': 'MIT',
      'packages/agent-daemon/package.json': 'AGPL-3.0-only',
      'packages/agent-app/package.json': 'AGPL-3.0-only',
    };
    for (const [rel, expected] of Object.entries(expectedLicenses)) {
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf-8'));
      assert.equal(pkg.license, expected, `${rel} must declare license "${expected}"`);
    }

    const siteHtml = fs.readFileSync(path.join(REPO_ROOT, 'site', 'index.html'), 'utf-8');
    assert.ok(siteHtml.includes('VeloSwarm 1.0'), 'site/index.html must reflect VeloSwarm 1.0 branding');

    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf-8'));
    assert.ok(!String(manifest.authorUrl || '').includes('your-username'), 'manifest.json must not contain placeholder authorUrl');
  });
});
