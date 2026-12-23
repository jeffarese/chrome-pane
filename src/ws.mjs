// Minimal RFC 6455 WebSocket client for talking to Chrome's local DevTools server.
//
// Node's built-in WebSocket (undici) unconditionally offers `permessage-deflate` and rejects any
// compressed reply that inflates past 4 MB, closing the connection with 1006. Heavy pages (like
// Google Cloud Console) routinely exceed 4 MB in a single CDP reply (Accessibility.getFullAXTree,
// Retina PNG screencast frames). Speaking plain uncompressed RFC 6455 over loopback avoids both
// the 4 MB wall and unnecessary zlib work.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode, payload) {
  const len = payload.length;
  const hdrLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = Buffer.allocUnsafe(hdrLen + 4 + len);
  out[0] = 0x80 | opcode;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len < 65536) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = crypto.randomBytes(4);
  mask.copy(out, hdrLen);
  const body = hdrLen + 4;
  for (let i = 0; i < len; i++) out[body + i] = payload[i] ^ mask[i & 3];
  return out;
}

class ChunkReader {
  constructor() {
    this.chunks = [];
    this.head = 0;
    this.length = 0;
  }

  push(buf) {
    if (!buf || buf.length === 0) return;
    this.chunks.push(buf);
    this.length += buf.length;
  }

  /** Reads byte at logical offset `idx` without consuming. */
  at(idx) {
    let i = idx + this.head;
    for (let c = 0; c < this.chunks.length; c++) {
      const ch = this.chunks[c];
      if (i < ch.length) return ch[i];
      i -= ch.length;
    }
    return 0;
  }

  /** Consumes and returns exactly `n` bytes as a single Buffer. */
  take(n) {
    if (n === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    const avail = first.length - this.head;
    if (n < avail) {
      const out = first.subarray(this.head, this.head + n);
      this.head += n;
      this.length -= n;
      return out;
    }
    if (n === avail) {
      const out = this.head === 0 ? first : first.subarray(this.head);
      this.chunks.shift();
      this.head = 0;
      this.length -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let pos = 0;
    while (pos < n) {
      const cur = this.chunks[0];
      const rem = cur.length - this.head;
      const copy = Math.min(rem, n - pos);
      cur.copy(out, pos, this.head, this.head + copy);
      pos += copy;
      this.length -= copy;
      if (copy === rem) {
        this.chunks.shift();
        this.head = 0;
      } else {
        this.head += copy;
      }
    }
    return out;
  }
}

/**
 * Events: `open`, `message` (string | Buffer), `error` (Error), `close` ({ code, reason, wasClean }).
 * `bytes`: a text message comes as a Buffer too, for a reader that only passes most of them on.
 */
export class WsClient extends EventEmitter {
  constructor(url, { bytes = false } = {}) {
    super();
    this.url = url;
    this.bytes = bytes;
    this.state = 'connecting'; // connecting | open | closing | closed
    this.socket = null;
    this.req = null;
    this.reader = new ChunkReader();
    this.fragOpcode = 0;
    this.fragChunks = [];
    this.sentClose = false;
    this.receivedClose = false;
    this.closeCode = 1006;
    this.closeReason = '';

    const u = new URL(url);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
      throw new Error(`unsupported WebSocket protocol: ${u.protocol}`);
    }
    const secure = u.protocol === 'wss:';
    const key = crypto.randomBytes(16).toString('base64');
    const expected = crypto.createHash('sha1').update(key + GUID).digest('base64');

    const req = (secure ? https : http).request({
      hostname: u.hostname,
      port: u.port || (secure ? 443 : 80),
      path: `${u.pathname || '/'}${u.search || ''}`,
      method: 'GET',
      agent: false,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });
    this.req = req;
    req.setTimeout(0);

    req.on('upgrade', (res, socket, head) => {
      this.req = null;
      if (this.state !== 'connecting') { socket.destroy(); return; }
      const accept = res.headers['sec-websocket-accept'];
      if (accept !== expected) {
        socket.destroy();
        this.#fail(new Error('invalid Sec-WebSocket-Accept header'));
        return;
      }
      this.socket = socket;
      socket.setNoDelay(true);
      socket.setTimeout(0);
      this.state = 'open';

      socket.on('data', (chunk) => this.#onData(chunk));
      socket.on('error', (err) => {
        if (this.state !== 'closed') this.emit('error', err);
      });
      socket.on('close', () => this.#finish());

      this.emit('open');
      if (head && head.length) this.#onData(head);
    });

    req.on('response', (res) => {
      this.req = null;
      res.resume();
      this.#fail(new Error(`WebSocket upgrade rejected with HTTP ${res.statusCode}`));
    });

    req.on('error', (err) => {
      this.req = null;
      this.#fail(err);
    });

    req.end();
  }

  send(data) {
    if (this.state !== 'open' || !this.socket || this.socket.destroyed) return;
    const isBuf = Buffer.isBuffer(data);
    const payload = isBuf ? data : Buffer.from(String(data), 'utf8');
    this.socket.write(frame(isBuf ? 0x2 : 0x1, payload));
  }

  close(code = 1000, reason = '') {
    if (this.state === 'closed') return;
    if (this.state === 'connecting') {
      this.state = 'closing';
      const req = this.req;
      this.req = null;
      try { req?.destroy(); } catch {}
      this.#finish();
      return;
    }
    this.state = 'closing';
    if (!this.sentClose && this.socket && !this.socket.destroyed) {
      this.sentClose = true;
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.write(frame(0x8, payload));
      this.socket.end();
    }
  }

  #fail(err) {
    if (this.state === 'closed') return;
    this.emit('error', err);
    this.#finish();
  }

  #finish() {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.socket = null;
    this.fragChunks = [];
    const wasClean = this.receivedClose && this.sentClose;
    this.emit('close', {
      code: this.receivedClose ? this.closeCode : 1006,
      reason: this.receivedClose ? this.closeReason : '',
      wasClean,
    });
  }

  #protocolError(code, msg) {
    if (this.state === 'closed') return;
    this.emit('error', new Error(msg));
    if (this.socket && !this.socket.destroyed) {
      if (!this.sentClose) {
        this.sentClose = true;
        const p = Buffer.allocUnsafe(2);
        p.writeUInt16BE(code, 0);
        try { this.socket.write(frame(0x8, p)); } catch {}
      }
      this.socket.destroy();
    }
  }

