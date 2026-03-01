// config.js — ckb-lora-bridge configuration
// Copy to config.local.js and override values there (gitignored)

module.exports = {
  // CKB node RPC endpoint
  ckbRpc: process.env.CKB_RPC || 'http://192.168.68.87:8114',

  // LoRa radio serial port (USB-UART adapter connected to LoRa module)
  // Common values:
  //   Linux: /dev/ttyUSB0, /dev/ttyACM0
  //   macOS: /dev/tty.usbserial-*
  loraPort: process.env.LORA_PORT || '/dev/ttyUSB0',
  loraBaud: parseInt(process.env.LORA_BAUD) || 115200,

  // Bridge behaviour
  logLevel: process.env.LOG_LEVEL || 'info',   // debug | info | warn | error
  rpcTimeout: parseInt(process.env.RPC_TIMEOUT) || 8000,  // ms

  // Allowed RPC methods (whitelist — prevents bridge being used as open proxy)
  // null = allow all (dev mode)
  allowedMethods: process.env.ALLOW_ALL ? null : [
    'get_tip_header',
    'get_tip_block_number',
    'get_header',
    'get_header_by_number',
    'get_block',
    'get_block_by_number',
    'get_transaction',
    'get_live_cell',
    'send_transaction',
    'get_cells',
    'get_cells_capacity',
    'get_indexer_tip',
    'local_node_info',
    'get_peers',
  ],
};
