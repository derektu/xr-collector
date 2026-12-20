import { readFile } from 'node:fs/promises';
import type { BuildInfo } from '../../shared/api/update-types.js';
import { errorCode } from '../../shared/lib/errors.js';
import { isRecord } from '../../shared/lib/records.js';

const manifestUrl = new URL('../../build-info.json', import.meta.url);
let developmentInfo: Promise<BuildInfo> | undefined;

export async function loadBuildInfo(options: { packaged?: boolean } = {}): Promise<BuildInfo> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(manifestUrl, 'utf8'));
  } catch (error) {
    if (options.packaged || new URL('../../', import.meta.url).pathname.endsWith('/dist/node/')
      || errorCode(error) !== 'ENOENT') {
      throw new Error('Build information is missing or invalid; rebuild the application.', { cause: error });
    }
    developmentInfo ??= sourceBuildInfo();
    return developmentInfo;
  }
  if (!options.packaged && isRecord(value) && value.kind === 'packaged') {
    throw new Error('Packaged build information cannot identify a development launch. Run npm run build before launching the development application.');
  }
  return validateBuildInfo(value, { requirePackaged: options.packaged ?? false });
}

async function sourceBuildInfo(): Promise<BuildInfo> {
  const producer = await import(new URL('../../../scripts/package/write-build-info.mjs', import.meta.url).href);
  return validateBuildInfo(await producer.createBuildInfo({ kind: 'development' }));
}

export function validateBuildInfo(
  value: unknown,
  options: { requirePackaged?: boolean; platform?: NodeJS.Platform; arch?: string } = {},
): BuildInfo {
  const fail = (): never => { throw new Error('Build information does not describe a valid application artifact.'); };
  if (!isRecord(value)) return fail();
  const info = value;
  const kind = info.kind === 'development' || info.kind === 'packaged' ? info.kind : null;
  if (info.schemaVersion !== 1 || !kind
    || typeof info.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/iu.test(info.version)
    || typeof info.builtAt !== 'string' || !Number.isFinite(Date.parse(info.builtAt))
    || new Date(info.builtAt).toISOString() !== info.builtAt
    || (info.commit !== null && (typeof info.commit !== 'string' || !/^[a-f0-9]{40}$/u.test(info.commit)))
    || typeof info.buildId !== 'string' || info.buildId.length === 0
    || typeof info.target !== 'string' || !/^[a-z\d]+-[a-z\d]+$/u.test(info.target)
    || (info.sourceDirty !== null && typeof info.sourceDirty !== 'boolean')
    || (info.commit === null) !== (info.sourceDirty === null)) return fail();
  if (options.requirePackaged && kind !== 'packaged') return fail();
  if (kind === 'packaged') {
    const target = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
    if (!['darwin-arm64', 'win32-x64'].includes(info.target) || info.target !== target
      || info.commit === null || info.sourceDirty !== false) return fail();
  }
  return Object.freeze<BuildInfo>({
    schemaVersion: 1, kind, version: info.version, builtAt: info.builtAt,
    commit: info.commit, buildId: info.buildId, target: info.target, sourceDirty: info.sourceDirty,
  });
}
