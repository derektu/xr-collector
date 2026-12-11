// The browser extension of a runtime or Agent listener whose test leaves the extension out.
import path from 'node:path';
import type { ExtensionConnectionAccess } from '../../src/app/runtime/index.js';

/** The checkout's built extension and a folder the test never installs into. */
export const UNUSED_EXTENSION = {
  extensionPackage: path.resolve('dist/extension'),
  extensionFolder: path.resolve('.local/extension-never-installed'),
} as const;

const unused = (): never => { throw new Error('This test has no browser extension.'); };

/** An Extension connection that authorizes no key, for an Agent listener whose test leaves the extension out. */
export const NO_EXTENSION_KEY: ExtensionConnectionAccess = {
  status: unused, connection: unused, resetKey: unused, install: unused, authorize: () => false,
};
