// Guards the developer, not the user: exported functions, constants and types in src/ must have at least one
// non-test reference, so dead public surface and test-only builders do not accumulate in product code.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { defaultRepoFileLists, findDeadExports } from '../../tooling/dead-exports.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

describe('dead exports in src/', () => {
  it('reports no exported function, constant, class or type in src/ without a non-test reference', () => {
    const lists = defaultRepoFileLists(repoRoot);
    const findings = findDeadExports({ rootDir: repoRoot, ...lists });
    const message = findings
      .map((finding) => `${finding.file}:${finding.line} ${finding.name} — remove dead export, drop \`export\`, or move test-only builder to tests/support/ (see docs/code-guidelines.md, section 模組與依賴)`)
      .join('\n');
    expect(findings, message).toEqual([]);
  });

  it('catches unused functions, constants, types, self-recursive dead exports and re-exported dead symbols while allowing live consumers and presentation helpers', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'xr-dead-exports-'));
    try {
      mkdirSync(path.join(dir, 'src/domain/sample'), { recursive: true });
      mkdirSync(path.join(dir, 'src/transport/web'), { recursive: true });
      mkdirSync(path.join(dir, 'scripts'), { recursive: true });

      writeFileSync(path.join(dir, 'src/domain/sample/core.ts'), [
        'export const LIVE_CONST = 1;',
        'export const DEAD_CONST = 2;',
        'export type LiveType = { id: string };',
        'export type DeadType = { unused: boolean };',
        'export type SelfRecursiveDead = { next?: SelfRecursiveDead };',
        'export function liveHelper(item: LiveType): number { return LIVE_CONST + item.id.length; }',
        'export function deadHelper(n: number): number { return n > 0 ? deadHelper(n - 1) : 0; }',
        'export function reExportedDead(): string { return "never called"; }',
      ].join('\n'));
      writeFileSync(path.join(dir, 'src/domain/sample/index.ts'), [
        'export { liveHelper, reExportedDead, type LiveType } from "./core.js";',
      ].join('\n'));
      writeFileSync(path.join(dir, 'src/transport/web/sample-presentation.ts'), [
        'export function projectRow(value: string): { text: string } { return { text: value }; }',
        'export function formatRow(value: string): string { return projectRow(value).text; }',
        'export function unusedFormatter(value: string): string { return value.trim(); }',
      ].join('\n'));
      writeFileSync(path.join(dir, 'scripts/entry.ts'), [
        'import { liveHelper, type LiveType } from "../src/domain/sample/index.js";',
        'import { formatRow } from "../src/transport/web/sample-presentation.js";',
        'const item: LiveType = { id: formatRow("ok") };',
        'void liveHelper(item);',
      ].join('\n'));

      const findings = findDeadExports({
        rootDir: dir,
        srcFiles: [
          'src/domain/sample/core.ts',
          'src/domain/sample/index.ts',
          'src/transport/web/sample-presentation.ts',
        ],
        consumerFiles: ['scripts/entry.ts'],
      });
      expect(findings.map((finding) => `${finding.file}:${finding.name}`)).toEqual([
        'src/domain/sample/core.ts:DEAD_CONST',
        'src/domain/sample/core.ts:DeadType',
        'src/domain/sample/core.ts:SelfRecursiveDead',
        'src/domain/sample/core.ts:deadHelper',
        'src/domain/sample/core.ts:reExportedDead',
        'src/transport/web/sample-presentation.ts:unusedFormatter',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
