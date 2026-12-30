/**
 * Exercise cookies and agent-directed tabs against the real Chromium in the container.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { URL_, auth, api, exec, waitFor } from './helpers.js';

const PORT = 18765;
const SITE = `http://127.0.0.1:${PORT}`;
const LOG = '/tmp/oz-cookie-site.log';
const SCRIPT = '/tmp/oz-cookie-site.js';
// Anchored: matches the server's command line, not the shell running pkill.
const KILL_SITE = `pkill -f '^node ${SCRIPT}'`;

// A site that records the Cookie header of each page request and sets a cookie of its own.
const site = `require('http').createServer((q, r) => {
  if (q.url.startsWith('/page')) require('fs').appendFileSync('${LOG}', q.url + ' ' + (q.headers.cookie || '') + '\\n');
  r.setHeader('set-cookie', 'site_set=from-site; Path=/');
  if (q.url.startsWith('/tab-')) {
    r.setHeader('Content-Type', 'text/html');
    return r.end('<input><button onclick="document.querySelector(&quot;p&quot;).textContent = document.querySelector(&quot;input&quot;).value">Save</button><p></p>' +
      '<input type="number" value="5"><button id="num" onclick="document.querySelector(&quot;p&quot;).textContent = this.previousElementSibling.value">Copy</button>');
  }
  r.end('ok');
}).listen(${PORT}, '127.0.0.1')`;

const stopChromium = () => exec('pkill -x chromium; for i in $(seq 100); do pgrep -x chromium >/dev/null || exit 0; sleep 0.1; done; pkill -KILL -x chromium');
// Chromium restores the previous session's tabs, so each run uses its own page paths.
const RUN = Date.now().toString(36);
const open = (path: string) => api('POST', '/api/v1/apps/launch', { command: 'chromium', args: [SITE + path + `?${RUN}`] });
/** The Cookie header Chromium sent for a page. */
const sentFor = (path: string) => waitFor(async () => {
  const key = `${path}?${RUN} `;
  const line = (await exec(`cat ${LOG} 2>/dev/null`)).stdout.split('\n').find((l) => l.startsWith(key));
  return line === undefined ? null : { cookie: line.slice(key.length) };
}, 20000).then((r) => r.cookie);

