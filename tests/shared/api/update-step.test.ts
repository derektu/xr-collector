// Broken, the sidebar and the tray name an update step differently, or show a download percent before the size is known.
import { describe, expect, it } from 'vitest';
import { trayLabelText, trayModel } from '../../../src/desktop/electron/tray/tray-menu.js';
import type { DeviceUpdateStatus, DeviceUpdateStatusBase } from '../../../src/shared/api/update-types.js';
import { sidebarUpdateLabel } from '../../../src/transport/web/settings/update-presentation.js';

const offer = { version: '0.1.3' };
const base: DeviceUpdateStatusBase = {
  currentVersion: '0.1.2', target: 'darwin-arm64', installerAvailable: true,
  lastAttempt: null, lastCheckAttemptAt: null, checkedAt: null, message: '',
};

function trayText(update: DeviceUpdateStatus): string {
  const item = trayModel({ update }, new Date()).items.find((entry) => entry.kind === 'action' && entry.action === 'check_app_update');
  if (item?.kind !== 'action' || typeof item.label === 'string') throw new Error('the tray menu has no App update entry');
  return trayLabelText(item.label);
}

describe('the sidebar and the tray menu name an update step with the same words, the tray prefixed with the App update entry', () => {
  it.each<[string, DeviceUpdateStatus, string]>([
    ['available', { ...base, phase: 'available', offer }, '有新版本'],
    ['downloading with a known size', { ...base, phase: 'downloading', offer, progress: { transferred: 62, total: 100, percent: 62 } }, '下載中 62%'],
    ['downloading before the size is known', { ...base, phase: 'downloading', offer, progress: { transferred: 0, total: 0, percent: 0 } }, '下載中'],
    ['ready', { ...base, phase: 'ready', ready: offer, offer, checkError: null }, '可安裝'],
    ['installing', { ...base, phase: 'installing', ready: offer }, '安裝中'],
  ])('%s', (_case, update, words) => {
    expect(sidebarUpdateLabel(update)).toBe(words);
    expect(trayText(update).startsWith(`App 更新：${words}`)).toBe(true);
  });
});
