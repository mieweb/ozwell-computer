import { describe, expect, it, vi } from 'vitest';
import { foreground, foregroundTools } from '../../src/foreground.js';

function acquire(f: ReturnType<typeof foreground>, name: string) {
  const grant = f.control(name, 'acquire');
  if (!('turn_id' in grant)) throw new Error('Expected an input turn');
  return grant;
}

describe('cooperative desktop input', () => {
  it('keeps click and type together, allows handoff and rejects late input', async () => {
    const computer = {}, a = foreground(computer), b = foreground(computer);
    const { turn_id } = acquire(a, 'Alice');
    const calls: string[] = [];
    await expect(a.act('Alice', undefined, async () => calls.push('forgot'))).rejects.toThrow(/You hold the desktop turn: pass its turn_id/);
    await a.act('Alice', turn_id, async () => calls.push('click'));
    expect(() => b.control('Bob', 'acquire')).toThrow(/in use/);
    await expect(b.act('Bob', undefined, async () => calls.push('steal'))).rejects.toThrow(/in use/);
    await a.act('Alice', turn_id, async () => calls.push('type'));
    a.control('Alice', 'release', turn_id);
    b.control('Bob', 'acquire');
    await expect(a.act('Alice', turn_id, async () => calls.push('late'))).rejects.toThrow(/changed hands/);
    expect(calls).toEqual(['click', 'type']);
    for (const name of ['shell_session', 'browser_tab', 'command_output', 'screenshot']) expect(foregroundTools.has(name)).toBe(false);
  });

  it('honors human takeover, handles expiry and waits for admitted work', async () => {
    vi.useFakeTimers();
    try {
      const f = foreground({});
      const grant = acquire(f, 'worker');
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const inFlight = f.act('worker', grant.turn_id, () => pending);
      f.interrupt();
      vi.advanceTimersByTime(3000);
      expect(() => acquire(f, 'worker')).toThrow(/in progress/);
      finish();
      await inFlight;
      expect(() => f.control('worker', 'renew', grant.turn_id)).toThrow(/ended/);
      const { turn_id } = acquire(f, 'worker');
      vi.advanceTimersByTime(30000);
      await expect(f.act('worker', turn_id, async () => {})).rejects.toThrow(/changed hands/);
      await f.act('legacy', undefined, async () => {});
    } finally { vi.useRealTimers(); }
  });

  it('holds off agents without a turn after any human input', async () => {
    vi.useFakeTimers();
    try {
      const f = foreground({});
      f.interrupt(); // no turn, no earlier cooldown
      await expect(f.act('legacy', undefined, async () => {})).rejects.toThrow(/in use/);
      expect(() => acquire(f, 'worker')).toThrow(/in use/);
      vi.advanceTimersByTime(1500);
      f.interrupt(); // the person keeps working
      vi.advanceTimersByTime(1500);
      expect(() => acquire(f, 'worker')).toThrow(/in use/);
      vi.advanceTimersByTime(600);
      expect(acquire(f, 'worker').turn_id).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('holds agents off while human input is delivered, then for the cooldown', async () => {
    vi.useFakeTimers();
    try {
      const f = foreground({});
      const grant = acquire(f, 'worker');
      f.humanStart(); // queued VNC input not yet delivered
      vi.advanceTimersByTime(5000);
      await expect(f.act('worker', grant.turn_id, async () => {})).rejects.toThrow(/in use/);
      await expect(f.act('legacy', undefined, async () => {})).rejects.toThrow(/in use/);
      f.humanEnd();
      await expect(f.act('worker', grant.turn_id, async () => {})).rejects.toThrow(/changed hands/);
      vi.advanceTimersByTime(1500);
      expect(() => acquire(f, 'worker')).toThrow(/in use/);
      vi.advanceTimersByTime(600);
      expect(acquire(f, 'worker').turn_id).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  // Intended: a call never waits for the desktop, so no MCP request is held open on a
  // wait that a disconnect or takeover could interrupt. The caller retries instead.
  it('refuses concurrent input instead of waiting for it, with or without a turn', async () => {
    const f = foreground({});
    const calls: string[] = [];
    let finish!: () => void;
    const first = f.act('one', undefined, () => new Promise<void>(resolve => { finish = () => { calls.push('click'); resolve(); }; }));
    await expect(f.act('two', undefined, async () => { calls.push('type'); })).rejects.toThrow(/in use/);
    finish();
    await first;
    await f.act('two', undefined, async () => { calls.push('retry'); });

    const { turn_id } = acquire(f, 'one');
    const drag = f.act('one', turn_id, () => new Promise<void>(resolve => { finish = () => { calls.push('drag'); resolve(); }; }));
    await expect(f.act('one', turn_id, async () => { calls.push('drop'); })).rejects.toThrow(/in use/);
    finish();
    await drag;
    expect(calls).toEqual(['click', 'retry', 'drag']);
  });
});
