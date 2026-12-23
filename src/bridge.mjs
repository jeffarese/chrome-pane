// The bridge: one connection to Chrome, shared by every viewer on this machine.
//
// Connects either through the local Chrome extension (Native Messaging via `ExtHub`, supporting
// one or more Chrome profiles with no "Allow remote debugging?" prompts and no Full Disk Access)
// or directly to Chrome's DevTools WebSocket (`DevToolsActivePort`). Viewers talk to the bridge
// over a unix socket: DevTools messages as JSON, one per line, in both directions.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ExtHub, listExtHosts } from './ext-hub.mjs';
import { BRIDGE, ours } from './panes.mjs';
import { chromeWsUrl, errPath, pidPath, socketPath } from './paths.mjs';
import { lineReader } from './util.mjs';
import { WsClient } from './ws.mjs';

/**
 * One bridge at a time: the pid file is made only if there is none, which the system decides
 * for two bridges starting at once (two panes opened together). A file left by a bridge that
 * died is taken over.
 */
function claim() {
  for (let i = 0; i < 3; i++) {
    try { fs.writeFileSync(pidPath(), String(process.pid), { flag: 'wx', mode: 0o600 }); return true; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    let pid = 0;
    try { pid = Number(fs.readFileSync(pidPath(), 'utf8')); } catch {}
    if (pid !== process.pid && ours(pid, BRIDGE)) return false;
    try { fs.unlinkSync(pidPath()); } catch {}
  }
  return false;
}

/**
 * Probes a local unix socket:
 *   'open'   — a server accepted the connection
 *   'denied' — the socket exists, but the caller lacks permission (EPERM/EACCES, e.g. sandbox)
 *   'closed' — no server is listening
 */
export function probeSocket(sock) {
  return new Promise((resolve) => {
    const c = net.connect(sock);
    c.once('connect', () => { c.destroy(); resolve('open'); });
    c.once('error', (err) => resolve(err?.code === 'EPERM' || err?.code === 'EACCES' ? 'denied' : 'closed'));
  });
}

// A message of more bytes than this is passed on as the bytes it came in, when its two ends
// say whose it is: opening and writing out again a picture or a page's whole tree is the work.
const LARGE = 16384;
// What a viewer that stopped reading may have waiting for it before it is let go: the bridge
// is everyone's, and must not grow without end for one program that hangs.
const STUCK = 256 * 1024 * 1024;
const NEWLINE = Buffer.from('\n');

/**
 * Whose a message of Chrome's is, read from its first and last bytes only: { id, rest } for an
 * answer (`rest`: where what follows the id begins), { sessionId } for an event of a tab, or
 * null when they don't say. A quote inside a text is written \", so these bare ones are the
 * message's own, and one closing brace after the session means it is not a part of the params.
 */
export function endsOf(bytes) {
  const answer = /^\{"id":(\d+),/.exec(bytes.toString('latin1', 0, 32));
  if (answer) return { id: Number(answer[1]), rest: answer[0].length };
  if (!bytes.toString('latin1', 0, 10).startsWith('{"method":')) return null;
  const event = /,"sessionId":"([0-9A-Za-z-]+)"\}$/.exec(bytes.toString('latin1', Math.max(0, bytes.length - 80)));
  return event ? { sessionId: event[1] } : null;
}

/**
 * On macOS, Chrome opens its “Allow remote debugging?” dialog without focusing itself, so it can
 * sit behind other windows or on another display. Find the local browser process listening on the
 * debugging port and raise its windows once, without needing Accessibility permissions.
 */
export function raiseChrome(wsUrl, stillWaiting = () => true, { exec = execFile, platform = process.platform } = {}) {
  if (platform !== 'darwin') return;
  let u;
  try { u = new URL(wsUrl); } catch { return; }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || !/^\d+$/.test(u.port)) return;
  exec('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${u.port}`, '-sTCP:LISTEN'], { timeout: 2000 }, (err, out) => {
    if (err || !out || !stillWaiting()) return;
    const pids = [...new Set(String(out).trim().split(/\s+/).filter((s) => /^\d+$/.test(s)))];
    if (!pids.length) return;
    const script = `ObjC.import("AppKit"); for (const p of [${pids.join(',')}]) { const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(p); if (!a.isNil() && Number(a.activationPolicy) === 0) { a.activateWithOptions(3); break; } }`;
    exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 2000 }, () => {});
  });
}

