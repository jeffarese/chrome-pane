// Bridge helpers that need no live Chrome.
import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import http from 'node:http';
import { WsClient } from '../src/ws.mjs';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { probeSocket, raiseChrome, resolveTransport, runBridge } from '../src/bridge.mjs';
import { Viewer } from '../src/viewer.mjs';

test('raiseChrome finds the browser listening on the local port and activates it on macOS', () => {
  const calls = [];
  const exec = (bin, args, opts, cb) => {
    calls.push({ bin, args, opts });
    if (bin === '/usr/sbin/lsof') cb(null, '18085\n18085\nnot-a-pid\n42\n');
    else cb(null, '');
  };
  raiseChrome('ws://127.0.0.1:9222/devtools/browser/abc', () => true, { exec, platform: 'darwin' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].bin, '/usr/sbin/lsof');
  assert.deepEqual(calls[0].args, ['-nP', '-t', '-iTCP:9222', '-sTCP:LISTEN']);
  assert.equal(calls[1].bin, '/usr/bin/osascript');
  assert.equal(calls[1].args[0], '-l');
  assert.equal(calls[1].args[1], 'JavaScript');
  assert.match(calls[1].args[3], /\[18085,42\]/);
  assert.match(calls[1].args[3], /activationPolicy\)\s*===\s*0/);
  assert.match(calls[1].args[3], /activateWithOptions\(3\)/);
});

test('raiseChrome does not activate if approval already completed while lsof ran', () => {
  let waiting = true;
  const calls = [];
  const exec = (bin, args, _opts, cb) => {
    calls.push(bin);
    waiting = false;
    cb(null, '18085\n');
  };
  raiseChrome('ws://127.0.0.1:9222/devtools/browser/abc', () => waiting, { exec, platform: 'darwin' });
  assert.deepEqual(calls, ['/usr/sbin/lsof']);
});

test('raiseChrome skips non-macOS, non-local, invalid URLs, and lsof failures', () => {
  const calls = [];
  const exec = (bin, _args, _opts, cb) => { calls.push(bin); cb(new Error('fail'), ''); };
  raiseChrome('ws://127.0.0.1:9222/devtools/browser/abc', () => true, { exec, platform: 'linux' });
  raiseChrome('ws://10.0.0.5:9222/devtools/browser/abc', () => true, { exec, platform: 'darwin' });
  raiseChrome('not a url', () => true, { exec, platform: 'darwin' });
  raiseChrome('ws://127.0.0.1/no-port', () => true, { exec, platform: 'darwin' });
  assert.deepEqual(calls, []);

  raiseChrome('ws://localhost:9222/devtools/browser/abc', () => true, { exec, platform: 'darwin' });
  assert.deepEqual(calls, ['/usr/sbin/lsof']);
});

function wsAccept(key) {
  return crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

function serverFrame(opcode, payload, fin = true) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = buf.length;
  const hdrLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = Buffer.allocUnsafe(hdrLen + len);
  out[0] = (fin ? 0x80 : 0) | opcode;
  if (len < 126) out[1] = len;
  else if (len < 65536) { out[1] = 126; out.writeUInt16BE(len, 2); }
  else { out[1] = 127; out.writeBigUInt64BE(BigInt(len), 2); }
  buf.copy(out, hdrLen);
  return out;
}

function parseClientFrame(buf) {
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
  else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); off = 10; }
  assert.equal(masked, true, 'client frames must be masked');
  const mask = buf.subarray(off, off + 4);
  const data = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) data[i] = buf[off + 4 + i] ^ mask[i & 3];
  return { opcode, data, total: off + 4 + len };
}

