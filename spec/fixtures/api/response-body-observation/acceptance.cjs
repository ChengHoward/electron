'use strict';
const { app, BrowserWindow, session, webContents } = require('electron');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const zlib = require('node:zlib');

app.commandLine.appendSwitch('site-per-process');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('enable-features', [
  app.commandLine.getSwitchValue('enable-features'), 'RendererSideContentDecoding'
].filter(Boolean).join(','));
app.on('window-all-closed', () => {});

const CASES = Object.freeze([
  'runtime-native-observer-contract',
  'invalid-options-atomic-and-getter-once',
  'current-document-and-post-method-filter',
  'final-url-and-mime-filter',
  'next-navigation-first-inline-fetch',
  'parallel-webcontents-and-session-isolation',
  'same-document-navigation-preserves-observer',
  'cross-document-navigation-revokes-observer',
  'same-origin-subframe-authorized',
  'oopif-explicit-origin-authorization',
  'unauthorized-frame-and-opaque-documents-excluded',
  'binary-chunks-exact-sha256',
  'streaming-utf8-boundaries-and-invalid-data',
  'gzip-brotli-and-client-side-decoding',
  'empty-head-and-network-error-completion',
  'max-body-and-decompressed-body-limits',
  'observer-backpressure-does-not-truncate-page',
  'concurrent-and-total-request-capacity',
  'close-pending-read-preserves-original-fetch',
  'debugger-and-webrequest-coexistence',
  'renderer-loss-and-destruction-cleanup',
  'timeout-and-next-navigation-failure-cleanup'
]);
const windows = new Set(), observers = new Set(), sockets = new Set();
const results = [], requests = [];
let origin, otherOrigin, server, serial = 0, serverClosed = false;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const bound = (promise, label, milliseconds = 8000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('TIMEOUT: ' + label)), milliseconds);
  Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});
