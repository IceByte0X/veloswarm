import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { encodeQrMatrix, startAgentDaemon } from '../dist/daemon.mjs';

test('encodeQrMatrix produces valid ISO QR finder patterns, timing strips, and dark module', () => {
  const shortMatrix = encodeQrMatrix('http://127.0.0.1:47839/mobile');
  assert.equal(shortMatrix.length, shortMatrix[0].length);
  assert.ok(shortMatrix.length >= 25 && (shortMatrix.length - 17) % 4 === 0);

  const longUrl = 'http://192.0.2.10:47839/mobile?token=' + 'a'.repeat(48);
  const m = encodeQrMatrix(longUrl);
  const n = m.length;
  assert.equal(n, m[0].length);
  assert.ok(n >= 37, `expected version >= 5 for ${longUrl.length}B URL, got size ${n}`);

  // Verify all three 7x7 finder outer borders and 3x3 centers
  const checkFinder = (top, left) => {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const expected =
          r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
        assert.equal(m[top + r][left + c], expected, `finder mismatch at (${top + r},${left + c})`);
      }
    }
  };
  checkFinder(0, 0);
  checkFinder(0, n - 7);
  checkFinder(n - 7, 0);

  // Verify timing strips (row 6 and col 6 alternating dark/light starting dark at 8)
  for (let i = 8; i < n - 8; i += 1) {
    assert.equal(m[6][i], i % 2 === 0, `horizontal timing mismatch at col ${i}`);
    assert.equal(m[i][6], i % 2 === 0, `vertical timing mismatch at row ${i}`);
  }

  // Verify mandatory dark module at (n - 8, 8)
  assert.equal(m[n - 8][8], true);
});

test('MobileRemoteBridge opt-in lifecycle: default paused -> start -> PIN pair -> state/PWA -> rotate -> stop', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veloswarm-mobile-remote-'));
  const wsDir = path.join(tmpDir, 'demo-ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const daemon = await startAgentDaemon({
    port: 0,
    stateDir: path.join(tmpDir, 'state'),
    disableOsNotify: true,
  });

  try {
    const authHeaders = {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    };

    // Register a workspace so mobile state has a target
    const regRes = await fetch(`${daemon.url}/v1/workspaces`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ basePath: wsDir, name: 'DeepOceanWS' }),
    });
    assert.equal(regRes.status, 200);

    // 1. Default state MUST be paused (zero passive LAN exposure)
    const st0 = await (await fetch(`${daemon.url}/v1/remote/status`, { headers: authHeaders })).json();
    assert.equal(st0.ok, true);
    assert.equal(st0.remote.enabled, false);
    assert.equal(st0.remote.port, 0);

    // 2. Opt-in start on ephemeral port
    const started = await (
      await fetch(`${daemon.url}/v1/remote/start`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ port: 0 }),
      })
    ).json();
    assert.equal(started.ok, true);
    assert.equal(started.remote.enabled, true);
    assert.ok(started.remote.port > 0);
    assert.match(started.remote.pin, /^\d{6}$/);
    assert.ok(Array.isArray(started.remote.qrMatrix) && started.remote.qrMatrix.length >= 25);

    const mobileBase = `http://127.0.0.1:${started.remote.port}`;

    // 3. Mobile PWA HTML + manifest + icon load cleanly and contain zero unsafe DOM/eval calls
    const html = await (await fetch(`${mobileBase}/mobile`)).text();
    assert.ok(html.includes('VeloSwarm Remote'));
    assert.ok(!html.includes(['inner', 'HTML'].join('')));
    assert.ok(!html.includes(['outer', 'HTML'].join('')));
    assert.ok(!html.includes(['insertAdjacent', 'HTML'].join('')));
    assert.ok(!html.includes(['ev', 'al('].join('')));

    const manifest = await (await fetch(`${mobileBase}/mobile/manifest.json`)).json();
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.short_name, 'VeloSwarm');

    // 4. Unauthorized mobile API access is rejected
    const unauth = await fetch(`${mobileBase}/mobile/api/state`);
    assert.equal(unauth.status, 401);

    // 5. Wrong PIN fails; valid 6-digit PIN returns token
    const badPin = await fetch(`${mobileBase}/mobile/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '000000' }),
    });
    assert.equal(badPin.status, 401);

    const goodPin = await (
      await fetch(`${mobileBase}/mobile/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: started.remote.pin }),
      })
    ).json();
    assert.equal(goodPin.ok, true);
    assert.equal(goodPin.token, started.remote.token);

    // 6. Authenticated mobile state returns workspace & arrays
    const mState = await (
      await fetch(`${mobileBase}/mobile/api/state`, {
        headers: { Authorization: `Bearer ${goodPin.token}` },
      })
    ).json();
    assert.equal(mState.ok, true);
    assert.equal(mState.workspaces.length, 1);
    assert.equal(mState.workspaces[0].name, 'DeepOceanWS');

    // 7. Rotate token immediately invalidates old paired token
    const rotated = await (
      await fetch(`${daemon.url}/v1/remote/rotate-token`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      })
    ).json();
    assert.notEqual(rotated.remote.token, goodPin.token);

    const revokedResp = await fetch(`${mobileBase}/mobile/api/state`, {
      headers: { Authorization: `Bearer ${goodPin.token}` },
    });
    assert.equal(revokedResp.status, 401);

    // 8. Pause Sharing immediately closes LAN listener
    const stopped = await (
      await fetch(`${daemon.url}/v1/remote/stop`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(stopped.ok, true);
    assert.equal(stopped.remote.enabled, false);
    assert.equal(stopped.remote.port, 0);

    await assert.rejects(() => fetch(`${mobileBase}/mobile`));
  } finally {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