test('WsClient omits permessage-deflate and receives >4 MB single and fragmented replies with interleaved ping', async () => {
  let upgradeHeaders = null;
  const received = [];
  const srv = http.createServer();
  srv.on('upgrade', (req, sock) => {
    upgradeHeaders = req.headers;
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${wsAccept(req.headers['sec-websocket-key'])}\r\n\r\n`,
    );
    // Send a 6 MB single text frame (exceeds undici's 4 MB permessage-deflate wall).
    const big = 'A'.repeat(6 * 1024 * 1024);
    sock.write(serverFrame(0x1, big));
    // Send a fragmented message split across chunks with an interleaved ping.
    sock.write(serverFrame(0x1, 'hello ', false));
    sock.write(serverFrame(0x9, 'ping-body', true));
    sock.write(serverFrame(0x0, 'world', true));

    let incoming = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      incoming = Buffer.concat([incoming, chunk]);
      while (incoming.length >= 6) {
        const parsed = parseClientFrame(incoming);
        received.push({ opcode: parsed.opcode, text: parsed.data.toString('utf8') });
        incoming = incoming.subarray(parsed.total);
        if (parsed.opcode === 0x1 && parsed.data.toString('utf8') === 'done') {
          const closePayload = Buffer.alloc(2);
          closePayload.writeUInt16BE(1000, 0);
          sock.write(serverFrame(0x8, closePayload));
          sock.end();
        }
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();

  try {
    const messages = [];
    const ws = new WsClient(`ws://127.0.0.1:${port}/devtools/browser/test`);
    const closed = new Promise((resolve) => ws.on('close', resolve));
    ws.on('message', (m) => {
      messages.push(m);
      if (messages.length === 2) ws.send('done');
    });
    const ev = await closed;
    assert.equal(upgradeHeaders['sec-websocket-extensions'], undefined);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].length, 6 * 1024 * 1024);
    assert.equal(messages[1], 'hello world');
    assert.equal(ev.code, 1000);
    assert.equal(ev.wasClean, true);
    assert.ok(received.some((f) => f.opcode === 0xa && f.text === 'ping-body'), 'client must answer ping with pong');
    assert.ok(received.some((f) => f.opcode === 0x1 && f.text === 'done'));
  } finally {
    srv.close();
  }
});

test('WsClient handles close while waiting for upgrade and HTTP rejection cleanly', async () => {
  // Pending upgrade (simulating Chrome Allow prompt) aborted by client close().
  const sockets = [];
  const srv1 = http.createServer();
  srv1.on('upgrade', (_req, sock) => { sockets.push(sock); });
  await new Promise((r) => srv1.listen(0, '127.0.0.1', r));
  try {
    const ws = new WsClient(`ws://127.0.0.1:${srv1.address().port}/wait`);
    const closed = new Promise((resolve) => ws.on('close', resolve));
    ws.on('error', () => {});
    setTimeout(() => ws.close(), 30);
    const ev = await closed;
    assert.equal(ev.code, 1006);
    assert.equal(ev.wasClean, false);
  } finally {
    for (const s of sockets) s.destroy();
    srv1.close();
  }

  // Non-101 HTTP rejection.
  const srv2 = http.createServer((_req, res) => { res.writeHead(403); res.end(); });
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  try {
    const ws = new WsClient(`ws://127.0.0.1:${srv2.address().port}/deny`);
    const errs = [];
    ws.on('error', (e) => errs.push(e.message));
    const ev = await new Promise((resolve) => ws.on('close', resolve));
    assert.equal(ev.code, 1006);
    assert.match(errs[0], /403/);
  } finally {
    srv2.close();
  }
});

test('Viewer.frames serializes stop/start so overlapping resizes never hit Screencast is already active', async () => {
  let active = false;
  const log = [];
  const fakeOut = { columns: 120, rows: 40, isTTY: false, write: () => true };
  const fakeIn = { isTTY: false };
  const v = new Viewer({ out: fakeOut, inp: fakeIn });
  v.tab = { sid: 's1', targetId: 't1' };
  v.cdp = {
    async send(method) {
      log.push(method);
      await new Promise((r) => setTimeout(r, 10));
      if (method === 'Page.stopScreencast') { active = false; return {}; }
      if (method === 'Page.startScreencast') {
        if (active) throw new Error('Screencast is already active');
        active = true;
        return {};
      }
      return {};
    },
  };
  await Promise.all([v.frames('full', 's1'), v.frames('half', 's1'), v.frames('full', 's1')]);
  assert.deepEqual(log, [
    'Page.stopScreencast', 'Page.startScreencast',
    'Page.stopScreencast', 'Page.startScreencast',
    'Page.stopScreencast', 'Page.startScreencast',
  ]);
});

