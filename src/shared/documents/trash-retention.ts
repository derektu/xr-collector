/** The number of days a document stays in the trash before it is purged, in the order a choice lists them. */
export const TRASH_RETENTION_DAYS = [7, 30, 90] as const;

export type TrashRetentionDays = typeof TRASH_RETENTION_DAYS[number];

/** The retention of a Vault that never chose one. */
export const DEFAULT_TRASH_RETENTION_DAYS: TrashRetentionDays = 30;

export function isTrashRetentionDays(value: unknown): value is TrashRetentionDays {
  return TRASH_RETENTION_DAYS.some((days) => days === value);
}
