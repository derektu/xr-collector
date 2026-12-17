// Broken, the sidebar announces an update it cannot offer or shows the wrong update step.
import { describe, expect, it } from 'vitest';
import type { DeviceUpdateStatus, DeviceUpdateStatusBase, UpdateOffer } from '../../../../src/shared/api/update-types.js';
import { sidebarUpdate, updateMessageTone } from '../../../../src/transport/web/settings/update-presentation.js';

const offer: UpdateOffer = { version: '0.1.3' };
const progress = { transferred: 0, total: 0, percent: 0 };
const base: DeviceUpdateStatusBase = {
  currentVersion: '0.1.2', target: 'darwin-arm64', installerAvailable: true,
  lastAttempt: null, lastCheckAttemptAt: null, checkedAt: null, message: '',
};

describe('sidebarUpdate', () => {
  it.each<[string, DeviceUpdateStatus]>([
    ['idle', { ...base, phase: 'idle' }],
    ['checking', { ...base, phase: 'checking', offer }],
    ['up_to_date', { ...base, phase: 'up_to_date' }],
    ['error', { ...base, phase: 'error', offer, error: { code: 'update_source_failed', detail: 'offline' } }],
  ])('keeps %s quiet', (_name, given) => {
    expect(sidebarUpdate(given)).toBeNull();
  });

  it.each<[string, DeviceUpdateStatus, string]>([
    ['available', { ...base, phase: 'available', offer }, 'available'],
    ['downloading', { ...base, phase: 'downloading', offer, progress }, 'downloading'],
    ['ready', { ...base, phase: 'ready', ready: offer, offer, checkError: null }, 'ready'],
    ['installing', { ...base, phase: 'installing', ready: offer }, 'installing'],
  ])('names the real %s step', (_name, given, expected) => {
    expect(sidebarUpdate(given)).toBe(expected);
  });

  it('shows only the version when this environment cannot install', () => {
    expect(sidebarUpdate({ ...base, installerAvailable: false, phase: 'ready', ready: offer, offer, checkError: null })).toBeNull();
  });
});

describe('updateMessageTone', () => {
  it.each<[string, 'problem' | 'offer' | 'plain', DeviceUpdateStatus]>([
    ['a failed check', 'problem', { ...base, phase: 'error', offer: null, error: { code: 'update_source_failed', detail: 'offline' } }],
    ['a failed check that keeps a ready download', 'problem', { ...base, phase: 'ready', ready: offer, offer: null, checkError: { code: 'update_source_failed', detail: 'offline' } }],
    ['a failed download', 'problem', { ...base, phase: 'error', offer, error: { code: 'update_download_failed', detail: 'checksum' } }],
    ['a new version', 'offer', { ...base, phase: 'available', offer }],
    ['a ready download', 'offer', { ...base, phase: 'ready', offer, ready: offer, checkError: null }],
    ['an up-to-date check', 'plain', { ...base, phase: 'up_to_date' }],
    ['a download in progress', 'plain', { ...base, phase: 'downloading', offer, progress }],
  ])('shows %s as %s', (_name, tone, given) => {
    expect(updateMessageTone(given)).toBe(tone);
  });
});
