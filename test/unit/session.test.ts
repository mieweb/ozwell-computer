import { describe, expect, it } from 'vitest';
import { Session } from '../../web/src/session.js';

/** A Session on a fake clock: advance(ms) moves time and runs any timer that falls due. */
function fake(idleMs = 60_000) {
  let now = 0;
  let timer: { at: number; fn: () => void } | null = null;
  const clock = {
    set: ((fn: () => void, ms: number) => { timer = { at: now + ms, fn }; return 1; }) as unknown as typeof setTimeout,
    clear: (() => { timer = null; }) as unknown as typeof clearTimeout,
  };
  const s = new Session(idleMs, () => now, clock);
  const changes: string[] = [];
  s.subscribe(() => changes.push(s.current));
  const advance = (ms: number) => {
    const until = now + ms;
    while (timer && timer.at <= until) { now = timer.at; const t = timer; timer = null; t.fn(); }
    now = until;
  };
  return { s, changes, advance };
}

describe('viewer session', () => {
  it('disconnects after the idle time without input, and input keeps it', () => {
    const { s, changes, advance } = fake();
    advance(59_000);
    s.input();
    advance(59_000);
    expect(s.current).toBe('active');
    expect(changes).toEqual([]);
    advance(1_000); // 60 s after the input
    expect(changes).toEqual(['idle']);
  });

  it('an agent visibly working keeps a watcher, but does not reconnect a disconnected one', () => {
    const { s, advance } = fake();
    advance(50_000); s.watched();
    advance(50_000);
    expect(s.current).toBe('active');
    advance(10_000);
    expect(s.current).toBe('idle');
    s.watched();
    expect(s.current).toBe('idle');
  });

  it('reconnects only on input, at most once per backoff step, and resets after connecting', () => {
    const { s, changes, advance } = fake();
    s.lost();
    expect(s.current).toBe('lost');
    advance(600_000);
    expect(s.current).toBe('lost'); // never on its own
    s.input();
    expect(s.current).toBe('active');
    s.lost(); // the attempt failed
    s.input(); // too soon: within the first backoff step
    expect(s.current).toBe('lost');
    advance(1_000); s.input();
    expect(s.current).toBe('active');
    s.lost(); advance(1_000); s.input();
    expect(s.current).toBe('lost'); // the second step is longer
    advance(1_000); s.input();
    expect(s.current).toBe('active');
    s.connected();
    s.lost(); s.input();
    expect(s.current).toBe('active'); // a working connection resets the backoff
    expect(changes).toEqual(['lost', 'active', 'lost', 'active', 'lost', 'active', 'lost', 'active']);
  });

  it('an idle disconnect is not a loss, and a reconnect restarts the idle time', () => {
    const { s, changes, advance } = fake(1000);
    advance(1000);
    s.lost(); // the connection closing because of the idle disconnect
    expect(changes).toEqual(['idle']);
    s.input();
    advance(999);
    expect(s.current).toBe('active');
    advance(1);
    expect(s.current).toBe('idle');
  });
});
