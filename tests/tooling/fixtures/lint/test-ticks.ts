import { nextTick } from 'node:process';

setImmediate(() => undefined);
queueMicrotask(() => undefined);
process.nextTick(() => undefined);
globalThis.setImmediate(() => undefined);
nextTick(() => undefined);
