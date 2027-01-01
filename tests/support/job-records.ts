import { activityLogOptions, assembleJobRecords, type JobRecords, type JobRecordsOptions } from '../../src/app/runtime/job-records.js';
import { ActivityLog } from '../../src/domain/activity/index.js';
import { JobStore } from '../../src/domain/jobs/index.js';
import type { SourceDeclarations } from '../../src/shared/sources/source-registry.js';
import { TestJobChanges, registerJobChanges } from './job-harness.js';

/** Builds an in-memory `JobRecords` pair for tests using the production `ActivityViews` wiring. */
export function memoryJobRecords(
  sources: SourceDeclarations,
  options: Pick<JobRecordsOptions, 'log' | 'now' | 'noteChange'>,
): JobRecords {
  const changes = new TestJobChanges(options.noteChange);
  const activity = ActivityLog.memory(activityLogOptions({ ...options, noteChange: changes.note }));
  const records = assembleJobRecords(JobStore.memory(sources, activity, options.log, options.now, changes.note), activity);
  registerJobChanges(records.jobs, changes);
  return records;
}
