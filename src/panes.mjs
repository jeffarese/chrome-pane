// What viewers and agents tell each other, as small files in the state folder.
//
// A viewer writes which tab it shows (panes/<its pid>.json), so that an agent's command, which
// is another process, knows the tab of the pane beside it. An agent writes what it is doing to a
// tab (agent/<tab>.json), which the viewers of that tab show in their bar. Files, not messages
// through the bridge: the bridge holds the one connection Chrome approved, and changing what it
// does would mean restarting it and asking the person to approve again.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './paths.mjs';

const dirOf = (name) => path.join(stateDir(), name);

/** What a bridge's command line has, to tell its pid from a number some other program got later. */
export const BRIDGE = 'chrome-pane.mjs bridge';
// A running viewer or holder touches its file this often. One touched within twice that and a
// bit is its writer's still: there is no need to ask `ps` whose the pid is, which takes longer
// than the rest of an agent's command.
const BEAT = 5000, FRESH = 12000;

/**
 * Is the process with that pid one of chrome-pane's? A pid stays in a file after its process
 * died (a kill, a power cut), and the system then gives the number to some other program.
 * EPERM (e.g. inside a sandbox) means the process is alive and inaccessible — never treat it
 * as dead, or a restricted caller would clobber a running bridge's pid/socket.
 */
export function ours(pid, word = 'chrome-pane') {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { return e?.code === 'EPERM'; }
  const r = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  if (r.error) return true; // no ps to ask: the pid is alive, which is all there is to know
  if (r.status !== 0 && /not permitted|denied|EPERM/i.test(r.stderr || '')) return true;
  return r.status === 0 && r.stdout.includes(word);
}

/** The same for a pane's file: its writer touched it a moment ago, or `ps` says. */
function running(file, pid) {
  try {
    if (Date.now() - fs.statSync(file).mtimeMs < FRESH) { process.kill(pid, 0); return true; }
  } catch (e) { return e?.code === 'EPERM'; } // alive, and not this caller's to see (a sandbox)
  return ours(pid);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

/**
 * This viewer shows that tab (targetId: null while it shows none). `where`: its Herdr space, tab
 * and terminal, if any. `dialog`: the alert or question the page stopped at, if it did. `posted`:
 * the page is the answer to a form that was sent, so a reload would send the form again.
 */
export function registerPane(targetId, where = {}, dialog = null, at = Date.now(), posted = false) {
  writeJson(paneFile(process.pid), { pid: process.pid, targetId, at, ...where, dialog, ...(posted ? { posted: true } : {}) });
}

/** Keeps saying that this process runs, for as long as it does. */
export function keepBeating() {
  setInterval(() => { const now = new Date(); try { fs.utimesSync(paneFile(process.pid), now, now); } catch {} }, BEAT).unref();
}
const paneFile = (pid) => path.join(dirOf('panes'), `${pid}.json`);
/** Whether that viewer or holder is still there: it takes its file away when it goes. */
export const isThere = (pid) => fs.existsSync(paneFile(pid)) && ours(pid);

export function unregisterPane() {
  try { fs.unlinkSync(paneFile(process.pid)); } catch {}
  try { fs.unlinkSync(barFile(process.pid)); } catch {}
}

/**
 * What a viewer's bar says (the page, whether it loads, what it asks), as the JSON text the
 * viewer keeps up to date: `chrome-pane bar` prints it, with no pane to look at.
 */
const barFile = (pid) => path.join(dirOf('agent'), `pane-${pid}.bar.json`);
export function writeBar(text) {
  const file = barFile(process.pid);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
export const readBar = (pid) => readJson(barFile(pid));

/** The running viewers that show a tab (`all`: those that show none yet, too), the one that changed tab last first. */
export function listPanes({ all = false, session = null } = {}) {
  let names = [];
  try { names = fs.readdirSync(dirOf('panes')); } catch {}
  const panes = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dirOf('panes'), name);
    const p = readJson(file);
    if (!p || !running(file, p.pid)) { try { fs.unlinkSync(file); } catch {} continue; }
    if (session && p.session !== session) continue;
    if (p.targetId || all) panes.push(p);
  }
  return panes.sort((a, b) => b.at - a.at);
}

const safe = (targetId) => String(targetId).replace(/[^A-Za-z0-9_-]/g, '');
export const notesDir = () => dirOf('agent');

/** What an agent is doing to a tab, for the viewers' bar; null when it is done. */
export function writeNote(targetId, text) {
  const file = path.join(notesDir(), `${safe(targetId)}.json`);
  if (text === null) { try { fs.unlinkSync(file); } catch {} return; }
  writeJson(file, { text, at: Date.now() });
}

export const readNote = (targetId) => readJson(path.join(notesDir(), `${safe(targetId)}.json`));

/**
 * What an agent asks the viewer of a tab to do for it: answer the page's dialog. Chrome lets
 * only a connection that was there when the dialog opened answer it, and an agent's command
 * connects anew each time; the viewer's stays. { dialog: { accept, text } }, or null to take it back.
 */
export function writeAsk(targetId, ask) {
  const file = path.join(notesDir(), `${safe(targetId)}.ask.json`);
  if (ask === null) { try { fs.unlinkSync(file); } catch {} return; }
  writeJson(file, { ...ask, at: Date.now() });
}
export const readAsk = (targetId) => readJson(path.join(notesDir(), `${safe(targetId)}.ask.json`));

