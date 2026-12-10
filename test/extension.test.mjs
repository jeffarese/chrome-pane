// Tests for the Chrome extension Native Messaging codec, installer, and multi-profile ExtHub relay.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { probeSocket } from '../src/bridge.mjs';
import { connect } from '../src/cdp.mjs';
import { listExtHosts } from '../src/ext-hub.mjs';
import { extensionId, extensionIdFromKey, extensionManifests, installExtension, NATIVE_HOST_NAME, removeExtension } from '../src/extension.mjs';
import { encodeNativeMessages, NativeDecoder } from '../src/nm-codec.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nativeHostFile = fileURLToPath(new URL('../src/native-host.mjs', import.meta.url));
const cliFile = fileURLToPath(new URL('../src/chrome-pane.mjs', import.meta.url));

function spawnMockProfile(env, { profileId, profileName, product, initialTabs = [] }) {
  const host = spawn(process.execPath, [nativeHostFile], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const tabs = new Map(initialTabs.map((t) => [t.targetId, t]));
  const seenMethods = [];
  let nextTab = 100;
  let nextSid = 0;
  const sendFromChrome = (obj) => {
    for (const f of encodeNativeMessages(obj)) host.stdin.write(f);
  };
  const dec = new NativeDecoder((msg) => {
    if (msg.__cp_ping) { sendFromChrome({ __cp_pong: 1 }); return; }
    if (msg.__cp_reset) return;
    seenMethods.push(msg.method);
    if (msg.method === 'Browser.getVersion') {
      sendFromChrome({ id: msg.id, result: { product } });
    } else if (msg.method === 'Target.setDiscoverTargets') {
      sendFromChrome({ id: msg.id, result: {} });
    } else if (msg.method === 'Target.getTargets') {
      sendFromChrome({ id: msg.id, result: { targetInfos: [...tabs.values()] } });
    } else if (msg.method === 'Target.createTarget') {
      const id = `tab-${++nextTab}`;
      tabs.set(id, { targetId: id, type: 'page', title: `${profileName} New`, url: msg.params?.url || 'about:blank' });
      sendFromChrome({ id: msg.id, result: { targetId: id } });
    } else if (msg.method === 'Target.attachToTarget') {
      sendFromChrome({ id: msg.id, result: { sessionId: `ext-${++nextSid}` } });
    } else if (msg.method === 'Target.detachFromTarget') {
      sendFromChrome({ id: msg.id, result: {} });
    } else if (msg.method === 'ChromePane.focusTab') {
      sendFromChrome({ id: msg.id, result: { ok: true, profileName, focused: msg.params.targetId } });
    } else if (msg.method === 'Runtime.evaluate') {
      const val = msg.params?.expression === 'big()' ? 'Z'.repeat(1200 * 1024) : `from:${profileName}`;
      sendFromChrome({ id: msg.id, result: { result: { value: val } } });
    }
  });
  host.stdout.on('data', (chunk) => dec.feed(chunk));
  // Send initial hello from the simulated Chrome extension.
  sendFromChrome({ __cp_hello: { profileId, profileName, product } });
  return { host, seenMethods, tabs, sendFromChrome };
}

test('extensionId is deterministic 32-char Chrome ID derived from manifest key', () => {
  const id = extensionId();
  assert.match(id, /^[a-p]{32}$/);
  const manifest = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../extension/manifest.json', import.meta.url)), 'utf8'));
  assert.equal(id, extensionIdFromKey(manifest.key));
});

test('Native Messaging codec round-trips small, >1 MB chunked, and split-buffer messages', () => {
  const received = [];
  const dec = new NativeDecoder((m) => received.push(m));

  const small = { id: 1, method: 'Target.getTargets', params: { note: 'héllo 🚀' } };
  const smallFrames = encodeNativeMessages(small);
  assert.equal(smallFrames.length, 1);
  dec.feed(smallFrames[0].subarray(0, 2));
  dec.feed(smallFrames[0].subarray(2, 7));
  dec.feed(smallFrames[0].subarray(7));
  assert.deepEqual(received[0], small);

  const huge = { id: 2, result: { data: 'X'.repeat(1300 * 1024), utf8: 'é'.repeat(50000) } };
  const frames = encodeNativeMessages(huge);
  assert.ok(frames.length >= 3, `expected >= 3 chunks, got ${frames.length}`);
  for (const f of frames) {
    assert.ok(f.length < 1024 * 1024, `frame exceeded 1 MB cap: ${f.length}`);
  }
  const combined = Buffer.concat(frames);
  for (let i = 0; i < combined.length; i += 65536) {
    dec.feed(combined.subarray(i, i + 65536));
  }
  assert.equal(received.length, 2);
  assert.deepEqual(received[1], huge);
});

test('installExtension writes executable host wrapper and browser manifests (including optional storeId)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-ext-'));
  try {
    const chromeDir = path.join(tmp, 'Chrome', 'NativeMessagingHosts');
    const braveDir = path.join(tmp, 'Brave', 'NativeMessagingHosts');
    fs.mkdirSync(path.dirname(chromeDir), { recursive: true });
    const dirs = [
      { id: 'chrome', name: 'Google Chrome', dir: chromeDir },
      { id: 'brave', name: 'Brave', dir: braveDir },
    ];
    const scriptPath = path.join(tmp, 'state', 'native-host.sh');
    const storeId = 'abcdefghijklmnopabcdefghijklmnop';
    const res = installExtension({ dirs, scriptPath, storeId });
    assert.equal(res.installed.length, 1);
    assert.equal(res.installed[0].id, 'chrome');
    assert.ok(fs.existsSync(scriptPath));
    assert.ok((fs.statSync(scriptPath).mode & 0o100) !== 0, 'host script must be executable');

    const manifests = extensionManifests(dirs);
    assert.equal(manifests.length, 1);
    assert.equal(manifests[0].data.name, NATIVE_HOST_NAME);
    assert.equal(manifests[0].data.path, scriptPath);
    assert.deepEqual(manifests[0].data.allowed_origins, [
      `chrome-extension://${res.id}/`,
      `chrome-extension://${storeId}/`,
    ]);

    const { removed } = removeExtension({ dirs, scriptPath });
    assert.equal(removed.length, 2);
    assert.equal(extensionManifests(dirs).length, 0);
    assert.equal(fs.existsSync(scriptPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('native-host + bridge relay CDP over ext/ with zero prompts, >1 MB payloads, and clean detach', async () => {
  const tmp = fs.mkdtempSync(path.join('/tmp', 'cpnm-'));
  const state = path.join(tmp, 'st');
  const extDir = path.join(state, 'ext');
  const bridgeSock = path.join(state, 'bridge.sock');
  const env = { ...process.env, CHROME_PANE_STATE: state };
  const p1 = spawnMockProfile(env, {
    profileId: 'p11111111',
    profileName: 'Pers',
    product: 'Chrome/158.0-mock',
    initialTabs: [{ targetId: 'tab-7', type: 'page', title: 'Mock Tab', url: 'https://example.test/', active: true, focusedWindow: true }],
  });
  let bridgeProc = null;
  let cdp = null;

  try {
    for (let i = 0; i < 50; i++) {
      if ((await listExtHosts({ extDir })).hosts.length === 1) break;
      await sleep(50);
    }
    assert.equal((await listExtHosts({ extDir })).hosts.length, 1);

    bridgeProc = spawn(process.execPath, [cliFile, 'bridge'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (let i = 0; i < 50; i++) {
      if ((await probeSocket(bridgeSock)) === 'open') break;
      await sleep(50);
    }
    assert.equal(await probeSocket(bridgeSock), 'open');

    cdp = await connect({ socket: bridgeSock, autostart: false });
    await cdp.ready();
    assert.equal(cdp.transport, 'extension');

    const status = await cdp.send('ChromePane.status');
    assert.equal(status.transport, 'extension');
    assert.equal(status.product, 'Chrome/158.0-mock');
    assert.equal(status.profiles.length, 1);
    assert.equal(status.profiles[0].name, 'Pers');

    const { targetInfos } = await cdp.send('Target.getTargets');
    assert.equal(targetInfos[0].targetId, 'p11111111--tab-7');
    assert.equal(targetInfos[0].profile, 'Pers');

    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: targetInfos[0].targetId, flatten: true });
    assert.equal(sessionId, 'p11111111--ext-1');

    const focusRes = await cdp.send('ChromePane.focusTab', { targetId: targetInfos[0].targetId, sessionId }, sessionId);
    assert.equal(focusRes.ok, true);

    const bigRes = await cdp.send('Runtime.evaluate', { expression: 'big()' }, sessionId);
    assert.equal(bigRes.result.value.length, 1200 * 1024);

    cdp.close();
    cdp = null;
    for (let i = 0; i < 40 && !p1.seenMethods.includes('Target.detachFromTarget'); i++) await sleep(50);
    assert.ok(p1.seenMethods.includes('Target.detachFromTarget'), 'bridge must detach sessions when client disconnects');
  } finally {
    try { cdp?.close(); } catch {}
    try { bridgeProc?.kill('SIGTERM'); } catch {}
    try { p1.host.stdin.end(); p1.host.kill('SIGTERM'); } catch {}
    await sleep(100);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('multi-profile ExtHub merges tabs, routes by profile name, discovers new profiles live, and survives one profile closing', async () => {
  const tmp = fs.mkdtempSync(path.join('/tmp', 'cpmp-'));
  const state = path.join(tmp, 'st');
  const extDir = path.join(state, 'ext');
  const bridgeSock = path.join(state, 'bridge.sock');
  const env = { ...process.env, CHROME_PANE_STATE: state };

  const pers = spawnMockProfile(env, {
    profileId: 'ppers',
    profileName: 'Pers',
    product: 'Chrome/158.0',
    initialTabs: [{ targetId: 'tab-1', type: 'page', title: 'Personal Mail', url: 'https://mail.personal.test/' }],
  });
  const work = spawnMockProfile(env, {
    profileId: 'pwork',
    profileName: 'Work',
    product: 'Chrome/158.0',
    initialTabs: [{ targetId: 'tab-1', type: 'page', title: 'Linear', url: 'https://linear.work.test/' }],
  });
  let serena = null;
  let bridgeProc = null;
  let cdp = null;

  try {
    for (let i = 0; i < 60; i++) {
      if ((await listExtHosts({ extDir })).hosts.length === 2) break;
      await sleep(50);
    }
    assert.equal((await listExtHosts({ extDir })).hosts.length, 2);

    bridgeProc = spawn(process.execPath, [cliFile, 'bridge'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (let i = 0; i < 50; i++) {
      if ((await probeSocket(bridgeSock)) === 'open') break;
      await sleep(50);
    }
    cdp = await connect({ socket: bridgeSock, autostart: false });
    await cdp.ready();

    // Both profiles had raw tab-1 — namespacing prevents collision!
    const { targetInfos } = await cdp.send('Target.getTargets');
    assert.equal(targetInfos.length, 2);
    assert.ok(targetInfos.some((t) => t.profile === 'Pers' && t.targetId === 'ppers--tab-1'));
    assert.ok(targetInfos.some((t) => t.profile === 'Work' && t.targetId === 'pwork--tab-1'));

    // Create a tab specifically in the Work profile.
    const created = await cdp.send('Target.createTarget', { url: 'https://docs.work.test/', background: true, profile: 'work' });
    assert.ok(created.targetId.startsWith('pwork--'), `expected pwork-- prefix, got ${created.targetId}`);
    const { sessionId: wSid } = await cdp.send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
    const evalRes = await cdp.send('Runtime.evaluate', { expression: 'who()' }, wSid);
    assert.equal(evalRes.result.value, 'from:Work');

    // Unknown profile returns a clear error listing connected profiles.
    await assert.rejects(() => cdp.send('Target.createTarget', { url: 'https://x.test/', profile: 'Ghost' }), /Connected profiles:.*Pers.*Work|Connected profiles:.*Work.*Pers/);

    // Dynamically open a 3rd profile while the bridge is already running.
    serena = spawnMockProfile(env, {
      profileId: 'pserena',
      profileName: 'Serena',
      product: 'Chrome/158.0',
      initialTabs: [{ targetId: 'tab-9', type: 'page', title: 'Serena Home', url: 'https://serena.test/' }],
    });
    let sawSerena = false;
    for (let i = 0; i < 60; i++) {
      const r = await cdp.send('Target.getTargets');
      if (r.targetInfos.some((t) => t.profile === 'Serena')) { sawSerena = true; break; }
      await sleep(100);
    }
    assert.equal(sawSerena, true, 'bridge should dynamically discover newly opened Chrome profile');

    // Probing sockets (like doctor or open calling listExtHosts) must NEVER drop the live bridge!
    const probed = await listExtHosts({ extDir });
    assert.equal(probed.hosts.length, 3);
    await sleep(100);
    const afterProbe = await cdp.send('Target.getTargets');
    assert.ok(afterProbe.targetInfos.some((t) => t.profile === 'Pers'));
    assert.ok(afterProbe.targetInfos.some((t) => t.profile === 'Work'));

    // Close Pers profile: bridge must stay alive and keep serving Work + Serena!
    pers.host.stdin.end();
    pers.host.kill('SIGTERM');
    await sleep(250);
    const afterClose = await cdp.send('Target.getTargets');
    assert.ok(afterClose.targetInfos.some((t) => t.profile === 'Work'));
    assert.ok(!afterClose.targetInfos.some((t) => t.profile === 'Pers'));
  } finally {
    try { cdp?.close(); } catch {}
    try { bridgeProc?.kill('SIGTERM'); } catch {}
    for (const p of [pers, work, serena]) {
      try { p?.host.stdin.end(); p?.host.kill('SIGTERM'); } catch {}
    }
    await sleep(100);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
