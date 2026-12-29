import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Desktop, type Controllers } from '../../src/desktop.js';
import { DesktopLease, checkObservation, inputDelay, recordObservation } from '../../src/sessions/lease.js';
import { RfbSession } from '../../src/vnc/rfb-server.js';
import type { XSession } from '../../src/x11/connection.js';
import { InputController } from '../../src/x11/input.js';

const log = pino({ level: 'silent' });

// Use the real queue and input controller with a synthetic X display. A button
// click selects one of two fields. Both fields have the same screen geometry.
function fixture(ttl = 30_000) {
  let x = 0, focused = 0;
  const typed: number[] = [];
  const fake = vi.fn((kind: number, _code: number, _time: number, _root: number, px: number) => {
    if (kind === 6) x = px;
    if (kind === 4) focused = x < 100 ? 1 : 2;
    if (kind === 2) typed.push(focused);
  });
  const s = Object.assign(new EventEmitter(), {
    display: { min_keycode: 8, max_keycode: 255 }, ext: { xtest: { FakeInput: fake } },
    width: 800, height: 600, geometryEpoch: 0, sync: async () => {},
  }) as unknown as XSession;
  const input = new InputController(s);
  vi.spyOn(input, 'pointer').mockImplementation(async () => ({ x, y: 0, child: 0, mask: 0 }));
  vi.spyOn(input, 'locate').mockResolvedValue({ keycode: 30, level: 0 });
  const desktop = new Desktop(':fake', log);
  const clipboard = Object.assign(new EventEmitter(), { write: vi.fn(async () => 1) });
  vi.spyOn(desktop.x, 'session', 'get').mockReturnValue(s);
  vi.spyOn(desktop, 'ctl').mockReturnValue({
    input, s, windows: { activeId: async () => focused }, clipboard,
  } as unknown as Controllers);
  const lease = new DesktopLease(desktop, ttl);
  const start = async (owner: string) => {
    const { lease_id } = lease.acquire(owner);
    await lease.observe(owner, async () => desktop.ctl().windows.activeId());
    return lease_id;
  };
  return { lease, desktop, input, fake, typed, start, clipboard };
}

afterEach(() => vi.useRealTimers());

