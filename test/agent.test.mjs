import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keyEvent, selectTab, webAddress, words } from '../src/agent.mjs';
import { listPanes, registerPane, unregisterPane } from '../src/panes.mjs';
import { whereAmI } from '../src/hosts.mjs';

test('a batch line splits into words, quotes keeping them together', () => {
  assert.deepEqual(words('fill e12 "Ada Lovelace"'), ['fill', 'e12', 'Ada Lovelace']);
  assert.deepEqual(words("select e5 'Two words'  "), ['select', 'e5', 'Two words']);
  assert.deepEqual(words('fill e2 ""'), ['fill', 'e2', '']);
  assert.deepEqual(words('type "say \\"hi\\""'), ['type', 'say "hi"']);
  assert.deepEqual(words('   '), []);
  assert.throws(() => words('fill e2 "open'), /quote/);
});

test('open takes addresses of the web only', () => {
  assert.equal(webAddress('example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(webAddress('http://example.com'), 'http://example.com/');
  assert.equal(webAddress('localhost:3000/x'), 'http://localhost:3000/x');
  assert.equal(webAddress('127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.equal(webAddress('about:blank'), 'about:blank');
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'chrome://settings', 'data:text/html,x', 'view-source:https://example.com', '', 'frobnicate'])
    assert.throws(() => webAddress(bad), undefined, bad);
});

test('open takes a file Chrome shows, by its path, and no other', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cp-file-')));
  try {
    fs.writeFileSync(path.join(dir, 'My Doc.pdf'), '%PDF-1.4');
    fs.writeFileSync(path.join(dir, 'id_rsa'), 'key');
    fs.symlinkSync(path.join(dir, 'id_rsa'), path.join(dir, 'key.pdf'));
    const want = 'file://' + dir + '/My%20Doc.pdf';
    assert.equal(webAddress(path.join(dir, 'My Doc.pdf')), want);
    assert.equal(webAddress('./My Doc.pdf', dir), want);
    assert.equal(webAddress(want), want);
    for (const bad of [path.join(dir, 'id_rsa'), path.join(dir, 'key.pdf'), path.join(dir, 'gone.pdf'), dir, 'file://elsewhere/x.pdf'])
      assert.throws(() => webAddress(bad), undefined, bad);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('keys by their names, with modifiers', () => {
  assert.deepEqual(keyEvent('Enter'), { type: 'key', name: 'Enter', shift: false, alt: false, ctrl: false, meta: false });
  assert.equal(keyEvent('esc').name, 'Escape');
  assert.equal(keyEvent('down').name, 'ArrowDown');
  const k = keyEvent('ctrl+shift+a');
  assert.ok(k.ctrl && k.shift && k.name === 'a');
  assert.equal(keyEvent('ctrl++').name, '+');
  assert.throws(() => keyEvent('hyper+a'), /not a key/);
});

test('a pane that chrome-pane opened knows where it is without asking Herdr', () => {
  // The core that starts a pane may have no hc on its PATH: the place comes with the pane.
  assert.deepEqual(whereAmI({ HC_TERMINAL_ID: 't9', CHROME_PANE_SPACE: 'sp1', CHROME_PANE_TAB: 'tb2', PATH: '/nowhere' }), { space: 'sp1', tab: 'tb2', terminal: 't9' });
  assert.throws(() => whereAmI({}), /not a Herdr terminal/);
});

test('selectTab picks active/frontmost tab, exact id, unique substring, and reports ambiguity clearly', () => {
  const tabs = [
    { targetId: 'tab-1', title: 'Inbox - Mail', url: 'https://mail.example.com/', active: true, focusedWindow: false },
    { targetId: 'tab-2', title: 'PR #42 - GitHub', url: 'https://github.com/org/repo/pull/42', active: true, focusedWindow: true },
    { targetId: 'tab-3', title: 'Issues - GitHub', url: 'https://github.com/org/repo/issues', active: false, focusedWindow: true },
  ];
  assert.equal(selectTab(tabs, '', true).targetId, 'tab-2');
  assert.equal(selectTab(tabs, 'tab-1').targetId, 'tab-1');
  assert.equal(selectTab(tabs, 'PR #42').targetId, 'tab-2');
  assert.throws(() => selectTab(tabs, 'github'), /2 open Chrome tabs match/);
  assert.throws(() => selectTab(tabs, 'nonexistent'), /no open Chrome tab matches/);
});

test('listPanes isolates named sessions', () => {
  const prevState = process.env.CHROME_PANE_STATE;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-sess-'));
  process.env.CHROME_PANE_STATE = tmp;
  try {
    registerPane('tab-a', { session: 'alpha' });
    // Register with our own pid (node test runner), so listPanes keeps it if pid is ours.
    const dir = path.join(tmp, 'panes');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, `${process.pid}.json`), 'utf8'));
    assert.equal(saved.session, 'alpha');
    assert.equal(listPanes({ session: 'beta' }).length, 0);
  } finally {
    unregisterPane();
    if (prevState === undefined) delete process.env.CHROME_PANE_STATE;
    else process.env.CHROME_PANE_STATE = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
