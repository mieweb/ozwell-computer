import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import pino from 'pino';
import { afterEach, expect, it, vi } from 'vitest';
import x11 from 'x11';
import { getCursorImage } from '../../src/x11/capture.js';
import { Clipboard } from '../../src/x11/clipboard.js';
import { XManager } from '../../src/x11/connection.js';
import { listDisplays } from '../../src/x11/displays.js';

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

it.each(['selection atom', 'selection reply', 'INCR atom', 'INCR chunk'] as const)(
  'rejects the clipboard read if X11 disconnects during the %s', async stage => {
    const X = client();
    const disconnect = () => X.stream.emit('close', true);
    Object.assign(X, {
      atoms: { CLIPBOARD: 1, TARGETS: 2 },
      AllocID: () => 3, CreateWindow: vi.fn(), DestroyWindow: vi.fn(),
      GetSelectionOwner: (_sel: number, cb: Function) => cb(null, 4),
      InternAtom: (_only: boolean, name: string, cb: Function) => {
        if (stage === 'selection atom' || (name === 'INCR' && stage === 'INCR atom')) disconnect();
        else cb(null, name === 'INCR' ? 6 : 5);
      },
      ConvertSelection: () => {
        if (stage === 'selection reply') disconnect();
        else X.emit('event', { name: 'SelectionNotify', requestor: 3, property: 5 });
      },
      GetProperty: (remove: number, ...args: any[]) => {
        if (remove) disconnect();
        else args.at(-1)(null, { type: 6, data: Buffer.alloc(4) });
      },
      DeleteProperty: () => X.emit('event', { name: 'PropertyNotify', wid: 3, atom: 5, state: 0 }),
    });
    const manager = managerFor(X);
    try {
      await manager.start();
      const clipboard = new Clipboard(manager.require());
      await expect(Promise.race([clipboard.read(), setImmediate('hung')]))
        .rejects.toMatchObject({ reason: 'target_unavailable' });
      clipboard.dispose();
    } finally {
      manager.stop();
    }
  },
);

it('settles cursor and display queries when an extension loses its X11 connection', async () => {
  const X = client();
  const manager = managerFor(X);
  try {
    await manager.start();
    const s = manager.require();
    s.ext.fixes = { GetCursorImage: vi.fn() };
    s.ext.randr = { GetScreenResources: vi.fn() };
    const cursor = getCursorImage(s);
    const displays = listDisplays(s);
    X.stream.emit('close', true);
    await expect(Promise.race([cursor, setImmediate('hung')])).rejects.toMatchObject({ reason: 'target_unavailable' });
    await expect(Promise.race([displays, setImmediate('hung')])).resolves.toMatchObject([{ id: 'root' }]);
    await expect(getCursorImage(s)).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(s.ext.fixes.GetCursorImage).toHaveBeenCalledTimes(1);
    expect(s.ext.randr.GetScreenResources).toHaveBeenCalledTimes(1);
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
