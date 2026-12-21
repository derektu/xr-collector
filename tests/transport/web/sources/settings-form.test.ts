// Broken, saving subscription settings drops failed edits, sends fields the user did not change, or misreports unsaved state.
import { describe, expect, it } from 'vitest';
import {
  confirmSentSettings,
  confirmSettings,
  editSettingsForm,
  hasUnsavedSettings,
  openSettingsForm,
  unsentSettingsPatch,
} from '../../../../src/transport/web/sources/settings-form.js';

const opened = { intervalMinutes: 60, backfillDays: 7, backfillMaxItems: 30, documentStatus: 'published' as const };

describe('a save sends only the fields differing from server-confirmed settings', () => {
  it.each([
    { rule: 'nothing edited sends nothing', saves: [[]], patch: {} },
    { rule: 'an untouched field is not sent with an edited one', saves: [[{ backfillMaxItems: 25 }]], patch: { backfillMaxItems: 25 } },
    { rule: 'fields edited before one save are sent together', saves: [[{ backfillDays: 2 }, { backfillMaxItems: 25 }]], patch: { backfillDays: 2, backfillMaxItems: 25 } },
    { rule: 'a field already confirmed is not sent again', saves: [[{ intervalMinutes: 30 }], [{ backfillDays: 2 }]], patch: { backfillDays: 2 } },
    { rule: 'a field changed back to its opened value after confirmation is sent', saves: [[{ backfillDays: 2 }], [{ backfillDays: 7 }]], patch: { backfillDays: 7 } },
    { rule: 'a field edited back before saving sends nothing', saves: [[{ backfillDays: 2 }, { backfillDays: 7 }]], patch: {} },
  ])('$rule', ({ saves, patch }) => {
    let form = openSettingsForm('rss:a', opened);
    let last = {};
    for (const edits of saves) {
      for (const edit of edits) form = editSettingsForm(form, edit);
      last = unsentSettingsPatch(form.confirmed, form.shown);
      form = confirmSettings(form, form.shown);
    }
    expect(last).toEqual(patch);
  });

  it('keeps an unconfirmed field in the next patch after a failed save and tracks unsaved state', () => {
    const firstEdit = editSettingsForm(openSettingsForm('rss:a', opened), { intervalMinutes: 30 });
    expect(unsentSettingsPatch(firstEdit.confirmed, firstEdit.shown)).toEqual({ intervalMinutes: 30 });
    expect(hasUnsavedSettings(firstEdit)).toBe(true);

    const secondEdit = editSettingsForm(firstEdit, { backfillDays: 2 });
    expect(unsentSettingsPatch(secondEdit.confirmed, secondEdit.shown)).toEqual({ intervalMinutes: 30, backfillDays: 2 });
    expect(hasUnsavedSettings(secondEdit)).toBe(true);

    const partialConfirmed = confirmSettings(secondEdit, { ...opened, backfillDays: 2 });
    expect(hasUnsavedSettings(partialConfirmed)).toBe(true);
    expect(unsentSettingsPatch(partialConfirmed.confirmed, partialConfirmed.shown)).toEqual({ intervalMinutes: 30 });

    const fullyConfirmed = confirmSettings(secondEdit, { ...opened, intervalMinutes: 30, backfillDays: 2 });
    expect(hasUnsavedSettings(fullyConfirmed)).toBe(false);
    expect(fullyConfirmed.shown).toEqual({ ...opened, intervalMinutes: 30, backfillDays: 2 });
  });

  it('clears unsaved state when an unconfirmed edit is reverted to the confirmed value', () => {
    const edited = editSettingsForm(openSettingsForm('rss:a', opened), { intervalMinutes: 30 });
    expect(hasUnsavedSettings(edited)).toBe(true);
    const reverted = editSettingsForm(edited, { intervalMinutes: 60 });
    expect(hasUnsavedSettings(reverted)).toBe(false);
    expect(unsentSettingsPatch(reverted.confirmed, reverted.shown)).toEqual({});
  });

  it('confirms only sent fields so unrelated server changes do not turn into unsent edits', () => {
    const edited = editSettingsForm(openSettingsForm('rss:a', opened), { intervalMinutes: 30 });
    const sent = unsentSettingsPatch(edited.confirmed, edited.shown);
    const merged = confirmSentSettings(edited.confirmed, sent, { ...opened, intervalMinutes: 30, backfillMaxItems: 99 });
    const confirmed = confirmSettings(edited, merged);
    expect(hasUnsavedSettings(confirmed)).toBe(false);
    expect(unsentSettingsPatch(confirmed.confirmed, confirmed.shown)).toEqual({});
  });
});
