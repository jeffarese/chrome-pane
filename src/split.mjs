// Several tabs in one pane: where each goes, and the line over it that says which one it is.
//
// Pure, like the bar (bar.mjs), and made of the same pieces: a line is painted and hit by them.
import { cut, fill, seg } from './bar.mjs';
import { oneLine, shortAddress, width } from './util.mjs';

/** The most tabs a pane shows at once: past that, each is too small to read. */
export const MOST = 6;
// The shape a page is easiest to use in, wide by high.
const SHAPE = 1.25;

/**
 * The places of `n` tabs in an area of cells, each { col0, row0, cols, rows } with its title's
 * row on top: as many columns as give them the shape nearest a page's. Two columns are a cell
 * apart. A last row with fewer tabs is as wide as the others.
 */
export function layout(n, area, cellW, cellH) {
  if (n <= 0) return [];
  let best = null;
  for (let across = 1; across <= n; across++) {
    const down = Math.ceil(n / across);
    const w = ((area.cols - (across - 1)) / across) * cellW, h = (area.rows / down - 1) * cellH;
    if (across > 1 && (w < 16 * cellW || h <= 0)) continue;
    // How far from that shape, counting a row that is not full as a little worse.
    const off = Math.abs(Math.log(Math.max(w, 1) / Math.max(h, 1) / SHAPE)) + (n % across ? 0.15 : 0);
    if (!best || off < best.off) best = { off, across, down };
  }
  const boxes = [];
  for (let r = 0, i = 0; r < best.down; r++) {
    const inRow = Math.min(best.across, n - i);
    const top = Math.round((area.rows * r) / best.down), bottom = Math.round((area.rows * (r + 1)) / best.down);
    const room = area.cols - (inRow - 1);
    for (let c = 0; c < inRow; c++, i++) {
      const from = Math.round((room * c) / inRow) + c, to = Math.round((room * (c + 1)) / inRow) + c;
      boxes.push({ col0: area.col0 + from, row0: area.row0 + top, cols: to - from, rows: bottom - top });
    }
  }
  return boxes;
}

const site = (url) => { try { return new URL(url).host.replace(/^www\./, ''); } catch { return ''; } };
const nameOf = (s) => oneLine(s.title || shortAddress(s.url) || 'New tab');

/**
 * The line over a tab, in pieces that add up to `cols` cells. `s`: { n, title, url, here, need:
 * { kind, text } | null, unseen, news, agent, loading, many, zoom } — `here`: it has the
 * keyboard; `many`: the pane has other tabs, which this one may be shown without.
 */
export function titleParts(s, cols) {
  if (cols <= 0) return [];
  const calls = s.need && s.unseen, base = calls ? 'alert' : s.here ? 'lit' : 'bar', faint = calls ? 'alert' : s.here ? 'lit' : 'hint';
  const right = [];
  if (s.need?.kind === 'ask') right.push(seg(' Done ', 'btn2', 'need-done'), seg(' ', base));
  if (s.need?.kind === 'crash') right.push(seg(' Reload ', 'btn2', 'reload'), seg(' ', base));
  if (s.many) right.push(seg(' ⤢ ', faint, 'zoom'), seg(' × ', faint, 'leave'));
  const w = right.reduce((n, p) => n + width(p.text), 0);
  const buttons = cols - w >= 8 ? right : [];
  const room = cols - (buttons.length ? w : 0);
  const mid = [seg(s.many ? ` ${s.n} ` : ' ', faint, 'focus')];
  if (s.need) mid.push(seg(`! ${oneLine(s.need.text)}`, base, 'focus'));
  else if (s.agent) mid.push(seg(`● Agent: ${s.agent}`, base, 'focus'));
  else mid.push(seg(`${s.loading ? '◌ ' : ''}${s.news ? '• ' : ''}${nameOf(s)}`, base, 'focus'));
  const about = s.need || s.agent ? nameOf(s) : site(s.url);
  if (about && room - mid.reduce((n, p) => n + width(p.text), 0) >= 12) mid.push(seg(`  ·  ${about}`, faint, 'focus'));
  return [...fill(mid, room, base).map((p) => ({ ...p, act: 'focus' })), ...buttons];
}

/** The one line over a pane that shows one of its tabs large: all of them, to pick from. */
export function stripParts(list, cols) {
  if (cols <= 0) return [];
  const grid = seg(' ⤢ all ', 'hint', 'zoom');
  const room = cols - width(grid.text), each = Math.max(6, Math.floor(room / Math.max(1, list.length)));
  const out = [];
  let left = room;
  list.forEach((s, i) => {
    if (left < 6) return;
    const calls = s.need && s.unseen, mine = Math.min(left, each, 40);
    const text = cut(` ${s.n} ${calls ? '! ' : s.agent ? '● ' : s.news ? '• ' : ''}${nameOf(s)} `, mine);
    out.push(seg(text + ' '.repeat(mine - width(text)), calls ? 'alert' : s.here ? 'lit' : 'bar', `focus ${i}`));
    left -= mine;
  });
  return fill([...out, seg(' '.repeat(Math.max(0, left)), 'bar'), grid], cols, 'bar');
}
