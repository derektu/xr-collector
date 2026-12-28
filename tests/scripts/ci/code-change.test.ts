// Guards the developer: a docs-only PR runs the verify gate unnecessarily, a code change or a doc
// referenced by tests slips past the gate, or a cross-platform high-risk change skips the local
// Windows verification reminder.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  changedWorkspaceFiles,
  crossPlatformFiles,
  formatCrossPlatformReminder,
  isCodeChange,
} from '../../../scripts/ci/code-change.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('isCodeChange', () => {
  it('skips only unreferenced docs/**/*.md changes and requires verify for any other file or test-referenced doc', () => {
    const root = makeTempDir('xr-code-change-docs-');
    writeFiles(root, {
      'tests/tooling/check.test.ts': "const doc = readFileSync('docs/referenced.md', 'utf8');\n",
      'tests/README.md': 'Mentions docs/unreferenced.md in plain docs only.\n',
    });

    expect(isCodeChange(['docs/unreferenced.md'], { cwd: root })).toBe(false);
    expect(isCodeChange(['docs/nested/guide.md'], { cwd: root })).toBe(false);
    expect(isCodeChange([], { cwd: root })).toBe(false);

    expect(isCodeChange(['docs/referenced.md'], { cwd: root })).toBe(true);
    expect(isCodeChange(['docs/unreferenced.md', 'docs/referenced.md'], { cwd: root })).toBe(true);
    expect(isCodeChange(['README.md'], { cwd: root })).toBe(true);
    expect(isCodeChange(['AGENTS.md'], { cwd: root })).toBe(true);
    expect(isCodeChange(['skills/xr-collector-agent/SKILL.md'], { cwd: root })).toBe(true);
    expect(isCodeChange(['.claude/skills/verify/features/jobs.md'], { cwd: root })).toBe(true);
    expect(isCodeChange(['docs/notes.md.bak'], { cwd: root })).toBe(true);
    expect(isCodeChange(['docs/unreferenced.md', 'src/shared/lib/time.ts'], { cwd: root })).toBe(true);
  });
});

describe('crossPlatformFiles', () => {
  it('flags narrowed cross-platform paths while excluding scripts/ci, general src, and plain docs', () => {
    expect(crossPlatformFiles([
      'src\\desktop\\electron\\main.ts',
      'src/desktop/electron/main.ts',
      'scripts/package/package-app.mjs',
      'scripts/runtime/prepare-runtime.mjs',
      'scripts/lib/node-runtime.mjs',
      '.claude/skills/verify/flows/onboarding.mjs',
      'package.json',
      'package-lock.json',
      '.nvmrc',
      'electron-builder.yml',
      'scripts/ci/code-change.mjs',
      'scripts/verify.mjs',
      'src/domain/jobs/job-store.ts',
      'scripts/lib/README.md',
      '.claude/skills/verify/SKILL.md',
      'docs/code-guidelines.md',
    ])).toEqual([
      'src/desktop/electron/main.ts',
      'scripts/package/package-app.mjs',
      'scripts/runtime/prepare-runtime.mjs',
      'scripts/lib/node-runtime.mjs',
      '.claude/skills/verify/flows/onboarding.mjs',
      'package.json',
      'package-lock.json',
      '.nvmrc',
      'electron-builder.yml',
    ]);

    expect(formatCrossPlatformReminder(['scripts/lib/node-runtime.mjs'])).toContain('scripts/lib/node-runtime.mjs');
    expect(formatCrossPlatformReminder([])).toBe('');
  });
});

describe('code-change CLI and changedWorkspaceFiles', () => {
  function initRepoWithCommits(filesPerCommit: Array<Record<string, string>>): string {
    const dir = makeTempDir('xr-code-change-cli-');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    for (const [index, files] of filesPerCommit.entries()) {
      writeFiles(dir, files);
      git('add', '-A');
      git('commit', '-m', `commit ${index}`);
    }
    return dir;
  }

  it('prints only code=true|false from CLI', () => {
    const repo = initRepoWithCommits([
      { 'README.md': 'init\n' },
      { 'docs/guide.md': 'hello\n' },
      { 'src/app.ts': 'export const x = 1;\n' },
    ]);
    const scriptPath = path.resolve('scripts/ci/code-change.mjs');

    expect(execFileSync(process.execPath, [scriptPath, 'HEAD~2', 'HEAD~1'], { cwd: repo, encoding: 'utf8' }).trim())
      .toBe('code=false');
    expect(execFileSync(process.execPath, [scriptPath, 'HEAD~1', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim())
      .toBe('code=true');
  });

  it('collects unstaged, staged, untracked, and commits ahead of origin/main via changedWorkspaceFiles', () => {
    const repo = initRepoWithCommits([
      { 'README.md': 'base\n' },
      { 'scripts/ahead.mjs': 'export const ahead = 1;\n' },
    ]);
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD~1'], { cwd: repo, encoding: 'utf8' });
    writeFiles(repo, {
      'README.md': 'edited\n',
      'scripts/staged.mjs': 'export const a = 1;\n',
      'scripts/untracked.mjs': 'export const b = 2;\n',
    });
    execFileSync('git', ['add', 'scripts/staged.mjs'], { cwd: repo, encoding: 'utf8' });

    expect(changedWorkspaceFiles(repo).sort()).toEqual([
      'README.md',
      'scripts/ahead.mjs',
      'scripts/staged.mjs',
      'scripts/untracked.mjs',
    ]);

    const nonGit = makeTempDir('xr-code-change-nogit-');
    expect(changedWorkspaceFiles(nonGit)).toEqual([]);
  });
});
