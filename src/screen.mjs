// One tab of Chrome, live in its place of the pane: its DevTools session, its frames and what
// is known of its page. A viewer has one, or several side by side (split.mjs says where).
//
// Chrome draws a tab that is behind others in its window for as long as a session emulates the
// focus in it, which this does: so several tabs of one window are live at the same time.
import { createHash } from 'node:crypto';
import { needOf, unseen } from './attention.mjs';
import { BIG } from './link.mjs';
import { changedCells, decodePng, encodePng } from './png.mjs';
import { place, pngSize, toPage } from './util.mjs';

const ST = '\x1b\\';
// In a split, a page is laid out at least this wide (CSS pixels) and shown smaller to fit: laid
// out for the few hundred pixels a tab gets there, many sites turn into their phone's version.
const NARROW = 560;

export class Screen {
  constructor(viewer) {
    this.v = viewer;
    this.tab = null;             // { targetId, sid, frameId, title, url, zoom, points, view, posted }
    this.box = null;             // its place in the pane, in cells: { col0, row0, cols, rows }; null while it is not shown
    this.shownAt = 0;            // when it last took a tab
    this.backTo = null;          // the tab to return to when the one shown, which its page opened, closes
    this.usedAt = 0;             // when the person last clicked or typed in it
    // What is known of the page.
    this.loading = false;        // it is on its way
    this.hist = { back: false, fwd: false }; // whether the tab has a page to go back or forward to
    this.dialog = null;          // the alert or question it stopped at: { type, message, at }
    this.resend = false;         // Ctrl+R was pressed on the answer to a sent form: sent again if pressed again
    this.crashedAt = 0;          // its process died then
    this.agent = null;           // what an agent is doing to it right now
    this.agentAt = 0;
    this.ask = null;             // what an agent asks the person to do in it: { text, at }
    this.hidden = false;         // Chrome isn't drawing the tab (its window is covered, or this Chrome does not draw tabs behind others)
    this.mayFront = false;       // one automatic bring-to-front is owed: set when a tab is opened here
    this.fresh();
    this.framesLock = Promise.resolve(); // serializes Page.stopScreencast -> Page.startScreencast
    this.attachSeq = 0;          // supersedes an attach() still on its way when another tab is asked for
    this.attaching = false;      // it has no tab for the moment, and is about to
    this.castSeq = 0;            // supersedes in-flight cast() calls when resized or re-attached
    this.shown = 0;              // the image on screen
    this.cache = new Map();      // a frame's hash -> the image of it the terminal still holds
    this.tiles = [];             // the small pictures laid over the big one since it was sent
  }

  /** Nothing is known of the frames any more: a new tab, or a new size. */
  fresh() {
    this.geom = null;            // the cells the picture on screen covers
    this.res = 'full';           // the size Chrome is asked for frames at: full, or half while the page moves
    this.resAt = 0;              // when that was last changed
    this.flat = false;           // Chrome's full-size frames have no more pixels than the half-size ones
    this.heavy = false;          // full-size pictures of this page are more than a far screen can be sent
    this.gen = 0;                // counts the pictures Chrome sent
    this.lastHash = null;
    this.frame = null;           // the frame to draw next
    this.behind = false;         // frames were left unanswered while nobody looked: Chrome sends none until asked anew
    this.raw = null;             // the pixels of the frame on screen, to send only what changes
    this.z = 0;
    this.runAt = 0;              // when the frames coming one after another began
    this.wholeInRun = 0;         // how many of those were sent whole
    this.prevFrameAt = 0;
    this.lastFrameAt = 0;
    this.lastDraw = 0;
    this.shownAs = '';           // the cells the picture on screen was placed in, to place it again
    this.checkedAt = 0;
    this.lostAt = 0;
    this.lostWait = 0;
  }

  get cdp() { return this.v.cdp; }
  get link() { return this.v.link; }
  get sid() { return this.tab?.sid; }
  debug(...a) { this.v.debug?.(...(this.v.screens.length > 1 ? [`#${this.v.screens.indexOf(this) + 1}`] : []), ...a); }

