// Guards the developer, not the user.
// The port slots: verify runs take ten slots of three ports inside the registry's 7250–7289, dev
// instances six slots of two of their own, and no port belongs to both. A claim takes a slot whose
// lock names a PID that no longer runs, passes over live or unreadable locks, and honors `prefer`.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEV_POOL, slotPool, VERIFY_POOL } from '../scripts/lib/slots.mjs';
import { cleanUp, deadPid, temp } from './support.js';

type Slot = Record<string, number>;
const portsOf = (pool: { slots: Slot[] }) => pool.slots.flatMap(({ slot, ...ports }) => Object.values(ports));
const twoSlotPool = () => slotPool({
  name: 'test',
  dir: temp('slots'),
  slots: [{ slot: 0 }, { slot: 1 }],
  waitMs: 0,
  busyHint: 'stop the leftover run',
});

afterEach(cleanUp);

describe('port slots', () => {
  it('give verify 7250–7289 and dev its own ports, never sharing one', () => {
    const verify = portsOf(VERIFY_POOL);
    expect(verify).toHaveLength(30);
    expect(Math.min(...verify)).toBe(7250);
    expect(Math.max(...verify)).toBe(7289);
    const dev = portsOf(DEV_POOL);
    expect(dev).toHaveLength(12);
    const all = [...verify, ...dev];
    expect(new Set(all).size).toBe(all.length);
  });

  it('takes over dead locks, skips live or unreadable locks, updates hold in place and enforces release ownership', async () => {
    const pool = twoSlotPool();
    const lock = (slot: number) => path.join(pool.dir, `${slot}.json`);
    writeFileSync(lock(0), JSON.stringify({ pid: process.pid, owner: '/elsewhere/live' }));
    writeFileSync(lock(1), JSON.stringify({ pid: await deadPid(), owner: '/elsewhere/gone' }));
    const runDir = temp('run');

    expect(await pool.tryLock(0, runDir)).toBe(false);
    expect(await pool.tryLock(1, runDir)).toBe(true);
    expect(await pool.tryLock(1, '/elsewhere/second')).toBe(false);
    expect(pool.holder(1)).toEqual({ pid: process.pid, owner: runDir });

    await pool.hold(1, runDir, process.pid + 1);
    expect(pool.holder(1)).toEqual({ pid: process.pid + 1, owner: runDir });

    pool.release(1, runDir);
    pool.release(0, runDir);
    expect(() => readFileSync(lock(1))).toThrow();
    expect(pool.holder(0).owner).toBe('/elsewhere/live');

    writeFileSync(lock(1), '');
    expect(await pool.tryLock(1, runDir)).toBe(false);
  });

  it('honors prefer and rejects immediately when every slot is busy', async () => {
    const pool = twoSlotPool();
    const worktree = temp('worktree');
    const preferred = await pool.claim(worktree, { prefer: 1 });
    expect(preferred.slot).toBe(1);
    pool.release(1, worktree);

    for (const { slot } of pool.slots) await pool.hold(slot, `/elsewhere/${slot}`, process.pid);
    await expect(pool.claim(worktree)).rejects.toThrow(/Timed out after 0 ms waiting for a free test slot \(all 2 are busy\)/u);
  });
});
