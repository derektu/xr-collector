import { changedWorkspaceFiles, crossPlatformFiles, formatCrossPlatformReminder } from './ci/code-change.mjs';
import { resolveNpmCommand } from './lib/node-runtime.mjs';
import { runWithinLimit } from './lib/time-limited-process.mjs';
import { VERIFY_STEPS } from './lib/time-limits.mjs';

let failed = false;
for (const { step, limit } of VERIFY_STEPS) {
  try {
    const { command, args } = resolveNpmCommand(['run', step]);
    const code = await runWithinLimit(step, command, args, { limit });
    if (code !== 0) {
      process.exitCode = code;
      failed = true;
      break;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
    failed = true;
    break;
  }
}

if (!failed) {
  try {
    const hits = crossPlatformFiles(changedWorkspaceFiles());
    if (hits.length > 0) console.log(`\n${formatCrossPlatformReminder(hits)}`);
  } catch {}
}
