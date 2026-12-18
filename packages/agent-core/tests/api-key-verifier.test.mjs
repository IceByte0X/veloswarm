import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-key-verifier-'));
const bundleOut = path.join(bundleDir, 'api-key-verifier.mjs');
await esbuild.build({
  entryPoints: [path.resolve(process.cwd(), 'packages/agent-core/src/core/api-key-verifier.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  tsconfig: path.resolve(process.cwd(), 'packages/agent-core/tsconfig.json'),
  outfile: bundleOut,
});
const { verifyAiApiKey } = await import(pathToFileURL(bundleOut).href);

test.after(() => {
  try {
    fs.rmSync(bundleDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

function startMockApiServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => handler(req, res, body));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('verifyAiApiKey: OpenAI-compatible 200 /models returns alive + modelCount', async () => {
  const srv = await startMockApiServer((req, res) => {
    assert.equal(req.url, '/v1/models');
    assert.equal(req.headers.authorization, 'Bearer sk-live-test-key-123456');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4.1' }, { id: 'o3-mini' }] }));
  });
  try {
    const r = await verifyAiApiKey({
      apiKey: 'sk-live-test-key-123456',
      apiBaseUrl: `${srv.url}/v1`,
      apiProtocol: 'openai',
    });
    assert.equal(r.status, 'alive');
    assert.equal(r.modelCount, 3);
    assert.deepEqual(r.sampleModels, ['gpt-4o-mini', 'gpt-4.1', 'o3-mini']);
    assert.ok(!JSON.stringify(r).includes('sk-live-test-key-123456'));
  } finally {
    await srv.close();
  }
});

test('verifyAiApiKey: classifies 401 invalid, 402 quota_exceeded, 429 rate_limited and redacts secret', async () => {
  let mode = '401';
  const secret = 'sk-super-secret-leak-check-9999';
  const srv = await startMockApiServer((_req, res) => {
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${secret}` } }));
    } else if (mode === '402') {
      res.writeHead(402, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Insufficient Balance' } }));
    } else {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
    }
  });
  try {
    const r401 = await verifyAiApiKey({ apiKey: secret, apiBaseUrl: `${srv.url}/v1`, apiProtocol: 'openai' });
    assert.equal(r401.status, 'invalid');
    assert.ok(!r401.detail.includes(secret), 'must redact api key echoed by upstream');

    mode = '402';
    const r402 = await verifyAiApiKey({ apiKey: secret, apiBaseUrl: `${srv.url}/v1`, apiProtocol: 'openai' });
    assert.equal(r402.status, 'quota_exceeded');

    mode = '429';
    const r429 = await verifyAiApiKey({ apiKey: secret, apiBaseUrl: `${srv.url}/v1`, apiProtocol: 'openai' });
    assert.equal(r429.status, 'rate_limited');
  } finally {
    await srv.close();
  }
});

test('verifyAiApiKey: falls back to /chat/completions when /models returns 404', async () => {
  const seen = [];
  const srv = await startMockApiServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/v1/models') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"not found"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'chatcmpl-1', choices: [{ message: { content: 'pong' } }] }));
  });
  try {
    const r = await verifyAiApiKey({
      apiKey: 'sk-relay-only-chat-123456',
      apiBaseUrl: `${srv.url}/v1`,
      apiProtocol: 'openai',
      apiModel: 'custom-fast-1',
    });
    assert.equal(r.status, 'alive');
    assert.deepEqual(seen, ['/v1/models', '/v1/chat/completions']);
  } finally {
    await srv.close();
  }
});

test('verifyAiApiKey: supports Anthropic and Gemini protocols', async () => {
  const srv = await startMockApiServer((req, res) => {
    if (req.url === '/v1/models' && req.headers['x-api-key'] === 'sk-ant-test-123456') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'claude-3-5-sonnet' }] }));
      return;
    }
    if (req.url.startsWith('/v1beta/models?key=AIzaTestKey123456')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-2.5-pro' }] }));
      return;
    }
    res.writeHead(401);
    res.end('unauthorized');
  });
  try {
    const ant = await verifyAiApiKey({
      apiKey: 'sk-ant-test-123456',
      apiBaseUrl: srv.url,
      apiProtocol: 'anthropic',
    });
    assert.equal(ant.status, 'alive');
    assert.equal(ant.modelCount, 1);

    const gem = await verifyAiApiKey({
      apiKey: 'AIzaTestKey123456',
      apiBaseUrl: `${srv.url}/v1beta`,
      apiProtocol: 'gemini',
    });
    assert.equal(gem.status, 'alive');
    assert.equal(gem.modelCount, 2);
    assert.deepEqual(gem.sampleModels, ['gemini-2.5-flash', 'gemini-2.5-pro']);
  } finally {
    await srv.close();
  }
});
