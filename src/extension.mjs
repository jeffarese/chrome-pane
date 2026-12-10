// Installs, checks and removes the Chrome Native Messaging host for the chrome-pane extension.
//
// With the extension loaded in one or more Chrome profiles, chrome-pane talks to Chrome through
// Native Messaging and chrome.debugger — no chrome://inspect/#remote-debugging toggle, no Full
// Disk Access, and no repeated "Allow remote debugging?" prompts across Chrome restarts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listExtHosts } from './ext-hub.mjs';
import { extLogPath, nativeHostDirs, nativeHostScriptPath } from './paths.mjs';

export const NATIVE_HOST_NAME = 'com.chromepane.bridge';
export const EXTENSION_DIR = fileURLToPath(new URL('../extension', import.meta.url));
const NATIVE_HOST_JS = fileURLToPath(new URL('./native-host.mjs', import.meta.url));
// Once published to the Chrome Web Store, set the permanent Store extension ID here (or via --store-id).
export const STORE_EXTENSION_ID = process.env.CHROME_PANE_STORE_EXTENSION_ID || 'jkloajnlmjeajalcdbdbogfondbnjkpl';

/** Computes Chrome's deterministic 32-char extension ID from the manifest's base64 public key. */
export function extensionIdFromKey(keyB64) {
  const der = Buffer.from(String(keyB64).replace(/\s+/g, ''), 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + ((hash[i] >> 4) & 0xf));
    id += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  return id;
}

export function extensionId(dir = EXTENSION_DIR) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (!manifest.key) throw new Error(`no "key" field in ${path.join(dir, 'manifest.json')}`);
  return extensionIdFromKey(manifest.key);
}

/** Which browsers' NativeMessagingHosts folders to install into (installed browsers, or Chrome). */
export function targetHostDirs({ browser, dirs } = {}) {
  const all = dirs ?? nativeHostDirs();
  if (browser) {
    const want = browser.toLowerCase();
    const hit = all.filter((b) => b.id === want || b.name.toLowerCase().includes(want));
    if (!hit.length) throw new Error(`unknown browser ${JSON.stringify(browser)}; choices: ${all.map((b) => b.id).join(', ')}`);
    return hit;
  }
  const existing = all.filter((b) => fs.existsSync(path.dirname(b.dir)));
  return existing.length ? existing : [all[0]];
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

export function installExtension(opts = {}) {
  const ids = [];
  const primary = opts.id || extensionId();
  ids.push(primary);
  const storeId = opts.storeId || STORE_EXTENSION_ID;
  if (storeId && !ids.includes(storeId)) ids.push(storeId);
  for (const id of ids) {
    if (!/^[a-p]{32}$/.test(id)) throw new Error(`invalid Chrome extension ID: ${id}`);
  }
  const nodeBin = opts.node || process.execPath;
  const script = opts.scriptPath || nativeHostScriptPath();
  const hostJs = opts.hostJs || NATIVE_HOST_JS;

  fs.mkdirSync(path.dirname(script), { recursive: true, mode: 0o700 });
  const envLine = process.env.CHROME_PANE_STATE ? `export CHROME_PANE_STATE=${shQuote(process.env.CHROME_PANE_STATE)}\n` : '';
  const body = `#!/bin/sh\n${envLine}exec ${shQuote(nodeBin)} ${shQuote(hostJs)} "$@"\n`;
  fs.writeFileSync(script, body, { mode: 0o700 });
  try { fs.chmodSync(script, 0o700); } catch {}

  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'chrome-pane local bridge',
    path: script,
    type: 'stdio',
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  };
  const targets = targetHostDirs({ browser: opts.browser, dirs: opts.dirs });
  const installed = [];
  for (const t of targets) {
    fs.mkdirSync(t.dir, { recursive: true });
    const file = path.join(t.dir, `${NATIVE_HOST_NAME}.json`);
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
    installed.push({ ...t, file });
  }
  return { id: primary, ids, script, installed, extensionDir: EXTENSION_DIR };
}

