/**
 * The default Compose profile exercises the legacy contract. Run this file on
 * its own with compose.sessions.yml enabled to exercise the private backends,
 * real X11 input, MCP transports and authenticated RFB viewer together.
 */
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright-core';
import { beforeAll, expect, it } from 'vitest';
import { api, auth, RfbClient, sleep, TOKEN, URL_, waitFor } from './helpers.js';

let enabled: boolean;
beforeAll(async () => {
  const caps = (await api('GET', '/api/v1/capabilities')).body;
  enabled = caps.features.multi_agent.available;
  expect(typeof enabled).toBe('boolean');
});

it('exposes session operations only on an opted-in computer', async () => {
  const spec = (await api('GET', '/api/docs/json')).body;
  expect(!!spec.paths['/api/v1/sessions/{operation}']).toBe(enabled);
  const status = await api('POST', '/api/v1/sessions/computer_status', {});
  expect(status.status).toBe(enabled ? 403 : 404); // Missing trusted worker identity.
  const viewer = await api('POST', '/api/v1/viewer/control', { action: 'takeover' });
  expect(viewer.status).toBe(enabled ? 403 : 404); // A worker cannot pose as a viewer.
});

async function worker() {
  const owner = randomUUID();
  const headers = { 'x-ozwell-worker-id': owner };
  const client = new Client({ name: 'same-display-name', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(URL_ + '/mcp'), { requestInit: { headers: { ...auth, ...headers } } });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text?: string }>)[0].text;
    if (!text || result.isError) throw new Error(`${name} failed: ${text}`);
    return JSON.parse(text);
  };
  const close = async () => {
    await transport.terminateSession().catch(() => undefined);
    await client.close();
  };
  return { owner, headers, call, close };
}

const cookie = { cookie: 'ozwell_computer_token=' + encodeURIComponent(TOKEN) };
const viewerId = randomUUID();
async function viewer(action: string, args: Record<string, unknown> = {}) {
  const r = await api('POST', '/api/v1/viewer/control', { action, ...args }, {
    authorization: '', ...cookie, 'x-ozwell-viewer-id': viewerId,
  });
  expect(r.status).toBe(200);
  return r.body;
}

it('applies the file size limit to UTF-8 content before JSON escaping', async ({ skip }) => {
  if (!enabled) return skip('requires compose.sessions.yml');
  const agent = await worker();
  try {
    const { session_id } = await agent.call('create_session', { type: 'shell', request_id: 'file' });
    try {
      const path = 'quoted.txt';
      const content = '\0\u0001"\\\n€'.repeat(64 * 1024);
      const write = (value: string) => agent.call('shell_session', { session_id, path, action: 'write_file', content: value });
      expect(await write(content)).toEqual({ bytes: 512 * 1024 });
      await expect(write(content + 'a')).rejects.toThrow(/limit_exceeded/);
      const read = await agent.call('shell_session', { session_id, path, action: 'read_file' });
      expect(read.content === content).toBe(true);
    } finally {
      await agent.call('close_session', { session_id });
    }
  } finally {
    await agent.close();
  }
});

it('keeps private work running during a desktop wait and shares only the selected artifact', async ({ skip }) => {
  if (!enabled) return skip('requires compose.sessions.yml');
  const [a, b] = await Promise.all([worker(), worker()]);
  const active: Array<() => Promise<unknown>> = [];
  const open = async (w: typeof a, type: string) => {
    const { session_id } = await w.call('create_session', { type, request_id: 'same-key' });
    active.push(() => w.call('close_session', { session_id }));
    return session_id as string;
  };
  try {
    const shell = await open(a, 'shell');
    const browser = await open(b, 'browser');
    expect((await a.call('list_sessions')).sessions.map((s: { session_id: string }) => s.session_id)).toEqual([shell]);
    expect((await b.call('get_session', { session_id: browser })).viewer_url).toBe('/#session=' + browser);
    expect((await api('POST', '/api/v1/sessions/get_session', { session_id: shell }, b.headers)).status).toBe(404);

    const { lease_id } = await a.call('acquire_computer');
    const focused = async () => (await a.call('list_windows')).windows.find((w: { focused: boolean }) => w.focused)?.id;
    const focus = await focused();
    await a.call('move', { lease_id, x: 86, y: 91 });
    await a.call('set_clipboard', { lease_id, text: 'desktop-only' });
    const queued = b.call('wait_for_computer', { timeout_ms: 20_000 });
    queued.catch(() => {}); // Closing a client on an assertion failure cancels its wait.
    await waitFor(async () => (await a.call('computer_status')).waiting === 1);
    const [job, tabs] = await Promise.all([
      a.call('shell_session', { session_id: shell, action: 'run', command: 'printf private-output' }),
      b.call('browser_session', { session_id: browser, action: 'pages' }),
    ]);
    expect(job.stdout).toBe('private-output');
    expect(tabs.pages[0].page_id).toBeTruthy();
    const { artifact_id } = await a.call('share_artifact', { session_id: shell, target_session_id: browser, content: job.stdout });
    expect(await b.call('read_artifact', { session_id: browser, artifact_id })).toEqual({ content: job.stdout });
    expect((await viewer('preview', { session_id: shell, job_id: job.job_id })).detail.stdout).toBe(job.stdout);
    const image = await viewer('preview', { session_id: browser, page_id: tabs.pages[0].page_id });
    expect(image.detail.mime_type).toBe('image/png');
    expect((await api('GET', '/api/v1/cursor')).body).toMatchObject({ x: 86, y: 91 });
    expect(await focused()).toBe(focus);
    expect((await a.call('get_clipboard', { lease_id })).text).toBe('desktop-only');
    expect(await a.call('computer_status')).toMatchObject({ driver: a.owner, waiting: 1 });
    await a.call('release_computer', { lease_id });
    const next = await queued;
    expect(next.driver).toBe(b.owner);
    await b.call('release_computer', { lease_id: next.lease_id });
    for (const close of active) expect(await close()).toEqual({ closed: true });
    active.length = 0;
  } finally {
    await Promise.allSettled(active.map(close => close()));
    await Promise.all([a.close(), b.close()]);
  }
});

