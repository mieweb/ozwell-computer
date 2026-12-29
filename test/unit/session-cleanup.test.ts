import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { PrivateBrowser } from '../../src/sessions/browser.js';
import { SessionRegistry } from '../../src/sessions/registry.js';
import { PrivateShell } from '../../src/sessions/shell.js';

it('keeps a failed browser shutdown or profile deletion charged until both succeed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browser-cleanup-'));
  const parent = join(root, 'parent');
  const home = join(parent, 'profile');
  const browser = new PrivateBrowser();
  const other = { start: async () => {}, close: async () => {}, execute: async () => {} };
  const registry = new SessionRegistry(type => type === 'browser' ? browser : other, 1);
  const shutdown = vi.fn(async () => {}).mockRejectedValueOnce(new Error('private browser error'));
  vi.spyOn(browser, 'start').mockResolvedValue(undefined);
  Object.assign(browser, { browser: { isConnected: () => true, close: shutdown }, context: {}, home });
  try {
    await mkdir(home, { recursive: true });
    const { session_id } = await registry.create('owner', 'browser', 'start');
    const exit = vi.fn(browser.onExit!);
    browser.onExit = exit;
    const close = () => registry.close('owner', session_id);
    const replacement = () => registry.create('other', 'shell', 'next');
    await expect(close()).rejects.toMatchObject({ reason: 'internal' });
    expect(existsSync(home)).toBe(true);
    await expect(browser.execute({ action: 'pages' })).rejects.toMatchObject({ reason: 'stale_handle' });
    await expect(replacement()).rejects.toMatchObject({ reason: 'rate_limited' });

    // Force ENOTDIR even when the test process has permission to remove files.
    await rm(parent, { recursive: true });
    await writeFile(parent, 'blocked');
    await expect(close()).rejects.toMatchObject({ reason: 'internal' });
    await expect(replacement()).rejects.toMatchObject({ reason: 'rate_limited' });
    await rm(parent);
    await mkdir(home, { recursive: true });
    await Promise.all([close(), close()]);
    expect(existsSync(home)).toBe(false);
    expect(shutdown).toHaveBeenCalledTimes(2);
    expect(exit).toHaveBeenCalledOnce();
    expect((await replacement()).status).toBe('ready');
  } finally {
    await rm(root, { recursive: true, force: true });
    await registry.dispose();
  }
});

it('retries an automatic browser shutdown after a disconnect during cleanup', async () => {
  vi.useFakeTimers();
  const browser = new PrivateBrowser();
  const registry = new SessionRegistry(() => browser);
  const shutdown = vi.fn(async (): Promise<void> => {
    browser['stop'](); // Chromium emits disconnected while its close is pending.
    throw new Error('shutdown failed');
  });
  vi.spyOn(browser, 'start').mockResolvedValue(undefined);
  Object.assign(browser, { browser: { close: shutdown } });
  try {
    await registry.create('owner', 'browser', 'start');
    browser['stop']();
    await vi.advanceTimersByTimeAsync(0);
    expect(shutdown).toHaveBeenCalledOnce();
    expect(registry.list('owner').sessions).toMatchObject([{ status: 'closing' }]);
    shutdown.mockImplementationOnce(async () => {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(shutdown).toHaveBeenCalledTimes(2);
    expect(registry.list('owner').sessions).toEqual([]);
  } finally {
    vi.useRealTimers();
    await registry.dispose();
  }
});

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
