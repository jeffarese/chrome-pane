// The way to the terminal: pictures go one at a time, and no faster than whoever looks takes them.
//
// A pane may show several tabs, each with pictures of its own, over one link to one terminal
// that any number of screens may be showing (Herdr's app here and on another computer). So the
// link is shared: it numbers the pictures, lets the tabs take turns, asks the screens whether
// they have drawn what was sent, and holds everything back while nobody is looking.
const ST = '\x1b\\';
// The ids of the questions asked of the screens, above every picture's.
const PROBE = 4100000;
/**
 * A picture of more characters than this is not sent whole to a screen on another computer:
 * Herdr drops what it holds for a screen that is behind once that passes four megabytes or so.
 */
export const BIG = 3000000;
// How often to ask whether someone looks again, while nobody does.
const ASK_AGAIN = 1000;
// Someone who used the pane this recently is looking at it, whatever the terminal answers.
const JUST_USED = 5000;
// Between two pictures in a pane that no screen has said it shows yet, where screens do say so.
const UNSEEN = 3000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Link {
  /**
   * `out`: the terminal. `rate`: megabytes a second for a terminal that answers nothing.
   * `answers`: screens of this terminal are known to answer, so one that never did is one
   * nobody looks at. `onWake`: someone looks again, and has none of the pictures.
   */
  constructor(out, { rate, answers = false, debug = null, onWake = () => {} } = {}) {
    this.out = out;
    this.debug = debug;
    this.answers = answers;
    this.onWake = onWake;
    // Characters a millisecond the terminal is given, at most: what a link to another computer
    // carries without falling behind (3 MB a second unless told otherwise).
    this.rate = (rate > 0 ? rate : 3) * 1000;
    this.nextImage = 0;          // the last image id given to the terminal
    this.nextAt = 0;             // no picture before then: the link has what was sent to carry
    this.probe = 0;              // the last question asked of the screens showing this pane
    this.asked = new Map();      // question -> how many screens have answered it
    this.viewers = 0;            // how many screens answer: the next picture waits for all of them
    this.heard = false;          // a screen has answered at least once
    this.settling = null;        // the question the next picture is waiting on
    this.unsettled = 0;          // characters of pictures written since the last question
    this.speed = 0;              // characters a millisecond the slowest screen took its last big picture at
    this.carefulUntil = 0;       // until then, pictures go by the clock: a screen stopped answering
    this.usedAt = 0;             // when someone last used the pane
    this.asleep = false;         // pictures are held back: nobody looks
    this.unseen = false;         // or nobody has said yet that they look: one now and then
    this.woken = null;           // ends the wait of a link that is asleep
    this.line = Promise.resolve(); // whose turn it is
  }

  w(s) { return this.out.write(s); }
  write(s) { return new Promise((resolve) => this.out.write(s, resolve)); }
  newImage() { return (this.nextImage = (this.nextImage % 4000000) + 1); }
  /** A screen on another computer: it takes pictures slower than any screen on this one would. */
  get far() { return this.viewers > 0 && this.speed > 0 && this.speed < 8000; }

  /** Pictures wait for someone to look, not only for the link: Chrome needs to make no more of them. */
  get idle() { return this.asleep || this.unseen; }

  /** Runs `draw` when the pictures asked for before it are out: each tab in its turn. */
  turn(draw) {
    const mine = this.line.then(draw);
    this.line = mine.catch(() => {});
    return mine;
  }

  /** A question every screen showing this pane answers once it has drawn all that was written before it. */
  question() {
    const id = PROBE + (this.probe = (this.probe % 1000) + 1);
    this.asked.set(id, 0);
    if (this.asked.size > 8) this.asked.delete(this.asked.keys().next().value);
    return `\x1b_Ga=q,i=${id},s=1,v=1,t=d,f=24;AAAA${ST}`;
  }

  /**
   * Waits for the moment the next picture may go: the link has carried the last one, and someone
   * looks. A pane in a tab of Herdr that no window shows would else be drawn all day for nobody:
   * Chrome makes each picture, and this opens and compares it. While this waits, the picture is
   * not acknowledged, and Chrome makes no other.
   */
  async ready() {
    const early = this.nextAt - Date.now();
    if (early > 0) await sleep(early);
    const looking = () => this.viewers > 0 || Date.now() - this.usedAt < JUST_USED;
    if (looking()) return;
    if (this.heard) {
      this.asleep = true;
      this.debug?.('asleep');
      while (!looking()) {
        this.w(this.question());
        await new Promise((resolve) => { this.woken = resolve; setTimeout(resolve, ASK_AGAIN); });
        this.woken = null;
      }
      this.asleep = false;
      this.debug?.('awake', `${this.viewers} screens`);
      this.onWake();
    } else if (this.answers) {
      // Never answered yet. It may be a screen that shows pictures and does not say so: a picture
      // now and then, until one answers.
      this.unseen = true;
      this.w(this.question());
      await new Promise((resolve) => { this.woken = resolve; setTimeout(resolve, UNSEEN); });
      this.woken = null;
      this.unseen = false;
    }
  }

  /** Someone used the pane: they look at it. */
  used() {
    this.usedAt = Date.now();
    this.woken?.();
  }

  /** So many characters went to the terminal: the next picture waits for the link to carry them. */
  sent(chars) {
    this.unsettled += chars;
    const now = Date.now(), careful = now < this.carefulUntil;
    this.nextAt = this.viewers && !careful ? 0 : now + chars / (careful ? Math.min(this.rate, this.speed || 300) : this.rate);
  }

  /**
   * Waits until every screen showing this pane has drawn what was just written, so that no
   * screen is ever sent more than it has taken. Herdr keeps a few megabytes for a screen that
   * is behind (the app on another computer, over a slow link) and then drops them all, sending
   * that screen the pane's text again without its pictures: a page gone black under its bar.
   * A terminal that answers nothing is paced by the clock instead (sent()). Resolves to true
   * when a screen was too far behind to answer in time for a picture that big.
   */
  settle() {
    const chars = this.unsettled;
    this.unsettled = 0;
    const ask = this.question(), id = PROBE + this.probe, at = Date.now();
    this.w(ask);
    if (!this.viewers) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (why) => {
        const late = why === 'late';
        clearTimeout(timer);
        this.settling = null;
        const ms = Date.now() - at;
        if (why === 'lost') {
          // The question went with the pictures: nobody will answer it.
        } else if (late) {
          // A screen went away, or is too far behind to answer in time: go on without it, but
          // for a while no faster than it was taking pictures, or it would never catch up.
          this.viewers = this.asked.get(id) ?? 0;
          this.carefulUntil = Date.now() + 20000;
        } else if (chars > 200000) this.speed = chars / Math.max(1, ms);
        this.debug?.('settled', `${Math.round(chars / 1024)}KB`, `${ms} ms`, why ?? '', `${this.viewers} screens`);
        resolve(late && chars > BIG);
      };
      // As long as the slowest screen would take it and two megabytes it may still have to
      // draw (a link of 300 KB a second, when no picture has been timed yet), within reason.
      const timer = setTimeout(() => done('late'), Math.min(15000, Math.max(2000, (chars + 2e6) / (this.speed || 300))));
      this.settling = { id, done };
    });
  }

  /** A screen's answer to a question. False when it is about something else. */
  answered(id) {
    if (!this.asked.has(id)) return false;
    const n = this.asked.get(id) + 1;
    this.asked.set(id, n);
    this.heard = true;
    // One more screen than was counted on (it has just connected, or was behind): how fast it
    // takes pictures is not known yet.
    if (n > this.viewers) { this.viewers = n; this.speed = 0; this.carefulUntil = 0; }
    if (this.settling?.id === id && n >= this.viewers) this.settling.done();
    this.woken?.();
    return true;
  }

  /** A screen lost its pictures, and the question that came after them. */
  lost() { this.settling?.done('lost'); }
}