it('suspends viewer polling while idle and reconnects with the same human reservation', async ({ skip }) => {
  if (!enabled) return skip('requires compose.sessions.yml');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
  const agent = await worker();
  let session_id: string | undefined;
  let controlling = false;
  const sockets: URL[] = [];
  try {
    session_id = (await agent.call('create_session', { type: 'shell', request_id: 'preview' })).session_id;
    const page = await browser.newPage();
    let polls = 0, previews = 0;
    page.on('websocket', ws => sockets.push(new URL(ws.url())));
    page.on('request', req => {
      if (!req.url().endsWith('/api/v1/viewer/control')) return;
      polls++;
      if (req.postDataJSON().action === 'preview') previews++;
    });
    await page.goto(URL_ + '/?token=' + encodeURIComponent(TOKEN));
    const connected = () => page.waitForFunction(() => document.getElementById('status')?.textContent === 'connected');
    await connected();
    await page.getByRole('button', { name: 'Take control' }).click();
    controlling = true;
    await page.getByRole('button', { name: 'Return control' }).waitFor();
    await page.getByRole('tab', { name: 'Sessions' }).click();
    await waitFor(async () => previews || null);
    await page.evaluate(() => document.dispatchEvent(new Event('freeze')));
    await page.waitForFunction(() => document.getElementById('status')?.textContent === 'disconnected (idle)');
    const paused = polls;
    await sleep(3000);
    expect(polls).toBe(paused);
    expect((await agent.call('computer_status')).human).toBe(true);
    await page.mouse.move(400, 300);
    await connected();
    expect(sockets).toHaveLength(2);
    const id = sockets[0].searchParams.get('viewer_id');
    expect(id).toBeTruthy();
    expect(sockets[1].searchParams.get('viewer_id')).toBe(id);
    await page.getByRole('button', { name: 'Return control' }).click();
    await waitFor(async () => !(await agent.call('computer_status')).human || null);
    controlling = false;
  } finally {
    const id = sockets[0]?.searchParams.get('viewer_id');
    if (controlling && id) await api('POST', '/api/v1/viewer/control', { action: 'return' },
      { authorization: '', ...cookie, 'x-ozwell-viewer-id': id }).catch(() => {});
    try {
      if (session_id) await agent.call('close_session', { session_id });
    } finally { await Promise.all([browser.close(), agent.close()]); }
  }
});

it('allows RFB input only after takeover and rejects the displaced worker’s REST lease', async ({ skip }) => {
  if (!enabled) return skip('requires compose.sessions.yml');
  const a = await worker();
  const rfb = new RfbClient(URL_.replace(/^http/, 'ws') + '/websockify?viewer_id=' + viewerId, cookie);
  const cursor = async () => (await api('GET', '/api/v1/cursor')).body;
  let tookOver = false;
  try {
    await rfb.open();
    await rfb.handshake();
    const { lease_id } = await a.call('acquire_computer');
    await a.call('renew_computer_lease', { lease_id });
    const move = () => api('POST', '/api/v1/input/pointer', { action: 'move', x: 100, y: 100 },
      { ...a.headers, 'x-ozwell-lease-id': lease_id });
    expect((await move()).body.error.reason).toBe('observation_required');
    await a.call('list_windows');
    expect((await move()).status).toBe(200);
    rfb.send([5, 0, 0, 73, 0, 81]);
    await sleep(250);
    expect(await cursor()).toMatchObject({ x: 100, y: 100 });

    tookOver = (await viewer('takeover')).controlling;
    expect(tookOver).toBe(true);
    expect((await move()).body.error.reason).toBe('stale_lease');
    rfb.send([5, 0, 0, 73, 0, 81]);
    await waitFor(async () => (await cursor()).x === 73);
    expect((await viewer('return')).controlling).toBe(false);
    tookOver = false;
    expect((await a.call('acquire_computer')).lease_id).not.toBe(lease_id);
  } finally {
    rfb.ws?.close();
    await Promise.all([a.close(), tookOver && viewer('return')]);
  }
});
