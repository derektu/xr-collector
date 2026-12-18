import type { DesktopNavigationTarget } from '../../../shared/api/desktop-types.js';

interface DesktopNavigationActions {
  navigate(page: 'jobs' | 'activity'): void;
  openSource(type: string, id: string): void;
  openDocument(id: string): void;
  announce(message: string): void;
}

export function handleDesktopNavigation(target: Exclude<DesktopNavigationTarget, 'settings' | 'update'>, actions: DesktopNavigationActions): void {
  if (typeof target === 'string') {
    actions.navigate(target);
    return;
  }
  if (target.kind === 'message') {
    actions.announce(target.message);
    return;
  }
  if (target.kind === 'document') {
    actions.openDocument(target.id);
    return;
  }
  actions.openSource(target.type, target.id);
}