/**
 * What a tab needs the person for, as an agent says it: { text, at }. A refused field says so by
 * itself; what `chrome-pane ask` asked is `asked`, and `waits` is how long that command waits for
 * the answer. It stays until the agent takes it back (null), the person says it is done (doneAt),
 * or an hour went by.
 */
const needFile = (targetId) => path.join(notesDir(), `${safe(targetId)}.need.json`);
export function writeNeed(targetId, text) {
  if (text === null) { try { fs.unlinkSync(needFile(targetId)); return true; } catch { return false; } }
  writeJson(needFile(targetId), { text, at: Date.now() });
  return true;
}
/** What was asked last in that tab, be it done or old; null when it was taken back. */
export const lastNeed = (targetId) => readJson(needFile(targetId));
/** What is asked in that tab now, or null. */
export function readNeed(targetId) {
  const need = lastNeed(targetId);
  return typeof need?.text === 'string' && !need.doneAt && Date.now() - Math.max(need.at, need.waits ?? 0) < 3600000 ? need : null;
}
/**
 * Asks it, and says that a command waits `ms` for the answer. The same words asked again are the
 * same request: one still open does not call the person anew, and one they did in the last ten
 * minutes, while no command waited, is done (doneAt).
 */
export function askNeed(targetId, text, ms) {
  const last = lastNeed(targetId), now = Date.now(), same = last?.text === text;
  if (same && last.asked && now - last.doneAt < 600000) return last;
  const need = { text, at: same && readNeed(targetId) ? last.at : now, asked: true, waits: now + ms };
  writeJson(needFile(targetId), need);
  return need;
}
/** The command that waited for it gave up; the request stays. */
export function stopWaiting(targetId) {
  const need = readNeed(targetId);
  if (need) writeJson(needFile(targetId), { ...need, waits: 0 });
}
/** The person says it is done: told to the command that asked, now or when it asks again. */
export function doneNeed(targetId) {
  const need = readNeed(targetId);
  if (need?.asked) writeJson(needFile(targetId), { ...need, waits: 0, doneAt: Date.now() });
  else writeNeed(targetId, null);
}

/** Whether a file of the notes folder tells this viewer something: about itself, or about one of these tabs. */
export function ownNote(name, targetIds, pid = process.pid) {
  const [id, ...rest] = String(name).split('.'), kind = rest.slice(-2).join('.');
  if (rest.at(-1) !== 'json') return false;
  if (id === `pane-${pid}`) return kind !== 'bar.json';
  return kind !== 'before.json' && targetIds.some((t) => t && safe(t) === id);
}

/**
 * What the controls a multiplexer draws for a pane (Herdr's pane header) ask its viewer to do:
 * { act, arg }, as a click on the viewer's own bar would. One file each, taken in the order
 * they were asked: two clicks in a row are two actions.
 */
let asked = 0;
export function pushAct(pid, act, arg = null) {
  writeJson(path.join(notesDir(), `pane-${pid}.${Date.now()}-${process.pid}-${asked++}.act.json`), { act, arg, at: Date.now() });
}
export function takeActs(pid = process.pid) {
  let names = [];
  try { names = fs.readdirSync(notesDir()); } catch {}
  const acts = [];
  for (const name of names.filter((n) => n.startsWith(`pane-${pid}.`) && n.endsWith('.act.json')).sort()) {
    const file = path.join(notesDir(), name);
    const a = readJson(file);
    try { fs.unlinkSync(file); } catch {}
    // One that waited: asked of a viewer that was not there to hear it.
    if (a && typeof a.act === 'string' && Date.now() - a.at < 15000) acts.push(a);
  }
  return acts;
}

/**
 * Whether the multiplexer of that name drew the controls itself for a pane within the last
 * hour (its header says so every half minute): a new pane then starts without a bar of its
 * own, and puts one up if nothing claims it. Older than that, the header may be gone for good.
 */
const drawnFile = (host) => path.join(stateDir(), `drawn-by-${safe(host)}`);
export function drawnBy(host, now = Date.now()) {
  try { return now - fs.statSync(drawnFile(host)).mtimeMs < 3600000; } catch { return false; }
}
export function setDrawnBy(host, drawn) {
  try {
    if (drawn) { fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 }); fs.writeFileSync(drawnFile(host), '', { mode: 0o600 }); }
    else fs.unlinkSync(drawnFile(host));
  } catch {}
}

/**
 * What a tab showed before the action that stopped its page at a dialog: the command that
 * answers the dialog tells the outcome against it. null to take it back.
 */
export function writeBefore(targetId, before) {
  const file = path.join(notesDir(), `${safe(targetId)}.before.json`);
  if (before === null) { try { fs.unlinkSync(file); } catch {} return; }
  writeJson(file, { ...before, at: Date.now() });
}
export const readBefore = (targetId) => readJson(path.join(notesDir(), `${safe(targetId)}.before.json`));

/** Per tab, the document its refs were given for: { loaderId, gen }. */
export const readDoc = (targetId) => readJson(path.join(dirOf('docs'), `${safe(targetId)}.json`));
export function writeDoc(targetId, doc) {
  writeJson(path.join(dirOf('docs'), `${safe(targetId)}.json`), doc);
  // Tabs close without anyone telling: what was kept about one a week ago is of no use.
  for (const dir of [dirOf('docs'), notesDir()]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    for (const name of names) {
      const file = path.join(dir, name);
      try { if (Date.now() - fs.statSync(file).mtimeMs > 7 * 86400000) fs.unlinkSync(file); } catch {}
    }
  }
}