describe('exclusive shared desktop control', () => {
  it('requires a fresh observation after each handoff and fences old screenshot and accessibility handles', async () => {
    const { lease, desktop } = fixture();
    const first = lease.acquire('a').lease_id;
    expect(lease.acquire('a').lease_id).toBe(first);
    expect(lease.status()).not.toHaveProperty('lease_id');
    expect(() => lease.run('a', first, () => {})).toThrow(/inspect/i);
    const size = { width: 800, height: 600 };
    const snapshot = {};
    const shot = await lease.observe('a', async () => {
      const entry = desktop.registry.add({ origin: { x: 0, y: 0 }, root: size, scale: 1, nativeSize: size, imageSize: size, geometryEpoch: 0 });
      recordObservation(snapshot);
      return entry;
    });
    const act = () => desktop.pointerAction({ action: 'click', screenshot_id: shot.id, x: 30, y: 20 });
    await lease.run('a', first, act);
    lease.release('a', first);
    const second = lease.acquire('a').lease_id;
    expect(second).not.toBe(first);
    lease.markObserved('a', first); // Late response to a request from the previous turn.
    expect(() => lease.run('a', second, act)).toThrow(/inspect/i);
    lease.markObserved('a', second);
    await expect(lease.run('a', second, act)).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(() => lease.run('a', second, () => checkObservation(snapshot, 'stale_snapshot'))).toThrow(/predates/);
    lease.dispose();
  });

  it('prevents the click/typing race and rejects already queued keys after human takeover', async () => {
    const { lease, desktop, input, typed, start } = fixture();
    const a = await start('a');
    const click = (x: number) => desktop.pointerAction({ action: 'click', x, y: 30 });
    await lease.run('a', a, () => click(25));
    expect(() => lease.acquire('b')).toThrow(/driver/);
    expect(() => lease.run('b', a, () => click(125))).toThrow(/control changed/);
    const type = () => desktop.keyboardAction({ action: 'type', text: 'a' });
    await lease.run('a', a, type);
    expect(typed).toEqual([1]);

    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    void input.run(() => gate);
    const queued = lease.run('a', a, type);
    lease.takeover('viewer');
    resume();
    await expect(queued).rejects.toMatchObject({ reason: 'stale_lease' });
    await lease.withViewer('viewer', () => click(125));
    expect(typed).toEqual([1]);
    expect(() => lease.withViewer('other', type)).toThrow(/control changed/);
    expect(() => lease.release('a', a)).toThrow(/control changed/);
    lease.viewerDisconnected('viewer');
    expect(() => lease.acquire('a')).toThrow(/driver/);
    lease.takeover('new-tab');
    expect(() => lease.giveBack('viewer')).toThrow(/control changed/);
    lease.giveBack('new-tab');
    expect(lease.acquire('a').lease_id).not.toBe(a);
    lease.dispose();
  });

  it('releases held buttons and keys before accepting the next driver’s input', async () => {
    const { lease, input, start, fake } = fixture();
    const id = await start('a');
    await lease.run('a', id, () => input.run(async () => {
      await input.keyRaw(65, true);
      await input.button(1, true);
    }));
    lease.releaseFor('a');
    const b = await start('b');
    await lease.run('b', b, () => input.run(() => input.moveTo(1, 1)));
    expect(fake.mock.calls.map(([kind]) => kind)).toEqual([2, 4, 3, 5, 6]);
    lease.dispose();
  });

  it('interrupts the old driver’s typing delay on human takeover', async () => {
    const { lease, input, start, typed } = fixture();
    const id = await start('a');
    const typing = lease.run('a', id, () => input.run(() => input.typeText('ab', 5000)));
    await setImmediate();
    expect(typed).toEqual([0]);
    lease.takeover('viewer');
    await expect(typing).rejects.toMatchObject({ reason: 'stale_lease' });
    expect(typed).toEqual([0]);
    lease.dispose();
  }, 1000);

  it('stops a cancelled action still waiting in the input queue', async () => {
    const { lease, input, start, typed } = fixture();
    const grant = await start('a');
    const controller = new AbortController();
    const queued = lease.run('a', grant, () => input.run(() => input.keyRaw(65, true)), controller.signal);
    controller.abort();
    await expect(queued).rejects.toMatchObject({ reason: 'stale_lease' });
    expect(typed).toEqual([]);
    expect(lease.status().driver).toBeNull();
    lease.dispose();
  });

  it('supports FIFO waits, cancellation, expiry and renewal without polling', async () => {
    vi.useFakeTimers();
    const { lease } = fixture(100);
    const first = lease.acquire('a');
    const signal = new AbortController();
    const b = lease.wait('b', 500, signal.signal);
    const c = lease.wait('c', 500);
    const d = lease.wait('d', 500);
    expect(lease.status().waiting).toBe(3);
    signal.abort();
    await expect(b).rejects.toMatchObject({ reason: 'stale_lease' });
    await vi.advanceTimersByTimeAsync(80);
    lease.renew('a', first.lease_id);
    await vi.advanceTimersByTimeAsync(40);
    expect(lease.status().driver).toBe('a');
    await vi.advanceTimersByTimeAsync(60);
    const next = await c;
    expect(next.driver).toBe('c');
    expect(() => lease.renew('a', first.lease_id)).toThrow(/control changed/);
    lease.release('c', next.lease_id);
    expect((await d).driver).toBe('d');
    const timed = expect(lease.wait('e', 50)).rejects.toMatchObject({ reason: 'desktop_busy' });
    await vi.advanceTimersByTimeAsync(50);
    await timed;
    expect(lease.status().waiting).toBe(0);
    lease.dispose();
  });

  it('keeps human control through an X11 disconnect but rejects input from the old display', async () => {
    const { lease, desktop, input, typed } = fixture();
    lease.takeover('viewer');
    const before = lease.viewerGeneration('viewer');
    const queued = lease.withViewer('viewer', () => input.run(() => input.keyRaw(65, true)));
    const waiting = lease.wait('worker', 500);
    desktop.x.emit('down');
    await expect(waiting).rejects.toMatchObject({ reason: 'stale_lease' });
    await expect(queued).rejects.toMatchObject({ reason: 'stale_lease' });
    expect(typed).toEqual([]);
    expect(lease.status()).toMatchObject({ human: true, driver: 'human', waiting: 0 });
    expect(lease.viewerGeneration('viewer')).not.toBe(before);
    expect(() => lease.acquire('worker')).toThrow(/driver/);
    expect(() => lease.giveBack('other')).toThrow(/control changed/);
    const retry = lease.wait('worker', 500);
    expect(lease.status().waiting).toBe(1);
    lease.giveBack('viewer');
    expect((await retry).driver).toBe('worker');
    lease.dispose();
  });

  it('ends the human reservation on disposal even after an X11 disconnect', async () => {
    const { lease, desktop } = fixture();
    lease.takeover('viewer');
    desktop.x.emit('down');
    const pending = lease.withViewer('viewer', () => inputDelay(500));
    lease.dispose();
    await expect(pending).rejects.toMatchObject({ reason: 'stale_lease' });
    expect(lease.viewerControls('viewer')).toBe(false);
    expect(() => lease.takeover('viewer')).toThrow(/control changed/);
  });

  it('revokes pending work on disconnect and rejects a lease from a previous process', async () => {
    const { lease, desktop } = fixture();
    const old = lease.acquire('a').lease_id;
    const waiting = lease.wait('b', 500);
    desktop.x.emit('down');
    await expect(waiting).rejects.toMatchObject({ reason: 'stale_lease' });
    expect(lease.status().driver).toBe(null);
    lease.dispose();
    const fresh = new DesktopLease(desktop);
    fresh.acquire('a');
    expect(() => fresh.renew('a', old)).toThrow(/control changed/);
    fresh.dispose();
  });

  it('keeps connected RFB viewers passive until takeover and fences queued clipboard writes on return', async () => {
    const { lease, desktop, typed, clipboard } = fixture();
    const rfb = new RfbSession(desktop, { send() {}, close() {}, buffered: () => 0 }, {
      viewOnly: false, name: 'test', control: { lease, viewerId: 'tab' },
    }, log);
    rfb.feed(Buffer.from('RFB 003.008\n\x01\x01'));
    const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 97]);
    const clip = Buffer.from([6, 0, 0, 0, 0, 0, 0, 1, 65]);
    rfb.feed(key);
    rfb.feed(clip);
    await setImmediate();
    expect(typed).toEqual([]);
    expect(clipboard.write).not.toHaveBeenCalled();
    lease.takeover('tab');
    rfb.feed(key);
    rfb.feed(clip);
    await setImmediate();
    expect(typed).toEqual([0]);
    expect(clipboard.write).toHaveBeenCalledExactlyOnceWith({ text: 'A' });
    rfb.feed(clip);
    lease.giveBack('tab');
    await setImmediate();
    expect(clipboard.write).toHaveBeenCalledTimes(1);
    rfb.close();
    lease.dispose();
  });
});
