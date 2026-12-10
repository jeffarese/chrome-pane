// Multi-profile extension hub: connects chrome-pane's bridge to every running Chrome profile's
// native-host socket in `~/.local/state/chrome-pane/ext/` (and watches for profiles joining/leaving).
//
// Each connected profile gets a stable short key (`pkey`, e.g. `p1a2b3c4`). Target IDs and session
// IDs are namespaced with `${pkey}--` (alphanumeric + hyphen, lossless in state filenames) so tabs
// from multiple Chrome profiles coexist cleanly without colliding.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ours } from './panes.mjs';
import { extDir as defaultExtDir, extSocketPath } from './paths.mjs';

const SEP = '--';

function probe(sock) {
  return new Promise((resolve) => {
    const c = net.connect(sock);
    c.once('connect', () => { c.destroy(); resolve('open'); });
    c.once('error', (err) => resolve(err?.code === 'EPERM' || err?.code === 'EACCES' ? 'denied' : 'closed'));
  });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** Splits a namespaced id (`p1a2b3c4--tab-7`) into `{ pkey, raw }`, or `{ pkey: null, raw: id }`. */
export function splitPrefixed(id) {
  const s = String(id ?? '');
  const idx = s.indexOf(SEP);
  if (idx <= 0) return { pkey: null, raw: s };
  return { pkey: s.slice(0, idx), raw: s.slice(idx + SEP.length) };
}

export const prefixId = (pkey, raw) => (raw && !String(raw).startsWith(`${pkey}${SEP}`) ? `${pkey}${SEP}${raw}` : raw);

/**
 * Discovers all live native-host sockets (one per Chrome profile with the extension enabled),
 * cleaning up stale sockets left by dead processes.
 */
export async function listExtHosts({ extSocket, extDir } = {}) {
  const seen = new Set();
  const candidates = [];
  const dir = extDir || defaultExtDir();

  // Explicit single-socket override (used by tests or CHROME_PANE_EXT_SOCKET).
  const explicit = extSocket || process.env.CHROME_PANE_EXT_SOCKET || null;
  if (explicit) {
    candidates.push({ sock: explicit, metaFile: null });
  } else {
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    for (const name of names) {
      if (!name.endsWith('.sock')) continue;
      const sock = path.join(dir, name);
      const metaFile = path.join(dir, name.replace(/\.sock$/, '.json'));
      candidates.push({ sock, metaFile });
    }
    // Legacy single-socket fallback (`ext.sock` from older native-host processes still running).
    const legacy = extDir ? path.join(path.dirname(extDir), 'ext.sock') : extSocketPath();
    if (fs.existsSync(legacy)) candidates.push({ sock: legacy, metaFile: null });
  }

  const live = [];
  let denied = false;
  for (const { sock, metaFile } of candidates) {
    if (seen.has(sock)) continue;
    seen.add(sock);
    const st = await probe(sock);
    if (st === 'denied') { denied = true; continue; }
    const meta = metaFile ? readJson(metaFile) : null;
    if (st !== 'open') {
      // Stale socket: unlink only if its process is no longer alive.
      const pid = meta?.pid ?? Number(path.basename(sock, '.sock'));
      if (!Number.isInteger(pid) || !ours(pid, 'native-host')) {
        try { fs.unlinkSync(sock); } catch {}
        if (metaFile) { try { fs.unlinkSync(metaFile); } catch {} }
      }
      continue;
    }
    const pid = meta?.pid ?? (Number(path.basename(sock, '.sock')) || null);
    live.push({
      sock,
      pid,
      profileId: meta?.profileId || (pid ? `p${pid}` : 'p0'),
      profileName: meta?.profileName || '',
      product: meta?.product || '',
      startedAt: meta?.startedAt || 0,
    });
  }

  live.sort((a, b) => (a.startedAt - b.startedAt) || a.sock.localeCompare(b.sock));
  return { hosts: live, denied };
}

/**
 * Multi-profile adapter with the same EventEmitter interface as WsClient:
 *   emits `open`, `message` (JSON string), `error`, `close`
 *   methods: `send(jsonText)`, `close()`, `profiles()`
 */
export class ExtHub extends EventEmitter {
  constructor(initialHosts, opts = {}) {
    super();
    this.opts = opts;
    this.dir = opts.extDir || defaultExtDir();
    this.watchEnabled = !opts.extSocket && !process.env.CHROME_PANE_EXT_SOCKET;
    this.peers = new Map();       // pkey -> peer
    this.sockToPeer = new Map();  // sock -> peer
    this.nextSubId = 0;
    this.opened = false;
    this.closed = false;
    this.discover = false;
    this.watcher = null;
    this.scanTimer = null;

    for (const h of initialHosts) this.#connectHost(h);
    if (this.watchEnabled) this.#watchDir();
  }

  profiles() {
    return [...this.peers.values()].map((p) => ({
      id: p.pkey,
      name: p.profileName || '',
      pid: p.pid,
      product: p.product || '',
    }));
  }

  #watchDir() {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.watcher = fs.watch(this.dir, () => {
        if (this.closed) return;
        clearTimeout(this.scanTimer);
        this.scanTimer = setTimeout(() => this.#rescan(), 150);
      });
      this.watcher.unref?.();
    } catch {}
  }

  async #rescan() {
    if (this.closed) return;
    const { hosts } = await listExtHosts({ extDir: this.dir });
    for (const h of hosts) {
      if (!this.sockToPeer.has(h.sock)) this.#connectHost(h);
    }
  }

  #uniqueKey(base) {
    const clean = String(base || 'p0').replace(/[^A-Za-z0-9_]/g, '') || 'p0';
    if (!this.peers.has(clean)) return clean;
    for (let i = 2; ; i++) {
      const k = `${clean}_${i}`;
      if (!this.peers.has(k)) return k;
    }
  }

  #connectHost(h) {
    if (this.closed || this.sockToPeer.has(h.sock)) return;
    const pkey = this.#uniqueKey(h.profileId || (h.pid ? `p${h.pid}` : 'p0'));
    const socket = net.connect(h.sock);
    socket.setEncoding('utf8');
    const peer = {
      pkey,
      sock: h.sock,
      pid: h.pid ?? null,
      profileName: h.profileName || '',
      product: h.product || '',
      socket,
      ready: false,
      pending: new Map(), // subId -> { resolve, reject }
      sessions: new Set(),
    };
    this.peers.set(pkey, peer);
    this.sockToPeer.set(h.sock, peer);

    let buf = '';
    socket.once('connect', () => {
      peer.ready = true;
      socket.write(JSON.stringify({ __cp_attach: 1 }) + '\n');
      if (this.discover) {
        this.#callPeer(peer, 'Target.setDiscoverTargets', { discover: true }).catch(() => {});
      }
      if (!this.opened) {
        this.opened = true;
        this.emit('open');
      }
    });
    socket.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line) this.#onPeerLine(peer, line);
      }
    });
    socket.on('error', (err) => {
      if (!this.opened && this.peers.size <= 1) this.emit('error', err);
    });
    socket.on('close', () => this.#onPeerClose(peer));
  }

  #onPeerClose(peer) {
    if (this.peers.get(peer.pkey) !== peer) return;
    this.peers.delete(peer.pkey);
    this.sockToPeer.delete(peer.sock);
    for (const p of peer.pending.values()) p.reject(new Error(`Chrome profile ${peer.profileName || peer.pkey} disconnected`));
    peer.pending.clear();
    // Notify bridge clients that sessions on this profile detached.
    for (const rawSid of peer.sessions) {
      this.#emitMsg({ method: 'Target.detachedFromTarget', params: { sessionId: prefixId(peer.pkey, rawSid) } });
    }
    peer.sessions.clear();
    if (this.peers.size === 0 && !this.closed) {
      this.closed = true;
      this.#stopWatch();
      this.emit('close', { code: 1006, reason: '', wasClean: false });
    }
  }

  #stopWatch() {
    clearTimeout(this.scanTimer);
    try { this.watcher?.close(); } catch {}
    this.watcher = null;
  }

  #emitMsg(obj) {
    if (!this.closed) this.emit('message', JSON.stringify(obj));
  }

  #decorateTargetInfo(peer, info) {
    if (!info || typeof info !== 'object') return info;
    return {
      ...info,
      targetId: prefixId(peer.pkey, info.targetId),
      ...(info.openerId ? { openerId: prefixId(peer.pkey, info.openerId) } : {}),
      profile: peer.profileName || peer.pkey,
      profileId: peer.pkey,
    };
  }

  #onPeerLine(peer, line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.__cp_hello && typeof m.__cp_hello === 'object') {
      const h = m.__cp_hello;
      if (typeof h.profileName === 'string') peer.profileName = h.profileName.trim();
      if (typeof h.product === 'string' && h.product) peer.product = h.product;
      if (Number.isInteger(h.pid)) peer.pid = h.pid;
      return;
    }
    if (m.id !== undefined) {
      const p = peer.pending.get(m.id);
      if (!p) return;
      peer.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || 'CDP error'));
      else p.resolve(m.result);
      return;
    }
    if (!m.method) return;
    // Namespace events coming from this profile.
    const out = { method: m.method, params: m.params ? { ...m.params } : {} };
    if (m.sessionId) out.sessionId = prefixId(peer.pkey, m.sessionId);
    if (out.params.sessionId) out.params.sessionId = prefixId(peer.pkey, out.params.sessionId);
    if (out.params.targetId) out.params.targetId = prefixId(peer.pkey, out.params.targetId);
    if (out.params.targetInfo) out.params.targetInfo = this.#decorateTargetInfo(peer, out.params.targetInfo);
    if (m.method === 'Target.detachedFromTarget' && m.params?.sessionId) {
      peer.sessions.delete(m.params.sessionId);
    }
    this.#emitMsg(out);
  }

  #callPeer(peer, method, params = {}, sessionId = undefined) {
    if (!peer || peer.socket.destroyed) return Promise.reject(new Error('Chrome profile disconnected'));
    const id = ++this.nextSubId;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      peer.pending.set(id, { resolve, reject });
      peer.socket.write(JSON.stringify(msg) + '\n');
    });
  }

  #primaryPeer() {
    for (const p of this.peers.values()) if (p.ready) return p;
    return [...this.peers.values()][0] ?? null;
  }

  #peerForProfile(name) {
    const want = String(name ?? '').trim().toLowerCase();
    const list = [...this.peers.values()];
    if (!want) return this.#primaryPeer();
    const exact = list.find((p) => p.profileName.toLowerCase() === want || p.pkey.toLowerCase() === want);
    if (exact) return exact;
    const partial = list.filter((p) => p.profileName.toLowerCase().includes(want));
    if (partial.length === 1) return partial[0];
    const labels = list.map((p) => p.profileName ? `${p.profileName} (${p.pkey})` : p.pkey).join(', ') || 'none';
    throw new Error(`no connected Chrome profile matches ${JSON.stringify(name)}. Connected profiles: ${labels}. Name a profile in the chrome-pane extension popup.`);
  }

  #peerForId(prefixedId) {
    const { pkey, raw } = splitPrefixed(prefixedId);
    if (pkey) {
      const peer = this.peers.get(pkey);
      if (!peer) throw new Error(`Chrome profile ${pkey} is no longer connected`);
      return { peer, raw };
    }
    const peer = this.#primaryPeer();
    if (!peer) throw new Error('no Chrome profile is connected');
    return { peer, raw };
  }

  async #dispatch(msg) {
    const { method, params = {}, sessionId } = msg;

    if (method === 'Browser.getVersion') {
      const peer = this.#primaryPeer();
      if (!peer) throw new Error('no Chrome profile is connected');
      const res = await this.#callPeer(peer, method, params);
      if (res?.product) peer.product = res.product;
      return res;
    }

    if (method === 'Target.setDiscoverTargets') {
      this.discover = Boolean(params.discover);
      await Promise.all([...this.peers.values()].map((p) => this.#callPeer(p, method, params).catch(() => {})));
      return {};
    }

    if (method === 'Target.getTargets') {
      const lists = await Promise.all([...this.peers.values()].map(async (p) => {
        try {
          const r = await this.#callPeer(p, method, params);
          return (r?.targetInfos ?? []).map((t) => this.#decorateTargetInfo(p, t));
        } catch {
          return [];
        }
      }));
      return { targetInfos: lists.flat() };
    }

    if (method === 'Target.createTarget') {
      const { profile, ...rest } = params;
      const peer = this.#peerForProfile(profile);
      if (!peer) throw new Error('no Chrome profile is connected');
      const r = await this.#callPeer(peer, method, rest);
      return { ...r, targetId: prefixId(peer.pkey, r.targetId) };
    }

    if (method === 'Target.getTargetInfo') {
      const { peer, raw } = this.#peerForId(params.targetId);
      const r = await this.#callPeer(peer, method, { ...params, targetId: raw });
      return { ...r, targetInfo: this.#decorateTargetInfo(peer, r.targetInfo) };
    }

    if (method === 'Target.closeTarget') {
      const { peer, raw } = this.#peerForId(params.targetId);
      return await this.#callPeer(peer, method, { ...params, targetId: raw });
    }

    if (method === 'Target.attachToTarget') {
      const { peer, raw } = this.#peerForId(params.targetId);
      const r = await this.#callPeer(peer, method, { ...params, targetId: raw });
      if (r?.sessionId) peer.sessions.add(r.sessionId);
      return { ...r, sessionId: prefixId(peer.pkey, r.sessionId) };
    }

    if (method === 'Target.detachFromTarget') {
      const { peer, raw } = this.#peerForId(params.sessionId);
      peer.sessions.delete(raw);
      return await this.#callPeer(peer, method, { ...params, sessionId: raw });
    }

    if (method === 'ChromePane.focusTab') {
      const id = params.targetId || params.sessionId || sessionId;
      const { peer, raw } = this.#peerForId(id);
      const fwd = params.targetId ? { targetId: raw } : { sessionId: raw };
      return await this.#callPeer(peer, method, fwd);
    }

    // Session-scoped CDP command.
    const { peer, raw } = this.#peerForId(sessionId);
    return await this.#callPeer(peer, method, params, raw);
  }

  send(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    this.#dispatch(msg).then(
      (result) => { if (msg.id !== undefined) this.#emitMsg({ id: msg.id, result }); },
      (err) => { if (msg.id !== undefined) this.#emitMsg({ id: msg.id, error: { code: -32000, message: err?.message || String(err) } }); },
    );
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.#stopWatch();
    for (const p of this.peers.values()) {
      try { p.socket.end(); } catch {}
    }
    this.peers.clear();
    this.sockToPeer.clear();
  }
}
