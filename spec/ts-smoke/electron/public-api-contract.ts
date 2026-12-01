import type {
  AgentDispatchResult,
  AgentSnapshot,
  AgentTarget,
  JsDialogDetails,
  JsDialogResponse,
  Session,
  UserAgentOverrideOptions,
  WebContents
} from 'electron';
import type {
  AgentSnapshot as CommonAgentSnapshot,
  UserAgentOverrideOptions as CommonUserAgentOptions
} from 'electron/common';
import type { AgentTarget as MainAgentTarget, JsDialogResponse as MainDialogResponse } from 'electron/main';

declare const contents: WebContents;
declare const session: Session;
declare const target: AgentTarget & MainAgentTarget;

const snapshot: Promise<AgentSnapshot & CommonAgentSnapshot> = contents.getAgentSnapshot({
  maxNodes: 100,
  pierce: true
});
const found: Promise<AgentSnapshot> = contents.findAgentElements({ role: 'button', name: 'Continue', selected: false });
const mouse: Promise<AgentDispatchResult> = contents.dispatchMouseEvent({
  type: 'mousePressed',
  target,
  button: 'left'
});
const key: Promise<AgentDispatchResult> = contents.dispatchKeyEvent({ type: 'char', target, text: 'A' });
const touch: Promise<AgentDispatchResult> = contents.dispatchTouchEvent({
  type: 'touchStart',
  target,
  touchPoints: [{ offset: { x: 1, y: 2 } }]
});
const click: Promise<AgentDispatchResult> = contents.clickElement({ target });
// @ts-expect-error The snapshot limit is numeric; valid bounds are enforced at runtime.
contents.getAgentSnapshot({ maxNodes: '100' });
// @ts-expect-error The selected filter is a boolean.
contents.findAgentElements({ selected: 'true' });
// @ts-expect-error Direct mouse input requires position or target, not old top-level coordinates.
contents.dispatchMouseEvent({ type: 'mouseMoved', x: 1, y: 2 });
// @ts-expect-error Target and viewport coordinates are mutually exclusive.
contents.dispatchMouseEvent({ type: 'mouseMoved', target, position: { x: 1, y: 2 } });
// @ts-expect-error Target-relative touch points use offset rather than viewport position.
contents.dispatchTouchEvent({ type: 'touchStart', target, touchPoints: [{ position: { x: 1, y: 2 } }] });
// @ts-expect-error Agent input returns a structured result rather than the old void contract.
const oldResult: Promise<void> = contents.dispatchMouseEvent({ type: 'mouseMoved', position: { x: 1, y: 2 } });

contents.on('js-dialog', (event, details) => {
  const type: JsDialogDetails['type'] = details.type;
  const response: JsDialogResponse & MainDialogResponse = { accept: true, promptText: details.defaultPrompt };
  event.preventDefault();
  const responded: void = event.respond(response);
  // @ts-expect-error A dialog response requires a boolean accept field.
  event.respond({ accept: 'true' });
  // @ts-expect-error promptText is a string when supplied.
  event.respond({ accept: true, promptText: 123 });
  void [type, responded];
});
contents.once('js-dialog', (event) => {
  event.preventDefault();
  event.respond({ accept: false });
});
contents.setJsDialogHandler((details) => (details.type === 'prompt' ? { accept: true, promptText: 'local' } : null));
contents.setJsDialogHandler(null);
contents.setJsDialogTimeout(0);
// @ts-expect-error The synchronous handler does not await Promises.
contents.setJsDialogHandler(async () => ({ accept: true }));
// @ts-expect-error A handler response requires accept.
contents.setJsDialogHandler(() => ({ promptText: 'missing accept' }));
// @ts-expect-error Dialog timeouts are numeric.
contents.setJsDialogTimeout('5000');

const identity: UserAgentOverrideOptions & CommonUserAgentOptions = { hideChrome: false };
contents.setUserAgent('Explicit UA', identity);
session.setUserAgent('Explicit UA', { hideChrome: true });
// @ts-expect-error hideChrome is a boolean control option.
contents.setUserAgent('Explicit UA', { hideChrome: 'false' });
// @ts-expect-error The webpage chrome object is not an Electron module export.
type ChromeModuleExport = typeof import('electron').chrome;

export { snapshot, found, mouse, key, touch, click, oldResult };
