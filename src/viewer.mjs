// The viewer: Chrome tabs drawn in this terminal, one or several side by side, with the mouse
// and the keyboard sent to them. Each tab is a Screen (screen.mjs), with its frames and what is
// known of its page; this is what is around them: the terminal, the bar, where each tab goes,
// which one has the keyboard and which one needs the person, the list of Chrome's tabs, and
// what agents and the multiplexer ask.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { calls, unread } from './attention.mjs';
import { actAt, barParts, editKey, editOf, looks, paint } from './bar.mjs';
import { canConnect, connect } from './cdp.mjs';
import { hostOf } from './hosts.mjs';
import { InputParser } from './input.mjs';
import { keyCalls } from './keys.mjs';
import { Link } from './link.mjs';
import { doneNeed, drawnBy, keepBeating, notesDir, ownNote, readAsk, readNeed, readNote, registerPane, setDrawnBy, takeActs, unregisterPane, writeAsk, writeBar, writeNeed } from './panes.mjs';
import { socketPath } from './paths.mjs';
import { Screen } from './screen.mjs';
import { layout, MOST, stripParts, titleParts } from './split.mjs';
import { fit, normalizeUrl, oneLine } from './util.mjs';

const ST = '\x1b\\';
const MOUSE_ON = '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1016l\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l';
const BUTTONS = ['left', 'middle', 'right'];
// Asks the terminal its text and background colours: the bar is drawn in shades of them.
const COLORS = `\x1b]10;?${ST}\x1b]11;?${ST}`;
// Clears the pane, and frees every picture the terminal holds for it.
const WIPE = `\x1b_Ga=d,d=A,q=2${ST}\x1b[0m\x1b[2J`;
// This program, for the controls a multiplexer draws: they run it to say what was clicked.
const MAIN = fileURLToPath(new URL('./chrome-pane.mjs', import.meta.url));
const WAITING = 'Waiting for Chrome: accept its “Allow remote debugging?” prompt.\nIf you do not see it, switch to Chrome — it can open behind other windows.';
// The connection ended: this long until the first try to connect again, and until each one at most.
const SOON = 1000, LATEST = 5000;
// A prompt of Chrome's that was open at least this long was answered, with no: one that Chrome
// turned away by itself (it is starting, or gone) ends at once.
const ANSWERED = 1000;
// Whether what has the keyboard in the page takes text. A frame of another site cannot be looked
// into: it may well be a field.
const TYPING = `(() => {
  let e = document.activeElement;
  for (let i = 0; e && i < 20; i++) {
    if (e.shadowRoot && e.shadowRoot.activeElement) { e = e.shadowRoot.activeElement; continue; }
    if (e.tagName !== 'IFRAME' && e.tagName !== 'FRAME') break;
    let inner = null;
    try { inner = e.contentDocument; } catch {}
    if (!inner) return true;
    e = inner.activeElement;
  }
  if (!e) return false;
  if (e.isContentEditable || e.tagName === 'TEXTAREA') return true;
  return e.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/i.test(e.type);
})()`;
const MASK = { left: 1, right: 2, middle: 4 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isPage = (t) => t.type === 'page' && !/^(devtools|chrome-extension|chrome-untrusted):/.test(t.url);

export class Viewer {
  constructor(opts = {}) {
    this.opts = opts;
    this.out = opts.out ?? process.stdout;
    this.inp = opts.inp ?? process.stdin;
    this.parser = new InputParser();
    this.term = { cols: this.out.columns || 80, rows: this.out.rows || 24, cellW: 8, cellH: 17 };
    // The rows the bar takes: none while a page is shown under controls the multiplexer draws.
    Object.defineProperty(this.term, 'bar', { enumerable: true, get: () => (this.hosted && this.mode === 'page' && this.tab ? 0 : 1) });
    this.pixelMouse = false;
    this.mode = 'message';       // message | page | tabs
    this.message = 'Connecting to Chrome…';
    this.screens = [];           // the tabs the pane has, in the order they are laid out
    this.here = null;            // the one with the keyboard, which the bar is about
    this.zoom = false;           // only that one is shown, large; the others wait
    this.titles = [];            // the lines over the tabs, as drawn: { row, col0, cols, parts, screen }
    this.work = null;            // the one agents act on, but for those with a tab of their own:
    this.owners = new Map();     // an agent's terminal ('' outside a multiplexer) -> its Screen; null: that left the pane
    this.news = new Set();       // tabs whose title counts more unread things than when last looked at
    this.counted = new Map();    // tab -> how many its title counts
    this.edit = null;            // the address being typed ({ text, cur, all }), or null
    this.parts = [];             // the bar as drawn: its pieces, and what a click on each does
    this.hot = null;             // the button of the bar under the mouse
    this.colors = { fg: null, bg: null }; // the terminal's own, once it has told them
    this.look = looks();         // how the bar's pieces are painted
    this.pageIds = new Set();    // Chrome's tabs, to count them
    this.host = null;            // the multiplexer this runs in, if any
    this.hosted = false;         // the multiplexer draws the controls: no bar of this viewer's own
    this.claimed = 0;            // when it last said so itself (its header repeats it while it is there)
    this.focusN = 0;             // counts the times its address field was asked for (Ctrl+L)
    this.pickN = 0;              // and the times the list of tabs was (Ctrl+T), where the multiplexer shows its own
    this.hostTabs = false;       // the multiplexer has a list of tabs of its own to show
    this.hostNeeds = false;      // its controls say what a tab needs the person for
    this.said = '';              // what it was last told the bar says
    this.status = 'idle';        // what it was last told of the pane: idle, or blocked (a tab needs the person)
    this.where = {};             // the multiplexer's terminal this runs in, and what it says of its tab, if any
    // auto: half the pixels while the page moves, the sharp picture once it rests.
    // sharp: every frame at full size. fast: never the sharp one.
    this.quality = ['sharp', 'fast'].includes(opts.quality) ? opts.quality : 'auto';
    this.minFrameMs = 1000 / (opts.fps || 20);
    this.tiling = opts.parts !== false;
    this.held = 0;               // the mouse buttons that are down
    this.heldIn = null;          // the tab they went down in: a drag stays its own
    this.lastClick = { t: 0, x: 0, y: 0, button: '', count: 0 };
    this.tabs = [];
    this.sel = 0;
    this.closing = null;         // the tab that x was pressed on in the list: closed if x is pressed again
    this.notice = null;          // a line shown in the bar for a moment
    this.bridgeState = 'connecting'; // connecting | waiting (for the person to allow Chrome's connection) | ready | disconnected
    this.offline = false;        // the connection to Chrome ended, and the next try to connect has not begun
    this.retryIn = SOON;         // how long until that one
    this.waitedAt = 0;           // when Chrome began to ask the person to allow the connection, if it does
    this.wanted = null;          // a page an agent asked for before the connection was there: { url, at }
    this.kept = [];              // the tabs the pane had when it did
    this.restoring = false;      // they are on their way back
    this.without = [];           // the agents whose own tab had left it by then
    this.gone = [];              // the ones Chrome let go of last: when it quits, it does so first
    this.startedAt = Date.now();
    this.session = opts.session || process.env.CHROME_PANE_SESSION || null;
    this.sameWindow = Boolean(opts.sameWindow || /^(1|true|yes)$/i.test(process.env.CHROME_PANE_SAME_WINDOW ?? ''));
    // CHROME_PANE_DEBUG=<file>: what came in from the terminal and from Chrome, one line each.
    // CHROME_PANE_DEBUG logs everything, keys and addresses included. CHROME_PANE_TRACE logs
    // only what is drawn and when: safe to leave on in a pane someone types passwords in.
    const log = process.env.CHROME_PANE_DEBUG || process.env.CHROME_PANE_TRACE;
    this.quiet = !process.env.CHROME_PANE_DEBUG;
    this.debug = null;
    if (log) {
      // The log can hold what was typed: a file of the person's alone, and never through a link
      // someone else left at that path.
      const fd = fs.openSync(log, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.fchmodSync(fd, 0o600); } catch {}
      this.debug = (...a) => fs.writeSync(fd, `${Date.now() % 10000000} ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);
    }
    this.link = new Link(this.out, { rate: opts.rate, debug: this.debug, onWake: () => this.woke() });
  }

  w(s) { return this.out.write(s); }
  flushed() { return new Promise((r) => this.out.write('', r)); }
  /** The tab the bar is about. */
  get tab() { return this.here?.tab ?? null; }
  get scale() { return this.opts.scale || (this.term.cellH >= 26 ? 2 : 1); }
  /** The pane's size as one value: its cells and their pixels. */
  sizeKey() { return `${this.term.cols}x${this.term.rows} ${this.term.cellW}x${this.term.cellH} ${this.term.bar}`; }
  /** The cells under the bar. */
  area() { return { col0: 0, row0: this.term.bar, cols: this.term.cols, rows: Math.max(1, this.term.rows - this.term.bar) }; }
  screenOf(targetId) { return this.screens.find((s) => s.tab?.targetId === targetId) ?? null; }

  // ------------------------------------------------------------------ start and stop

  async run() {
    if (!this.inp.isTTY || !this.out.isTTY) throw new Error('the viewer needs a terminal');
    this.inp.setRawMode(true);
    this.inp.resume();
    // Herdr lists a program that reports a state as an agent; the page's title is the row's.
    this.w(`\x1b[?1049h\x1b[?25l\x1b[2J${MOUSE_ON}\x1b[?1016h\x1b[?2004h\x1b]7501;state=idle:app=chrome${ST}\x1b]2;Chrome${ST}`);
    this.inp.on('data', (d) => this.onInput(this.parser.feed(d)));
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => this.quit());
    // The terminal can also go without a signal (the program that held it died): leave then too,
    // or this would stay attached to the tab, holding it at the pane's size.
    for (const stream of [this.inp, this.out]) stream.on('error', () => this.quit());
    for (const ev of ['end', 'close']) this.inp.on(ev, () => this.quit());
    process.on('exit', () => { unregisterPane(); this.restore(); });
    // An agent's command finds the tab to act on by the pane of its own tab of Herdr, Rex or Tern.
    try { this.host = hostOf(); } catch {}
    try { this.where = this.host?.where(process.env) ?? {}; } catch {}
    // The terminal it would be told about is another program's (this runs in a terminal inside it).
    try { if (this.host?.publish && this.host.mine && !this.host.mine(process.env)) this.host = { ...this.host, publish: null, answers: false }; } catch {}
    this.link.answers = Boolean(this.host?.answers);
    // Where the multiplexer drew the controls last time, it is about to again: no bar meanwhile,
    // or the page would be laid out twice. Nothing claims the pane (its tab is not on screen,
    // the header is gone): the bar comes back.
    if (this.host?.publish && !this.opts.bar && drawnBy(this.host.id)) {
      this.hosted = true;
      setTimeout(() => { if (!this.claimed) this.setNative(false); }, 4000).unref();
    }
    // A header that went without a word (the app was killed, its mod replaced) stops saying so.
    setInterval(() => { if (this.hosted && this.claimed && Date.now() - this.claimed > 80000) this.setNative(false); }, 10000).unref();
    // Known from the start, before it shows a tab: an agent asking for a page then asks this
    // pane, and does not open a second one beside it.
    this.announce();
    keepBeating();
    try {
      fs.mkdirSync(notesDir(), { recursive: true, mode: 0o700 });
      // Every pane's notes are in that folder: only what is about this one is looked at.
      fs.watch(notesDir(), (_, name) => { if (!name || ownNote(name, this.screens.flatMap((s) => [s.tab?.targetId, s.backTo]))) this.readAgent(); }).unref?.();
    } catch {}
    this.out.on('resize', () => this.onResize());
    await this.measure();
    this.draw();
    try { await this.connect(); } catch (e) { return this.fail(e.message); }
    setInterval(() => { for (const s of this.screens) if (s.box) s.refreshInfo(); }, 2000).unref();
    // The tabs it does not show too: Chrome says when one goes to another page, and not when a
    // title begins to count new mail.
    setInterval(() => { if (this.ready && !this.link.asleep) this.pages().catch(() => {}); }, 5000).unref();
    setInterval(() => { for (const s of this.screens) s.check(); }, 3000).unref();
    setInterval(() => this.tellStatus(), 1000).unref();
    // A multiplexer makes a cell size up for a pane no window shows, and need not say when a
    // window then gives it a real one (the columns and rows may stay the same): asked again.
    // And its colours, which a change of theme changes.
    setInterval(() => this.w(`\x1b[16t${COLORS}`), 3000).unref();
    await this.begin();
  }

  /** Connects to Chrome, through the bridge. Resolves once Chrome lets it in. */
  async connect() {
    this.waitedAt = 0;
    const cdp = await connect(this.opts);
    if (this.quitting) return cdp.close();
    this.cdp = cdp;
    const waiting = () => { this.waitedAt ||= Date.now(); this.bridgeState = 'waiting'; this.announce(); this.say(WAITING); };
    cdp.on('bridge', (state) => { if (state === 'waiting') waiting(); });
    cdp.on('close', (why) => { if (this.cdp === cdp) this.cut(why); });
    cdp.on('event', (method, params, sid) => { if (this.cdp === cdp) this.onEvent(method, params, sid); });
    if (cdp.state === 'waiting') waiting();
    await cdp.ready();
    this.ready = true;
    this.retryIn = SOON;
    this.bridgeState = 'connecting';
    this.announce();
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    // The tabs Chrome already told this connection about are not announced again: counted now.
    this.pages().then(() => this.drawBar()).catch(() => {});
  }

  /**
   * The connection ended: Chrome quit or was updated, or someone stopped the bridge. The pane
   * stays, says so, and connects again to the same tabs (see again).
   */
  cut(why) {
    if (this.quitting || !this.ready) return;
    // Cut again before they were all back, there is no more to keep than there was.
    if (!this.restoring) {
      this.kept = [...this.justGone(), ...this.screens.filter((s) => s.tab).map((s) => this.entry(s))].sort((a, b) => a.n - b.n);
      // The agents whose tab had left the pane before: it still has, when the others are back.
      this.without = [...this.owners].filter(([, s]) => !s).map(([by]) => by);
    }
    this.restoring = false;
    this.gone = [];
    for (const s of this.screens) s.detach();
    this.noTabs();
    // Nothing that was begun can go on: else Enter would answer that, and not connect again.
    this.edit = null;
    this.closing = null;
    this.pageIds.clear();
    this.again(why || 'the connection ended');
  }

  /**
   * Not connected: says why, and tries again in a moment, later each time. Once the person has
   * said no to Chrome's prompt it waits for them (or for another pane's connection), or the
   * prompt would be back a second later, for ever.
   */
  again(why) {
    if (this.quitting) return;
    this.ready = false;
    this.offline = true;
    this.bridgeState = 'disconnected';
    why = oneLine(why).replace(/\.$/, '');
    const no = this.waitedAt && Date.now() - this.waitedAt > ANSWERED;
    this.waitedAt = 0;
    clearTimeout(this.retryTimer);
    const shared = async () => {
      if (await canConnect(this.opts.socket || socketPath())) return this.reconnect();
      if (this.offline) { this.retryTimer = setTimeout(shared, LATEST); this.retryTimer.unref?.(); }
    };
    this.retryTimer = setTimeout(no ? shared : () => this.reconnect(), no ? LATEST : this.retryIn);
    this.retryTimer.unref?.();
    this.tellOffline(no ? `Not connected to Chrome (${why}).\nEnter: connect again · Ctrl+Q: quit`
      : `Disconnected from Chrome (${why}).\nReconnecting in ${Math.round(this.retryIn / 1000)}s…  Enter: retry now · Ctrl+Q: quit`);
    this.retryIn = no ? SOON : Math.min(this.retryIn * 2, LATEST);
    this.announce();
  }
  tellOffline(text) { this.mode = 'message'; this.message = text; this.draw(); }

  /** A tab of the pane as cut() keeps it: what it was, and whose. */
  entry(s) {
    return { targetId: s.tab.targetId, url: s.tab.url, n: this.screens.indexOf(s), here: s === this.here, work: s === this.work,
      by: [...this.owners].filter(([, x]) => x === s).map(([by]) => by), at: Date.now() };
  }
  justGone() { return this.gone.filter((g) => Date.now() - g.at < 3000); }

  /** Connected, with the tabs there are to show. With none: the page an agent waits for, or the list of Chrome's. */
  async settled(note = '') {
    const { url, at } = this.wanted ?? {};
    this.wanted = null;
    this.bridgeState = 'ready';
    if (this.screens.length) return this.announce();
    this.owners.clear();
    this.announce();
    if (url && Date.now() - at < 60000) await this.open(url);
    else await this.showTabs(note);
  }

  /** Connects again after cut(), to the same tabs. */
  async reconnect() {
    if (!this.offline) return;
    this.offline = false;
    clearTimeout(this.retryTimer);
    this.bridgeState = 'connecting';
    this.announce();
    this.say('Connecting to Chrome…');
    try {
      await this.connect();
      if (this.quitting) return;
      this.restoring = true;
      const { cdp, kept } = this, still = () => this.ready && this.cdp === cdp;
      const has = (k) => pages.some((p) => p.targetId === k.targetId || p.url === k.url);
      let pages = await this.pages();
      // A Chrome that has just started may still be opening its tabs again.
      const same = pages.some((p) => kept.some((k) => k.targetId === p.targetId));
      for (let i = 0; i < 16 && !same && still() && !kept.every(has); i++) { await sleep(250); pages = await this.pages(); }
      for (const k of kept) {
        if (!still()) return;
        // Chrome gives its tabs new ids when it starts: the one with the same address then.
        const t = pages.find((p) => p.targetId === k.targetId) ?? pages.find((p) => p.url === k.url && !this.screenOf(p.targetId));
        const s = t ? await this.show(t.targetId, { beside: this.screens.length > 0, focus: k.here }).catch(() => null) : null;
        // Each agent has its own again, or knows that it is gone: never another in its place.
        for (const by of k.by) this.owners.set(by, s);
        if (s && k.work) this.work = s;
      }
      if (!still()) return;
      this.restoring = false;
      this.kept = [];
      for (const by of this.without) if (!this.owners.has(by)) this.owners.set(by, null);
      await this.settled('Reconnected to Chrome.');
    } catch (e) {
      // Connected, and it is the page that would not open; or cut again, which has been seen to.
      if (this.ready) { this.restoring = false; this.showTabs(oneLine(e.message)).catch(() => {}); }
      else if (!this.offline) this.again(e.message);
    }
  }

  /**
   * Opens a tab in Chrome: in a window of its own that takes no focus, so that turning to another
   * tab in the person's own window does not pause the pane (one before 159 draws only the tab in
   * front). `--same-window`: in that window.
   */
  async createTab(url) {
    const at = { url: normalizeUrl(url) ?? 'about:blank', background: true };
    // Only the extension opens tabs in a profile by its name.
    if (this.opts.profile && this.cdp?.transport === 'extension') at.profile = this.opts.profile;
    if (!this.sameWindow) {
      try { return await this.cdp.send('Target.createTarget', { ...at, newWindow: true }); }
      catch (e) { if (at.profile && /no connected Chrome profile/i.test(e.message)) throw e; }
    }
    return await this.cdp.send('Target.createTarget', at);
  }

  /** Asks the terminal for its cell size and whether it reports the mouse in pixels. */
  measure() {
    return new Promise((resolve) => {
      this.measured = resolve;
      this.w(`\x1b[16t\x1b[?1016$p${COLORS}${this.link.question()}\x1b[c`);
      setTimeout(resolve, 700);
    }).then(() => { this.measured = null; if (!this.pixelMouse) this.w('\x1b[?1016l'); });
  }

  async begin() {
    const o = this.opts, urls = o.urls ?? (o.url ? [o.url] : []), tabs = [o.tab ?? []].flat();
    try {
      for (const url of urls.slice(0, MOST)) await this.open(url, { beside: this.screens.length > 0, focus: false });
      if (tabs.length) {
        let pages = await this.pages();
        if (o.profile) {
          const its = String(o.profile).trim().toLowerCase(), some = pages.filter((t) => [t.profile, t.profileId].some((p) => String(p || '').toLowerCase() === its));
          if (some.length) pages = some;
        }
        for (const tab of tabs) {
          const want = String(tab).toLowerCase(), free = pages.filter((t) => !this.screenOf(t.targetId));
          const hit = free.find((t) => t.targetId === tab) ?? free.find((t) => `${t.title} ${t.url}`.toLowerCase().includes(want));
          if (hit && this.screens.length < MOST) await this.show(hit.targetId, { beside: this.screens.length > 0, focus: false });
        }
      }
      await this.settled();
    } catch (e) { if (!this.offline) this.fail(e.message); }
  }

  restore() {
    if (this.restored) return;
    this.restored = true;
    try {
      this.out.write(`${WIPE}${MOUSE_OFF}\x1b[?2004l\x1b[?25h\x1b[?1049l`);
      if (this.inp.isTTY) this.inp.setRawMode(false);
    } catch {}
  }

  async quit(code = 0) {
    if (this.quitting) return;
    this.quitting = true;
    clearTimeout(this.retryTimer);
    // Detaching gives the tabs their own size back before we go.
    if (this.cdp && !this.cdp.closed) await Promise.race([Promise.all(this.screens.map((s) => s.detach())), sleep(500)]);
    await this.unpublish();
    this.restore();
    await Promise.race([this.flushed(), sleep(300)]);
    process.exit(code);
  }

  async fail(text) {
    if (this.quitting) return;
    this.quitting = true;
    await this.unpublish();
    this.restore();
    this.out.write(`chrome-pane: ${text}\n`);
    await Promise.race([this.flushed(), sleep(300)]);
    process.exit(1);
  }

  /** A line in the bar for a moment, over the page's own. */
  note(text) {
    clearTimeout(this.noticeTimer);
    this.notice = text;
    this.noticeTimer = setTimeout(() => { this.notice = null; if (this.mode === 'page') this.drawBar(); }, 2500);
    this.drawBar();
  }

  say(text) {
    // That it connects again stays on screen, whatever else failed for the same reason.
    if (this.offline) return;
    if (this.mode === 'message' && this.message === text) return;
    this.mode = 'message'; this.message = text; this.draw();
  }

  /** Chrome would not show a tab as it was asked to. */
  refused(s, e) {
    if (this.screens.length > 1) this.note(`Chrome refused: ${e.message}`);
    else this.say(`Chrome refused: ${e.message}`);
  }

  // ------------------------------------------------------------------ the tabs the pane shows

  async pages() {
    const pages = (await this.cdp.send('Target.getTargets')).targetInfos.filter(isPage);
    this.pageIds = new Set(pages.map((t) => t.targetId));
    for (const t of pages) this.count(t);
    return pages;
  }

  /**
   * Shows a tab of Chrome: in place of the one with the keyboard, or `beside` the tabs the pane
   * has. One the pane has already is only turned to. `focus`: it gets the keyboard. `by`: the
   * agent (its terminal) that asked, whose commands then act on it. `into`: in place of that one
   * of the pane's tabs.
   */
  async show(targetId, { beside = false, focus = true, by, into = this.here } = {}) {
    let s = this.screenOf(targetId);
    if (!s) {
      const add = beside || !this.here;
      if (add && this.screens.length >= MOST) throw new Error(`a pane shows ${MOST} tabs at most`);
      s = add ? new Screen(this) : into;
      if (add) {
        // At the end: the others keep their numbers.
        this.screens.push(s);
        // Asked to be beside the others by the person: they are all shown.
        if (focus) this.zoom = false;
      }
      if (focus || !this.here) this.here = s;
      this.work ??= s;
      try { await s.attach(targetId); } catch (e) { if (add || !(s.tab || s.attaching)) await this.leave(s); throw e; }
    } else if (focus) this.focus(s);
    if (by !== undefined) this.workOn(s, by);
    return s;
  }

  /** Opens an address in a new tab of Chrome and shows it (see show). */
  async open(url, how) {
    const { targetId } = await this.createTab(url);
    return this.show(targetId, how);
  }

  /** A Screen took a tab: the pane is laid out with it. */
  took(s) {
    // A tab an agent opens beside the others does not take the list away from under the person.
    // Nor the address they are typing: the rest of it would go into the page.
    if (this.mode !== 'tabs' || s === this.here) this.mode = 'page';
    if (s === this.here) this.edit = null;
    this.looked(s);
    this.readAgent();
    this.announce();
    this.arrange(s);
  }

  /** From now on, that agent's commands act on this tab (`by` '': outside a multiplexer, where agents can't be told apart). */
  workOn(s, by = '') {
    this.owners.set(by, s);
    if (!by) this.work = s;
    this.announce();
  }

  /** Gives a tab the keyboard. */
  focus(s) {
    if (this.mode === 'tabs') { this.mode = 'page'; this.here = s; this.looked(s); return this.arrange(); }
    if (s === this.here) return;
    this.here = s;
    this.edit = null;
    this.looked(s);
    if (this.zoom) return this.arrange();
    this.drawBar();
    this.drawTitles();
  }

  /** The person has turned to that tab: its news are no news any more. */
  looked(s) { if (s === this.here && s.tab) this.news.delete(s.tab.targetId); }

  /** The next of the pane's tabs gets the keyboard, one that needs the person first. */
  next() {
    const at = this.screens.indexOf(this.here), after = [...this.screens.slice(at + 1), ...this.screens.slice(0, at)];
    const s = after.find((x) => x.calling) ?? after[0];
    if (s) this.focus(s);
  }

  /** One tab large, the others waiting; or all of them again. */
  setZoom(on, s = this.here) {
    on = Boolean(on) && this.screens.length > 1;
    if (on === this.zoom && s === this.here) return;
    this.zoom = on;
    this.here = s;
    this.looked(s);
    this.arrange();
  }

  /** Takes a tab out of the pane. It stays open in Chrome, at its own size again. */
  async leave(s) {
    const i = this.screens.indexOf(s);
    if (i < 0) return;
    this.screens.splice(i, 1);
    if (this.heldIn === s) { this.held = 0; this.heldIn = null; }
    if (this.here === s) {
      this.here = this.screens[Math.min(i, this.screens.length - 1)] ?? null;
      // An address typed for that tab is not for the one after it.
      if (this.edit) this.newTab = true;
    }
    if (this.work === s) this.work = this.here;
    // Its agent is told so: it must not go on in one of the person's tabs. An empty pane is anyone's.
    for (const [by, x] of this.owners) if (x === s) this.owners.set(by, null);
    if (!this.screens.length) this.owners.clear();
    if (this.screens.length < 2) this.zoom = false;
    const gone = s.detach();
    this.announce();
    if (this.mode === 'page' && this.here) this.arrange();
    await gone;
  }

  noTabs() {
    this.screens = []; this.here = null; this.work = null; this.owners.clear();
    this.zoom = false; this.held = 0; this.heldIn = null; this.titles = [];
  }

  /**
   * A tab shown is gone: closed, or Chrome let go of it (it says the second before the first
   * when a tab closes). One that a page of this pane had opened (a sign-in window, a link in a
   * new tab) and that is now closed gives its place back to that page; otherwise the pane shows
   * the tabs it still has, or the list of Chrome's.
   */
  async lost(s, why) {
    const { targetId } = s.tab, back = s.backTo;
    this.gone = [...this.justGone(), this.entry(s)];
    s.detach();
    this.announce();
    try {
      await sleep(150);
      const pages = await this.pages();
      const closed = !pages.some((t) => t.targetId === targetId);
      if (closed) why = 'That tab was closed.';
      if (!s.tab && !s.attaching && closed && back && pages.some((t) => t.targetId === back) && !this.screenOf(back)) return await s.attach(back);
    } catch {}
    // It has another tab by now, or is about to.
    if (s.tab || s.attaching || !this.screens.includes(s)) return;
    await this.leave(s);
    if (!this.here && !this.offline) await this.showTabs(why).catch(() => {});
    else if (this.here) this.note(why);
  }

  /** The person says they did what an agent asked in that tab; or (`done` false) it is not needed any more. */
  answered(s, done = true) {
    const id = s.ask?.of ?? s.tab?.targetId;
    if (id) { if (done) doneNeed(id); else writeNeed(id, null); }
    s.ask = null;
    this.changed(s);
  }

  // ------------------------------------------------------------------ agents

  /** Tells agents which tabs this pane shows (none while it shows the list of tabs), which is whose, and the dialog a page stopped at. */
  announce() {
    const id = (s) => s?.tab?.targetId ?? null, main = this.work?.tab ? this.work : this.here;
    // `at` is when this pane last took a tab: a dialog opening must not make it "the latest".
    try {
      registerPane(id(main), {
        ...this.where, ...(this.session ? { session: this.session } : {}), ...(this.bridgeState !== 'ready' ? { state: this.bridgeState } : {}),
        tabs: this.screens.filter((s) => s.tab).map((s) => ({ id: id(s), dialog: s.dialog, posted: Boolean(s.tab.posted), ...(s.backTo ? { backTo: s.backTo } : {}) })),
        // null: that agent's tab is not in the pane any more.
        owners: Object.fromEntries([...this.owners].map(([by, s]) => [by, id(s)])),
      }, main?.tab ? main.dialog : null, main?.shownAt || this.startedAt, Boolean(main?.tab?.posted));
    } catch {}
  }

  /** What agents, and the controls a multiplexer draws, ask of this viewer. */
  readAsk() {
    for (const a of takeActs()) { try { this.act(a.act, a.arg); } catch {} }
    // Asked of this pane itself while it shows no tab: open that address.
    const mine = readAsk(`pane-${process.pid}`);
    if (mine) {
      writeAsk(`pane-${process.pid}`, null);
      const url = typeof mine.open === 'string' && Date.now() - mine.at < 15000 ? normalizeUrl(mine.open) : null;
      if (url && /^(https?:|file:|about:blank$)/i.test(url) && !this.tab) {
        if (this.ready && this.bridgeState === 'ready') this.open(url).catch((e) => this.say(e.message));
        else { this.wanted = { url, at: Date.now() }; this.reconnect(); }
      }
    }
    for (const s of this.screens) {
      const ask = s.tab && readAsk(s.tab.targetId);
      if (!ask) continue;
      writeAsk(s.tab.targetId, null);
      if (!ask.dialog || !s.dialog || Date.now() - ask.at > 10000) continue;
      const text = typeof ask.dialog.text === 'string' ? { promptText: ask.dialog.text } : {};
      s.tell('Page.handleJavaScriptDialog', { accept: Boolean(ask.dialog.accept), ...text });
    }
  }

  /**
   * What an agent's command asks of the pane itself: a page in a tab `beside` the others, one of
   * Chrome's own tabs, another of the pane's to act on, or its own taken out. The person's keyboard
   * stays where it is.
   */
  fromAgent(a) {
    const by = typeof a?.by === 'string' ? a.by : '', s = typeof a?.tab === 'string' ? this.screenOf(a.tab) : null;
    if (a?.do === 'open') {
      const url = typeof a.url === 'string' && /^(https?:|file:|about:blank$)/i.test(a.url) ? a.url : null;
      if (url) this.open(url, { beside: true, focus: false, by }).catch((e) => this.note(e.message));
    } else if (a?.do === 'use' && s) this.workOn(s, by);
    else if (a?.do === 'attach' && typeof a.tab === 'string' && this.pageIds.has(a.tab)) {
      // In place of the agent's own tab, or of the only one; beside the others when they are not its own.
      const own = this.owners.get(by), into = own ?? (own === undefined && this.screens.length === 1 ? this.here : null);
      this.show(a.tab, { beside: Boolean(a.beside) || !into, focus: false, by, ...(into ? { into } : {}) }).catch((e) => this.note(e.message));
    }
    else if (a?.do === 'leave' && s && this.screens.length > 1) this.leave(s);
  }

  /** Shows what agents say of the pane's tabs: what one is doing to it, for 5 s after its last call, and what one asks of the person. */
  readAgent() {
    this.readAsk();
    clearTimeout(this.agentTimer);
    let soonest = Infinity;
    for (const s of this.screens) {
      if (!s.tab) continue;
      const note = readNote(s.tab.targetId), left = note ? 5000 - (Date.now() - note.at) : 0;
      const agent = left > 0 ? oneLine(note.text) : null;
      if (left > 0) soonest = Math.min(soonest, left);
      if (note) s.agentAt = Math.max(s.agentAt, note.at);
      // A window the page opened stands in its place meanwhile (a sign-in): asked there too.
      const of = [s.tab.targetId, s.backTo].find((id) => id && readNeed(id)), ask = of ? readNeed(of) : null;
      // The agent goes on after the person was at it, and no longer waits for them: it has what it needed.
      if (ask && agent && !(ask.waits > Date.now()) && s.usedAt > ask.at && note.at > s.usedAt) { s.agent = agent; s.ask = { of }; this.answered(s, false); continue; }
      if (agent === s.agent && ask?.at === s.ask?.at) continue;
      s.agent = agent;
      s.ask = ask && { text: oneLine(ask.text), at: ask.at, asked: Boolean(ask.asked), of };
      this.changed(s);
    }
    if (soonest < Infinity) this.agentTimer = setTimeout(() => this.readAgent(), soonest + 20);
  }

  /**
   * Tells the multiplexer whether a tab needs the person: Herdr then marks the pane, and lists
   * it with the agents that wait for them. It is never told that the pane is working: when a
   * program's turn ends, Herdr reads a full-screen one by turning the mouse wheel in it and then
   * sends every screen the pane's text again, which scrolls the page and takes its picture away.
   */
  tellStatus() {
    const now = Date.now();
    const status = this.screens.some((s) => calls(s.need, s.usedAt, s.agentAt, now)) ? 'blocked' : 'idle';
    if (status === this.status) return;
    this.status = status;
    this.w(`\x1b]7501;state=${status}:app=chrome${ST}`);
  }

  // ------------------------------------------------------------------ what Chrome says

  onEvent(method, p, sid) {
    if (sid) {
      const s = this.screens.find((x) => x.sid === sid);
      if (!method.startsWith('Network.') && method !== 'Page.screencastFrame') this.debug?.('chrome', method, method === 'Page.screencastVisibilityChanged' ? p.visible : '');
      s?.onEvent(method, p);
      return;
    }
    const t = p.targetInfo;
    this.debug?.('chrome', method, t && !this.quiet ? { title: t.title, url: t.url.slice(0, 60) } : '');
    if (method === 'Target.targetInfoChanged' || method === 'Target.targetCreated') {
      this.countPage(t.targetId, isPage(t));
      if (isPage(t)) this.count(t);
      this.screenOf(t.targetId)?.named(t);
      const opener = method === 'Target.targetCreated' && this.mode === 'page' && isPage(t) && t.openerId ? this.screenOf(t.openerId) : null;
      // A link that opens a new tab: follow it.
      if (opener) opener.attach(t.targetId, t.openerId).catch(() => {});
      else if (this.mode === 'tabs') this.refreshTabs();
    } else if (method === 'Target.targetDestroyed') {
      this.countPage(p.targetId, false);
      this.news.delete(p.targetId);
      this.counted.delete(p.targetId);
      const s = this.screenOf(p.targetId);
      if (s) this.lost(s, 'That tab was closed.');
      else if (this.mode === 'tabs') this.refreshTabs();
    } else if (method === 'Target.targetCrashed') this.screenOf(p.targetId)?.crashed();
    else if (method === 'Target.detachedFromTarget') {
      const s = this.screens.find((x) => x.sid === p.sessionId);
      if (s) this.lost(s, 'Chrome detached that tab.');
    }
  }

  /** Keeps the count of Chrome's tabs, which the bar shows. */
  countPage(targetId, page) {
    if (page === this.pageIds.has(targetId)) return;
    if (page) this.pageIds.add(targetId); else this.pageIds.delete(targetId);
    if (this.mode === 'page') this.drawBar();
  }

  /** Whether a tab's title counts more unread things than before, while the person looks at another. */
  count({ targetId, title }) {
    const n = unread(title), was = this.counted.get(targetId), had = this.news.has(targetId);
    this.counted.set(targetId, n);
    if (n > (was ?? n) && !(this.mode === 'page' && targetId === this.tab?.targetId)) this.news.add(targetId);
    else if (n < (was ?? 0)) this.news.delete(targetId);
    if (this.news.has(targetId) === had || this.mode !== 'page') return;
    this.drawBar();
    this.drawTitles();
  }

  // ------------------------------------------------------------------ drawing

  /**
   * Gives every tab on show its place, and draws the pane anew: the bar, a line over each tab
   * that says which one it is, and the pages. `but`: that one asks for its frames itself.
   */
  arrange(but = null) {
    if (this.mode !== 'page' || !this.here) return;
    const on = this.zoom ? [this.here] : this.screens, area = this.area(), { cellW, cellH } = this.term;
    this.titled = this.wantsTitles();
    const boxes = on.length === 1 ? [area] : layout(on.length, area, cellW, cellH);
    this.w(`\x1b[?2026h${WIPE}`);
    this.titles = [];
    for (const s of this.screens) {
      s.wiped();
      const b = boxes[on.indexOf(s)];
      if (!b) { s.rest(); continue; }
      const line = this.titled ? 1 : 0;
      s.box = { col0: b.col0, row0: b.row0 + line, cols: b.cols, rows: Math.max(1, b.rows - line) };
      if (line) this.titles.push({ row: b.row0, col0: b.col0, cols: b.cols, screen: s, parts: [] });
    }
    this.arrangedFor = this.sizeKey();
    this.drawBar();
    this.drawTitles();
    this.w('\x1b[?2026l');
    for (const s of on) if (s !== but && s.tab) s.cast();
  }

  /**
   * Several tabs are told apart by a line over each. What one alone needs the person for is in
   * the bar: a line of its own, which takes a row from the page, only under controls of a
   * multiplexer that do not say it.
   */
  wantsTitles() { return this.screens.length > 1 || Boolean(this.hosted && !this.hostNeeds && (this.here?.ask || this.here?.crashedAt)); }

  /** Something the pane says of that tab is not as it was. */
  changed(s) {
    if (this.mode !== 'page') return;
    if (this.here && this.wantsTitles() !== this.titled) return this.arrange();
    if (s === this.here || s.calling || !s.need) this.drawBar();
    this.drawTitles();
    this.tellStatus();
  }

  /** What the line over a tab says of it. */
  titleState(s) {
    const t = s.tab;
    return { n: this.screens.indexOf(s) + 1, title: t?.title ?? '', url: t?.url ?? '', here: s === this.here, need: s.need, unseen: s.calling,
      news: Boolean(t && this.news.has(t.targetId)), agent: s.agent, loading: s.loading, many: this.screens.length > 1 };
  }

  drawTitles() {
    if (this.mode !== 'page') return;
    for (const t of this.titles) {
      t.parts = this.zoom ? stripParts(this.screens.map((s) => this.titleState(s)), t.cols) : titleParts(this.titleState(t.screen), t.cols);
      const text = `\x1b[${t.row + 1};${t.col0 + 1}H${paint(t.parts, this.look)}`;
      if (text !== t.text) this.w((t.text = text));
    }
  }

  draw() {
    if (this.mode === 'page') return this.arrange();
    for (const s of this.screens) { s.rest(); s.wiped(); }
    this.titles = [];
    // Between these two marks a terminal that knows them shows nothing half-drawn.
    this.w(`\x1b[?2026h${WIPE}`);
    this.drawBar();
    if (this.mode === 'message') {
      const lines = String(this.message).split('\n');
      for (let i = 0; i < lines.length && i + 3 <= this.term.rows; i++) {
        this.w(`\x1b[${3 + i};3H${fit(lines[i], this.term.cols - 4)}`);
      }
    }
    else this.drawTabs();
    this.w('\x1b[?2026l');
  }

  /** What the bar says, whoever draws it: this viewer (bar.mjs) or the multiplexer's own controls. */
  barState() {
    const s = this.mode === 'page' && this.tab ? this.here : null, tab = s?.tab;
    const closing = this.mode === 'tabs' && this.closing ? this.tabs.find((x) => x.targetId === this.closing) : null;
    const many = this.screens.length > 1;
    return {
      mode: this.mode === 'page' && !tab ? 'message' : this.mode,
      url: tab?.url ?? '', title: tab?.title ?? '', loading: Boolean(s?.loading), back: Boolean(s?.hist.back), fwd: Boolean(s?.hist.fwd), tabs: this.pageIds.size,
      agent: s?.agent ?? null, dialog: s?.dialog ? { type: s.dialog.type, message: s.dialog.message } : null, resend: Boolean(s?.resend), hidden: Boolean(s?.hidden), notice: s ? this.notice : null,
      closing: this.mode === 'tabs' && this.closing ? closing?.title || closing?.url || 'this tab' : null,
      edit: this.edit, hot: this.hot,
      // Of the tabs the bar is not about: how many need the person, how many have something new.
      needs: this.screens.filter((x) => x !== this.here && x.calling).length,
      news: [...this.news].filter((id) => id !== this.tab?.targetId).length,
      ...(s?.need ? { need: { kind: s.need.kind, text: oneLine(s.need.text).slice(0, 200), seen: !s.calling } } : {}),
      ...(many ? { zoom: this.zoom, screens: this.screens.filter((x) => x.tab).map((x) => ({ id: x.tab.targetId, title: oneLine(x.tab.title || x.tab.url).slice(0, 60), here: x === this.here, needs: x.calling })) } : {}),
    };
  }

  drawBar() {
    const state = this.barState();
    this.parts = this.term.bar ? barParts(state, this.term.cols) : [];
    if (this.term.bar) this.w(`\x1b[1;1H${paint(this.parts, this.look, this.hot)}`);
    if (this.mode === 'page' && this.tab) {
      const more = this.screens.length > 1 ? ` (+${this.screens.length - 1})` : '';
      const title = `\x1b]2;${oneLine(this.tab.title || this.tab.url || 'Chrome').slice(0, 120)}${more}${ST}`;
      if (title !== this.titleSaid) this.w((this.titleSaid = title));
    }
    this.publish(state);
  }

  /**
   * Says what the bar says to whoever does not look at this terminal: a file that `chrome-pane
   * bar` prints, and the multiplexer, for the controls it draws itself (Herdr's pane header).
   * Once per change; the multiplexer gets the latest when several come while it is being told.
   */
  publish(state = this.barState()) {
    if (this.quitting) return;
    const { edit, hot, closing, ...s } = state;
    // native: the multiplexer draws the controls. own: it is not to (--bar): this viewer keeps its bar.
    const text = JSON.stringify({ v: 1, pid: process.pid, cli: [process.execPath, MAIN], native: this.hosted, own: Boolean(this.opts.bar), focus: this.focusN, pick: this.pickN, tab: this.tab?.targetId ?? null, ...s,
      url: s.url.slice(0, 2000), title: oneLine(s.title).slice(0, 200), dialog: s.dialog && { type: s.dialog.type, message: oneLine(s.dialog.message ?? '').slice(0, 300) } });
    if (text === this.saying) return;
    this.saying = text;
    try { writeBar(text); } catch {}
    if (!this.host?.publish) return;
    if (this.telling || this.saying === this.said) return;
    this.telling = (async () => {
      let failed = 0;
      while (this.saying !== this.said && !this.quitting) {
        await sleep(30);
        const text = this.saying;
        // A multiplexer that cannot be told (its program is gone) is not asked for ever.
        if (await this.host.publish(text, process.env)) failed = 0; else if (++failed >= 3) { this.host = { ...this.host, publish: null }; break; }
        this.said = text;
      }
      this.telling = null;
    })();
  }

  /** Takes back what the multiplexer was told: its controls are for a pane that shows Chrome. */
  async unpublish() {
    const host = this.host;
    if (!host?.publish || !this.said) return;
    this.host = { ...host, publish: null };
    await Promise.race([Promise.resolve(this.telling).then(() => host.publish('', process.env)), sleep(600)]);
  }

  /**
   * The multiplexer draws the controls for this pane (or stopped): the page gets the bar's row
   * (or gives it back). Asked by its controls themselves, whenever one starts or goes.
   */
  setNative(on) {
    if (on) { this.claimed = Date.now(); if (this.host) setDrawnBy(this.host.id, true); }
    on = Boolean(on) && !this.opts.bar && Boolean(this.host?.publish);
    if (!on) this.hostTabs = this.hostNeeds = false;
    if (on === this.hosted) return this.publish();
    const shown = this.term.bar;
    this.hosted = on;
    this.hot = null;
    if (on && this.mode === 'page') this.edit = null;
    if (this.term.bar === shown) return this.publish();
    // The page has one row more, or one less: everything is drawn again at its new size.
    this.draw();
  }

  /**
   * One action of the bar: a click on it, the key that stands for it, or what the multiplexer's
   * own controls ask (chrome-pane bar <terminal> <action> [value]). `on`: the tab it is for,
   * when it is a button of the line over one; else the one with the keyboard.
   */
  act(name, arg = null, on = null) {
    const s = this.mode === 'page' ? on ?? this.here : null, page = s?.tab ?? null;
    // "on tabs": the multiplexer also has a list of tabs of its own, to show in place of this one's.
    // "needs": and it says what a tab needs the person for.
    if (name === 'native') {
      const [on, ...can] = String(arg ?? '').split(' ');
      this.hostTabs = on === 'on' && can.includes('tabs');
      this.hostNeeds = on === 'on' && can.includes('needs');
      return this.setNative(on === 'on');
    }
    if (name === 'connect') return void this.reconnect();
    if (this.cdp?.state !== 'ready') return;
    if (name === 'agent') return this.fromAgent(arg);
    // "focus 2", as a button says it, or with the number as its value.
    const [verb, n] = name.split(' ');
    if (n !== undefined) { name = verb; arg = n; }
    if (page) this.touched(s);
    if (name === 'back' || name === 'forward') { if (page) s.history(name === 'back' ? -1 : 1); }
    else if (name === 'reload') {
      // The bar, where it asks before a form is sent again, is about the tab with the keyboard.
      if (page) { if (s !== this.here) this.focus(s); s.reload(); }
    }
    else if (name === 'stop') s?.tell('Page.stopLoading');
    else if (name === 'front') s?.front();
    else if (name === 'popout') this.popout(s);
    else if (name === 'focus') {
      // One of the pane's tabs: the one whose line was clicked, or by its place or its id.
      const to = on ?? this.screens[Number(arg)] ?? this.screenOf(arg);
      if (to?.tab) { this.touched(to); this.focus(to); }
    } else if (name === 'next') { if (this.screens.length > 1) { this.next(); this.touched(this.here); } }
    else if (name === 'zoom') { if (this.screens.length > 1) this.setZoom(!this.zoom, on ?? this.here); }
    else if (name === 'leave') { const x = typeof arg === 'string' ? this.screenOf(arg) : s; if (x && this.screens.length > 1) this.leave(x); }
    else if (name === 'need-done') { if (s) this.answered(s); }
    else if (name === 'address') {
      if (!page) return;
      // The multiplexer's own field takes the typing: it is told that it was asked for.
      if (this.hosted) { this.focusN++; return this.publish(); }
      this.edit = editOf(page.url); this.newTab = false; this.drawBar();
    } else if (name === 'go') {
      const url = typeof arg === 'string' ? normalizeUrl(arg) : null;
      if (page && url) { s.resend = false; s.tell('Page.navigate', { url }); }
    } else if (name === 'tabs') {
      if (this.mode === 'tabs') this.backToPage();
      // The multiplexer's own list: it is told that it was asked for.
      else if (page && this.hosted && this.hostTabs) { this.pickN++; this.publish(); }
      else this.showTabs().catch(() => {});
    } else if (name === 'show' || name === 'beside') {
      // One of Chrome's tabs, by its id (chrome-pane tabs --json): shown here in place of the
      // one with the keyboard, or beside the tabs there are.
      if (typeof arg !== 'string' || !this.pageIds.has(arg)) return;
      this.pick(arg, name === 'beside');
    } else if (name === 'close-tab') {
      // Closed in the person's real Chrome, with whatever was unsaved in it: whoever asks has asked them.
      if (typeof arg === 'string' && this.pageIds.has(arg)) this.cdp.send('Target.closeTarget', { targetId: arg }).catch(() => {});
    } else if (name === 'new') {
      // A new tab, shown here: at that address, or empty with the address field ready to be typed in.
      const url = typeof arg === 'string' && arg.trim() ? normalizeUrl(arg) : 'about:blank';
      if (!url) return;
      this.open(url).then(() => { if (url === 'about:blank') this.act('address'); }).catch((e) => this.say(e.message));
    }
    else if (name === 'page') { if (this.mode === 'tabs') this.backToPage(); }
    else if (name === 'newtab') { if (this.mode === 'tabs') { this.edit = editOf(''); this.newTab = true; this.drawBar(); } }
    else if (name === 'dialog-ok' || name === 'dialog-cancel') { if (s?.dialog) s.tell('Page.handleJavaScriptDialog', { accept: name === 'dialog-ok' }); }
    else if (name === 'resend-yes') { if (s?.resend) s.reload(); }
    else if (name === 'resend-no') s?.dontResend();
    else if (name === 'close-yes' || name === 'close-no') {
      const id = this.closing;
      if (this.mode !== 'tabs' || !id) return;
      this.closing = null;
      this.drawBar();
      if (name === 'close-yes') this.cdp.send('Target.closeTarget', { targetId: id }).catch(() => {});
    } else if (name === 'edit-go' || name === 'edit-cancel') { if (this.edit) this.onEditKey({ type: 'key', name: name === 'edit-go' ? 'Enter' : 'Escape' }); }
  }

  /** Brings a tab to the front in Chrome itself, for what only its own window has: a file picker, its menus, autofill. */
  popout(s) {
    if (!s?.tab) return;
    this.cdp.send('ChromePane.focusTab', { targetId: s.tab.targetId, sessionId: s.sid }, s.sid).catch(() => {});
    this.note('Opened in Chrome · switch back here any time');
  }

  /** Shows one of Chrome's tabs that the person picked, or turns to it if the pane has it. */
  async pick(targetId, beside = false) {
    try {
      const s = await this.show(targetId, { beside });
      this.touched(s);
      if (this.mode === 'tabs') this.backToPage();
    } catch (e) {
      if (this.mode === 'page' && this.here?.tab) this.note(e.message);
      else await this.showTabs(e.message).catch(() => {});
    }
  }

  /** The person clicked or typed in that tab: what it needed them for no longer calls them. */
  touched(s) {
    const called = s.calling;
    s.used();
    this.link.used();
    if (called) this.changed(s);
  }

  /** From the list of tabs back to the page that was shown; with none, there is nothing to stay for. */
  backToPage() {
    if (!this.tab) return this.quit();
    this.mode = 'page';
    this.edit = null;
    this.looked(this.here);
    this.arrange();
  }

  drawTabs() {
    const { cols, rows } = this.term;
    const room = Math.max(1, rows - 3);
    const top = Math.max(0, Math.min(this.sel - Math.floor(room / 2), this.tabs.length - room));
    let s = '';
    for (let i = 0; i < room; i++) {
      const t = this.tabs[top + i], at = t ? this.screens.findIndex((x) => x.tab?.targetId === t.targetId) : -1, x = this.screens[at];
      // ! needs the person, • has news; ● is the page shown, or its number when several are.
      const mark = !t ? '' : x?.calling ? '!' : this.news.has(t.targetId) ? '•' : ' ';
      const place = at < 0 ? ' ' : this.screens.length > 1 ? String(at + 1) : '●';
      const line = t ? `${mark}${place} ${t.title || '(untitled)'} — ${x?.calling ? oneLine(x.need.text) : t.url}` : '';
      const style = !t ? '' : top + i === this.sel ? '\x1b[7m' : x?.calling ? `\x1b[${this.look.alert}m` : '';
      s += `\x1b[${i + 3};1H${style} ${fit(line, cols - 2)} \x1b[0m`;
    }
    if (!this.tabs.length) s += `\x1b[3;3H${fit(this.message || 'Chrome has no tabs. Press n for a new one.', cols - 4)}`;
    else if (this.message) s += `\x1b[2;3H${fit(this.message, cols - 4)}`;
    this.tabTop = top;
    this.w(s);
  }

  /** A screen's answer to a picture command: to a question, or that it does not have the picture it was told to show. */
  onGfx(ev) {
    if (this.link.answered(ev.id) || ev.ok || !ev.id) return;
    this.screens.find((s) => s.shown === ev.id)?.repaint();
  }

  /** Someone looks at the pane again after nobody did: the pictures held back since are due. */
  woke() { for (const s of this.screens) if (s.box) s.again(); }

  onResize() {
    this.term.cols = this.out.columns || this.term.cols;
    this.term.rows = this.out.rows || this.term.rows;
    this.w('\x1b[16t');
    this.debug?.('resize', this.term.cols, this.term.rows);
    clearTimeout(this.resizeTimer);
    // A terminal says it changed size more often than it did: only a new size is a new page size.
    // One that did not change may still have lost what was on it.
    this.resizeTimer = setTimeout(() => {
      if (this.mode !== 'page' || this.sizeKey() !== this.arrangedFor) return this.draw();
      for (const t of this.titles) t.text = '';
      this.drawBar();
      this.drawTitles();
      for (const s of this.screens) s.check();
    }, 120);
  }

  // ------------------------------------------------------------------ input

  onInput(events) {
    for (const ev of events) {
      try { this.onOne(ev); } catch (e) { this.debug?.('input failed', e.message); }
    }
    clearTimeout(this.escTimer);
    if (this.parser.pending) this.escTimer = setTimeout(() => this.onInput(this.parser.flush()), 40);
  }

  onOne(ev) {
    this.debug?.('in', this.quiet ? ev.type : ev, this.quiet ? '' : { mode: this.mode, pixelMouse: this.pixelMouse, geom: this.here?.geom });
    if (ev.type === 'reply') return this.onReply(ev);
    if (ev.type === 'focus') return;
    this.link.used();
    if (ev.type === 'mouse') return this.onMouse(ev);
    if (ev.type === 'key' && ev.ctrl && ev.name === 'q') return this.quit();
    // Ctrl+C is copy to a page; with no page to give it to, it ends the program as in any terminal.
    if (ev.type === 'key' && ev.ctrl && ev.name === 'c') {
      if (this.mode !== 'page' || !this.tab || this.edit) return this.quit();
      this.note('Ctrl+C copies in the page · Ctrl+Q quits the viewer');
    }
    if (this.offline && ev.type === 'key' && (ev.name === 'Enter' || ev.name === 'r')) return void this.reconnect();
    if (this.edit) return this.onEditKey(ev);
    if (this.mode === 'tabs') return this.onTabsKey(ev);
    if (this.mode !== 'page' || !this.tab) return ev.type === 'key' && (ev.name === 'q' || ev.name === 'Escape') ? this.quit() : undefined;
    const s = this.here;
    this.touched(s);
    if (s.hidden) s.front();
    if (ev.type === 'paste') { s.dontResend(); return s.tell('Input.insertText', { text: ev.text }); }
    if (s.dialog && (ev.name === 'Enter' || ev.name === 'Escape')) return this.act(ev.name === 'Enter' ? 'dialog-ok' : 'dialog-cancel');
    if (ev.ctrl && ev.name === 'r') return s.reload();
    // Any other key is the answer "no" to sending a form again, and nothing more.
    if (s.dontResend()) return;
    if (ev.ctrl && ev.name === 'l') return this.act('address');
    if (ev.ctrl && ev.name === 't') return this.act('tabs');
    if (ev.ctrl && ev.name === 'o') return this.act('popout');
    // With one tab this key is the page's, as it always was.
    if (ev.ctrl && ev.name === 'n' && this.screens.length > 1) return this.act('next');
    if (ev.alt && (ev.name === 'ArrowLeft' || ev.name === 'ArrowRight')) return void this.altArrow(ev);
    for (const c of keyCalls(ev)) s.tell(c.method, c.params);
  }

  onReply(ev) {
    // A pane no window shows yet has no cell size to tell: Tern answers 1x1 until one does.
    if (ev.kind === 'cell' && ev.w >= 3 && ev.h >= 6 && (ev.w !== this.term.cellW || ev.h !== this.term.cellH)) {
      this.term.cellW = ev.w; this.term.cellH = ev.h;
      this.debug?.('cell', ev.w, ev.h);
      if (!this.measured && this.mode === 'page') this.arrange();
    } else if (ev.kind === 'mode' && ev.mode === 1016) this.pixelMouse = ev.value === 1 || ev.value === 3;
    else if (ev.kind === 'color') {
      if (String(this.colors[ev.which]) === String(ev.rgb)) return;
      this.colors[ev.which] = ev.rgb;
      this.look = looks(this.colors.fg, this.colors.bg);
      if (!this.measured) { this.drawBar(); this.drawTitles(); }
    } else if (ev.kind === 'da') this.measured?.();
    else if (ev.kind === 'gfx') this.onGfx(ev);
  }

  /**
   * Alt+← and Alt+→ go back and forward, except while the page is typed in: there they move by
   * a word, as Option and an arrow do on a Mac, and must not walk out of a half-filled form.
   */
  async altArrow(ev) {
    const s = this.here, tab = s.tab;
    let typing = false;
    try { typing = (await this.cdp.send('Runtime.evaluate', { expression: TYPING, returnByValue: true }, tab.sid)).result?.value === true; } catch {}
    if (s.tab !== tab) return;
    if (!typing) return s.history(ev.name === 'ArrowLeft' ? -1 : 1);
    for (const c of keyCalls(ev)) s.tell(c.method, c.params);
  }

  onEditKey(ev) {
    if (ev.type === 'key' && ev.name === 'Escape') {
      this.edit = null;
      if (!this.tab) return void this.showTabs().catch(() => {});
    } else if (ev.type === 'key' && ev.name === 'Enter') {
      const url = normalizeUrl(this.edit.text);
      const fresh = this.newTab || !this.tab;
      this.edit = null;
      if (!url) return this.tab ? this.drawBar() : void this.showTabs().catch(() => {});
      if (fresh) return void this.open(url).catch((e) => this.say(e.message));
      this.here.tell('Page.navigate', { url });
    } else this.edit = editKey(this.edit, ev);
    this.drawBar();
  }

  // ------------------------------------------------------------------ mouse

  onMouse(ev) {
    const { cellW, cellH } = this.term;
    const px = this.pixelMouse ? ev.x : (ev.x - 0.5) * cellW;
    const py = this.pixelMouse ? ev.y : (ev.y - 0.5) * cellH;
    const wheel = (ev.b & 64) !== 0, motion = (ev.b & 32) !== 0, pressed = !ev.release && !wheel && !motion;
    if (this.mode !== 'tabs' && (this.mode !== 'page' || !this.tab)) return;
    if (this.term.bar && py < cellH && !this.held) {
      const act = wheel ? null : actAt(this.parts, Math.floor(px / cellW));
      this.setHot(act);
      if (pressed && (ev.b & 3) === 0) this.onBarClick(act);
      return;
    }
    this.setHot(null);
    if (this.mode === 'tabs') return this.onTabsMouse(ev, py, wheel, pressed);
    // The line over a tab: its buttons, and the rest of it gives the tab the keyboard.
    const title = this.held ? null : this.titles.find((t) => t.row === Math.floor(py / cellH) && px >= t.col0 * cellW && px < (t.col0 + t.cols) * cellW);
    if (title) {
      const act = pressed && (ev.b & 3) === 0 ? actAt(title.parts, Math.floor(px / cellW) - title.col0) : null;
      if (act) { if (this.edit) { this.edit = null; this.drawBar(); } this.act(act, null, this.zoom && act.startsWith('focus') ? null : title.screen); }
      return;
    }
    // A drag stays the tab's it began in; anything else is for the tab under the mouse.
    const s = this.held ? this.heldIn : this.screens.find((x) => x.holds(px, py));
    if (!s?.tab) return;
    if (pressed) {
      this.touched(s);
      if (s.hidden) s.front();
      this.focus(s);
    }
    // A click on the page while an address is typed leaves the field, as it does in a browser.
    if (this.edit) { if (pressed) { this.edit = null; this.drawBar(); } return; }
    const at = s.at(px, py);
    if (!at) return;
    if (pressed) s.dontResend();
    const modifiers = (ev.b & 4 ? 8 : 0) | (ev.b & 8 ? 1 : 0) | (ev.b & 16 ? 2 : 0);
    const sid = s.sid;
    const send = (params) => { if (params.type !== 'mouseMoved') this.debug?.('mouse', params.type, at.x, at.y, at.inside); return this.cdp.send('Input.dispatchMouseEvent', { x: at.x, y: at.y, modifiers, ...params }, sid).catch((e) => this.debug?.('mouse refused', e.message)); };
    if (wheel) {
      if (!at.inside) return;
      const dir = ev.b & 3, step = 60;
      return void send({ type: 'mouseWheel', deltaX: dir === 2 ? -step : dir === 3 ? step : 0, deltaY: dir === 0 ? -step : dir === 1 ? step : 0 });
    }
    if (motion) {
      if (!at.inside && !this.held) return;
      // Many moves arrive between frames; the page only needs the last one.
      this.move = () => send({ type: 'mouseMoved', button: this.held & 1 ? 'left' : this.held & 2 ? 'right' : this.held & 4 ? 'middle' : 'none', buttons: this.held });
      if (!this.moveTimer) this.moveTimer = setTimeout(() => { this.moveTimer = null; this.move?.(); this.move = null; }, 16);
      return;
    }
    const button = BUTTONS[ev.b & 3];
    if (!button) return;
    if (this.move) { clearTimeout(this.moveTimer); this.moveTimer = null; this.move(); this.move = null; }
    if (ev.release) {
      if (!(this.held & MASK[button])) return;
      this.held &= ~MASK[button];
      if (!this.held) this.heldIn = null;
      return void send({ type: 'mouseReleased', button, buttons: this.held, clickCount: this.lastClick.count || 1 });
    }
    if (!at.inside) return;
    const now = Date.now(), last = this.lastClick;
    const again = last.button === button && last.on === s && now - last.t < 400 && Math.abs(last.x - at.x) < 6 && Math.abs(last.y - at.y) < 6;
    this.lastClick = { t: now, x: at.x, y: at.y, button, on: s, count: again ? (last.count % 3) + 1 : 1 };
    this.held |= MASK[button];
    this.heldIn = s;
    send({ type: 'mousePressed', button, buttons: this.held, clickCount: this.lastClick.count });
  }

  /** The button of the bar the mouse is on is lit; a mouse that left the pane says nothing, so not for long. */
  setHot(act) {
    clearTimeout(this.hotTimer);
    if (act) this.hotTimer = setTimeout(() => this.setHot(null), 4000);
    if (act === this.hot) return;
    this.hot = act;
    this.drawBar();
  }

  onBarClick(act) {
    // The bar is asking a question (send the form again? close the tab?): a click beside its buttons says no.
    if (act !== 'resend-yes' && this.mode === 'page' && this.here?.dontResend()) return;
    if (this.mode === 'tabs' && this.closing && act !== 'close-yes') { this.closing = null; return this.drawBar(); }
    if (act) this.act(act);
  }

  // ------------------------------------------------------------------ the list of tabs

  /** Chrome's tabs, those that need the person first, then those with news. */
  async listed() {
    const rank = (t) => (this.screenOf(t.targetId)?.calling ? 0 : this.news.has(t.targetId) ? 1 : 2);
    return (await this.pages()).map((t, i) => ({ t, i, r: rank(t) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.t);
  }

  async showTabs(note = '') {
    if (this.offline) return;
    this.mode = 'tabs';
    this.closing = null;
    this.edit = null;
    this.message = note;
    this.tabs = await this.listed();
    // Something was shown while Chrome was asked for them.
    if (this.mode !== 'tabs') return;
    const calling = this.tabs.findIndex((t) => this.screenOf(t.targetId)?.calling && t.targetId !== this.tab?.targetId);
    const at = calling >= 0 ? calling : this.tabs.findIndex((t) => t.targetId === this.tab?.targetId);
    this.sel = at >= 0 ? at : Math.min(this.sel, Math.max(0, this.tabs.length - 1));
    this.draw();
  }

  refreshTabs() {
    clearTimeout(this.tabsTimer);
    this.tabsTimer = setTimeout(async () => {
      if (this.mode !== 'tabs') return;
      const keep = this.tabs[this.sel]?.targetId;
      try { this.tabs = await this.listed(); } catch { return; }
      const at = this.tabs.findIndex((t) => t.targetId === keep);
      this.sel = at >= 0 ? at : Math.min(this.sel, Math.max(0, this.tabs.length - 1));
      if (this.mode === 'tabs') this.draw();
    }, 150);
  }

  onTabsKey(ev) {
    if (ev.type !== 'key') return;
    const n = this.tabs.length, t = this.tabs[this.sel];
    // Closing a tab is closing it in the person's real Chrome, with whatever was unsaved in it: x asks, x again does.
    if (this.closing) {
      const id = this.closing;
      this.closing = null;
      if (ev.name === 'x' && t?.targetId === id) { this.drawBar(); return void this.cdp.send('Target.closeTarget', { targetId: id }).catch(() => {}); }
      this.drawBar();
      if (ev.name === 'x' || ev.name === 'Escape') return;
    }
    if (ev.name === 'ArrowUp' || ev.name === 'k') this.sel = Math.max(0, this.sel - 1);
    else if (ev.name === 'ArrowDown' || ev.name === 'j') this.sel = Math.min(n - 1, this.sel + 1);
    else if (ev.name === 'Enter') return t ? void this.pick(t.targetId) : undefined;
    else if (ev.name === 's') return t ? this.beside(t) : undefined;
    else if (ev.name === 'z') { if (this.screens.length > 1) { this.zoom = !this.zoom; this.backToPage(); } return; }
    else if (ev.name === 'n') return this.act('newtab');
    else if (ev.name === 'x' && t) { this.closing = t.targetId; return this.drawBar(); }
    else if (ev.name === 'q') return this.quit();
    else if (ev.name === 'Escape' || (ev.ctrl && ev.name === 't')) return this.backToPage();
    else return;
    this.sel = Math.max(0, this.sel);
    this.draw();
  }

  /** `s` in the list: that tab beside the ones the pane shows; one it shows already is taken out. */
  beside(t) {
    const s = this.screenOf(t.targetId);
    if (!s) return void this.pick(t.targetId, true);
    // The only one is what the pane shows: it is not taken out, the page is.
    if (this.screens.length > 1) this.leave(s).then(() => this.showTabs()).catch(() => {});
  }

  onTabsMouse(ev, py, wheel, pressed) {
    if (wheel) {
      const dir = ev.b & 3;
      this.sel = Math.max(0, Math.min(this.tabs.length - 1, this.sel + (dir === 0 ? -1 : dir === 1 ? 1 : 0)));
      return this.draw();
    }
    if (!pressed || (ev.b & 3) !== 0) return;
    this.closing = null;
    const row = Math.floor(py / this.term.cellH) - 2 + (this.tabTop || 0);
    if (row >= 0 && row < this.tabs.length) { this.sel = row; this.pick(this.tabs[row].targetId); }
  }
}
