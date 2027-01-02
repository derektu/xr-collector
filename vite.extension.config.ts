import { readFileSync } from 'node:fs';
import { build, defineConfig, type Plugin } from 'vite';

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

function pageScript(): Plugin {
  return {
    name: 'xr-collector-extension-page-script',
    async generateBundle() {
      const built = await build({
        configFile: false,
        logLevel: 'warn',
        build: {
          write: false,
          modulePreload: false,
          rollupOptions: { input: `${root}/social/page-script.ts`, output: { format: 'iife', entryFileNames: 'social-posts.js' } },
        },
      });
      const outputs = Array.isArray(built) ? built.flatMap(({ output }) => output) : 'output' in built ? built.output : [];
      for (const file of outputs) {
        if (file.type === 'chunk') this.emitFile({ type: 'asset', fileName: file.fileName, source: file.code });
      }
    },
  };
}

export default defineConfig({
  root,
  base: './',
  plugins: [manifestWithVersion(), pageScript()],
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
