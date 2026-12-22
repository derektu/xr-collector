import { activityLogOptions, assembleJobRecords, type JobRecords, type JobRecordsOptions } from '../../src/app/runtime/job-records.js';
import { ActivityLog } from '../../src/domain/activity/index.js';
import { JobStore } from '../../src/domain/jobs/index.js';
import type { SourceDeclarations } from '../../src/shared/sources/source-registry.js';

/** Builds an in-memory `JobRecords` pair for tests using the production `ActivityViews` wiring. */
export function memoryJobRecords(
  sources: SourceDeclarations,
  options: Pick<JobRecordsOptions, 'log' | 'now' | 'noteChange'>,
): JobRecords {
  const activity = ActivityLog.memory(activityLogOptions(options));
  return assembleJobRecords(JobStore.memory(sources, activity, options.log, options.now, options.noteChange), activity);
}