  /** A DevTools call whose answer nobody waits for. */
  tell(method, params = {}, sid = this.sid) { if (sid || sid === null) this.cdp.send(method, params, sid ?? undefined).catch(() => {}); }

  area() {
    const { cols, rows } = this.box ?? this.v.area();
    const { cellW, cellH } = this.v.term;
    return { cols, rows, pxW: cols * cellW, pxH: rows * cellH };
  }
  /** The pixels a page pixel gets here: the pane's, or fewer where a split leaves the page too narrow for them. */
  get scale() {
    const own = this.v.scale;
    if (this.v.opts.scale || this.v.screens.length < 2) return own;
    return Math.min(own, Math.max(own / 2, this.area().pxW / NARROW));
  }
  /** The share of the pane's pixels (per side) that moving frames are sent at. */
  get motion() { return this.v.quality === 'sharp' ? 1 : this.v.scale < 2 ? (this.heavy ? 0.5 : 1) : 1 / this.v.scale; }
  /** Whether the size of the frames follows the page: half while it moves, full once it rests. */
  get adaptive() { return this.motion < 1 && this.v.quality === 'auto' && !this.flat && !this.heavy; }
  /** The size frames come at when the page rests. */
  get resting() { return this.v.quality === 'fast' && this.motion < 1 ? 'half' : 'full'; }
  /** Its place and the size of a cell as one value: frames are asked for again when it changes. */
  sizeKey() { const b = this.box, t = this.v.term; return b ? `${b.col0},${b.row0} ${b.cols}x${b.rows} ${t.cellW}x${t.cellH}` : ''; }

  get need() { return needOf(this); }
  get calling() { return unseen(this.need, this.usedAt); }
  /** The person clicked or typed in it. */
  used() { this.usedAt = Date.now(); }

  // ------------------------------------------------------------------ the tab

