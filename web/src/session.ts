// Whether the viewer is connected to the desktop. The viewer holds its connections (VNC, the
// event stream) only while someone is using it:
//
// - After IDLE_MS without input in the page (or an agent visibly working on the desktop), it
//   disconnects itself: whoever was watching has most likely stepped away, and an idle
//   connection would otherwise keep the computer awake, or be cut by a proxy or load balancer.
// - Any other loss of the connection (network, server restart, proxy) is treated the same way.
// - Nothing reconnects in the background: the next input in the page does, at most once per
//   backoff step, so a computer that is down isn't hammered while the user moves the mouse.
//
// Screen updates alone don't count as activity: a desktop clock or a blinking caret would keep
// a forgotten tab connected forever.
import { useSyncExternalStore } from 'react';

/** active: connected or connecting; idle: disconnected after IDLE_MS unused; lost: the connection dropped. */
export type SessionState = 'active' | 'idle' | 'lost';

export const IDLE_MS = 60_000;
const BACKOFF_MS = [1000, 2000, 5000, 10_000];

export class Session {
  private state: SessionState = 'active';
  private last: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private nextAttempt = 0;
  private listeners = new Set<() => void>();

  constructor(
    readonly idleMs = IDLE_MS,
    private now: () => number = Date.now,
    // Bound: browsers reject setTimeout called as a method of another object.
    private clock: { set: typeof setTimeout; clear: typeof clearTimeout } = { set: setTimeout.bind(globalThis), clear: clearTimeout.bind(globalThis) },
  ) {
    this.last = now();
    this.arm();
  }

  get current() { return this.state; }

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };

  private set(state: SessionState) {
    if (state === this.state) return;
    this.state = state;
    if (state === 'active') { this.last = this.now(); this.arm(); } else this.clock.clear(this.timer);
    for (const fn of [...this.listeners]) fn();
  }

  /** Checks for idleness when IDLE_MS may have passed since the last activity. */
  private arm() {
    this.clock.clear(this.timer);
    this.timer = this.clock.set(() => {
      if (this.state !== 'active') return;
      if (this.now() - this.last >= this.idleMs) this.set('idle');
      else this.arm();
    }, Math.max(0, this.last + this.idleMs - this.now()));
  }

  /** The user did something in the page: keeps the session, or reconnects a disconnected one. */
  input() {
    if (this.state === 'active') { this.last = this.now(); return; }
    if (this.now() < this.nextAttempt) return;
    this.nextAttempt = this.now() + BACKOFF_MS[Math.min(this.attempts++, BACKOFF_MS.length - 1)];
    this.set('active');
  }

  /** Someone else is visibly working on the desktop (an agent's pointer): keeps a watcher connected. */
  watched() {
    if (this.state === 'active') this.last = this.now();
  }

  /** The connection is up: the next loss reconnects quickly again. */
  connected() {
    this.attempts = 0;
    this.nextAttempt = 0;
  }

  /** The connection dropped without the session ending it. */
  lost() { if (this.state === 'active') this.set('lost'); }

  /** The page is about to stop running (frozen, hidden for good, put in the back/forward cache). */
  suspend() { if (this.state === 'active') this.set('idle'); }
}

// Tests shorten the idle time with localStorage['ozwell-computer-idle-ms'].
const override = Number(globalThis.localStorage?.getItem('ozwell-computer-idle-ms'));
export const session = new Session(override > 0 ? override : IDLE_MS);

export function useSession(): SessionState {
  return useSyncExternalStore(session.subscribe, () => session.current);
}

const INPUT = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

/**
 * Input anywhere in the page counts, including on the desktop canvas; so does coming back to
 * the tab. A page the browser is about to freeze or unload disconnects first: once frozen, its
 * idle timer wouldn't run, and its connections would linger until the server noticed.
 */
export function trackInput(target: Document = document, win: Window = window) {
  const onInput = () => session.input();
  const onVisible = () => { if (target.visibilityState === 'visible') session.input(); };
  const onSuspend = () => session.suspend();
  const onShow = (e: PageTransitionEvent) => { if (e.persisted) session.input(); };
  for (const type of INPUT) target.addEventListener(type, onInput, { capture: true, passive: true });
  target.addEventListener('visibilitychange', onVisible);
  target.addEventListener('freeze', onSuspend);
  target.addEventListener('resume', onInput);
  win.addEventListener('pagehide', onSuspend);
  win.addEventListener('pageshow', onShow);
  return () => {
    for (const type of INPUT) target.removeEventListener(type, onInput, { capture: true });
    target.removeEventListener('visibilitychange', onVisible);
    target.removeEventListener('freeze', onSuspend);
    target.removeEventListener('resume', onInput);
    win.removeEventListener('pagehide', onSuspend);
    win.removeEventListener('pageshow', onShow);
  };
}
