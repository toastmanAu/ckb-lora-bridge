// protocol.js — LoRa binary protocol codec (mirrors lora_transport.h)
//
// Wire format: [type:1][seq:1][len:2 LE][payload:len]
// Fragmentation payload: [frag_total:1][frag_idx:1][data...]

const PKT = {
  PING:         0x01,
  PONG:         0x02,
  RPC_REQUEST:  0x10,
  RPC_RESPONSE: 0x11,
  ACK:          0x20,
  NACK:         0x21,
};

const LORA_MAX_PAYLOAD = 240;
const FRAG_HDR = 2;
const FRAG_MAX = LORA_MAX_PAYLOAD - FRAG_HDR; // 238 bytes of data per fragment

// ── Encode a packet to a Buffer ───────────────────────────────────────────────
function encode(type, seq, payload) {
  const pay = payload || Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(4 + pay.length);
  buf[0] = type;
  buf[1] = seq & 0xFF;
  buf.writeUInt16LE(pay.length, 2);
  pay.copy(buf, 4);
  return buf;
}

// ── Decode a packet from a Buffer ─────────────────────────────────────────────
// Returns { type, seq, payload } or null if buffer is too short / malformed
function decode(buf) {
  if (buf.length < 4) return null;
  const type = buf[0];
  const seq  = buf[1];
  const len  = buf.readUInt16LE(2);
  if (buf.length < 4 + len) return null;
  return { type, seq, payload: buf.slice(4, 4 + len), _consumed: 4 + len };
}

// ── Fragment a Buffer into RPC_REQUEST packets ────────────────────────────────
function fragmentRequest(seq, data) {
  const chunks = [];
  for (let i = 0; i < data.length; i += FRAG_MAX)
    chunks.push(data.slice(i, i + FRAG_MAX));

  return chunks.map((chunk, idx) => {
    const pay = Buffer.allocUnsafe(FRAG_HDR + chunk.length);
    pay[0] = chunks.length;  // frag_total
    pay[1] = idx;             // frag_idx
    chunk.copy(pay, FRAG_HDR);
    return encode(PKT.RPC_REQUEST, seq, pay);
  });
}

// ── Fragment a Buffer into RPC_RESPONSE packets ───────────────────────────────
function fragmentResponse(seq, data) {
  const chunks = [];
  for (let i = 0; i < data.length; i += FRAG_MAX)
    chunks.push(data.slice(i, i + FRAG_MAX));

  return chunks.map((chunk, idx) => {
    const pay = Buffer.allocUnsafe(FRAG_HDR + chunk.length);
    pay[0] = chunks.length;
    pay[1] = idx;
    chunk.copy(pay, FRAG_HDR);
    return encode(PKT.RPC_RESPONSE, seq, pay);
  });
}

// ── Reassemble fragments into a Buffer ───────────────────────────────────────
// fragments: array of {total, idx, data}
// Returns Buffer or null if incomplete
function reassemble(fragments) {
  if (!fragments.length) return null;
  const total = fragments[0].total;
  if (fragments.length < total) return null;
  const sorted = fragments.slice().sort((a, b) => a.idx - b.idx);
  return Buffer.concat(sorted.map(f => f.data));
}

// ── ACK / NACK helpers ────────────────────────────────────────────────────────
const ack  = (seq) => encode(PKT.ACK,  seq);
const nack = (seq) => encode(PKT.NACK, seq);
const pong = (seq) => encode(PKT.PONG, seq);

module.exports = { PKT, LORA_MAX_PAYLOAD, FRAG_MAX, FRAG_HDR,
                   encode, decode, fragmentRequest, fragmentResponse,
                   reassemble, ack, nack, pong };
