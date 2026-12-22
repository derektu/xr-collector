// Guards test fidelity: HTTP test service stubs must reject unknown method overrides at compile time
// and fail loudly on unexpected runtime calls instead of silently returning {}.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { permissiveService, serviceStub } from '../support/api-routes.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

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

  it('fails TypeScript typecheck when an override names a non-existent method or incompatible signature', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'xr-stub-typecheck-'));
    try {
      const apiRoutesImport = path.relative(dir, path.join(repoRoot, 'tests/support/api-routes.ts')).split(path.sep).join('/').replace(/\.ts$/, '.js');
      const probe = path.join(dir, 'probe.ts');
      writeFileSync(probe, [
        `import { permissiveService, serviceStub, type TestHttpAppOverrides } from '${apiRoutesImport}';`,
        'export const badStub: TestHttpAppOverrides = {',
        '  vault: { transfer: serviceStub({ enter: () => () => undefined }) },',
        '};',
        'export const badPermissive: TestHttpAppOverrides = {',
        '  vault: { transfer: permissiveService({ enter: () => () => undefined }) },',
        '};',
        'export const badSignature: TestHttpAppOverrides = {',
        '  vault: { transfer: serviceStub({ enterWrite: async () => undefined }) },',
        '};',
      ].join('\n'));
      const program = ts.createProgram([probe], {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        skipLibCheck: true,
        noEmit: true,
      });
      const diagnostics = ts.getPreEmitDiagnostics(program, program.getSourceFile(probe));
      const errors = diagnostics.map((d) => ({
        line: d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0,
        code: d.code,
      }));
      expect(errors).toEqual([
        { line: 3, code: 2353 },
        { line: 6, code: 2353 },
        { line: 9, code: 2322 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
