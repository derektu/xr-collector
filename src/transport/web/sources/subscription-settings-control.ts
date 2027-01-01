import { errorText } from '../../../shared/lib/errors.js';
import { settingsErrors } from '../../../shared/sources/collection-settings.js';
import type { SourceSettingField } from '../../../shared/sources/source-info-types.js';
import type { SubscriptionBase, SubscriptionSettings } from '../../../shared/subscriptions/subscription-types.js';
import {
  confirmSentSettings,
  confirmSettings,
  editSettingsForm,
  hasUnsavedSettings,
  openSettingsForm,
  unsentSettingsPatch,
  type SettingsDraft,
  type SettingsForm,
} from './settings-form.js';

export type SettingsSaveState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

export interface SubscriptionSettingsSnapshot {
  subscriptionKey: string | null;
  shown: SettingsDraft;
  saving: SettingsSaveState;
  unsaved: boolean;
  showSaved: boolean;
}

export interface SubscriptionSettingsPort {
  fields(type: string): readonly SourceSettingField[];
  parsePatch(type: string, draft: SettingsDraft): Partial<SubscriptionSettings> | null;
  save(type: string, id: string, patch: Partial<SubscriptionSettings>): Promise<SubscriptionBase>;
  onSaved(): void;
}

const EMPTY_DRAFT: SettingsDraft = {};

const EMPTY_SNAPSHOT: SubscriptionSettingsSnapshot = {
  subscriptionKey: null,
  shown: EMPTY_DRAFT,
  saving: { kind: 'idle' },
  unsaved: false,
  showSaved: false,
};

export class SubscriptionSettingsControl {
  private target: { key: string; type: string; id: string } | null = null;
  private form: SettingsForm | null = null;
  private saving: SettingsSaveState = { kind: 'idle' };
  private inFlight = 0;
  private savedInBatch = false;
  private queue: Promise<void> = Promise.resolve();
  private mounted = false;
  private session = 0;
  private readonly listeners = new Set<() => void>();
  private current: SubscriptionSettingsSnapshot = EMPTY_SNAPSHOT;

  constructor(private readonly port: SubscriptionSettingsPort) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly snapshot = (): SubscriptionSettingsSnapshot => this.current;

  mount(): void {
    this.mounted = true;
    if (this.form) this.emit();
  }

  unmount(): void {
    this.mounted = false;
  }

  open(type: string, id: string, settings: SubscriptionSettings): void {
    const key = `${type}:${id}`;
    if (this.target?.key === key && this.form) return;
    this.session += 1;
    this.target = { key, type, id };
    this.form = openSettingsForm(key, settings);
    this.saving = { kind: 'idle' };
    this.inFlight = 0;
    this.savedInBatch = false;
    this.queue = Promise.resolve();
    if (this.mounted) this.emit();
  }

  edit(patch: SettingsDraft): void {
    if (!this.mounted || !this.target || !this.form) return;
    this.form = editSettingsForm(this.form, patch);
    const typedKeys = this.port.fields(this.target.type)
      .filter((field) => field.input === 'number')
      .map((field) => field.key);
    const typed = Object.keys(patch).some((key) => typedKeys.includes(key));
    if (typed) {
      if (this.inFlight === 0) this.saving = { kind: 'idle' };
      this.emit();
      return;
    }
    this.emit();
    this.commit();
  }

  commit(): void {
    if (!this.mounted || !this.target || !this.form) return;
    const { type, id } = this.target;
    const targetDraft = this.form.shown;
    if (settingsErrors(this.port.fields(type), targetDraft).length > 0) return;
    if (this.inFlight === 0 && Object.keys(unsentSettingsPatch(this.form.confirmed, targetDraft)).length === 0) {
      if (this.saving.kind === 'error') {
        this.saving = { kind: 'idle' };
        this.emit();
      }
      return;
    }
    const runSession = this.session;
    if (this.inFlight === 0) this.savedInBatch = false;
    this.inFlight += 1;
    this.saving = { kind: 'saving' };
    this.emit();

    const send = async () => {
      const initialForm = this.sessionForm(runSession);
      if (!initialForm) return;
      let outcome: 'saved' | 'unchanged' | 'error' = 'unchanged';
      let failureMessage = '';
      try {
        const draft = unsentSettingsPatch(initialForm.confirmed, targetDraft);
        if (Object.keys(draft).length > 0) {
          const patch = this.port.parsePatch(type, draft);
          if (patch !== null) {
            const updated = await this.port.save(type, id, patch);
            const currentForm = this.sessionForm(runSession);
            if (!currentForm) return;
            const confirmed = confirmSentSettings(currentForm.confirmed, patch, updated.settings);
            this.form = confirmSettings(currentForm, confirmed);
            this.savedInBatch = true;
            outcome = 'saved';
          }
        }
      } catch (error) {
        if (!this.sessionForm(runSession)) return;
        outcome = 'error';
        failureMessage = errorText(error, '無法儲存，請稍後再試。');
      } finally {
        if (this.sessionForm(runSession)) this.inFlight -= 1;
      }
      const latestForm = this.sessionForm(runSession);
      if (!latestForm) return;
      if (this.inFlight === 0) {
        const savedInBatch = this.savedInBatch;
        this.savedInBatch = false;
        if (outcome === 'error') {
          this.saving = { kind: 'error', message: failureMessage };
        } else if (savedInBatch && !hasUnsavedSettings(latestForm)) {
          this.saving = { kind: 'saved' };
        } else {
          this.saving = { kind: 'idle' };
        }
      }
      if (!this.isMounted()) return;
      this.emit();
      if (outcome !== 'unchanged') this.port.onSaved();
    };
    this.queue = this.queue.then(send);
  }

  private sessionForm(runSession: number): SettingsForm | null {
    return this.session === runSession ? this.form : null;
  }

  private isMounted(): boolean {
    return this.mounted;
  }

  private emit(): void {
    const form = this.form;
    const unsaved = form ? hasUnsavedSettings(form) : false;
    this.current = form ? {
      subscriptionKey: form.subscriptionId,
      shown: form.shown,
      saving: this.saving,
      unsaved,
      showSaved: this.saving.kind === 'saved' && !unsaved,
    } : EMPTY_SNAPSHOT;
    for (const listener of [...this.listeners]) listener();
  }
}
