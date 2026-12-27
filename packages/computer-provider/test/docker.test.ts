import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { generateId } from '../src/types.ts';
import { providerFromUri } from '../src/index.ts';

describe('Docker provider', () => {
  it('docker reports exited containers as stopped and starts them', async () => {
    const state = { Status: 'exited' };
    const started: string[] = [];
    const docker = Fastify();
    docker.get('/containers/:id/json', async (req) => ({
      Name: `/${(req.params as any).id}`, State: state,
      Config: { Labels: { 'org.mieweb.ozwell-computer.managed': 'true', 'org.mieweb.ozwell-computer.owner': 'u-1' }, Env: ['OZWELL_COMPUTER_TOKEN=t'] },
      NetworkSettings: { Networks: state.Status === 'running' ? { bridge: { IPAddress: '172.17.0.9' } } : {} },
    }));
    docker.post('/containers/:id/start', async (req, reply) => {
      started.push((req.params as any).id);
      const already = state.Status === 'running';
      state.Status = 'running';
      return reply.code(already ? 304 : 204).send();
    });
    docker.post('/containers/:id/stop', async (_req, reply) => {
      state.Status = 'exited';
      return reply.code(204).send();
    });
    await docker.listen({ port: 0, host: '127.0.0.1' });
    const p = await providerFromUri(`docker://127.0.0.1:${(docker.server.address() as any).port}`);
    expect(await p.get('ozc-x')).toMatchObject({ status: 'exited', stopped: true, internalUrl: undefined });
    expect(await p.start('ozc-x')).toMatchObject({ status: 'running', stopped: false, internalUrl: 'http://172.17.0.9:8080' });
    await p.start('ozc-x'); // 304
    expect(started).toEqual(['ozc-x', 'ozc-x']);
    expect(await p.stop!('ozc-x')).toMatchObject({status: 'exited', stopped: true});
    expect(await p.start('ozc-x')).toMatchObject({status: 'running'});
    await docker.close();
  });
  it('generates DNS-label ids', () => {
    for (let i = 0; i < 50; i++) expect(generateId()).toMatch(/^[a-z][a-z0-9-]{0,62}$/);
  });
  it('docker passes COMPUTER_FRAME_ANCESTORS to new computers', async () => {
    const created: any[] = [];
    const docker = Fastify();
    docker.post('/containers/create', async (req) => { created.push(req.body); return { Id: 'x' }; });
    docker.post('/containers/:id/start', async (_req, reply) => reply.code(204).send());
    docker.get('/containers/:id/json', async () => ({ Name: '/c', Config: created[0], State: { Status: 'running' } }));
    await docker.listen({ port: 0, host: '127.0.0.1' });
    const port = (docker.server.address() as any).port;
    const p = await providerFromUri(`docker://127.0.0.1:${port}`, { COMPUTER_FRAME_ANCESTORS: 'https://app.ozwell.ai' });
    const c = await p.create({ owner: { id: 'u' }, enrollment: { origin: 'https://control.example', token: 'one-use' } });
    await docker.close();
    expect(created[0].Env).toContain('OZWELL_COMPUTER_FRAME_ANCESTORS=https://app.ozwell.ai');
    expect(created[0].Env).toContain(`OZWELL_COMPUTER_TOKEN=${c.token}`);
    expect(created[0].Env).toContain('OZWELL_COMPUTER_PORT=8080');
    expect(created[0].Env).toContain('OZWELL_COMPUTER_ORCHESTRATOR_URL=https://control.example');
    expect(created[0].Env).toContain('OZWELL_COMPUTER_ENROLLMENT_TOKEN=one-use');
    expect(JSON.stringify(created[0].Labels)).not.toContain('one-use');
    expect(JSON.stringify(c)).not.toContain('one-use');
  });
});
