import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePng, encodePng } from '../src/png.mjs';
import { logoOnly } from '../herdr/logo.mjs';

// A 40×40 white tile with a red disc of radius 12 in the middle.
function tile() {
  const w = 40, stride = 1 + w * 4, data = Buffer.alloc(stride * w);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const i = y * stride + 1 + x * 4, disc = Math.hypot(x - 19.5, y - 19.5) <= 12;
    data.set(disc ? [220, 40, 40, 255] : [255, 255, 255, 255], i);
  }
  return encodePng({ w, h: w, bpp: 4, color: 6, stride, lead: 1, data }, 0, 0, w, w);
}

test('the logo keeps its circle and drops the white tile around it', () => {
  const out = decodePng(logoOnly(tile()));
  assert.ok(out.w < 30 && out.w === out.h);
  const px = (x, y) => [...out.data.subarray(y * out.stride + out.lead + x * 4, y * out.stride + out.lead + 4 + x * 4)];
  assert.equal(px(0, 0)[3], 0);
  const mid = Math.floor(out.w / 2);
  assert.deepEqual(px(mid, mid), [220, 40, 40, 255]);
  // No pixel left that is white and visible.
  for (let y = 0; y < out.h; y++) for (let x = 0; x < out.w; x++) {
    const [r, g, b, a] = px(x, y);
    assert.ok(!(r > 240 && g > 240 && b > 240 && a > 40), `white at ${x},${y}`);
  }
});

test('an icon with no colored circle is left to the caller', () => {
  const w = 8, stride = 1 + w * 4, data = Buffer.alloc(stride * w, 255);
  for (let y = 0; y < w; y++) data[y * stride] = 0;
  assert.equal(logoOnly(encodePng({ w, h: w, bpp: 4, color: 6, stride, lead: 1, data }, 0, 0, w, w)), null);
});
