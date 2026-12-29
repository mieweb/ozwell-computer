import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, get, request } from 'node:http';
import { once } from 'node:events';
import { createServer as createSocketServer, type AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import { describe, expect, it, vi } from 'vitest';
import { BrowserNetwork, browserUrl, publicAddress } from '../../src/sessions/browser-network.js';
import { PrivateBrowser, reapBrowserProfiles } from '../../src/sessions/browser.js';
import { SessionRegistry } from '../../src/sessions/registry.js';

it('reaps only marked browser homes from a previous server process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browser-reaper-test-'));
  try {
    const live = await mkdtemp(join(root, 'ozwell-browser-' + process.pid + '-'));
    const dead = await mkdtemp(join(root, 'ozwell-browser-99999999-'));
    const other = await mkdtemp(join(root, 'ozwell-browser-99999999-'));
    for (const home of [live, dead]) await writeFile(join(home, '.owned-by-ozwell'), '');
    await reapBrowserProfiles(root);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(other)).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

describe('private browser egress', () => {
  it('accepts only web URLs without credentials and rejects non-public destinations', async () => {
    for (const url of ['file:///etc/passwd', 'javascript:void(0)', 'data:text/plain,hi', 'https://secret@site.test', 'broken'])
      expect(() => browserUrl(url)).toThrow(/HTTP or HTTPS/);
    for (const url of ['http://127.1', 'http://0x7f000001', 'http://[::1]', 'http://[::ffff:127.0.0.1]',
      'https://169.254.169.254', 'http://100.64.0.1', 'http://192.168.1.10', 'http://[fc00::1]']) {
      await expect(publicAddress(browserUrl(url).hostname)).rejects.toMatchObject({ reason: 'permission_denied' });
    }
    await expect(publicAddress('1.1.1.1')).resolves.toBe('1.1.1.1');
  });

  it('checks the destination of HTTPS CONNECT tunnels before relaying bytes', async () => {
    const fixture = createSocketServer((socket) => socket.pipe(socket));
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const port = (fixture.address() as AddressInfo).port;
    const network = new BrowserNetwork(async host => host === 'fixture.invalid' ? '127.0.0.1' : publicAddress(host));
    const proxy = await network.start();
    const tunnel = (host: string) => new Promise<string>((resolve, reject) => {
      const req = request(proxy, { method: 'CONNECT', path: host + ':' + port });
      req.on('error', reject);
      req.on('connect', (_, socket) => {
        socket.on('error', reject);
        socket.once('data', data => { resolve(data.toString()); socket.destroy(); });
        socket.write('test');
      });
      req.end();
    });
    try {
      await expect(tunnel('fixture.invalid')).resolves.toBe('test');
      await expect(tunnel('127.0.0.1')).rejects.toThrow();
    } finally {
      network.close();
      fixture.close();
    }
  });

  it('connects to the verified address while preserving the origin hostname', async () => {
    const fixture = createServer((req, res) => res.end(req.headers.host));
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const port = (fixture.address() as AddressInfo).port;
    const network = new BrowserNetwork(async host => host === 'fixture.invalid' ? '127.0.0.1' : publicAddress(host));
    const proxy = await network.start();
    const read = (host: string) => new Promise<string>((resolve, reject) => {
      get(proxy, { path: 'http://' + host + ':' + port + '/' }, (res) => {
        let result = '';
        res.on('data', (chunk) => { result += chunk; });
        res.on('end', () => resolve(result));
      }).on('error', reject);
    });
    try {
      await expect(read('fixture.invalid')).resolves.toBe('fixture.invalid:' + port);
      await expect(read('127.0.0.1')).rejects.toThrow();
    } finally {
      network.close();
      fixture.close();
    }
  });
});

it('retries a refused new_page with the same request ID once a tab is closed', async () => {
  const browser = new PrivateBrowser();
  const page = (id: string) => ({
    url: () => 'about:blank', evaluate: async () => '', close: async () => { pages.delete(id); },
  });
  const pages = new Map<string, ReturnType<typeof page>>();
  for (let n = 0; n < 8; n++) pages.set(String(n), page(String(n)));
  const newPage = vi.fn(async () => {
    const tab = page('replacement');
    pages.set('replacement', tab);
    return tab;
  });
  Object.assign(browser, { browser: { isConnected: () => true }, context: { newPage }, pages });
  const registry = new SessionRegistry(() => ({
    start: async () => {}, close: async () => {}, execute: args => browser.execute(args),
  }));
  try {
    const { session_id } = await registry.create('owner', 'browser', 'session');
    const open = () => registry.execute('owner', session_id, 'browser', { action: 'new_page' }, 'open');
    await expect(open()).rejects.toThrow(/Close a page/);
    expect(newPage).not.toHaveBeenCalled();
    await registry.execute('owner', session_id, 'browser', { action: 'close_page', page_id: '0' }, 'close');
    const results = await Promise.all([open(), open()]);
    expect(results.map(result => result.page_id)).toEqual(['replacement', 'replacement']);
    expect(await open()).toEqual(results[0]);
    expect(newPage).toHaveBeenCalledTimes(1);
  } finally { await registry.dispose(); }
});

