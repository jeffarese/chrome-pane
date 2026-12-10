#!/usr/bin/env node
// Chrome Native Messaging host for the chrome-pane extension.
//
// Each Chrome profile where the extension is enabled launches its own native-host process.
// It listens on its own unix socket (`ext/<pid>.sock`, or `CHROME_PANE_EXT_SOCKET` when explicitly
// overridden) and writes a small JSON metadata file (`ext/<pid>.json`) with its profile name and ID.
// chrome-pane's bridge connects to every live socket in `ext/` so multiple profiles work at once.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { encodeNativeMessages, NativeDecoder } from './nm-codec.mjs';
import { extDir, extLogPath, extPidPath, stateDir } from './paths.mjs';

const explicitSock = process.env.CHROME_PANE_EXT_SOCKET || null;
const sock = explicitSock || path.join(extDir(), `${process.pid}.sock`);
const metaFile = explicitSock ? null : path.join(extDir(), `${process.pid}.json`);

fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
const logFd = fs.openSync(extLogPath(), 'a', 0o600);
const log = (...a) => {
  try { fs.writeSync(logFd, `${new Date().toISOString()} [pid ${process.pid}] ${a.join(' ')}\n`); } catch {}
};

let client = null;
let stopping = false;
const startedAt = Date.now();
let hello = {
  pid: process.pid,
  sock,
  profileId: `p${process.pid}`,
  profileName: '',
  product: '',
  startedAt,
};

function writeMeta() {
  if (!metaFile) return;
  try {
    const tmp = `${metaFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(hello), { mode: 0o600 });
    fs.renameSync(tmp, metaFile);
  } catch {}
}

function writeToChrome(obj) {
  if (stopping || process.stdout.destroyed) return;
  for (const frame of encodeNativeMessages(obj)) {
    process.stdout.write(frame);
  }
}

function cleanup(code = 0) {
  if (stopping) return;
  stopping = true;
  clearInterval(pingTimer);
  try { client?.destroy(); } catch {}
  try { server.close(); } catch {}
  try { fs.unlinkSync(sock); } catch {}
  if (metaFile) { try { fs.unlinkSync(metaFile); } catch {} }
  if (explicitSock) {
    try {
      if (Number(fs.readFileSync(extPidPath(), 'utf8')) === process.pid) fs.unlinkSync(extPidPath());
    } catch {}
  }
  log('exiting');
  process.exit(code);
}

try { fs.unlinkSync(sock); } catch {}
if (explicitSock) {
  try { fs.writeFileSync(extPidPath(), String(process.pid), { mode: 0o600 }); } catch {}
}
writeMeta();

const server = net.createServer((c) => {
  c.setEncoding('utf8');
  let attached = false;
  const promote = () => {
    if (attached) return;
    attached = true;
    if (client && client !== c && !client.destroyed) {
      log('replacing previous bridge connection');
      try { client.destroy(); } catch {}
      writeToChrome({ __cp_reset: 1 });
    }
    client = c;
    log('bridge connected');
    if (!c.destroyed) c.write(JSON.stringify({ __cp_hello: hello }) + '\n');
  };
  let buf = '';
  c.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.__cp_attach) { promote(); continue; }
      if (msg.__cp_get_hello) {
        if (!c.destroyed) c.write(JSON.stringify({ __cp_hello: hello }) + '\n');
        continue;
      }
      if (!attached) promote();
      if (client === c) writeToChrome(msg);
    }
  });
  const gone = () => {
    if (client === c) {
      client = null;
      log('bridge disconnected');
      writeToChrome({ __cp_reset: 1 });
    }
  };
  c.on('close', gone);
  c.on('error', gone);
});

server.on('error', (err) => {
  log('socket error:', err.message);
  cleanup(1);
});

server.listen(sock, () => {
  try { fs.chmodSync(sock, 0o600); } catch {}
  log('listening on', sock);
});

const decoder = new NativeDecoder((msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.__cp_pong) return;
  if (msg.__cp_hello && typeof msg.__cp_hello === 'object') {
    const h = msg.__cp_hello;
    if (typeof h.profileId === 'string' && h.profileId) hello.profileId = h.profileId.replace(/[^A-Za-z0-9_]/g, '');
    if (typeof h.profileName === 'string') hello.profileName = h.profileName.trim();
    if (typeof h.product === 'string' && h.product) hello.product = h.product;
    writeMeta();
    if (client && !client.destroyed) client.write(JSON.stringify({ __cp_hello: hello }) + '\n');
    return;
  }
  if (client && !client.destroyed) {
    client.write(JSON.stringify(msg) + '\n');
  }
});

process.stdin.on('data', (chunk) => {
  try { decoder.feed(chunk); } catch (err) { log('decode error:', err.message); }
});
process.stdin.on('end', () => cleanup(0));
process.stdin.on('close', () => cleanup(0));
process.stdin.on('error', () => cleanup(0));
process.stdout.on('error', () => cleanup(0));
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => cleanup(0));

// Periodic keepalive keeps the MV3 service worker awake while Chrome is open.
const pingTimer = setInterval(() => writeToChrome({ __cp_ping: 1 }), 25000);
pingTimer.unref?.();
