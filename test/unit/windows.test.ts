import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import sharp from 'sharp';
import type { DesktopSessionStatus } from '../../src/session.js';
import { ApiError } from '../../src/errors.js';
import { WindowsDesktop, windowsWindowId } from '../../src/windows/desktop.js';
import { WindowsA11y, windowsRole } from '../../src/windows/a11y.js';
import { WindowsConnectionError, type WindowsClient, type WindowInfo, type WindowStateOutput } from '../../src/windows/driver.js';

const log = pino({ level: 'silent' });
const desktops: WindowsDesktop[] = [];
afterEach(async () => { await Promise.all(desktops.splice(0).map(desktop => desktop.stop())); });

async function fixture(initial: DesktopSessionStatus['state'] = 'available') {
  const image = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#cccccc' } }).png().toBuffer();
  // This HWND exceeds Number.MAX_SAFE_INTEGER. No SDK input may round it.
  const window: WindowInfo = { windowId: 9007199254740993n, pid: 100, appName: 'Fixture', title: 'Test document', bounds: { x: 10, y: 5, width: 40, height: 20 }, isOnScreen: true };
  const state: WindowStateOutput = { pid: 100, windowId: window.windowId, snapshotId: 'native1', appName: 'Fixture', elementsComplete: true, images: [], elements: [
    { elementIndex: 1n, depth: 0, role: 'Window', label: 'Test document' },
    { elementIndex: 2n, parentIndex: 1n, depth: 1, role: 'Button', label: 'Save', enabled: true, actions: ['invoke'], elementToken: 'native-token', frame: { x: 12, y: 10, w: 20, h: 10 } },
  ] };
  let cursor = { x: 0, y: 0 };
  const client = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    screen: vi.fn(async () => ({ width: 200, height: 100, scale: 1.5 })),
    capture: vi.fn(async () => ({ data: image, width: 200, height: 100, screenWidth: 200, screenHeight: 100 })),
    windows: vi.fn(async (): Promise<WindowInfo[]> => [window]), cursor: vi.fn(async () => ({ ...cursor })),
    click: vi.fn(async (x: number, y: number) => { cursor = { x, y }; }),
    move: vi.fn(async (x: number, y: number) => { cursor = { x, y }; }),
    scroll: vi.fn(async () => {}), type: vi.fn(async () => {}), press: vi.fn(async () => {}), hotkey: vi.fn(async () => {}),
    clipboardRead: vi.fn(async () => ({ text: 'clipboard fixture' })), clipboardWrite: vi.fn(async () => {}),
    windowState: vi.fn(async () => state), pressElement: vi.fn(async () => ({ effect: 0, route: 0 })),
  } satisfies WindowsClient;
  const session: DesktopSessionStatus = { state: initial, session_id: 'windows:3', session_generation: 'SID:3:logon1', user: { id: 'S-1-5-21-1001', name: 'Fixture' } };
  const probe = vi.fn(async () => ({ ...session }));
  const desktop = new WindowsDesktop(log, client, probe);
  desktops.push(desktop);
  await desktop.start();
  return { desktop, client, probe, session, window, state };
}

