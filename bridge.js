#!/usr/bin/env node
// bridge.js — ckb-lora-bridge
//
// Listens on a LoRa radio (via serial/USB-UART), speaks the ckb-light-esp
// binary protocol, proxies JSON-RPC calls to a CKB full node.
//
// Usage:
//   node bridge.js
//   LORA_PORT=/dev/ttyUSB0 CKB_RPC=http://localhost:8114 node bridge.js
//
// For testing without hardware (loopback mode):
//   node bridge.js --mock

'use strict';

let cfg;
try { cfg = require('./config.local.js'); }
catch (_) { cfg = require('./config.js'); }

const proto = require('./protocol.js');
const rpc   = require('./rpc.js');
const { PKT } = proto;

// ── Logger ────────────────────────────────────────────────────────────────────
const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const logLevel = LEVELS[cfg.logLevel] ?? 1;
const log = {
  debug: (...a) => logLevel <= 0 && console.log('[debug]', ...a),
  info:  (...a) => logLevel <= 1 && console.log('[info] ', ...a),
  warn:  (...a) => logLevel <= 2 && console.warn('[warn] ', ...a),
  error: (...a) => logLevel <= 3 && console.error('[error]', ...a),
};

// ── Stats ──────────────────────────────────────────────────────────────────────
const stats = {
  pings: 0, rpcs: 0, rpcOk: 0, rpcErr: 0,
  bytesRx: 0, bytesTx: 0,
  started: Date.now(),
};

function printStats() {
  const upSec = Math.floor((Date.now() - stats.started) / 1000);
  log.info(`uptime=${upSec}s pings=${stats.pings} rpcs=${stats.rpcs}` +
           ` ok=${stats.rpcOk} err=${stats.rpcErr}` +
           ` rx=${stats.bytesRx}B tx=${stats.bytesTx}B`);
}
setInterval(printStats, 60_000);

// ── In-flight RPC request state ───────────────────────────────────────────────
// seq → { fragments: [], total: -1 }
const inFlight = new Map();

// ── Process a fully-received RPC request ─────────────────────────────────────
async function handleRpcRequest(seq, bodyBuf) {
  let parsed;
  try {
    parsed = JSON.parse(bodyBuf.toString('utf8'));
  } catch (e) {
    log.warn(`seq=${seq} bad JSON: ${e.message}`);
    return sendNack(seq);
  }

  const { method, params } = parsed;
  log.info(`seq=${seq} → ${method}`);

  // Method whitelist check
  if (cfg.allowedMethods && !cfg.allowedMethods.includes(method)) {
    log.warn(`seq=${seq} blocked method: ${method}`);
    return sendFragmentedResponse(seq, JSON.stringify({
      error: { code: -32601, message: 'Method not allowed' }
    }));
  }

  stats.rpcs++;
  let result;
  try {
    result = await rpc.call(cfg.ckbRpc, method, params, cfg.rpcTimeout);
    stats.rpcOk++;
  } catch (e) {
    stats.rpcErr++;
    log.warn(`seq=${seq} RPC error: ${e.message}`);
    result = { error: { code: -32000, message: e.message } };
  }

  const respJson = JSON.stringify(result);
  log.debug(`seq=${seq} response ${respJson.length}B`);
  await sendFragmentedResponse(seq, respJson);
}

// ── Send a fragmented response ────────────────────────────────────────────────
async function sendFragmentedResponse(seq, json) {
  const frags = proto.fragmentResponse(seq, Buffer.from(json, 'utf8'));
  for (let i = 0; i < frags.length; i++) {
    send(frags[i]);
    if (i < frags.length - 1) {
      // Wait for ACK before next fragment (mirror of ESP32 behaviour)
      await waitAck(seq, 3000).catch(() => {
        log.warn(`seq=${seq} no ACK for response frag ${i}`);
      });
    }
  }
}

// ── ACK wait helper ───────────────────────────────────────────────────────────
const ackWaiters = new Map(); // seq → { resolve, reject, timer }

function waitAck(seq, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ackWaiters.delete(seq);
      reject(new Error(`ACK timeout seq=${seq}`));
    }, timeoutMs);
    ackWaiters.set(seq, { resolve, reject, timer });
  });
}

function resolveAck(seq) {
  const w = ackWaiters.get(seq);
  if (w) { clearTimeout(w.timer); ackWaiters.delete(seq); w.resolve(); }
}

