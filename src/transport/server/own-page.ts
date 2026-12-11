import type { IncomingHttpHeaders } from 'node:http';

// External: Browsers set Sec-Fetch-Site on the requests they send and pages cannot change it. A page's
// request to its own origin carries `same-origin`; a browser extension's request carries `none` (checked on
// Chromium 156), and so does an address typed into the address bar. A proxy such as Vite's dev server passes
// the browser's headers on, so Origin then names the proxy, not the Host it forwards to.
// https://w3c.github.io/webappsec-fetch-metadata/#sec-fetch-site-header
export function sentByOwnPageOrTool(headers: IncomingHttpHeaders): boolean {
  const site = headers['sec-fetch-site'];
  if (site !== undefined) return site === 'same-origin';
  const origin = headers.origin;
  return origin === undefined || origin === `http://${(headers.host ?? '').toLowerCase()}`;
}