describe('Windows native desktop', () => {
  it('maps resized screenshots into physical pixels without applying DPI scale twice', async () => {
    const { desktop, client } = await fixture();
    const capture = await desktop.screenshot({ max_dimension: 100 });
    expect(capture.entry.imageSize).toEqual({ width: 100, height: 50 });
    expect(capture.entry.nativeSize).toEqual({ width: 200, height: 100 });
    await desktop.pointerAction({ action: 'click', x: 10, y: 5, screenshot_id: capture.entry.id });
    expect(client.click).toHaveBeenCalledWith(20, 10, 'left', 1);
    expect((await desktop.displays())[0]).toMatchObject({ bounds: { width: 200, height: 100 }, scale: 1.5 });
  });

  it('preserves bigint HWNDs through legacy numeric controller handles and crop metadata', async () => {
    const { desktop, window } = await fixture();
    const listed = await desktop.ctl().windows.list();
    expect(listed[0].id).toBe('0x20000000000001');
    const handle = await desktop.ctl().windows.resolve(listed[0].id);
    expect(Number.isSafeInteger(handle)).toBe(true);
    expect((await desktop.ctl().windows.info(handle)).id).toBe(listed[0].id);
    const capture = await desktop.screenshot({ window: listed[0].id });
    expect(capture.entry).toMatchObject({ nativeSize: { width: 40, height: 20 }, origin: { x: 10, y: 5 }, window: { wid: handle } });
    window.bounds.x++;
    await expect(desktop.pointerAction({ action: 'click', x: 1, y: 1, screenshot_id: capture.entry.id })).rejects.toMatchObject({ reason: 'stale_geometry' });
    expect(windowsWindowId(listed[0].id)).toBe(window.windowId);
    expect(() => windowsWindowId(Number(window.windowId))).toThrow();
  });

  it('rejects reused HWND epochs and unsupported mutations', async () => {
    const { desktop, window } = await fixture();
    const first = (await desktop.ctl().windows.list())[0];
    window.pid = 101;
    await expect(desktop.ctl().windows.resolve(first.id, first.epoch)).rejects.toMatchObject({ reason: 'stale_handle' });
    await expect(desktop.ctl().windows.close(1)).rejects.toMatchObject({ reason: 'feature_unsupported' });
    await expect(desktop.pointerAction({ action: 'click', delivery: 'background', x: 1, y: 1 })).rejects.toMatchObject({ reason: 'would_require_activation' });
    await expect(desktop.pointerAction({ action: 'drag' })).rejects.toMatchObject({ reason: 'feature_unsupported' });
  });

  it('keeps diagnostics available at locked startup and recovers only after verified availability', async () => {
    const { desktop, client, session } = await fixture('locked');
    expect(client.start).not.toHaveBeenCalled();
    expect(desktop.status().features.screenshot.available).toBe(false);
    expect(await desktop.sessionStatus()).toMatchObject({ state: 'locked', user: { id: session.user!.id } });
    await expect(desktop.keyboardAction({ action: 'type', text: 'blocked' })).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(client.type).not.toHaveBeenCalled();
    session.state = 'available';
    await desktop.keyboardAction({ action: 'type', text: 'now available' });
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.type).toHaveBeenCalledWith('now available');
    expect(desktop.status().features.input.available).toBe(true);
  });

  it.each(['locked', 'inactive', 'unavailable', 'unknown'] as const)('blocks all native surfaces when session is %s', async state => {
    const { desktop, client, session } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    session.state = state;
    for (const operation of [() => desktop.screenshot(), () => desktop.pointerAction({ action: 'click', x: 1, y: 1 }), () => desktop.ctl().windows.list(), () => desktop.ctl().clipboard.read(), () => desktop.ctl().clipboard.write({ text: 'blocked' }), () => a11y.tree()]) {
      await expect(operation()).rejects.toMatchObject({ reason: 'target_unavailable' });
    }
    expect(client.capture).not.toHaveBeenCalled();
    expect(client.click).not.toHaveBeenCalled();
    expect(client.windows).not.toHaveBeenCalled();
    expect(client.clipboardWrite).not.toHaveBeenCalled();
    expect((await a11y.capability()).available).toBe(false);
  });

  it('rechecks queued input and never sends it after a lock', async () => {
    const { desktop, client, session } = await fixture();
    let release!: () => void;
    client.type.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); });
    const first = desktop.keyboardAction({ action: 'type', text: 'first' });
    const firstOutcome = first.catch(error => error);
    await vi.waitFor(() => expect(client.type).toHaveBeenCalledTimes(1));
    const second = desktop.pointerAction({ action: 'click', x: 5, y: 5 });
    const secondOutcome = second.catch(error => error);
    session.state = 'locked';
    release();
    expect(await firstOutcome).toMatchObject({ reason: 'target_unavailable', message: expect.stringContaining('completion unknown') });
    expect(await secondOutcome).toMatchObject({ reason: 'target_unavailable' });
    expect(client.click).not.toHaveBeenCalled();
    expect(client.type).toHaveBeenCalledTimes(1);
  });

  it('does not retry a disconnected mutation; a later call may reconnect', async () => {
    const { desktop, client } = await fixture();
    client.click.mockRejectedValueOnce(new WindowsConnectionError('completion unknown', 'input'));
    await expect(desktop.pointerAction({ action: 'click', x: 1, y: 1 })).rejects.toThrow('completion unknown');
    expect(client.click).toHaveBeenCalledTimes(1);
    expect(desktop.status().features.input.available).toBe(false);
    await desktop.pointerAction({ action: 'click', x: 2, y: 2 });
    expect(client.start).toHaveBeenCalledTimes(2);
    expect(client.click).toHaveBeenCalledTimes(2);
  });
});

describe('Windows UI Automation snapshots', () => {
  it('normalizes UIA roles and uses exact token, HWND, PID and native snapshot', async () => {
    const { desktop, client, window } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const tree = await a11y.tree({ window: '0x20000000000001' });
    expect(tree.nodes[1]).toMatchObject({ role: 'button', native_role: 'Button', name: 'Save', actions: ['press'], bounds: { x: 12, y: 10, width: 20, height: 10 }, parent_id: tree.nodes[0].element_id });
    expect(windowsRole('ControlType.Edit')).toBe('text_field');
    await a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press');
    expect(client.pressElement).toHaveBeenCalledWith(100, window.windowId, 'native-token', 'native1');
    await expect(a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    expect(client.click).not.toHaveBeenCalled();
  });

  it('invalidates snapshots across lock/unlock and OS-login changes', async () => {
    const { desktop, client, session } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const tree = await a11y.tree();
    session.state = 'locked';
    await desktop.sessionStatus();
    session.state = 'available';
    await expect(a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    const second = await a11y.tree();
    session.session_generation = 'SID:3:logon2';
    await expect(a11y.act(second.snapshot_id, second.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    expect(client.pressElement).not.toHaveBeenCalled();
  });

  it('honors depth budgets and never falls back to foreground input on a refusal', async () => {
    const { desktop, client } = await fixture();
    const a11y = new WindowsA11y('auto', log, desktop);
    const shallow = await a11y.tree({ max_depth: 0 });
    expect(shallow.nodes).toHaveLength(1);
    expect(shallow.truncated).toBe(true);
    const tree = await a11y.tree();
    client.pressElement.mockRejectedValueOnce(new ApiError('permission_denied', 'UIPI refused'));
    await expect(a11y.act(tree.snapshot_id, tree.nodes[1].element_id, 'press')).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(client.click).not.toHaveBeenCalled();
    expect(client.move).not.toHaveBeenCalled();
  });
});
