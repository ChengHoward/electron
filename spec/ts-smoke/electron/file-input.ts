import type { FileInputOptions, FileInputTarget, WebContents } from 'electron';
import type { FileInputOptions as CommonFileInputOptions } from 'electron/common';
import type { FileInputTarget as MainFileInputTarget } from 'electron/main';

declare const contents: WebContents;
const target: FileInputTarget & MainFileInputTarget = { selector: '#upload', pierce: true };
const options: FileInputOptions & CommonFileInputOptions = { pierce: false };
const bySelector: Promise<void> = contents.setFileInputFiles('input[type="file"]', ['/absolute/file.txt']);
const byNode: Promise<void> = contents.setFileInputFiles({ backendNodeId: 1 }, ['/absolute/file.txt']);
const byTarget: Promise<void> = contents.setFileInputFiles(target, ['/absolute/file.txt'], options);
// @ts-expect-error File paths must be passed as an array.
contents.setFileInputFiles(target, '/absolute/file.txt');
// @ts-expect-error The target must be a selector or a target object.
contents.setFileInputFiles(1, []);
// @ts-expect-error pierce is a boolean.
contents.setFileInputFiles(target, [], { pierce: 'true' });
// @ts-expect-error A fresh file-input target does not expose Agent document identity fields.
contents.setFileInputFiles({ backendNodeId: 1, documentId: 2 }, []);
// @ts-expect-error A node identifier is a number, not a string.
contents.setFileInputFiles({ backendNodeId: '1' }, []);
export { bySelector, byNode, byTarget };
