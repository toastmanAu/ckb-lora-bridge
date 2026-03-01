// rpc.js — CKB JSON-RPC client (minimal, no deps)
const http = require('http');
const https = require('https');

let _id = 1;

function call(endpoint, method, params, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: _id++,
      method,
      params: params || [],
    });

    const url = new URL(endpoint);
    const lib = url.protocol === 'https:' ? https : http;

    const req = lib.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error(`JSON parse error: ${e.message}`));
        }
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error(`RPC timeout (${method})`));
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

module.exports = { call };
