// IPv4 loopback-only STUN Binding fixture; never forwards or relays traffic.
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const net = require('node:net');

const COOKIE = 0x2112a442;

function parseBindingRequest(packet) {
  if (!Buffer.isBuffer(packet) || packet.length < 20 || packet.readUInt16BE(0) !== 0x0001 ||
      packet.readUInt32BE(4) !== COOKIE) return null;
  const length = packet.readUInt16BE(2);
  if (length % 4 || length + 20 !== packet.length) return null;
  const attributes = [];
  for (let offset = 20; offset < packet.length;) {
    if (offset + 4 > packet.length) return null;
    const size = packet.readUInt16BE(offset + 2);
    const next = offset + 4 + ((size + 3) & ~3);
    if (next > packet.length) return null;
    attributes.push(packet.readUInt16BE(offset));
    offset = next;
  }
  return { transaction: packet.subarray(8, 20).toString('hex'), attributes };
}

function successResponse(request, address, port) {
  assert.ok(parseBindingRequest(request));
  assert.equal(net.isIP(address), 4);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  const response = Buffer.alloc(32);
  response.writeUInt16BE(0x0101, 0);
  response.writeUInt16BE(12, 2);
  response.writeUInt32BE(COOKIE, 4);
  request.copy(response, 8, 8, 20);
  response.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS, RFC 5389.
  response.writeUInt16BE(8, 22);
  response[25] = 1;
  response.writeUInt16BE(port ^ (COOKIE >>> 16), 26);
  address.split('.').forEach((part, index) => {
    response[28 + index] = Number(part) ^ ((COOKIE >>> (24 - index * 8)) & 255);
  });
  return response;
}

async function createStunServer() {
  const socket = dgram.createSocket('udp4');
  const stats = {
    totalDatagrams: 0, validBindingRequests: 0, invalidDatagrams: 0,
    loopbackBindingRequests: 0, nonLoopbackSourceRequests: 0,
    successfulResponses: 0, responseErrors: 0, uniqueTransactions: 0
  };
  const transactions = new Set();
  const errors = [];
  let closed = false;
  socket.on('error', (error) => errors.push(String(error.code || error.message)));
  socket.on('message', (packet, remote) => {
    stats.totalDatagrams++;
    const parsed = parseBindingRequest(packet);
    if (!parsed) { stats.invalidDatagrams++; return; }
    stats.validBindingRequests++;
    transactions.add(remote.port + ':' + parsed.transaction);
    stats.uniqueTransactions = transactions.size;
    // Chromium may enumerate other local interfaces. The destination is still
    // this loopback socket, but never send a response to a non-loopback address.
    if (remote.family !== 'IPv4' || !remote.address.startsWith('127.')) {
      stats.nonLoopbackSourceRequests++;
      return;
    }
    stats.loopbackBindingRequests++;
    socket.send(successResponse(packet, remote.address, remote.port), remote.port, remote.address, (error) => {
      if (error) stats.responseErrors++;
      else stats.successfulResponses++;
    });
  });
  await new Promise((resolve, reject) => {
    const fail = (error) => reject(error);
    socket.once('error', fail);
    socket.bind(0, '127.0.0.1', () => { socket.removeListener('error', fail); resolve(); });
  });
  const port = socket.address().port;
  return {
    port,
    snapshot: () => ({ ...stats, errors: [...errors], closed }),
    async close() {
      if (!closed) {
        await new Promise((resolve) => socket.close(resolve));
        closed = true;
      }
      return this.snapshot();
    }
  };
}

module.exports = { COOKIE, parseBindingRequest, successResponse, createStunServer };
