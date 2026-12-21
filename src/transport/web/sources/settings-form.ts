import type { SubscriptionSettings } from '../../../shared/subscriptions/subscription-types.js';

export type SettingsDraft = Record<string, string | number>;

export type SettingsForm = {
  subscriptionId: string;
  confirmed: SettingsDraft;
  shown: SettingsDraft;
};

export function openSettingsForm(subscriptionId: string, settings: SubscriptionSettings): SettingsForm {
  return { subscriptionId, confirmed: settings, shown: settings };
}

export function editSettingsForm(form: SettingsForm, patch: SettingsDraft): SettingsForm {
  return { ...form, shown: { ...form.shown, ...patch } };
}

export function unsentSettingsPatch(confirmed: SettingsDraft, target: SettingsDraft): SettingsDraft {
  return Object.fromEntries(
    Object.entries(target).filter(([key, value]) => value !== confirmed[key]),
  );
}

export function confirmSentSettings(
  confirmed: SettingsDraft,
  sent: Readonly<Record<string, unknown>>,
  returned: SettingsDraft,
): SettingsDraft {
  const next: SettingsDraft = { ...confirmed };
  for (const [key, value] of Object.entries(returned)) {
    if (Object.hasOwn(sent, key)) next[key] = value;
  }
  return next;
}

export function confirmSettings(form: SettingsForm, confirmed: SettingsDraft): SettingsForm {
  return { ...form, confirmed };
}

export function hasUnsavedSettings(form: SettingsForm): boolean {
  return Object.keys(unsentSettingsPatch(form.confirmed, form.shown)).length > 0;
}
