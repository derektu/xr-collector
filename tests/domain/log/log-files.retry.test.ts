// Broken on Windows, log rotation fails instead of retrying when another reader holds collector.1.jsonl
// transiently locked, causing collector.jsonl to grow unbounded.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CURRENT_FILE, LogFiles, PREVIOUS_FILE } from '../../../src/domain/log/log-files.js';

const faults = vi.hoisted(() => ({
  remainingEbusy: 0,
  rotateRenames: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    rename: async (...args: Parameters<typeof original.rename>) => {
      if (String(args[1]).endsWith(PREVIOUS_FILE)) {
        faults.rotateRenames += 1;
        if (faults.remainingEbusy > 0) {
          faults.remainingEbusy -= 1;
          throw Object.assign(new Error('EBUSY log rotate lock'), { code: 'EBUSY' });
        }
      }
      return original.rename(...args);
    },
  };
});

const roots: string[] = [];

beforeEach(() => {
  faults.remainingEbusy = 0;
  faults.rotateRenames = 0;
});

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('LogFiles.rotate retry semantics', () => {
  it('retries transient EBUSY errors during rotation without reporting a failure', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'xr-log-files-retry-'));
    roots.push(folder);
    const failures: unknown[] = [];
    const files = new LogFiles(folder, 12, (error) => { failures.push(error); });
    faults.remainingEbusy = 2;

    files.append('first-line');
    files.append('second-line');
    await files.flushed();

    expect(failures).toEqual([]);
    expect(faults.rotateRenames).toBe(3);
    expect(await readFile(path.join(folder, PREVIOUS_FILE), 'utf8')).toBe('first-line\n');
    expect(await readFile(path.join(folder, CURRENT_FILE), 'utf8')).toBe('second-line\n');
  });
});
