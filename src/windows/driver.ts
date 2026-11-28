import sharp from 'sharp';
import type { ActionResult, CuaDriverLike, GetWindowStateInput, ToolResult, WindowInfo, WindowStateOutput } from '@trycua/cua-driver';
import { ApiError, unsupported } from '../errors.js';

export type { WindowInfo, WindowStateOutput } from '@trycua/cua-driver';
export interface WindowsScreen { width: number; height: number; scale: number }
export interface WindowsCapture { data: Buffer; width: number; height: number; screenWidth: number; screenHeight: number }
type Button = 'left' | 'right' | 'middle';
export type WindowOptions = Pick<GetWindowStateInput, 'maxElements' | 'maxDepth'>;

/** Windows screen, cursor, window and UIA bounds are physical pixels, including at high DPI. */
export interface WindowsClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  screen(): Promise<WindowsScreen>;
  capture(): Promise<WindowsCapture>;
  windows(): Promise<WindowInfo[]>;
  cursor(): Promise<{ x: number; y: number }>;
  click(x: number, y: number, button?: Button, count?: number): Promise<void>;
  move(x: number, y: number): Promise<void>;
  scroll(x: number, y: number, dx: number, dy: number): Promise<void>;
  type(text: string): Promise<void>;
  press(key: string, modifiers?: string[]): Promise<void>;
  hotkey(keys: string[]): Promise<void>;
  clipboardRead(): Promise<{ text?: string }>;
  clipboardWrite(text: string): Promise<void>;
  windowState(pid: number, windowId: bigint, options?: WindowOptions): Promise<WindowStateOutput>;
  pressElement(pid: number, windowId: bigint, token: string, snapshotId: string): Promise<ActionResult>;
}

type Sdk = typeof import('@trycua/cua-driver');
export type WindowsSdk = Pick<Sdk, 'CuaDriver' | 'ActionTarget' | 'ClickPosition' | 'InputDeliveryMode' | 'ClickButton' | 'DriverExecutionMode'>;
type NativeDriver = CuaDriverLike & { uniffiDestroy?: () => void };
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};

export class WindowsConnectionError extends ApiError {
  constructor(message: string, feature: string) { super('target_unavailable', message, { feature }); }
}

export function windowsDriverError(error: unknown, feature = 'windows'): ApiError {
  if (error instanceof ApiError) return error;
  const outer = record(error), inner = record(outer.inner);
  const code = String(inner.errorCode ?? outer.errorCode ?? outer.code ?? '');
  const message = String(inner.message ?? inner.reason ?? outer.message ?? error);
  const detail = `${code} ${message}`;
  if (outer.tag === 'Transport' || outer.tag === 'Protocol' || /^(ECONNRESET|ECONNREFUSED|ENOTCONN|EPIPE)$/.test(code)) return new WindowsConnectionError(`Cua Driver: ${message}`, feature);
  if (/permission|access.denied|integrity|uipi|secure.desktop/i.test(detail)) return new ApiError('permission_denied', `Cua Driver: ${message}`, { feature });
  if (/stale.*(?:token|element)|(?:token|element).*stale|snapshot.*(?:expired|stale)|expired.*snapshot/i.test(detail)) return new ApiError('stale_snapshot', `Cua Driver: ${message}`, { feature });
  if (/stale.*capture|capture.*(?:stale|expired)|generation_mismatch/i.test(detail)) return new ApiError('stale_geometry', `Cua Driver: ${message}`, { feature });
  if (/unsupported|facility_unavailable|not_supported/i.test(detail)) return unsupported(feature, `Cua Driver: ${message}`);
  if (/invalid.*(?:argument|target|request)|InvalidArguments/i.test(`${outer.tag} ${detail}`)) return new ApiError('invalid_request', `Cua Driver: ${message}`, { feature });
  if (/window_not_found|target_unavailable|no.*(?:window|display)/i.test(detail)) return new ApiError('target_unavailable', `Cua Driver: ${message}`, { feature });
  return new ApiError('internal', `Cua Driver: ${message}`, { feature });
}

function checked(result: ToolResult, feature: string): ToolResult {
  if (result.isError) throw windowsDriverError({ message: result.text, errorCode: result.errorCode }, feature);
  if (result.action?.error) throw windowsDriverError({ message: result.action.summary ?? result.text, errorCode: result.action.error.code }, feature);
  return result;
}
function structured(result: ToolResult, feature: string): Record<string, unknown> {
  checked(result, feature);
  try {
    if (!result.structuredJson) throw new Error();
    return record(JSON.parse(result.structuredJson));
  } catch { throw new ApiError('internal', `Cua Driver returned invalid ${feature} metadata`, { feature }); }
}
function dimension(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new ApiError('internal', `Cua Driver returned invalid ${name}`, { feature: 'screenshot' });
  return value;
}

