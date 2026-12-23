// The way to the terminal: turns, answers, and holding back while nobody looks.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Link } from '../src/link.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A terminal that keeps what it is sent. `ids()`: the questions it was asked. */
function terminal() {
  const sent = [];
  return { sent, write(s, cb) { sent.push(s); cb?.(); return true; }, ids: () => sent.join('').match(/a=q,i=\d+/g)?.map((m) => Number(m.slice(6))) ?? [] };
}

test('tabs take turns, in the order they asked, and one that fails holds nobody up', async () => {
  const link = new Link(terminal()), order = [];
  const a = link.turn(async () => { await sleep(20); order.push('a'); });
  const b = link.turn(async () => { order.push('b'); throw new Error('no'); });
  const c = link.turn(async () => { order.push('c'); });
  await assert.rejects(b);
  await Promise.all([a, c]);
  assert.deepEqual(order, ['a', 'b', 'c']);
});

test('settle waits for every screen that answers', async () => {
  const out = terminal(), link = new Link(out);
  await link.settle();
  const first = out.ids().at(-1);
  link.answered(first); link.answered(first);
  assert.equal(link.viewers, 2);
  let done = false;
  const settled = link.settle().then(() => { done = true; });
  const id = out.ids().at(-1);
  link.answered(id);
  await sleep(10);
  assert.equal(done, false, 'one of two has drawn it');
  link.answered(id);
  await settled;
  assert.equal(link.answered(12), false, 'a picture is no question');
});

test('with nobody looking it holds pictures back, and says when someone looks again', async () => {
  const out = terminal();
  let woke = 0;
  const link = new Link(out, { onWake: () => { woke++; } });
  link.heard = true; link.viewers = 0;
  let ready = false;
  const wait = link.ready().then(() => { ready = true; });
  await sleep(50);
  assert.equal(ready, false);
  assert.equal(link.asleep, true);
  link.answered(out.ids().at(-1));
  await wait;
  assert.deepEqual([woke, link.asleep, link.viewers], [1, false, 1]);
});

test('someone who uses the pane is looking at it, whatever the terminal answers', async () => {
  const link = new Link(terminal());
  link.heard = true;
  const wait = link.ready();
  await sleep(20);
  link.used();
  await wait;
  assert.equal(link.asleep, false);
});

test('a terminal that never answered is drawn in, at the pace of the clock', async () => {
  const link = new Link(terminal(), { rate: 1 });
  link.sent(100000);
  const t0 = Date.now();
  await link.ready();
  assert.ok(Date.now() - t0 >= 90, 'a hundred KB at a megabyte a second');
});
