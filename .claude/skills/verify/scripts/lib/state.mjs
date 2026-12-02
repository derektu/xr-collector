// The data state of one run, read from four sources side by side: the HTTP API the UI calls (`api`),
// the Vault directory (`vault`), the profile's records (`profile`) and the run's search database
// (`index`). The API is part of the program under test, so an assertion that data was really saved
// reads the files and the index directly. Reading is generic: files by their format, the index by
// its document IDs, never by feature, so a new feature needs no change here. Nothing is written: no
// folder or file is created, the search database is opened read-only, and a run can be read while
// it runs or after it stopped with --keep. A source that cannot be read says why in `unavailable`.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { readRecord, runProcesses } from './instance.mjs';

/** Operating-system files that say nothing about the app's data. */
const IGNORED = new Set(['.DS_Store', '.localized', 'Thumbs.db', 'desktop.ini']);
/** The search database files in the profile, read through `index`, and the document catalog files, derived from the Vault. */
const DERIVED_DATA = /^(?:search|catalog)(?:[-.]|$)/u;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** The state a proof of API behaviour checks: what the same API the UI calls reports, every document page included. */
export async function apiState(instance) {
  const read = (pathname) => instance.api(pathname).catch((error) => ({ error: error.message }));
  return {
    vault: await read('/api/vault/status'),
    subscriptions: await read('/api/subscriptions'),
    jobs: await read('/api/jobs/overview'),
    documents: await allDocuments(read),
    search: await read('/api/search/status'),
  };
}

/**
 * Every page of /api/documents, as { documents, total, pages }; the failing page's error otherwise.
 * Reading goes on only while `nextOffset` moves forward, so an API that omits or repeats it ends
 * with { error } beside the pages read so far.
 */
async function allDocuments(read) {
  const documents = [];
  let offset = 0;
  let total = 0;
  let pages = 0;
  for (;;) {
    const page = await read(`/api/documents?limit=100&offset=${offset}`);
    if (page.error) return { ...page, pages };
    documents.push(...page.documents);
    total = page.total;
    pages += 1;
    if (page.nextOffset === null) return { documents, total, pages };
    if (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset) {
      return { documents, total, pages, error: `nextOffset did not advance: ${JSON.stringify(page.nextOffset)} after offset ${offset}` };
    }
    offset = page.nextOffset;
  }
}

/**
 * Reads the state of the run in `run` (its directory, or an instance): { runDir, takenAt, running,
 * api, vault, profile, index }. See the skill's "State" section for each source's shape.
 * `processes` are the run's live processes (runProcesses) when the caller already has them.
 */
export async function readState(run, { processes } = {}) {
  const runDir = path.resolve(typeof run === 'string' ? run : run.runDir);
  const record = readRecord(runDir);
  if (!record) throw new Error(`No run.json in ${runDir}`);
  if (record.unreadable) throw new Error(`${runDir}/run.json cannot be read`);
  processes ??= runProcesses(record);
  const profile = record.profile ?? path.join(runDir, 'profile');
  const vault = vaultPath(runDir, profile);
  return {
    runDir, takenAt: new Date().toISOString(), running: processes.length > 0,
    api: await readApi(record, processes),
    vault: readFolder(vault),
    profile: readFolder(profile, { skip: DERIVED_DATA, redact: redactProfileSecrets }),
    index: readIndex(profile, vault),
  };
}

/**
 * The API of the run's own server. A stopped run's port may already serve another run that took the
 * slot, so the API is read only while the run's server process is alive.
 */
async function readApi(record, processes) {
  if (!record.url) return { unavailable: 'this run has no HTTP API address (an Electron run is checked through its window)' };
  if (!processes.some((member) => member.role === 'server')) return { unavailable: 'the run is not running: no server process of this run' };
  const healthy = await fetch(`${record.url}/api/health`).then((response) => response.ok, () => false);
  if (!healthy) return { unavailable: `${record.url} does not answer; the server is not running` };
  return apiState({
    async api(pathname) {
      const response = await fetch(`${record.url}${pathname}`);
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(`GET ${pathname} → ${response.status} ${JSON.stringify(body)}`);
      return body;
    },
  });
}

/** The Vault the profile selects (it follows a switch), or the run's own vault/ folder. */
function vaultPath(runDir, profile) {
  try {
    const selected = JSON.parse(readFileSync(path.join(profile, 'vault-selection.json'), 'utf8')).path;
    if (typeof selected === 'string') return selected;
  } catch { /* no selection: a fixed Vault or none */ }
  return path.join(runDir, 'vault');
}

