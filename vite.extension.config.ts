import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

const root = 'src/transport/extension';

function manifestWithVersion(): Plugin {
  return {
    name: 'xr-collector-extension-manifest',
    generateBundle() {
      const version = process.env.XR_COLLECTOR_EXTENSION_VERSION
        ?? (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
      const manifest = JSON.parse(readFileSync(`${root}/manifest.json`, 'utf8')) as Record<string, unknown>;
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source: `${JSON.stringify({ ...manifest, version }, null, 2)}\n` });
    },
  };
}

export default defineConfig({
  root,
  base: './',
  plugins: [manifestWithVersion()],
  build: {
    outDir: '../../../dist/extension',
    emptyOutDir: true,
    modulePreload: false,
    rollupOptions: {
      input: `${root}/popup.html`,
      output: { entryFileNames: '[name].js', chunkFileNames: '[name].js', assetFileNames: '[name][extname]' },
    },
  },
});
