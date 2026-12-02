'use strict';
const { app, BrowserWindow, session, webContents, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const capture = require('./capture.cjs');

app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('site-per-process');
app.on('window-all-closed', () => {});
const requiredCases = [
  'hardware-native-defaults-unconfigured',
  'hardware-validation-atomic',
  'hardware-partition-path-freeze',
  'hardware-snapshot-is-detached',
  'hardware-first-preload-and-inline',
  'hardware-two-session-renderer-isolation',
  'hardware-oopif-first-script',
  'hardware-dedicated-and-nested-workers',
  'hardware-shared-worker-isolation',
  'hardware-service-worker-isolation',
  'hardware-service-worker-cold-start',
  'hardware-negotiated-navigation-hints',
  'hardware-negotiated-subresource-hints',
  'hardware-redirect-and-prefetch-hints',
  'hardware-cdp-concurrency-and-touch-lock',
  'hardware-unconfigured-cdp-behavior',
  'hardware-renderer-restart',
  'hardware-persistent-worker-only-app-restart',
  'hardware-single-process-rejected',
  'hardware-reserved-startup-arguments'
];
const profiles = {
  a: { hardwareConcurrency: 3, deviceMemory: 4, maxTouchPoints: 7 },
  b: { hardwareConcurrency: 11, deviceMemory: 16, maxTouchPoints: 2 }
};
const root = app.getPath('userData');
const suffix = crypto.randomBytes(8).toString('hex');
const cases = [], childPhases = [], headerProbes = [], workerProbes = [], requests = [];
const windows = new Set(), children = new Set(), sessions = new Set(), sockets = new Set();
const reports = new Map(), pending = new Set(), preloads = new Map();
let server, origin, otherOrigin, a, b, wa, wb, defaultBaseline;
const captureSource = capture.toString();
ipcMain.on('session-hardware-preload', onPreload);
function onPreload(event, value) { preloads.set(event.sender.id, value); }
function makeSession(name, profile) {
  const ses = session.fromPartition('hardware-' + suffix + '-' + name,
    profile === undefined ? {} : { hardwareProfile: profile });
  sessions.add(ses); return ses;
}
function makeWindow(ses, extra = {}) {
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses,
    sandbox: true, contextIsolation: true, ...extra } });
  windows.add(win); win.once('closed', () => windows.delete(win)); return win;
}
async function until(callback, label, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await callback(); if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('HARDWARE_TIMEOUT:' + label);
}
async function destroyWindows(values) {
  const contents = values.filter(win => !win.isDestroyed()).map(win => win.webContents);
  const listeners = []; let timer;
  try {
    const destroyed = Promise.all(contents.map(wc => wc.isDestroyed() ? Promise.resolve() : new Promise(resolve => {
      const listener = () => resolve(); listeners.push([wc, listener]); wc.once('destroyed', listener);
    })));
    const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('HARDWARE_DESTROY_TIMEOUT')), 5000); });
    for (const win of values) if (!win.isDestroyed()) win.destroy();
    await Promise.race([destroyed, expired]);
  } finally { clearTimeout(timer); for (const [wc, listener] of listeners) wc.removeListener('destroyed', listener); }
}
async function inWindow(ses, callback, extra) {
  const win = makeWindow(ses, extra); try { return await callback(win); } finally { await destroyWindows([win]); }
}
async function snapshot(win) { return win.webContents.executeJavaScript('(' + captureSource + ')()'); }
function validate(value, profile, worker = false) {
  assert.equal(value.hardwareConcurrency, profile.hardwareConcurrency);
  assert.equal(value.deviceMemory, profile.deviceMemory);
  assert.equal(value.secureContext, true);
  assert.equal(value.hasMaxTouchPoints, !worker);
  assert.equal(value.maxTouchPoints, worker ? null : profile.maxTouchPoints);
}
function normalized(value) {
  const { url, ...properties } = value; return properties;
}
function validateHeaders(headers, profile, label) {
  assert.equal(headers['device-memory'], String(profile.deviceMemory), label + ': Device-Memory');
  assert.equal(headers['sec-ch-device-memory'], String(profile.deviceMemory), label + ': Sec-CH-Device-Memory');
  headerProbes.push({ label, expected: profile.deviceMemory,
    deviceMemory: headers['device-memory'], secChDeviceMemory: headers['sec-ch-device-memory'], headers });
}
async function run(name, callback) {
  assert.equal(name, requiredCases[cases.length]);
  const started = Date.now();
  try { const detail = await callback(); cases.push({ name, ok: true, detail: detail || null, elapsedMs: Date.now() - started }); }
  catch (error) { cases.push({ name, ok: false, error: String(error.stack || error), elapsedMs: Date.now() - started }); throw error; }
}
function reportCount(tenant) { return (reports.get(tenant) || []).length; }
async function waitWorker(tenant, after) {
  const response = await fetch(origin + '/wait-worker-report?tenant=' + tenant + '&after=' + after);
  assert.equal(response.status, 200); return response.json();
}
async function child(mode, after = 0) {
  const privateRoot = path.join(root, mode === 'single-process' ? 'hardware-single-process-child' : 'hardware-restart-child');
  fs.mkdirSync(path.join(privateRoot, 'user-data'), { recursive: true });
  const args = [];
  for (const name of ['no-sandbox', 'disable-dev-shm-usage']) if (app.commandLine.hasSwitch(name)) args.push('--' + name);
  if (mode === 'single-process') args.push('--single-process');
  args.push(path.join(__dirname, 'restart-child.cjs'), mode, privateRoot, String(after), origin);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_TEST_USER_DATA;
  const processChild = spawn(process.execPath, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(processChild);
  let stdout = '', stderr = '', timer;
  processChild.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 1048576) processChild.kill(); });
  processChild.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 1048576) processChild.kill(); });
  const result = await new Promise((resolve, reject) => {
    timer = setTimeout(() => { processChild.kill(); reject(new Error('HARDWARE_CHILD_TIMEOUT:' + mode)); }, 25000);
    processChild.once('error', error => { clearTimeout(timer); reject(error); });
    processChild.once('close', (exitCode, signal) => { clearTimeout(timer); children.delete(processChild); resolve({ exitCode, signal }); });
  });
  const phase = { mode, ...result, stdout, stderr }; childPhases.push(phase);
  assert.equal(result.exitCode, 0, stderr); assert.equal(result.signal, null);
  const lines = stdout.trim().split(/\r?\n/).filter(line => line.startsWith('{'));
  assert.equal(lines.length, 1, stdout);
  const report = JSON.parse(lines[0]); phase.report = report;
  assert.equal(report.status, 'passed'); assert.equal(report.mode, mode);
  assert.deepEqual(report.runtimeVersions, process.versions);
  if (mode !== 'single-process') {
    assert.deepEqual(report.profile, profiles.a); validate(report.workerReport.snapshot, profiles.a, true);
    assert.equal(report.windows, 0); assert.equal(report.webContents, 0);
  }
  return report;
}
async function startServer() {
  server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    requests.push({ path: url.pathname, search: url.search, headers: request.headers });
    response.setHeader('Cache-Control', 'no-store');
    if (url.pathname === '/worker-report') {
      let body = '';
      request.on('data', data => { body += data; if (body.length > 65536) request.destroy(); });
      request.on('end', () => {
        try {
          const value = JSON.parse(body); value.headers = request.headers;
          const values = reports.get(value.tenant) || []; values.push(value); reports.set(value.tenant, values);
          response.end('ok'); for (const notify of pending) notify();
        } catch { response.writeHead(400).end(); }
      }); return;
    }
    if (url.pathname === '/wait-worker-report') {
      const tenant = url.searchParams.get('tenant'), after = Number(url.searchParams.get('after'));
      const timer = setTimeout(() => { pending.delete(check); response.writeHead(504).end(); }, 8000);
      const check = () => {
        const values = reports.get(tenant) || [];
        if (values.length > after && !response.writableEnded) {
          clearTimeout(timer); pending.delete(check); response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(values.at(-1)));
        }
      };
      pending.add(check); response.once('close', () => { clearTimeout(timer); pending.delete(check); }); check(); return;
    }
    if (url.pathname !== '/unnegotiated') response.setHeader('Accept-CH', 'Device-Memory, Sec-CH-Device-Memory');
    if (url.pathname === '/echo') {
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(request.headers)); return;
    }
    if (url.pathname === '/redirect') { response.writeHead(307, { Location: '/document?redirect-target=1' }).end(); return; }
    if (['/worker.js', '/nested.js', '/shared.js', '/sw.js'].includes(url.pathname)) {
      response.setHeader('Content-Type', 'text/javascript');
      const first = 'const first=(' + captureSource + ')();';
      if (url.pathname === '/worker.js') response.end(first + `onmessage=async()=>{
        const nested=await new Promise((resolve,reject)=>{const worker=new Worker('/nested.js');
          worker.onmessage=e=>{resolve(e.data);worker.terminate()};worker.onerror=reject;worker.postMessage(0)});
        postMessage({snapshot:first,nested,headers:await(await fetch('/echo')).json()})}`);
      else if (url.pathname === '/nested.js') response.end(first + `onmessage=async()=>postMessage({snapshot:first,headers:await(await fetch('/echo')).json()})`);
      else if (url.pathname === '/shared.js') response.end(first + `onconnect=e=>{const port=e.ports[0];port.onmessage=async()=>port.postMessage({snapshot:first,headers:await(await fetch('/echo')).json()});port.start()}`);
      else {
        response.setHeader('Service-Worker-Allowed', '/');
        response.end(first + `const tenant=new URL(location.href).searchParams.get('tenant');
          const startup=fetch('/worker-report',{method:'POST',body:JSON.stringify({tenant,snapshot:first})});
          oninstall=e=>e.waitUntil(Promise.all([startup,skipWaiting()]));onactivate=e=>e.waitUntil(clients.claim());
          onmessage=e=>e.ports[0].postMessage(first);`);
      }
      return;
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    const first = '<script>window.firstHardware=(' + captureSource + ')();window.navigationHeaders=' + JSON.stringify(request.headers) + ';</script>';
    if (url.pathname === '/parent') {
      response.end(first + '<script>window.childHardware=null;addEventListener("message",e=>{if(e.data&&e.data.hardware)window.childHardware=e.data.hardware});</script>' +
        '<iframe src="' + otherOrigin + '/child"></iframe>');
    } else if (url.pathname === '/child') {
      response.end(first + '<script>parent.postMessage({hardware:window.firstHardware},"*");</script>');
    } else response.end(first + '<body>local hardware profile fixture</body>');
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  otherOrigin = 'http://localhost:' + server.address().port;
}

