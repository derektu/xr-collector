// Guards the developer: a Markdown-only pull request runs the verify gate for nothing, or a code change or Markdown
// that tests read counts as Markdown only and merges without the gate.
import { describe, expect, it } from 'vitest';
import { isCodeChange } from '../../../scripts/ci/code-change.mjs';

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
