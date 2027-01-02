import { pageReader } from './page-reader.js';
import { platformAt } from './sites.js';
import { threads } from './threads.js';
import { x } from './x.js';

const platform = platformAt(location.hostname);
globalThis.xrCollectorPosts = platform ? pageReader({ x, threads }[platform]) : undefined;
