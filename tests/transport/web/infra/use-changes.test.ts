// Broken, a malformed change event crashes the live update stream instead of letting later events through.
import { describe, expect, it, vi } from 'vitest';
import type { Refresh } from '../../../../src/transport/web/api/change-feed.js';
import { changeHub } from '../../../../src/transport/web/infra/use-changes.js';

class FakeEventSource extends EventTarget {
  static readonly CLOSED = 2;
  static last: FakeEventSource | null = null;
  readyState = 1;
  closed = false;

  constructor(readonly url: string) {
    super();
    FakeEventSource.last = this;
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  emitChange(data: string): void {
    this.dispatchEvent(new MessageEvent('change', { data }));
  }
}

describe('changeHub', () => {
  it('ignores malformed SSE change payloads and still delivers later valid changes', () => {
    const fakeWindow = new EventTarget();
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('EventSource', FakeEventSource);

    const received: Refresh[] = [];
    const stopListening = changeHub.listen((refresh) => received.push(refresh));
    const disconnect = changeHub.connect();
    try {
      const source = FakeEventSource.last;
      expect(source).not.toBeNull();

      for (const payload of ['{not json', 'null', '42', '[]', '{}', '{"changes":"not-an-array"}', '{"changes":[null]}']) {
        expect(() => source?.emitChange(payload)).not.toThrow();
      }
      expect(received).toEqual([]);

      source?.emitChange(JSON.stringify({ revision: 'e:1', at: '2026-01-01T00:00:00.000Z', changes: [{ kind: 'activity' }] }));
      expect(received).toEqual([{ kind: 'changes', changes: [{ kind: 'activity' }] }]);
    } finally {
      disconnect();
      stopListening();
    }
  });
});
