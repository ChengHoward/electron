import type {
  InputSequenceKeyStep,
  InputSequenceMouseStep,
  InputSequenceOptions,
  InputSequenceResult,
  WebContents
} from 'electron';
import type { InputSequenceOptions as MainSequenceOptions } from 'electron/main';

declare const contents: WebContents;
const mouse: InputSequenceMouseStep = { kind: 'mouse', atMs: 0, type: 'mouseMoved', position: { x: 1.5, y: 2.5 } };
const key: InputSequenceKeyStep = { kind: 'key', atMs: 1, type: 'char', text: 'A' };
const options: InputSequenceOptions & MainSequenceOptions = {
  signal: new AbortController().signal,
  focusTimeoutMs: 100
};
const sequence: Promise<InputSequenceResult> = contents.dispatchInputSequence([mouse, key], options);
// @ts-expect-error The sequence owns event timestamps.
const invalid: InputSequenceMouseStep = { ...mouse, timestamp: 1 };
export { sequence, invalid };

// @ts-expect-error Viewport coordinates require an explicit position.
const oldCoordinates: InputSequenceMouseStep = { kind: 'mouse', atMs: 0, type: 'mouseMoved', x: 1, y: 2 };
// @ts-expect-error Target and selector are mutually exclusive.
contents.clickElement({
  selector: 'button',
  target: { webContentsId: 1, processId: 2, routingId: 3, documentId: 4, backendNodeId: 5 }
});
export { oldCoordinates };

contents.querySelectorAcrossDocuments('iframe >>> input').then((match) => {
  if (match) contents.dispatchKeyEvent({ type: 'char', target: match.target, text: 'A' });
});

const legacyClick: Promise<void> = contents.clickSelector('button', { modifiers: 0 });
export { legacyClick };
// @ts-expect-error Persistent desktop automation configuration is not part of the foundation edition.
contents.setAutomationOptions({ keepRendering: true });