  #onData(chunk) {
    this.reader.push(chunk);
    while (this.state === 'open' || this.state === 'closing') {
      if (this.reader.length < 2) return;
      const b0 = this.reader.at(0);
      const b1 = this.reader.at(1);
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let hdrLen = 2;

      if (rsv !== 0) { this.#protocolError(1002, 'unexpected RSV bits'); return; }

      if (len === 126) {
        hdrLen = 4;
        if (this.reader.length < hdrLen) return;
        len = (this.reader.at(2) << 8) | this.reader.at(3);
      } else if (len === 127) {
        hdrLen = 10;
        if (this.reader.length < hdrLen) return;
        const hi = (this.reader.at(2) * 0x1000000) + ((this.reader.at(3) << 16) | (this.reader.at(4) << 8) | this.reader.at(5));
        const lo = (this.reader.at(6) * 0x1000000) + ((this.reader.at(7) << 16) | (this.reader.at(8) << 8) | this.reader.at(9));
        len = hi * 0x100000000 + lo;
      }

      const maskLen = masked ? 4 : 0;
      if (this.reader.length < hdrLen + maskLen + len) return;

      this.reader.take(hdrLen);
      const maskKey = masked ? this.reader.take(4) : null;
      let payload = this.reader.take(len);
      if (maskKey) {
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
        payload = unmasked;
      }

      if (opcode >= 0x8) {
        // Control frame (may interleave between data fragments).
        if (!fin || len > 125) { this.#protocolError(1002, 'invalid control frame'); return; }
        if (opcode === 0x8) {
          this.receivedClose = true;
          this.closeCode = len >= 2 ? payload.readUInt16BE(0) : 1005;
          this.closeReason = len > 2 ? payload.subarray(2).toString('utf8') : '';
          if (!this.sentClose && this.socket && !this.socket.destroyed) {
            this.sentClose = true;
            const reply = len >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0);
            this.socket.write(frame(0x8, reply));
            this.socket.end();
          }
          return;
        }
        if (opcode === 0x9) {
          if (this.socket && !this.socket.destroyed) this.socket.write(frame(0xa, payload));
          continue;
        }
        if (opcode === 0xa) continue; // pong
        this.#protocolError(1002, `unknown control opcode ${opcode}`);
        return;
      }

      if (opcode === 0x0) {
        if (!this.fragOpcode) { this.#protocolError(1002, 'unexpected continuation frame'); return; }
        this.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragChunks);
          const op = this.fragOpcode;
          this.fragOpcode = 0;
          this.fragChunks = [];
          this.emit('message', op === 0x1 && !this.bytes ? full.toString('utf8') : full);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragOpcode) { this.#protocolError(1002, 'overlapping fragmented message'); return; }
        if (fin) {
          this.emit('message', opcode === 0x1 && !this.bytes ? payload.toString('utf8') : payload);
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
        }
      } else {
        this.#protocolError(1002, `unknown data opcode ${opcode}`);
        return;
      }
    }
  }
}