async function main() {
  await app.whenReady(); await startServer();
  await run(requiredCases[0], async () => {
    const ses = makeSession('native-default'); assert.equal(ses.getHardwareProfile(), null);
    defaultBaseline = await inWindow(ses, async win => { await win.loadURL(origin + '/unnegotiated'); return snapshot(win); });
    assert.ok(Number.isInteger(defaultBaseline.hardwareConcurrency) && defaultBaseline.hardwareConcurrency > 0);
    assert.ok([2, 4, 8, 16, 32].includes(defaultBaseline.deviceMemory));
    assert.ok(Number.isInteger(defaultBaseline.maxTouchPoints) && defaultBaseline.maxTouchPoints >= 0);
    assert.equal(defaultBaseline.secureContext, true);
    return { observed: defaultBaseline, defaultHardwareProfile: null };
  });
  await run(requiredCases[1], async () => {
    const invalid = [null, false, [], () => {}, {}, { ...profiles.a, hardwareConcurrency: 0 },
      { ...profiles.a, hardwareConcurrency: 257 }, { ...profiles.a, hardwareConcurrency: 2.5 },
      { ...profiles.a, hardwareConcurrency: NaN }, { ...profiles.a, hardwareConcurrency: '3' },
      { ...profiles.a, deviceMemory: 1 }, { ...profiles.a, deviceMemory: 3 },
      { ...profiles.a, maxTouchPoints: -1 }, { ...profiles.a, maxTouchPoints: 17 },
      { ...profiles.a, maxTouchPoints: undefined }, { ...profiles.a, extra: undefined },
      { ...profiles.a, extra: () => {} }, { ...profiles.a, [Symbol('extra')]: 1 },
      Object.create(profiles.a)];
    for (const [index, hardwareProfile] of invalid.entries()) {
      const name = 'invalid-' + index;
      assert.throws(() => session.fromPartition(suffix + name, { hardwareProfile }), /hardwareProfile/);
      assert.deepEqual(session.fromPartition(suffix + name, { hardwareProfile: profiles.a }).getHardwareProfile(), profiles.a);
    }
    assert.equal(makeSession('undefined', undefined).getHardwareProfile(), null);
    assert.equal(session.fromPartition(suffix + '-explicit-undefined', { hardwareProfile: undefined }).getHardwareProfile(), null);
    assert.throws(() => session.fromPartition(suffix + '-inherited-option', Object.create({ hardwareProfile: profiles.a })), /own/);
    const marker = new Error('hardware getter marker'); let reads = 0;
    const throwing = { get hardwareProfile() { reads++; throw marker; } };
    assert.throws(() => session.fromPartition(suffix + '-throw', throwing), error => error === marker);
    assert.equal(reads, 1); assert.deepEqual(session.fromPartition(suffix + '-throw', { hardwareProfile: profiles.a }).getHardwareProfile(), profiles.a);
    let topReads = 0; const fieldReads = { hardwareConcurrency: 0, deviceMemory: 0, maxTouchPoints: 0 };
    const getters = {};
    for (const key of Object.keys(fieldReads)) Object.defineProperty(getters, key, { enumerable: true, get() { fieldReads[key]++; return profiles.a[key]; } });
    assert.deepEqual(session.fromPartition(suffix + '-once', { get hardwareProfile() { topReads++; return getters; } }).getHardwareProfile(), profiles.a);
    assert.equal(topReads, 1); assert.deepEqual(Object.values(fieldReads), [1, 1, 1]);
    const fieldMarker = new Error('hardware field getter marker'); let fieldCalls = 0;
    const throwingField = { ...profiles.a, get deviceMemory() { fieldCalls++; throw fieldMarker; } };
    assert.throws(() => session.fromPartition(suffix + '-field-throw', { hardwareProfile: throwingField }), error => error === fieldMarker);
    assert.equal(fieldCalls, 1);
    assert.deepEqual(session.fromPartition(suffix + '-field-throw', { hardwareProfile: profiles.a }).getHardwareProfile(), profiles.a);
    for (const [label, otherOption] of [['environment', { environment: {} }], ['rtc', { webRTCIPHandlingPolicy: 'invalid' }]]) {
      assert.throws(() => session.fromPartition(suffix + '-mixed-' + label, { hardwareProfile: profiles.a, ...otherOption }), /environment|webRTCIPHandlingPolicy/);
      assert.deepEqual(session.fromPartition(suffix + '-mixed-' + label, { hardwareProfile: profiles.b }).getHardwareProfile(), profiles.b);
    }
    const badPath = path.join(root, 'hardware-invalid-path');
    assert.throws(() => session.fromPath(badPath, { hardwareProfile: { ...profiles.a, deviceMemory: 3 } }), /hardwareProfile/);
    assert.deepEqual(session.fromPath(badPath, { hardwareProfile: profiles.a }).getHardwareProfile(), profiles.a);
    return { rejectedProfiles: invalid.length, getterReads: fieldReads, creationAfterFailure: true };
  });
  await run(requiredCases[2], async () => {
    a = makeSession('a', profiles.a); b = makeSession('b', profiles.b);
    for (const [name, profile] of [['a', profiles.a], ['b', profiles.b]]) {
      const partition = 'hardware-' + suffix + '-' + name;
      assert.equal(session.fromPartition(partition), name === 'a' ? a : b);
      assert.equal(session.fromPartition(partition, { hardwareProfile: { ...profile } }), name === 'a' ? a : b);
      assert.throws(() => session.fromPartition(partition, { hardwareProfile: name === 'a' ? profiles.b : profiles.a }), /hardwareProfile/);
    }
    const existing = makeSession('existing');
    assert.throws(() => session.fromPartition('hardware-' + suffix + '-existing', { hardwareProfile: profiles.a }), /hardwareProfile/);
    assert.equal(existing.getHardwareProfile(), null);
    const directory = path.join(root, 'hardware-path'); const fromPath = session.fromPath(directory, { hardwareProfile: profiles.b }); sessions.add(fromPath);
    assert.equal(session.fromPath(directory), fromPath);
    assert.equal(session.fromPath(directory, { hardwareProfile: { ...profiles.b } }), fromPath);
    assert.throws(() => session.fromPath(directory, { hardwareProfile: profiles.a }), /hardwareProfile/);
    return { a: a.getHardwareProfile(), b: b.getHardwareProfile(), path: fromPath.getHardwareProfile() };
  });
  await run(requiredCases[3], async () => {
    const value = a.getHardwareProfile(); value.hardwareConcurrency = 99; value.deviceMemory = 32; value.extra = true;
    assert.deepEqual(a.getHardwareProfile(), profiles.a); assert.notEqual(a.getHardwareProfile(), a.getHardwareProfile());
  });
  await run(requiredCases[4], async () => {
    wa = makeWindow(a, { preload: path.join(__dirname, 'preload.cjs') }); wb = makeWindow(b);
    await Promise.all([wa.loadURL(origin + '/document'), wb.loadURL(origin + '/document')]);
    validate(await until(() => preloads.get(wa.webContents.id), 'first preload'), profiles.a);
    validate(await wa.webContents.executeJavaScript('window.firstHardware'), profiles.a);
    validate(await wb.webContents.executeJavaScript('window.firstHardware'), profiles.b);
  });
  await run(requiredCases[5], async () => {
    assert.notEqual(wa.webContents.getOSProcessId(), wb.webContents.getOSProcessId());
    const values = await Promise.all([snapshot(wa), snapshot(wb)]); validate(values[0], profiles.a); validate(values[1], profiles.b);
    const currentDefault = await inWindow(makeSession('default-after-configured'), async win => { await win.loadURL(origin + '/document'); return snapshot(win); });
    assert.deepEqual(normalized(currentDefault), normalized(defaultBaseline));
    return { processes: [wa.webContents.getOSProcessId(), wb.webContents.getOSProcessId()], defaultUnchanged: true };
  });
  await run(requiredCases[6], async () => {
    await wa.loadURL(origin + '/parent');
    const value = await until(() => wa.webContents.executeJavaScript('window.childHardware'), 'OOPIF first script'); validate(value, profiles.a);
    const frame = wa.webContents.mainFrame.frames.find(candidate => candidate.url.startsWith(otherOrigin));
    assert.ok(frame); assert.notEqual(frame.processId, wa.webContents.mainFrame.processId);
    return { frameProcess: frame.processId, mainProcess: wa.webContents.mainFrame.processId, snapshot: value };
  });
  await run(requiredCases[7], async () => {
    for (const [win, profile] of [[wa, profiles.a], [wb, profiles.b]]) {
      const value = await win.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const worker=new Worker('/worker.js');
        worker.onmessage=e=>{resolve(e.data);worker.terminate()};worker.onerror=reject;worker.postMessage(0)})`);
      validate(value.snapshot, profile, true); validate(value.nested.snapshot, profile, true);
      workerProbes.push({ kind: 'dedicated-and-nested', profile, report: value });
    }
  });
  await run(requiredCases[8], async () => {
    for (const [win, profile] of [[wa, profiles.a], [wb, profiles.b]]) {
      const value = await win.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const worker=new SharedWorker('/shared.js','hardware-shared');
        worker.port.onmessage=e=>{resolve(e.data);worker.port.close()};worker.onerror=reject;worker.port.start();worker.port.postMessage(0)})`);
      validate(value.snapshot, profile, true);
      workerProbes.push({ kind: 'shared', profile, report: value });
    }
  });
  await run(requiredCases[9], async () => {
    for (const [win, tenant, profile] of [[wa, 'a', profiles.a], [wb, 'b', profiles.b]]) {
      const after = reportCount(tenant);
      await win.webContents.executeJavaScript(`(async()=>{await navigator.serviceWorker.register('/sw.js?tenant=${tenant}',{scope:'/'});await navigator.serviceWorker.ready})()`);
      const value = await waitWorker(tenant, after); validate(value.snapshot, profile, true);
      workerProbes.push({ kind: 'service', profile, report: value });
    }
  });
  await run(requiredCases[10], async () => {
    await Promise.all([a.serviceWorkers._stopAllWorkers(), b.serviceWorkers._stopAllWorkers()]);
    await destroyWindows([wa, wb]);
    assert.equal(webContents.getAllWebContents().length, 0);
    const rows = [];
    for (const [ses, tenant, profile] of [[a, 'a', profiles.a], [b, 'b', profiles.b]]) {
      const after = reportCount(tenant); await ses.serviceWorkers.startWorkerForScope(origin + '/');
      const value = await waitWorker(tenant, after); validate(value.snapshot, profile, true); rows.push(value);
    }
    assert.equal(webContents.getAllWebContents().length, 0);
    await Promise.all([a.serviceWorkers._stopAllWorkers(), b.serviceWorkers._stopAllWorkers()]);
    return { workerReports: rows, webContents: 0 };
  });
  await run(requiredCases[11], async () => {
    for (const [name, profile] of [['header-a', profiles.a], ['header-b', profiles.b]]) {
      await inWindow(makeSession(name, profile), async win => {
        await win.loadURL(origin + '/unnegotiated');
        const absent = await win.webContents.executeJavaScript('window.navigationHeaders');
        assert.equal(absent['device-memory'], undefined); assert.equal(absent['sec-ch-device-memory'], undefined);
        await win.loadURL(origin + '/prime'); await win.loadURL(origin + '/document');
        validateHeaders(await win.webContents.executeJavaScript('window.navigationHeaders'), profile, name);
      });
    }
  });
  await run(requiredCases[12], async () => {
    for (const [name, profile] of [['fetch-a', profiles.a], ['fetch-b', profiles.b]]) {
      await inWindow(makeSession(name, profile), async win => {
        await win.loadURL(origin + '/prime');
        const headers = await win.webContents.executeJavaScript(`fetch('/echo').then(response=>response.json())`);
        validateHeaders(headers, profile, name);
      });
    }
  });
  await run(requiredCases[13], async () => {
    for (const [name, profile] of [['redirect-a', profiles.a], ['redirect-b', profiles.b]]) {
      await inWindow(makeSession(name, profile), async win => {
        await win.loadURL(origin + '/prime'); await win.loadURL(origin + '/redirect');
        validateHeaders(await win.webContents.executeJavaScript('window.navigationHeaders'), profile, name);
        const marker = suffix + '-' + name;
        await win.webContents.executeJavaScript(`(()=>{const link=document.createElement('link');link.rel='prefetch';link.href='/prefetched?token=${marker}';document.head.append(link)})()`);
        const request = await until(() => requests.find(row => row.path === '/prefetched' && row.search.includes(marker)), 'observed local prefetch');
        assert.match(request.headers['sec-purpose'] || request.headers.purpose || '', /prefetch/);
        validateHeaders(request.headers, profile, name + '-prefetch');
      });
    }
    return { internalNullFrameBranchInstrumented: false };
  });
  await run(requiredCases[14], async () => {
    await inWindow(a, async win => {
      await win.loadURL(origin + '/document'); const debug = win.webContents.debugger; debug.attach('1.3');
      try {
        await debug.sendCommand('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: profiles.a.hardwareConcurrency });
        await assert.rejects(debug.sendCommand('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: profiles.b.hardwareConcurrency }), /hardwareProfile|Session|profile/);
        await assert.rejects(debug.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }), /hardwareProfile|Session|profile/);
        await assert.rejects(debug.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false }), /hardwareProfile|Session|profile/);
        validate(await snapshot(win), profiles.a);
      } finally { debug.detach(); }
      validate(await snapshot(win), profiles.a);
      debug.attach('1.3');
      try {
        await assert.rejects(debug.sendCommand('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: profiles.b.hardwareConcurrency }), /hardwareProfile|Session|profile/);
        validate(await snapshot(win), profiles.a);
      } finally { debug.detach(); }
    });
  });
  await run(requiredCases[15], async () => {
    await inWindow(makeSession('native-cdp'), async win => {
      await win.loadURL(origin + '/document'); const debug = win.webContents.debugger; debug.attach('1.3');
      try {
        await debug.sendCommand('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: 19 });
        assert.equal((await snapshot(win)).hardwareConcurrency, 19);
        await debug.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 3 });
        assert.equal((await snapshot(win)).maxTouchPoints, 3);
      } finally { debug.detach(); }
      await until(async () => {
        const current = await snapshot(win);
        return current.hardwareConcurrency === defaultBaseline.hardwareConcurrency &&
          current.maxTouchPoints === defaultBaseline.maxTouchPoints;
      }, 'native CDP detach restores defaults');
      assert.deepEqual(normalized(await snapshot(win)), normalized(defaultBaseline));
    });
  });
  await run(requiredCases[16], async () => {
    await inWindow(a, async win => {
      await win.loadURL(origin + '/document'); const previous = win.webContents.getOSProcessId();
      const gone = new Promise(resolve => win.webContents.once('render-process-gone', resolve));
      win.webContents.forcefullyCrashRenderer(); await gone; await win.loadURL(origin + '/document');
      assert.notEqual(win.webContents.getOSProcessId(), previous); validate(await win.webContents.executeJavaScript('window.firstHardware'), profiles.a);
      return { previousProcess: previous, newProcess: win.webContents.getOSProcessId() };
    });
  });
  await run(requiredCases[17], async () => { await child('register', reportCount('restart')); await child('start', reportCount('restart')); });
  await run(requiredCases[18], async () => { await child('single-process'); });
  await run(requiredCases[19], async () => {
    const additionalArguments = ['--electron-session-hardware-concurrency=99', '--electron-session-device-memory=32', '--electron-session-max-touch-points=16'];
    await inWindow(a, async win => { await win.loadURL(origin + '/document'); validate(await snapshot(win), profiles.a); }, { additionalArguments });
    await inWindow(makeSession('reserved-native'), async win => {
      await win.loadURL(origin + '/document'); assert.deepEqual(normalized(await snapshot(win)), normalized(defaultBaseline));
    }, { additionalArguments });
  });
  assert.deepEqual(cases.map(value => value.name), requiredCases);
}

