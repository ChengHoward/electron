// Pure Node fixture self-check; does not substitute for native .3 acceptance.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { COOKIE, parseBindingRequest, successResponse, createStunServer } = require('./stun-server.cjs');

async function main() {
  const request = Buffer.alloc(20);
  request.writeUInt16BE(1, 0);
  request.writeUInt32BE(COOKIE, 4);
  crypto.randomBytes(12).copy(request, 8);
  assert.equal(parseBindingRequest(request).transaction, request.subarray(8).toString('hex'));
  for (const wrong of [Buffer.alloc(0), request.subarray(0, 19), Buffer.concat([request, Buffer.from([1])]),
    Buffer.from(request).fill(0, 4, 8)]) assert.equal(parseBindingRequest(wrong), null);
  const badAttribute = Buffer.concat([request, Buffer.from([0, 1, 0, 8])]);
  badAttribute.writeUInt16BE(4, 2);
  assert.equal(parseBindingRequest(badAttribute), null);
  const response = successResponse(request, '127.0.0.1', 45678);
  assert.equal(response.readUInt16BE(0), 0x0101);
  assert.equal(response.readUInt32BE(4), COOKIE);
  assert.deepEqual(response.subarray(8, 20), request.subarray(8, 20));
  assert.equal(response.readUInt16BE(26) ^ (COOKIE >>> 16), 45678);
  assert.equal([...response.subarray(28)].map((x, i) => x ^ ((COOKIE >>> (24 - i * 8)) & 255)).join('.'), '127.0.0.1');
  const server = await createStunServer();
  const client = dgram.createSocket('udp4');
  try {
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('local STUN self-check deadline')), 2000);
      client.once('message', (packet) => { clearTimeout(timer); resolve(packet); });
      client.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    await new Promise((resolve) => client.bind(0, '127.0.0.1', resolve));
    client.send(request, server.port, '127.0.0.1');
    const observed = await reply;
    assert.deepEqual(observed.subarray(8, 20), request.subarray(8, 20));
    assert.equal(observed.readUInt16BE(26) ^ (COOKIE >>> 16), client.address().port);
    client.send(Buffer.from('invalid'), server.port, '127.0.0.1');
    await new Promise((resolve) => setTimeout(resolve, 25));
    const counters = server.snapshot();
    assert.equal(counters.validBindingRequests, 1);
    assert.equal(counters.invalidDatagrams, 1);
    assert.equal(counters.loopbackBindingRequests, 1);
    assert.equal(counters.uniqueTransactions, 1);
    assert.equal(counters.successfulResponses, 1);
    assert.deepEqual(counters.errors, []);
  } finally {
    client.close();
    await server.close();
  }
  const scripts = fs.readdirSync(__dirname).filter((name) => name.endsWith('.cjs'));
  for (const name of scripts) new vm.Script(fs.readFileSync(path.join(__dirname, name), 'utf8'), { filename: name });
  const source = fs.readFileSync(path.join(__dirname, 'acceptance.cjs'), 'utf8');
  const literal = source.match(/const requiredCases = (\[[\s\S]*?\]);/);
  assert.ok(literal, 'literal native acceptance cases must be extractable');
  const cases = vm.runInNewContext(literal[1]);
  assert.equal(cases.length, 16);
  assert.equal(new Set(cases).size, 16);
  process.stdout.write(JSON.stringify({ suite: 'session-webrtc-policy-self-check', status: 'passed',
    node: process.versions.node, stun: 'valid binding transaction and XOR response on IPv4 loopback',
    scriptsSyntaxChecked: scripts, requiredCases: cases, nativeAcceptanceExecuted: false,
    ipv6: 'not-tested', turn: 'not-tested' }) + '\n');
}
main().catch((error) => { process.stderr.write(String(error.stack || error) + '\n'); process.exitCode = 1; });