async function until(read, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) { const value = await read(); if (value) return value; await sleep(10); }
  throw new Error('TIMEOUT: ' + label);
}
function observed(contents, options = {}) {
  const observer = contents.observeResponseBodies({ urls: [origin + '/body*'], ...options });
  observers.add(observer); return observer;
}
function close(observer) { observer.close(); observers.delete(observer); }
async function eventsThrough(observer, ends = 1) {
  const events = [];
  while (events.filter(event => event.type === 'response-end').length < ends) {
    const item = await bound(observer.next(), 'observation event');
    assert.equal(item.done, false, 'observer ended before required response ends');
    assert.notEqual(item.value.type, 'observer-end', 'observer automatically closed before required response');
    events.push(item.value);
  }
  return events;
}
const bytesOf = events => Buffer.concat(events.filter(e => e.type === 'chunk').map(e => e.data || Buffer.from(e.text, 'utf8')));
const endsOf = events => events.filter(e => e.type === 'response-end');
async function destroy(win) {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (wc.isDestroyed()) { win.destroy(); return; }
  await bound(new Promise(resolve => { wc.once('destroyed', resolve); win.destroy(); }), 'owned WebContents teardown', 5000);
  windows.delete(win);
}
async function closeServer() {
  // A server's close callback can precede its sockets' own close events.
  // Stop accepting first, then observe every tracked socket before destroying.
  const serverClosing = server ? new Promise((resolve, reject) => {
    server.close(error => {
      if (error) reject(error);
      else { serverClosed = true; resolve(); }
    });
  }) : Promise.resolve();
  const tracked = [...sockets], listeners = [];
  try {
    const socketClosing = tracked.map(socket => new Promise(resolve => {
      const listener = () => resolve();
      socket.once('close', listener);
      listeners.push([socket, listener]);
    }));
    for (const socket of tracked) socket.destroy();
    await bound(Promise.all([serverClosing, ...socketClosing]), 'owned HTTP server and sockets teardown', 5000);
  } finally {
    for (const [socket, listener] of listeners) socket.removeListener('close', listener);
  }
}
async function windowFor(ses, navigate = true) {
  const win = new BrowserWindow({ show: false, width: 640, height: 480,
    webPreferences: { session: ses || session.fromPartition('body-observer-' + (++serial)), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  windows.add(win); if (navigate) await win.loadURL(origin + '/page'); return win;
}
async function withWindow(fn) { const win = await windowFor(); try { return await fn(win.webContents, win); } finally { await destroy(win); } }
async function pageFetch(contents, target, options = {}) {
  return contents.executeJavaScript(`(async()=>{
    const response=await fetch(${JSON.stringify(target)},${JSON.stringify(options)});
    const bytes=await response.arrayBuffer();
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(x=>x.toString(16).padStart(2,'0')).join('');
    return {bytes:bytes.byteLength,sha256:digest,status:response.status};
  })()`);
}
async function pageXHR(contents, target, method) {
  return contents.executeJavaScript(`new Promise((resolve,reject)=>{
    const request=new XMLHttpRequest();
    request.open(${JSON.stringify(method)},${JSON.stringify(target)});
    request.responseType='arraybuffer';request.timeout=5000;
    request.onerror=()=>reject(new Error('LOCAL_XHR_NETWORK_ERROR'));
    request.ontimeout=()=>reject(new Error('LOCAL_XHR_TIMEOUT'));
    request.onload=async()=>{
      try{
        const bytes=request.response;
        const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).map(x=>x.toString(16).padStart(2,'0')).join('');
        resolve({bytes:bytes.byteLength,sha256:digest,status:request.status});
      }catch(error){reject(error)}
    };
    request.send(${JSON.stringify(method === 'POST' ? 'local-xhr' : null)});
  })`);
}
async function capture(contents, target, options = {}, fetchOptions = {}) {
  const observer = observed(contents, options);
  try {
    const pending = eventsThrough(observer);
    const page = await pageFetch(contents, target, fetchOptions);
    const events = await pending;
    return { page, events, bytes: bytesOf(events), end: endsOf(events)[0] };
  } finally { close(observer); }
}
function body(url) {
  const size = Number(url.searchParams.get('size') || 128);
  if (url.searchParams.get('utf8') === '1') return Buffer.from('one🙂two汉字three');
  if (url.searchParams.get('invalid') === '1') return Buffer.from([0xf0, 0x9f, 0x99, 0x82, 0xff]);
  return Buffer.from(Array.from({ length: size }, (_, n) => url.searchParams.get('repeat') === '1' ? 120 : (n * 31 + 7) & 255));
}
function respond(request, response) {
  const url = new URL(request.url, origin || 'http://127.0.0.1');
  requests.push({ path: url.pathname, query: url.search, method: request.method });
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Cache-Control', 'no-store');
  if (url.pathname === '/drop-navigation') { request.socket.destroy(); return; }
  if (url.pathname === '/redirect') { response.writeHead(302, { location: '/body?size=173' }); response.end(); return; }
  if (url.pathname === '/page' || url.pathname === '/frame') {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    const inline = url.searchParams.get('inline');
    const frame = url.pathname === '/frame' ? `<script>window.frameFetch=fetch('/body?frame=${url.searchParams.get('token')}').then(r=>r.arrayBuffer()).then(b=>{parent.postMessage({frameToken:${JSON.stringify(url.searchParams.get('token'))},bytes:b.byteLength},'*');return b.byteLength})</script>` : '';
    response.end(`<!doctype html><meta charset=utf-8><title>local body observation</title><script>window.messages=[];addEventListener('message',e=>window.messages.push(e.data));${inline ? `window.inlineFetch=fetch('/body?inline=${encodeURIComponent(inline)}',{method:'POST'}).then(r=>r.text())` : ''}</script>${frame}`); return;
  }
  if (url.pathname === '/broken') {
    response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '1000' }); response.write('partial');
    setTimeout(() => response.destroy(), 25); return;
  }
  if (url.pathname !== '/body') { response.writeHead(404); response.end(); return; }
  let bytes = body(url);
  const encoding = url.searchParams.get('encoding');
  response.setHeader('Content-Type', (url.searchParams.get('mime') || 'application/octet-stream') + (url.searchParams.get('utf8') === '1' ? '; charset=utf-8' : ''));
  if (encoding) { bytes = encoding === 'br' ? zlib.brotliCompressSync(bytes) : zlib.gzipSync(bytes); response.setHeader('Content-Encoding', encoding); }
  if (request.method === 'HEAD' || url.searchParams.get('empty') === '1') { response.writeHead(204); response.end(); return; }
  response.writeHead(200);
  response.flushHeaders();
  const chunk = Number(url.searchParams.get('chunk') || 4096);
  let offset = 0;
  const send = () => {
    if (response.destroyed) return;
    if (offset === bytes.length) { response.end(); return; }
    const next = Math.min(offset + chunk, bytes.length); response.write(bytes.subarray(offset, next)); offset = next;
    setTimeout(send, 2);
  };
  setTimeout(send, Number(url.searchParams.get('wait') || 0));
}
async function frameRequest(contents, base, token, attributes = '') {
  await contents.executeJavaScript(`(()=>{const f=document.createElement('iframe');f.setAttribute('data-token',${JSON.stringify(token)});${attributes}f.src=${JSON.stringify(base + '/frame?token=' + token)};document.body.append(f)})()`);
  return until(() => contents.executeJavaScript(`window.messages.find(x=>x.frameToken===${JSON.stringify(token)})`), 'frame original request completed');
}
async function check(name, fn) {
  assert.equal(name, CASES[results.length]);
  const detail = await fn(); results.push({ name, ok: true, detail: detail || {} });
}

async function main() {
  await app.whenReady();
  server = http.createServer(respond);
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port; otherOrigin = 'http://localhost:' + server.address().port;
  await check(CASES[0], () => withWindow(async wc => {
    assert.equal(typeof wc.observeResponseBodies, 'function');
    const observer = observed(wc); assert.equal(observer[Symbol.asyncIterator](), observer); assert.equal(typeof observer.close, 'function');
    assert.equal(wc.debugger.isAttached(), false); close(observer); assert.equal((await observer.next()).done, true);
  }));
  await check(CASES[1], () => withWindow(async wc => {
    const invalid = [null, [], { urls: [] }, { urls: ['file://*'] }, { urls: [origin + '/*'], maxConcurrent: 0 }, { urls: [origin + '/*'], unknown: undefined }, { urls: [origin + '/*'], methods: ['post'] }, { urls: [origin + '/*'], maxBodyBytes: NaN }];
    for (const options of invalid) assert.throws(() => wc.observeResponseBodies(options));
    const exception = new Error('getter sentinel');
    assert.throws(() => wc.observeResponseBodies({ urls: [origin + '/*'], get format() { throw exception; } }), e => e === exception);
    let reads = 0; const observer = wc.observeResponseBodies({ urls: [origin + '/*'], get format() { reads++; return 'bytes'; } });
    assert.equal(reads, 1); assert.throws(() => observed(wc), /OWNER_CONFLICT/); observer.close();
    assert.equal(webContents.getAllWebContents().filter(item => !item.isDestroyed()).length, 1);
  }));
  await check(CASES[2], () => withWindow(async wc => {
    const observer = observed(wc, { methods: ['POST'] });
    try { const events = eventsThrough(observer); await pageFetch(wc, origin + '/body?ignored=1'); const page = await pageFetch(wc, origin + '/body?post=1', { method: 'POST', body: 'local' }); const rows = await events; assert.equal(rows[0].method, 'POST'); assert.equal(hash(bytesOf(rows)), page.sha256); } finally { close(observer); }
    const xhr = [];
    for (const method of ['GET', 'POST']) {
      const observer = observed(wc, { methods: [method] });
      try {
        const pending = eventsThrough(observer);
        const ignored = method === 'GET' ? 'POST' : 'GET';
        await pageXHR(wc, origin + '/body?xhr-ignored=' + ignored, ignored);
        const page = await pageXHR(wc, origin + '/body?size=257&xhr=' + method, method);
        const rows = await pending;
        assert.equal(rows[0].method, method);
        assert.equal(rows[0].url, origin + '/body?size=257&xhr=' + method);
        assert.equal(page.status, 200);assert.equal(page.bytes, 257);
        assert.equal(endsOf(rows)[0].complete, true);
        assert.equal(hash(bytesOf(rows)), page.sha256);
        xhr.push({ method, bytes: page.bytes, sha256: page.sha256, complete: true });
      } finally { close(observer); }
    }
    return { fetchPost: true, xhr };
  }));
  await check(CASES[3], () => withWindow(async wc => {
    const result = await capture(wc, origin + '/redirect', { urls: [origin + '/redirect', origin + '/body*'], mimeTypes: ['application/octet-stream'] });
    assert.equal(result.events[0].url, origin + '/body?size=173'); assert.equal(result.end.complete, true); assert.equal(result.page.sha256, hash(result.bytes));
    const observer = observed(wc, { mimeTypes: ['application/json'] });
    try { const events = eventsThrough(observer); await pageFetch(wc, origin + '/body?mime=text/plain'); await pageFetch(wc, origin + '/body?mime=application/json'); assert.equal((await events)[0].mimeType, 'application/json'); } finally { close(observer); }
  }));
  await check(CASES[4], async () => {
    const win = await windowFor(undefined, false); const target = origin + '/page?inline=first';
    const observer = observed(win.webContents, { scope: 'next-navigation', navigationUrl: target, methods: ['POST'] });
    try { const pending = eventsThrough(observer); await win.loadURL(target); await win.webContents.executeJavaScript('window.inlineFetch'); const events = await pending; assert.equal(events[0].method, 'POST'); assert.equal(endsOf(events)[0].complete, true); assert.ok(events[0].documentToken); } finally { close(observer); await destroy(win); }
  });
  await check(CASES[5], async () => {
    const shared = session.fromPartition('shared-body-' + (++serial)); const a = await windowFor(shared), b = await windowFor(shared), c = await windowFor();
    const observer = observed(a.webContents, { urls: [origin + '/body?owner=a'] });
    try { const events = eventsThrough(observer); await Promise.all([pageFetch(b.webContents, origin + '/body?owner=b'), pageFetch(c.webContents, origin + '/body?owner=c'), pageFetch(a.webContents, origin + '/body?owner=a')]); const rows = await events; assert.equal(rows[0].url, origin + '/body?owner=a'); assert.equal(endsOf(rows).length, 1); } finally { close(observer); await Promise.all([destroy(a), destroy(b), destroy(c)]); }
  });
  await check(CASES[6], () => withWindow(async wc => {
    const observer = observed(wc); try { await wc.executeJavaScript("location.hash='same-document'"); const pending = eventsThrough(observer); await pageFetch(wc, origin + '/body?hash=1'); assert.equal(endsOf(await pending)[0].complete, true); } finally { close(observer); }
  }));
  await check(CASES[7], () => withWindow(async wc => {
    const observer = observed(wc); try { const pending = observer.next(); await wc.loadURL(origin + '/page?new=1'); const result = await bound(pending, 'navigation close'); assert.equal(result.value.type, 'observer-end'); assert.equal(result.value.reason, 'navigation'); assert.equal((await observer.next()).done, true); } finally { close(observer); }
  }));
  await check(CASES[8], () => withWindow(async wc => {
    const observer = observed(wc, { includeSubframes: true });
    try {
      let pending = eventsThrough(observer);
      const page = await frameRequest(wc, origin, 'same'); assert.equal(page.bytes, 128);
      const first = await pending; assert.equal(endsOf(first)[0].complete, true);
      pending = eventsThrough(observer);
      await wc.executeJavaScript(`document.querySelector('iframe[data-token="same"]').src=${JSON.stringify(origin + '/frame?token=replacement')}`);
      await until(() => wc.executeJavaScript("window.messages.find(x=>x.frameToken==='replacement')"), 'replacement frame original response');
      const replaced = await pending; assert.equal(endsOf(replaced)[0].complete, true);
      assert.notEqual(replaced[0].documentToken, first[0].documentToken, 'replacement must not reuse old factory authorization');
      await wc.executeJavaScript("document.querySelector('iframe[data-token=\"same\"]').remove()");
      pending = eventsThrough(observer);
      const main = await pageFetch(wc, origin + '/body?after-frame-removal=1');
      const mainEvents = await pending; assert.equal(mainEvents[0].url, origin + '/body?after-frame-removal=1');
      assert.equal(endsOf(mainEvents)[0].complete, true); assert.equal(hash(bytesOf(mainEvents)), main.sha256);
    } finally { close(observer); }
  }));
  await check(CASES[9], () => withWindow(async wc => {
    const observer = observed(wc, { urls: [otherOrigin + '/body*'], includeSubframes: true, documentOrigins: [otherOrigin] });
    try { const pending = eventsThrough(observer); await frameRequest(wc, otherOrigin, 'oopif'); const child = await until(() => wc.mainFrame.frames.find(frame => frame.url.includes('token=oopif')), 'OOPIF frame'); assert.notEqual(child.processId, wc.mainFrame.processId); const events = await pending; assert.equal(events[0].url, otherOrigin + '/body?frame=oopif'); assert.equal(endsOf(events)[0].complete, true); } finally { close(observer); }
  }));
  await check(CASES[10], () => withWindow(async wc => {
    const observer = observed(wc, { urls: [origin + '/body*', otherOrigin + '/body*'], includeSubframes: true });
    try { const pending = eventsThrough(observer); await frameRequest(wc, otherOrigin, 'denied'); await frameRequest(wc, origin, 'opaque', "f.setAttribute('sandbox','allow-scripts');"); await pageFetch(wc, origin + '/body?allowed=main'); const events = await pending; assert.equal(events[0].url, origin + '/body?allowed=main'); assert.equal(endsOf(events).length, 1); } finally { close(observer); }
  }));
  await check(CASES[11], () => withWindow(async wc => {
    const result = await capture(wc, origin + '/body?size=262144'); assert.equal(result.bytes.length, 262144); assert.equal(hash(result.bytes), result.page.sha256); assert.equal(result.end.complete, true);
    const sequence = result.events.filter(event => event.type === 'chunk').map(event => event.sequence); assert.deepEqual(sequence, sequence.map((_, n) => n));
  }));
  await check(CASES[12], () => withWindow(async wc => {
    const valid = await capture(wc, origin + '/body?utf8=1&chunk=1', { format: 'utf8' }); assert.equal(valid.bytes.toString(), 'one🙂two汉字three'); assert.equal(valid.end.complete, true);
    const invalid = await capture(wc, origin + '/body?invalid=1&chunk=1', { format: 'utf8' }); assert.equal(invalid.page.bytes, 5); assert.equal(invalid.end.complete, false); assert.equal(invalid.end.reason, 'utf8-decoding-error');
  }));
  await check(CASES[13], () => withWindow(async wc => {
    const details = [];
    for (const encoding of ['gzip', 'br']) { const result = await capture(wc, origin + '/body?size=65536&encoding=' + encoding); assert.equal(result.end.complete, true); assert.equal(hash(result.bytes), result.page.sha256); assert.equal(result.events[0].contentDecoding, 'network-service'); details.push({ encoding, bytes: result.bytes.length, sha256: hash(result.bytes), contentDecoding: result.events[0].contentDecoding }); }
    return { details, rendererSideContentDecodingRequested: true };
  }));
  await check(CASES[14], () => withWindow(async wc => {
    for (const options of [{ target: '/body?empty=1', method: 'GET' }, { target: '/body', method: 'HEAD' }]) { const result = await capture(wc, origin + options.target, {}, { method: options.method }); assert.equal(result.page.bytes, 0); assert.equal(result.end.complete, true); assert.equal(result.end.capturedBytes, 0); }
    const observer = observed(wc, { urls: [origin + '/broken'] }); try { const pending = eventsThrough(observer); await assert.rejects(pageFetch(wc, origin + '/broken')); const events = await pending; assert.equal(endsOf(events)[0].complete, false); assert.equal(endsOf(events)[0].reason, 'network-error'); } finally { close(observer); }
  }));
  await check(CASES[15], () => withWindow(async wc => {
    for (const target of ['/body?size=8192', '/body?size=65536&repeat=1&encoding=gzip']) { const result = await capture(wc, origin + target, { maxBodyBytes: 1024 }); assert.equal(result.page.bytes, target.includes('65536') ? 65536 : 8192); assert.equal(result.end.complete, false); assert.ok(['body-or-buffer-limit', 'encoded-body-limit'].includes(result.end.reason)); }
  }));
  await check(CASES[16], () => withWindow(async wc => {
    const observer = observed(wc, { maxBufferedBytes: 65536 });
    try { const page = await pageFetch(wc, origin + '/body?size=1048576'); const events = await eventsThrough(observer); assert.equal(page.bytes, 1048576); assert.equal(page.sha256, hash(body(new URL(origin + '/body?size=1048576')))); assert.equal(endsOf(events)[0].complete, false); assert.ok(['body-or-buffer-limit', 'capture-backpressure'].includes(endsOf(events)[0].reason)); } finally { close(observer); }
  }));
  await check(CASES[17], () => withWindow(async wc => {
    let observer = observed(wc, { maxConcurrent: 1 });
    try { const pending = eventsThrough(observer, 2); await Promise.all([pageFetch(wc, origin + '/body?wait=100&one=1'), pageFetch(wc, origin + '/body?wait=100&two=2')]); const ends = endsOf(await pending); assert.equal(ends.filter(e => e.reason === 'capacity').length, 1); assert.equal(ends.filter(e => e.complete).length, 1); } finally { close(observer); }
    observer = observed(wc, { maxRequests: 1 });
    try { const pending = eventsThrough(observer, 2); await pageFetch(wc, origin + '/body?first=1'); await pageFetch(wc, origin + '/body?second=1'); const ends = endsOf(await pending); assert.equal(ends.filter(e => e.complete).length, 1); assert.equal(ends.filter(e => e.reason === 'capacity').length, 1); } finally { close(observer); }
  }));
  await check(CASES[18], () => withWindow(async wc => {
    const idle = observed(wc); const pending = idle.next(); close(idle); assert.equal((await pending).done, true);
    const observer = observed(wc); const pagePending = pageFetch(wc, origin + '/body?size=262144');
    const first = await bound(observer.next(), 'started response'); assert.equal(first.value.type, 'response-start'); close(observer);
    const page = await pagePending; assert.equal(page.bytes, 262144); assert.equal(page.sha256, hash(body(new URL(origin + '/body?size=262144')))); assert.equal((await observer.next()).done, true);
  }));
  await check(CASES[19], () => withWindow(async wc => {
    let before = 0; wc.session.webRequest.onBeforeRequest({ urls: [origin + '/*'] }, (_details, callback) => { before++; callback({ cancel: false }); });
    wc.debugger.attach('1.3');
    try { await wc.debugger.sendCommand('Network.enable'); const result = await capture(wc, origin + '/body?coexist=1'); assert.equal(result.end.complete, true); assert.equal(wc.debugger.isAttached(), true); assert.ok(before > 0); } finally { wc.session.webRequest.onBeforeRequest(null); if (wc.debugger.isAttached()) wc.debugger.detach(); }
  }));
  await check(CASES[20], async () => {
    const win = await windowFor(); const observer = observed(win.webContents);
    try { const pending = observer.next(); win.webContents.forcefullyCrashRenderer(); const terminal = await bound(pending, 'renderer loss'); assert.equal(terminal.value.type, 'observer-end'); assert.equal(terminal.value.reason, 'renderer-gone'); } finally { close(observer); await destroy(win); }
    const doomed = await windowFor(); const destroyedObserver = observed(doomed.webContents); const waiting = destroyedObserver.next(); await destroy(doomed); const result = await bound(waiting, 'destroyed observer'); assert.ok(result.done || result.value.type === 'observer-end'); close(destroyedObserver);
  });
  await check(CASES[21], () => withWindow(async wc => {
    const timed = observed(wc, { timeoutMs: 25 }); const terminal = await bound(timed.next(), 'observer deadline'); assert.equal(terminal.value.reason, 'timeout'); assert.equal((await timed.next()).done, true); close(timed);
    const target = origin + '/drop-navigation'; const armed = observed(wc, { scope: 'next-navigation', navigationUrl: target });
    try { const pending = armed.next(); await assert.rejects(wc.loadURL(target)); const end = await bound(pending, 'failed navigation observer'); assert.equal(end.value.type, 'observer-end'); assert.equal(end.value.reason, 'navigation-failed'); } finally { close(armed); }
  }));
}

(async () => {
  let failure;
  try { await main(); } catch (error) { failure = error; results.push({ name: CASES[results.length] || 'unexpected', ok: false, error: String(error.stack || error) }); }
  for (const observer of [...observers]) close(observer);
  await Promise.all([...windows].map(destroy)).catch(error => { failure ||= error; });
  await closeServer().catch(error => { failure ||= error; });
  const cleanup = { windows: BrowserWindow.getAllWindows().length, webContents: webContents.getAllWebContents().filter(wc => !wc.isDestroyed()).length, observers: observers.size, sockets: sockets.size, serverClosed };
  if (cleanup.windows || cleanup.webContents || cleanup.observers || cleanup.sockets || !serverClosed) failure ||= new Error('owned fixture cleanup incomplete');
  const summary = { suite: 'response-body-observation', status: failure ? 'failed' : 'passed', platform: process.platform, architecture: process.arch, runtimeVersions: { ...process.versions }, requiredCases: CASES, results, cleanup,
    sandboxDisabled: process.argv.includes('--no-sandbox') || app.commandLine.hasSwitch('no-sandbox'), sandboxSecurityValidated: false,
    scope: { localHTTPOnly: true, workerOwnedRequests: 'not-supported', serviceWorkerSyntheticAndMemoryCache: 'not-covered', gpuOrSandboxSecurity: 'not-tested', rendererSideContentDecodingRequested: true } };
  const bytes = JSON.stringify(summary);
  if (process.env.RESPONSE_BODY_OBSERVATION_REPORT) fs.writeFileSync(process.env.RESPONSE_BODY_OBSERVATION_REPORT, bytes + '\n');
  process.stdout.write(bytes + '\n'); app.exit(failure ? 1 : 0);
})().catch(error => { process.stderr.write(String(error.stack || error) + '\n'); app.exit(1); });
