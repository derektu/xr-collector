// Guards the developer, not the user: broken, scripts fail to create parent folders, leave
// temporary JSON files behind, or write private JSON without 0600 permissions on POSIX.
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeJsonAtomic } from '../../../scripts/lib/file-ops.mjs';
import { itOnPosix } from '../../support/platform.js';

const dirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('writeJsonAtomic', () => {
  it('creates missing parent folders, writes JSON, and leaves no temporary files behind', async () => {
    const dir = await makeTemp('xr-file-ops-write-');
    const target = path.join(dir, 'nested', 'record.json');

    await writeJsonAtomic(target, { ok: true, count: 2 });

    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ ok: true, count: 2 });
    expect(await readdir(path.dirname(target))).toEqual(['record.json']);
  });

  itOnPosix('applies the requested file mode when writing private JSON', async () => {
    const dir = await makeTemp('xr-file-ops-mode-');
    const target = path.join(dir, 'record.json');

    await writeJsonAtomic(target, { secret: true }, { mode: 0o600 });

    expect((await stat(target)).mode & 0o777).toBe(0o600);
  });
});
