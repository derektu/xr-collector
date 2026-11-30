import { useState } from 'react';

export type EditPart = 'title' | 'body';

export interface LeaveGuard {
  subscribe(listener: () => void): () => void;
  edits(owner: string): ReadonlySet<EditPart>;
  mark(owner: string, part: EditPart, edited: boolean): void;
  forget(owner: string): void;
  attempt(current: string | null, leave: () => void): void;
  stay(): void;
  proceed(): void;
  release(): void;
}

const NONE: ReadonlySet<EditPart> = new Set();

export function useLeaveGuard(): { guard: LeaveGuard; holding: boolean } {
  const [holding, setHolding] = useState(false);
  const [guard] = useState(() => createLeaveGuard(setHolding));
  return { guard, holding };
}

export function createLeaveGuard(setHolding: (holding: boolean) => void): LeaveGuard {
  let owner: string | null = null;
  let edited: ReadonlySet<EditPart> = NONE;
  let waiting: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const change = (next: string | null, parts: ReadonlySet<EditPart>) => {
    if (next === owner && parts === edited) return;
    owner = next;
    edited = parts;
    for (const listener of [...listeners]) listener();
  };
  const forget = () => {
    change(null, NONE);
    waiting = null;
    setHolding(false);
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    edits: (current) => (current === owner ? edited : NONE),
    mark(next, part, value) {
      const parts = new Set(next === owner ? edited : NONE);
      if (value) parts.add(part);
      else parts.delete(part);
      const same = next === owner && parts.size === edited.size && [...parts].every((item) => edited.has(item));
      if (!same) change(next, parts.size === 0 ? NONE : parts);
    },
    forget(current) {
      if (current === owner) change(owner, NONE);
    },
    attempt(current, leave) {
      if (current === null || current !== owner || edited.size === 0) {
        leave();
        return;
      }
      waiting = leave;
      setHolding(true);
    },
    stay() {
      waiting = null;
      setHolding(false);
    },
    proceed() {
      const leave = waiting;
      forget();
      leave?.();
    },
    release: forget,
  };
}
