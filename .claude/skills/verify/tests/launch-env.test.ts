// Guards the developer, not the user.
// launchElectron sets XR_COLLECTOR_VALIDATION_CONTROL only when validationControl is true (default),
// so negative startup checks can launch Electron without the flag and verify the control channel stays off.
import { describe, expect, it } from 'vitest';
import { electronLaunchEnv } from '../scripts/lib/electron.mjs';

describe('electron launch env', () => {
  const base = { profile: '/run/profile', agentPort: 7200, documents: '/run/documents' };

  it('enables XR_COLLECTOR_VALIDATION_CONTROL by default and omits it when validationControl is false', () => {
    const enabled = electronLaunchEnv({ ...base, baseEnv: {} });
    expect(enabled.XR_COLLECTOR_VALIDATION_CONTROL).toBe('1');
    expect(enabled.XR_COLLECTOR_VALIDATION_HIDDEN).toBe('1');

    const disabled = electronLaunchEnv({ ...base, baseEnv: {}, validationControl: false, hidden: false });
    expect(disabled.XR_COLLECTOR_VALIDATION_CONTROL).toBeUndefined();
    expect(disabled.XR_COLLECTOR_VALIDATION_HIDDEN).toBeUndefined();
  });
});
