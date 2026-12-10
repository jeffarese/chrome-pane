// Chrome Native Messaging wire framing (4-byte little-endian length prefix + UTF-8 JSON)
// with transparent chunking so messages larger than Chrome's 1 MB host->extension cap pass safely.
import { randomBytes } from 'node:crypto';

export const DEFAULT_CHUNK_SIZE = 512 * 1024;

export function encodeNativeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

export function encodeNativeMessages(obj, chunkSize = DEFAULT_CHUNK_SIZE) {
  const text = JSON.stringify(obj);
  if (Buffer.byteLength(text, 'utf8') <= chunkSize) {
    const payload = Buffer.from(text, 'utf8');
    const frame = Buffer.allocUnsafe(4 + payload.length);
    frame.writeUInt32LE(payload.length, 0);
    payload.copy(frame, 4);
    return [frame];
  }
  const id = randomBytes(6).toString('hex');
  // Split by UTF-16 code units safely below byte budget (ASCII/base64/JSON is mostly 1 byte/char,
  // use half chunkSize to guarantee even multibyte UTF-8 stays well under Chrome's 1 MB cap).
  const step = Math.max(1024, Math.floor(chunkSize / 2));
  const n = Math.ceil(text.length / step);
  const frames = [];
  for (let i = 0; i < n; i++) {
    frames.push(encodeNativeFrame({ __cp_chunk: id, i, n, data: text.slice(i * step, (i + 1) * step) }));
  }
  return frames;
}

export class NativeDecoder {
  constructor(onMessage, maxFrameBytes = 64 * 1024 * 1024) {
    this.onMessage = onMessage;
    this.maxFrameBytes = maxFrameBytes;
    this.buf = Buffer.alloc(0);
    this.chunks = new Map();
  }

  feed(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0);
      if (len > this.maxFrameBytes) {
        this.buf = Buffer.alloc(0);
        throw new Error(`Native Messaging frame too large (${len} bytes)`);
      }
      if (this.buf.length < 4 + len) return;
      const body = this.buf.subarray(4, 4 + len).toString('utf8');
      this.buf = this.buf.subarray(4 + len);
      let msg;
      try { msg = JSON.parse(body); } catch { continue; }
      if (msg && typeof msg === 'object' && msg.__cp_chunk) {
        let entry = this.chunks.get(msg.__cp_chunk);
        if (!entry) { entry = { parts: new Array(msg.n), got: 0 }; this.chunks.set(msg.__cp_chunk, entry); }
        if (entry.parts[msg.i] === undefined) { entry.parts[msg.i] = msg.data; entry.got++; }
        if (entry.got < msg.n) continue;
        this.chunks.delete(msg.__cp_chunk);
        try { msg = JSON.parse(entry.parts.join('')); } catch { continue; }
      }
      this.onMessage(msg);
    }
  }
}
