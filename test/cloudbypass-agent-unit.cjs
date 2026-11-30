// Exercises the real foundation JS wrappers with a controlled native boundary.
// Native routing/painting/OS focus still require the matching Electron runtime tests.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function fixture() {
  const frames = new Map();
  class NativeContents extends EventEmitter {
    constructor() {
      super();
      this.id = 7;
      this.events = [];
      this.activations = [];
      this.sequences = [];
      this.mainFrame = { processId: 11, routingId: 13, url: 'https://fixture.test/' };
      this.mainFrame.top = this.mainFrame;
      this.mainFrame.framesInSubtree = [this.mainFrame];
      this.focusedFrame = this.mainFrame;
      frames.set('11:13', this.mainFrame);
    }
    isDestroyed() { return false; }
    _setAgentInputActive(active) { this.activations.push(active); }
    async _flushAgentInput() {}
    async dispatchMouseEvent(event) {
      this.events.push({ kind: 'mouse', ...event });
      if (this.failMouseType === event.type) throw new Error('NATIVE_MOUSE_FAILURE');
    }
    async dispatchKeyEvent(event) { this.events.push({ kind: 'key', ...event }); }
    async dispatchTouchEvent(event) { this.events.push({ kind: 'touch', ...event }); }
    async querySelectorAcrossDocuments() {
      return { backendNodeId: 19, documentId: 17, frameProcessId: 11, frameRoutingId: 13,
        tagName: 'INPUT', bounds: { x: 20, y: 40, width: 100, height: 60 }, x: 10, y: 20, width: 50, height: 30 };
    }
    async _prepareAgentTarget(...args) {
      this.preparation = args;
      return { tagName: 'INPUT', bounds: { x: 20, y: 40, width: 100, height: 60 },
        x: 10, y: 20, width: 50, height: 30, deviceScaleFactor: 2, documentToken: 'document-token' };
    }
    async _getAgentFrameData() {
      return JSON.stringify({ documentId: 17, elements: [{ backendNodeId: 19, role: 'textbox',
        name: 'Account', text: '', labelText: 'User', disabled: false }], truncated: false });
    }
    async _runInputSequence(steps, options, id) {
      this.sequences.push({ steps: structuredClone(steps), options: structuredClone(options), id });
      if (this.sequenceGate) await this.sequenceGate;
      return { status: 'completed', reason: '', dispatchedCount: steps.length, mouseCount: steps.length,
        keyCount: 0, lastDispatchedIndex: steps.length - 1, stoppedIndex: null, executionMs: 1,
        lateness: { p50: 0, p95: 0, p99: 0, max: 0 }, cleanup: { dispatched: 0, failed: 0 } };
    }
    _cancelInputSequence(id) { this.cancelled = id; }
  }
  const source = readFileSync(path.join(__dirname, '../lib/browser/api/web-contents.ts'), 'utf8');
  const helper = source.slice(source.indexOf('function getWebFrame('), source.indexOf('WebContents.prototype.sendToFrame'));
  const wrappers = source.slice(source.indexOf('// Native Agent automation:'));
  const context = vm.createContext({ WebContents: NativeContents,
    webFrameMain: { fromId: (process, routing) => frames.get(`${process}:${routing}`) },
    setTimeout, clearTimeout, performance, structuredClone, AbortSignal, Buffer, Error, TypeError, RangeError });
  vm.runInContext(stripTypeScriptTypes(helper + wrappers), context, { filename: 'cloudbypass-agent-wrappers.js' });
  return new NativeContents();
}

const move = (x = 2) => ({ kind: 'mouse', type: 'mouseMoved', atMs: 0, position: { x, y: 3 } });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('foundation input uses explicit coordinates and releases temporary activation', async () => {
  const contents = fixture();
  await assert.rejects(contents.dispatchMouseEvent({ type: 'mouseMoved', x: 1, y: 2 }), /position or offset/);
  const result = await contents.dispatchMouseEvent({ type: 'mouseMoved', position: { x: 4, y: 5 } });
  assert.equal(result.status, 'dispatched');
  assert.equal(contents.events[0].x, 4);
  assert.equal(contents.events[0].y, 5);
  assert.equal(contents.events[0].position, undefined);
  assert.deepEqual(contents.activations, [true, false]);
});

