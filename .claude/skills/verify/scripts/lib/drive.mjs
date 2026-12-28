// Driving an instance with headless Chromium and recording evidence. A flow opens a page, runs
// scenarios through a recorder, and finishes it; the recorder writes the screenshots and
// results.json into the instance's evidence folder (.local/ticket-artifacts/<issue>/[<label>-]<local time>/).
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { environment } from './platform.mjs';

/** What the UI shows once loaded: a page of the app, or Onboarding while no Vault is ready. */
export const LOADED = '[data-testid^="page-"], .onboarding-screen';

/**
 * Resolves once the page has drawn its current styles: the next frame has applied them, and the
 * transitions they started have ended.
 */
export async function painted(page) {
  await page.evaluate(async () => {
    const frame = () => new Promise((resolve) => { requestAnimationFrame(() => resolve()); });
    await frame();
    await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
    await frame();
  });
}

/**
 * Collects a page's console errors and its uncaught exceptions. An uncaught exception fails the run
 * (see recorder's finish); console errors are kept as evidence.
 */
export function watchErrors(page, into = { consoleErrors: [], pageErrors: [] }) {
  page.on('console', (message) => { if (message.type() === 'error') into.consoleErrors.push(message.text()); });
  page.on('pageerror', (error) => into.pageErrors.push(String(error.stack ?? error)));
  return into;
}

/** A headless page on the instance's UI, zh-TW, Taipei time, dark scheme by default. */
export async function openPage(instance, { viewport = { width: 1280, height: 860 }, colorScheme = 'dark', route = '/' } = {}) {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport, locale: 'zh-TW', timezoneId: 'Asia/Taipei', colorScheme });
    const page = await context.newPage();
    const { consoleErrors, pageErrors } = watchErrors(page);
    await page.goto(`${instance.url}${route}`);
    await page.locator(LOADED).first().waitFor({ timeout: 30_000 });
    return { browser, context, page, consoleErrors, pageErrors, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/**
 * One check of results.json. `detail` ({ id, expected, actual }) gives the check a stable ID, so two
 * runs of a flow compare check by check, and says what was expected and what was seen.
 */
export function checkEntry(ok, text, detail) {
  if (!detail) return { ok: Boolean(ok), text };
  return { id: detail.id, ok: Boolean(ok), text, expected: detail.expected, actual: detail.actual };
}

/** The line printed for a failed check: its ID, text, and what was expected against what was seen. */
export function failureHint(text, detail) {
  if (!detail) return text;
  const show = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
  return `[${detail.id}] ${text}\n      預期：${show(detail.expected)}\n      實際：${show(detail.actual)}`;
}

const TRANSIENT_SCREENSHOT_ERROR = /Unable to capture screenshot/iu;
const SCREENSHOT_ATTEMPTS = 3;

async function captureScreenshot(from, target) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await from.screenshot({ path: target });
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= SCREENSHOT_ATTEMPTS || !TRANSIENT_SCREENSHOT_ERROR.test(message)) throw error;
      await painted(from).catch(() => undefined);
    }
  }
}

/**
 * Records scenarios for one flow. `scenario(id, title, body)` runs `body({ expect, shot, themed, note })`:
 * `expect(ok, text, detail?)` records a check (see checkEntry), `shot(name, page?)` saves `<id>-<name>.png` (of another
 * page when given), `themed(name)` saves
 * dark and light variants, `note(key, value)` keeps an observation. A throw fails the scenario and
 * saves `<id>-error.png`. `finish(extra)` writes results.json and returns whether the run passed:
 * every scenario passed, and `extra` names no `error` (the flow stopped), no `cleanupError` (stopping
 * the app or server failed) and no `pageErrors` (an uncaught exception in a page). A flow calls it
 * once the run's cleanup is done, so results.json never says passed for a run that failed after it.
 * `page` may be a function returning the page, for a flow whose page changes (a relaunched Electron).
 */
export function recorder(instance, page, { file = 'results.json' } = {}) {
  const results = [];
  const shots = [];
  const current = () => (typeof page === 'function' ? page() : page);
  const save = async (name, from = current()) => {
    const target = path.join(instance.evidence, `${name}.png`);
    await captureScreenshot(from, target);
    shots.push(path.basename(target));
    return target;
  };
  return {
    shot: save,
    async scenario(id, title, body) {
      const checks = [];
      const observations = {};
      const expect = (ok, text, detail) => {
        checks.push(checkEntry(ok, text, detail));
        if (!ok) console.log(`  ✗ ${id}: ${failureHint(text, detail)}`);
      };
      const shot = (name, from) => save(`${id}-${name}`, from);
      const themed = async (name) => {
        for (const scheme of ['dark', 'light']) {
          await current().emulateMedia({ colorScheme: scheme });
          await painted(current());
          await shot(`${name}-${scheme}`);
        }
        await current().emulateMedia({ colorScheme: 'dark' });
      };
      try {
        await body({ expect, shot, themed, note: (key, value) => { observations[key] = value; } });
      } catch (error) {
        checks.push({ ok: false, text: `例外：${String(error.message).split('\n')[0]}` });
        await shot('error').catch(() => undefined);
      }
      const pass = checks.length > 0 && checks.every((check) => check.ok);
      results.push({ id, title, pass, checks, observations });
      console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${title}`);
      return pass;
    },
    async finish(extra = {}) {
      // A driver/cleanup error is part of the run result, not only its process exit status.
      const passed = !extra.error && !extra.cleanupError && !extra.pageErrors?.length
        && results.length > 0 && results.every((result) => result.pass);
      await writeFile(path.join(instance.evidence, file), JSON.stringify({
        issue: instance.issue, label: instance.label ?? null, checkout: instance.checkout,
        commit: instance.commit, dirty: instance.dirty, sourceHash: instance.sourceHash, data: instance.data,
        // The machine the run executed on: platform, OS, Node's and the machine's architecture.
        environment: environment(),
        layer: instance.layer ?? 'Web 模式（headless Chromium）', ...(instance.target ? { target: instance.target } : { url: instance.url }),
        finishedAt: new Date().toISOString(),
        passed, results, shots, ...extra,
      }, null, 2));
      return passed;
    },
  };
}