/** Brings the running Chromium app to the foreground on macOS (used for pop-out / focusTab). */
export function activateChromeApp({ exec = execFile, platform = process.platform } = {}) {
  if (platform !== 'darwin') return;
  const bundles = ['com.google.Chrome', 'com.google.Chrome.beta', 'com.google.Chrome.canary', 'org.chromium.Chromium', 'com.brave.Browser', 'com.microsoft.edgemac'];
  const script = `ObjC.import("AppKit"); for (const id of ${JSON.stringify(bundles)}) { const list = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(id); if (list.count > 0) { list.objectAtIndex(0).activateWithOptions(3); break; } }`;
  exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 2000 }, () => {});
}

/** Chooses Chrome transport (extension host(s) if live, else DevToolsActivePort) before touching bridge files. */
export async function resolveTransport(opts = {}) {
  const forced = opts.transport || process.env.CHROME_PANE_TRANSPORT || null;
  const explicitCdp = Boolean(opts.ws || process.env.CHROME_PANE_WS || opts.userDataDir || process.env.CHROME_PANE_USER_DATA_DIR);
  if (forced && forced !== 'ext' && forced !== 'cdp') {
    throw new Error(`unknown transport ${JSON.stringify(forced)} (expected ext or cdp)`);
  }
  if (forced !== 'cdp' && !explicitCdp) {
    const { hosts, denied } = await listExtHosts({ extSocket: opts.extSocket, extDir: opts.extDir });
    if (hosts.length > 0) return { kind: 'extension', hosts, extSock: hosts[0].sock };
    if (forced === 'ext') {
      throw new Error(denied
        ? 'Cannot connect to extension socket (EPERM). Run with escalated permissions.'
        : 'Chrome extension is not connected. Run: chrome-pane extension install');
    }
  }
  return { kind: 'cdp', url: chromeWsUrl(opts) };
}

