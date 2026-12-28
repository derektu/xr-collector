import path from 'node:path';

export const NIGHTLY_VERIFY_ENV = Object.freeze({
  PBT_RANDOM: '1',
  PBT_RUNS: '500',
});

export const DEFAULT_WEB_FLOW_JOBS = 3;

export const LOCAL_PREP_STAGE_NAMES = Object.freeze({
  sync: 'Sync repository (win32-x64)',
  setup: 'Install dependencies and runtimes (win32-x64)',
});

/**
 * @typedef {{ kind: 'npm' | 'node', args: string[], env?: Record<string, string> }} NightlyStageStep
 * @typedef {{
 *   id: string,
 *   name: string,
 *   requiresBuild: boolean,
 *   providesBuild?: boolean,
 *   cleanReleaseDir?: boolean,
 *   evidenceCopy?: { labelPrefix: string, destination: string },
 *   steps: NightlyStageStep[],
 * }} NightlyStage
 */

/**
 * Builds the ordered Windows local nightly verification stage descriptors.
 * @param {{ stamp: string, runEvidenceDir: string, webJobs?: number }} context
 * @returns {NightlyStage[]}
 */
export function createLocalNightlyStages({ stamp, runEvidenceDir, webJobs = DEFAULT_WEB_FLOW_JOBS }) {
  const webLabel = `${stamp}-web`;
  const desktopLabel = `${stamp}-desktop`;
  return [
    {
      id: 'verify',
      name: 'Verify (win32-x64)',
      requiresBuild: false,
      providesBuild: true,
      steps: [{ kind: 'npm', args: ['run', 'verify'], env: NIGHTLY_VERIFY_ENV }],
    },
    {
      id: 'verify-skill',
      name: 'Verify skill tests (win32-x64)',
      requiresBuild: false,
      steps: [{ kind: 'npm', args: ['run', 'test:verify-skill'] }],
    },
    {
      id: 'startup-dev',
      name: 'Startup (dev, win32-x64)',
      requiresBuild: true,
      steps: [
        {
          kind: 'node',
          args: ['.claude/skills/verify/scripts/startup.mjs', '--evidence', path.join(runEvidenceDir, 'startup-dev')],
        },
      ],
    },
    {
      id: 'web-flows',
      name: 'Web flows (win32-x64)',
      requiresBuild: false,
      evidenceCopy: { labelPrefix: webLabel, destination: path.join(runEvidenceDir, 'web') },
      steps: [
        {
          kind: 'node',
          args: [
            '.claude/skills/verify/scripts/verify.mjs', 'flows', 'run',
            '--web', '--jobs', String(webJobs), '--issue', 'nightly', '--label', webLabel,
          ],
        },
      ],
    },
    {
      id: 'desktop-flows',
      name: 'Desktop flows (win32-x64)',
      requiresBuild: true,
      evidenceCopy: { labelPrefix: desktopLabel, destination: path.join(runEvidenceDir, 'desktop') },
      steps: [
        {
          kind: 'node',
          args: [
            '.claude/skills/verify/scripts/verify.mjs', 'flows', 'run',
            '--desktop', '--issue', 'nightly', '--label', desktopLabel,
          ],
        },
      ],
    },
    {
      id: 'package-startup',
      name: 'Package and startup (win32-x64)',
      requiresBuild: false,
      cleanReleaseDir: true,
      steps: [
        { kind: 'npm', args: ['run', 'package:win'] },
        {
          kind: 'node',
          args: [
            '.claude/skills/verify/scripts/startup.mjs',
            '--app', path.join('release', 'win-unpacked', 'XR Collector.exe'),
            '--evidence', path.join(runEvidenceDir, 'startup-packaged'),
          ],
        },
      ],
    },
  ];
}