it('closes a new tab if reading its title fails after navigation', async () => {
  const browser = new PrivateBrowser();
  const original = { url: () => 'about:blank', evaluate: async () => 'original' };
  const pages = new Map([['original', original]]);
  const tab = {
    ...original, goto: async () => {},
    evaluate: async () => { throw new Error('Execution context was destroyed'); },
    close: vi.fn(async () => { pages.delete('new'); }),
  };
  Object.assign(browser, {
    browser: { isConnected: () => true }, pages,
    context: { newPage: async () => { pages.set('new', tab); return tab; } },
  });
  await expect(browser.execute({ action: 'new_page', url: 'https://fixture.invalid/' }))
    .rejects.toMatchObject({ reason: 'target_unavailable' });
  expect(tab.close).toHaveBeenCalledOnce();
  expect(await browser.execute({ action: 'pages' })).toMatchObject({ pages: [{ page_id: 'original' }] });
});

it('times out passive previews without closing the browser or accumulating stalled requests', async () => {
  vi.useFakeTimers();
  const browser = new PrivateBrowser();
  const close = vi.fn(async () => {});
  let finish!: (value: string) => void;
  const stalled = new Promise<string>(resolve => { finish = resolve; });
  // A second page can disappear while the first page's title is still pending.
  const page = { url: () => 'about:blank', evaluate: () => stalled, screenshot: () => stalled };
  const pages = new Map([['id', page]]);
  pages.set('closing', { ...page, evaluate: async () => { throw new Error('Page closed'); } });
  Object.assign(browser, {
    browser: { isConnected: () => true, close },
    context: { cookies: async () => [], newPage: () => new Promise(() => {}) },
    pages,
  });
  try {
    const preview = (action: string) => browser.execute({ action, page_id: 'id' });
    const pending = ['pages', 'screenshot'].map(action =>
      expect(preview(action)).rejects.toMatchObject({ reason: 'target_unavailable' }));
    await vi.advanceTimersByTimeAsync(20_000);
    await Promise.all(pending);
    expect(close).not.toHaveBeenCalled();
    pages.delete('closing');
    const retry = expect(preview('pages')).rejects.toMatchObject({ reason: 'rate_limited' });
    await vi.advanceTimersByTimeAsync(20_000);
    await retry;
    expect(await browser.execute({ action: 'get_cookies' })).toEqual({ cookies: [] });
    finish('ready');
    await vi.advanceTimersByTimeAsync(0);
    expect(await preview('pages')).toMatchObject({ pages: [{ title: 'ready' }] });
    // Only a stuck worker action should close the session.
    const mutation = expect(browser.execute({ action: 'new_page' })).rejects.toMatchObject({ reason: 'target_unavailable' });
    await vi.advanceTimersByTimeAsync(20_000);
    await mutation;
    expect(close).toHaveBeenCalledOnce();
  } finally {
    finish('ready');
    vi.useRealTimers();
    await browser.close();
  }
});

