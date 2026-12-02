const assert = require('node:assert/strict');

function localOnlySwitches(app) {
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('site-per-process');
  app.commandLine.appendSwitch('allow-loopback-in-peer-connection');
  const disabled = new Set(app.commandLine.getSwitchValue('disable-features').split(',').filter(Boolean));
  disabled.add('WebRtcHideLocalIpsWithMdns');
  app.commandLine.appendSwitch('disable-features', [...disabled].join(','));
}

async function timeout(promise, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' deadline exceeded')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function destroyWindowsAndWait(windows) {
  const listeners = [];
  try {
    const finished = Promise.all(windows.filter((window) => !window.isDestroyed()).map((window) => {
      const contents = window.webContents;
      return new Promise((resolve) => {
        if (contents.isDestroyed()) { resolve(); return; }
        const listener = () => resolve();
        listeners.push([contents, listener]);
        contents.once('destroyed', listener);
      });
    }));
    for (const window of windows) if (!window.isDestroyed()) window.destroy();
    await timeout(finished, 5000, 'owned WebContents disposal');
  } finally {
    for (const [contents, listener] of listeners) contents.removeListener('destroyed', listener);
  }
}

function validateRendererProbe(value, observationMs) {
  assert.equal(value.createdPeerConnection, true);
  assert.equal(value.descriptionType, 'offer');
  assert.equal(value.observationMs, observationMs);
  assert.ok(value.observedMs >= observationMs - 20, 'full renderer observation window must elapse');
  assert.ok(Array.isArray(value.candidateTypes));
  assert.ok(Array.isArray(value.gatheringStates));
}

module.exports = { localOnlySwitches, timeout, destroyWindowsAndWait, validateRendererProbe };
