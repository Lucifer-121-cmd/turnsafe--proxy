#!/usr/bin/env node
'use strict';

// Verify that the bundled service is not reachable from the machine's
// non-loopback addresses while the gate is. Run after starting both.

const net = require('node:net');
const os = require('node:os');

function nonLoopbackAddresses() {
  const out = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (!address || address.internal) continue;
      if (address.family !== 'IPv4' && address.family !== 6) continue;
      out.push({ name, address: address.address });
    }
  }
  return out;
}

function tryConnect(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (result) => { socket.destroy(); resolve(result); };
    socket.setTimeout(timeoutMs, () => done('timeout'));
    socket.once('connect', () => done('reachable'));
    socket.once('error', (error) => done(error.code || 'error'));
  });
}

async function main() {
  const bundle = new URL(process.env.TURNSAFE_BUNDLE_TARGET || 'http://127.0.0.1:20128');
  const gatePort = Number(process.env.TURNSAFE_GATE_PORT || 20129);
  const bundlePort = Number(bundle.port || (bundle.protocol === 'https:' ? 443 : 80));
  const addresses = nonLoopbackAddresses();
  if (!addresses.length) {
    console.log('No non-loopback addresses found; nothing to check.');
    return;
  }
  const failures = [];
  for (const { name, address } of addresses) {
    const bundleResult = await tryConnect(address, bundlePort);
    if (bundleResult === 'reachable') {
      failures.push(`bundled service reachable at ${address}:${bundlePort} (interface ${name})`);
      console.log(`FAIL  bundled service reachable at ${address}:${bundlePort} — the gate can be bypassed`);
    } else {
      console.log(`OK    bundled service not reachable at ${address}:${bundlePort} (${bundleResult})`);
    }
    const gateResult = await tryConnect(address, gatePort);
    console.log(`${gateResult === 'reachable' ? 'INFO' : 'OK  '} gate ${gateResult === 'reachable' ? 'reachable' : 'not reachable'} at ${address}:${gatePort}`);
  }
  if (failures.length) {
    console.error('\nRESULT: FAIL — bind the bundled service to 127.0.0.1 (for example --host 127.0.0.1) or firewall the port.');
    process.exitCode = 1;
    return;
  }
  console.log('\nRESULT: PASS — bundled service is loopback-only from this host.');
}

main().catch((error) => { console.error('Verification error:', error.message); process.exitCode = 2; });