it('bounds pending download reads without cancelling the transfer or closing Chromium', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browser-download-'));
  const path = join(root, 'large.txt');
  const browser = new PrivateBrowser();
  const close = vi.fn(async () => {});
  let finish!: (file: string) => void;
  const transfer = new Promise<string>(resolve => { finish = resolve; });
  const download = { suggestedFilename: () => 'large.txt', path: vi.fn(() => transfer) };
  Object.assign(browser, {
    browser: { isConnected: () => true, close }, context: { cookies: async () => [] },
    downloads: new Map([['file', { page_id: 'tab', download }]]),
  });
  const read = () => browser.execute({ action: 'download', download_id: 'file' });
  try {
    vi.useFakeTimers();
    const pending = expect(read()).rejects.toMatchObject({ reason: 'target_unavailable' });
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
    expect(close).not.toHaveBeenCalled();
    expect(await browser.execute({ action: 'get_cookies' })).toEqual({ cookies: [] });
    const second = read();
    await expect(read()).rejects.toMatchObject({ reason: 'rate_limited' });
    expect(download.path).toHaveBeenCalledTimes(2);
    await writeFile(path, 'done');
    finish(path);
    const expected = { filename: 'large.txt', data: Buffer.from('done').toString('base64') };
    expect(await second).toEqual(expected);
    expect(await read()).toEqual(expected);
  } finally {
    vi.useRealTimers();
    finish(path);
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

// A clean checkout can run the unit suite before pretest installs Playwright.
const installed = existsSync(chromium.executablePath()) || process.env.OZWELL_TEST_PRIVATE_BROWSER === '1';

it.skipIf(!installed)('two sandboxed browsers navigate concurrently with independent pages, storage, cookies and downloads', async () => {
  let arrivals = 0;
  let privateHits = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const fixture = createServer(async (req, res) => {
    if (req.url === '/private') privateHits++;
    if (req.url === '/barrier') {
      if (++arrivals === 2) release();
      await barrier;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1:' + port + '/private' });
      return res.end();
    }
    if (req.url === '/oversize') {
      res.setHeader('Content-Disposition', 'attachment; filename="too-large.bin"');
      return res.end(Buffer.alloc(16 * 1024 * 1024 + 1));
    }
    if (req.url === '/download') {
      res.setHeader('Content-Disposition', 'attachment; filename="same.txt"');
      return res.end(req.headers.cookie);
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<title>fixture</title><input><p></p><a href="/download">download</a>
      <a href="/oversize">oversize</a>
      <script>
        const input = document.querySelector('input');
        const out = document.querySelector('p');
        out.innerText = localStorage.getItem('same') || 'clean';
        input.oninput = () => localStorage.setItem('same', input.value);
      </script>`);
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const port = (fixture.address() as AddressInfo).port;
  const url = 'http://fixture.invalid:' + port;
  const makeBrowser = () => new PrivateBrowser(new BrowserNetwork(async host => {
    if (host !== 'fixture.invalid') throw new Error('Fixture only');
    return '127.0.0.1';
  }));
  const a = makeBrowser(), b = makeBrowser();
  let firstExits = 0, secondExits = 0;
  a.onExit = () => { firstExits++; };
  b.onExit = () => { secondExits++; };
  try {
    await Promise.all([a.start(), b.start()]);
    const [first, second] = await Promise.all([a, b].map(async (worker, i) => {
      const value = 'session-' + i;
      const { page_id } = await worker.execute({ action: 'navigate', url: url + '/barrier' });
      expect(await worker.execute({ action: 'text', selector: 'p' })).toMatchObject({ text: 'clean' });
      await worker.execute({ action: 'set_cookie', url, name: 'same', value });
      await worker.execute({ action: 'fill', selector: 'input', text: value });
      const other = await worker.execute({ action: 'new_page', url });
      await expect(worker.execute({ action: 'text' })).rejects.toMatchObject({ reason: 'invalid_request' });
      expect(await worker.execute({ action: 'text', page_id: other.page_id, selector: 'p' })).toMatchObject({ text: value });
      await worker.execute({ action: 'close_page', page_id: other.page_id });
      await worker.execute({ action: 'click', selector: 'a[href="/download"]' });
      const getDownload = async () => (await worker.execute({ action: 'downloads' })).downloads[0];
      await expect.poll(getDownload, { timeout: 3000 }).toMatchObject({ page_id, filename: 'same.txt' });
      const { download_id } = await getDownload();
      const file = await worker.execute({ action: 'download', download_id });
      expect(Buffer.from(file.data, 'base64').toString()).toBe('same=' + value);
      return { page_id, download_id };
    }));
    expect(arrivals).toBe(2);
    expect(first.page_id).not.toBe(second.page_id);
    await expect(a.execute({ action: 'screenshot', page_id: second.page_id })).rejects.toMatchObject({ reason: 'stale_handle' });
    await expect(b.execute({ action: 'download', download_id: first.download_id })).rejects.toMatchObject({ reason: 'stale_handle' });
    await expect(a.execute({ action: 'navigate', url: url + '/redirect' })).rejects.toMatchObject({ reason: 'target_unavailable' });
    expect(privateHits).toBe(0);
    await Promise.all([a.close(), a.close()]);
    expect(firstExits).toBe(1);
    expect(secondExits).toBe(0);
    await expect(a.execute({ action: 'pages' })).rejects.toMatchObject({ reason: 'stale_handle' });
    const shot = await b.execute({ action: 'screenshot' });
    expect(Buffer.from(shot.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
    expect((await b.execute({ action: 'get_cookies', url })).cookies[0].value).toBe('session-1');
    await b.execute({ action: 'delete_cookie', url, name: 'same' });
    expect(await b.execute({ action: 'get_cookies', url })).toEqual({ cookies: [] });
    // A quota breach ends that session and notifies the registry without a caller closing it.
    await b.execute({ action: 'click', selector: 'a[href="/oversize"]' }).catch((err) => {
      expect(err).toMatchObject({ reason: 'target_unavailable' });
    });
    await expect.poll(() => secondExits, { timeout: 5000 }).toBe(1);
    await expect(b.execute({ action: 'pages' })).rejects.toMatchObject({ reason: 'stale_handle' });
  } finally {
    release();
    await Promise.all([a.close(), b.close()]);
    fixture.close();
  }
}, 40_000);
