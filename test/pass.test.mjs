// What the bridge passes on: whose each message is, and that none is changed on its way.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { endsOf } from '../src/bridge.mjs';
import { connect } from '../src/cdp.mjs';
import { lineReader } from '../src/util.mjs';

test('lines come out whole however the bytes were cut', () => {
  const text = 'one\ntwo é\n\nthree\nrest';
  for (let size = 1; size < 12; size++) {
    const got = [], read = lineReader((l) => got.push(l.toString('utf8'))), bytes = Buffer.from(text);
    for (let i = 0; i < bytes.length; i += size) read(bytes.subarray(i, i + size));
    assert.deepEqual(got, ['one', 'two é', 'three']);
  }
});

test('whose a message is, by its two ends', () => {
  const of = (o) => endsOf(Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)));
  assert.deepEqual(of({ id: 12, result: {} }), { id: 12, rest: 9 });
  assert.deepEqual(of({ method: 'Page.screencastFrame', params: { data: 'x' }, sessionId: 'AB12' }), { sessionId: 'AB12' });
  assert.equal(of({ method: 'Target.targetCreated', params: {} }), null);
  // A session named in the params, or in a text of the page's, is not the message's own.
  assert.equal(of({ method: 'Target.detachedFromTarget', params: { targetId: 'T', sessionId: 'AB12' } }), null);
  assert.equal(of({ method: 'X.y', params: { text: ',"sessionId":"AB12"}' } }), null);
  assert.equal(of('{"result":{},"id":3}'), null);
});

/** A Chrome of this test's own: answers every call through `answer(msg, send)`. */
async function chrome(answer) {
  const frame = (text) => {
    const body = Buffer.from(text), n = body.length, head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
    head[0] = 0x81;
    if (n < 126) head[1] = n; else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); } else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
    return Buffer.concat([head, body]);
  };
  const server = http.createServer();
  server.on('upgrade', (req, sock) => {
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sock.on('error', () => {});
    let held = Buffer.alloc(0);
    sock.on('data', (d) => {
      held = Buffer.concat([held, d]);
      while (held.length >= 6) {
        let n = held[1] & 127, at = 2;
        if (n === 126) { n = held.readUInt16BE(2); at = 4; } else if (n === 127) { n = Number(held.readBigUInt64BE(2)); at = 10; }
        if (held.length < at + 4 + n) return;
        const mask = held.subarray(at, at + 4), body = Buffer.from(held.subarray(at + 4, at + 4 + n)).map((b, i) => b ^ mask[i & 3]), op = held[0] & 15;
        held = held.subarray(at + 4 + n);
        if (op === 1) answer(JSON.parse(body.toString('utf8')), (o) => sock.write(frame(typeof o === 'string' ? o : JSON.stringify(o))));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `ws://127.0.0.1:${server.address().port}/devtools/browser/test` };
}

test('answers go to who asked, events to who attached the tab, small or large, and unchanged', async () => {
  // More than a message the bridge opens, with what could be taken for its ends, and letters of two bytes.
  const big = `${'é"},\\"sessionId\\":\\"S1\\"}'.repeat(3000)},"sessionId":"S2"}`;
  let sessions = 0;
  const { server, url } = await chrome((m, send) => {
    if (m.method === 'Target.attachToTarget') return send({ id: m.id, result: { sessionId: `S${++sessions}` } });
    if (m.method === 'Echo') return send({ id: m.id, result: { text: m.params.big ? big : 'small', for: m.params.for }, sessionId: m.sessionId });
    if (m.method === 'Refuse') return send({ id: m.id, error: { message: big } });
    if (m.method === 'Tell') {
      send({ method: 'Page.thing', params: { text: big }, sessionId: m.sessionId });
      send({ method: 'Page.thing', params: { text: 'small' }, sessionId: m.sessionId });
      send({ method: 'Target.all', params: { text: big } });
    }
    send({ id: m.id, result: {} });
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpb-')), socket = path.join(dir, 's');
  const main = fileURLToPath(new URL('../src/chrome-pane.mjs', import.meta.url));
  const bridge = spawn(process.execPath, [main, 'bridge', '--socket', socket], { env: { ...process.env, CHROME_PANE_STATE: dir, CHROME_PANE_WS: url }, stdio: 'ignore' });
  const gone = new Promise((r) => bridge.on('exit', r));
  try {
    for (let i = 0; i < 100 && !fs.existsSync(socket); i++) await new Promise((r) => setTimeout(r, 50));
    const [a, b] = [await connect({ socket, autostart: false }), await connect({ socket, autostart: false })];
    await Promise.all([a.ready(), b.ready()]);
    const heard = { a: [], b: [] };
    a.on('event', (method, p, sid) => heard.a.push([method, p.text === big ? 'big' : p.text, sid]));
    b.on('event', (method, p, sid) => heard.b.push([method, p.text === big ? 'big' : p.text, sid]));
    // Both number their calls from one: each gets the answer to its own.
    const asked = [];
    for (let i = 0; i < 20; i++) for (const [c, who] of [[a, 'a'], [b, 'b']]) {
      const mine = { for: `${who}${i}`, big: i % 2 === 0 };
      asked.push(c.send('Echo', mine).then((r) => assert.deepEqual(r, { text: mine.big ? big : 'small', for: mine.for })));
    }
    await Promise.all(asked);
    await assert.rejects(a.send('Refuse'), (e) => e.message.includes('sessionId'));
    const { sessionId: sa } = await a.send('Target.attachToTarget', { targetId: 'T' });
    const { sessionId: sb } = await b.send('Target.attachToTarget', { targetId: 'T' });
    assert.notEqual(sa, sb);
    await b.send('Tell', {}, sb);
    await a.send('Echo', {});
    assert.deepEqual(heard.b, [['Page.thing', 'big', sb], ['Page.thing', 'small', sb], ['Target.all', 'big', undefined]]);
    assert.deepEqual(heard.a, [['Target.all', 'big', undefined]]);
    a.close(); b.close();
  } finally {
    bridge.kill('SIGTERM');
    await gone;
    server.close(); server.closeAllConnections?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