/**
 * Every file under `root` by format, paths relative with `/`: Markdown in `documents` as { path,
 * bytes, frontmatter, contentHash } with the hash over the text after the frontmatter; `.json`
 * parsed and `.jsonl` parsed per line in `files`; anything else in `other` with its size and hash.
 * A file that is being rewritten or does not parse is recorded with its `error`, and a folder that
 * cannot be listed (removed or renamed meanwhile) with its `error` under `<folder>/`; the rest is
 * still read. Top-level entries whose name matches `skip` are left out.
 */
export function readFolder(root, { skip = null, redact = null } = {}) {
  if (!existsSync(root)) return { path: root, unavailable: `${root} does not exist` };
  const documents = [];
  const files = {};
  const other = [];
  for (const relative of listFiles(root, skip, files)) {
    const file = path.join(root, relative);
    try {
      if (relative.endsWith('.md')) documents.push(markdown(relative, readFileSync(file, 'utf8')));
      else if (relative.endsWith('.json')) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        files[relative] = redact ? redact(parsed) : parsed;
      } else if (relative.endsWith('.jsonl')) {
        const parsed = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
        files[relative] = redact ? redact(parsed) : parsed;
      }
      else {
        const data = readFileSync(file);
        other.push({ path: relative, bytes: data.length, sha256: sha256(data) });
      }
    } catch (error) {
      files[relative] = { error: error.message };
    }
  }
  return { path: root, documents, files, other };
}

/**
 * Profile state is diagnostic output and may be printed or saved as evidence. Keep non-secret
 * settings available for comparison, but replace credentials recursively with a stable hash so a
 * key rotation remains observable without copying a usable credential into the terminal or JSON.
 */
function redactProfileSecrets(value) {
  if (Array.isArray(value)) return value.map(redactProfileSecrets);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    secretField(key)
      ? { redacted: true, sha256: sha256(typeof child === 'string' ? child : JSON.stringify(child)) }
      : redactProfileSecrets(child),
  ]));
}

function secretField(key) {
  const normalized = key.replaceAll(/[-_]/gu, '').toLowerCase();
  return normalized === 'key' || normalized.endsWith('apikey') || ['token', 'secret', 'password', 'credential', 'authorization']
    .some((suffix) => normalized.endsWith(suffix));
}

function markdown(relative, text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text);
  let frontmatter = null;
  if (match) {
    try { frontmatter = parseYaml(match[1]); } catch (error) { frontmatter = { error: error.message }; }
  }
  return { path: relative, bytes: Buffer.byteLength(text), frontmatter, contentHash: sha256(match ? text.slice(match[0].length) : text) };
}

/** Files under `root`, sorted; a folder that cannot be listed goes into `errors` as `<folder>/`. */
function listFiles(root, skip, errors) {
  const found = [];
  const walk = (relative) => {
    let entries;
    try {
      entries = readdirSync(path.join(root, relative), { withFileTypes: true });
    } catch (error) {
      errors[`${relative}/`] = { error: error.message };
      return;
    }
    for (const entry of entries) {
      if (IGNORED.has(entry.name) || (relative === '' && skip?.test(entry.name))) continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) found.push(child);
    }
  };
  walk('');
  return found.sort();
}

/**
 * The search database of the Vault the run has open: { file, documents, ids } with every document
 * ID in `docs`, sorted. The runtime keeps it in the profile as search-<first 16 hex of the SHA-256
 * of the Vault path>-v<index version>.sqlite (the highest version when several are present).
 */
function readIndex(profile, vault) {
  const prefix = `search-${sha256(vault).slice(0, 16)}-v`;
  const versions = listNames(profile)
    .map((name) => ({ name, version: Number(/^-?(\d+)\.sqlite$/u.exec(name.slice(prefix.length))?.[1]) }))
    .filter(({ name, version }) => name.startsWith(prefix) && Number.isInteger(version))
    .sort((a, b) => b.version - a.version);
  if (!versions.length) return { unavailable: `${path.join(profile, `${prefix}<version>.sqlite`)} does not exist; search has not opened this Vault` };
  const file = path.join(profile, versions[0].name);
  let db;
  try {
    db = openReadOnly(file);
    const ids = db.prepare('select id from docs order by id').all().map((row) => row.id);
    return { file, documents: ids.length, ids };
  } catch (error) {
    return { file, unavailable: error.message };
  } finally {
    db?.close();
  }
}

/**
 * SQLite removes a WAL database's -wal and -shm files when its last connection closes, and a
 * read-only open creates them again; an immutable open creates none
 * (https://www.sqlite.org/wal.html, "Read-Only Databases").
 */
function openReadOnly(file) {
  if (existsSync(`${file}-wal`)) return new DatabaseSync(file, { readOnly: true });
  const immutable = pathToFileURL(file);
  immutable.searchParams.set('immutable', '1');
  return new DatabaseSync(immutable, { readOnly: true });
}

function listNames(folder) {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}
