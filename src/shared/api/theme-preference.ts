import { isOneOf } from '../lib/guards.js';
import type { ThemePreference } from './desktop-types.js';

export const THEME_PREFERENCES: readonly ThemePreference[] = ['system', 'dark', 'light'];

/** Whether `value` is a supported theme preference. */
export function isThemePreference(value: unknown): value is ThemePreference {
  return isOneOf(value, THEME_PREFERENCES);
}
