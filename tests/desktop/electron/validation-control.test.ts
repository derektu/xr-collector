// Broken, a packaged App or a normal launch without the flag opens the validation control channel.
import { describe, expect, it } from 'vitest';
import { isValidationControlEnabled } from '../../../src/desktop/electron/validation-control.js';

describe('isValidationControlEnabled', () => {
  it.each([
    [{ XR_COLLECTOR_VALIDATION_CONTROL: '1' }, false, true],
    [{}, false, false],
    [{ XR_COLLECTOR_VALIDATION_CONTROL: '0' }, false, false],
    [{ XR_COLLECTOR_VALIDATION_CONTROL: '' }, false, false],
    [{ XR_COLLECTOR_VALIDATION_CONTROL: '1' }, true, false],
    [{}, true, false],
  ])('with env=%o and packaged=%s returns %s', (env, packaged, expected) => {
    expect(isValidationControlEnabled(env, packaged)).toBe(expected);
  });
});