export function removeExtension(opts = {}) {
  const all = opts.dirs ?? nativeHostDirs();
  const removed = [];
  for (const t of all) {
    const file = path.join(t.dir, `${NATIVE_HOST_NAME}.json`);
    try { fs.unlinkSync(file); removed.push(file); } catch {}
  }
  const script = opts.scriptPath || nativeHostScriptPath();
  try { fs.unlinkSync(script); removed.push(script); } catch {}
  return { removed };
}

export function extensionManifests(dirs = nativeHostDirs()) {
  const found = [];
  for (const t of dirs) {
    const file = path.join(t.dir, `${NATIVE_HOST_NAME}.json`);
    if (fs.existsSync(file)) {
      let data = null;
      try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
      found.push({ ...t, file, data });
    }
  }
  return found;
}

export async function runExtensionCommand(argv) {
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'status';
  const rest = argv[0] && !argv[0].startsWith('-') ? argv.slice(1) : argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--browser') opts.browser = rest[++i];
    else if (rest[i] === '--id') opts.id = rest[++i];
    else if (rest[i] === '--store-id') opts.storeId = rest[++i];
    else if (rest[i] === '--help' || rest[i] === '-h') {
      console.log(`chrome-pane extension [install|status|remove|path] [--browser chrome|beta|canary|chromium|brave|edge] [--id <ext-id>] [--store-id <cws-id>]
  Eliminates Chrome's "Allow remote debugging?" prompt by connecting via a local Chrome extension
  and Native Messaging instead of DevToolsActivePort. Works across multiple Chrome profiles.

  install   install the Native Messaging host manifest and show the unpacked extension folder
  status    check whether the Native Messaging host is installed and which profiles are connected
  remove    remove the Native Messaging host manifest
  path      print the unpacked extension folder path`);
      return;
    } else throw new Error(`unknown option ${rest[i]}`);
  }

  if (sub === 'path') {
    console.log(EXTENSION_DIR);
    return;
  }

  if (sub === 'install') {
    const res = installExtension(opts);
    console.log(`Installed Native Messaging host (${NATIVE_HOST_NAME}) for extension ${res.ids.join(', ')}:`);
    console.log(`  host script: ${res.script}`);
    for (const m of res.installed) console.log(`  manifest:    ${m.file}`);
    console.log(`
Next (one-time in each Chrome profile you want connected):
  1. Open chrome://extensions
  2. Turn on "Developer mode" (top right)
  3. Click "Load unpacked" and select:
     ${res.extensionDir}
  4. (Optional, for multiple profiles) Click the chrome-pane toolbar icon to name the profile
     (e.g. "Work" or "Personal"), then use: chrome-pane open --profile Work <url>`);
    return;
  }

  if (sub === 'remove') {
    const { removed } = removeExtension(opts);
    if (!removed.length) console.log('No Native Messaging host files were installed.');
    else for (const f of removed) console.log(`removed ${f}`);
    return;
  }

  if (sub === 'status') {
    const id = extensionId();
    const manifests = extensionManifests();
    const { hosts, denied } = await listExtHosts();
    console.log(`Extension ID:     ${id}`);
    console.log(`Extension folder: ${EXTENSION_DIR}`);
    console.log(`Manifests:        ${manifests.length ? manifests.map((m) => `${m.name} (${m.file})`).join(', ') : 'not installed (run: chrome-pane extension install)'}`);
    if (hosts.length) {
      const list = hosts.map((h) => `${h.profileName ? `${h.profileName} (${h.profileId})` : h.profileId} [pid ${h.pid || '?'}]`).join(', ');
      console.log(`Connected:        ${hosts.length} profile${hosts.length === 1 ? '' : 's'} — ${list}`);
    } else if (denied) {
      console.log('Connected:        permission denied probing extension sockets');
      process.exitCode = 1;
    } else {
      console.log(`Connected:        none (load extension in Chrome; log: ${extLogPath()})`);
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`unknown extension subcommand ${JSON.stringify(sub)} (install, status, remove, path)`);
}
