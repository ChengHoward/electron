'use strict';
// Pure Node wrapper checks. They are deliberately not native acceptance.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const compiler = process.argv[2];
if (!compiler) throw new Error('Provide an explicit TypeScript module path');
const ts = require(path.resolve(compiler));
const source = path.resolve(__dirname, '../../../../lib/browser/api/response-body-observer.ts');
const emitted = ts.transpileModule(fs.readFileSync(source, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
const compiled = new Module(source, module);
compiled.filename = source; compiled.paths = Module._nodeModulePaths(path.dirname(source));
compiled._compile(emitted.outputText, source);
const create = compiled.exports.createResponseBodyObserver;

function native(format = 'bytes', events = []) {
  let resolve;
  const mock = { closed: 0, destroyed: false, reads: 0,
    isDestroyed() { return this.destroyed; },
    _startResponseBodyObservation(options) { this.options = options; return { id: 'private-id', format }; },
    _readResponseBodyObservation(id) { assert.equal(id, 'private-id'); this.reads++; return events.length ? Promise.resolve(events.shift()) : new Promise(done => { resolve = done; }); },
    _closeResponseBodyObservation(id) { assert.equal(id, 'private-id'); this.closed++; resolve?.(null); }
  };
  return mock;
}
const start = { type: 'response-start', responseId: 'one', url: 'http://127.0.0.1/body', method: 'GET', mimeType: 'text/plain', statusCode: 200, documentToken: 'doc', contentDecoding: 'none-required' };
const end = { type: 'response-end', responseId: 'one', complete: true, reason: 'complete', capturedBytes: 4, networkError: 0 };
const results = [];
async function check(name, fn) { await fn(); results.push({ name, ok: true }); }
(async () => {
  await check('byte-chunks-preserve-buffer-and-response-metadata', async () => {
    const data = Buffer.from([0, 255, 1]); const n = native('bytes', [start, { type: 'chunk', responseId: 'one', sequence: 0, data }, end]);
    const observer = create(n, { urls: ['http://*'] });
    assert.deepEqual((await observer.next()).value, start);
    assert.equal((await observer.next()).value.data, data);
    assert.equal((await observer.next()).value.complete, true); observer.close();
    assert.equal(n.closed, 1);
  });
  await check('utf8-split-multibyte-sequence-is-streamed', async () => {
    const data = Buffer.from('🙂'); const n = native('utf8', [start, { type: 'chunk', responseId: 'one', sequence: 0, data: data.subarray(0, 2) }, { type: 'chunk', responseId: 'one', sequence: 1, data: data.subarray(2) }, end]);
    const observer = create(n, { urls: ['http://*'], format: 'utf8' }); await observer.next();
    assert.equal((await observer.next()).value.text, ''); assert.equal((await observer.next()).value.text, '🙂');
    assert.equal((await observer.next()).value.complete, true); observer.close();
  });
  await check('invalid-utf8-is-explicit-and-closes-only-observer', async () => {
    const n = native('utf8', [start, { type: 'chunk', responseId: 'one', sequence: 0, data: Buffer.from([255]) }]);
    const observer = create(n, { urls: ['http://*'], format: 'utf8' }); await observer.next();
    const failure = (await observer.next()).value; assert.equal(failure.complete, false); assert.equal(failure.reason, 'utf8-decoding-error'); assert.equal(n.closed, 1); assert.equal((await observer.next()).done, true);
  });
  await check('trailing-incomplete-utf8-does-not-report-complete', async () => {
    const n = native('utf8', [start, { type: 'chunk', responseId: 'one', sequence: 0, data: Buffer.from([0xf0, 0x9f]) }, end]);
    const observer = create(n, { urls: ['http://*'], format: 'utf8' }); await observer.next(); await observer.next();
    assert.equal((await observer.next()).value.reason, 'utf8-decoding-error'); assert.equal(n.closed, 1);
  });
  await check('close-resolves-pending-read-and-is-idempotent', async () => {
    const n = native(); const observer = create(n, { urls: ['http://*'] }); const pending = observer.next();
    observer.close(); observer.close(); assert.equal((await pending).done, true); assert.equal(n.closed, 1);
  });
  await check('second-pending-read-is-rejected-without-stealing-first', async () => {
    const n = native(); const observer = create(n, { urls: ['http://*'] }); const first = observer.next();
    await assert.rejects(observer.next(), /READ_PENDING/); assert.equal(n.reads, 1); observer.close(); assert.equal((await first).done, true);
  });
  await check('automatic-terminal-event-is-delivered-before-done', async () => {
    const n = native('bytes', [{ type: 'observer-end', reason: 'navigation' }]); const observer = create(n, { urls: ['http://*'] });
    assert.equal((await observer.next()).value.reason, 'navigation'); assert.equal((await observer.next()).done, true); assert.equal(n.closed, 1);
  });
  await check('async-iterator-break-closes-and-does-not-reread-options', async () => {
    const options = { urls: ['http://*'], get format() { throw new Error('wrapper must not read raw options'); } };
    const n = native('bytes', [start]); const observer = create(n, options); assert.equal(n.options, options);
    for await (const event of observer) { assert.equal(event.type, 'response-start'); break; }
    assert.equal(n.closed, 1);
  });
  process.stdout.write(JSON.stringify({ suite: 'response-body-observer-wrapper-unit', status: 'passed', runtime: process.version, results, nativeAcceptance: false }) + '\n');
})().catch(error => { process.stderr.write(String(error.stack || error) + '\n'); process.exitCode = 1; });
