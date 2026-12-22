import { ActivityLog, ActivityViews, type ActivityLogOptions } from '../../domain/activity/index.js';
import type { NoteChange } from '../../shared/api/changes.js';
import { throwFirstRejection } from '../../shared/lib/serial.js';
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
  const activity = await ActivityLog.open(directory, activityLogOptions(options));
  return assembleJobRecords(await JobStore.open(directory, sources, activity, options.log, options.now, options.noteChange), activity);
}

export function activityLogOptions(options: JobRecordsOptions): ActivityLogOptions {
  const { noteChange, ...activity } = options;
  return { ...activity, onRecorded: () => noteChange?.({ kind: 'activity' }) };
}

export function assembleJobRecords(jobs: JobStore, activity: ActivityLog): JobRecords {
  return {
    jobs, activity,
    views: new ActivityViews(activity, { sourceTitle: (id) => jobs.sourceTitle(id) }),
    close: async () => {
      throwFirstRejection(await Promise.allSettled([activity.close(), jobs.close()]));
    },
  };
}
