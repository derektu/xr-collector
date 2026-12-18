import { replacesEverything, type Change, type Refresh } from './change-feed.js';

export type ChangeListener = (refresh: Refresh) => void;

export interface ChangeSource {
  listen(listener: ChangeListener): () => void;
}

export function readUntil<T>(hub: ChangeSource, read: () => Promise<T>, done: (value: T) => boolean, matches: (change: Change) => boolean, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    let stopped = false;
    let reading = false;
    let again = false;
    const look = (): void => {
      if (stopped) return;
      if (reading) { again = true; return; }
      reading = true;
      const next = (): void => {
        reading = false;
        if (!again) return;
        again = false;
        look();
      };
      read().then((value) => {
        if (stopped) return;
        if (done(value)) { stop(); resolve(value); } else next();
      }, next);
    };
    const stopListening = hub.listen((refresh) => {
      if (refresh.kind === 'all' || refresh.changes.some((change) => replacesEverything(change) || matches(change))) look();
    });
    const abort = signal ? (): void => { stop(); reject(signal.reason); } : undefined;
    const stop = (): void => {
      stopped = true;
      stopListening();
      if (abort) signal?.removeEventListener('abort', abort);
    };
    if (abort) signal?.addEventListener('abort', abort, { once: true });
    look();
  });
}
