import { TextDecoder } from 'util';

type NativeContents = Electron.WebContents & {
  _startResponseBodyObservation(options: Electron.ResponseBodyObservationOptions): { id: string; format: 'bytes' | 'utf8' };
  _readResponseBodyObservation(id: string): Promise<Electron.ResponseBodyObservationEvent | null>;
  _closeResponseBodyObservation(id: string): void;
};

// The native queue owns capacity. No JS callback, promise or iterator read is
// part of the original response's forwarding/backpressure path.
export function createResponseBodyObserver (
  contents: Electron.WebContents,
  options: Electron.ResponseBodyObservationOptions
): Electron.ResponseBodyObserver {
  const native = contents as NativeContents;
  const configuration = native._startResponseBodyObservation(options);
  const decoders = new Map<string, TextDecoder>();
  let closed = false;
  let reading = false;
  const done = (): IteratorResult<Electron.ResponseBodyObservationEvent> => ({ done: true, value: undefined });
  const close = () => {
    if (closed) return;
    closed = true;
    decoders.clear();
    if (!contents.isDestroyed()) native._closeResponseBodyObservation(configuration.id);
  };
  const observer: Electron.ResponseBodyObserver = {
    [Symbol.asyncIterator] () { return observer; },
    close,
    async return () { close(); return done(); },
    async next () {
      if (closed || contents.isDestroyed()) { close(); return done(); }
      if (reading) throw new Error('RESPONSE_OBSERVER_READ_PENDING');
      reading = true;
      try {
        const event = await native._readResponseBodyObservation(configuration.id);
        // close() may have resolved the native pending read in this interval.
        if (closed) return done();
        if (!event) { close(); return done(); }
        if (event.type === 'observer-end') {
          close();
          return { done: false, value: event };
        }
        if (configuration.format === 'utf8') {
          if (event.type === 'response-start') {
            decoders.set(event.responseId, new TextDecoder('utf-8', { fatal: true }));
          } else if (event.type === 'chunk') {
            const decoder = decoders.get(event.responseId);
            if (!decoder || !event.data || !Buffer.isBuffer(event.data)) {
              close();
              throw new Error('RESPONSE_OBSERVER_INVALID_NATIVE_CHUNK');
            }
            try {
              const text = decoder.decode(event.data, { stream: true });
              return { done: false, value: { type: 'chunk', responseId: event.responseId, sequence: event.sequence, text } };
            } catch {
              close();
              return { done: false, value: { type: 'response-end', responseId: event.responseId, complete: false, reason: 'utf8-decoding-error', capturedBytes: 0, networkError: 0 } };
            }
          } else if (event.type === 'response-end') {
            const decoder = decoders.get(event.responseId);
            decoders.delete(event.responseId);
            if (decoder && event.complete) {
              try { decoder.decode(); } catch {
                close();
                return { done: false, value: { ...event, complete: false, reason: 'utf8-decoding-error' } };
              }
            }
          }
        }
        return { done: false, value: event };
      } catch (error) {
        close();
        if (contents.isDestroyed()) return done();
        throw error;
      } finally { reading = false; }
    }
  };
  return observer;
}