test('resolveTransport prefers live ext.sock unless forced to cdp or userDataDir', async () => {
  const tmp = fs.mkdtempSync(path.join('/tmp', 'cpbr-'));
  const extSock = path.join(tmp, 'ext.sock');
  const srv = net.createServer();
  await new Promise((r) => srv.listen(extSock, r));
  try {
    assert.equal(await probeSocket(extSock), 'open');
    assert.equal(await probeSocket(path.join(tmp, 'missing.sock')), 'closed');
    const chosen = await resolveTransport({ extSocket: extSock });
    assert.equal(chosen.kind, 'extension');
    assert.equal(chosen.extSock, extSock);
    assert.equal(chosen.hosts.length, 1);

    const forcedCdp = await resolveTransport({ extSocket: extSock, transport: 'cdp', ws: 'ws://127.0.0.1:9222/devtools/browser/x' });
    assert.equal(forcedCdp.kind, 'cdp');
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runBridge never clobbers an existing bridge pid/socket when transport resolution fails', async () => {
  const tmp = fs.mkdtempSync(path.join('/tmp', 'cpclob-'));
  const prevState = process.env.CHROME_PANE_STATE;
  process.env.CHROME_PANE_STATE = tmp;
  const sock = path.join(tmp, 'bridge.sock');
  const pidFile = path.join(tmp, 'bridge.pid');
  const errFile = path.join(tmp, 'bridge.err');
  fs.writeFileSync(pidFile, '999999');
  fs.writeFileSync(sock, 'sentinel');
  try {
    await runBridge({ socket: sock, userDataDir: path.join(tmp, 'no-such-profile') });
    assert.equal(fs.readFileSync(pidFile, 'utf8'), '999999', 'pid file must stay untouched');
    assert.equal(fs.readFileSync(sock, 'utf8'), 'sentinel', 'socket path must stay untouched');
    const err = JSON.parse(fs.readFileSync(errFile, 'utf8'));
    assert.match(err.message, /remote debugging/i);
  } finally {
    process.exitCode = 0;
    if (prevState === undefined) delete process.env.CHROME_PANE_STATE;
    else process.env.CHROME_PANE_STATE = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Viewer.createTab uses dedicated window by default, falls back cleanly, and honors sameWindow', async () => {
  const calls = [];
  const fakeOut = { columns: 120, rows: 40, isTTY: false, write: () => true };
  const v = new Viewer({ out: fakeOut, inp: { isTTY: false } });
  v.cdp = {
    async send(method, params) {
      calls.push({ method, params });
      if (calls.length === 1) return { targetId: 't-win' };
      if (calls.length === 2 && params.newWindow) throw new Error('newWindow unsupported');
      return { targetId: 't-bg' };
    },
  };
  assert.deepEqual(await v.createTab('https://example.com'), { targetId: 't-win' });
  assert.equal(calls[0].params.newWindow, true);
  assert.deepEqual(await v.createTab('https://example.com'), { targetId: 't-bg' });
  assert.equal(calls[2].params.newWindow, undefined);

  const v2 = new Viewer({ out: fakeOut, inp: { isTTY: false }, sameWindow: true });
  const calls2 = [];
  v2.cdp = { async send(m, p) { calls2.push(p); return { targetId: 't-same' }; } };
  await v2.createTab('https://example.com');
  assert.equal(calls2[0].newWindow, undefined);
});

test('Viewer.popout sends ChromePane.focusTab and Ctrl+O triggers popout', () => {
  const sent = [];
  const fakeOut = { columns: 120, rows: 40, isTTY: false, write: () => true };
  const v = new Viewer({ out: fakeOut, inp: { isTTY: false } });
  v.mode = 'page';
  v.tab = { targetId: 'tab-42', sid: 's-42', title: 'Hi', url: 'https://example.com' };
  v.cdp = {
    state: 'ready',
    send(method, params, sid) { sent.push({ method, params, sid }); return Promise.resolve({ ok: true }); },
  };
  v.onOne({ type: 'key', ctrl: true, alt: false, shift: false, meta: false, name: 'o' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'ChromePane.focusTab');
  assert.equal(sent[0].params.targetId, 'tab-42');
  assert.match(v.notice, /Opened in Chrome/);
  clearTimeout(v.noticeTimer);
});

test('Viewer.onDisconnect schedules reconnect instead of quitting and restores tab by id or url', async () => {
  const fakeOut = { columns: 120, rows: 40, isTTY: false, write: () => true };
  const v = new Viewer({ out: fakeOut, inp: { isTTY: false } });
  v.everConnected = true;
  v.mode = 'page';
  v.tab = { targetId: 'old-id', sid: 's1', title: 'Docs', url: 'https://docs.example.test/' };
  v.onDisconnect('Chrome restarted');
  assert.equal(v.reconnecting, true);
  assert.equal(v.tab, null);
  assert.equal(v.mode, 'message');
  assert.match(v.message, /Reconnecting/);
  clearTimeout(v.reconnectTimer);

  let attachedId = null;
  v.pages = async () => [{ targetId: 'new-id', type: 'page', title: 'Docs', url: 'https://docs.example.test/' }];
  v.attach = async (id) => { attachedId = id; };
  await v.restoreAfterReconnect();
  assert.equal(attachedId, 'new-id');
});
