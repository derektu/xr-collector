import type { DesktopBridge, ElectronThemeBridge } from '../../shared/api/desktop-types.js';
declare global { interface Window { xrCollectorTheme?: ElectronThemeBridge; xrCollectorDesktop?: DesktopBridge; } }
export {};