let client: Client;
let transport: StreamableHTTPClientTransport;
async function tool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r: any = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name} failed: ${r.content?.[0]?.text}`);
  return JSON.parse(r.content[0].text);
}

beforeAll(async () => {
  await stopChromium();
  await exec(`rm -f ${LOG}; ${KILL_SITE}; cat > ${SCRIPT} <<'EOF'\n${site}\nEOF\n(node ${SCRIPT} >/dev/null 2>&1 &)`);
  await waitFor(async () => (await exec(`curl -so /dev/null -w '%{http_code}' ${SITE}/`)).stdout === '200');
  client = new Client({ name: 'oz-browser-tools', version: '1.0.0' });
  transport = new StreamableHTTPClientTransport(new URL(URL_ + '/mcp'), { requestInit: { headers: auth } });
  await client.connect(transport);
});
afterAll(async () => {
  await api('DELETE', '/api/v1/browser/cookies?name=site_set&domain=127.0.0.1').catch(() => undefined);
  await stopChromium();
  await exec(`${KILL_SITE}; rm -f ${LOG} ${SCRIPT}`);
  await transport?.terminateSession().catch(() => undefined);
  await client?.close();
});

describe('browser cookies', () => {
  it('fail clearly without Chromium, and wait for one that is starting', async () => {
    const r = await api('GET', '/api/v1/browser/cookies');
    expect(r.status).toBe(404);
    expect(r.body.error.reason).toBe('target_unavailable');
    expect((await api('GET', '/api/v1/capabilities')).body.features.browser.available).toBe(false);
    await api('POST', '/api/v1/apps/launch', { command: 'chromium', args: ['about:blank'] });
    const listed = await api('GET', '/api/v1/browser/cookies?domain=127.0.0.1');
    expect(listed.status).toBe(200);
    expect(listed.body.cookies).toBeInstanceOf(Array);
    expect((await api('GET', '/api/v1/capabilities')).body.features.browser).toEqual({ available: true });
  });

  it('HTTP: a cookie set through the API is sent to the site, and the site\'s own cookie can be read back', async () => {
    const set = await api('PUT', '/api/v1/browser/cookies', { name: 'oz_rest', value: 'rest-secret', domain: '127.0.0.1', http_only: true });
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ name: 'oz_rest', value: 'rest-secret', domain: '127.0.0.1', host_only: true, path: '/', secure: false, http_only: true, same_site: 'unspecified', expires: null });
    await open('/page-rest-1');
    expect(await sentFor('/page-rest-1')).toContain('oz_rest=rest-secret');

    const sent = (await api('GET', `/api/v1/browser/cookies?url=${encodeURIComponent(SITE + '/')}`)).body.cookies;
    expect(sent.map((c: any) => `${c.name}=${c.value}`)).toEqual(expect.arrayContaining(['oz_rest=rest-secret', 'site_set=from-site']));

    const del = await api('DELETE', '/api/v1/browser/cookies?name=oz_rest&domain=127.0.0.1');
    expect(del.status).toBe(200);
    expect(del.body.deleted.map((c: any) => c.value)).toEqual(['rest-secret']);
    await open('/page-rest-2');
    expect(await sentFor('/page-rest-2')).not.toContain('oz_rest');
  });

  it('MCP: set_cookie, get_cookies and delete_cookie', async () => {
    const c = await tool('set_cookie', { name: 'oz_mcp', value: 'mcp-secret', domain: '127.0.0.1', path: '/page-mcp' });
    expect(c).toMatchObject({ name: 'oz_mcp', value: 'mcp-secret', domain: '127.0.0.1', path: '/page-mcp' });
    await open('/page-mcp/1');
    expect(await sentFor('/page-mcp/1')).toContain('oz_mcp=mcp-secret');
    await open('/page-other');
    expect(await sentFor('/page-other')).not.toContain('oz_mcp');
    // A result passes straight back to set_cookie.
    const [got] = (await tool('get_cookies', { domain: '127.0.0.1', name: 'oz_mcp' })).cookies;
    expect(got).toEqual(c);
    expect(await tool('set_cookie', { ...got, value: 'mcp-renewed' })).toEqual({ ...got, value: 'mcp-renewed' });
    expect((await tool('delete_cookie', { name: 'oz_mcp', domain: '127.0.0.1' })).deleted.map((x: any) => x.value)).toEqual(['mcp-renewed']);
    expect((await tool('get_cookies', { name: 'oz_mcp' })).cookies).toEqual([]);
  });
});

it('addresses two agents’ background tabs independently while the user keeps the foreground', async () => {
  await open('/page-front');
  await sentFor('/page-front');
  const second = new Client({ name: 'Tester', version: '1' });
  const other = new StreamableHTTPClientTransport(new URL(URL_ + '/mcp'), { requestInit: { headers: auth } });
  await second.connect(other);
  const call = async (client: Client, action: string, args: Record<string, unknown> = {}, _meta?: Record<string, string>) => {
    const r: any = await client.callTool({ name: 'browser_tab', arguments: { action, ...args }, _meta });
    if (r.isError) throw new Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const list = async (): Promise<any[]> => (await call(client, 'list')).tabs;
  const loaded = (url: string) => waitFor(async () => (await list()).find(t => t.url === url && t.status === 'complete'));
  try {
    const front = await loaded(SITE + '/page-front?' + RUN);
    expect(front).toMatchObject({ agent: null, agent_id: null, mine: false });
    const [a, b] = await Promise.all([client, second].map(async (peer, i) => {
      const url = SITE + '/tab-' + i + '?' + RUN;
      const agent_id = 'worker-' + i;
      const { tab_id } = await call(peer, 'open', { url }, { agent_id, agent_name: 'Builder' });
      expect(await loaded(url)).toMatchObject({ tab_id, active: false, agent: 'Builder', agent_id, mine: false });
      await call(peer, 'fill', { tab_id, selector: 'input', value: 'result ' + i });
      await call(peer, 'click', { tab_id, selector: 'button' });
      expect(await call(peer, 'read', { tab_id, selector: 'p' })).toMatchObject({ text: 'result ' + i });
      // A refused fill leaves the field as it was.
      await expect(call(peer, 'fill', { tab_id, selector: 'input[type=number]', value: 'abc' })).rejects.toThrow(/does not accept/);
      await call(peer, 'click', { tab_id, selector: '#num' });
      expect(await call(peer, 'read', { tab_id, selector: 'p' })).toMatchObject({ text: '5' });
      return tab_id;
    }));
    expect(a).not.toBe(b);
    // A second command for a busy tab is refused rather than queued.
    const both = await Promise.allSettled([call(client, 'read', { tab_id: a }), call(second, 'read', { tab_id: a })]);
    expect(both.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(String((both.find(r => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/busy/);
    const { tabs } = await call(client, 'list', {}, { agent_id: 'worker-1', agent_name: 'Renamed' });
    expect(tabs).toContainEqual(expect.objectContaining({ tab_id: a, mine: false }));
    expect(tabs).toContainEqual(expect.objectContaining({ tab_id: b, mine: true }));
    // The other agent can work in a shared tab without changing its attribution.
    const next = SITE + '/tab-next?' + RUN;
    await call(client, 'navigate', { tab_id: b, url: next });
    expect(await loaded(next)).toMatchObject({ tab_id: b, agent: 'Builder', agent_id: 'worker-1', active: false });
    await call(client, 'close', { tab_id: a });
    await expect(call(client, 'read', { tab_id: a })).rejects.toThrow();
    await expect(call(client, 'read', { tab_id: 'stale' })).rejects.toThrow(/Stale tab_id/);
    await expect(call(client, 'click', { selector: 'button' })).rejects.toThrow(/tab_id/);
    await expect(call(client, 'open', { url: 'file:///tmp/ignored' })).rejects.toThrow(/HTTP/);
    await expect(call(client, 'close', { tab_id: front.tab_id })).rejects.toThrow(/selected/);
    expect((await list()).find(t => t.tab_id === front.tab_id)).toMatchObject({ active: true });
    await call(second, 'close', { tab_id: b });
  } finally {
    await other.terminateSession().catch(() => undefined);
    await second.close();
  }
});
