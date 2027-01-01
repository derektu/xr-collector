/** Every valid trigger that starts a subscription check job. */
export const CHECK_JOB_TRIGGERS = ['subscribe', 'resume', 'scheduled', 'manual'] as const;

/** Every valid job role. */
export const JOB_ROLES = ['item', 'check', 'add'] as const;

/** Every valid job lifecycle state. */
export const JOB_STATES = ['queued', 'running', 'completed', 'failed', 'interrupted'] as const;

const ACTIVE_JOB_STATES: Readonly<Record<(typeof JOB_STATES)[number], boolean>> = {
  queued: true,
  running: true,
  completed: false,
  failed: false,
  interrupted: false,
};

/** Whether a job in `state` is queued or running. */
export function isActiveJobState(state: (typeof JOB_STATES)[number]): boolean {
  return ACTIVE_JOB_STATES[state];
}

/** Every valid job execution phase. */
export const JOB_PHASES = ['resolve', 'discover', 'capture', 'save', 'index'] as const;

/** Every valid job outcome. */
export const JOB_OUTCOMES = ['created', 'existing', 'partial', 'failed', 'empty', 'skipped'] as const;

/** Maps each job phase to the role whose own work runs in that phase. */
export const JOB_PHASE_ROLES: Readonly<Record<(typeof JOB_PHASES)[number], (typeof JOB_ROLES)[number]>> = {
  resolve: 'add',
  discover: 'check',
  capture: 'item',
  save: 'item',
  index: 'item',
};

/** Every valid reason an item or check is skipped. */
export const SKIP_REASONS = ['out_of_range', 'subscription_paused', 'subscription_removed', 'deleted'] as const;

/** Every valid stop cause recorded when a job is interrupted. */
export const JOB_STOP_KINDS = ['shutdown', 'crash', 'vault_switch'] as const;
