// Chrome Native Messaging framing: 4-byte little-endian length + UTF-8 JSON.
// Host -> Chrome frames must be <= 1,000,000 bytes; Chrome -> host up to 64 MB.

export const MAX_HOST_FRAME = 1_000_000;
export const MAX_INBOUND_FRAME = 64 * 1024 * 1024;
export const MAX_DELTA_CHARS = 200_000;

export function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  if (body.length > MAX_HOST_FRAME) {
    throw new RangeError(`frame too large: ${body.length} bytes`);
  }
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

// Inbound encoder (tests / simulated Chrome). No 1 MB cap.
export function encodeInbound(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

export class FrameDecoder {
  constructor(maxFrame = MAX_INBOUND_FRAME) {
    this.maxFrame = maxFrame;
    this.chunks = [];
    this.size = 0;
  }

  // Returns an array of decoded objects; throws on an oversized or invalid frame.
  push(chunk) {
    this.chunks.push(chunk);
    this.size += chunk.length;
    const out = [];
    for (;;) {
      if (this.size < 4) break;
      const buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
      this.chunks = [buf];
      const len = buf.readUInt32LE(0);
      if (len > this.maxFrame) throw new RangeError(`inbound frame too large: ${len}`);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len);
      const rest = buf.subarray(4 + len);
      this.chunks = rest.length ? [rest] : [];
      this.size = rest.length;
      out.push(JSON.parse(body.toString('utf8')));
    }
    return out;
  }
}

// Split text into pieces of at most `max` UTF-16 units without cutting a surrogate pair.
export function splitText(text, max = MAX_DELTA_CHARS) {
  if (text.length <= max) return [text];
  const parts = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + max, text.length);
    if (end < text.length) {
      const c = text.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end -= 1;
    }
    parts.push(text.slice(i, end));
    i = end;
  }
  return parts;
}

// Writes one frame to a stream. Only place that writes to the host stdout.
export function writeFrame(stream, obj) {
  return stream.write(encodeFrame(obj));
}