let finished = false;
const deadline = setTimeout(() => finish(new Error('Session hardware profile acceptance deadline exceeded')), 150000);
main().then(() => finish(null), error => finish(error));
async function finish(error) {
  if (finished) return; finished = true; clearTimeout(deadline);
  let cleanupError;
  try {
    for (const child of children) child.kill();
    await until(() => children.size === 0, 'child cleanup', 5000);
    await Promise.all([...sessions].map(ses => ses.serviceWorkers._stopAllWorkers()));
    await destroyWindows([...windows]);
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await until(() => sockets.size === 0, 'socket cleanup');
  } catch (failure) { cleanupError = failure; }
  ipcMain.removeListener('session-hardware-preload', onPreload);
  const cleanup = { windowsRemaining: BrowserWindow.getAllWindows().length, webContentsRemaining: webContents.getAllWebContents().length,
    childrenRemaining: children.size, socketsRemaining: sockets.size, pendingReportsRemaining: pending.size, serverClosed: !server || !server.listening };
  if (!error && !cleanupError && (cleanup.windowsRemaining || cleanup.webContentsRemaining || cleanup.childrenRemaining || cleanup.socketsRemaining || cleanup.pendingReportsRemaining || !cleanup.serverClosed)) cleanupError = new Error('Hardware fixture resources remain');
  const summary = { suite: 'session-hardware-profile', status: error || cleanupError ? 'failed' : 'passed',
    platform: process.platform, architecture: process.arch, runtimeVersions: process.versions, requiredCases, cases, childPhases,
    sandboxDisabled: app.commandLine.hasSwitch('no-sandbox'), sandboxSecurityValidated: false, testRequestsLocalOnly: true,
    defaultBaseline, headerProbes, workerProbes, cleanup, coverage: { scopes: ['window', 'oopif', 'dedicated-worker', 'shared-worker', 'service-worker'],
      workerMaxTouchPointsAbsent: true, workerClientHints: 'recorded-not-asserted', internalNullFramePrefetchBranch: 'not-instrumented',
      actualPhysicalHardware: 'not-tested', touchInput: 'not-tested', ipv6: 'not-tested' },
    ...(error || cleanupError ? { error: String((error || cleanupError).stack || error || cleanupError) } : {}) };
  const value = JSON.stringify(summary);
  if (process.env.SESSION_HARDWARE_PROFILE_REPORT) fs.writeFileSync(process.env.SESSION_HARDWARE_PROFILE_REPORT, value + '\n');
  process.stdout.write(value + '\n'); app.exit(summary.status === 'passed' ? 0 : 1);
}