/** Lazy optional SDK import. This worker deliberately owns an in-process runtime in its own Windows session. */
export class SdkWindowsClient implements WindowsClient {
  private sdk?: WindowsSdk;
  private driver?: NativeDriver;
  private starting?: Promise<void>;
  private readonly snapshots = new Map<string, string>();

  constructor(private readonly options: { loadSdk?: () => Promise<WindowsSdk>; platform?: NodeJS.Platform } = {}) {}

  async start() {
    if (this.starting) return this.starting;
    if (this.driver) return;
    this.starting = this.initialize();
    try { await this.starting; } finally { this.starting = undefined; }
  }

  private async initialize() {
    if ((this.options.platform ?? process.platform) !== 'win32') throw unsupported('windows', 'The native Windows backend requires Windows');
    let driver: NativeDriver | undefined;
    try {
      const sdk = await (this.options.loadSdk ?? (() => import('@trycua/cua-driver')))();
      driver = sdk.CuaDriver.create();
      if (driver.executionMode() !== sdk.DriverExecutionMode.Embedded || !driver.isAvailable()) throw unsupported('windows', 'Cua Driver could not initialize in this Windows user session');
      this.sdk = sdk;
      this.driver = driver;
    } catch (error) {
      if (driver) { try { await driver.shutdown(); } finally { driver.uniffiDestroy?.(); } }
      if (!driver && !(error instanceof ApiError)) throw unsupported('windows', 'Unable to load @trycua/cua-driver 0.38.0 for Windows. Run npm ci with optional dependencies enabled for this Windows architecture.');
      throw windowsDriverError(error);
    }
  }

  async stop() {
    if (this.starting) await this.starting.catch(() => undefined);
    const driver = this.driver;
    this.sdk = undefined;
    this.driver = undefined;
    this.snapshots.clear();
    if (driver) {
      try { await driver.endSession({}); }
      finally { try { await driver.shutdown(); } finally { driver.uniffiDestroy?.(); } }
    }
  }

  private async invoke<T>(feature: string, operation: (driver: NativeDriver, sdk: WindowsSdk) => Promise<T>): Promise<T> {
    const driver = this.driver, sdk = this.sdk;
    if (!driver || !sdk) throw new WindowsConnectionError('Cua Driver is not started', feature);
    try { return await operation(driver, sdk); }
    catch (error) {
      const normalized = windowsDriverError(error, feature);
      if (normalized instanceof WindowsConnectionError && this.driver === driver) {
        this.driver = undefined;
        this.sdk = undefined;
        this.snapshots.clear();
        try { await driver.shutdown(); } catch { /* Preserve uncertain operation result; never replay it. */ }
        finally { driver.uniffiDestroy?.(); }
      }
      throw normalized;
    }
  }

  screen(): Promise<WindowsScreen> {
    return this.invoke('screenshot', async driver => {
      const data = structured(await driver.getScreenSize({}), 'screenshot');
      // Windows already reports physical pixels. The DPI scale is metadata;
      // multiplying coordinates by it a second time misdirects input at 125%+.
      return { width: dimension(data.width, 'screen width'), height: dimension(data.height, 'screen height'), scale: dimension(data.scale_factor, 'display scale') };
    });
  }

  capture(): Promise<WindowsCapture> {
    return this.invoke('screenshot', async driver => {
      const result = checked(await driver.getDesktopState({ maxImageDimension: 0 }), 'screenshot');
      const data = structured(result, 'screenshot');
      const image = result.images.find(image => image.mimeType === 'image/png');
      if (!image) throw new ApiError('internal', 'Cua Driver returned no PNG screenshot', { feature: 'screenshot' });
      const bytes = Buffer.from(image.dataBase64, 'base64');
      const width = dimension(data.screenshot_width, 'screenshot width'), height = dimension(data.screenshot_height, 'screenshot height');
      const actual = await sharp(bytes).metadata();
      if (actual.width !== width || actual.height !== height) throw new ApiError('internal', 'Cua Driver screenshot dimensions do not match its metadata', { feature: 'screenshot' });
      return { data: bytes, width, height, screenWidth: dimension(data.screen_width, 'screen width'), screenHeight: dimension(data.screen_height, 'screen height') };
    });
  }

