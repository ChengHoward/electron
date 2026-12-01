// Local-only native acceptance. Run with an actual .2 Electron executable.
// This fixture deliberately fails on the frozen .1 runtime.
const { app, BrowserWindow, ipcMain, session, webContents } = require('electron');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const capture = require('./capture.cjs');

const requiredCases = [
  'environment-validation-atomic',
  'environment-partition-path-conflicts',
  'environment-snapshot-is-detached',
  'environment-first-preload-inline-and-dst',
  'environment-two-session-process-isolation',
  'environment-network-languages',
  'environment-oopif-inheritance',
  'environment-dedicated-and-nested-workers',
  'environment-shared-worker-isolation',
  'environment-service-worker-isolation',
  'environment-service-worker-cold-start',
  'environment-renderer-restart-and-reuse',
  'environment-ua-conflict-atomic',
  'environment-devtools-lock-and-legacy-defaults',
  'environment-persistent-app-restart-without-window',
  'environment-single-process-rejected',
  'environment-reserved-startup-arguments'
];
const root = process.env.ELECTRON_TEST_USER_DATA || app.getPath('userData');
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
if (process.env.ELECTRON_TEST_USER_DATA) app.setPath('userData', root);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('site-per-process');
app.on('window-all-closed', () => {});
const profiles = {
  a: { locale: 'en-US', languages: ['en-US', 'en'], timezoneId: 'America/New_York' },
  b: { locale: 'de-DE', languages: ['de-DE', 'de'], timezoneId: 'Asia/Tokyo' }
};
const cases = [];
const reports = new Map();
const preloads = new Map();
const pendingReports = new Set();
const sessions = [];
const childProcesses = new Set();
const childPhases = [];
let server;
let origin;
let a;
let b;
let wa;
let wb;
let mainDefaults;
ipcMain.on('session-environment-preload', (event, snapshot) => preloads.set(event.sender.id, snapshot));

function validate(snapshot, profile) {
  assert.equal(snapshot.locale, profile.locale);
  assert.equal(snapshot.numberLocale, profile.locale);
  assert.equal(snapshot.timezoneId, profile.timezoneId);
  assert.equal(snapshot.language, profile.languages[0]);
  assert.deepEqual(snapshot.languages, profile.languages);
  const offsets = profile.timezoneId === 'America/New_York' ? [300, 240] : [-540, -540];
  assert.deepEqual([snapshot.winterOffset, snapshot.summerOffset], offsets);
  assert.equal(snapshot.number, profile.locale === 'en-US' ? '1,234.5' : '1.234,5');
}

function validateHeaders(headers, profile) {
  assert.equal(headers['accept-language'].split(',')[0], profile.languages[0]);
  assert.match(headers['accept-language'], new RegExp('^' + profile.languages[0] + ',' + profile.languages[1] + ';q='));
}

async function destroyWindowsAndWait(windows, timeoutMs = 5000) {
  const contents = windows.map((window) => window.webContents);
  const ids = contents.map((value) => value.id);
  const listeners = [];
  let timer;
  try {
    const done = Promise.all(contents.map((value) => {
      if (value.isDestroyed()) return Promise.resolve();
      return new Promise((resolve) => {
        const listener = () => resolve();
        listeners.push([value, listener]);
        value.once('destroyed', listener);
      });
    }));
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('WebContents destroy timeout: ' + ids.join(','))), timeoutMs);
    });
    for (const window of windows) if (!window.isDestroyed()) window.destroy();
    await Promise.race([done, expired]);
  } finally {
    clearTimeout(timer);
    for (const [value, listener] of listeners) value.removeListener('destroyed', listener);
  }
}

