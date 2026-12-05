// The bridge: one connection to Chrome, shared by every viewer on this machine.
//
// Chrome asks the person to allow each new debugging connection, so the bridge holds one and
// viewers talk to it over a unix socket: DevTools messages as JSON, one per line, in both
// directions. A line with a `bridge` key is the bridge's own news: waiting (for that
// approval), ready, or closed with a reason.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ours } from './panes.mjs';
import { chromeWsUrl, pidPath, socketPath } from './paths.mjs';
import { WsClient } from './ws.mjs';

/** What a bridge's command line has, to tell its pid from a number some other program got later. */
export const BRIDGE = 'chrome-pane.mjs bridge';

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

export function canConnect(sock) {
  return new Promise((resolve) => {
    const c = net.connect(sock);
    c.once('connect', () => { c.destroy(); resolve(true); });
    c.once('error', () => resolve(false));
  });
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

export async function runBridge(opts = {}) {
  const sock = opts.socket || socketPath();
  if (Buffer.byteLength(sock) > 100) throw new Error(`the socket path is too long for a unix socket: ${sock} (set CHROME_PANE_STATE to a shorter folder)`);
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  if ((await canConnect(sock)) || !claim()) { console.error('chrome-pane: the bridge is already running'); return; }
  try { fs.unlinkSync(sock); } catch {}

  const log = (...a) => console.error(new Date().toISOString(), ...a);
  const idleMs = (opts.idle ?? 0) * 1000;
  const clients = new Set();
  const pending = new Map();   // our id -> { client, id, method }
  const sessions = new Map();  // DevTools session -> the client that attached it
  const waiting = [];          // requests that came before Chrome let us in
  let nextId = 0, state = 'waiting', reason = null, product = null, ws = null, idleTimer = null, nudgeTimer = null, stopping = false;
  let url = null, raised = false, lastRaised = 0;

  function nudge() {
    if (state !== 'waiting' || stopping || !url) return;
    raised = true;
    lastRaised = Date.now();
    raiseChrome(url, () => state === 'waiting' && !stopping);
  }

  const tell = (c, o) => { if (!c.destroyed) c.write(JSON.stringify(o) + '\n'); };
  const news = () => (state === 'ready' ? { bridge: 'ready', product } : state === 'closed' ? { bridge: 'closed', reason } : { bridge: 'waiting' });

  function toChrome(client, msg) {
    const id = ++nextId;
    pending.set(id, { client, id: msg.id, method: msg.method, detaches: msg.method === 'Target.detachFromTarget' ? msg.params?.sessionId : null });
    const o = { id, method: msg.method, params: msg.params ?? {} };
    if (msg.sessionId) o.sessionId = msg.sessionId;
    ws.send(JSON.stringify(o));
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
    c.setEncoding('utf8');
    c.sessions = new Set();
    tell(c, news());
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (typeof msg.method !== 'string') continue;
        if (state === 'ready') toChrome(c, msg);
        else if (state === 'waiting') waiting.push([c, msg]);
      }
    });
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

  try { url = chromeWsUrl(opts); } catch (e) { state = 'closed'; reason = e.message; log(reason); setTimeout(() => stop(reason, 1), 3000); return; }
  log('connecting to', url.replace(/\/devtools\/.*/, '/…'));
  ws = new WsClient(url);
  // A headless or already-allowed Chrome connects immediately; only raise Chrome if the handshake
  // stays open waiting on the person's approval.
  nudgeTimer = setTimeout(nudge, 400);
  nudgeTimer.unref?.();
  ws.on('open', () => {
    clearTimeout(nudgeTimer);
    state = 'ready';
    log('connected');
    toChrome(null, { method: 'Browser.getVersion' });
    for (const c of clients) tell(c, news());
    for (const [c, msg] of waiting.splice(0)) if (clients.has(c)) toChrome(c, msg);
    armIdle();
  });
  ws.on('message', (data) => {
    const text = typeof data === 'string' ? data : data.toString('utf8');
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
    if (m.sessionId) { const c = sessions.get(m.sessionId); if (c && !c.destroyed) c.write(text + '\n'); return; }
    if (m.method === 'Target.detachedFromTarget') {
      const c = sessions.get(m.params.sessionId);
      sessions.delete(m.params.sessionId);
      if (c) { c.sessions.delete(m.params.sessionId); if (!c.destroyed) c.write(text + '\n'); }
      return;
    }
    for (const c of clients) c.write(text + '\n');
  });
  ws.on('close', (ev) => {
    log(`ws close code=${ev.code} clean=${ev.wasClean}${ev.reason ? ` reason=${JSON.stringify(ev.reason)}` : ''}`);
    stop(state === 'ready' ? 'Chrome closed the connection' : 'Chrome did not allow the connection. Is it running, with remote debugging on (chrome://inspect/#remote-debugging), and did you accept its prompt?', state === 'ready' ? 0 : 1);
  });
  ws.on('error', (err) => {
    log('ws error:', err?.message || String(err));
  });
}
