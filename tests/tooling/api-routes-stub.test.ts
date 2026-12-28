// Guards test fidelity: HTTP test service stubs fail loudly on unexpected runtime calls instead of
// silently returning {}, unless explicitly built with permissiveService.
import { describe, expect, it } from 'vitest';
import { permissiveService, serviceStub } from '../support/api-routes.js';

interface SampleService {
  enterWrite(): () => void;
  count(): Promise<number>;
}

describe('typed HTTP test service stubs', () => {
  it('invokes configured overrides and throws clearly on unconfigured methods of serviceStub', async () => {
    let released = false;
    const stub = serviceStub<SampleService>({
      enterWrite: () => () => { released = true; },
    });
    const release = stub.enterWrite();
    release();
    expect(released).toBe(true);
    expect(() => stub.count()).toThrow('Unexpected call to stubbed service method "count"');
    expect((stub as unknown as { then?: unknown }).then).toBeUndefined();
  });

  it('answers empty objects for unconfigured methods only on permissiveService', async () => {
    const stub = permissiveService<SampleService>({ count: async () => 3 });
    expect(await stub.count()).toBe(3);
    expect(await (stub.enterWrite() as unknown as Promise<unknown>)).toEqual({});
  });
});
