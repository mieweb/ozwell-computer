import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceBroker } from '../../src/device/broker.js';
import type { DesktopLease, DeviceRequest } from '../../src/device/protocol.js';
import { reconcileDevice } from '../../src/device/reconcile.js';

const directories: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
async function fixture(available = async () => {}, shell = true) {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-broker-')); directories.push(dir);
  const path = join(dir, 'lease.json');
  const broker = new DeviceBroker(path, available, () => shell); await broker.start();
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
