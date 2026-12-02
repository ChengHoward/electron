import { BrowserWindow, ResponseBodyObservationOptions, ResponseBodyObserver } from 'electron';

const options: ResponseBodyObservationOptions = {
  scope: 'next-navigation', navigationUrl: 'https://example.test/page',
  urls: ['https://example.test/api/*'], methods: ['POST'], mimeTypes: ['application/json'],
  format: 'utf8', maxBodyBytes: 1024, maxBufferedBytes: 65536,
  includeSubframes: true, documentOrigins: ['https://frame.test']
};
const contents = new BrowserWindow().webContents;
const observer: ResponseBodyObserver = contents.observeResponseBodies(options);
void observer.next().then(result => {
  if (!result.done && result.value.type === 'response-end') {
    const complete: boolean = result.value.complete;
    void complete;
  }
});
observer.close();
// @ts-expect-error URL filters are mandatory.
contents.observeResponseBodies({ format: 'bytes' });
// @ts-expect-error arbitrary string is not a document scope.
contents.observeResponseBodies({ urls: ['http://*'], scope: 'session' });
// @ts-expect-error unsupported text formats are not accepted.
contents.observeResponseBodies({ urls: ['http://*'], format: 'base64' });
