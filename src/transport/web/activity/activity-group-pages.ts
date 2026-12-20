import type { ActivityGroupPage, ActivityQuery } from '../../../shared/activity/activity-types.js';
import { errorText } from '../../../shared/lib/errors.js';

export type GroupPageReader = (
  groupId: string,
  query: { limit: number; cursor?: string; severity?: ActivityQuery['severity'] },
  signal?: AbortSignal,
) => Promise<ActivityGroupPage>;

export interface GroupPagesState {
  page: ActivityGroupPage | null;
  error: string | null;
  loading: boolean;
}

const PAGE = 10;
const ACTIVITY_PAGE_LIMIT_MAX = 100;

export class ActivityGroupPages {
  private state: GroupPagesState = { page: null, error: null, loading: false };
  private generation = 0;
  private activeAbort: AbortController | null = null;
  private groupId: string | null = null;
  private severity: ActivityQuery['severity'];
  private loaded = PAGE;

  constructor(private readonly read: GroupPageReader, private readonly onChange: (state: GroupPagesState) => void) {}

  current(): GroupPagesState {
    return this.state;
  }

  async show(groupId: string, severity: ActivityQuery['severity']): Promise<void> {
    this.activeAbort?.abort();
    const abort = new AbortController();
    this.activeAbort = abort;
    const generation = ++this.generation;
    if (this.groupId !== groupId) { this.groupId = groupId; this.loaded = PAGE; }
    this.severity = severity;
    this.set({ page: null, error: null, loading: false });
    try {
      const page = await this.checks(groupId, severity, this.loaded, abort.signal);
      if (generation === this.generation) this.set({ ...this.state, page });
    } catch (reason) {
      if (generation === this.generation) this.set({ ...this.state, error: errorText(reason, '無法讀取檢查細節。') });
    }
  }

  async older(): Promise<void> {
    const shown = this.state.page;
    const groupId = this.groupId;
    if (!shown?.nextCursor || groupId === null) return;
    const generation = this.generation;
    const cursor = shown.nextCursor;
    const signal = this.activeAbort?.signal;
    this.set({ ...this.state, loading: true });
    try {
      const next = await this.read(groupId, { limit: PAGE, cursor, severity: this.severity }, signal);
      const current = this.state.page;
      if (generation !== this.generation || !current || current.nextCursor !== cursor) return;
      this.loaded += next.checks.length;
      this.set({ ...this.state, page: { ...next, checks: [...current.checks, ...next.checks] } });
    } catch (reason) {
      if (generation === this.generation) this.set({ ...this.state, error: errorText(reason, '無法讀取更早的檢查。') });
    } finally {
      if (generation === this.generation) this.set({ ...this.state, loading: false });
    }
  }

  close(): void {
    this.generation += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  private async checks(groupId: string, severity: ActivityQuery['severity'], target: number, signal: AbortSignal): Promise<ActivityGroupPage> {
    let answer = await this.read(groupId, { limit: Math.min(ACTIVITY_PAGE_LIMIT_MAX, target), severity }, signal);
    while (answer.checks.length < target && answer.nextCursor) {
      const next = await this.read(
        groupId,
        { limit: Math.min(ACTIVITY_PAGE_LIMIT_MAX, target - answer.checks.length), cursor: answer.nextCursor, severity },
        signal,
      );
      answer = { ...next, checks: [...answer.checks, ...next.checks] };
    }
    return answer;
  }

  private set(state: GroupPagesState): void {
    this.state = state;
    this.onChange(state);
  }
}
