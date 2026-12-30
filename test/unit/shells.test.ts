import { afterEach, expect, it, vi } from 'vitest';
import { Shells } from '../../src/process/shells.js';
import { spawnTerminal } from '../../src/process/pty.js';

vi.mock('../../src/process/pty.js', () => ({
  loadPty: async () => ({}),
  spawnTerminal: vi.fn(() => ({
    onData: vi.fn(), onExit: vi.fn(), kill: vi.fn(), write: vi.fn(),
  })),
}));

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

it('retains a bounded transcript for independent readers without splitting Unicode at the limit', async () => {
  const shells = new Shells(':0');
  const { shell_id } = await shells.call('author', { action: 'open' }) as { shell_id: string };
  const term = vi.mocked(spawnTerminal).mock.results[0].value;
  const data = term.onData.mock.calls[0][0];
  const pending = shells.call('reader', { action: 'read', shell_id, offset: 0, wait_ms: 1000 });
  data('test');
  expect(await pending).toMatchObject({ output: 'test', agent: 'author', offset: 4 });
  expect(await shells.call('other', { action: 'read', shell_id })).toMatchObject({ output: 'test' });
  const tail = 'x'.repeat(32_767);
  data('🧰' + tail);
  expect(await shells.call('author', { action: 'read', shell_id, offset: 4 })).toMatchObject({ truncated: true, output: tail });
  term.onExit.mock.calls[0][0]({ exitCode: 7 });
  expect(await shells.call('author', { action: 'read', shell_id })).toMatchObject({ state: 'exited', exit_code: 7 });
  await expect(shells.call('author', { action: 'write', shell_id, text: 'a' })).rejects.toMatchObject({ reason: 'target_unavailable' });
  shells.dispose();
  expect(term.kill).not.toHaveBeenCalled();
});

it('wakes pending readers on close and expires idle terminals without listing extending their lives', async () => {
  vi.useFakeTimers();
  const shells = new Shells(':0');
  await expect(shells.call('a', { action: 'open', offset: 42 })).rejects.toMatchObject({ reason: 'invalid_request' });
  await Promise.all(['a', 'b'].map(agent => shells.call(agent, { action: 'open' })));
  const [a, b] = shells.list();
  const reading = shells.call('a', { action: 'read', shell_id: a.shell_id, wait_ms: 1000 });
  await shells.call('a', { action: 'close', shell_id: a.shell_id });
  expect(await reading).toMatchObject({ state: 'closed' });
  vi.advanceTimersByTime(29 * 60_000);
  expect(shells.list()).toEqual([b]);
  vi.advanceTimersByTime(60_000);
  expect(shells.list()).toEqual([]);
  for (const { value } of vi.mocked(spawnTerminal).mock.results) expect(value.kill).toHaveBeenCalledWith('SIGHUP');
});

it('waits on shutdown until every hung-up shell has exited, killing ones that ignore SIGHUP', async () => {
  vi.useFakeTimers();
  const shells = new Shells(':0');
  const ids = await Promise.all(['a', 'b'].map(async agent => (await shells.call(agent, { action: 'open' }) as { shell_id: string }).shell_id));
  const [early, late] = vi.mocked(spawnTerminal).mock.results.map(r => r.value);
  await shells.call('a', { action: 'close', shell_id: ids[0] }); // closed before shutdown, still running
  let done = false;
  const disposing = shells.dispose().then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(1500);
  expect(late.kill).toHaveBeenCalledWith('SIGKILL');
  expect(done).toBe(false);
  for (const term of [early, late]) for (const [onExit] of term.onExit.mock.calls) onExit({ exitCode: 0 });
  await disposing;
  expect(early.kill).toHaveBeenCalledWith('SIGKILL');
});
