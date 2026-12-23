// The viewer and its tabs, with a terminal and a Chrome that are stand-ins: what happens when
// things end, or come, at a bad moment.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpv-'));
process.env.CHROME_PANE_STATE = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { Viewer } = await import('../src/viewer.mjs');
const { listPanes } = await import('../src/panes.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (test, ms = 1000) => { for (const end = Date.now() + ms; Date.now() < end && !test();) await sleep(5); return test(); };

/** A Chrome with those tabs ({ id: address }). `sent`: what it was asked, as [method, params, session]. */
function chrome(tabs) {
  let n = 0;
  const cdp = {
    tabs: { ...tabs }, sent: [], closed: false, state: 'ready', slow: 0,
    async send(method, params = {}, sid) {
      cdp.sent.push([method, params, sid]);
      const info = (id) => ({ targetId: id, type: 'page', title: id, url: cdp.tabs[id] });
      if (method === 'Target.getTargets') return { targetInfos: Object.keys(cdp.tabs).map(info) };
      if (method === 'Target.attachToTarget') {
        if (cdp.slow) await sleep(cdp.slow);
        if (!cdp.tabs[params.targetId]) throw new Error('No target with given id found');
        return { sessionId: `s-${params.targetId}-${++n}` };
      }
      if (method === 'Target.getTargetInfo') return { targetInfo: info(params.targetId) };
      if (method === 'Target.createTarget') { cdp.tabs[`N${++n}`] = params.url; return { targetId: `N${n}` }; }
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1 }] };
      return {};
    },
    count: (method) => cdp.sent.filter(([m]) => m === method).length,
  };
  return cdp;
}
/** A viewer of that Chrome, with those of its tabs in the pane. */
async function viewer(tabs, shown = Object.keys(tabs)) {
  const text = [], out = { columns: 160, rows: 45, isTTY: true, write(s, cb) { text.push(s); cb?.(); return true; } };
  const v = new Viewer({ out, inp: { isTTY: true } });
  Object.assign(v, { cdp: chrome(tabs), ready: true, bridgeState: 'ready' });
  await v.pages();
  v.link.viewers = 1;
  v.link.settle = async () => false;
  for (const id of shown) await v.show(id, { beside: true, focus: false });
  v.text = text;
  return v;
}
const key = (name) => ({ type: 'key', name });
const ids = (v) => v.screens.map((s) => s.tab?.targetId);

test('Chrome lets go of its tabs before it goes itself: Enter still brings the same ones back, each with its agent', async () => {
  const v = await viewer({ A: 'http://a/', B: 'http://b/', C: 'http://c/' });
  v.workOn(v.screens[1], 't7');
  v.owners.set('t8', null);
  v.focus(v.screens[2]);
  for (const s of [...v.screens]) v.onEvent('Target.detachedFromTarget', { sessionId: s.sid });
  v.cut('Chrome quit.');
  assert.deepEqual(ids(v), []);
  // It starts again, with new ids and its tabs one after the other; one page is not there any more.
  v.connect = async () => { v.cdp = chrome({ X: 'http://c/' }); v.ready = true; setTimeout(() => { v.cdp.tabs.Y = 'http://b/'; }, 100); };
  v.onOne(key('Enter'));
  assert.ok(await until(() => v.screens.length === 2 && v.owners.size === 2, 6000));
  assert.deepEqual(ids(v), ['Y', 'X']);
  assert.equal(v.tab.targetId, 'X', 'the one with the keyboard has it again');
  assert.equal(v.owners.get('t7'), v.screens[0]);
  assert.equal(v.owners.get('t8'), null, 'whose tab had left the pane before');
});

test('an agent whose tab does not come back, or left the pane, is given no other', async () => {
  const v = await viewer({ A: 'http://a/', B: 'http://b/' });
  v.workOn(v.screens[1], 't7');
  v.cut('The bridge stopped.');
  v.connect = async () => { v.cdp = chrome({ A: 'http://a/' }); v.ready = true; };
  await v.reconnect();
  assert.deepEqual(ids(v), ['A']);
  const mine = () => JSON.parse(fs.readFileSync(path.join(dir, 'panes', `${process.pid}.json`))).owners;
  assert.deepEqual(mine(), { t7: null });
  // An empty pane is anyone's: the page opened in it next is for whoever asks.
  await v.leave(v.screens[0]);
  assert.deepEqual(mine(), {});
  assert.ok(Array.isArray(listPanes()));
});

test('the connection ends while something is typed or picked: it says that it connects again, and Enter does at once', async () => {
  for (const at of ['edit', 'tabs']) {
    const v = await viewer({ A: 'http://a/' });
    if (at === 'edit') v.act('address'); else await v.showTabs();
    v.cut('Chrome quit.');
    await v.showTabs('late').catch(() => {});
    v.say('something else failed');
    assert.equal(v.mode, 'message');
    assert.match(v.message, /^Disconnected from Chrome \(Chrome quit\)\.\nReconnecting in 1s… {2}Enter: retry now/);
    let again = 0;
    v.reconnect = async () => { again++; };
    v.onOne(key('Enter'));
    assert.equal(again, 1, at);
    clearTimeout(v.retryTimer);
  }
});

