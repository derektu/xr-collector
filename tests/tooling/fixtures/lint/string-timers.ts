import { spawn } from 'node:child_process';

const seconds = 5;
const a = 'setTimeout(() => process.exit(0), 10)';
const b = 'setInterval(() => {}, 1000)';
const c = 'Start-Sleep -Seconds 5';
const d = 'sh -c "echo hi && sleep 60"';
const e = `import('node:timers/promises')`;
const f = `sh -c "sleep ${seconds}"`;
const g = `sleep(${seconds})`;
spawn('sleep', ['60']);
export { a, b, c, d, e, f, g };
