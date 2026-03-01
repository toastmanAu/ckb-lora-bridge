// test_bridge.js — unit tests for protocol.js + bridge logic
// No serial port, no CKB node needed.
// Run: node test/test_bridge.js

'use strict';

const proto = require('../protocol.js');
const { PKT } = proto;

let pass = 0, fail = 0;
function check(cond, name) {
  if (cond) { console.log(`  PASS: ${name}`); pass++; }
  else       { console.log(`  FAIL: ${name}`); fail++; }
}

// ── [1] Encode / Decode round-trip ────────────────────────────────────────────
console.log('\n[1] encode/decode round-trip');
{
  const pay = Buffer.from('hello');
  const buf = proto.encode(PKT.PING, 42, pay);
  check(buf[0] === PKT.PING, 'type byte correct');
  check(buf[1] === 42, 'seq byte correct');
  check(buf.readUInt16LE(2) === pay.length, 'len field correct');
  check(buf.slice(4).toString() === 'hello', 'payload correct');

  const pkt = proto.decode(buf);
  check(pkt !== null, 'decode returns non-null');
  check(pkt.type === PKT.PING, 'decoded type');
  check(pkt.seq === 42, 'decoded seq');
  check(pkt.payload.toString() === 'hello', 'decoded payload');
  check(pkt._consumed === buf.length, 'consumed full buffer');
}

// ── [2] Decode: partial buffer returns null ───────────────────────────────────
console.log('\n[2] partial buffer handling');
{
  const buf = proto.encode(PKT.PING, 1, Buffer.from('data'));
  check(proto.decode(buf.slice(0, 3)) === null, 'too short → null');
  check(proto.decode(buf.slice(0, 5)) === null, 'partial payload → null');
  check(proto.decode(buf) !== null, 'full buffer → ok');
}

// ── [3] ACK / NACK / PONG helpers ────────────────────────────────────────────
console.log('\n[3] ACK/NACK/PONG helpers');
{
  const a = proto.ack(7);
  check(proto.decode(a).type === PKT.ACK, 'ack type');
  check(proto.decode(a).seq === 7, 'ack seq');

  const n = proto.nack(8);
  check(proto.decode(n).type === PKT.NACK, 'nack type');

  const p = proto.pong(9);
  check(proto.decode(p).type === PKT.PONG, 'pong type');
  check(proto.decode(p).seq === 9, 'pong seq');
}

// ── [4] Fragment request — small (1 fragment) ─────────────────────────────────
console.log('\n[4] fragmentRequest — single fragment');
{
  const body = Buffer.from('{"method":"get_tip","params":[]}');
  const frags = proto.fragmentRequest(1, body);
  check(frags.length === 1, '1 fragment for small body');

  const pkt = proto.decode(frags[0]);
  check(pkt.type === PKT.RPC_REQUEST, 'type = RPC_REQUEST');
  check(pkt.seq === 1, 'seq correct');
  check(pkt.payload[0] === 1, 'frag_total = 1');
  check(pkt.payload[1] === 0, 'frag_idx = 0');
  check(pkt.payload.slice(2).toString() === body.toString(), 'payload data intact');
}

// ── [5] Fragment request — large (multiple fragments) ─────────────────────────
console.log('\n[5] fragmentRequest — multi fragment');
{
  // Build body > FRAG_MAX (238 bytes)
  const big = Buffer.alloc(600, 0x41); // 600 × 'A'
  const frags = proto.fragmentRequest(2, big);
  const expected = Math.ceil(600 / proto.FRAG_MAX);
  check(frags.length === expected, `${expected} fragments for 600B body`);
  check(proto.decode(frags[0]).payload[0] === expected, 'frag_total correct in frag 0');
  check(proto.decode(frags[1]).payload[1] === 1, 'frag_idx=1 in second fragment');

  // Last fragment
  const last = proto.decode(frags[frags.length - 1]);
  check(last.payload[1] === expected - 1, 'last frag has correct idx');
}

