import { describe, expect, it } from 'vitest';
import { URL_, auth, api, waitFor } from './helpers.js';

describe('guest lifecycle', () => {
  it('does not restart the idle timer when an unused MCP session closes', async () => {
    const opened = await fetch(URL_ + '/mcp', {
      method: 'POST',
      headers: { ...auth, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'idle-cleanup', version: '1' },
      } }),
    });
    await opened.text();
    expect(opened.status).toBe(200);
    const id = opened.headers.get('mcp-session-id');
    expect(id).toBeTruthy();
    const status = async () => (await api('GET', '/api/v1/lifecycle')).body;
    const before = await status();
    const closed = await fetch(URL_ + '/mcp', {
      method: 'DELETE', headers: { ...auth, 'mcp-session-id': id!, 'mcp-protocol-version': '2025-06-18' },
    });
    await closed.text();
    expect(closed.status).toBe(200);
    expect(await status()).toMatchObject({ active_requests: 0, last_activity_at: before.last_activity_at });
  });

  it('starts the idle grace at detached command completion when the controller is absent', async () => {
    const lifecycle = '/api/v1/lifecycle';
    const job = await api('POST', '/api/v1/exec', { cmd: 'sleep 1', wait_ms: 0 });
    expect(job.body.state).toBe('running');
    const launched = Date.now();
    try {
      // Send no other work to the guest while the detached command runs. Lifecycle reads
      // are passive: they show when the job watcher has seen the command stop.
      await waitFor(async () => (await api('GET', lifecycle)).body.running_jobs === 0);
      const idle_ms = Date.now() - launched - 300;
      const prepared = await api('POST', lifecycle + '/prepare', { idle_ms });
      expect(prepared.status).toBe(409);
      const status = await api('GET', lifecycle);
      expect(status.body.running_jobs).toBe(0);
      expect(status.body.last_activity_at).toBeGreaterThan(launched + 300);
    } finally {
      await api('POST', lifecycle + '/resume', {});
      await api('DELETE', '/api/v1/exec/jobs/' + job.body.job_id);
    }
  });

  it('gates work only after requests, jobs and leases have drained, and resumes explicitly', async () => {
    const lifecycle = '/api/v1/lifecycle';
    const resume = () => api('POST', `${lifecycle}/resume`, {});
    const prepare = (idle_ms = 0) => api('POST', `${lifecycle}/prepare`, { idle_ms });
    const abort = new AbortController();
    let job: string | undefined;
    try {
      expect((await fetch(`${URL_}${lifecycle}`)).status).toBe(401);
      expect((await api('PUT', `${lifecycle}/leases/integration-work`, { ttl_ms: 60_000 })).body.leases).toBeGreaterThan(0);
      expect(await prepare()).toMatchObject({ status: 409, body: { error: { reason: 'not_idle' } } });
      expect((await api('DELETE', `${lifecycle}/leases/integration-work`)).status).toBe(200);

      const command = await api('POST', '/api/v1/exec', { cmd: 'sleep 30', wait_ms: 0 });
      expect(command.body.state).toBe('running');
      job = command.body.job_id;
      expect((await api('GET', lifecycle)).body.running_jobs).toBeGreaterThan(0);
      expect((await prepare()).status).toBe(409);
      await api('DELETE', `/api/v1/exec/jobs/${job}`);
      job = undefined;

      // An open event stream doesn't keep it awake (a vanished client couldn't close it); the
      // save below goes ahead with this one still open.
      const stream = await fetch(`${URL_}/api/v1/events`, { headers: auth, signal: abort.signal });
      expect(stream.status).toBe(200);
      expect((await api('GET', lifecycle)).body).toMatchObject({ connections: 0, active_requests: 0 });
      expect((await prepare(86_400_000)).status).toBe(409);

      const prepared = await prepare();
      expect(prepared.status).toBe(200);
      expect(prepared.headers.get('connection')).toBe('close');
      expect(prepared.body).toMatchObject({ prepared: true, lease_id: expect.any(String), active_requests: 0, running_jobs: 0 });
      expect(await api('GET', '/api/v1/capabilities')).toMatchObject({ status: 503, body: { error: { reason: 'hibernating', retry_after_ms: 1000 } } });
      const health = await fetch(`${URL_}/health`);
      expect(health.status).toBe(204);
      expect(health.headers.get('connection')).toBe('close');
      const metrics = await api('GET', '/api/v1/metrics');
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get('connection')).toBe('close');
      expect((await api('GET', '/api/v1/logs/entries', undefined, { range: 'entries=::1' })).status).toBe(200);
      expect((await api('GET', '/api/v1/traces?cursor=end')).status).toBe(200);
      expect((await api('GET', lifecycle)).body).toMatchObject({
        prepared: true, last_activity_at: prepared.body.last_activity_at, active_requests: 0,
      });
      expect((await resume()).body.prepared).toBe(false);
      expect((await api('GET', '/api/v1/capabilities')).status).toBe(200);
    } finally {
      abort.abort();
      await resume();
      if (job) await api('DELETE', `/api/v1/exec/jobs/${job}`);
      await api('DELETE', `${lifecycle}/leases/integration-work`);
    }
  });
});
