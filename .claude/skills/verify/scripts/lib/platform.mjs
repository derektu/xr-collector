// What the verify skill asks the operating system: the process table, a process's command line,
// how to end a process tree, and the machine's own architecture. macOS answers through ps and
// sysctl; Windows answers through PowerShell (CIM), taskkill and the registry. Callers see the
// same shapes on both.
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { windowsPowerShellEnvironment } from '../../../../../scripts/lib/windows-powershell.mjs';

export { renameRetry } from '../../../../../scripts/lib/file-ops.mjs';

export const WINDOWS = process.platform === 'win32';

/** Whether a process runs; EPERM is a process of another user. */
export const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

/** A program file name on this platform: `deno` on macOS, `deno.exe` on Windows. */
export const exe = (name) => (WINDOWS ? `${name}.exe` : name);

/** Whether any live (non-zombie) process of the group remains; EPERM is a member owned by another user. */
export const groupAlive = (pgid) => {
  try { process.kill(-pgid, 0); } catch (error) { return error.code === 'EPERM'; }
  if (process.platform !== 'linux') return true;
  try {
    // On Linux, kill(-pgid, 0) still succeeds while an un-reaped zombie remains in the group.
    const stdout = execFileSync('ps', ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8', maxBuffer: BUFFER });
    return stdout.split('\n').some((line) => {
      const match = /^\s*(\d+)\s+(\S+)/u.exec(line);
      return Boolean(match) && Number(match[1]) === pgid && !match[2].startsWith('Z');
    });
  } catch {
    return true;
  }
};

const fold = (value) => (WINDOWS ? String(value).toLowerCase() : String(value));

/** Whether two paths name the same file, by the platform's rules for case. */
export const samePath = (a, b) => Boolean(a) && Boolean(b) && fold(path.resolve(a)) === fold(path.resolve(b));

const BUFFER = 64 * 1024 * 1024;

/** Runs a PowerShell script and returns its standard output as UTF-8. */
function powershell(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`],
    { encoding: 'utf8', maxBuffer: BUFFER, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: windowsPowerShellEnvironment() });
}

const WINDOWS_PROCESSES = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; command = $_.CommandLine } } | ConvertTo-Json -Compress";

const windowsRows = (stdout) => {
  const parsed = JSON.parse(stdout.trim() || '[]');
  return (Array.isArray(parsed) ? parsed : [parsed]).map((row) => ({
    pid: row.pid, command: row.command ?? '',
  }));
};

const psRows = (stdout) => stdout.split('\n').map((line) => /^\s*(\d+)\s+(.*)$/u.exec(line)).filter(Boolean);

/** Every process on the machine: { pid, command }. */
export function processTable() {
  if (WINDOWS) return windowsRows(powershell(WINDOWS_PROCESSES));
  const stdout = execFileSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: BUFFER });
  return psRows(stdout).map((match) => ({ pid: Number(match[1]), command: match[2] }));
}

/** The command line of one process; empty when it is not running. */
export function commandOf(pid) {
  try {
    if (WINDOWS) return powershell(`(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`).trim();
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

/**
 * Ends a Windows process and every process it started, at once (taskkill /T /F). Windows has no
 * signal a console or windowless process could handle as a request to shut down, so this is the
 * only way to end one from outside.
 */
export function endWindowsTree(pid) {
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } catch { /* already gone */ }
}

/** Architecture names as Node spells them. */
const ARCH = { amd64: 'x64', x86_64: 'x64', x64: 'x64', arm64: 'arm64', aarch64: 'arm64', x86: 'ia32' };

let host;

/**
 * The machine's own architecture, which differs from Node's when Node runs under emulation: x64
 * Node on Windows ARM64, or under Rosetta on an Apple silicon Mac. Read once per process.
 */
function hostArch() {
  host ??= readHostArch();
  return host;
}

function readHostArch() {
  try {
    if (WINDOWS) {
      const stdout = execFileSync('reg.exe', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', '/v', 'PROCESSOR_ARCHITECTURE'],
        { encoding: 'utf8', windowsHide: true });
      const value = /PROCESSOR_ARCHITECTURE\s+REG_SZ\s+(\S+)/u.exec(stdout)?.[1];
      return ARCH[value?.toLowerCase()] ?? value ?? null;
    }
    if (process.platform === 'darwin') {
      return execFileSync('sysctl', ['-n', 'hw.optional.arm64'], { encoding: 'utf8' }).trim() === '1' ? 'arm64' : 'x64';
    }
  } catch { /* fall through */ }
  return ARCH[os.machine().toLowerCase()] ?? os.machine();
}

/**
 * The machine a run executes on, as results.json records it: platform, OS release and
 * version, Node's architecture, the machine's own architecture, and whether Node is emulated.
 */
export function environment() {
  const machine = hostArch();
  return {
    platform: process.platform, osRelease: os.release(), osVersion: os.version(), node: process.version,
    nodeArch: process.arch, hostArch: machine, emulated: Boolean(machine) && machine !== process.arch,
  };
}
