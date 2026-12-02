import { describe, expect, it, vi } from 'vitest';
import { createWindowsSessionProbe, windowsSessionStatus, type WindowsSessionEvidence } from '../../src/windows/session.js';

const evidence: WindowsSessionEvidence = { sessionId: 3, sid: 'S-1-5-21-123-1001', name: 'LAB\\operator', logonTime: '134086000000000000', connectionState: 0, flags: 1, inputDesktop: 'Default' };

describe('Windows native login-session evidence', () => {
  it('binds available state to the actual SID, session and exact logon generation', () => {
    const first = windowsSessionStatus(evidence);
    expect(first).toEqual({ state: 'available', session_id: 'windows:3', session_generation: 'S-1-5-21-123-1001:3:134086000000000000', user: { id: evidence.sid, name: evidence.name } });
    expect(windowsSessionStatus({ ...evidence, flags: 0 })).toMatchObject({ state: 'locked', session_generation: first.session_generation });
    expect(windowsSessionStatus({ ...evidence, logonTime: '134086000000000001' }).session_generation).not.toBe(first.session_generation);
  });

  it('never mistakes a service, disconnected RDP session or secure desktop for an available desktop', () => {
    expect(windowsSessionStatus({ ...evidence, sessionId: 0 })).toMatchObject({ state: 'inactive' });
    expect(windowsSessionStatus({ ...evidence, connectionState: 4 })).toMatchObject({ state: 'inactive' });
    expect(windowsSessionStatus({ ...evidence, connectionState: 4, flags: 0 })).toMatchObject({ state: 'inactive' });
    expect(windowsSessionStatus({ ...evidence, inputDesktop: 'Winlogon' })).toMatchObject({ state: 'unavailable' });
    expect(windowsSessionStatus({ ...evidence, flags: 0, inputDesktop: undefined })).toMatchObject({ state: 'locked' });
  });

  it('fails closed when native identity, lock flags, input desktop or generation is missing', () => {
    for (const change of [{ flags: -1 }, { flags: undefined }, { inputDesktop: undefined }, { logonTime: undefined }, { sid: '' }, { error: 'WTSInfoEx query failed' }, { sessionId: NaN }]) {
      expect(windowsSessionStatus({ ...evidence, ...change })).toMatchObject({ state: 'unknown' });
    }
  });

  it('does not invoke a Windows subprocess on another host', async () => {
    const query = vi.fn(async () => evidence);
    const probe = createWindowsSessionProbe({ platform: 'darwin', query });
    expect(await probe()).toMatchObject({ state: 'unavailable' });
    expect(query).not.toHaveBeenCalled();
  });

  it('coalesces concurrent probes without caching a previously unlocked state', async () => {
    const query = vi.fn(async () => evidence);
    const probe = createWindowsSessionProbe({ platform: 'win32', query });
    const states = await Promise.all([probe(), probe()]);
    expect(states[0].state).toBe('available');
    expect(query).toHaveBeenCalledTimes(1);
    query.mockResolvedValueOnce({ ...evidence, flags: 0 });
    expect(await probe()).toMatchObject({ state: 'locked' });
    query.mockRejectedValueOnce(new Error('PowerShell unavailable'));
    expect(await probe()).toMatchObject({ state: 'unknown' });
  });
});
