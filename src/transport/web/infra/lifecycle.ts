import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { DesktopNavigationTarget } from '../../../shared/api/desktop-types.js';
import { useDepsVersion } from './deps-version.js';

export interface LifecycleController {
  start(): void | Promise<void>;
  close(): void;
}

export function useController(controller: LifecycleController, deps: readonly unknown[] = []): void {
  const version = useDepsVersion(deps);
  const run = useEffectEvent(() => {
    void controller.start();
    return () => controller.close();
  });
  useEffect(() => run(), [version]);
}

export function useWindowEvent<K extends keyof WindowEventMap>(type: K, listener: (event: WindowEventMap[K]) => void): void {
  const handle = useEffectEvent((event: WindowEventMap[K]) => listener(event));
  useEffect(() => {
    const forward = (event: WindowEventMap[K]) => handle(event);
    window.addEventListener(type, forward);
    return () => window.removeEventListener(type, forward);
  }, [type]);
}

export function useDesktopNavigation(listener: (target: DesktopNavigationTarget) => void): void {
  const handle = useEffectEvent((target: DesktopNavigationTarget) => listener(target));
  const connected = useRef(false);
  useEffect(() => {
    const desktop = window.xrCollectorDesktop;
    if (connected.current || !desktop) return;
    connected.current = true;
    desktop.onNavigate((target) => handle(target));
    desktop.navigationReady();
  }, []);
}

export function useUnmountSignal(): () => AbortSignal {
  const [first] = useState(() => new AbortController());
  const mounted = useRef(first);
  useEffect(() => {
    if (mounted.current.signal.aborted) mounted.current = new AbortController();
    const own = mounted.current;
    return () => own.abort();
  }, []);
  return useCallback(() => mounted.current.signal, []);
}

export function useFocusAfterChange(key: string, target: () => HTMLElement | null | undefined): void {
  const find = useEffectEvent(() => target());
  useEffect(() => {
    const frame = requestAnimationFrame(() => find()?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [key]);
}
