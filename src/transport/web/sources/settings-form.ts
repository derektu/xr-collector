import type { SubscriptionSettings } from '../../../shared/subscriptions/subscription-types.js';

export type SettingsDraft = Record<string, string | number>;

export type SettingsForm = {
  subscriptionId: string;
  sent: SettingsDraft;
  shown: SettingsDraft;
};

export function openSettingsForm(subscriptionId: string, settings: SubscriptionSettings): SettingsForm {
  return { subscriptionId, sent: settings, shown: settings };
}

export function editSettingsForm(form: SettingsForm, patch: SettingsDraft): SettingsForm {
  return { ...form, shown: { ...form.shown, ...patch } };
}

export function takeUnsent(form: SettingsForm): { form: SettingsForm; patch: SettingsDraft } {
  const patch: SettingsDraft = Object.fromEntries(
    Object.entries(form.shown).filter(([key, value]) => value !== form.sent[key]),
  );
  return { form: { ...form, sent: form.shown }, patch };
}
