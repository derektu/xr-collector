// Broken, settings chosen for an earlier recognition of an address carry over, the add dialog subscribes with a setting its field rejects, or
// the status last chosen in the dialog overwrites an existing subscription's own.
import { afterEach, describe, expect, it } from 'vitest';
import type { SingleUrlRecognition, SourceSettingField, SubscriptionUrlRecognition } from '../../../../src/shared/sources/source-info-types.js';
import { rememberDocumentStatus, settingsFor, subscribeWaitsForSettings } from '../../../../src/transport/web/adding/add-content.js';

function recognition(): SubscriptionUrlRecognition {
  return {
    status: 'ready', capability: 'subscription', sourceType: 'youtube', kind: 'channel', kindLabel: 'YouTube 頻道',
    url: 'https://www.youtube.com/@a', target: { id: 'a', title: '頻道 A', url: 'https://www.youtube.com/@a' },
    subscription: null, settings: { intervalMinutes: 60, backfillDays: 7, documentStatus: 'published' }, autoCollection: true, actions: [],
  };
}

const fields: SourceSettingField[] = [
  { input: 'number', key: 'backfillDays', label: '天數', min: 1, max: 60, unit: '天', default: 7 },
];

describe('add dialog settings', () => {
  it('settings chosen for one recognition do not carry over to a new recognition of the address', () => {
    const first = recognition();
    const chosen = { recognition: first, settings: { intervalMinutes: 15, backfillDays: 30, documentStatus: 'published' as const } };
    expect(settingsFor(chosen, first)).toBe(chosen.settings);
    const again = recognition();
    expect(settingsFor(chosen, again)).toEqual(again.settings);
  });

  afterEach(() => rememberDocumentStatus('subscribe', 'published'));

  it('a new subscription starts with the status last subscribed with; an existing subscription keeps its own', () => {
    rememberDocumentStatus('subscribe', 'draft');
    expect(settingsFor(null, recognition())?.documentStatus).toBe('draft');
    const existing = { ...recognition(), subscription: { id: 'a', enabled: false, settings: recognition().settings } };
    expect(settingsFor(null, existing)?.documentStatus).toBe('published');
  });

  it('returns null settings for non-subscription recognitions', () => {
    const single: SingleUrlRecognition = {
      status: 'ready', capability: 'single', sourceType: 'youtube', kind: 'video', kindLabel: 'YouTube 影片',
      url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
      target: { id: 'aaaaaaaaaaa', title: null, url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' },
      actions: [], alternative: null,
    };
    expect(settingsFor(null, single)).toBeNull();
    expect(settingsFor(null, { status: 'unsupported', url: 'bad', sourceType: null, message: '不支援' })).toBeNull();
  });

  it('a new subscription waits while a setting holds a value its field rejects; collecting and resuming never wait', () => {
    const rejected = { intervalMinutes: 60, backfillDays: 0, documentStatus: 'published' as const };
    expect(subscribeWaitsForSettings({ id: 'subscribe' }, fields, rejected)).toBe(true);
    expect(subscribeWaitsForSettings({ id: 'subscribe' }, fields, { intervalMinutes: 60, backfillDays: 7, documentStatus: 'published' })).toBe(false);
    expect(subscribeWaitsForSettings({ id: 'collect' }, fields, rejected)).toBe(false);
    expect(subscribeWaitsForSettings({ id: 'resume' }, fields, rejected)).toBe(false);
    expect(subscribeWaitsForSettings(null, fields, rejected)).toBe(false);
  });
});
