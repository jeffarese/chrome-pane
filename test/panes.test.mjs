// What viewers and agents tell each other through files, in a state folder of this test's own.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpp-'));
process.env.CHROME_PANE_STATE = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { askNeed, doneNeed, isThere, lastNeed, listPanes, ownNote, readNeed, registerPane, stopWaiting, unregisterPane, writeNeed } = await import('../src/panes.mjs');

test('a pane is listed while its process runs, with the tabs it shows', () => {
  registerPane('T1', { tabs: [{ id: 'T1' }, { id: 'T2' }], owners: { t7: 'T2' } });
  const [p] = listPanes();
  assert.deepEqual([p.pid, p.targetId, p.tabs.length, p.owners.t7], [process.pid, 'T1', 2, 'T2']);
  unregisterPane();
  assert.deepEqual(listPanes(), []);
  assert.equal(isThere(process.pid), false);
});

test('a file left by a process that died is no pane, however fresh', () => {
  const file = path.join(dir, 'panes', '999999.json');
  fs.writeFileSync(file, JSON.stringify({ pid: 999999, targetId: 'T1', at: 1 }));
  assert.deepEqual(listPanes(), []);
  assert.equal(fs.existsSync(file), false);
});

test('nor is one whose pid went to some other program, once nobody touches it', () => {
  // This test's own process is alive, and is not chrome-pane.
  const file = path.join(dir, 'panes', `${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, targetId: 'T1', at: 1 }));
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file, old, old);
  assert.deepEqual(listPanes(), []);
});

test('what an agent asks of the person stays until it is taken back, an hour at most', () => {
  writeNeed('T1', 'Sign in');
  assert.equal(readNeed('T1').text, 'Sign in');
  assert.equal(writeNeed('T1', null), true);
  assert.equal(writeNeed('T1', null), false, 'there was none');
  assert.equal(readNeed('T1'), null);
  fs.writeFileSync(path.join(dir, 'agent', 'T1.need.json'), JSON.stringify({ text: 'Old', at: Date.now() - 3700000 }));
  assert.equal(readNeed('T1'), null);
});

test('a request is done when the person says so, not when it is old or taken back', () => {
  const { at } = askNeed('T5', 'Sign in', 90000);
  assert.equal(readNeed('T5').asked, true);
  assert.equal(askNeed('T5', 'Sign in', 90000).at, at, 'asked again, it is the same request');
  stopWaiting('T5');
  assert.equal(readNeed('T5').waits, 0);
  doneNeed('T5');
  assert.equal(readNeed('T5'), null);
  assert.ok(askNeed('T5', 'Sign in', 90000).doneAt, 'done while no command waited');
  assert.equal(askNeed('T5', 'Type the code', 90000).doneAt, undefined);
  writeNeed('T5', null);
  assert.equal(lastNeed('T5'), null);
  // Asked long ago, and waited for again: it does not run out meanwhile.
  fs.writeFileSync(path.join(dir, 'agent', 'T5.need.json'), JSON.stringify({ text: 'Pay', at: Date.now() - 3599000, asked: true, waits: 0 }));
  askNeed('T5', 'Pay', 600000);
  assert.ok(readNeed('T5', Date.now()).waits > Date.now() + 500000);
  // A field that was refused has nobody waiting: done is gone.
  writeNeed('T6', 'Type "Password" here');
  doneNeed('T6');
  assert.equal(lastNeed('T6'), null);
});

test('a viewer looks only at the notes that are for it', () => {
  const mine = ['T1.json', 'T1.ask.json', 'T2.need.json', 'pane-42.ask.json', 'pane-42.1700-9-0.act.json'];
  const others = ['T3.json', 'T1.before.json', 'T1.json.99.tmp', 'pane-42.bar.json', 'pane-42.bar.json.tmp', 'pane-421.ask.json', 'T11.json'];
  for (const name of mine) assert.equal(ownNote(name, ['T1', 'T2', undefined], 42), true, name);
  for (const name of others) assert.equal(ownNote(name, ['T1', 'T2', undefined], 42), false, name);
});

test('the commands that load their part of the program only when run find all of it', () => {
  const cli = fileURLToPath(new URL('../src/chrome-pane.mjs', import.meta.url));
  const env = { ...process.env, CHROME_PANE_STATE: dir, CHROME_PANE_USER_DATA_DIR: path.join(dir, 'no-profile') };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  const said = run('doctor', '--json');
  assert.ok(Array.isArray(JSON.parse(said.stdout).checks), said.stderr);
  assert.match(run('status').stdout, /not running/);
  assert.match(run('extension', 'path').stdout, /extension/);
  for (const cmd of ['bridge', 'tabs']) assert.match(run(cmd).stderr, /remote debugging/i);
});
