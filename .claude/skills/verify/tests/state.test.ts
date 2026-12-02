// Guards the developer and the user's secrets.
// What `state` reads from a run's folders: the Vault's documents with frontmatter and content hash,
// its other files by format, the profile's records with credentials redacted and without the
// search database's files, the document IDs in the search database of the selected Vault, and
// nothing written while reading. The API of a stopped run is never read, even when another server
// answers on its port, and document pages stop when nextOffset does not move forward.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { apiState, readState } from '../scripts/lib/state.mjs';
import { cleanUp, temp } from './support.js';

const VERIFY = path.resolve(import.meta.dirname, '../scripts/verify.mjs');

afterEach(cleanUp);

/** The state of a run known to have no live process. */
const stoppedState = (runDir: string) => readState(runDir, { processes: [] });

const write = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** Every file under `root` with its contents and modification time. */
function snapshot(root: string) {
  return (readdirSync(root, { recursive: true }) as string[]).sort().map((relative) => {
    const file = path.join(root, relative);
    const stat = statSync(file);
    return [relative, stat.mtimeMs, stat.isFile() ? readFileSync(file, 'utf8') : null];
  });
}

/** Where the runtime keeps the search database of `vault` in `profile`. */
const searchDatabase = (profile: string, vault: string) =>
  path.join(profile, `search-${createHash('sha256').update(vault).digest('hex').slice(0, 16)}-v2.sqlite`);

/** A closed search database in WAL mode holding `ids`. */
function writeSearchDatabase(file: string, ids: string[]) {
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode = wal; create table docs (rowid integer primary key, id text unique not null, ord integer not null)');
  const insert = db.prepare('insert into docs (id, ord) values (?, ?)');
  ids.forEach((id, ord) => insert.run(id, ord));
  db.close();
}

/** A stopped Web run: run.json naming a port nothing listens on, a profile, the Vault it selects and its search database. */
function stoppedRun() {
  const runDir = temp('state');
  const vault = path.join(runDir, 'vault');
  const profile = path.join(runDir, 'profile');
  write(path.join(runDir, 'run.json'), JSON.stringify({ kind: 'web', runDir, url: 'http://127.0.0.1:9', ports: { slot: 0 } }));
  write(path.join(vault, 'xr-collector-vault.json'), '{"format":"xr-collector-vault","formatVersion":1}');
  write(path.join(vault, 'settings', 'channels.json'), '{"subscriptions":[{"id":"A"}]}');
  write(path.join(vault, 'documents', 'kind', 'one.md'), '---\ntitle: 第一份\ncollector:\n  id: kind:one\n---\n正文一\n');
  write(path.join(vault, 'documents', 'kind', 'two.md'), '沒有 frontmatter 的文件\n');
  write(path.join(vault, 'notes.txt'), 'plain');
  write(path.join(vault, '.DS_Store'), 'finder');
  write(path.join(profile, 'vault-selection.json'), JSON.stringify({ path: vault }));
  write(path.join(profile, 'jobs', 'jobs.json'), '{"jobs":[{"id":"j1","state":"done"}]}');
  write(path.join(profile, 'jobs', 'events', '2026-10-23.jsonl'), '{"event":"queued"}\n{"event":"done"}\n');
  write(path.join(profile, 'broken.json'), '{"half":');
  writeSearchDatabase(searchDatabase(profile, vault), ['youtube:b', 'kind:one']);
  write(searchDatabase(profile, vault).replace(/\.sqlite$/u, '-state.json'), '{"state":"ready"}');
  return { runDir, vault, profile };
}

