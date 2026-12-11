declare const vi: { useFakeTimers(options: { toFake: string[] }): void };
declare const pause: { set(reason: string, active: boolean): void };
declare function describe(title: string, run: () => void): void;

vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
pause.set('sleep', true);
describe('system sleep (#97)', () => undefined);
export const idle = 'new MessageChannel().port1.onmessage = () => {}';
