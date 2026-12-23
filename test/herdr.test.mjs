// The Herdr pane header's controls and its list of tabs, drawn with stand-ins for the app's own
// modules: every state the viewer can say must be drawn, those of an older viewer too.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cph-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const STAND_IN = `
const el = (kind, arg) => { const e = { kind, arg, kids: [], on: {}, tips: [], back: undefined };
  const p = new Proxy(e, { get(t, k) {
    if (k in t || typeof k === 'symbol' || k === 'then') return t[k];
    if (k === 'child') return (c) => { t.kids.push(c); return p; };
    if (k === 'children') return (c) => { t.kids.push(...c); return p; };
    if (k === 'when') return (yes, f) => { if (yes) f(p); return p; };
    if (k === 'hover') return (f) => { f(el('style')); return p; };
    if (k === 'tooltip') return (s) => { t.tips.push(s); return p; };
    if (k === 'id') return (s) => { t.name = s; return p; };
    if (/^on_/.test(k)) return (a, f) => { t.on[k] = f ?? a; return p; };
    return (v) => { if (k === 'bg') t.back = v; return p; };
  } });
  return p; };
const div = () => el('div'), svg = (s) => el('svg', s), h_flex = div, v_flex = div;
class View {}
const InputState = { new: () => ({ on() {}, focus() {}, blur() {}, value: () => '', set_value() {}, set_selected_range() {} }) }, Input = { new: () => el('input') }, ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
const calls = globalThis.herdrCalls = [];
const exec = async (cmd, args) => { calls.push(args); return { code: 0, stdout: '[]' }; }, run = () => {}, checking = () => false, openOverlay = (o) => calls.push(o), closeOverlay = () => {}, readTextFile = async () => '{}', appHome = () => '/x';
const theme = () => new Proxy({}, { get: (_, k) => \`<\${String(k)}>\` });
const props = () => globalThis.herdrProps;
`;
/** A mod's file with the app's modules stood in for. */
async function load(file) {
  const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8').replace(/^import .*$/gm, '');
  const at = path.join(dir, path.basename(file, '.js') + '.mjs');
  fs.writeFileSync(at, STAND_IN + source);
  return import(pathToFileURL(at).href);
}
const cx = { timer: { every() {}, after() {} }, spawn: (f) => f(cx), notify() {}, focus_handle: () => ({}), stop_propagation() {} };
const all = (e, out = []) => { if (e && typeof e === 'object') { out.push(e); e.kids?.forEach((k) => all(k, out)); } return out; };
const words = (e) => (typeof e === 'string' ? e : (e?.kids ?? []).map(words).join(' '));
const state = (o) => ({ v: 1, cli: ['node', 'main'], pid: 1, native: true, focus: 0, pick: 0, tab: 'T1', mode: 'page', url: 'https://a.example/x', title: 'A', tabs: 7, ...o });
const NEW = { needs: 0, news: 0 };

test('the header draws every state, and its tabs button says when a tab needs someone', async () => {
  const { ChromeBar } = await load('../herdr/mod/chrome-bar.js');
  const bar = new ChromeBar('chrome-pane', cx), theme = new Proxy({}, { get: (_, k) => `<${String(k)}>` });
  const draw = (o) => {
    bar.see({ address: 't1', labels: { 'chrome-pane.bar': JSON.stringify(state(o)) }, foreground: { pid: 1 } });
    return bar.render(theme, { pane: 'p1' }, cx);
  };
  const button = (o) => all(draw(o)).find((e) => e.name === 'cp-tabs-p1');
  for (const o of [{}, { mode: 'tabs' }, { dialog: { type: 'alert', message: 'Hi' } }, { resend: true }, { hidden: true }, { notice: 'x' }, { agent: 'click e1' }, { loading: true }]) draw(o);
  assert.equal(button({}).back, undefined, 'an older viewer says nothing of it');
  assert.equal(button(NEW).back, undefined);
  assert.equal(button({ needs: 1, news: 3 }).back, '<blocked>2b');
  assert.match(button({ needs: 1 }).tips.join(), /one needs you/);
  assert.match(button({ needs: 2 }).tips.join(), /2 need you/);
  assert.match(button({ needs: 0, news: 3 }).tips.join(), /something new/);
  const need = { kind: 'ask', text: 'Sign in', seen: false };
  assert.match(words(draw({ ...NEW, need })), /Done.*Sign in/);
  assert.match(words(draw({ ...NEW, need: { kind: 'crash', text: 'This page crashed', seen: false } })), /Reload.*crashed/);
  assert.doesNotMatch(words(draw({ ...NEW, need, screens: [] })), /Sign in/, 'of several tabs each says its own');
  await new Promise((r) => setTimeout(r, 10));
  // What the header can show is told in words the viewer that runs knows.
  globalThis.herdrCalls.length = 0;
  bar.popup = true;
  draw({}); bar.claim(); draw(NEW); bar.claim();
  assert.deepEqual([...new Set(globalThis.herdrCalls.map((c) => c.at(-1)))], ['on tabs', 'on tabs needs']);
  draw({ ...NEW, screens: [{ id: 'T1', here: true, needs: false }, { id: 'T2', here: false, needs: true }] });
  globalThis.herdrCalls.length = 0;
  bar.popup = true;
  bar.tabs();
  const { props } = globalThis.herdrCalls.at(-1);
  assert.deepEqual([props.beside, props.screens.length, props.terminal], [true, 2, 't1']);
  draw({});
  bar.tabs();
  assert.equal(globalThis.herdrCalls.at(-1).props.beside, false);
});

test('the list of tabs marks those the pane shows, and shows one beside them or takes it out', async () => {
  const { default: ChromeTabs } = await load('../herdr/tabs/main.js');
  const draw = (props) => {
    globalThis.herdrProps = { cli: ['node', 'main'], on: null, terminal: 't1', tab: 'T1', ...props };
    const list = new ChromeTabs();
    list.init({}, cx);
    list.tabs = ['T1', 'T2', 'T3'].map((id) => ({ id, title: `Page ${id}`, url: 'https://a.example/' }));
    const rows = list.rows();
    return { list, rows, text: (i) => words(list.row({}, rows[i], true)), has: (i, id) => all(list.row({}, rows[i], true)).some((e) => e.name === id) };
  };
  const split = draw({ beside: true, screens: [{ id: 'T1', here: true, needs: false }, { id: 'T2', here: false, needs: true }] });
  split.list.render();
  assert.match(split.text(0), /In this pane/);
  assert.match(split.text(1), /Needs you/);
  assert.doesNotMatch(split.text(2), /pane|Needs/);
  const calls = globalThis.herdrCalls;
  split.list.beside(split.rows[2]);
  assert.deepEqual(calls.at(-1).slice(-2), ['beside', 'T3']);
  split.list.beside(split.rows[1]);
  assert.deepEqual(calls.at(-1).slice(-2), ['leave', 'T2']);
  // The one tab of a pane is not taken out of it; and an older viewer shows one only.
  const one = draw({ beside: true, screens: null });
  assert.deepEqual([one.has(0, 'ct-beside-T1'), one.has(1, 'ct-beside-T2')], [false, true]);
  const older = draw({});
  const n = calls.length;
  older.list.beside(older.rows[1]);
  assert.deepEqual([older.has(1, 'ct-beside-T2'), calls.length], [false, n]);
  assert.match(older.text(0), /In this pane/);
});
