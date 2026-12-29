// Guards the developer, not the user.
// A Desktop run starts only on the program under test: development Electron is refused while the
// checkout's build is older than its sources, so an old build never passes for the code under test.
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { desktopTarget, requireTarget } from '../scripts/lib/target.mjs';
import { cleanUp, temp } from './support.js';

afterEach(cleanUp);

const write = (file: string, text = '') => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const at = (file: string, seconds: number) => utimesSync(file, seconds, seconds);
const check = (target: { requires: Array<{ check: string; ok: boolean }> }, name: string) => target.requires.find((item) => item.check === name)?.ok;

describe.runIf(process.platform === 'darwin' || process.platform === 'win32')('development target', () => {
  it('is refused while dist/node or dist/web is older than the sources it was built from', () => {
    const checkout = temp('checkout');
    const sources = { web: path.join(checkout, 'src', 'transport', 'web', 'App.tsx'), node: path.join(checkout, 'src', 'shared', 'jobs', 'job-types.ts') };
    const built = { web: path.join(checkout, 'dist', 'web', 'index.html'), node: path.join(checkout, 'dist', 'node', 'desktop', 'electron', 'main.js') };
    for (const file of [...Object.values(sources), ...Object.values(built)]) write(file);
    for (const file of Object.values(sources)) at(file, 1_000);
    for (const file of Object.values(built)) at(file, 2_000);
    expect([check(desktopTarget({ checkout }), 'electronBuildCurrent'), check(desktopTarget({ checkout }), 'electronWebCurrent')]).toEqual([true, true]);

    at(sources.web, 3_000);
    expect([check(desktopTarget({ checkout }), 'electronBuildCurrent'), check(desktopTarget({ checkout }), 'electronWebCurrent')]).toEqual([true, false]);
    at(sources.node, 3_000);
    const target = desktopTarget({ checkout });
    expect(check(target, 'electronBuildCurrent')).toBe(false);
    expect(() => requireTarget(target)).toThrow(/electronWebCurrent: .*npm run build; the Web build is older than src\/transport\/web/u);
  });
});
