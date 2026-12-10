import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function stateDir() {
  if (process.env.CHROME_PANE_STATE) return process.env.CHROME_PANE_STATE;
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'chrome-pane');
}
export const socketPath = () => process.env.CHROME_PANE_SOCKET || path.join(stateDir(), 'bridge.sock');
export const logPath = () => path.join(stateDir(), 'bridge.log');
export const pidPath = () => path.join(stateDir(), 'bridge.pid');
export const errPath = () => path.join(stateDir(), 'bridge.err');
export const extDir = () => path.join(stateDir(), 'ext');
export const extSocketPath = () => process.env.CHROME_PANE_EXT_SOCKET || path.join(stateDir(), 'ext.sock');
export const extPidPath = () => path.join(stateDir(), 'ext.pid');
export const extLogPath = () => path.join(stateDir(), 'ext.log');
export const nativeHostScriptPath = () => path.join(stateDir(), 'native-host.sh');

// Where each Chromium browser keeps the file that names its debugging port.
export function userDataDirs() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge']
      .map((d) => path.join(base, d));
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [
    ...['google-chrome', 'google-chrome-beta', 'google-chrome-unstable', 'chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge'].map((d) => path.join(base, d)),
    // The same browsers as a snap or a flatpak keep their folder elsewhere.
    path.join(home, 'snap/chromium/common/chromium'),
    path.join(home, '.var/app/com.google.Chrome/config/google-chrome'),
    path.join(home, '.var/app/org.chromium.Chromium/config/chromium'),
  ];
}

/** Where each Chromium browser looks for Native Messaging host manifests. */
export function nativeHostDirs(platform = process.platform, home = os.homedir(), xdg = process.env.XDG_CONFIG_HOME) {
  if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return [
      { id: 'chrome', name: 'Google Chrome', dir: path.join(base, 'Google/Chrome/NativeMessagingHosts') },
      { id: 'beta', name: 'Google Chrome Beta', dir: path.join(base, 'Google/Chrome Beta/NativeMessagingHosts') },
      { id: 'canary', name: 'Google Chrome Canary', dir: path.join(base, 'Google/Chrome Canary/NativeMessagingHosts') },
      { id: 'chromium', name: 'Chromium', dir: path.join(base, 'Chromium/NativeMessagingHosts') },
      { id: 'brave', name: 'Brave Browser', dir: path.join(base, 'BraveSoftware/Brave-Browser/NativeMessagingHosts') },
      { id: 'edge', name: 'Microsoft Edge', dir: path.join(base, 'Microsoft Edge/NativeMessagingHosts') },
    ];
  }
  const base = xdg || path.join(home, '.config');
  return [
    { id: 'chrome', name: 'Google Chrome', dir: path.join(base, 'google-chrome/NativeMessagingHosts') },
    { id: 'beta', name: 'Google Chrome Beta', dir: path.join(base, 'google-chrome-beta/NativeMessagingHosts') },
    { id: 'canary', name: 'Google Chrome Unstable', dir: path.join(base, 'google-chrome-unstable/NativeMessagingHosts') },
    { id: 'chromium', name: 'Chromium', dir: path.join(base, 'chromium/NativeMessagingHosts') },
    { id: 'brave', name: 'Brave Browser', dir: path.join(base, 'BraveSoftware/Brave-Browser/NativeMessagingHosts') },
    { id: 'edge', name: 'Microsoft Edge', dir: path.join(base, 'microsoft-edge/NativeMessagingHosts') },
  ];
}

/** The browser's DevTools WebSocket, from its DevToolsActivePort file. */
export function chromeWsUrl(opts = {}) {
  if (opts.ws || process.env.CHROME_PANE_WS) return opts.ws || process.env.CHROME_PANE_WS;
  return chromeRunning(opts).url;
}

/** The folder and DevTools WebSocket of the browser that runs now (the newest DevToolsActivePort). */
export function chromeRunning(opts = {}) {
  const dirs = opts.userDataDir || process.env.CHROME_PANE_USER_DATA_DIR
    ? [opts.userDataDir || process.env.CHROME_PANE_USER_DATA_DIR]
    : userDataDirs();
  // The newest file: a browser that crashed leaves its own behind, and the one running now
  // wrote later.
  let best = null;
  let denied = null;
  for (const dir of dirs) {
    let text, at;
    const file = path.join(dir, 'DevToolsActivePort');
    try { text = fs.readFileSync(file, 'utf8'); at = fs.statSync(file).mtimeMs; }
    catch (e) { if (e?.code === 'EPERM' || e?.code === 'EACCES') denied ??= { file, code: e.code }; continue; }
    const [port, wsPath] = text.trim().split('\n');
    if (/^\d+$/.test(port) && wsPath && (!best || at > best.at)) best = { at, dir, url: `ws://127.0.0.1:${port}${wsPath}` };
  }
  if (best) return best;
  if (denied) throw new Error(`Cannot read ${denied.file} (${denied.code}). Grant this terminal permission to access Chrome app data (macOS: Full Disk Access), or install the extension (chrome-pane extension install).`);
  throw new Error('Chrome has remote debugging off. Turn it on at chrome://inspect/#remote-debugging, or install the extension (chrome-pane extension install).');
}

// The program of each browser folder above, which opens a window of one of its profiles.
const PROGRAMS = {
  darwin: {
    'Google/Chrome': '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'Google/Chrome Beta': '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
    'Google/Chrome Canary': '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    Chromium: '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'BraveSoftware/Brave-Browser': '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    'Microsoft Edge': '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  },
  linux: {
    'google-chrome': 'google-chrome', 'google-chrome-beta': 'google-chrome-beta', 'google-chrome-unstable': 'google-chrome-unstable',
    chromium: 'chromium', 'BraveSoftware/Brave-Browser': 'brave-browser', 'microsoft-edge': 'microsoft-edge',
  },
};

/**
 * One profile of the browser that runs now, by the name the person gave it ("Work") or its folder
 * ("Profile 2"), and the program that opens a window of it. Chrome's DevTools cannot open a tab
 * in a profile other than its first one: that program, asked for the profile, can.
 */
export function chromeProfile(name, opts = {}) {
  const { dir } = chromeRunning(opts);
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(path.join(dir, 'Local State'), 'utf8')).profile?.info_cache ?? {}; } catch {}
  const all = Object.entries(cache).map(([folder, p]) => ({ folder, name: p.name ?? folder }));
  const want = name.trim().toLowerCase();
  const found = all.find((p) => p.name.toLowerCase() === want) ?? all.find((p) => p.folder.toLowerCase() === want);
  if (!found) throw new Error(`no Chrome profile ${JSON.stringify(name)}; the profiles: ${all.map((p) => p.name).join(', ') || 'none found'}`);
  const programs = PROGRAMS[process.platform] ?? {};
  const known = Object.entries(programs).find(([d]) => dir.endsWith(path.sep + d) || dir.endsWith('/' + d));
  const program = process.env.CHROME_PANE_PROGRAM || known?.[1];
  if (!program) throw new Error(`which program runs the browser of ${dir} is not known: set CHROME_PANE_PROGRAM`);
  return { ...found, dir, program };
}