async function preloadSnapshot(window) {
  const deadline = Date.now() + 3000;
  while (!preloads.has(window.webContents.id) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(preloads.has(window.webContents.id), 'Preload must report before acceptance');
  return preloads.get(window.webContents.id);
}

async function run(name, callback) {
  assert.equal(name, requiredCases[cases.length]);
  try {
    await callback();
    cases.push({ name, status: 'passed', ok: true });
  } catch (error) {
    cases.push({ name, status: 'failed', ok: false, error: String(error.stack || error) });
    throw error;
  }
}

function createWindow(ses, preload = false) {
  return new BrowserWindow({
    show: false,
    webPreferences: {
      session: ses,
      sandbox: !preload,
      contextIsolation: true,
      ...(preload ? { preload: path.join(__dirname, 'preload.cjs') } : {})
    }
  });
}

async function snapshot(window) {
  return window.webContents.executeJavaScript('(' + capture.toString() + ')()');
}

function reportCount(tenant) {
  return (reports.get(tenant) || []).length;
}
async function waitReport(tenant, after) {
  const response = await fetch(origin + '/wait-worker-report?tenant=' + tenant + '&after=' + after);
  assert.equal(response.status, 200);
  return response.json();
}

async function child(mode, after = 0) {
  const childRoot = path.join(root, mode === 'single-process' ? 'single-process-child' : 'restart-child');
  fs.mkdirSync(path.join(childRoot, 'user-data'), { recursive: true });
  const args = [];
  if (app.commandLine.hasSwitch('no-sandbox')) args.push('--no-sandbox');
  if (app.commandLine.hasSwitch('disable-dev-shm-usage')) args.push('--disable-dev-shm-usage');
  if (mode === 'single-process') args.push('--single-process');
  args.push(path.join(__dirname, 'restart-child.cjs'), mode, origin, childRoot, String(after));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_TEST_USER_DATA;
  const processChild = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  childProcesses.add(processChild);
  let stdout = '';
  let stderr = '';
  processChild.stdout.on('data', (data) => {
    stdout += data;
  });
  processChild.stderr.on('data', (data) => {
    stderr += data;
  });
  const result = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      processChild.kill();
      reject(new Error('Child fixture timed out'));
    }, 20000);
    processChild.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    processChild.once('close', (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    });
  });
  childProcesses.delete(processChild);
  assert.equal(result.code, 0, stderr);
  assert.equal(result.signal, null);
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.startsWith('{'));
  assert.equal(lines.length, 1, stdout);
  const value = JSON.parse(lines[0]);
  assert.equal(value.status, 'passed');
  assert.equal(value.mode, mode);
  assert.equal(value.electron, process.versions.electron);
  childPhases.push({ mode, exitCode: result.code, signal: result.signal, report: value });
  return value;
}