describe('readState', () => {
  it('reads the Vault and the profile by file format and writes nothing', async () => {
    const { runDir, vault, profile } = stoppedRun();
    const before = snapshot(runDir);

    const state = await stoppedState(runDir);

    expect(snapshot(runDir)).toEqual(before);
    expect(state.running).toBe(false);
    expect(state.vault.path).toBe(vault);
    expect(state.vault.documents).toEqual([
      { path: 'documents/kind/one.md', bytes: expect.any(Number), frontmatter: { title: '第一份', collector: { id: 'kind:one' } }, contentHash: expect.stringMatching(/^[0-9a-f]{64}$/u) },
      { path: 'documents/kind/two.md', bytes: expect.any(Number), frontmatter: null, contentHash: expect.stringMatching(/^[0-9a-f]{64}$/u) },
    ]);
    expect(state.vault.files).toEqual({
      'settings/channels.json': { subscriptions: [{ id: 'A' }] },
      'xr-collector-vault.json': { format: 'xr-collector-vault', formatVersion: 1 },
    });
    expect(state.vault.other).toEqual([{ path: 'notes.txt', bytes: 5, sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) }]);
    expect(state.profile.path).toBe(profile);
    expect(Object.keys(state.profile.files)).toEqual(['broken.json', 'jobs/events/2026-10-23.jsonl', 'jobs/jobs.json', 'vault-selection.json']);
    expect(state.profile.files['jobs/jobs.json']).toEqual({ jobs: [{ id: 'j1', state: 'done' }] });
    expect(state.profile.files['jobs/events/2026-10-23.jsonl']).toEqual([{ event: 'queued' }, { event: 'done' }]);
    expect(state.profile.files['broken.json']).toEqual({ error: expect.any(String) });
    expect(state.profile.other).toEqual([]);
    expect(state.index).toEqual({ file: searchDatabase(profile, vault), documents: 2, ids: ['kind:one', 'youtube:b'] });
  });

  it('reads the search database while the app holds it open, including writes not yet checkpointed', async () => {
    const { runDir, vault, profile } = stoppedRun();
    const app = new DatabaseSync(searchDatabase(profile, vault));
    try {
      app.exec("pragma wal_autocheckpoint = 0; insert into docs (id, ord) values ('rss:c', 2)");
      expect((await stoppedState(runDir)).index).toMatchObject({ documents: 3, ids: ['kind:one', 'rss:c', 'youtube:b'] });
    } finally {
      app.close();
    }
  });

  it('reports the index as unavailable, without creating it, when the selected Vault has no search database', async () => {
    const { runDir, profile } = stoppedRun();
    const other = path.join(runDir, 'other-vault');
    write(path.join(profile, 'vault-selection.json'), JSON.stringify({ path: other }));
    const before = snapshot(runDir);

    const state = await stoppedState(runDir);

    expect(state.index).toEqual({ unavailable: expect.stringContaining('search has not opened this Vault') });
    expect(snapshot(runDir)).toEqual(before);
  });

  it('redacts persistent profile credentials from readState and CLI state output', async () => {
    const { runDir, profile } = stoppedRun();
    const token = 'persistent-agent-token-must-not-leak';
    write(path.join(profile, 'agent-settings.json'), JSON.stringify({
      schemaVersion: 1,
      token,
      port: { mode: 'fixed', port: 65431 },
    }));

    const state = await stoppedState(runDir);
    expect(state.profile.files['agent-settings.json']).toEqual({
      schemaVersion: 1,
      token: { redacted: true, sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) },
      port: { mode: 'fixed', port: 65431 },
    });
    expect(JSON.stringify(state)).not.toContain(token);

    const cli = execFileSync(process.execPath, [VERIFY, 'state', '--run', runDir], { encoding: 'utf8' });
    expect(cli).not.toContain(token);
    expect(JSON.parse(cli).profile.files['agent-settings.json']).toEqual(state.profile.files['agent-settings.json']);
  });

  it('reports a stopped run\'s API as unavailable, even when another server answers on its port', async () => {
    const { runDir } = stoppedRun();
    const requests: string[] = [];
    const other = createServer((request, response) => {
      requests.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ documents: [], total: 0, nextOffset: null }));
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    const { port } = other.address() as { port: number };
    writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ kind: 'web', runDir, url: `http://127.0.0.1:${port}`, ports: { slot: 0 } }));
    try {
      const state = await readState(runDir);
      expect(state.api).toEqual({ unavailable: expect.stringContaining('the run is not running') });
      expect(requests).toEqual([]);
    } finally {
      await new Promise((resolve) => other.close(resolve));
    }
  });

});

describe('apiState documents', () => {
  /** An API whose document pages answer with `nextOffset` from `next(offset)`; it fails after 10 requests. */
  const api = (next: (offset: number) => unknown) => {
    let requests = 0;
    return {
      async api(pathname: string) {
        requests += 1;
        if (requests > 10) throw new Error('more than 10 requests');
        if (!pathname.startsWith('/api/documents')) return {};
        const offset = Number(new URL(pathname, 'http://x').searchParams.get('offset'));
        return { documents: [{ id: `doc-${offset}` }], total: 3, ...(next(offset) === undefined ? {} : { nextOffset: next(offset) }) };
      },
    };
  };

  it('reads every page, and stops with an error when nextOffset is missing or does not move forward', async () => {
    const { documents } = await apiState(api((offset) => (offset < 2 ? offset + 1 : null)));
    expect(documents).toEqual({ documents: [{ id: 'doc-0' }, { id: 'doc-1' }, { id: 'doc-2' }], total: 3, pages: 3 });
    const missing = (await apiState(api(() => undefined))).documents;
    const repeated = (await apiState(api((offset) => offset))).documents;
    expect(missing).toMatchObject({ pages: 1, error: expect.stringContaining('nextOffset did not advance') });
    expect(repeated).toMatchObject({ pages: 1, error: expect.stringContaining('nextOffset did not advance') });
  });
});
