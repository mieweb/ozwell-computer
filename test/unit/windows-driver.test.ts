import { describe, expect, it, vi } from 'vitest';
import { PNG } from 'pngjs';
import type { CuaDriverLike, ToolResult } from '@trycua/cua-driver';
import { SdkWindowsClient, type WindowsSdk } from '../../src/windows/driver.js';

const ok = (data: unknown = {}): ToolResult => ({ text: '', images: [], structuredJson: JSON.stringify(data), isError: false, degraded: false, rawJson: '{}' });
function fixture(platform: NodeJS.Platform = 'win32', mode = 0) {
  const png = new PNG({ width: 8, height: 4 });
  png.data.fill(255);
  const image = PNG.sync.write(png);
  const native = {
    isAvailable: vi.fn(() => true), executionMode: vi.fn(() => mode),
    getScreenSize: vi.fn(async () => ok({ width: 8, height: 4, scale_factor: 1.5 })),
    getDesktopState: vi.fn(async () => ({ ...ok({ screenshot_width: 8, screenshot_height: 4, screen_width: 8, screen_height: 4 }), images: [{ mimeType: 'image/png', dataBase64: image.toString('base64') }] })),
    getCursorPosition: vi.fn(async () => ok({ x: 3, y: 2 })),
    listWindows: vi.fn(async () => ({ windows: [] })), click: vi.fn(async () => ({ effect: 0, route: 0 })),
    callTool: vi.fn(async () => ok()), typeText: vi.fn(async () => ok()), pressKey: vi.fn(async () => ok()), hotkey: vi.fn(async () => ok()),
    clipboardRead: vi.fn(async () => ok({ supported: true, text: 'fixture' })), clipboardWrite: vi.fn(async () => ok()),
    getWindowState: vi.fn(async () => ({ pid: 123, windowId: 9007199254740993n, snapshotId: 'native1', images: [], elements: [] })),
    endSession: vi.fn(async () => ({ session: 'implicit', active: false })), shutdown: vi.fn(async () => {}), uniffiDestroy: vi.fn(() => {}),
  } satisfies Partial<CuaDriverLike> & { uniffiDestroy(): void };
  const variant = (tag: string) => class { readonly tag = tag; constructor(readonly inner: unknown) {} };
  const create = vi.fn(() => native);
  const sdk = { CuaDriver: { create }, ActionTarget: { Desktop: variant('Desktop'), Window: variant('Window') }, ClickPosition: { Coordinates: variant('Coordinates'), Element: variant('Element') }, InputDeliveryMode: { Background: 0, Foreground: 1 }, ClickButton: { Left: 0, Right: 1, Middle: 2 }, DriverExecutionMode: { Embedded: 0, Daemon: 1 } } as unknown as WindowsSdk;
  const loadSdk = vi.fn(async () => sdk);
  return { native, loadSdk, create, client: new SdkWindowsClient({ platform, loadSdk }), image };
}

describe('Windows Cua SDK boundary', () => {
  it('imports lazily only on Windows and keeps runtime in the current process session', async () => {
    const other = fixture('darwin');
    await expect(other.client.start()).rejects.toMatchObject({ reason: 'feature_unsupported' });
    expect(other.loadSdk).not.toHaveBeenCalled();
    const local = fixture();
    await Promise.all([local.client.start(), local.client.start()]);
    expect(local.create).toHaveBeenCalledTimes(1);
    expect(local.create).toHaveBeenCalledWith();
    await local.client.stop();
    expect(local.native.endSession).toHaveBeenCalledTimes(1);
    expect(local.native.shutdown).toHaveBeenCalledTimes(1);
    expect(local.native.uniffiDestroy).toHaveBeenCalledTimes(1);
    const daemon = fixture('win32', 1);
    await expect(daemon.client.start()).rejects.toMatchObject({ reason: 'feature_unsupported' });
    expect(daemon.native.shutdown).toHaveBeenCalledTimes(1);
    expect(daemon.native.uniffiDestroy).toHaveBeenCalledTimes(1);
  });

  it('passes physical-pixel input unchanged at non-unit DPI scale', async () => {
    const { client, native, image } = fixture();
    await client.start();
    expect(await client.screen()).toEqual({ width: 8, height: 4, scale: 1.5 });
    expect(await client.capture()).toEqual({ data: image, width: 8, height: 4, screenWidth: 8, screenHeight: 4 });
    await client.click(3, 2, 'right', 2);
    expect(native.click).toHaveBeenCalledWith({ target: expect.objectContaining({ tag: 'Desktop', inner: { displayId: 'primary' } }), position: expect.objectContaining({ tag: 'Coordinates', inner: { x: 3, y: 2 } }), deliveryMode: 1, button: 1, count: 2 });
    await client.move(4, 3);
    expect(native.callTool).toHaveBeenCalledWith('move_cursor', JSON.stringify({ x: 4, y: 3, scope: 'desktop', delivery_mode: 'foreground' }));
    await expect(client.scroll(1, 1, 2, 51)).rejects.toMatchObject({ reason: 'invalid_request' });
    expect(native.callTool).toHaveBeenCalledTimes(1);
    await client.stop();
  });

  it('rejects capture metadata mismatches instead of returning wrong coordinate metadata', async () => {
    const { client, native, image } = fixture();
    await client.start();
    native.getDesktopState.mockResolvedValueOnce({ ...ok({ screenshot_width: 7, screenshot_height: 4, screen_width: 8, screen_height: 4 }), images: [{ mimeType: 'image/png', dataBase64: image.toString('base64') }] });
    await expect(client.capture()).rejects.toThrow('dimensions do not match');
    await client.stop();
  });

  it('binds background presses to exact bigint HWND and native snapshot with no foreground retry', async () => {
    const { client, native } = fixture();
    await client.start();
    const hwnd = 9007199254740993n;
    await client.windowState(123, hwnd);
    await client.pressElement(123, hwnd, 'exact-token', 'native1');
    expect(native.click).toHaveBeenCalledWith({ target: expect.objectContaining({ tag: 'Window', inner: { pid: 123, windowId: hwnd } }), position: expect.objectContaining({ tag: 'Element', inner: { elementToken: 'exact-token' } }), deliveryMode: 0, button: 0, count: 1 });
    await expect(client.pressElement(123, hwnd, 'exact-token', 'wrong-snapshot')).rejects.toMatchObject({ reason: 'stale_snapshot' });
    native.click.mockRejectedValueOnce({ tag: 'Tool', inner: { errorCode: 'background_uipi_blocked', message: 'Higher integrity target refused' } });
    await expect(client.pressElement(123, hwnd, 'exact-token', 'native1')).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(native.click).toHaveBeenCalledTimes(2);
    await client.stop();
  });
});
