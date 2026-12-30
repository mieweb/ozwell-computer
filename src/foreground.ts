import { randomUUID } from 'node:crypto';
import { ApiError } from './errors.js';

// The unit of coordination is a sequence (observe, click, type, verify).
// Observation, tab-targeted calls and shell work never wait on the pointer.
export const foregroundTools = new Set([
  'click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'press_key', 'hotkey',
  'activate_window', 'launch_app', 'ui_action', 'set_clipboard',
]);

export class Foreground {
  private turn?: { agent: string; turn_id: string; expires: number };
  private busy = false;
  private humanUntil = 0;

  // A human can always interrupt. An admitted operation can finish, but the
  // next action of that turn must never type into the newly focused window.
  interrupt() {
    if (this.turn) {
      this.turn = undefined;
      this.humanUntil = Date.now() + 2000;
    } else if (this.humanUntil > Date.now()) this.humanUntil = Date.now() + 2000;
  }

  private current() {
    if (this.turn && Date.now() >= this.turn.expires) this.turn = undefined;
    return this.turn;
  }

  control(agent: string, action: 'status' | 'acquire' | 'renew' | 'release', id?: string) {
    const t = this.current();
    if (action === 'status') return { agent: t?.agent ?? null, expires: t?.expires ?? null, busy: this.busy || !!t || Date.now() < this.humanUntil };
    if (this.busy) throw new ApiError('rate_limited', 'Desktop action in progress');
    if (action === 'acquire') {
      if (t || Date.now() < this.humanUntil) throw new ApiError('rate_limited', 'Desktop is in use. Continue in a tab or shell, or wait.');
      this.turn = { agent, turn_id: randomUUID(), expires: Date.now() + 30_000 };
      return { ...this.turn };
    }
    if (!t || t.agent !== agent || t.turn_id !== id) throw new ApiError('stale_handle', 'Desktop turn ended');
    if (action === 'release') {
      this.turn = undefined;
      return { released: true };
    }
    t.expires = Date.now() + 30_000;
    return { ...t };
  }

  async act<T>(agent: string, id: string | undefined, run: () => Promise<T>) {
    const t = this.current();
    if (id && (!t || t.turn_id !== id || t.agent !== agent)) throw new ApiError('stale_handle', 'Desktop changed hands. Reacquire and observe before acting.');
    if (this.busy || (t && !id) || Date.now() < this.humanUntil) throw new ApiError('rate_limited', 'Desktop is in use');
    this.busy = true;
    try { return await run(); }
    finally { this.busy = false; }
  }
}

const turns = new WeakMap<object, Foreground>();
export function foreground(desktop: object) {
  let f = turns.get(desktop);
  if (!f) turns.set(desktop, f = new Foreground());
  return f;
}
