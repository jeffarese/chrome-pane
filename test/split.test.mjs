// Several tabs in one pane: where they go, the lines over them, and which of them need someone.
import assert from 'node:assert/strict';
import test from 'node:test';
import { calls, needOf, unread, unseen } from '../src/attention.mjs';
import { actAt, barParts, looks, paint } from '../src/bar.mjs';
import { layout, MOST, stripParts, titleParts } from '../src/split.mjs';
import { width } from '../src/util.mjs';

const textOf = (parts) => parts.map((p) => p.text).join('');
const area = (cols, rows) => ({ col0: 0, row0: 1, cols, rows });

test('tabs fill the pane, a cell apart, and none over another', () => {
  for (const [cols, rows] of [[160, 44], [80, 60], [40, 80], [300, 50], [20, 12]]) {
    for (let n = 1; n <= MOST; n++) {
      const boxes = layout(n, area(cols, rows), 16, 34), seen = new Set();
      assert.equal(boxes.length, n);
      for (const b of boxes) {
        assert.ok(b.cols > 0 && b.rows > 1, `${n} in ${cols}x${rows}: ${JSON.stringify(b)}`);
        for (let r = b.row0; r < b.row0 + b.rows; r++) for (let c = b.col0; c < b.col0 + b.cols; c++) {
          assert.ok(r >= 1 && r < 1 + rows && c >= 0 && c < cols, 'inside the pane');
          const key = r * 1000 + c;
          assert.ok(!seen.has(key), 'one tab a cell');
          seen.add(key);
        }
      }
      // What no tab covers is only what keeps two columns apart: a cell a row for each.
      const lines = new Map();
      for (const b of boxes) lines.set(b.row0, [...(lines.get(b.row0) ?? []), b]);
      const gaps = [...lines.values()].reduce((sum, row) => sum + (row.length - 1) * row[0].rows, 0);
      assert.equal(seen.size, cols * rows - gaps);
    }
  }
});

test('a wide pane puts two tabs beside each other, a tall one puts them one over the other', () => {
  const [a, b] = layout(2, area(160, 44), 16, 34);
  assert.equal(a.row0, b.row0);
  const [c, d] = layout(2, area(80, 60), 16, 34);
  assert.equal(c.col0, d.col0);
  const three = layout(3, area(160, 44), 16, 34);
  assert.equal(three[2].cols, 160, 'a last row with fewer tabs is as wide as the others');
});

test('the line over a tab says which it is, and its buttons are where they are drawn', () => {
  const s = { n: 2, title: 'Inbox', url: 'https://www.mail.example/x', here: true, many: true, need: null };
  for (const cols of [0, 1, 5, 9, 14, 30, 80]) assert.equal(width(textOf(titleParts(s, cols))), cols);
  const parts = titleParts(s, 60), text = textOf(parts);
  assert.match(text, /^ 2 Inbox  ·  mail\.example +⤢  × $/);
  assert.equal(actAt(parts, text.indexOf('⤢')), 'zoom');
  assert.equal(actAt(parts, text.indexOf('×')), 'leave');
  assert.equal(actAt(parts, 4), 'focus');
  assert.equal(actAt(parts, 30), 'focus', 'all of the line turns to the tab');
});

test('a tab that needs the person says why, in a colour of its own until they turn to it', () => {
  const need = { kind: 'ask', text: 'Sign in\x1b[31m, please' };
  const calling = titleParts({ n: 1, title: 'Bank', url: '', many: true, need, unseen: true }, 70);
  assert.match(textOf(calling), /^ 1 ! Sign in.*, please  ·  Bank/);
  assert.ok(!textOf(calling).includes('\x1b'));
  assert.ok(calling.filter((p) => !['btn2'].includes(p.style)).every((p) => p.style === 'alert'));
  assert.equal(actAt(calling, textOf(calling).indexOf('Done')), 'need-done');
  const seen = titleParts({ n: 1, title: 'Bank', url: '', many: true, need, unseen: false }, 70);
  assert.ok(seen.every((p) => p.style !== 'alert'));
  const crash = titleParts({ n: 1, title: 'Bank', url: '', many: false, need: { kind: 'crash', text: 'This page crashed.' }, unseen: true }, 70);
  assert.equal(actAt(crash, textOf(crash).indexOf('Reload')), 'reload');
  assert.ok(!textOf(crash).includes('×'), 'the only tab of a pane is not taken out of it');
  for (const look of [looks(), looks([200, 200, 200], [20, 20, 20])]) assert.ok(!paint(calling, look).includes('undefined'));
});

