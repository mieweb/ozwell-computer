import { describe, expect, it, vi } from 'vitest';
import { createMacSessionProbe, macSessionStatus } from '../../src/macos/session.js';

const identity = { uid: 501, name: 'fixture', generation: 'daemon-1' };
const own = { kCGSSessionUserIDKey: 501, kCGSSessionOnConsoleKey: true, kCGSessionLoginDoneKey: true,
  CGSSessionScreenIsLocked: false, CGSSessionUniqueSessionUUID: 'login-1', kCGSSessionAuditIDKey: 1001 };
const registry = (entry: unknown = own, locked: unknown = false) => ({ IOConsoleUsers: [entry], IOConsoleLocked: locked });

describe('macOS graphical session evidence', () => {
  it('binds the active unlocked desktop to the daemon uid and stable login generation', () => {
    expect(macSessionStatus(registry(), identity)).toEqual({ state: 'available', session_id: 'macos:501:1001', session_generation: 'login-1', user: { id: '501', name: 'fixture' } });
    expect(macSessionStatus([registry()], identity).state).toBe('available');
    expect(macSessionStatus(registry({ ...own, CGSSessionUniqueSessionUUID: undefined }), identity).session_generation).toBe('daemon-1');
  });

  it('reports either explicit lock signal without considering another user available', () => {
    expect(macSessionStatus(registry({ ...own, CGSSessionScreenIsLocked: true }), identity).state).toBe('locked');
    expect(macSessionStatus(registry(own, true), identity).state).toBe('locked');
    expect(macSessionStatus(registry({ ...own, kCGSSessionUserIDKey: 502 }), identity).state).toBe('inactive');
    expect(macSessionStatus(registry({ ...own, kCGSSessionOnConsoleKey: false }), identity).state).toBe('inactive');
    expect(macSessionStatus(registry({ ...own, kCGSessionLoginDoneKey: false }), identity).state).toBe('inactive');
  });

  it('fails closed on missing, malformed, or ambiguous evidence instead of assuming unlocked', () => {
    for (const value of [null, {}, { IOConsoleUsers: null }, registry({ ...own, CGSSessionScreenIsLocked: undefined }), { ...registry(), IOConsoleLocked: undefined },
      registry({ ...own, kCGSSessionOnConsoleKey: undefined }), { IOConsoleUsers: [own, own], IOConsoleLocked: false }]) {
      expect(macSessionStatus(value, identity).state).toBe('unknown');
    }
  });

  it('uses bounded read-only subprocesses, coalesces simultaneous probes and refreshes later calls', async () => {
    let resolve!: (value: string) => void;
    const runner = vi.fn(async (file: string, _args: string[], _input?: string) => file.endsWith('ioreg')
      ? new Promise<string>((done) => { resolve = done; }) : JSON.stringify(registry()));
    const probe = createMacSessionProbe({ run: runner, platform: 'darwin', ...identity });
    const a = probe(), b = probe();
    expect(a).toBe(b);
    resolve('plist fixture');
    expect((await a).state).toBe('available');
    expect(runner.mock.calls).toEqual([
      ['/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a']],
      ['/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], 'plist fixture'],
    ]);
    const later = probe();
    resolve('next plist');
    await later;
    expect(runner).toHaveBeenCalledTimes(4);
  });

  it('returns stable unknown status on subprocess errors, invalid JSON and unsupported platforms', async () => {
    const run = vi.fn(async () => { throw new Error('private subprocess output must not leak'); });
    const probe = createMacSessionProbe({ run, platform: 'darwin', ...identity });
    const a = await probe(), b = await probe();
    expect(a).toEqual(b);
    expect(a).toMatchObject({ state: 'unknown', session_generation: 'daemon-1' });
    expect(a.reason).not.toContain('private');
    expect((await createMacSessionProbe({ run: async () => 'invalid json', platform: 'darwin', ...identity })()).state).toBe('unknown');
    run.mockClear();
    expect((await createMacSessionProbe({ run, platform: 'linux', ...identity })()).state).toBe('unknown');
    expect(run).not.toHaveBeenCalled();
  });
});