test('a tab an agent opens beside the others leaves the address being typed alone', async () => {
  const v = await viewer({ A: 'http://a/', B: 'http://b/' }, ['A']);
  v.act('address');
  assert.ok(v.edit);
  await v.show('B', { beside: true, focus: false, by: 't7' });
  assert.ok(v.edit, 'still typed');
  // The tab it was for is taken out: the address opens in a tab of its own, not in the next one.
  await v.leave(v.screens[0]);
  assert.deepEqual([Boolean(v.edit), v.newTab], [true, true]);
});

test('while nobody looks Chrome is not told to go on making pictures, and is asked for a new one after', async () => {
  const v = await viewer({ A: 'http://a/' }), s = v.screens[0];
  await until(() => v.cdp.count('Page.startScreencast') > 0);
  const frame = (i) => v.onEvent('Page.screencastFrame', { sessionId: i, data: Buffer.from(`no picture ${i}`).toString('base64') }, s.sid);
  frame(1);
  await until(() => v.cdp.count('Page.screencastFrameAck') === 1);
  v.link.heard = true; v.link.viewers = 0; v.link.usedAt = 0;
  frame(2);
  const asleep = await until(() => v.link.asleep), acks = v.cdp.count('Page.screencastFrameAck'), casts = v.cdp.count('Page.startScreencast');
  for (let i = 3; i < 53; i++) { frame(i); await sleep(1); }
  const more = v.cdp.count('Page.screencastFrameAck') - acks;
  v.link.answered(4100000 + v.link.probe);
  assert.ok(asleep);
  assert.equal(more, 0, 'of 50 frames, none was acknowledged');
  assert.ok(await until(() => v.cdp.count('Page.startScreencast') > casts));
});

test('a tab that closes while another is on its way into its place: that one is shown, and none is left attached', async () => {
  const v = await viewer({ A: 'http://a/', B: 'http://b/' }, ['A']);
  const [s] = v.screens;
  delete v.cdp.tabs.A;
  v.onEvent('Target.detachedFromTarget', { sessionId: s.sid });
  v.cdp.slow = 250;
  await v.show('B');
  await sleep(100);
  assert.deepEqual([ids(v), v.mode], [['B'], 'page']);
  // And one whose place left the pane meanwhile is let go of.
  v.cdp.tabs.C = 'http://c/';
  const late = v.show('C', { beside: true }).then(() => 'shown', (e) => e.message);
  await sleep(20);
  await v.leave(v.screens[1]);
  assert.match(await late, /does not show/);
  const sid = (await until(() => v.cdp.sent.findLast(([m, p]) => m === 'Target.detachFromTarget' && p.sessionId.startsWith('s-C'))));
  assert.ok(sid);
});

test('a crashed page that answered a form asks before it is sent again, where the person sees it', async () => {
  const v = await viewer({ A: 'http://a/', B: 'http://b/' });
  const [a, b] = v.screens;
  v.focus(a);
  b.setPosted(true);
  b.crashed();
  v.act('reload', null, b);
  assert.equal(v.here, b, 'the bar, which asks, is about that tab');
  assert.equal(v.barState().resend, true);
  assert.equal(v.cdp.count('Page.reload'), 0);
  v.act('resend-no');
  assert.equal(v.cdp.count('Page.reload'), 0);
  v.act('reload', null, b); v.act('resend-yes');
  assert.equal(v.cdp.count('Page.reload'), 1);
});

test('a pane that lost Chrome tries again by itself, later each time, until its tabs are back', async () => {
  const v = await viewer({ A: 'http://a/', B: 'http://b/' });
  v.retryIn = 20;
  let tries = 0;
  v.connect = async () => {
    if (++tries < 3) throw new Error('Chrome is not running');
    v.cdp = chrome({ X: 'http://a/', Y: 'http://b/' }); v.ready = true;
  };
  v.cut('Chrome restarted');
  assert.equal(listPanes({ all: true })[0].state, 'disconnected');
  assert.ok(await until(() => v.bridgeState === 'ready' && v.screens.length === 2));
  assert.deepEqual([tries, ids(v)], [3, ['X', 'Y']]);
  assert.equal(listPanes({ all: true })[0].state, undefined);
});

test('cut again while its tabs come back, a pane still knows them all, and whose they are', async () => {
  const v = await viewer({ A: 'http://a/', B: 'http://b/' });
  v.workOn(v.screens[1], 't7');
  v.owners.set('t8', null);
  v.retryIn = 20;
  v.cut('Chrome quit.');
  let tries = 0;
  v.connect = async () => {
    v.cdp = chrome({ X: 'http://a/', Y: 'http://b/' }); v.ready = true; v.retryIn = 20;
    if (++tries > 2) return;
    // The first time before any of them is back, the second time after one.
    const send = v.cdp.send, at = tries === 1 ? 'Target.getTargets' : 'Target.attachToTarget';
    let n = 0;
    v.cdp.send = async (method, ...rest) => {
      if (method === at && ++n === tries) { v.cut('Chrome crashed.'); throw new Error('closed'); }
      return send(method, ...rest);
    };
  };
  assert.ok(await until(() => v.bridgeState === 'ready' && v.screens.length === 2, 3000));
  assert.deepEqual([tries, ids(v), v.owners.get('t7') === v.screens[1], v.owners.get('t8')], [3, ['X', 'Y'], true, null]);
});

