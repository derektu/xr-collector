import { ActivityLog, ActivityViews, type ActivityLogOptions } from '../../domain/activity/index.js';
import type { NoteChange } from '../../shared/api/changes.js';
import type { SourceDeclarations } from '../../shared/sources/source-registry.js';
import { JobStore } from '../../domain/jobs/index.js';

export interface JobRecords {
  jobs: JobStore;
  activity: ActivityLog;
  views: ActivityViews;
  close(): Promise<void>;
}

export interface JobRecordsOptions extends Pick<ActivityLogOptions, 'log' | 'timers'> {
  now?: () => Date;
  noteChange?: NoteChange;
}

export async function openJobRecords(directory: string, sources: SourceDeclarations, options: JobRecordsOptions): Promise<JobRecords> {
  const activity = await ActivityLog.open(directory, activityOptions(options));
  return records(await JobStore.open(directory, sources, activity, options.log, options.now, options.noteChange), activity);
}

export function memoryJobRecords(sources: SourceDeclarations, options: Pick<JobRecordsOptions, 'log' | 'now' | 'noteChange'>): JobRecords {
  const activity = ActivityLog.memory(activityOptions(options));
  return records(JobStore.memory(sources, activity, options.log, options.now, options.noteChange), activity);
}

function activityOptions(options: JobRecordsOptions): ActivityLogOptions {
  const { noteChange, ...activity } = options;
  return { ...activity, onRecorded: () => noteChange?.({ kind: 'activity' }) };
}

function records(jobs: JobStore, activity: ActivityLog): JobRecords {
  return {
    jobs, activity,
    views: new ActivityViews(activity, { sourceTitle: (id) => jobs.sourceTitle(id) }),
    close: async () => {
      const closed = await Promise.allSettled([activity.close(), jobs.close()]);
      const failed = closed.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}
