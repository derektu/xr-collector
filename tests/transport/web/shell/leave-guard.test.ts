// Broken, leaving a reader with unsaved edits loses them without a question, or a reader that has
// nothing unsaved, or is no longer shown, keeps the user from leaving.
import { describe, expect, it } from 'vitest';
import { createLeaveGuard, type LeaveGuard } from '../../../../src/transport/web/shell/leave-guard.js';

function guarded(setup: (guard: LeaveGuard) => void) {
  const holding: boolean[] = [];
  const guard = createLeaveGuard((value) => holding.push(value));
  setup(guard);
  let left = 0;
  guard.attempt('youtube:a', () => { left += 1; });
  return { guard, holding, left: () => left };
}

describe('the leave guard', () => {
  it.each<[string, (guard: LeaveGuard) => void, boolean]>([
    ['nothing was edited', () => undefined, false],
    ['the shown page has an edited title', (guard) => guard.mark('youtube:a', 'title', true), true],
    ['the shown page has an edited body', (guard) => guard.mark('youtube:a', 'body', true), true],
    ['the edits were saved or discarded', (guard) => { guard.mark('youtube:a', 'body', true); guard.mark('youtube:a', 'body', false); }, false],
    ['only the title is saved while the body stays edited', (guard) => {
      guard.mark('youtube:a', 'body', true); guard.mark('youtube:a', 'title', true); guard.mark('youtube:a', 'title', false);
    }, true],
    ['the edits belong to a page no longer shown', (guard) => guard.mark('youtube:b', 'body', true), false],
    ['the page was left by browser history', (guard) => { guard.mark('youtube:a', 'body', true); guard.release(); }, false],
    ['the document stopped being editable, as when it was deleted elsewhere', (guard) => {
      guard.mark('youtube:a', 'title', true); guard.mark('youtube:a', 'body', true); guard.forget('youtube:a');
    }, false],
    ['another page forgets its edits', (guard) => { guard.mark('youtube:a', 'body', true); guard.forget('youtube:b'); }, true],
  ])('decides whether to hold the leave when %s, and the page reads the same answer', (_case, setup, held) => {
    const { guard, holding, left } = guarded(setup);
    expect({ held: holding.at(-1) === true, left: left(), unsaved: guard.edits('youtube:a').size > 0 }).toEqual({ held, left: held ? 0 : 1, unsaved: held });
  });

  it('tells the page of each change in its edits and keeps one snapshot while nothing changes', () => {
    const guard = createLeaveGuard(() => undefined);
    let changes = 0;
    guard.subscribe(() => { changes += 1; });
    guard.mark('youtube:a', 'body', true);
    const first = guard.edits('youtube:a');
    guard.mark('youtube:a', 'body', true);
    expect([changes, guard.edits('youtube:a') === first, [...first]]).toEqual([1, true, ['body']]);
    guard.forget('youtube:a');
    expect([changes, guard.edits('youtube:a').size]).toEqual([2, 0]);
  });

  it('leaves once on proceed and not on stay, and lets the next leave through after proceeding', () => {
    const stayed = guarded((guard) => guard.mark('youtube:a', 'body', true));
    stayed.guard.stay();
    expect([stayed.left(), stayed.holding.at(-1)]).toEqual([0, false]);

    const proceeded = guarded((guard) => guard.mark('youtube:a', 'body', true));
    proceeded.guard.proceed();
    proceeded.guard.proceed();
    expect([proceeded.left(), proceeded.holding.at(-1)]).toEqual([1, false]);
    proceeded.guard.attempt('youtube:a', () => undefined);
    expect(proceeded.holding.at(-1)).toBe(false);
  });
});
