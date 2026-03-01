# ckb-lora-bridge

Gateway-side bridge for [ckb-light-esp](https://github.com/toastmanAu/ckb-light-esp).

Receives LoRa packets from ESP32 light client nodes, proxies JSON-RPC calls to a CKB full node, and sends responses back over LoRa.

## Architecture

```
ESP32 (ckb-light-esp)
  └─ LoRa radio (SX1276/SX1262)
        │  binary protocol (fragmented, ACK'd)
        ▼
USB-UART adapter
        │
        ▼
ckb-lora-bridge (this)          ← runs on Pi/server next to CKB node
  └─ CKB full node :8114
```

## Protocol

Custom binary framing — see `protocol.js` and `src/transport/lora_transport.h` in ckb-light-esp.

Wire format: `[type:1][seq:1][len:2 LE][payload:len]`  
Fragmentation: payloads > 238 bytes split into chunks with `[total:1][idx:1][data...]` header.

Packet types: PING/PONG, RPC_REQUEST/RPC_RESPONSE, ACK/NACK

## Setup

```bash
npm install

# Configure (copy and edit):
cp config.js config.local.js
# Set ckbRpc, loraPort, loraBaud

# Run:
node bridge.js

# Mock mode (no hardware, send hex packets via stdin):
node bridge.js --mock
```

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `CKB_RPC` | `http://192.168.68.87:8114` | CKB node RPC URL |
| `LORA_PORT` | `/dev/ttyUSB0` | Serial port for LoRa radio |
| `LORA_BAUD` | `115200` | Baud rate |
| `LOG_LEVEL` | `info` | debug / info / warn / error |
| `RPC_TIMEOUT` | `8000` | CKB RPC timeout (ms) |
| `ALLOW_ALL` | unset | Set to bypass method whitelist |

## Running as a service

```bash
# systemd user service
cat > ~/.config/systemd/user/ckb-lora-bridge.service << 'UNIT'
[Unit]
Description=CKB LoRa Bridge
After=network.target

[Service]
WorkingDirectory=/home/phill/workspace/ckb-lora-bridge
ExecStart=/usr/bin/node bridge.js
Restart=on-failure
RestartSec=5
Environment=CKB_RPC=http://192.168.68.87:8114
Environment=LORA_PORT=/dev/ttyUSB0

[Install]
WantedBy=default.target
UNIT

systemctl --user enable --now ckb-lora-bridge.service
```

## Hardware

Any serial-connected LoRa module works. Tested / expected:
- SX1276 / SX1278 — 915MHz (AU/US), 868MHz (EU)  
- SX1262 — wideband, better sensitivity

The ESP32 side uses RadioLib; the bridge side uses raw serial — no radio library needed here.

## Testing

```bash
node test/test_bridge.js   # 40/40 protocol tests, no hardware needed
```

## Planned Integrations

### CKB Node (ckb-lora-bridge — this repo)
- Bolt-on service alongside any CKB full node
- Zero config changes to the node itself — just point `CKB_RPC` at it
- Designed to run as a systemd user service on the same machine as the node

### Neuron Wallet integration (future — separate repo: `ckb-lora-neuron`)
- Neuron is Electron + Node.js — same runtime as this bridge
- Plan: expose a local WebSocket or HTTP endpoint that Neuron can talk to
- Neuron would see a "LoRa device connected" in its status bar
- Device can request balance, sign txs locally, submit via LoRa
- Architecture: bridge acts as a local RPC adapter between Neuron's internal
  wallet RPC and the LoRa channel
- Neuron repo: https://github.com/nervosnetwork/neuron (Electron, MIT)
- First step: understand Neuron's internal IPC surface (main ↔ renderer)

### Longer term
- ckb-light-esp POS terminal talking to Neuron on a nearby laptop/phone
- Hardware wallet signing (ESP32-P4 + SPHINCS+) → submit via Neuron
