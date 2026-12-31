import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { restartStaleChromium } from '../../src/browser/refresh.js';

const dir = mkdtempSync(join(tmpdir(), 'oz-refresh-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const manifest = (version_name: string) => { const f = join(dir, `${version_name}.json`); writeFileSync(f, JSON.stringify({ version_name })); return f; };

/** A Chromium whose browser processes exit on SIGTERM (or only on SIGKILL), with the extension reporting `build`. */
function chromium(build: string | undefined, { ignoresTerm = false } = {}) {
  let alive = [101, 102];
  const kill = vi.fn((pid: number, sig: NodeJS.Signals) => { if (sig === 'SIGKILL' || !ignoresTerm) alive = alive.filter((p) => p !== pid); });
  const bridge = { whenConnected: async () => true, info: () => ({ name: 'Chromium', version: '156', profile: 'p', ...(build && { build }) }) };
  return { bridge: bridge as any, kill, pids: async () => alive, launch: vi.fn(async () => undefined), log: pino({ level: 'silent' }) };
}

describe('restarting a Chromium that runs a stale extension', () => {
  it('restarts one running an older build, or a build from before builds were reported, once', async () => {
    for (const build of ['0ld0ld0ld0ld', undefined]) {
      const c = chromium(build);
      expect(await restartStaleChromium({ ...c, installed: manifest('a1b2c3d4e5f6') })).toBe(true);
      expect(c.kill.mock.calls.map(([, sig]) => sig)).toEqual(['SIGTERM', 'SIGTERM']);
      expect(c.launch).toHaveBeenCalledTimes(1);
    }
  });

  it('kills it if it ignores SIGTERM, then launches it', async () => {
    vi.useFakeTimers();
    try {
      const c = chromium('0ld0ld0ld0ld', { ignoresTerm: true });
      let result: boolean | undefined;
      void restartStaleChromium({ ...c, installed: manifest('a1b2c3d4e5f6') }).then((r) => { result = r; });
      // The manifest is read from disk first, so keep advancing until the restart finishes.
      for (let i = 0; i < 100 && result === undefined; i++) await vi.advanceTimersByTimeAsync(500);
      expect(result).toBe(true);
      expect(c.kill.mock.calls.map(([, sig]) => sig)).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL', 'SIGKILL']);
      expect(c.launch).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('leaves it alone when it runs the installed build, the extension is unstamped or not installed, or Chromium is not running', async () => {
    const cases = [
      { c: chromium('a1b2c3d4e5f6'), installed: manifest('a1b2c3d4e5f6') },
      { c: chromium(undefined), installed: manifest('@BUILD@') },
      { c: chromium(undefined), installed: join(dir, 'missing.json') },
      { c: { ...chromium('0ld0ld0ld0ld'), pids: async () => [] }, installed: manifest('a1b2c3d4e5f6') },
    ];
    for (const { c, installed } of cases) {
      expect(await restartStaleChromium({ ...c, installed })).toBe(false);
      expect(c.kill).not.toHaveBeenCalled();
      expect(c.launch).not.toHaveBeenCalled();
    }
  });
});
