import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceBroker } from '../../src/device/broker.js';
import type { DesktopLease, DeviceRequest } from '../../src/device/protocol.js';
import { reconcileDevice } from '../../src/device/reconcile.js';
import { desktopSession, requireDesktop, sessionInfo } from '../../src/device/session-info.js';
import { defaults } from '../../src/config.js';
import { allowsTool } from '../../src/neb/assets.js';

const directories: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
async function fixture(available = async () => {}, shell = true, files = shell, permitted: (name: string) => boolean = () => true) {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-broker-')); directories.push(dir);
  const path = join(dir, 'lease.json');
  const broker = new DeviceBroker(path, available, () => shell, () => files, permitted); await broker.start();
  const execute = vi.fn(async () => ({ ok: true }));
  const send = (request: Omit<DeviceRequest, 'type'>) => broker.handle({ type: 'request', ...request } as DeviceRequest, execute);
  const acquire = (owner: string, id = owner) => send({ id, action: 'acquire', caller_id: owner, ttl_ms: 1000 } as any) as Promise<DesktopLease>;
  return { path, broker, execute, send, acquire };
}

describe('local device resource broker', () => {
  it('serializes competing callers and rejects stale owners after handoff', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([f.acquire('a'), f.acquire('b')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const first = (results[0] as PromiseFulfilledResult<DesktopLease>).value;
    await expect(f.send({ id: 'wrong', action: 'call', caller_id: 'b', name: 'click', arguments: {}, lease_id: first.id, fence: first.fence } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    await f.send({ id: 'release', action: 'release', caller_id: 'a', lease_id: first.id, fence: first.fence } as any);
    const next = await f.acquire('b', 'new-acquire');
    expect(next.fence).toBeGreaterThan(first.fence);
    await expect(f.send({ id: 'old', action: 'call', caller_id: 'a', name: 'click', arguments: {}, lease_id: first.id, fence: first.fence } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('allows enabled user shell while desktop is locked and denies unknown tools', async () => {
    const f = await fixture(async () => { throw new Error('locked'); });
    await expect(f.acquire('a')).rejects.toThrow('locked');
    await expect(f.send({ id: 'shell', action: 'call', caller_id: 'a', name: 'run_command', arguments: { command: 'whoami' } } as any)).resolves.toEqual({ ok: true });
    await expect(f.send({ id: 'unknown', action: 'call', caller_id: 'a', name: 'new_unreviewed_tool', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    const disabled = await fixture(async () => {}, false);
    await expect(disabled.send({ id: 'no-shell', action: 'call', caller_id: 'a', name: 'run_command', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
  });

  it('enforces shell-only and files-only sharing independently without probing a desktop', async () => {
    const available = vi.fn(async () => { throw new Error('Unshared desktop must not be probed'); });
    const shellConfig = { ...defaults(), service: 'neb' as const, sharedAssets: ['shell' as const], exec: true };
    const shell = await fixture(available, true, false, name => allowsTool(shellConfig, name));
    await expect(shell.send({ id: 'shell', action: 'call', caller_id: 'a', name: 'run_command', arguments: {} } as any)).resolves.toEqual({ ok: true });
    await expect(shell.send({ id: 'files', action: 'call', caller_id: 'a', name: 'read_file', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    await expect(shell.acquire('a', 'desktop')).rejects.toMatchObject({ reason: 'permission_denied' });

    const filesConfig = { ...shellConfig, sharedAssets: ['files' as const] };
    const files = await fixture(available, false, true, name => allowsTool(filesConfig, name));
    await expect(files.send({ id: 'read', action: 'call', caller_id: 'a', name: 'read_file', arguments: {} } as any)).resolves.toEqual({ ok: true });
    await expect(files.send({ id: 'write', action: 'call', caller_id: 'a', name: 'write_file', arguments: {} } as any)).resolves.toEqual({ ok: true });
    await expect(files.send({ id: 'shell', action: 'call', caller_id: 'a', name: 'run_command', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    await expect(files.send({ id: 'desktop', action: 'call', caller_id: 'a', name: 'click', arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(available).not.toHaveBeenCalled();
  });

  it('allows a shared desktop with shell and files disabled', async () => {
    const config = { ...defaults(), service: 'neb' as const, sharedAssets: ['desktop' as const], exec: false };
    const f = await fixture(async () => {}, false, false, name => allowsTool(config, name));
    const lease = await f.acquire('a');
    await expect(f.send({ id: 'click', action: 'call', caller_id: 'a', name: 'click', arguments: {}, lease_id: lease.id, fence: lease.fence } as any)).resolves.toEqual({ ok: true });
    for (const name of ['run_command', 'read_file', 'write_file']) await expect(f.send({ id: name, action: 'call', caller_id: 'a', name, arguments: {} } as any)).rejects.toMatchObject({ reason: 'permission_denied' });
  });

  it('does not replay duplicate requests and keeps resources occupied while work settles', async () => {
    const f = await fixture(); const lease = await f.acquire('a');
    let finish!: (value: any) => void;
    f.execute.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const request = { type: 'request' as const, id: 'work', action: 'call' as const, caller_id: 'a', name: 'click', arguments: {}, lease_id: lease.id, fence: lease.fence };
    const first = f.broker.handle(request, f.execute);
    const second = f.broker.handle(request, f.execute);
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledTimes(1));
    await expect(f.acquire('b')).rejects.toMatchObject({ reason: 'permission_denied' });
    await f.broker.disconnect();
    await expect(f.acquire('b', 'after-disconnect')).rejects.toMatchObject({ reason: 'permission_denied' });
    finish({ ok: true });
    await expect(first).resolves.toEqual({ ok: true }); await second;
    expect((await f.acquire('b', 'after-complete')).owner).toBe('b');
  });

  it('preserves uncertain work across repeated restarts and never resurrects leases', async () => {
    const f = await fixture(); const lease = await f.acquire('a');
    let finish!: (value: any) => void;
    const work = f.broker.handle({ type: 'request', id: 'work', action: 'call', caller_id: 'a', name: 'click', arguments: {}, lease_id: lease.id, fence: lease.fence }, () => new Promise((resolve) => { finish = resolve; }));
    await vi.waitFor(async () => expect(JSON.parse(await readFile(f.path, 'utf8')).pending).toContain('work'));
    const restarted = new DeviceBroker(f.path, async () => {}, () => true); await restarted.start();
    expect(restarted.current()).toBeNull();
    await expect(restarted.handle({ type: 'request', id: 'try', action: 'acquire', caller_id: 'a', ttl_ms: 1000 }, f.execute)).rejects.toThrow('reconciliation');
    const again = new DeviceBroker(f.path, async () => {}, () => true); await again.start();
    await expect(again.handle({ type: 'request', id: 'try2', action: 'acquire', caller_id: 'a', ttl_ms: 1000 }, f.execute)).rejects.toThrow('reconciliation');
    finish({ ok: true }); await work;
  });

  it('blocks handoff after an admitted mutation reports ambiguous completion, including MCP errors', async () => {
    const f = await fixture(); const lease = await f.acquire('a');
    const request = { type: 'request' as const, id: 'uncertain', action: 'call' as const, caller_id: 'a', name: 'click', arguments: {}, lease_id: lease.id, fence: lease.fence };
    const response = { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { reason: 'target_unavailable', message: 'Observation failed after input; completion unknown' } }) }] };
    await f.broker.handle(request, async () => response);
    expect(f.broker.coordination()).toEqual({ completion_unknown: true });
    await f.send({ id: 'release-uncertain', action: 'release', caller_id: 'a', lease_id: lease.id, fence: lease.fence } as any);
    await expect(f.acquire('b')).rejects.toThrow('reconciliation');
    const restarted = new DeviceBroker(f.path, async () => {}, () => true); await restarted.start();
    expect(restarted.coordination().completion_unknown).toBe(true);
    await expect(f.send({ id: 'shell-after-error', action: 'call', caller_id: 'a', name: 'run_command', arguments: {} } as any)).resolves.toEqual({ ok: true });
  });

  it('binds a deduplicated request ID to the exact caller and operation', async () => {
    const f = await fixture();
    const request = { type: 'request' as const, id: 'same', action: 'call' as const, caller_id: 'a', name: 'get_session', arguments: {} };
    await f.broker.handle(request, f.execute);
    await expect(f.broker.handle({ ...request, caller_id: 'b' }, f.execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    await expect(f.broker.handle({ ...request, name: 'read_file' }, f.execute)).rejects.toMatchObject({ reason: 'invalid_request' });
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it('requires explicit local reconciliation with an exclusive daemon lock and advances fencing', async () => {
    const f = await fixture();
    const identity = `${f.path}.identity`;
    await writeFile(identity, '{}');
    await writeFile(`${identity}.lease.json`, JSON.stringify({ fence: 10, pending: ['old'], uncertain: true }));
    await expect(reconcileDevice(identity, false)).rejects.toThrow('confirm-idle');
    await writeFile(`${identity}.lock`, String(process.pid));
    await expect(reconcileDevice(identity, true)).rejects.toThrow('locked');
    await unlink(`${identity}.lock`);
    await expect(reconcileDevice(identity, true)).resolves.toEqual({ reconciled: true, fence: 11 });
    expect(JSON.parse(await readFile(`${identity}.lease.json`, 'utf8'))).toEqual({ fence: 11, pending: [], uncertain: false });
  });
});

describe('device status without desktop sharing', () => {
  it.each(([[], ['shell'], ['files']] as Array<Array<'desktop' | 'shell' | 'files'>>).map(assets => ({ assets })))('reports selected assets $assets without touching a native backend', async ({ assets }) => {
    const session = vi.fn(async () => { throw new Error('Native session must not be read'); });
    const status = vi.fn(() => { throw new Error('Native driver must not be inspected'); });
    const ctx = {
      config: { ...defaults(), service: 'neb' as const, sharedAssets: assets, exec: assets.includes('shell') || assets.includes('files') },
      desktop: { kind: 'windows' as const, displayName: 'unshared', sessionStatus: session, status },
    } as any;
    expect(await desktopSession(ctx)).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('not shared') });
    expect(await sessionInfo(ctx)).toMatchObject({ state: 'unavailable', shared_assets: assets, desktop_available: false, shell_available: assets.includes('shell'), files_available: assets.includes('files') });
    await expect(requireDesktop(ctx)).rejects.toMatchObject({ reason: 'permission_denied' });
    expect(session).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });
});
