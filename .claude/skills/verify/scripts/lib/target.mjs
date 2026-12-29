// The Desktop program a run starts, and the files it needs before it can start. Development runs the
// checkout's Electron on its build; packaged runs an app that electron-builder made: a `.app` bundle
// on macOS (npm run package:mac), the unpacked `XR Collector.exe` on Windows (npm run package:win
// writes it to release/win-unpacked/ before wrapping it in the installer). Both kinds report the
// same fields on both platforms, so results compare one to one.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { exe } from './platform.mjs';

const BIN_PLATFORM = process.platform === 'win32' ? 'win' : 'mac';

/** The runtime programs of a checkout: resources/bin/<platform>, from npm run download:runtime. */
export const runtimeBin = (checkout) => path.join(checkout, 'resources', 'bin', BIN_PLATFORM);

/** The runtime programs inside a runtime folder, as each platform names them. */
const runtimePrograms = (bin) => ({
  ytdlp: path.join(bin, 'yt-dlp', exe('yt-dlp')), deno: path.join(bin, exe('deno')),
});

/** The executable of a macOS app bundle, from its Info.plist; null when the bundle has none. */
function bundleExecutable(app) {
  try {
    const name = execFileSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', path.join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim();
    return path.join(app, 'Contents', 'MacOS', name);
  } catch {
    return null;
  }
}

/**
 * Whether `output` was written after every file under `sources` changed (files under `skip` aside):
 * development Electron runs the checkout's build, so a build older than the sources is older code.
 */
function builtAfter(output, sources, skip = null) {
  if (!existsSync(output)) return false;
  const newest = readdirSync(sources, { recursive: true }).map((file) => path.join(sources, String(file)))
    .filter((file) => !skip || !file.startsWith(skip + path.sep))
    .map((file) => statSync(file))
    .filter((stat) => stat.isFile())
    .reduce((latest, stat) => Math.max(latest, stat.mtimeMs), 0);
  return statSync(output).mtimeMs >= newest;
}

/** What each platform calls its Desktop pieces: the runtime download, the package and its layout. */
const PLATFORM = {
  darwin: {
    download: 'npm run download:runtime',
    electron: ['Electron.app', 'Contents', 'MacOS', 'Electron'],
    packaged: 'npm run package:mac, then pass the .app it made under release/',
    // The executable named in the bundle's Info.plist, and the bundle's Resources folder.
    open: (app) => ({ executable: bundleExecutable(app), resources: path.join(app, 'Contents', 'Resources') }),
    noExecutable: 'the bundle has no executable named in Contents/Info.plist',
  },
  win32: {
    download: 'npm run download:runtime:win',
    electron: ['electron.exe'],
    packaged: 'npm run package:win, then pass release/win-unpacked/XR Collector.exe',
    // The app is its .exe; electron-builder puts the resources folder beside it.
    open: (app) => ({ executable: app, resources: path.join(path.dirname(app), 'resources') }),
    noExecutable: 'the app is not an .exe',
  },
};

/**
 * The Desktop target: { kind, app, executable, args, cwd, resources, requires }. Without `app` it is
 * the checkout's development Electron loading the checkout's build; with `app` it is that packaged
 * app: a `.app` bundle on macOS, the app's `.exe` on Windows. `resources` is the packaged app's
 * resources folder (null for development). `requires` lists each prerequisite as
 * { check, ok, path, fix }, which launchElectron enforces.
 */
export function desktopTarget({ checkout, app }) {
  const platform = PLATFORM[process.platform];
  if (!platform) throw new Error(`Desktop runs support macOS and Windows, not ${process.platform}`);
  const bin = runtimePrograms(runtimeBin(checkout));
  const need = (check, file, fix) => ({ check, ok: Boolean(file) && existsSync(file), path: file, fix });
  if (!app) {
    const executable = path.join(checkout, 'node_modules', 'electron', 'dist', ...platform.electron);
    const src = path.join(checkout, 'src');
    const main = path.join(checkout, 'dist', 'node', 'desktop', 'electron', 'main.js');
    const web = path.join(checkout, 'dist', 'web', 'index.html');
    return {
      kind: 'development', app: null, executable, args: ['.'], cwd: checkout, resources: null,
      requires: [
        // npm may skip Electron's install script, which downloads the executable.
        need('electron', executable, 'node node_modules/electron/install.js'),
        need('electronBuild', main, 'npm run build'),
        { check: 'electronBuildCurrent', ok: builtAfter(main, src, path.join(src, 'transport', 'web')), path: main, fix: 'npm run build; the build is older than src/' },
        { check: 'electronWebCurrent', ok: builtAfter(web, path.join(src, 'transport', 'web')), path: web, fix: 'npm run build; the Web build is older than src/transport/web, so Electron would show an older UI' },
        need('ytdlp', bin.ytdlp, platform.download),
        need('deno', bin.deno, platform.download),
      ],
    };
  }
  app = path.resolve(app);
  const fix = platform.packaged;
  // Without the app every other check would fail too; one line says what is wrong.
  if (!existsSync(app)) {
    return { kind: 'packaged', app, executable: null, args: [], cwd: path.dirname(app), resources: null, requires: [need('app', app, `${fix}; ${app} does not exist`)] };
  }
  // The app reports its resources, and the process table its executable, by real path; a path
  // through a link (such as /tmp, which is /private/tmp) would never match them.
  app = realpathSync(app);
  const { executable, resources } = platform.open(app);
  const programs = runtimePrograms(path.join(resources, 'bin'));
  const isExecutable = Boolean(executable) && existsSync(executable) && (process.platform !== 'win32' || /\.exe$/iu.test(executable));
  return {
    kind: 'packaged', app, executable, args: [], cwd: path.dirname(app), resources,
    requires: [
      need('app', app, fix),
      { ...need('appExecutable', executable, `${fix}; ${platform.noExecutable}`), ok: isExecutable },
      need('appAsar', path.join(resources, 'app.asar'), fix),
      need('appYtdlp', programs.ytdlp, `${platform.download} before ${fix}`),
      need('appDeno', programs.deno, `${platform.download} before ${fix}`),
    ],
  };
}

/** Throws with every missing prerequisite of the target and its fix. */
export function requireTarget(target) {
  const missing = target.requires.filter((item) => !item.ok);
  if (missing.length) {
    throw new Error(`Desktop ${target.kind} target is not ready:\n${missing.map((item) => `  ${item.check}: ${item.path ?? ''} — ${item.fix}`).join('\n')}`);
  }
}