async function startServer() {
  const source = capture.toString();
  server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/worker-report') {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
        if (body.length > 65536) request.destroy();
      });
      request.on('end', () => {
        const report = JSON.parse(body);
        report.headers = request.headers;
        const existing = reports.get(report.tenant) || [];
        existing.push(report);
        reports.set(report.tenant, existing);
        response.end('ok');
        for (const pending of pendingReports) pending();
      });
      return;
    }
    if (url.pathname === '/wait-worker-report') {
      const tenant = url.searchParams.get('tenant');
      const after = Number(url.searchParams.get('after'));
      const timer = setTimeout(() => {
        pendingReports.delete(check);
        response.writeHead(504).end();
      }, 8000);
      const check = () => {
        const values = reports.get(tenant) || [];
        if (values.length > after && !response.writableEnded) {
          clearTimeout(timer);
          pendingReports.delete(check);
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify(values.at(-1)));
        }
      };
      pendingReports.add(check);
      response.on('close', () => {
        clearTimeout(timer);
        pendingReports.delete(check);
      });
      check();
      return;
    }
    response.setHeader('Cache-Control', 'no-store');
    if (url.pathname === '/echo') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(request.headers));
      return;
    }
    if (url.pathname === '/worker.js') {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(`const capture=${source}; onmessage=async()=>{
        const nested = await new Promise(resolve=>{ const worker=new Worker('/nested.js');
          worker.onmessage=e=>{resolve(e.data);worker.terminate()};worker.postMessage(0) });
        postMessage({self:capture(),headers:await (await fetch('/echo')).json(),nested}); };`);
      return;
    }
    if (url.pathname === '/nested.js') {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(
        `onmessage=async()=>postMessage({snapshot:(${source})(),headers:await(await fetch('/echo')).json()})`
      );
      return;
    }
    if (url.pathname === '/shared.js') {
      response.setHeader('Content-Type', 'text/javascript');
      response.end(`onconnect=e=>{const port=e.ports[0];port.onmessage=async()=>port.postMessage({snapshot:(${source})(),
        headers:await(await fetch('/echo')).json()});port.start()}`);
      return;
    }
    if (url.pathname === '/sw.js') {
      response.setHeader('Content-Type', 'text/javascript');
      response.setHeader('Service-Worker-Allowed', '/');
      response.end(`const capture=${source};const tenant=new URL(location.href).searchParams.get('tenant');
        const startup=fetch('/worker-report',{method:'POST',body:JSON.stringify({tenant,snapshot:capture()})});
        oninstall=e=>e.waitUntil(Promise.all([startup,skipWaiting()]));
        onactivate=e=>e.waitUntil(clients.claim());
        onmessage=e=>e.ports[0].postMessage(capture());`);
      return;
    }
    response.setHeader('Content-Type', 'text/html');
    response.end(`<script>window.inline=(${source})();</script><body>local environment fixture</body>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
}

async function main() {
  await app.whenReady();
  mainDefaults = {
    date: new Intl.DateTimeFormat().resolvedOptions(),
    number: new Intl.NumberFormat().resolvedOptions()
  };
  await startServer();
  await run(requiredCases[0], async () => {
    const invalid = [
      null,
      () => {},
      {},
      { ...profiles.a, extra: true },
      { ...profiles.a, extra: undefined },
      { ...profiles.a, extra: () => {} },
      { ...profiles.a, [Symbol('extra')]: true },
      { ...profiles.a, locale: undefined },
      { ...profiles.a, locale: 'en_US' },
      { ...profiles.a, languages: [] },
      { ...profiles.a, languages: Object.assign(['en-US', 'en'], { extra: true }) },
      { ...profiles.a, languages: Object.assign(new Array(2), { 0: 'en-US' }) },
      { ...profiles.a, languages: ['en', 'EN'] },
      { ...profiles.a, languages: ['en;q=0.9'] },
      { ...profiles.a, timezoneId: 'not/a-zone' },
      { ...profiles.a, timezoneId: 'Etc/Unknown' },
      { ...profiles.a, timezoneId: 'GMT+03:00' }
    ];
    for (const [index, environment] of invalid.entries()) {
      const name = 'invalid-' + index;
      assert.throws(() => session.fromPartition(name, { environment }), /environment/);
      const clean = session.fromPartition(name, { environment: profiles.a });
      assert.deepEqual(clean.getEnvironment(), profiles.a);
    }
    assert.equal(session.fromPartition('undefined-environment', { environment: undefined }).getEnvironment(), null);
    const rawPath = path.join(root, 'invalid-raw-environment');
    assert.throws(() => session.fromPath(rawPath, { environment: () => {} }), /environment/);
    assert.deepEqual(session.fromPath(rawPath, { environment: profiles.a }).getEnvironment(), profiles.a);
    const marker = new Error('environment getter must propagate');
    assert.throws(
      () =>
        session.fromPartition('throwing-environment', {
          get environment() {
            throw marker;
          }
        }),
      (error) => error === marker
    );
    assert.deepEqual(
      session.fromPartition('throwing-environment', { environment: profiles.a }).getEnvironment(),
      profiles.a
    );
    assert.throws(
      () =>
        session.fromPartition('throwing-environment-keys', {
          environment: new Proxy(
            {},
            {
              ownKeys() {
                throw marker;
              }
            }
          )
        }),
      (error) => error === marker
    );
    assert.deepEqual(
      session.fromPartition('throwing-environment-keys', { environment: profiles.a }).getEnvironment(),
      profiles.a
    );
    let reads = 0;
    const once = session.fromPartition('environment-single-getter-read', {
      environment: {
        ...profiles.a,
        get locale() {
          reads++;
          return profiles.a.locale;
        }
      }
    });
    assert.equal(reads, 1);
    assert.deepEqual(once.getEnvironment(), profiles.a);
  });
  await run(requiredCases[1], async () => {
    a = session.fromPartition('environment-a', { environment: profiles.a });
    b = session.fromPartition('environment-b', { environment: profiles.b });
    sessions.push(a, b);
    assert.equal(session.fromPartition('environment-a'), a);
    assert.equal(session.fromPartition('environment-a', { environment: profiles.a }), a);
    assert.throws(() => session.fromPartition('environment-a', { environment: profiles.b }), /frozen/);
    session.fromPartition('old-unconfigured');
    assert.throws(() => session.fromPartition('old-unconfigured', { environment: profiles.a }), /frozen/);
    const directory = path.join(root, 'from-path');
    const byPath = session.fromPath(directory, { environment: profiles.a });
    assert.equal(session.fromPath(directory), byPath);
    assert.equal(session.fromPath(directory, { environment: profiles.a }), byPath);
    assert.throws(() => session.fromPath(directory, { environment: profiles.b }), /frozen/);
    const oldPath = path.join(root, 'old-path');
    session.fromPath(oldPath);
    assert.throws(() => session.fromPath(oldPath, { environment: profiles.a }), /frozen/);
  });
  await run(requiredCases[2], async () => {
    const value = a.getEnvironment();
    value.languages.push('fr');
    value.locale = 'fr';
    value.timezoneId = 'UTC';
    assert.deepEqual(a.getEnvironment(), profiles.a);
    assert.notEqual(a.getEnvironment().languages, a.getEnvironment().languages);
  });
  await run(requiredCases[3], async () => {
    wa = createWindow(a, true);
    wb = createWindow(b);
    await Promise.all([wa.loadURL(origin), wb.loadURL(origin)]);
    validate(await preloadSnapshot(wa), profiles.a);
    validate(await wa.webContents.executeJavaScript('window.inline'), profiles.a);
    validate(await wb.webContents.executeJavaScript('window.inline'), profiles.b);
  });
  await run(requiredCases[4], async () => {
    assert.notEqual(wa.webContents.getOSProcessId(), wb.webContents.getOSProcessId());
    for (let index = 0; index < 3; index++) {
      const values = await Promise.all([snapshot(wa), snapshot(wb)]);
      validate(values[0], profiles.a);
      validate(values[1], profiles.b);
    }
    assert.deepEqual(
      { date: new Intl.DateTimeFormat().resolvedOptions(), number: new Intl.NumberFormat().resolvedOptions() },
      mainDefaults
    );
  });
  await run(requiredCases[5], async () => {
    for (const [window, ses, profile] of [
      [wa, a, profiles.a],
      [wb, b, profiles.b]
    ]) {
      const page = await window.webContents.executeJavaScript(`fetch('/echo').then(r=>r.json())`);
      const network = await (await ses.fetch(origin + '/echo')).json();
      assert.equal(page['accept-language'], network['accept-language']);
      validateHeaders(page, profile);
    }
  });
  await run(requiredCases[6], async () => {
    for (const [window, profile] of [
      [wa, profiles.a],
      [wb, profiles.b]
    ]) {
      const remote = origin.replace('127.0.0.1', 'localhost') + '/frame';
      await window.webContents.executeJavaScript(`new Promise((resolve,reject)=>{
        const frame=document.createElement('iframe');frame.src=${JSON.stringify(remote)};
        frame.onload=()=>resolve();frame.onerror=reject;document.body.appendChild(frame);})`);
      const frame = window.webContents.mainFrame.frames.find((value) => value.url === remote);
      assert.ok(frame);
      assert.notEqual(frame.processId, window.webContents.mainFrame.processId);
      validate(await frame.executeJavaScript('(' + capture.toString() + ')()'), profile);
    }
  });
  await run(requiredCases[7], async () => {
    for (const [window, profile] of [
      [wa, profiles.a],
      [wb, profiles.b]
    ]) {
      const value = await window.webContents.executeJavaScript(`new Promise((resolve,reject)=>{
        const worker=new Worker('/worker.js');worker.onerror=reject;worker.onmessage=e=>{
          worker.terminate();resolve(e.data)};worker.postMessage(0)})`);
      validate(value.self, profile);
      validateHeaders(value.headers, profile);
      validate(value.nested.snapshot, profile);
      validateHeaders(value.nested.headers, profile);
    }
  });
  await run(requiredCases[8], async () => {
    for (const [window, profile] of [
      [wa, profiles.a],
      [wb, profiles.b]
    ]) {
      const value = await window.webContents.executeJavaScript(`new Promise((resolve,reject)=>{
        const worker=new SharedWorker('/shared.js','same-origin-same-name');worker.onerror=reject;
        worker.port.onmessage=e=>{worker.port.close();resolve(e.data)};worker.port.start();worker.port.postMessage(0)})`);
      validate(value.snapshot, profile);
      validateHeaders(value.headers, profile);
    }
  });
  await run(requiredCases[9], async () => {
    for (const [window, profile, tenant] of [
      [wa, profiles.a, 'a'],
      [wb, profiles.b, 'b']
    ]) {
      const value = await window.webContents.executeJavaScript(`(async()=>{
        await navigator.serviceWorker.register('/sw.js?tenant=${tenant}',{scope:'/'});
        const registration=await navigator.serviceWorker.ready;
        return new Promise(resolve=>{const channel=new MessageChannel();channel.port1.onmessage=e=>resolve(e.data);
          registration.active.postMessage(0,[channel.port2])});})()`);
      validate(value, profile);
    }
  });
  await run(requiredCases[10], async () => {
    await Promise.all([a.serviceWorkers._stopAllWorkers(), b.serviceWorkers._stopAllWorkers()]);
    await destroyWindowsAndWait([wa, wb]);
    assert.equal(
      webContents.getAllWebContents().filter((value) => value.session === a || value.session === b).length,
      0
    );
    for (const [ses, profile, tenant] of [
      [a, profiles.a, 'a'],
      [b, profiles.b, 'b']
    ]) {
      const before = reportCount(tenant);
      await ses.serviceWorkers.startWorkerForScope(origin + '/');
      const report = await waitReport(tenant, before);
      validate(report.snapshot, profile);
      validateHeaders(report.headers, profile);
    }
  });
  await run(requiredCases[11], async () => {
    wa = createWindow(a, true);
    wb = createWindow(b);
    await Promise.all([wa.loadURL(origin), wb.loadURL(origin)]);
    validate(await snapshot(wa), profiles.a);
    validate(await snapshot(wb), profiles.b);
    const gone = new Promise((resolve) => wa.webContents.once('render-process-gone', resolve));
    preloads.delete(wa.webContents.id);
    wa.webContents.forcefullyCrashRenderer();
    await gone;
    await wa.loadURL(origin + '/restarted');
    validate(await snapshot(wa), profiles.a);
    validate(await preloadSnapshot(wa), profiles.a);
    const same = createWindow(a);
    await same.loadURL(origin + '/same-session');
    validate(await snapshot(same), profiles.a);
    same.destroy();
    validate(await snapshot(wb), profiles.b);
  });
  await run(requiredCases[12], async () => {
    const sessionUA = a.getUserAgent();
    const pageUA = wa.webContents.getUserAgent();
    assert.throws(() => a.setUserAgent('must-not-apply', { acceptLanguage: 'fr' }), /conflicts/);
    assert.throws(() => wa.webContents.setUserAgent('must-not-apply', { acceptLanguage: 'fr' }), /conflicts/);
    assert.equal(a.getUserAgent(), sessionUA);
    assert.equal(wa.webContents.getUserAgent(), pageUA);
    a.setUserAgent(sessionUA, { acceptLanguage: 'en-US,en;q=0.9' });
    wa.webContents.setUserAgent(pageUA, { acceptLanguage: 'en-US,en' });
    validate(await snapshot(wa), profiles.a);
  });
  await run(requiredCases[13], async () => {
    wa.webContents.debugger.attach('1.3');
    for (const [command, parameters] of [
      ['Emulation.setTimezoneOverride', { timezoneId: 'UTC' }],
      ['Emulation.setTimezoneOverride', { timezoneId: '' }],
      ['Emulation.setLocaleOverride', { locale: 'fr' }],
      ['Emulation.setLocaleOverride', {}],
      ['Emulation.setUserAgentOverride', { userAgent: 'must-not-apply', acceptLanguage: 'fr' }]
    ])
      await assert.rejects(wa.webContents.debugger.sendCommand(command, parameters), /locked/);
    await wa.webContents.debugger.sendCommand('Emulation.disable');
    wa.webContents.debugger.detach();
    validate(await snapshot(wa), profiles.a);
    const headers = await (await a.fetch(origin + '/echo')).json();
    assert.match(headers['accept-language'], /^en-US,en;q=/);
    const legacy = session.fromPartition('native-defaults');
    assert.equal(legacy.getEnvironment(), null);
    const window = createWindow(legacy);
    await window.loadURL(origin);
    const before = await snapshot(window);
    window.webContents.debugger.attach('1.3');
    await window.webContents.debugger.sendCommand('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
    assert.equal((await snapshot(window)).winterOffset, 0);
    await window.webContents.debugger.sendCommand('Emulation.setTimezoneOverride', { timezoneId: '' });
    assert.equal((await snapshot(window)).timezoneId, before.timezoneId);
    window.webContents.debugger.detach();
    window.destroy();
  });
  await run(requiredCases[14], async () => {
    await child('register', reportCount('restart'));
    const after = reportCount('restart');
    const value = await child('start', after);
    assert.equal(value.windows, 0);
    assert.equal(value.webContents, 0);
    validate(value.workerReport.snapshot, profiles.a);
    validateHeaders(value.workerReport.headers, profiles.a);
    assert.deepEqual(value.environment, profiles.a);
  });
  await run(requiredCases[15], async () => {
    await child('single-process');
  });
  await run(requiredCases[16], async () => {
    const additionalArguments = ['--ordinary-argument=preserved'];
    for (const prefix of ['--', '-', '/']) {
      for (const [field, value] of [
        ['locale', 'fr-FR'],
        ['languages', 'fr-FR,fr'],
        ['timezone', 'not/a-zone']
      ]) {
        additionalArguments.push(prefix + 'electron-session-environment-' + field + '=' + value);
        additionalArguments.push(prefix + ('electron-session-environment-' + field).toUpperCase() + '=' + value);
      }
    }
    const baseline = createWindow(session.fromPartition('arguments-baseline'));
    await baseline.loadURL(origin);
    const defaults = await snapshot(baseline);
    const unconfigured = new BrowserWindow({
      show: false,
      webPreferences: {
        session: session.fromPartition('arguments-unconfigured'),
        sandbox: true,
        additionalArguments
      }
    });
    const configured = new BrowserWindow({
      show: false,
      webPreferences: {
        session: a,
        sandbox: true,
        additionalArguments
      }
    });
    await Promise.all([unconfigured.loadURL(origin), configured.loadURL(origin)]);
    assert.deepEqual(await snapshot(unconfigured), defaults);
    validate(await snapshot(configured), profiles.a);
    baseline.destroy();
    unconfigured.destroy();
    configured.destroy();
  });
  assert.deepEqual(
    cases.map((value) => value.name),
    requiredCases
  );
}

const deadline = setTimeout(() => {
  process.stderr.write('Session environment acceptance deadline exceeded\n');
  app.exit(1);
}, 120000);
main().then(
  () => finish(null),
  (error) => finish(error)
);
async function finish(error) {
  clearTimeout(deadline);
  let cleanupError;
  try {
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    for (const ses of sessions) await ses.serviceWorkers._stopAllWorkers();
    for (const processChild of childProcesses) processChild.kill();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  } catch (failure) {
    cleanupError = failure;
  }
  const summary = {
    suite: 'session-environment',
    status: error || cleanupError ? 'failed' : 'passed',
    platform: process.platform,
    architecture: process.arch,
    runtimeVersions: process.versions,
    sandboxDisabled: app.commandLine.hasSwitch('no-sandbox'),
    testRequestsLocalOnly: true,
    requiredCases,
    cases,
    childPhases,
    cleanup: {
      windowsRemaining: BrowserWindow.getAllWindows().length,
      childrenRemaining: childProcesses.size,
      serverClosed: !server || !server.listening
    },
    ...(error || cleanupError ? { error: String((error || cleanupError).stack) } : {})
  };
  const output = JSON.stringify(summary);
  const reportPath = process.env.SESSION_ENVIRONMENT_REPORT || process.env.ELECTRON_ENVIRONMENT_REPORT;
  if (reportPath) fs.writeFileSync(reportPath, output + '\n');
  process.stdout.write(output + '\n');
  app.exit(summary.status === 'passed' ? 0 : 1);
}
