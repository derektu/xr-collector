import { useState, type MouseEvent, type ReactNode } from 'react';
import { useWindowEvent } from '../infra/lifecycle.js';
import { useTimeout } from '../infra/timing.js';
import { isModifierKey, linkToOpen, openHint, opensLinks, type ModifierKeys } from './link-opening.js';
import { modifierKeys } from './shortcuts.js';

const HOVER_DELAY_MS = 450;

interface HoveredLink {
  link: HTMLAnchorElement;
  shown: boolean;
  left: number;
  top: number;
}

function linkOf(target: EventTarget | null): HTMLAnchorElement | null {
  return target instanceof Element ? target.closest('a[href]') : null;
}

export function ReaderLinks({ children }: { children: ReactNode }) {
  const [keys] = useState<ModifierKeys>(() => modifierKeys(navigator.platform));
  const [held, setHeld] = useState(false);
  const [hovered, setHovered] = useState<HoveredLink | null>(null);

  useTimeout(() => setHovered((current) => current && { ...current, shown: true }), hovered && !hovered.shown ? HOVER_DELAY_MS : null, hovered?.link);
  useWindowEvent('keydown', (event) => {
    if (isModifierKey(event.key, keys)) setHeld(true);
    else setHovered(null);
  });
  useWindowEvent('keyup', (event) => { if (isModifierKey(event.key, keys)) setHeld(false); });
  useWindowEvent('blur', () => setHeld(false));
  useWindowEvent('scroll', () => setHovered(null));

  function click(event: MouseEvent<HTMLDivElement>): void {
    const link = linkOf(event.target);
    if (!link) return;
    event.preventDefault();
    const url = linkToOpen(link.getAttribute('href'), event, keys);
    if (url) window.open(url, '_blank', 'noopener');
  }

  function press(event: MouseEvent<HTMLDivElement>): void {
    if (!linkOf(event.target) || !opensLinks(event, keys)) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function over(event: MouseEvent<HTMLDivElement>): void {
    const link = linkOf(event.target);
    if (!link || link === hovered?.link) return;
    const box = event.currentTarget.getBoundingClientRect();
    const at = link.getBoundingClientRect();
    setHovered({ link, shown: false, left: Math.max(0, at.left - box.left), top: at.bottom - box.top + 6 });
  }

  function out(event: MouseEvent<HTMLDivElement>): void {
    if (linkOf(event.target) && linkOf(event.relatedTarget) !== hovered?.link) setHovered(null);
  }

  const hint = hovered?.shown ? openHint(hovered.link.getAttribute('href'), keys) : null;

  return <div className={held ? 'reader-links opening' : 'reader-links'} onMouseDownCapture={press} onClick={click} onMouseOver={over} onMouseOut={out} onScrollCapture={() => setHovered(null)}
    data-testid="reader-links">
    {children}
    {hovered?.shown ? <div className="link-tip" role="tooltip" style={{ left: hovered.left, top: hovered.top }} data-testid="link-tip">
      <span className="link-tip-url">{hovered.link.href}</span>
      {hint ? <span className="link-tip-how">{hint}</span> : null}
    </div> : null}
  </div>;
}
