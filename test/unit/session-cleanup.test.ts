import { expect, it, vi } from 'vitest';
import { SessionRegistry } from '../../src/sessions/registry.js';
import { PrivateShell } from '../../src/sessions/shell.js';

it('keeps a failed shell teardown charged to quota until the owner retries successfully', async () => {
  const shell = new PrivateShell();
  vi.spyOn(shell, 'start').mockResolvedValue(undefined);
  // Simulate the timeout waiting for systemd without launching a privileged unit.
  const failure = new Error('teardown could not be verified');
  const shutdown = vi.spyOn(shell as any, 'shutdown').mockRejectedValueOnce(failure);
  const registry = new SessionRegistry(() => shell, 1);
  try {
    const { session_id } = await registry.create('a', 'shell', 'first');
    const close = () => registry.close('a', session_id);
    await Promise.all([expect(close()).rejects.toBe(failure), expect(close()).rejects.toBe(failure)]);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(registry.list('a').sessions).toMatchObject([{ session_id, status: 'closing' }]);
    await expect(registry.create('a', 'shell', 'first')).rejects.toMatchObject({ reason: 'target_unavailable' });
    await expect(registry.create('b', 'shell', 'next')).rejects.toMatchObject({ reason: 'rate_limited' });
    await expect(registry.close('b', session_id)).rejects.toMatchObject({ reason: 'target_unavailable' });
    await Promise.all([close(), close()]);
    expect(shutdown).toHaveBeenCalledTimes(2);
    expect(registry.list('a').sessions).toHaveLength(0);
    expect((await registry.create('a', 'shell', 'first')).session_id).not.toBe(session_id);
  } finally { await registry.dispose(); }
});

it('retries failed cleanup after startup failure even without a client session ID', async () => {
  vi.useFakeTimers();
  const close = vi.fn(async () => {}).mockRejectedValueOnce(new Error('still running'));
  const registry = new SessionRegistry(() => ({
    start: async () => { throw new Error('failed to start'); },
    execute: async () => {}, close,
  }), 1);
  try {
    await expect(registry.create('a', 'shell', 'first')).rejects.toThrow();
    expect(registry.list('a').sessions).toMatchObject([{ status: 'closing' }]);
    // Reap already closing sessions on the next tick, before the 30-minute idle limit.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(close).toHaveBeenCalledTimes(2);
    expect(registry.list('a').sessions).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    await registry.dispose();
  }
});

it('reports a failed shutdown and lets the caller retry disposal', async () => {
  const close = vi.fn(async () => {}).mockRejectedValueOnce(new Error('still running'));
  const registry = new SessionRegistry(() => ({ start: async () => {}, execute: async () => {}, close }));
  await registry.create('a', 'shell', 'first');
  await expect(registry.dispose()).rejects.toThrow('still running');
  await registry.dispose();
  expect(close).toHaveBeenCalledTimes(2);
  expect(registry.list('a').sessions).toHaveLength(0);
});
