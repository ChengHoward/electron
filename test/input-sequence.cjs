require('./cloudbypass-runtime.cjs');
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app.commandLine.appendSwitch('site-per-process');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'electron-sequence-')));
const results = [];
let win;
let wc;
const fixture = `<style>html,body{margin:0;background:rgb(12,34,56);color:white}input,button{display:block;width:180px;height:30px;margin:8px}iframe{width:240px;height:170px;border:0}</style>
<input id="first" aria-label="First"><input id="second" aria-label="Second"><input disabled id="disabled" aria-label="Disabled"><button id="button">Action</button><div id="plain">Unfocusable</div><div id="host"></div>
<script>
window.events=[];window.steal=false;
const closed=document.querySelector('#host').attachShadow({mode:'closed'});
closed.innerHTML='<input aria-label="Closed" id="closed">';
for(const target of [document,closed]) for(const type of ['mousemove','mousedown','mouseup','click','keydown','keyup','keypress','input','focusin'])target.addEventListener(type,e=>{if(events.length<20000)events.push({type,id:e.target.id,trusted:e.isTrusted,key:e.key,buttons:e.buttons,value:e.target.value})});
document.querySelector('#first').addEventListener('focus',()=>{if(steal)document.querySelector('#second').focus()});
</script>`;
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(
    fixture +
      (req.url === '/'
        ? `<iframe src="/child"></iframe><iframe src="http://localhost:${server.address().port}/child"></iframe>`
        : '')
  );
});
async function check(name, fn) {
  let timer;
  try {
    await Promise.race([
      fn(),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Test timed out')), 18000);
      })
    ]);
    results.push({ name, ok: true });
    console.log('PASS', name);
  } catch (error) {
    results.push({ name, ok: false, error: error.stack });
    console.error('FAIL', name, error);
  } finally {
    clearTimeout(timer);
  }
}
const inspect = (expression) => wc.executeJavaScript(expression);
async function target(name, frame = 'main') {
  const snap = await wc.getAgentSnapshot({ maxNodes: 300 });
  const matched = snap.elements.find(
    (element) =>
      element.name === name &&
      (frame === 'main'
        ? element.target.routingId === wc.mainFrame.routingId && element.target.processId === wc.mainFrame.processId
        : frame === 'cross'
          ? element.target.processId !== wc.mainFrame.processId
          : element.target.processId === wc.mainFrame.processId && element.target.routingId !== wc.mainFrame.routingId)
  );
  assert.ok(matched, `Missing ${name}/${frame}: ${JSON.stringify(snap.frames)}`);
  return matched.target;
}
const mouse = (type, atMs = 0, options = {}) => {
  const { x = 350, y = 60, ...rest } = options;
  return { kind: 'mouse', type, atMs, ...rest, [rest.target ? 'offset' : 'position']: { x, y } };
};
const key = (type, atMs = 0, options = {}) => ({ kind: 'key', type, atMs, ...options });
const moves = (count, duration = 1000) =>
  Array.from({ length: count }, (_, i) =>
    mouse('mouseMoved', (duration * i) / (count - 1), { x: 320 + (i % 200), y: 40 + (i % 100) })
  );