test('cross-document targets retain document identity and normalize local geometry', async () => {
  const contents = fixture();
  const match = await contents.querySelectorAcrossDocuments('input');
  assert.equal(match.target.documentId, 17);
  assert.equal(match.target.webContentsId, contents.id);
  const result = await contents.dispatchMouseEvent({ type: 'mouseMoved', target: match.target, offset: { x: 4, y: 5 } });
  assert.equal(result.status, 'dispatched');
  assert.equal(contents.events[0]._agentDocumentToken, 'document-token');
  assert.equal(contents.events[0]._agentLocalX, 14);
  assert.equal(contents.events[0]._agentLocalY, 25);
  assert.deepEqual(contents.preparation.slice(0, 4), [11, 13, 17, 19]);
  assert.equal(contents.activations.at(-1), false);
});

test('invalid and already-aborted batches never cross the native boundary', async () => {
  const contents = fixture();
  await assert.rejects(contents.dispatchInputSequence([move(), { ...move(), atMs: -1 }]));
  await assert.rejects(contents.dispatchInputSequence([{ ...move(), timestamp: 1 }]));
  const controller = new AbortController();
  controller.abort();
  const result = await contents.dispatchInputSequence([move()], { signal: controller.signal });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reason, 'ABORTED');
  assert.equal(contents.sequences.length, 0);
});

test('queued batches copy caller data and cancellation prevents native dispatch', async () => {
  const contents = fixture();
  let release;
  contents.sequenceGate = new Promise((resolve) => { release = resolve; });
  const first = contents.dispatchInputSequence([move()]);
  await tick();
  const steps = [move(8)];
  const second = contents.dispatchInputSequence(steps);
  steps[0].position.x = 999;
  const controller = new AbortController();
  const cancelled = contents.dispatchInputSequence([move()], { signal: controller.signal });
  controller.abort();
  assert.equal((await cancelled).status, 'cancelled');
  release();
  assert.equal((await first).status, 'completed');
  assert.equal((await second).status, 'completed');
  assert.equal(contents.sequences.length, 2);
  assert.equal(contents.sequences[1].steps[0].x, 8);
});

test('navigation fences queued input from the previous document', async () => {
  const contents = fixture();
  let release;
  contents.sequenceGate = new Promise((resolve) => { release = resolve; });
  const running = contents.dispatchInputSequence([move()]);
  await tick();
  const queued = contents.dispatchInputSequence([move()]);
  contents.emit('did-frame-navigate', {}, 'https://next.test/', 200, 'OK', true, 11, 13);
  assert.equal((await queued).reason, 'DOCUMENT_CHANGED');
  release();
  await running;
  assert.equal(contents.sequences.length, 1);
});

test('snapshot coverage stays partial when frame limits truncate scanning', async () => {
  const contents = fixture();
  contents.mainFrame.framesInSubtree.push({ processId: 23, routingId: 29, url: 'https://child.test/' });
  const snapshot = await contents.getAgentSnapshot({ maxFrames: 1 });
  assert.equal(snapshot.complete, false);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.frames[1].reason, 'MAX_FRAMES');
  assert.equal(snapshot.elements[0].target.documentId, 17);
  const matches = await contents.findAgentElements({ role: 'textbox', name: 'Account' }, { maxFrames: 1 });
  assert.equal(matches.elements.length, 1);
});

test('failed standalone press releases owned input and the temporary lease', async () => {
  const contents = fixture();
  contents.failMouseType = 'mousePressed';
  const result = await contents.dispatchMouseEvent({ type: 'mousePressed', position: { x: 4, y: 5 }, button: 'left' });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'NATIVE_MOUSE_FAILURE');
  assert.deepEqual(contents.events.map((event) => event.type), ['mousePressed', 'mouseReleased']);
  assert.equal(contents.activations.at(-1), false);
});

test('legacy foundation clickSelector resolves void and rejects failed clicks', async () => {
  const contents = fixture();
  const result = await contents.clickSelector('input');
  assert.equal(result, undefined);
  assert.equal(contents.events.length, 2);
  assert.equal(contents.events[0].modifiers, 0);
  await assert.rejects(contents.clickSelector(''), /selector/);
  contents.querySelectorAcrossDocuments = async () => null;
  await assert.rejects(contents.clickSelector('missing'), /No node found/);
});
