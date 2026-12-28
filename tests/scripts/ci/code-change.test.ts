// Guards the developer: a Markdown-only pull request runs the verify gate for nothing, a code change or Markdown
// that tests read counts as Markdown only and merges without the gate, or a cross-platform high-risk change
// skips the Windows verification reminder in CI and local verify.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  changedWorkspaceFiles,
  crossPlatformFiles,
  formatCrossPlatformReminder,
  isCodeChange,
  needsWindowsVerification,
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
  it.each([
    { files: ['docs/building.md'], code: false },
    { files: ['README.md', 'skills/xr-collector-agent/references/api.md', '.claude/skills/verify/SKILL.md'], code: false },
    { files: ['.claude/skills/verify/features/README.md'], code: true },
    { files: ['.claude/skills/verify/features/jobs.md'], code: true },
    { files: ['skills/xr-collector-agent/SKILL.md'], code: true },
    { files: ['docs/code-guidelines.md'], code: true },
    { files: ['docs/building.md', 'src/shared/lib/time.ts'], code: true },
    { files: ['.github/workflows/ci.yml'], code: true },
    { files: ['package-lock.json'], code: true },
    { files: ['docs/notes.md.bak'], code: true },
    { files: ['.claude/skills/verify/features/archive/old.md'], code: false },
    { files: ['other/skills/xr-collector-agent/SKILL.md'], code: false },
    { files: [], code: false },
  ])('$files → code change $code', ({ files, code }) => {
    expect(isCodeChange(files)).toBe(code);
  });
});

describe('crossPlatformFiles and needsWindowsVerification', () => {
  it('flags any src/ file that imports a Node OS module or checks process.platform without hardcoding filenames', () => {
    const root = makeTempDir('xr-code-change-content-');
    writeFiles(root, {
      'src/domain/brand-new/disk.ts': "import { writeFile } from 'node:fs/promises';\nexport { writeFile };\n",
      'src/domain/brand-new/proc.ts': "import { spawn } from 'node:child_process';\nexport { spawn };\n",
      'src/domain/brand-new/db.ts': "import { DatabaseSync } from 'node:sqlite';\nexport { DatabaseSync };\n",
      'src/domain/brand-new/worker.ts': "import { Worker } from 'node:worker_threads';\nexport { Worker };\n",
      'src/domain/brand-new/platform.ts': "export const isWin = () => process.platform === 'win32';\n",
      'src/domain/brand-new/pure.ts': 'export const add = (a: number, b: number) => a + b;\n',
      'src/transport/web/Card.tsx': 'export const Card = () => null;\n',
      'tests/domain/disk.test.ts': "import { writeFile } from 'node:fs/promises';\nexport { writeFile };\n",
    });

    expect(crossPlatformFiles([
      'src/domain/brand-new/disk.ts',
      'src/domain/brand-new/proc.ts',
      'src/domain/brand-new/db.ts',
      'src/domain/brand-new/worker.ts',
      'src/domain/brand-new/platform.ts',
      'src/domain/brand-new/pure.ts',
      'src/transport/web/Card.tsx',
      'tests/domain/disk.test.ts',
    ], { cwd: root })).toEqual([
      'src/domain/brand-new/disk.ts',
      'src/domain/brand-new/proc.ts',
      'src/domain/brand-new/db.ts',
      'src/domain/brand-new/worker.ts',
      'src/domain/brand-new/platform.ts',
    ]);
    expect(needsWindowsVerification(['src/domain/brand-new/pure.ts', 'tests/domain/disk.test.ts'], { cwd: root })).toBe(false);
  });

  it('flags fixed cross-platform boundaries (desktop, scripts, verify tooling, root configs) while excluding plain docs', () => {
    const root = makeTempDir('xr-code-change-boundaries-');

    expect(crossPlatformFiles([
      'src\\desktop\\electron\\main.ts',
      'src/desktop/electron/main.ts',
      'scripts/verify.mjs',
      '.claude/skills/verify/flows/onboarding.mjs',
      'package.json',
      'electron-builder.yml',
      'scripts/README.md',
      '.claude/skills/verify/SKILL.md',
      'docs/code-guidelines.md',
    ], { cwd: root })).toEqual([
      'src/desktop/electron/main.ts',
      'scripts/verify.mjs',
      '.claude/skills/verify/flows/onboarding.mjs',
      'package.json',
      'electron-builder.yml',
    ]);
  });

  it('caps listed files in the terminal reminder while reporting the total count', () => {
    const many = Array.from({ length: 18 }, (_, index) => `scripts/tool-${index}.mjs`);
    const reminder = formatCrossPlatformReminder(many, 15);
    expect(reminder).toContain('[cross-platform]');
    expect(reminder).toContain('18');
    expect(reminder).toContain('scripts/tool-0.mjs');
    expect(reminder).toContain('scripts/tool-14.mjs');
    expect(reminder).not.toContain('scripts/tool-15.mjs');
    expect(reminder).toContain('3 more');
  });
});

describe('code-change CLI output and GitHub step summary', () => {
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

  it('prints code and cross_platform outputs and writes GITHUB_STEP_SUMMARY when a changed src/ file uses node:fs', () => {
    const repo = initRepoWithCommits([
      { 'README.md': 'init\n' },
      { 'src/domain/custom-io.ts': "import { readFile } from 'node:fs/promises';\nexport { readFile };\n" },
    ]);
    const summaryFile = path.join(repo, 'step-summary.md');
    const scriptPath = path.resolve('scripts/ci/code-change.mjs');

    const stdout = execFileSync(process.execPath, [scriptPath, 'HEAD~1', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile },
    });

    expect(stdout.trim().split(/\r?\n/u)).toEqual(['code=true', 'cross_platform=true']);
    const summary = readFileSync(summaryFile, 'utf8');
    expect(summary).toContain('src/domain/custom-io.ts');
    expect(summary).toContain('Windows');
  });

  it('prints cross_platform=false and skips step summary for pure UI changes', () => {
    const repo = initRepoWithCommits([
      { 'README.md': 'init\n' },
      { 'src/transport/web/App.tsx': 'export const x = 1;\n' },
    ]);
    const summaryFile = path.join(repo, 'step-summary.md');
    const scriptPath = path.resolve('scripts/ci/code-change.mjs');

    const stdout = execFileSync(process.execPath, [scriptPath, 'HEAD~1', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile },
    });

    expect(stdout.trim().split(/\r?\n/u)).toEqual(['code=true', 'cross_platform=false']);
    expect(() => readFileSync(summaryFile, 'utf8')).toThrow();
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
