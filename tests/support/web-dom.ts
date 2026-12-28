import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { vi } from 'vitest';
import { flushMicrotasks } from './wait.js';

export interface WebDomHandle {
  container: HTMLDivElement;
  window: Window & typeof globalThis;
  document: Document;
  DomEvent: typeof Event;
  render: (element: React.ReactNode) => Promise<void>;
  unmount: () => void;
}

/**
 * Sets up a linkedom document and React 19 root for component tests running in Node.
 * Stubs globals through Vitest (including `xrCollectorDesktop`, which linkedom's `window` proxy
 * delegates to `globalThis`) so `unstubGlobals` restores everything cleanly after each test.
 */
export function setupWebDom(desktop?: Record<string, unknown>): WebDomHandle {
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(dom.HTMLElement.prototype, 'showModal', { value: vi.fn(), configurable: true });
  Object.defineProperty(dom.HTMLElement.prototype, 'close', { value: vi.fn(), configurable: true });
  // External: Node.js 22 lazily materializes globalThis.MessageEvent on first access using
  // whatever constructor is currently assigned to globalThis.Event.
  void globalThis.MessageEvent;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('xrCollectorDesktop', desktop);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('HTMLElement', dom.HTMLElement);
  vi.stubGlobal('HTMLInputElement', dom.HTMLInputElement);
  vi.stubGlobal('HTMLSelectElement', dom.HTMLSelectElement);
  vi.stubGlobal('Element', dom.Element);
  vi.stubGlobal('Node', dom.Node);
  vi.stubGlobal('Event', dom.Event);
  vi.stubGlobal('MouseEvent', dom.MouseEvent);

  const container = dom.document.getElementById('root') as HTMLDivElement;
  const root: Root = createRoot(container);
  let mounted = true;
  return {
    container,
    window: dom.window as unknown as Window & typeof globalThis,
    document: dom.document as unknown as Document,
    DomEvent: dom.Event as unknown as typeof Event,
    async render(element) {
      await act(async () => {
        root.render(element);
        await flushMicrotasks();
      });
    },
    unmount() {
      if (!mounted) return;
      mounted = false;
      act(() => { root.unmount(); });
    },
  };
}

/** Updates an `<input>` value in linkedom and dispatches input events so React controlled inputs update. */
export function setInputValue(input: HTMLInputElement, value: string, DomEvent: typeof Event): void {
  if (!input.getAttribute('type')) input.setAttribute('type', 'text');
  Object.assign(input, { attachEvent: () => undefined, detachEvent: () => undefined });
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new DomEvent('focusin', { bubbles: true }));
  input.dispatchEvent(new DomEvent('input', { bubbles: true }));
  input.dispatchEvent(new DomEvent('keyup', { bubbles: true }));
}