  windows(): Promise<WindowInfo[]> { return this.invoke('windows', async driver => (await driver.listWindows({})).windows); }
  cursor(): Promise<{ x: number; y: number }> {
    return this.invoke('input', async driver => {
      const data = structured(await driver.getCursorPosition({}), 'input');
      if (typeof data.x !== 'number' || typeof data.y !== 'number' || !Number.isFinite(data.x) || !Number.isFinite(data.y)) throw new ApiError('internal', 'Cua Driver returned invalid cursor coordinates', { feature: 'input' });
      return { x: data.x, y: data.y };
    });
  }
  async click(x: number, y: number, button: Button = 'left', count = 1) {
    await this.invoke('input', async (driver, sdk) => {
      const result = await driver.click({ target: new sdk.ActionTarget.Desktop({ displayId: 'primary' }), position: new sdk.ClickPosition.Coordinates({ x, y }), deliveryMode: sdk.InputDeliveryMode.Foreground,
        button: { left: sdk.ClickButton.Left, right: sdk.ClickButton.Right, middle: sdk.ClickButton.Middle }[button], count });
      if (result.error) throw windowsDriverError({ errorCode: result.error.code, message: result.summary ?? result.error.hint ?? 'Click refused' }, 'input');
    });
  }
  async move(x: number, y: number) { await this.desktopTool('move_cursor', { x, y }); }
  async scroll(x: number, y: number, dx: number, dy: number) {
    if (![dx, dy].every(value => Number.isInteger(value) && Math.abs(value) <= 50)) throw new ApiError('invalid_request', 'Windows scroll supports at most 50 integer lines per axis', { feature: 'input' });
    for (const [value, negative, positive] of [[dx, 'left', 'right'], [dy, 'up', 'down']] as const) {
      if (value) await this.desktopTool('scroll', { x, y, direction: value < 0 ? negative : positive, by: 'line', amount: Math.abs(value) });
    }
  }
  private async desktopTool(name: 'move_cursor' | 'scroll', args: Record<string, unknown>) {
    await this.invoke('input', async driver => { checked(await driver.callTool(name, JSON.stringify({ ...args, scope: 'desktop', delivery_mode: 'foreground' })), 'input'); });
  }
  async type(text: string) { await this.invoke('input', async (driver, sdk) => { checked(await driver.typeText({ text, target: new sdk.ActionTarget.Desktop({ displayId: 'primary' }) }), 'input'); }); }
  async press(key: string, modifiers?: string[]) { await this.invoke('input', async (driver, sdk) => { checked(await driver.pressKey({ key, modifiers, target: new sdk.ActionTarget.Desktop({ displayId: 'primary' }) }), 'input'); }); }
  async hotkey(keys: string[]) { await this.invoke('input', async (driver, sdk) => { checked(await driver.hotkey({ keys, target: new sdk.ActionTarget.Desktop({ displayId: 'primary' }) }), 'input'); }); }
  clipboardRead(): Promise<{ text?: string }> {
    return this.invoke('clipboard', async driver => {
      const data = structured(await driver.clipboardRead({ includeText: true }), 'clipboard');
      if (data.supported !== true) throw unsupported('clipboard', 'Cua Driver does not support the Windows clipboard');
      return { ...(typeof data.text === 'string' ? { text: data.text } : {}) };
    });
  }
  async clipboardWrite(text: string) { await this.invoke('clipboard', async driver => { checked(await driver.clipboardWrite({ text }), 'clipboard'); }); }
  windowState(pid: number, windowId: bigint, options: WindowOptions = {}): Promise<WindowStateOutput> {
    return this.invoke('a11y', async driver => {
      const result = await driver.getWindowState({ pid, windowId, ...options, includeAccessibilityTree: true, includeScreenshot: false, maxImageDimension: 0, treeFormat: 'elements' });
      const key = `${pid}:${windowId}`;
      if (result.snapshotId) this.snapshots.set(key, result.snapshotId); else this.snapshots.delete(key);
      return result;
    });
  }
  pressElement(pid: number, windowId: bigint, token: string, snapshotId: string): Promise<ActionResult> {
    if (this.snapshots.get(`${pid}:${windowId}`) !== snapshotId) return Promise.reject(new ApiError('stale_snapshot', 'Refresh the accessibility snapshot for this exact window before acting', { feature: 'a11y' }));
    return this.invoke('a11y', async (driver, sdk) => {
      const result = await driver.click({ target: new sdk.ActionTarget.Window({ pid, windowId }), position: new sdk.ClickPosition.Element({ elementToken: token }), deliveryMode: sdk.InputDeliveryMode.Background, button: sdk.ClickButton.Left, count: 1 });
      if (result.error) throw windowsDriverError({ errorCode: result.error.code, message: result.summary ?? result.error.hint ?? 'UIA press refused' }, 'a11y');
      return result;
    });
  }
}