async function completed(steps, options) {
  const result = await wc.dispatchInputSequence(steps, options);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(result.dispatchedCount, steps.length);
  assert.equal(result.lastDispatchedIndex, steps.length - 1);
  assert.equal(result.stoppedIndex, null);
  return result;
}
app
  .whenReady()
  .then(async () => {
    await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
    win = new BrowserWindow({
      show: false,
      frame: false,
      x: 130,
      y: 100,
      width: 720,
      height: 520,
      webPreferences: { sandbox: true }
    });
    wc = win.webContents;
    await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
    await delay(300);
    await check('foundation input methods and coordinate contract', async () => {
      for (const name of ['dispatchInputSequence', 'getAgentSnapshot', 'findAgentElements', 'clickElement']) {
        assert.equal(typeof wc[name], 'function');
      }
      assert.equal(typeof wc.clickSelector, 'function');
      await assert.rejects(wc.dispatchMouseEvent({ type: 'mouseMoved', x: 1, y: 2 }));
    });
    await check('invalid sequences reject before dispatch and remain side effect free', async () => {
      const before = await inspect('events.length');
      for (const steps of [
        [],
        [mouse('mouseMoved', -1)],
        [mouse('mouseMoved', 10), mouse('mouseMoved', 0)],
        [mouse('mouseMoved', 0, { x: NaN })],
        [mouse('mousePressed', 0, { button: 'left' })],
        [key('keyUp', 0, { key: 'A' })],
        [key('char', 0, { text: '\ud800' })],
        [mouse('mouseMoved', 0, { timestamp: 1 })],
        [mouse('mouseMoved', 0, { _sequenceId: 1 })],
        Array(10001).fill(mouse('mouseMoved'))
      ]) {
        await assert.rejects(wc.dispatchInputSequence(steps));
      }
      assert.equal(await inspect('events.length'), before);
      await assert.rejects(wc._runInputSequence([null], {}, 123));
    });
    await check('hidden mixed click and keyboard uses trusted input without activation', async () => {
      const first = await target('First');
      const result = await completed([
        mouse('mousePressed', 0, { target: first, x: 8, y: 8, button: 'left', clickCount: 1 }),
        mouse('mouseReleased', 0, { target: first, x: 8, y: 8, button: 'left', clickCount: 1 }),
        key('keyDown', 0, { target: first, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }),
        key('char', 0, { target: first, text: 'a' }),
        key('keyUp', 0, { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 })
      ]);
      assert.equal(result.mouseCount, 2);
      assert.equal(result.keyCount, 3);
      assert.equal(await inspect("document.querySelector('#first').value"), 'a');
      const events = await inspect('events');
      assert.ok(events.some((e) => e.type === 'click'));
      assert.ok(events.every((e) => e.trusted));
      assert.equal(win.isFocused(), false);
    });
    await check('same-process iframe, OOPIF and closed shadow keyboard targets', async () => {
      for (const [name, frame] of [
        ['First', 'same'],
        ['First', 'cross'],
        ['Closed', 'main']
      ]) {
        const input = await target(name, frame);
        await completed([key('char', 0, { target: input, text: 'Z' })]);
        const snap = await wc.getAgentSnapshot();
        assert.ok(
          snap.elements.some(
            (e) => e.backendNodeId === input.backendNodeId && e.target.processId === input.processId && e.value === 'Z'
          )
        );
      }
      assert.equal(win.isFocused(), false);
    });
    await check('Tab moves focus and keyup/char follows the new focus', async () => {
      const first = await target('First');
      await completed([
        key('keyDown', 0, { target: first, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }),
        key('keyUp', 0, { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }),
        key('char', 0, { text: 'T' })
      ]);
      assert.equal(await inspect('document.activeElement.id'), 'second');
      assert.equal(await inspect("document.querySelector('#second').value"), 'T');
    });
    await check('disabled or unfocusable target fails promptly without typing', async () => {
      const input = await target('Disabled');
      const result = await wc.dispatchInputSequence([key('char', 0, { target: input, text: 'NO' })], {
        focusTimeoutMs: 200
      });
      assert.equal(result.status, 'failed');
      assert.match(result.reason, /DISABLED|FOCUS/);
      assert.equal(result.dispatchedCount, 0);
      assert.ok(result.executionMs < 1000);
      await inspect("document.querySelector('#first').blur();steal=true");
      const stolen = await wc.dispatchInputSequence([key('char', 0, { target: await target('First'), text: 'NO' })], {
        focusTimeoutMs: 200
      });
      assert.equal(stolen.status, 'failed');
      assert.match(stolen.reason, /FOCUS/);
      assert.equal(stolen.dispatchedCount, 0);
      await inspect('steal=false');
    });
    await check('abort releases owned buttons and prevents later scheduled input', async () => {
      const controller = new AbortController();
      const pending = wc.dispatchInputSequence(
        [
          mouse('mousePressed', 0, { button: 'left' }),
          mouse('mouseMoved', 2000),
          mouse('mouseReleased', 2100, { button: 'left' })
        ],
        { signal: controller.signal }
      );
      await delay(120);
      controller.abort();
      const result = await pending;
      assert.equal(result.status, 'cancelled');
      assert.equal(result.reason, 'ABORTED');
      assert.equal(result.dispatchedCount, 1);
      assert.equal(result.cleanup.dispatched, 1);
      assert.equal(result.cleanup.failed, 0);
      assert.ok(result.executionMs < 1000);
      await completed([mouse('mouseMoved')]);
    });
    await check('lost target focus has a finite timeout and never types into the wrong field', async () => {
      const first = await target('First');
      const before = await inspect("document.querySelector('#second').value");
      await inspect(
        "document.querySelector('#first').addEventListener('input',()=>document.querySelector('#second').focus(),{once:true})"
      );
      const result = await wc.dispatchInputSequence(
        [key('char', 0, { target: first, text: 'Q' }), key('char', 0, { target: first, text: 'BAD' })],
        { focusTimeoutMs: 80, maxLatenessMs: 500 }
      );
      assert.equal(result.status, 'failed');
      assert.equal(result.reason, 'FOCUS_TIMEOUT');
      assert.equal(result.dispatchedCount, 1);
      assert.equal(result.stoppedIndex, 1);
      assert.ok(result.executionMs < 700);
      assert.equal(await inspect("document.querySelector('#second').value"), before);
    });
    await check('input arrays are copied before enqueue and already aborted jobs do no work', async () => {
      const blocker = wc.dispatchInputSequence([mouse('mouseMoved', 150)]);
      const steps = [mouse('mouseMoved', 0, { x: 370, y: 65 })];
      const pending = wc.dispatchInputSequence(steps);
      steps[0].position.x = 999;
      steps.push(mouse('mouseMoved'));
      await blocker;
      const result = await pending;
      assert.equal(result.dispatchedCount, 1);
      const controller = new AbortController();
      controller.abort();
      const cancelled = await wc.dispatchInputSequence([mouse('mouseMoved')], { signal: controller.signal });
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.dispatchedCount, 0);
    });
    await check('cross-site click processing barrier completes before following keyboard input', async () => {
      const first = await target('First', 'cross');
      await completed([
        mouse('mousePressed', 0, { target: first, x: 10, y: 10, button: 'left', clickCount: 1 }),
        mouse('mouseReleased', 0, { target: first, x: 10, y: 10, button: 'left', clickCount: 1 }),
        key('char', 0, { text: 'C' })
      ]);
      const snap = await wc.getAgentSnapshot();
      assert.ok(
        snap.elements.some(
          (element) =>
            element.backendNodeId === first.backendNodeId &&
            element.target.processId === first.processId &&
            element.value.includes('C')
        )
      );
    });
    await check('queue cancel, queue timeout and sync conflict are bounded', async () => {
      const first = wc.dispatchInputSequence([mouse('mouseMoved', 350)]);
      await delay(40);
      assert.throws(() => wc.sendInputEvent({ type: 'mouseMove', x: 30, y: 30 }), /INPUT_SEQUENCE_BUSY/);
      const controller = new AbortController();
      const second = wc.dispatchInputSequence([mouse('mouseMoved')], { signal: controller.signal });
      const third = wc.dispatchInputSequence([mouse('mouseMoved')], { queueTimeoutMs: 40 });
      controller.abort();
      assert.equal((await second).status, 'cancelled');
      assert.equal((await third).reason, 'QUEUE_TIMEOUT');
      assert.equal((await first).status, 'completed');
    });
    await check('excessive lateness stops the batch instead of replaying all overdue points', async () => {
      const result = await wc.dispatchInputSequence(moves(1000, 1), { maxLatenessMs: 1 });
      assert.equal(result.status, 'failed');
      assert.match(result.reason, /MAX_LATENESS_EXCEEDED/);
      assert.ok(result.dispatchedCount < 1000);
      assert.equal(result.stoppedIndex, result.dispatchedCount);
    });
    await check('execution deadline returns partial counters and cleanup', async () => {
      const result = await wc.dispatchInputSequence(
        [mouse('mousePressed', 0, { button: 'left' }), mouse('mouseReleased', 200, { button: 'left' })],
        { timeoutMs: 250 }
      );
      // The normal path also proves paired drag state reaches the final release.
      assert.equal(result.status, 'completed');
      assert.equal(result.dispatchedCount, 2);
      const first = await target('First');
      await inspect(
        "document.querySelector('#first').addEventListener('keydown',()=>{const end=performance.now()+250;while(performance.now()<end){}},{once:true})"
      );
      const timed = await wc.dispatchInputSequence(
        [key('keyDown', 0, { target: first, key: 'a', code: 'KeyA' }), key('keyUp', 0, { key: 'a', code: 'KeyA' })],
        { timeoutMs: 60, focusTimeoutMs: 500 }
      );
      assert.equal(timed.status, 'failed');
      assert.equal(timed.reason, 'TIMEOUT');
      assert.equal(timed.dispatchedCount, 1);
      assert.ok(timed.executionMs < 1500);
    });
    await check('navigation cancels active input and no old steps enter a new document', async () => {
      const pending = wc.dispatchInputSequence([mouse('mouseMoved'), mouse('mouseMoved', 2000)]);
      await delay(80);
      await win.loadURL(`http://127.0.0.1:${server.address().port}/child`);
      const result = await pending;
      assert.equal(result.status, 'failed');
      assert.equal(result.reason, 'DOCUMENT_CHANGED');
      assert.equal(result.dispatchedCount, 1);
      assert.equal(await inspect('events.length'), 0);
      await completed([mouse('mouseMoved')]);
    });
    await check('a native promise continuation can replace its settled sequence', async () => {
      const first = wc.dispatchInputSequence([mouse('mouseMoved')]);
      const second = await first.then((result) => {
        assert.equal(result.status, 'completed', JSON.stringify(result));
        return wc.dispatchInputSequence([mouse('mouseMoved')]);
      });
      assert.equal(second.status, 'completed', JSON.stringify(second));
      assert.equal(second.dispatchedCount, 1);
      await completed([mouse('mouseMoved')]);
    });
    await check('a native promise continuation can destroy its WebContents', async () => {
      const temporary = new BrowserWindow({ show: false });
      try {
        await temporary.loadURL('about:blank');
        const contents = temporary.webContents;
        const destroyed = once(contents, 'destroyed');
        const result = await contents.dispatchInputSequence([mouse('mouseMoved')]).then((result) => {
          temporary.destroy();
          return result;
        });
        assert.equal(result.status, 'completed', JSON.stringify(result));
        await destroyed;
        assert.equal(contents.isDestroyed(), true);
        await completed([mouse('mouseMoved')]);
      } finally {
        if (!temporary.isDestroyed()) temporary.destroy();
      }
    });
    await check('destroying a WebContents settles its running job', async () => {
      const temporary = new BrowserWindow({ show: false });
      await temporary.loadURL('about:blank');
      const pending = temporary.webContents.dispatchInputSequence([mouse('mouseMoved', 1000)]);
      await delay(30);
      temporary.destroy();
      const result = await pending;
      assert.equal(result.status, 'failed');
      assert.equal(result.reason, 'WEBCONTENTS_DESTROYED');
    });
  })
  .catch((error) => {
    results.push({ name: 'fixture setup', ok: false, error: error.stack });
    console.error(error);
  })
  .finally(() => {
    fs.writeFileSync(
      process.env.INPUT_TEST_REPORT || path.join(app.getPath('userData'), 'results.json'),
      JSON.stringify(
        {
          suite: {
            name: 'cloudbypass-input-sequence',
            executedCases: results.length
          },
          results
        },
        null,
        2
      )
    );
    if (win && !win.isDestroyed()) win.destroy();
    server.close();
    app.exit(results.some((r) => !r.ok) ? 1 : 0);
  });