  /** Shows that tab here. `backTo`: the tab whose page opened it, to return to when it closes. */
  async attach(targetId, backTo = null) {
    const seq = ++this.attachSeq;
    let sid, targetInfo;
    this.attaching = true;
    try {
      await this.detach();
      this.backTo = backTo;
      ({ sessionId: sid } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true }));
      ({ targetInfo } = await this.cdp.send('Target.getTargetInfo', { targetId }));
    } finally { if (this.attachSeq === seq) this.attaching = false; }
    // Another tab was asked for meanwhile, or this place left the pane: that one is let go of again.
    const left = !this.v.screens.includes(this);
    if (this.attachSeq !== seq || left) {
      this.tell('Target.detachFromTarget', { sessionId: sid }, null);
      if (left) throw new Error('the pane does not show that tab any more');
      return;
    }
    // zoom: Chrome's zoom of this page (80% is 0.8; Chrome keeps one per site). points: the size
    // this pane gave the page, in the window's points. view: what the page shows, in CSS pixels.
    // posted: the page is the answer to a form that was sent (null: not known yet).
    this.tab = { targetId, sid, frameId: targetId, title: targetInfo.title, url: targetInfo.url, zoom: 1, points: null, view: null, posted: null };
    this.shownAt = Date.now();
    this.dialog = null; this.resend = false; this.crashedAt = 0; this.ask = null; this.agent = null;
    this.loading = false;
    this.hist = { back: false, fwd: false };
    this.hidden = false;
    this.mayFront = true;
    this.v.took(this);
    await this.cdp.send('Page.enable', {}, sid);
    // Chrome names the page's own frame as the tab, but not to the extension.
    try {
      const { frameTree } = await this.cdp.send('Page.getFrameTree', {}, sid);
      if (this.sid === sid && frameTree?.frame?.id) this.tab.frameId = frameTree.frame.id;
    } catch {}
    // Which request brings each page, to know the answer to a sent form (see reload). No body is kept.
    await this.cdp.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }, sid).catch(() => {});
    // The page that is there came before this looked: Chrome's history says if a form led to it.
    this.refreshHistory(true);
    // The tab may not be the one in front in Chrome: it still gets a caret, focus events and frames.
    await this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sid).catch(() => {});
    await this.cast();
    // A page that came while this attached got its title without anyone telling.
    this.refreshInfo();
  }

  /** Lets go of the tab, which gets its own size back. */
  async detach() {
    const sid = this.sid;
    this.tab = null;
    clearTimeout(this.restTimer);
    this.castSeq++;
    this.castFor = '';
    this.fresh();
    if (sid && !this.cdp.closed) await this.cdp.send('Target.detachFromTarget', { sessionId: sid }).catch(() => {});
  }

  /** What Chrome says of this tab's session. */
  onEvent(method, p) {
    const tab = this.tab;
    if (method === 'Network.requestWillBeSent') {
      // The request for the page itself: its method says whether a reload would send a form again.
      if (p.type === 'Document' && p.frameId === tab.frameId) this.setPosted(p.request?.method === 'POST');
    } else if (method === 'Page.screencastFrame') this.onFrame(p);
    else if (method === 'Page.frameNavigated' || method === 'Page.loadEventFired' || method === 'Page.navigatedWithinDocument') {
      if (method === 'Page.frameNavigated' && !p.frame?.parentId) {
        this.crashedAt = 0;
        // Another page may be light enough to be sent sharp.
        if (this.heavy) { this.heavy = false; this.setRes(this.resting); }
        // The person was at the field an agent may not fill, and the page went on: it is filled.
        // (What `chrome-pane ask` asked is done when they say so: a sign-in has several pages.)
        if (this.ask && !this.ask.asked && this.usedAt > this.ask.at) this.v.answered(this, false);
      }
      if (method === 'Page.loadEventFired') this.setLoading(false);
      this.refreshInfo();
      this.refreshHistory();
    } else if (method === 'Page.frameStartedLoading' || method === 'Page.frameStoppedLoading') {
      // The page's own frame, not one inside it: its reload button is a stop button meanwhile.
      if (p.frameId === tab.frameId) this.setLoading(method === 'Page.frameStartedLoading');
    } else if (method === 'Page.screencastVisibilityChanged') this.setHidden(!p.visible);
    else if (method === 'Page.javascriptDialogOpening') { this.dialog = { type: p.type, message: p.message, at: Date.now() }; this.v.announce(); this.v.changed(this); }
    else if (method === 'Page.javascriptDialogClosed') { this.dialog = null; this.v.announce(); this.v.changed(this); }
  }

  /** The page's process died: its last picture would else stay on screen as if nothing had happened. */
  crashed() { this.crashedAt = Date.now(); this.loading = false; this.v.changed(this); }

  setLoading(loading) {
    if (this.loading === loading) return;
    this.loading = loading;
    this.v.changed(this);
  }

  setPosted(posted) {
    const tab = this.tab;
    if (!tab || tab.posted === posted) return;
    tab.posted = posted;
    if (this.resend) { this.resend = false; this.v.changed(this); }
    this.v.announce();
  }

  /**
   * Asks Chrome where the page is in its tab's history: whether there is one to go back to, or
   * forward. `first`: the page was there before this looked, so the history also says if it is
   * the answer to a form.
   */
  async refreshHistory(first = false) {
    const tab = this.tab;
    if (!tab) return;
    try {
      const h = await this.cdp.send('Page.getNavigationHistory', {}, tab.sid);
      if (this.tab !== tab) return;
      if (first && tab.posted === null && h.entries[h.currentIndex]?.transitionType === 'form_submit') this.setPosted(true);
      const back = h.currentIndex > 0, fwd = h.currentIndex < h.entries.length - 1;
      if (back !== this.hist.back || fwd !== this.hist.fwd) { this.hist = { back, fwd }; this.v.changed(this); }
    } catch {}
  }

  /** The tab's title and address, as Chrome says them. */
  named({ title, url }) {
    const tab = this.tab;
    if (!tab || (title === tab.title && url === tab.url)) return;
    tab.title = title; tab.url = url;
    this.v.changed(this);
  }

  /** Reads the tab's title and address again: Chrome doesn't announce every change of them. */
  async refreshInfo() {
    const tab = this.tab;
    if (!tab) return;
    try {
      const { targetInfo } = await this.cdp.send('Target.getTargetInfo', { targetId: tab.targetId });
      if (this.tab === tab) { this.v.count(targetInfo); this.named(targetInfo); }
    } catch {}
    if (this.box) await this.refreshView(tab);
  }

  /**
   * Works out how many CSS pixels the page shows across and down: a mouse event goes to the page
   * in those. It is the size this pane gave the page, in points, divided by Chrome's zoom of the
   * page (without that a click on a page at 80% lands at 80% of the way across). The size a
   * frame says it has is no use here: it is in points for some frames and in pixels for others.
   */
  async refreshView(tab = this.tab) {
    if (!tab?.sid) return;
    let css = null;
    try {
      const m = await this.cdp.send('Page.getLayoutMetrics', {}, tab.sid);
      css = m.cssVisualViewport;
      const zoom = css?.zoom || (css?.clientWidth && m.visualViewport?.clientWidth ? m.visualViewport.clientWidth / css.clientWidth : 0);
      if (zoom > 0.1 && zoom < 10) tab.zoom = zoom;
    } catch {}
    // Mirroring Chrome's own size, the page has the size Chrome's window gives it.
    const view = tab.points ? { w: tab.points.w / tab.zoom, h: tab.points.h / tab.zoom }
      : css?.clientWidth ? { w: css.clientWidth, h: css.clientHeight } : tab.view;
    if (view && (view.w !== tab.view?.w || view.h !== tab.view?.h)) this.debug('view', Math.round(view.w), Math.round(view.h), 'zoom', tab.zoom);
    tab.view = view;
  }

  /** Chrome stopped (or started) drawing the tab. The first time after opening it here, it is brought forward. */
  setHidden(hidden) {
    if (!this.tab) return;
    this.hidden = hidden;
    if (hidden && this.mayFront && this.v.opts.front !== false) this.front();
    else this.v.changed(this);
  }

  /** Makes the tab the one in front in Chrome, which is what makes Chrome draw it. */
  front() {
    if (!this.tab || Date.now() - (this.frontAt || 0) < 1000) return;
    this.frontAt = Date.now();
    this.mayFront = false;
    this.tell('Page.bringToFront');
  }

  /**
   * Reload, for Ctrl+R and the bar's ↻. Chrome reloads the answer to a sent form by sending the
   * form again: a payment, an order, a message. Its own reload asks first; asked through this
   * connection it does not, so this asks: the bar says so, and Ctrl+R again does it.
   */
  reload() {
    const tab = this.tab;
    if (!tab) return;
    if (tab.posted && !this.resend) this.resend = true;
    else { this.resend = false; this.tell('Page.reload'); }
    this.v.changed(this);
  }

  /** The answer "no" to sending a form again. True when it had been asked. */
  dontResend() {
    if (!this.resend) return false;
    this.resend = false;
    this.v.changed(this);
    return true;
  }

  async history(step) {
    const sid = this.sid;
    if (!sid) return;
    try {
      const h = await this.cdp.send('Page.getNavigationHistory', {}, sid);
      const entry = h.entries[h.currentIndex + step];
      if (entry) await this.cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }, sid);
    } catch {}
  }

  /** Whether that point of the terminal, in pixels, is in its place. */
  holds(px, py) {
    const b = this.box, { cellW, cellH } = this.v.term;
    return Boolean(b) && px >= b.col0 * cellW && px < (b.col0 + b.cols) * cellW && py >= b.row0 * cellH && py < (b.row0 + b.rows) * cellH;
  }
  /** That point as one of the page, in CSS pixels; null while there is no picture to point at. */
  at(px, py) {
    if (!this.geom || !this.tab?.view) return null;
    return toPage(px, py, { ...this.geom, cssW: this.tab.view.w, cssH: this.tab.view.h }, this.v.term);
  }

  // ------------------------------------------------------------------ its frames

  /** Sizes the page to its place (unless mirroring Chrome's own size) and starts the frames. */
  async cast() {
    const sid = this.sid;
    if (!sid || !this.box) return;
    const seq = ++this.castSeq;
    const current = () => this.castSeq === seq && this.sid === sid;
    const a = this.area(), scale = this.scale;
    this.castFor = this.sizeKey();
    try {
      if (!this.v.opts.mirror) {
        // Never more pixels than the place has: a frame that fits is shown pixel for pixel,
        // while one a pixel too big would be shrunk, all of it, and blurred.
        const points = { w: Math.max(160, Math.floor(a.pxW / scale + 1e-6)), h: Math.max(120, Math.floor(a.pxH / scale + 1e-6)), scale };
        await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: points.w, height: points.h, deviceScaleFactor: scale, mobile: false }, sid);
        if (this.sid === sid) this.tab.points = points;
      }
      if (!current()) return;
      await this.refreshView();
      if (!current()) return;
      clearTimeout(this.restTimer);
      this.debug('cast', a.pxW, a.pxH, a.cols, a.rows, 'scale', Math.round(scale * 100) / 100);
      this.link.w(this.forget(true));
      this.lastHash = null;
      this.prevFrameAt = 0;
      this.flat = false;
      this.heavy = false;
      // A page just opened or resized is shown sharp first; frames shrink once it moves.
      await this.frames(this.resting, sid);
    } catch (e) { if (current()) this.v.refused(this, e); return; }
    if (!current()) return;
    // No frame after a moment: Chrome may not be drawing the tab.
    const asked = (this.castAt = Date.now());
    setTimeout(async () => {
      if (this.sid !== sid || this.castAt !== asked || this.lastFrameAt >= asked) return;
      const r = await this.cdp.send('Runtime.evaluate', { expression: 'document.visibilityState' }, sid).catch(() => null);
      if (r?.result?.value === 'hidden' && this.sid === sid) this.setHidden(true);
    }, 1200);
  }

  /** (Re)starts Chrome's frames of the tab at its place's full size, or at the share moving frames use. */
  frames(res, sid = this.sid) {
    const run = async () => {
      if (!sid || this.sid !== sid) return;
      const a = this.area(), m = res === 'half' ? this.motion : 1;
      this.res = res;
      this.resAt = Date.now();
      this.debug('frames', res);
      await this.cdp.send('Page.stopScreencast', {}, sid).catch(() => {});
      // Not on show any more (another tab is shown large, or the list of tabs): no frames.
      if (this.sid !== sid || !this.box) return;
      await this.cdp.send('Page.startScreencast', { format: 'png', maxWidth: Math.round(a.pxW * m), maxHeight: Math.round(a.pxH * m), everyNthFrame: 1 }, sid);
    };
    const next = this.framesLock.then(run, run);
    this.framesLock = next.catch(() => {});
    return next;
  }

  /** Takes it off the pane for now: Chrome stops making frames of it. Its tab stays attached. */
  rest() {
    if (!this.box && !this.castFor) return;
    this.box = null;
    this.castFor = '';
    this.castSeq++;
    clearTimeout(this.restTimer);
    this.fresh();
    this.frames('full').catch(() => {});
  }

  /**
   * Changes the size of the frames while the page is shown. Chrome sends a frame at once at the
   * new size, so going back to full is what shows the sharp picture when the page comes to rest.
   * (Asking Chrome for a screenshot would do too, but while it takes one of a page whose size is
   * set here, it changes how the page takes mouse events, and clicks made then are lost.)
   */
  setRes(res) {
    if (!this.sid || this.res === res || !this.box) return;
    this.frames(res).catch(() => {});
  }

  ack(p, sid = this.sid) { this.tell('Page.screencastFrameAck', { sessionId: p.sessionId }, sid); }

  onFrame(p) {
    const now = (this.lastFrameAt = Date.now());
    if (this.hidden) { this.hidden = false; this.v.changed(this); }
    p.hash = createHash('md5').update(p.data).digest('base64');
    // The same picture again, or one nobody is shown: nothing to do.
    if (p.hash === this.lastHash || !this.box) return this.ack(p);
    // A frame on its own is a small change (a caret, a hover); several in a row are motion.
    p.isolated = now - this.prevFrameAt > 250;
    if (p.isolated) { this.runAt = now; this.wholeInRun = 0; }
    p.gen = ++this.gen;
    p.of = this.sid;
    this.prevFrameAt = now;
    this.lastHash = p.hash;
    // One still waiting its turn is not drawn any more: Chrome hears that it is done with. Not
    // while nobody looks: with a few unanswered, Chrome makes no more until someone does.
    if (this.frame) { if (this.link.idle) this.behind = true; else this.ack(this.frame, this.frame.of); }
    this.frame = p;
    if (this.adaptive) {
      // Frames in a row that had to be sent whole are motion (a scroll, a film): ask for small
      // ones. A row lighting up under the mouse or a letter typed is not: only the cells that
      // changed are sent, sharp. (Nor right after a change of size, which brings frames by
      // itself.) Quiet for a moment: back to full size.
      clearTimeout(this.restTimer);
      if (!p.isolated && this.res === 'full' && this.wholeInRun >= 2 && now - this.resAt > 400) this.setRes('half');
      if (this.res === 'half') this.restTimer = setTimeout(() => this.setRes('full'), 350);
    }
    if (!this.drawing) this.drawFrames();
  }

  async drawFrames() {
    this.drawing = true;
    try {
      while (this.frame) {
        const early = this.lastDraw + this.v.minFrameMs - Date.now();
        if (early > 0) await sleep(early);
        await this.link.turn(async () => {
          await this.link.ready();
          // The newest one there is by now.
          const p = this.frame;
          this.frame = null;
          if (!p) return;
          if (p.of === this.sid && this.box) await this.drawOne(p);
          // Chrome sends the next frame only once this one is acknowledged: the pace follows the terminal.
          this.ack(p, p.of);
          // What the page showed last may be among the frames Chrome did not make: asked anew.
          if (this.behind && !this.link.idle) { this.behind = false; if (this.sid && this.box) this.frames(this.res).catch(() => {}); }
        });
        // A page that never rests is asked about between its frames.
        if (Date.now() - this.checkedAt > 2000) this.check();
      }
    } catch (e) { this.debug('draw failed', e.message); } finally { this.drawing = false; }
  }

  async drawOne(p) {
    const held = this.cache.get(p.hash);
    if (held && this.geom) {
      // The terminal already has exactly this picture: show it again, for a few bytes.
      this.debug('frame', 'held', p.gen);
      this.raw = null;
      this.shownAs = `,c=${this.geom.c},r=${this.geom.r}`;
      // q=1: a screen that no longer has it says so (Viewer.onGfx), and the page is sent again.
      await this.link.write(`${this.placed(held)}${this.retire(held)}${this.dropTiles()}`);
      await this.link.settle();
      return;
    }
    const res = this.res;
    // More than Herdr keeps for a screen that is behind (BIG): on another computer it would
    // never be seen. The page then stays at the size moving frames have.
    if (res === 'full' && p.data.length > BIG && this.link.far && !this.heavy && this.v.quality !== 'sharp') {
      this.debug('heavy', `${Math.round(p.data.length / 1024)}KB`);
      this.heavy = true;
      this.setRes('half');
      return;
    }
    this.lastDraw = Date.now();
    const id = await this.drawFrame(p, res);
    if ((await this.link.settle()) && this.v.quality !== 'sharp' && !this.heavy) { this.heavy = true; this.setRes('half'); }
    // Chrome's window is on a screen of one pixel a point: asked for full size, it has no
    // more to send than at half size, so there is nothing to switch between.
    if (res === 'full' && this.motion < 1 && this.drawnW && this.drawnW <= this.area().pxW * this.motion * 1.1) this.flat = true;
    // A full-size frame on its own is the page at rest, which tends to come back (a caret
    // blinks between two pictures): the terminal keeps the last two.
    if (id && !this.raw && res === 'full' && p.isolated && this.motion < 1) this.keep(p.hash, id);
  }

  /** What shows image `id`, which the terminal has, where the page is. */
  placed(id) { return `\x1b[${this.geom.row0 + 1};${this.geom.col0 + 1}H\x1b_Ga=p,i=${id},p=1,q=1,C=1${this.shownAs}${ST}`; }

  /**
   * Asks the screens to show the picture they have again, which changes nothing on one that has
   * it; one that does not answers so. Herdr sends a screen the pane's text without its pictures
   * when it connects, comes back, or fell too far behind.
   */
  check() {
    if (!this.box || !this.tab || !this.shown || !this.geom || this.link.asleep) return;
    const now = Date.now();
    if (now - this.lostAt < this.lostWait) return;
    this.checkedAt = now;
    this.debug('check', this.shown);
    this.link.w(this.placed(this.shown));
  }

  /** A screen does not have the picture: the page is sent again, whole. Less and less often if it keeps happening. */
  repaint() {
    const now = Date.now();
    this.lostWait = now - this.lostAt < 30000 ? Math.min(60000, Math.max(3000, this.lostWait * 2)) : 0;
    this.lostAt = now;
    this.debug('repaint', this.shown);
    this.link.lost();
    this.again();
  }

  /** The page sent again, whole. The screens that have the picture keep it until the new one is over it. */
  again() {
    this.link.w(this.forget(true));
    this.lastHash = null;
    this.behind = false;
    if (this.sid && this.box) this.frames(this.res).catch(() => {});
  }

  /** Remembers that the terminal holds image `id` for the frame with this hash; the oldest of three goes. */
  keep(hash, id) {
    this.cache.set(hash, id);
    while (this.cache.size > 2) {
      const [first, old] = this.cache.entries().next().value;
      this.cache.delete(first);
      if (old !== this.shown) this.link.w(`\x1b_Ga=d,d=I,i=${old},q=2${ST}`);
    }
  }

  /** Takes the picture that was on screen away, keeping its data if it may be shown again. */
  retire(next) {
    const old = this.shown;
    this.shown = next;
    if (!old || old === next) return '';
    const kept = [...this.cache.values()].includes(old);
    return `\x1b_Ga=d,d=${kept ? 'i' : 'I'},i=${old},q=2${ST}`;
  }

  /** Frees its pictures in the terminal: all of them, or all but the one on screen. */
  forget(keepShown = false) {
    let s = this.dropTiles();
    this.raw = null;
    for (const id of this.cache.values()) if (id !== this.shown) s += `\x1b_Ga=d,d=I,i=${id},q=2${ST}`;
    this.cache.clear();
    if (!keepShown && this.shown) { s += `\x1b_Ga=d,d=I,i=${this.shown},q=2${ST}`; this.shown = 0; }
    return s;
  }

  /** The terminal was cleared, pictures and all. */
  wiped() {
    this.cache.clear();
    this.tiles = [];
    this.shown = 0;
    this.geom = null;
    this.raw = null;
    this.lastHash = null;
    this.z = 0;
  }

  /**
   * Shows a frame: only the cells that differ from what is on screen when those are few, the
   * whole picture otherwise. Resolves to the id of the big picture on screen.
   */
  async drawFrame(p, kind) {
    const size = pngSize(p.data);
    if (!size) return 0;
    const g = this.placeOf(size);
    // A picture shown pixel for pixel: a part of it then covers its cells exactly.
    const cw = this.v.term.cellW, ch = this.v.term.cellH;
    const raw = this.v.tiling && this.native(size) ? decodePng(p.data) : null;
    const was = this.raw;
    this.raw = raw;
    if (raw && was && this.shown && this.geom && this.geom.c === g.c && this.geom.r === g.r && this.tiles.length < 60) {
      const diff = changedCells(was, raw, cw, ch);
      if (diff && diff.share <= 0.4) {
        let s = '', chars = 0;
        for (const r of diff.rects) {
          // The last column and row of cells may hold less picture than a cell has pixels.
          const x = r.c0 * cw, y = r.r0 * ch, w = Math.min((r.c1 - r.c0) * cw, raw.w - x), h = Math.min((r.r1 - r.r0) * ch, raw.h - y);
          const data = encodePng(raw, x, y, w, h).toString('base64');
          const id = this.link.newImage();
          const cells = w === (r.c1 - r.c0) * cw && h === (r.r1 - r.r0) * ch ? `c=${r.c1 - r.c0},r=${r.r1 - r.r0},` : '';
          s += `\x1b[${g.row0 + r.r0 + 1};${g.col0 + r.c0 + 1}H${image(`a=T,f=100,i=${id},p=1,q=2,C=1,${cells}z=${++this.z}`, data)}`;
          // A part laid over an older part hides it for good: the terminal need not keep that one.
          this.tiles = this.tiles.filter((t) => {
            if (t.c0 < r.c0 || t.c1 > r.c1 || t.r0 < r.r0 || t.r1 > r.r1) return true;
            s += `\x1b_Ga=d,d=I,i=${t.id},q=2${ST}`;
            return false;
          });
          this.tiles.push({ id, ...r });
          chars += data.length;
        }
        const t0 = Date.now();
        if (s) await this.link.write(s);
        this.link.sent(chars);
        this.debug('frame', 'part', `${diff.rects.length} of ${Math.round(diff.share * 100)}%`, `${Math.round(chars / 1024)}KB`, `written in ${Date.now() - t0} ms`, `${this.tiles.length} held`);
        return this.shown;
      }
    }
    this.wholeInRun++;
    return this.drawImage(p.data, size, g, kind);
  }

  /** The cells of the pane a picture of that size covers. */
  placeOf(size) {
    const { cellW, cellH } = this.v.term, b = this.box;
    const g = place(size, { cols: b.cols, rows: b.rows, cellW, cellH, bar: 0 });
    return { ...g, col0: g.col0 + b.col0, row0: b.row0 };
  }

  /**
   * Is a frame of this size one picture pixel a pane pixel? It is when it has the size the
   * page was given, which is its place's or a few pixels under it (less than a cell).
   */
  native(size) {
    const a = this.area(), pts = this.tab?.points, { cellW, cellH } = this.v.term;
    return Boolean(pts) && Math.abs(size.w - pts.w * pts.scale) < 1 && Math.abs(size.h - pts.h * pts.scale) < 1
      && size.w <= a.pxW && size.h <= a.pxH && a.pxW - size.w < cellW && a.pxH - size.h < cellH;
  }

  /** Takes the parts laid over the big picture away. */
  dropTiles() {
    let s = '';
    for (const t of this.tiles) s += `\x1b_Ga=d,d=I,i=${t.id},q=2${ST}`;
    this.tiles = [];
    this.z = 0;
    return s;
  }

  /** Sends a PNG whole and shows it over those cells. Resolves to its image id. */
  async drawImage(data, size, g, kind) {
    const { cellW, cellH } = this.v.term;
    const id = this.link.newImage();
    // Pixel for pixel when it can be: fitted to cells it is a pixel short of, it would be stretched.
    const exact = size.w === g.c * cellW && size.h === g.r * cellH;
    const cells = this.native(size) && !exact ? '' : `,c=${g.c},r=${g.r}`;
    // The new picture goes over the old one before the old one is dropped: no blank moment.
    const s = `\x1b[${g.row0 + 1};${g.col0 + 1}H${image(`a=T,f=100,i=${id},p=1,q=2,C=1${cells}`, data)}${this.retire(id)}${this.dropTiles()}`;
    this.geom = g;
    this.shownAs = cells;
    this.drawnW = size.w;
    const t0 = Date.now();
    await this.link.write(s);
    this.link.sent(data.length);
    this.debug('frame', kind, `${size.w}x${size.h}`, `${Math.round(data.length / 1024)}KB`, `at ${g.row0},${g.col0} ${g.c}x${g.r}`, `written in ${Date.now() - t0} ms`);
    return id;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A picture as the terminal takes it: in pieces of 4096 characters. */
function image(head, data) {
  const out = [];
  for (let i = 0; i < data.length; i += 4096) out.push(`\x1b_G${i === 0 ? `${head},` : ''}m=${i + 4096 < data.length ? 1 : 0};`, data.slice(i, i + 4096), ST);
  return out.join('');
}