function recordError(message) {
  try {
    fs.mkdirSync(path.dirname(errPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(errPath(), JSON.stringify({ at: Date.now(), message }), { mode: 0o600 });
  } catch {}
}

export async function runBridge(opts = {}) {
  const sock = opts.socket || socketPath();
  if (Buffer.byteLength(sock) > 100) throw new Error(`the socket path is too long for a unix socket: ${sock} (set CHROME_PANE_STATE to a shorter folder)`);
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });

  const sockState = await probeSocket(sock);
  if (sockState === 'open') { console.error('chrome-pane: the bridge is already running'); return; }
  if (sockState === 'denied') {
    const msg = `Cannot connect to ${sock} (EPERM). If running inside a sandbox, run with escalated permissions.`;
    recordError(msg);
    console.error(new Date().toISOString(), msg);
    process.exitCode = 1;
    return;
  }

  const log = (...a) => console.error(new Date().toISOString(), ...a);

  // Resolve Chrome transport BEFORE claiming pid/socket: a restricted caller (e.g. without
  // Full Disk Access for DevToolsActivePort) must never unlink a running bridge's socket.
  let target;
  try { target = await resolveTransport(opts); }
  catch (e) {
    recordError(e.message);
    log(e.message);
    process.exitCode = 1;
    return;
  }

  if ((await probeSocket(sock)) !== 'closed' || !claim()) {
    console.error('chrome-pane: the bridge is already running');
    return;
  }
  try { fs.unlinkSync(sock); } catch {}
  try { fs.unlinkSync(errPath()); } catch {}

  const idleMs = (opts.idle ?? 0) * 1000;
  const clients = new Set();
  const pending = new Map();   // our id -> { client, id, method }
  const sessions = new Map();  // DevTools session -> the client that attached it
  const waiting = [];          // requests that came before Chrome let us in
  let nextId = 0, state = 'waiting', reason = null, product = null, ws = null, idleTimer = null, nudgeTimer = null, stopping = false;
  const url = target.kind === 'cdp' ? target.url : null;
  let raised = false, lastRaised = 0;

  function nudge() {
    if (state !== 'waiting' || stopping || !url) return;
    raised = true;
    lastRaised = Date.now();
    raiseChrome(url, () => state === 'waiting' && !stopping);
  }

  /** Writes one message to a viewer or a command: as text, or as the pieces of bytes it is made of. */
  function pass(c, ...pieces) {
    if (!c || c.destroyed) return;
    if (c.writableLength > STUCK) { log('a viewer stopped reading: let go'); c.destroy(); return; }
    c.cork();
    for (const p of pieces) c.write(p);
    c.write(NEWLINE);
    c.uncork();
  }
  const tell = (c, o) => pass(c, JSON.stringify(o));
  const news = () => (state === 'ready'
    ? { bridge: 'ready', product, transport: target.kind }
    : state === 'closed' ? { bridge: 'closed', reason } : { bridge: 'waiting', transport: target.kind });

  function toChrome(client, msg) {
    const id = ++nextId;
    pending.set(id, { client, id: msg.id, method: msg.method, detaches: msg.method === 'Target.detachFromTarget' ? msg.params?.sessionId : null });
    const o = { id, method: msg.method, params: msg.params ?? {} };
    if (msg.sessionId) o.sessionId = msg.sessionId;
    ws.send(JSON.stringify(o));
  }

  function handleInternal(client, msg) {
    if (msg.method === 'ChromePane.status') {
      const profiles = target.kind === 'extension' && ws?.profiles ? ws.profiles() : [];
      const resolvedProduct = product || profiles.find((p) => p.product)?.product || null;
      tell(client, { id: msg.id, result: { pid: process.pid, transport: target.kind, product: resolvedProduct, state, clients: clients.size, sessions: sessions.size, profiles } });
      return true;
    }
    if (msg.method === 'ChromePane.focusTab') {
      if (target.kind === 'extension') {
        activateChromeApp();
        toChrome(client, msg);
      } else {
        const sid = msg.sessionId || msg.params?.sessionId;
        if (sid && state === 'ready') toChrome(null, { method: 'Page.bringToFront', params: {}, sessionId: sid });
        raiseChrome(url, () => !stopping);
        tell(client, { id: msg.id, result: { ok: true } });
      }
      return true;
    }
    return false;
  }

  function stop(why, code = 0) {
    if (stopping) return;
    stopping = true;
    clearTimeout(nudgeTimer);
    clearTimeout(idleTimer);
    log('stopping:', why);
    state = 'closed'; reason = why;
    for (const c of clients) { tell(c, news()); c.end(); }
    server.close();
    try { fs.unlinkSync(sock); } catch {}
    try { if (Number(fs.readFileSync(pidPath(), 'utf8')) === process.pid) fs.unlinkSync(pidPath()); } catch {}
    try { ws?.close(); } catch {}
    setTimeout(() => process.exit(code), 150);
  }

  function armIdle() {
    clearTimeout(idleTimer);
    if (idleMs > 0 && clients.size === 0) idleTimer = setTimeout(() => stop('no viewer for a while'), idleMs);
  }

  const server = net.createServer((c) => {
    clients.add(c);
    clearTimeout(idleTimer);
    if (state === 'waiting' && raised && clients.size === 1 && Date.now() - lastRaised > 5000) nudge();
    c.sessions = new Set();
    tell(c, news());
    c.on('data', lineReader((line) => {
      let msg;
      try { msg = JSON.parse(line.toString('utf8')); } catch { return; }
      if (typeof msg?.method !== 'string') return;
      if (msg.method === 'ChromePane.status') handleInternal(c, msg);
      else if (state === 'ready') { if (!handleInternal(c, msg)) toChrome(c, msg); }
      else if (state === 'waiting') waiting.push([c, msg]);
    }));
    const gone = () => {
      if (!clients.delete(c)) return;
      // What this viewer attached goes back to how Chrome had it.
      for (const s of c.sessions) { sessions.delete(s); if (state === 'ready') toChrome(null, { method: 'Target.detachFromTarget', params: { sessionId: s } }); }
      armIdle();
    };
    c.on('close', gone);
    c.on('error', gone);
  });
  server.on('error', (e) => { log('socket:', e.message); process.exit(1); });
  await new Promise((r) => server.listen(sock, r));
  fs.chmodSync(sock, 0o600);
  process.on('SIGTERM', () => stop('stopped'));
  process.on('SIGINT', () => stop('stopped'));

  if (target.kind === 'extension') {
    log('connecting via extension:', target.hosts.map((h) => h.profileName || h.sock).join(', '));
    ws = new ExtHub(target.hosts, opts);
  } else {
    log('connecting to', url.replace(/\/devtools\/.*/, '/…'));
    ws = new WsClient(url, { bytes: true });
    // A headless or already-allowed Chrome connects immediately; only raise Chrome if the handshake
    // stays open waiting on the person's approval.
    nudgeTimer = setTimeout(nudge, 400);
    nudgeTimer.unref?.();
  }

  ws.on('open', () => {
    clearTimeout(nudgeTimer);
    state = 'ready';
    log(`connected (${target.kind})`);
    toChrome(null, { method: 'Browser.getVersion' });
    for (const c of clients) tell(c, news());
    for (const [c, msg] of waiting.splice(0)) if (clients.has(c) && !handleInternal(c, msg)) toChrome(c, msg);
    armIdle();
  });
  ws.on('message', (data) => {
    // Chrome's own connection gives bytes, the extension's text.
    if (typeof data === 'string') data = Buffer.from(data);
    if (data.length > LARGE) {
      const ends = endsOf(data);
      if (ends?.sessionId) return pass(sessions.get(ends.sessionId), data);
      const p = ends && pending.get(ends.id);
      // Only an answer nothing here has to look into.
      if (p?.client && !p.detaches && p.method !== 'Target.attachToTarget') {
        pending.delete(ends.id);
        return pass(p.client, `{"id":${JSON.stringify(p.id)},`, data.subarray(ends.rest));
      }
    }
    const text = data.toString('utf8');
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (m.id !== undefined) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (!p) return;
      if (!p.client) { if (p.method === 'Browser.getVersion' && m.result) product = m.result.product; return; }
      if (p.method === 'Target.attachToTarget' && m.result?.sessionId) {
        if (clients.has(p.client)) {
          sessions.set(m.result.sessionId, p.client);
          p.client.sessions.add(m.result.sessionId);
        } else {
          // Whoever asked left before Chrome answered: nobody would ever let go of the tab.
          toChrome(null, { method: 'Target.detachFromTarget', params: { sessionId: m.result.sessionId } });
          return;
        }
      }
      if (p.detaches && !m.error) { sessions.delete(p.detaches); p.client.sessions.delete(p.detaches); }
      m.id = p.id;
      tell(p.client, m);
      return;
    }
    if (m.sessionId) return pass(sessions.get(m.sessionId), data);
    if (m.method === 'Target.detachedFromTarget') {
      const c = sessions.get(m.params.sessionId);
      sessions.delete(m.params.sessionId);
      if (c) { c.sessions.delete(m.params.sessionId); pass(c, data); }
      return;
    }
    for (const c of clients) pass(c, data);
  });
  ws.on('close', (ev) => {
    log(`ws close code=${ev.code} clean=${ev.wasClean}${ev.reason ? ` reason=${JSON.stringify(ev.reason)}` : ''}`);
    const why = target.kind === 'extension'
      ? 'Chrome extension disconnected.'
      : state === 'ready'
        ? 'Chrome closed the connection'
        : 'Chrome did not allow the connection. Is it running, with remote debugging on (chrome://inspect/#remote-debugging), and did you accept its prompt?';
    stop(why, state === 'ready' ? 0 : 1);
  });
  ws.on('error', (err) => {
    log('ws error:', err?.message || String(err));
  });
}