test('one tab large: a line with all of them, each to be picked', () => {
  const list = ['Alpha', 'Beta', 'Gamma'].map((title, i) => ({ n: i + 1, title, url: '', here: i === 0, need: i === 2 ? { kind: 'ask', text: 'x' } : null, unseen: i === 2, news: i === 1 }));
  for (const cols of [0, 3, 8, 20, 50, 160]) assert.equal(width(textOf(stripParts(list, cols))), cols);
  const parts = stripParts(list, 100), text = textOf(parts);
  assert.equal(actAt(parts, text.indexOf('Beta')), 'focus 1');
  assert.match(text, /2 • Beta/);
  assert.match(text, /3 ! Gamma/);
  assert.equal(actAt(parts, text.indexOf('all')), 'zoom');
});

test('the tabs button of the bar says that another tab needs someone, or has something new', () => {
  const bar = (o) => barParts({ mode: 'page', url: 'https://a.example', title: '', tabs: 7, edit: null, ...o }, 80);
  const of = (parts) => parts.find((p) => p.act === 'tabs');
  assert.deepEqual([of(bar({})).text, of(bar({})).style], [' 7 tabs ', 'btn']);
  assert.deepEqual([of(bar({ needs: 1, news: 2 })).text, of(bar({ needs: 1 })).style], [' ! 7 tabs ', 'alert']);
  assert.deepEqual([of(bar({ news: 2 })).text, of(bar({ news: 2 })).style], [' • 7 tabs ', 'btn']);
});

test('what the only tab of a pane needs someone for is in the bar, with a button to say it is done', () => {
  const s = { mode: 'page', url: 'https://a.example', title: 'A', tabs: 7, edit: null, need: { kind: 'ask', text: 'Sign in', seen: false } };
  for (const cols of [0, 4, 12, 24, 40, 80, 160]) assert.equal(width(textOf(barParts(s, cols))), cols);
  const parts = barParts(s, 80), text = textOf(parts);
  assert.match(text, /! Sign in .* Done .* 7 tabs /);
  assert.equal(actAt(parts, text.indexOf('Done')), 'need-done');
  assert.equal(parts.find((p) => p.text.includes('Sign in')).style, 'alert');
  assert.equal(barParts({ ...s, need: { ...s.need, seen: true } }, 80).find((p) => p.text.includes('Sign in')).style, 'strong');
  const crash = barParts({ ...s, need: { kind: 'crash', text: 'This page crashed' } }, 80);
  assert.equal(actAt(crash, textOf(crash).indexOf('Reload')), 'reload');
  assert.match(textOf(barParts({ ...s, screens: [] }, 80)), /a\.example/, 'of several tabs each says its own');
  const again = textOf(barParts({ ...s, need: { kind: 'crash', text: 'This page crashed' }, resend: true }, 80));
  assert.match(again, /Send it again/, 'what sending a form again asks comes first');
});

test('what a title counts as unread', () => {
  for (const [title, n] of [['(3) Inbox', 3], ['Inbox (12) - me@mail - Mail', 12], ['[2] Chat', 2], ['(99+) Feed', 99], ['• general', 1], ['* general | Chat', 1],
    ['Inbox', 0], ['Budget - Q3 (4)', 0], ['', 0], [undefined, 0]]) assert.equal(unread(title), n, String(title));
});

test('what a tab needs someone for, and until when it calls', () => {
  const dialog = { type: 'confirm', message: 'Leave?', at: 100000 }, ask = { text: 'Sign in', at: 100000 };
  assert.equal(needOf({}), null);
  assert.equal(needOf({ dialog, ask }).kind, 'dialog', 'the page waits for that first');
  assert.equal(needOf({ crashedAt: 5, ask }).kind, 'crash');
  // An agent's request calls at once, until the person has been at the tab.
  assert.equal(calls(needOf({ ask }), 0, 0, 100001), true);
  assert.equal(calls(needOf({ ask }), 100500, 0, 101000), false);
  assert.equal(calls(needOf({ ask }), 99000, 0, 101000), true, 'they were there before it asked');
  // A question of the page: a moment later, and later still when an agent was at work, which answers its own.
  assert.equal(calls(needOf({ dialog }), 0, 0, 101000), false);
  assert.equal(calls(needOf({ dialog }), 0, 0, 104000), true);
  assert.equal(calls(needOf({ dialog }), 0, 99000, 104000), false);
  assert.equal(calls(needOf({ dialog }), 0, 99000, 116000), true);
  assert.equal(unseen(needOf({ dialog }), 98000), false, 'who had just used the tab is looking at it');
  assert.equal(calls(needOf({ crashedAt: 100000 }), 0, 0, 900000), false, 'a crash is marked, and calls nobody');
});
