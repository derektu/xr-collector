// Broken on Windows, jobs, cooldowns and subscription changes come back in their old state after a restart, or a locked file blocks the write.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { placeNewFile, readJsonFile, writeJsonFile } from '../../../src/shared/lib/json-file.js';
import { windowsPowerShellEnvironment } from '../../../scripts/lib/windows-powershell.mjs';

const holders: ChildProcess[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const holder of holders.splice(0)) {
    if (holder.exitCode !== null || holder.signalCode !== null) continue;
    const exited = once(holder, 'exit');
    holder.kill();
    await exited;
  }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function holdFile(file: string, share: 'ReadWrite' | 'ReadWrite, Delete'): Promise<{ release: () => Promise<void> }> {
  const script = `$f = [System.IO.File]::Open('${file}', 'Open', 'Read', '${share}'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $f.Close()`;
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['pipe', 'pipe', 'inherit'], env: windowsPowerShellEnvironment() });
  holders.push(holder);
  const [chunk] = (await once(holder.stdout, 'data')) as [Buffer];
  expect(chunk.toString()).toContain('held');
  return {
    release: async () => {
      const exited = once(holder, 'exit');
      holder.stdin.end();
      await exited;
    },
  };
}

async function stateFile(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'xr-json-file-'));
  directories.push(directory);
  const file = path.join(directory, 'state.json');
  await writeFile(file, '{"value":"old"}\n');
  return file;
}

describe.skipIf(process.platform !== 'win32')('writeJsonFile while another process holds the target', () => {
  it('fails and keeps the old contents while the target is held without delete sharing, and replaces it once released', async () => {
    const file = await stateFile();
    const holder = await holdFile(file, 'ReadWrite');

    await expect(writeJsonFile(file, { value: 'new' })).rejects.toMatchObject({ code: 'EPERM' });
    expect(await readFile(file, 'utf8')).toBe('{"value":"old"}\n');

    await holder.release();
    await writeJsonFile(file, { value: 'new' });
    expect(await readJsonFile(file)).toEqual({ value: 'new' });
  });

  it('replaces the file while another process holds it open with delete sharing and leaves no temporary files behind', async () => {
    const file = await stateFile();
    const holder = await holdFile(file, 'ReadWrite, Delete');

    await writeJsonFile(file, { value: 'new' });
    expect(await readJsonFile(file)).toEqual({ value: 'new' });
    expect(await readdir(path.dirname(file))).toEqual(['state.json']);

    await holder.release();
  });
});

describe('placeNewFile', () => {
  it('places a temporary file at a new target path and leaves the temporary file for caller cleanup', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-place-file-'));
    directories.push(directory);
    const temporary = path.join(directory, 'export.zip.tmp');
    const target = path.join(directory, 'export.zip');
    await writeFile(temporary, 'new-package-bytes');

    await placeNewFile(temporary, target);

    expect(await readFile(target, 'utf8')).toBe('new-package-bytes');
    expect(await readFile(temporary, 'utf8')).toBe('new-package-bytes');
  });

  it('throws EEXIST and keeps existing target contents intact when the target already exists', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'xr-place-file-'));
    directories.push(directory);
    const temporary = path.join(directory, 'export.zip.tmp');
    const target = path.join(directory, 'export.zip');
    await writeFile(temporary, 'replacement-bytes');
    await writeFile(target, 'original-bytes');

    await expect(placeNewFile(temporary, target)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(target, 'utf8')).toBe('original-bytes');
  });
});
