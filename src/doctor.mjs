// `chrome-pane doctor`: checks every requirement and points to the exact fix when something is off.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRIDGE, probeSocket } from './bridge.mjs';
import { connect } from './cdp.mjs';
import { listExtHosts } from './ext-hub.mjs';
import { EXTENSION_DIR, extensionId, extensionManifests } from './extension.mjs';
import { hostOf } from './hosts.mjs';
import { listPanes, ours } from './panes.mjs';
import { chromeRunning, logPath, nativeHostScriptPath, pidPath, socketPath } from './paths.mjs';

async function bridgeStatus(sock) {
  let pid = null;
  try { pid = Number(fs.readFileSync(pidPath(), 'utf8')); } catch {}
  const alive = ours(pid, BRIDGE);
  const state = await probeSocket(sock);
  if (state !== 'open') return { alive, pid: alive ? pid : null, socket: state, info: null };
  let cdp = null;
  try {
    cdp = await connect({ socket: sock, autostart: false });
    const info = await Promise.race([
      cdp.send('ChromePane.status'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1000)),
    ]);
    return { alive: true, pid: info?.pid ?? pid, socket: 'open', info };
  } catch {
    return { alive, pid: alive ? pid : null, socket: 'open', info: null };
  } finally {
    cdp?.close();
  }
}

export async function runDoctor(opts = {}) {
  const checks = [];
  const add = (name, status, detail, fix = null) => checks.push({ name, status, detail, ...(fix ? { fix } : {}) });

  // 1. Node.js
  const major = Number(process.versions.node.split('.')[0]);
  add('Node.js', major >= 22 ? 'ok' : 'fail', `v${process.versions.node} (${process.execPath})`, major >= 22 ? null : 'Install Node 22 or newer, or set CHROME_PANE_NODE.');

  // 2. Bridge
  const sock = opts.socket || socketPath();
  const br = await bridgeStatus(sock);
  if (br.socket === 'open') {
    const t = br.info?.transport ? `, transport=${br.info.transport}` : '';
    const p = br.info?.product ? `, ${br.info.product}` : '';
    const st = br.info?.state ? `, state=${br.info.state}` : '';
    const profs = br.info?.profiles?.length
      ? `, profiles=${br.info.profiles.map((x) => x.name || x.id).join(', ')}`
      : '';
    add('Bridge', 'ok', `running (pid ${br.pid ?? '?'}${t}${st}${p}${profs})`);
  } else if (br.socket === 'denied') {
    add('Bridge', 'fail', `permission denied connecting to ${sock}`, 'If running inside a sandbox (e.g. Codex), run with escalated permissions.');
  } else if (br.alive) {
    add('Bridge', 'warn', `process alive (pid ${br.pid}) but socket ${sock} does not answer`, 'Run: chrome-pane stop');
  } else {
    add('Bridge', 'info', `not running (starts on demand; log: ${logPath()})`);
  }

  // 3. Extension + Native Messaging (single or multiple profiles)
  let extId = null;
  try { extId = extensionId(); } catch {}
  const manifests = extensionManifests();
  const hostScript = nativeHostScriptPath();
  const hasScript = fs.existsSync(hostScript);
  const { hosts: extHosts, denied: extDenied } = await listExtHosts();
  if (extHosts.length > 0) {
    const desc = extHosts.map((h) => `${h.profileName || h.profileId} (pid ${h.pid || '?'})`).join(', ');
    add('Extension', 'ok', `${extHosts.length} profile${extHosts.length === 1 ? '' : 's'} connected via Native Messaging: ${desc} — no debugging prompts`);
  } else if (extDenied) {
    add('Extension', 'fail', 'permission denied connecting to extension socket', 'Run with escalated permissions.');
  } else if (manifests.length && hasScript) {
    add('Extension', 'warn', `Native Messaging installed (${manifests.map((m) => m.name).join(', ')}), not connected yet`,
      `Load unpacked extension at chrome://extensions → ${EXTENSION_DIR} (id ${extId})`);
  } else {
    add('Extension', 'info', 'not installed (recommended: eliminates "Allow remote debugging?" prompts)',
      'Run: chrome-pane extension install');
  }

  // 4. Direct CDP (DevToolsActivePort)
  let cdpOk = false;
  try {
    const run = chromeRunning(opts);
    cdpOk = true;
    add('Chrome CDP', 'ok', `DevToolsActivePort readable (${run.url.replace(/\/devtools\/.*/, '/…')})`);
  } catch (e) {
    const msg = e.message;
    const isPerm = /EPERM|EACCES/i.test(msg);
    if (extHosts.length > 0) {
      add('Chrome CDP', 'info', `not needed while extension is connected (${isPerm ? 'DevToolsActivePort blocked by Full Disk Access' : 'remote debugging off'})`);
    } else {
      add('Chrome CDP', 'fail', msg, isPerm
        ? 'Either grant this terminal Full Disk Access, or install the extension (chrome-pane extension install).'
        : 'Either enable chrome://inspect/#remote-debugging, or install the extension (chrome-pane extension install).');
    }
  }

  // 5. Multiplexer
  const host = hostOf();
  if (host) add('Multiplexer', 'ok', `${host.name} (panes open beside you)`);
  else add('Multiplexer', 'info', 'plain terminal (agents use hidden tabs; viewers draw in this terminal)');

  // 6. Agent skills
  const linked = [];
  const missingHomes = [];
  for (const home of ['.claude', '.agents', '.codex']) {
    const base = path.join(os.homedir(), home);
    if (!fs.existsSync(base)) continue;
    const link = path.join(base, 'skills', 'chrome-pane');
    if (fs.existsSync(link)) linked.push(home);
    else missingHomes.push(home);
  }
  if (linked.length && !missingHomes.length) add('Agent skill', 'ok', `linked in ${linked.join(', ')}`);
  else if (linked.length) add('Agent skill', 'warn', `linked in ${linked.join(', ')}; missing in ${missingHomes.join(', ')}`, 'Run: chrome-pane skill install');
  else if (missingHomes.length) add('Agent skill', 'info', `not linked in ${missingHomes.join(', ')}`, 'Run: chrome-pane skill install');
  else add('Agent skill', 'info', 'no ~/.claude, ~/.agents or ~/.codex directory found');

  // 7. Active panes
  const panes = listPanes({ all: true });
  const visible = panes.filter((p) => !p.hidden).length;
  const hidden = panes.filter((p) => p.hidden).length;
  add('Active panes', 'info', `${visible} visible pane${visible === 1 ? '' : 's'}, ${hidden} hidden tab${hidden === 1 ? '' : 's'}`);

  const healthy = major >= 22 && br.socket !== 'denied' && (extHosts.length > 0 || cdpOk || br.socket === 'open');

  if (opts.json) {
    console.log(JSON.stringify({ ok: healthy, checks }, null, 2));
    if (!healthy) process.exitCode = 1;
    return;
  }

  const tty = Boolean(process.stdout.isTTY);
  const badge = (st) => {
    const map = { ok: ['OK  ', '32'], warn: ['WARN', '33'], fail: ['FAIL', '31'], info: ['INFO', '36'] };
    const [label, color] = map[st] ?? ['INFO', '0'];
    return tty ? `\x1b[${color}m${label}\x1b[0m` : label;
  };
  for (const c of checks) {
    console.log(`[${badge(c.status)}] ${c.name.padEnd(13)} ${c.detail}`);
    if (c.fix) console.log(`                     -> ${c.fix}`);
  }
  if (!healthy) process.exitCode = 1;
}
