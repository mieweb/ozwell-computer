import { EventEmitter } from 'node:events';
import pino from 'pino';
import { afterEach, expect, it, vi } from 'vitest';
import x11 from 'x11';
import { XManager } from '../../src/x11/connection.js';

function client() {
  return Object.assign(new EventEmitter(), {
    stream: new EventEmitter(),
    require: (_name: string, done: (err: null, ext: null) => void) => done(null, null),
    ChangeWindowAttributes: vi.fn(),
    GetInputFocus: vi.fn(),
  });
}

function managerFor(...clients: ReturnType<typeof client>[]) {
  vi.spyOn(x11, 'createClient').mockImplementation((_opts, ready) => {
    if (typeof ready !== 'function') throw new Error('Missing X11 setup callback');
    const X = clients.shift()!;
    ready(null, { client: X, screen: [{ root: 1, root_depth: 24 }] });
    return X;
  });
  return new XManager(':fake', pino({ level: 'silent' }));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('retries a lost connection during extension discovery', async () => {
  vi.useFakeTimers();
  const first = client(), second = client();
  first.require = () => { first.stream.emit('close'); };
  const manager = managerFor(first, second);
  try {
    await manager.start();
    expect(manager.session).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(manager.require().X).toBe(second);
  } finally {
    manager.stop();
  }
});

it('reconnects and rejects outstanding requests when only the X11 socket reports a close', async () => {
  vi.useFakeTimers();
  const first = client(), second = client();
  const manager = managerFor(first, second);
  const down = vi.fn();
  manager.on('down', down);
  try {
    await manager.start();
    const old = manager.require();
    const pending = old.sync();
    // After EPIPE the transport closes without a client 'end' or 'close'.
    first.stream.emit('close', true);
    expect(manager.session).toBeNull();
    await expect(pending).rejects.toMatchObject({ reason: 'target_unavailable' });
    await expect(old.sync()).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(first.GetInputFocus).toHaveBeenCalledTimes(1);
    first.emit('end');
    first.emit('close');
    expect(down).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(manager.require().X).toBe(second);
    const fresh = manager.require().sync();
    second.GetInputFocus.mock.calls[0][0](null, {});
    await expect(fresh).resolves.toBeUndefined();
  } finally {
    manager.stop();
  }
});
