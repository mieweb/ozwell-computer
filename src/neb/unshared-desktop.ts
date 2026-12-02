import type { DesktopBackend, DesktopStatus } from '../backend.js';
import { ApiError } from '../errors.js';
import { EventBus, Presence } from '../presence/index.js';
import { ScreenshotRegistry } from '../coords.js';

/** Shell/file-only devices do not initialize a native driver, X connection or session probe. */
export class UnsharedDesktop implements DesktopBackend {
  readonly displayName = 'not-shared';
  readonly bus = new EventBus();
  readonly presence = new Presence(this.bus);
  readonly registry = new ScreenshotRegistry();
  constructor(readonly kind: DesktopBackend['kind']) {}
  async start() {}
  async stop() { this.presence.dispose(); }
  async sessionStatus() { return { state: 'unavailable' as const, session_id: 'not-shared', session_generation: 'not-shared', reason: 'The device owner has not shared a desktop' }; }
  status(): DesktopStatus {
    const feature = { available: false, limitation: 'The device owner has not shared a desktop' };
    return { display: { name: this.displayName, connected: false, error: feature.limitation }, extensions: [], features: { screenshot: feature, input: feature, damage: feature, clipboard: feature, clipboard_events: feature, windows: feature, background_delivery: feature, vnc: feature } };
  }
  private denied(): never { throw new ApiError('permission_denied', 'The device owner has not shared a desktop', { feature: 'neb.assets.desktop' }); }
  ctl(): ReturnType<DesktopBackend['ctl']> { return this.denied(); }
  async displays(): ReturnType<DesktopBackend['displays']> { return this.denied(); }
  async screenshot(): ReturnType<DesktopBackend['screenshot']> { return this.denied(); }
  async cursor(): ReturnType<DesktopBackend['cursor']> { return this.denied(); }
  async pointerAction(): ReturnType<DesktopBackend['pointerAction']> { return this.denied(); }
  async keyboardAction(): ReturnType<DesktopBackend['keyboardAction']> { return this.denied(); }
  async launchApp(): ReturnType<DesktopBackend['launchApp']> { return this.denied(); }
  async open(): ReturnType<DesktopBackend['open']> { return this.denied(); }
}