// ── [6] fragmentResponse ──────────────────────────────────────────────────────
console.log('\n[6] fragmentResponse');
{
  const json = JSON.stringify({ result: 'x'.repeat(500) });
  const frags = proto.fragmentResponse(3, Buffer.from(json));
  check(frags.length > 1, 'large response fragmented');
  for (const f of frags) {
    const pkt = proto.decode(f);
    check(pkt.type === PKT.RPC_RESPONSE, 'all frags type=RPC_RESPONSE');
  }
}

// ── [7] Reassemble ────────────────────────────────────────────────────────────
console.log('\n[7] reassemble');
{
  const original = Buffer.from('ABCDEFGHIJ');
  const frags = proto.fragmentRequest(4, original);
  // Extract fragment structs
  const fragStructs = frags.map(f => {
    const pkt = proto.decode(f);
    return { total: pkt.payload[0], idx: pkt.payload[1], data: pkt.payload.slice(2) };
  });
  const reassembled = proto.reassemble(fragStructs);
  check(reassembled !== null, 'reassemble returns non-null');
  check(reassembled.toString() === original.toString(), 'reassembled matches original');
}

// ── [8] Reassemble — out-of-order ─────────────────────────────────────────────
console.log('\n[8] reassemble — out of order');
{
  const part0 = { total: 2, idx: 0, data: Buffer.from('HELLO') };
  const part1 = { total: 2, idx: 1, data: Buffer.from('WORLD') };
  const result = proto.reassemble([part1, part0]); // reversed
  check(result !== null, 'reassemble handles out-of-order');
  check(result.toString() === 'HELLOWORLD', 'correct order after reassembly');
}

// ── [9] Reassemble — incomplete returns null ──────────────────────────────────
console.log('\n[9] reassemble — incomplete');
{
  const part0 = { total: 3, idx: 0, data: Buffer.from('A') };
  const part1 = { total: 3, idx: 1, data: Buffer.from('B') };
  // Missing frag 2
  const result = proto.reassemble([part0, part1]);
  check(result === null, 'incomplete fragments → null');
}

// ── [10] Full pipeline simulation ─────────────────────────────────────────────
console.log('\n[10] Full pipeline: request → fragment → reassemble → response → fragment → reassemble');
{
  // Simulate ESP32 side: fragment a request
  const reqBody = Buffer.from('{"method":"get_tip_header","params":[]}');
  const reqFrags = proto.fragmentRequest(5, reqBody);

  // Simulate bridge receiving fragments and reassembling
  const rxStructs = reqFrags.map(f => {
    const pkt = proto.decode(f);
    return { total: pkt.payload[0], idx: pkt.payload[1], data: pkt.payload.slice(2) };
  });
  const rxBody = proto.reassemble(rxStructs);
  check(rxBody.toString() === reqBody.toString(), 'bridge reassembles request correctly');

  const parsed = JSON.parse(rxBody.toString());
  check(parsed.method === 'get_tip_header', 'method parsed correctly');

  // Simulate bridge sending response
  const respJson = JSON.stringify({ id: 1, result: { block_number: '0x11E1234' } });
  const respFrags = proto.fragmentResponse(5, Buffer.from(respJson));

  // Simulate ESP32 receiving response
  const rxRespStructs = respFrags.map(f => {
    const pkt = proto.decode(f);
    return { total: pkt.payload[0], idx: pkt.payload[1], data: pkt.payload.slice(2) };
  });
  const rxResp = proto.reassemble(rxRespStructs);
  check(rxResp !== null, 'ESP32 reassembles response');
  const parsedResp = JSON.parse(rxResp.toString());
  check(parsedResp.result.block_number === '0x11E1234', 'block_number survives full pipeline');

  console.log(`  INFO: ${reqFrags.length} req frags → ${respFrags.length} resp frags`);
}

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\n========================================`);
console.log(`  Results: ${pass} passed, ${fail} failed`);
console.log(`========================================`);
process.exit(fail > 0 ? 1 : 0);