test('a person who said no to Chrome’s prompt is not asked again until they want to', async () => {
  const v = await viewer({ A: 'http://a/' });
  v.opts.socket = path.join(dir, 'none.sock');
  v.cut('Chrome quit.');
  let tries = 0;
  v.connect = async () => { tries++; v.waitedAt = Date.now() - 3000; throw new Error('Chrome did not allow the connection.'); };
  await v.reconnect();
  assert.match(v.message, /^Not connected to Chrome[^\n]*\nEnter: connect again/);
  await sleep(1300);
  assert.equal(tries, 1);
  v.connect = async () => { v.cdp = chrome({ A: 'http://a/' }); v.ready = true; };
  v.onOne(key('Enter'));
  assert.ok(await until(() => ids(v)[0] === 'A'));
});

test('a page an agent asks for while the pane connects opens once it has, if there are no tabs to show again', async () => {
  const { writeAsk } = await import('../src/panes.mjs');
  for (const kept of [{}, { A: 'http://a/' }]) {
    const v = await viewer(kept);
    v.cut('Chrome quit.');
    v.connect = async () => { v.cdp = chrome(kept); v.ready = true; };
    writeAsk(`pane-${process.pid}`, { open: 'http://new/' });
    v.readAsk();
    assert.ok(await until(() => v.bridgeState === 'ready' && v.tab));
    assert.equal(v.tab.url, kept.A ?? 'http://new/');
  }
});

test('a tab an agent attaches to takes the place of its own, or stands beside those of others', async () => {
  const v = await viewer({ A: 'http://a/', B: 'http://b/', C: 'http://c/', D: 'http://d/' }, ['A']);
  const attach = async (tab, by, more) => { v.act('agent', { do: 'attach', tab, by, ...more }); await until(() => v.owners.get(by)?.tab?.targetId === tab); return ids(v); };
  assert.deepEqual(await attach('B', 't7'), ['B'], 'the only one');
  assert.deepEqual(await attach('C', 't7', { beside: true }), ['B', 'C']);
  assert.deepEqual(await attach('D', 't7'), ['B', 'D'], 'in place of its own');
  assert.deepEqual(await attach('A', 't8'), ['B', 'D', 'A'], 'no other agent’s');
  assert.equal(v.here, v.screens[0], 'the keyboard stays where it was');
  // One whose tab was taken out has none to put another in the place of, not even the last one.
  await v.leave(v.screens[2]); await v.leave(v.screens[1]);
  assert.deepEqual(await attach('C', 't8'), ['B', 'C']);
});

test('Ctrl+O shows the tab in Chrome itself; Ctrl+N goes to the next, and is the page’s when there is no other', async () => {
  const v = await viewer({ A: 'http://a/', B: 'http://b/' }, ['A']);
  const ctrl = (name) => ({ type: 'key', name, ctrl: true, alt: false, shift: false, meta: false });
  v.onOne(ctrl('o'));
  const [, params, sid] = v.cdp.sent.findLast(([m]) => m === 'ChromePane.focusTab');
  assert.deepEqual([params.targetId, sid], ['A', v.here.sid]);
  assert.match(v.notice, /Opened in Chrome/);
  clearTimeout(v.noticeTimer);
  const typed = () => v.cdp.count('Input.dispatchKeyEvent');
  const n = typed();
  v.onOne(ctrl('n'));
  assert.ok(typed() > n);
  await v.show('B', { beside: true, focus: false });
  const m = typed();
  v.onOne(ctrl('n'));
  assert.deepEqual([v.tab.targetId, typed()], ['B', m]);
});

test('the page’s own frame is known by the name Chrome gives it, which the extension’s tabs do not have', async () => {
  const v = await viewer({ 'p1--tab-7': 'http://a/' }, []);
  const send = v.cdp.send;
  v.cdp.send = async (method, ...rest) => (method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'F1' } } } : send(method, ...rest));
  const s = await v.show('p1--tab-7');
  v.onEvent('Page.frameStartedLoading', { frameId: 'F2' }, s.sid);
  assert.equal(s.loading, false);
  v.onEvent('Page.frameStartedLoading', { frameId: 'F1' }, s.sid);
  assert.equal(s.loading, true);
  v.onEvent('Network.requestWillBeSent', { type: 'Document', frameId: 'F1', request: { method: 'POST' } }, s.sid);
  assert.equal(s.tab.posted, true);
});

test('a pane of a named session is that session’s alone', async () => {
  const v = await viewer({ A: 'http://a/' });
  v.session = 'alpha';
  v.announce();
  assert.equal(listPanes({ session: 'alpha' }).length, 1);
  assert.equal(listPanes({ session: 'beta' }).length, 0);
  assert.equal(listPanes({ session: 'alpha' })[0].tabs[0].id, 'A');
});
