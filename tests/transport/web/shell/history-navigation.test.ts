// Broken, Back leaves the App or lands on the wrong page, or a document opened from a subscription loses its way back.
import { describe, expect, it } from 'vitest';
import { backTarget, openedFromSource, readAppHistoryState, readerOrigin, trashBackTarget } from '../../../../src/transport/web/shell/history-navigation.js';

describe('Back controls', () => {
  it('Back returns through an entry the app pushed and goes to the fallback page when the page was opened directly', () => {
    expect(backTarget(readAppHistoryState({ returnable: true }), '/documents')).toEqual({ kind: 'history' });
    expect(backTarget(readAppHistoryState(null), '/documents')).toEqual({ kind: 'go', path: '/documents', replace: false });
    expect(backTarget(readAppHistoryState({ documentsScroll: 120 }), '/')).toEqual({ kind: 'go', path: '/', replace: false });
    expect(backTarget(readAppHistoryState({ returnable: 'yes' }), '/documents')).toEqual({ kind: 'go', path: '/documents', replace: false });
  });

  it('Back from a page that no longer exists replaces its entry instead of pushing a new one', () => {
    expect(backTarget(readAppHistoryState(null), '/', true)).toEqual({ kind: 'go', path: '/', replace: true });
    expect(backTarget(readAppHistoryState({ returnable: true }), '/', true)).toEqual({ kind: 'history' });
  });

  it('a document counts as opened from a subscription only when the subscription page pushed its entry', () => {
    expect(openedFromSource(readAppHistoryState({ returnable: true, from: 'source', documentsScroll: 0 }))).toBe(true);
    expect(openedFromSource(readAppHistoryState({ returnable: true }))).toBe(false);
    expect(openedFromSource(readAppHistoryState({ from: 'source' }))).toBe(false);
    expect(openedFromSource(readAppHistoryState({ returnable: 'yes', from: 'source' }))).toBe(false);
  });

  it.each([
    [{ returnable: true, from: 'trash' }, false, 'trash'],
    [{ returnable: true }, true, 'trash'],
    [{ returnable: true, from: 'source' }, true, 'trash'],
    [{ returnable: true, from: 'source' }, false, 'source'],
    [{ from: 'trash' }, false, 'documents'],
    [null, false, 'documents'],
  ])('a reader belongs to the trash when the trash page opened it or the document is in the trash (%j, trashed %s)', (state, trashed, origin) => {
    expect(readerOrigin(readAppHistoryState(state), trashed)).toBe(origin);
  });

  it('leaving a trashed document goes back in history only when the trash page opened it, otherwise to the trash page', () => {
    expect(trashBackTarget(readAppHistoryState({ returnable: true, from: 'trash' }), '/trash')).toEqual({ kind: 'history' });
    expect(trashBackTarget(readAppHistoryState({ returnable: true }), '/trash', true)).toEqual({ kind: 'go', path: '/trash', replace: true });
    expect(trashBackTarget(readAppHistoryState({ returnable: true, from: 'source' }), '/trash')).toEqual({ kind: 'go', path: '/trash', replace: false });
  });
});