// ── Receive buffer & framing ──────────────────────────────────────────────────
let rxBuf = Buffer.alloc(0);

function onData(chunk) {
  stats.bytesRx += chunk.length;
  rxBuf = Buffer.concat([rxBuf, chunk]);

  while (rxBuf.length >= 4) {
    const pkt = proto.decode(rxBuf);
    if (!pkt) break; // wait for more data

    rxBuf = rxBuf.slice(pkt._consumed);
    dispatch(pkt);
  }
}

function dispatch(pkt) {
  log.debug(`rx type=0x${pkt.type.toString(16)} seq=${pkt.seq} len=${pkt.payload.length}`);

  switch (pkt.type) {

    case PKT.PING:
      stats.pings++;
      log.debug(`PING seq=${pkt.seq}`);
      send(proto.pong(pkt.seq));
      break;

    case PKT.ACK:
      resolveAck(pkt.seq);
      break;

    case PKT.NACK:
      log.warn(`NACK seq=${pkt.seq}`);
      break;

    case PKT.RPC_REQUEST: {
      if (pkt.payload.length < proto.FRAG_HDR) break;
      const fragTotal = pkt.payload[0];
      const fragIdx   = pkt.payload[1];
      const data      = pkt.payload.slice(proto.FRAG_HDR);

      if (!inFlight.has(pkt.seq)) {
        inFlight.set(pkt.seq, { fragments: [], total: fragTotal });
      }
      const state = inFlight.get(pkt.seq);
      state.fragments.push({ total: fragTotal, idx: fragIdx, data });

      // ACK each fragment except the last (last triggers execution)
      if (fragIdx < fragTotal - 1) {
        send(proto.ack(pkt.seq));
      } else {
        // All fragments received — reassemble and handle
        inFlight.delete(pkt.seq);
        const body = proto.reassemble(state.fragments);
        if (body) {
          handleRpcRequest(pkt.seq, body).catch(e => {
            log.error(`RPC handler error: ${e.message}`);
            sendNack(pkt.seq);
          });
        } else {
          log.warn(`seq=${pkt.seq} reassembly failed`);
          sendNack(pkt.seq);
        }
      }
      break;
    }

    default:
      log.debug(`unknown pkt type 0x${pkt.type.toString(16)}`);
  }
}

// ── Send helpers ──────────────────────────────────────────────────────────────
let _port = null; // set by transport init

function send(buf) {
  stats.bytesTx += buf.length;
  if (_port) {
    _port.write(buf);
  } else {
    log.debug(`[mock] TX ${buf.length}B: ${buf.toString('hex')}`);
  }
}

function sendNack(seq) {
  send(proto.nack(seq));
}

// ── Transport: real serial vs mock ───────────────────────────────────────────
const isMock = process.argv.includes('--mock');

async function startTransport() {
  if (isMock) {
    log.info('Mock mode — no serial port. Send raw packets via stdin (hex).');
    process.stdin.on('data', d => {
      const hex = d.toString().trim().replace(/\s+/g, '');
      if (hex) onData(Buffer.from(hex, 'hex'));
    });
    return;
  }

  let SerialPort;
  try {
    ({ SerialPort } = require('serialport'));
  } catch (e) {
    log.error('serialport not installed. Run: npm install');
    process.exit(1);
  }

  const port = new SerialPort({
    path: cfg.loraPort,
    baudRate: cfg.loraBaud,
    autoOpen: false,
  });

  await new Promise((res, rej) => port.open(err => err ? rej(err) : res()));
  _port = port;
  port.on('data', onData);
  port.on('error', e => log.error(`Serial error: ${e.message}`));
  port.on('close', () => { log.warn('Serial port closed'); process.exit(1); });
  log.info(`Serial open: ${cfg.loraPort} @ ${cfg.loraBaud}`);
}

// ── Entry point ───────────────────────────────────────────────────────────────
async function main() {
  log.info(`ckb-lora-bridge starting`);
  log.info(`CKB RPC: ${cfg.ckbRpc}`);

  // Verify CKB node is reachable
  try {
    const tip = await rpc.call(cfg.ckbRpc, 'get_tip_block_number', [], 3000);
    log.info(`CKB node OK — tip: ${tip.result}`);
  } catch (e) {
    log.warn(`CKB node unreachable: ${e.message} (continuing anyway)`);
  }

  await startTransport();
  log.info('Bridge ready — listening for LoRa packets');
}

main().catch(e => { console.error(e); process.exit(1); });
