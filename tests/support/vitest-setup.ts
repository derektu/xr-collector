// External: Node.js exposes globalThis.MessageEvent lazily from bundled undici; on first load
// undici binds MessageEvent to whatever constructor is currently assigned to globalThis.Event.
// https://github.com/nodejs/node/blob/v22.22.3/lib/internal/bootstrap/web/exposed-window-or-worker.js
void globalThis.MessageEvent;
