import type { ReactNode } from 'react';
import { SourceDeclarations } from '../../shared/sources/source-registry.js';
import { SOURCE_DECLARATIONS } from '../../app/plugins/declarations.js';
import { registerIcons } from './shell/icons.js';
import './plugins.css';

export const PRODUCT_SOURCES = new SourceDeclarations(SOURCE_DECLARATIONS);

export const SOURCE_ICONS: Readonly<Record<string, ReactNode>> = {
  youtube: <><rect x="2.5" y="5" width="19" height="14" rx="4" /><path d="M10 9l5 3-5 3z" /></>,
  web: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3a14 14 0 0 1 0 18" /><path d="M12 3a14 14 0 0 0 0 18" /></>,
  rss: <><path d="M5 11a8 8 0 0 1 8 8" /><path d="M5 5a14 14 0 0 1 14 14" /><circle cx="6" cy="18" r="1.2" /></>,
  x: <path d="M5 5l14 14M19 5L5 19" />,
  threads: <><circle cx="12" cy="12" r="3.5" /><path d="M15.5 8.5v5a2.5 2.5 0 0 0 5 0V12a8.5 8.5 0 1 0-3.5 6.9" /></>,
  facebook: <><rect x="3" y="3" width="18" height="18" rx="5" /><path d="M16 7.5h-1.5a2.5 2.5 0 0 0-2.5 2.5v11M9 13h6.5" /></>,
  note: <><path d="M4 20h4L19 9l-4-4L4 16v4z" /><path d="M13.5 6.5l4 4" /></>,
  file: <><path d="M6 3h9l5 5v13H6z" /><path d="M14 3v6h6" /><path d="M9 14h6M9 17h4" /></>,
};

registerIcons(SOURCE_ICONS);
