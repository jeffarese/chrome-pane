// Chrome's logo without the tile macOS puts it on. The app's icon is the round logo on a white
// rounded square, which shows as a white box beside other programs' plain marks: this keeps the
// circle alone, on nothing, cropped to it.
import { decodePng, encodePng } from '../src/png.mjs';

/** The round logo of an RGBA PNG icon (Buffer), as a PNG; null when there is no circle to find. */
export function logoOnly(png) {
  const img = decodePng(png);
  if (!img || img.bpp !== 4 || img.w !== img.h) return null;
  const { w, stride, lead, data } = img;
  const c = (w - 1) / 2;
  const at = (x, y) => y * stride + lead + x * 4;
  // The logo's edge: along the middle row, the first solid pixel with color (the tile is white
  // or grey).
  const row = Math.floor(w / 2);
  let edge = -1;
  for (let x = 0; x < w / 2; x++) {
    const i = at(x, row);
    const [r, g, b, a] = data.subarray(i, i + 4);
    if (a > 200 && Math.max(r, g, b) - Math.min(r, g, b) > 60) { edge = x; break; }
  }
  if (edge < 0) return null;
  // Half a pixel in: the edge itself is blended with the tile.
  const radius = c - edge - 0.5;
  for (let y = 0; y < w; y++) {
    for (let x = 0; x < w; x++) {
      const cover = Math.min(1, Math.max(0, radius - Math.hypot(x - c, y - c) + 0.5));
      if (cover < 1) data[at(x, y) + 3] = Math.round(data[at(x, y) + 3] * cover);
    }
  }
  const from = Math.max(0, Math.floor(c - radius)), size = Math.min(w - from, Math.ceil(2 * radius) + 1);
  return encodePng(img, from, from, size, size);
}
