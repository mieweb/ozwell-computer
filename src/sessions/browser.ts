import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Download, type Page } from 'playwright-core';
import { ApiError } from '../errors.js';
import { BrowserNetwork, browserUrl } from './browser-network.js';

const VIEWPORT = { width: 1280, height: 720 };
const MAX_PAGES = 8;
const MAX_DOWNLOADS = 8;
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const MAX_TEXT = 64 * 1024;
const DEBIAN_CHROMIUM = '/usr/lib/chromium/chromium';

const browserRoot = () => process.env.OZWELL_BROWSER_TMPDIR || tmpdir();

// Chromium exits when the Playwright pipe closes. A killed server cannot run
// its normal cleanup, so reclaim only our marked directories from dead owners.
export async function reapBrowserProfiles(root = browserRoot()) {
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    const owner = /^ozwell-browser-([1-9][0-9]{0,8})-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || !owner) continue;
    try { process.kill(Number(owner[1]), 0); continue; }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
    const dir = join(root, entry.name);
    const marker = await lstat(join(dir, '.owned-by-ozwell')).catch(() => null);
    if (marker?.isFile() && marker.uid === process.getuid?.())
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

function stringArg(value: unknown, name: string, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value) || value.length > MAX_TEXT)
    throw new ApiError('invalid_request', 'Expected a bounded string for ' + name);
  return value;
}

interface SavedDownload {
  download: Download;
  page_id: string;
}

/** One disposable headless browser per session. Neither the desktop profile nor
 * the system clipboard participates, including when a site opens another tab. */
export class PrivateBrowser {
  onExit?: () => void;
  private browser?: Browser;
  private context?: BrowserContext;
  private home?: string;
  private pages = new Map<string, Page>();
  private downloads = new Map<string, SavedDownload>();
  private quotaTimer?: NodeJS.Timeout;
  private stopped = false;
  private closing?: Promise<void>;
  private mutating = false;
  private observers = 0;
  private checkingQuota = false;

  constructor(private readonly network = new BrowserNetwork()) {}

  async start() {
    if (this.home || this.stopped) throw new ApiError('stale_handle', 'Browser already started or closed.');
    try {
      const home = this.home = await mkdtemp(join(browserRoot(), 'ozwell-browser-' + process.pid + '-'));
      await writeFile(join(home, '.owned-by-ozwell'), '', { flag: 'wx', mode: 0o600 });
      const downloadsPath = join(home, 'downloads');
      await mkdir(downloadsPath, { mode: 0o700 });
      // Bypass the distribution's desktop launcher, which loads the shared
      // profile extension. The Playwright pipe needs no remote debugging port.
      // Give Playwright an explicit disposable profile so a server crash
      // cannot strand data in an unrelated, anonymous Playwright directory.
      this.context = await chromium.launchPersistentContext(join(home, 'profile'), {
        executablePath: existsSync(DEBIAN_CHROMIUM) ? DEBIAN_CHROMIUM : undefined,
        env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        headless: true, chromiumSandbox: true, downloadsPath, artifactsDir: home, timeout: 20_000,
        proxy: { server: await this.network.start(), bypass: '<-loopback>' },
        args: ['--disable-extensions', '--disable-quic', '--disable-background-networking',
          '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--renderer-process-limit=8',
          '--js-flags=--max-old-space-size=256', '--disk-cache-size=16777216'],
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
        viewport: VIEWPORT, acceptDownloads: true, serviceWorkers: 'block',
      });
      this.browser = this.context.browser()!;
      this.browser.once('disconnected', () => this.stop());
      this.context.setDefaultTimeout(10_000);
      this.context.on('page', (page) => this.register(page));
      for (const page of this.context.pages()) this.register(page);
      if (!this.pages.size) await this.context.newPage();
      if (this.stopped || !this.browser.isConnected()) throw new Error('Chromium disconnected');
      // Also check partial files. download.path() alone waits for completion.
      this.quotaTimer = setInterval(() => {
        if (this.downloads.size) void this.checkQuota(downloadsPath);
      }, 250).unref();
    } catch {
      await this.close();
      throw new ApiError('target_unavailable', 'Could not launch a sandboxed Chromium. Check installation and user namespace permissions.');
    }
  }

  private async checkQuota(path: string) {
    if (this.checkingQuota || this.stopped) return;
    this.checkingQuota = true;
    try {
      let bytes = 0;
      for (const name of await readdir(path)) {
        // Chromium renames partial files while the scan is in progress.
        const file = await stat(join(path, name)).catch((err) => {
          if (err.code !== 'ENOENT') throw err;
        });
        bytes += file?.size ?? 0;
        if (bytes > MAX_DOWNLOAD_BYTES) return this.stop();
      }
    } catch { this.stop(); }
    finally { this.checkingQuota = false; }
  }

  private register(page: Page) {
    if (this.stopped || this.pages.size >= MAX_PAGES) {
      void page.close().catch(() => {});
      return;
    }
    const page_id = randomUUID();
    this.pages.set(page_id, page);
    page.on('close', () => this.pages.delete(page_id));
    page.on('download', (download) => {
      if (this.stopped || this.downloads.size >= MAX_DOWNLOADS) {
        void download.cancel().then(() => download.delete()).catch(() => {});
        return;
      }
      this.downloads.set(randomUUID(), { page_id, download });
    });
  }

  private stop() {
    // Background shutdown has no waiting caller. onExit notifies the registry,
    // which keeps the slot and retries if the shared close promise rejects.
    void this.close().catch(() => {});
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const notify = !this.stopped;
    this.stopped = true;
    // Publish the promise before Chromium can emit a disconnect. A failed
    // attempt may be retried, but must never reopen the browser for commands.
    this.closing = Promise.resolve().then(() => this.dispose()).catch(() => {
      this.closing = undefined;
      throw new ApiError('internal', 'Private browser cleanup failed. Retry closing the session.');
    });
    if (notify) this.onExit?.();
    return this.closing;
  }

  private async dispose() {
    clearInterval(this.quotaTimer);
    this.network.close();
    await this.browser?.close();
    this.browser = undefined;
    this.context = undefined;
    this.pages.clear();
    this.downloads.clear();
    if (this.home) await rm(this.home, { recursive: true, force: true, maxRetries: 3 });
  }

  async execute(args: Record<string, unknown>): Promise<any> {
    if (this.stopped || !this.context || !this.browser?.isConnected())
      throw new ApiError('stale_handle', 'This private browser is unavailable.');
    // Playwright's download.path() waits for completion. A slow transfer, like
    // a viewer poll, must not claim the worker's turn or tear down Chromium.
    const observe = args.action === 'pages' || args.action === 'screenshot' || args.action === 'download';
    if (!observe && this.mutating) throw new ApiError('rate_limited', 'A browser action is already running in this session.');
    if (observe && this.observers >= 2) throw new ApiError('rate_limited', 'Too many browser reads in progress.');
    if (observe) this.observers++;
    else this.mutating = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        // A timed-out observation may still be pending in Playwright. Keep it
        // inside the read limit until the underlying operation settles.
        this.action(this.context, args).finally(() => { if (observe) this.observers--; }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (observe) return reject(new ApiError('target_unavailable', args.action === 'download'
              ? 'Download retrieval timed out. Retry with the same download ID.' : 'Browser preview timed out. Try again.'));
            reject(new ApiError('target_unavailable', 'Browser stopped responding. Create a new session.'));
            this.stop();
          }, 20_000);
        }),
      ]);
    } catch (err) {
      // Playwright error strings include submitted values, selectors and URLs.
      if (err instanceof ApiError) throw err;
      throw new ApiError('target_unavailable', 'Browser action failed. Check the public URL, page and selector.');
    } finally {
      clearTimeout(timer);
      if (!observe) this.mutating = false;
    }
  }

  private async describe(page_id: string, page: Page) {
    return { page_id, url: page.url().slice(0, 8192), title: await page.evaluate(() => document.title.slice(0, 512)) };
  }

  private async action(ctx: BrowserContext, a: Record<string, unknown>) {
    switch (a.action) {
      case 'pages': {
        // A disappearing page must not free a preview slot while title reads
        // on other pages are still pending.
        const titles = await Promise.allSettled([...this.pages].map(([id, p]) => this.describe(id, p)));
        return { pages: titles.map(title => {
          if (title.status === 'rejected') throw title.reason;
          return title.value;
        }) };
      }
      case 'downloads':
        return { downloads: [...this.downloads].map(([download_id, { page_id, download }]) =>
          ({ download_id, page_id, filename: download.suggestedFilename() })) };
      case 'download': {
        const file = this.downloads.get(stringArg(a.download_id, 'download_id'));
        if (!file) throw new ApiError('stale_handle', 'Unknown download in this session.');
        const path = await file.download.path();
        if ((await stat(path)).size > MAX_DOWNLOAD_BYTES) throw new ApiError('limit_exceeded', 'Download too large.');
        return { filename: file.download.suggestedFilename(), data: await readFile(path, 'base64') };
      }
      case 'get_cookies':
        return { cookies: await ctx.cookies(a.url === undefined ? undefined : browserUrl(a.url).href) };
      case 'set_cookie':
        await ctx.addCookies([{ url: browserUrl(a.url).href, name: stringArg(a.name, 'name'), value: stringArg(a.value, 'value', true) }]);
        return { ok: true };
      case 'delete_cookie': {
        const name = stringArg(a.name, 'name');
        for (const c of await ctx.cookies(browserUrl(a.url).href)) {
          if (c.name === name) await ctx.clearCookies({ name, domain: c.domain, path: c.path });
        }
        return { ok: true };
      }
    }

    let page_id = a.page_id;
    if (a.action === 'new_page') {
      if (this.pages.size >= MAX_PAGES) throw new ApiError('rate_limited', 'Close a page before opening another.');
      const url = a.url === undefined ? undefined : browserUrl(a.url);
      const p = await ctx.newPage();
      try {
        if (url) await p.goto(url.href, { waitUntil: 'domcontentloaded' });
        const id = [...this.pages].find(([, current]) => current === p)?.[0];
        if (!id) throw new ApiError('stale_handle', 'Browser page unavailable.');
        return await this.describe(id, p);
      } catch (e) { await p.close().catch(() => {}); throw e; }
    }
    if (page_id === undefined && this.pages.size === 1) page_id = this.pages.keys().next().value;
    if (typeof page_id !== 'string') throw new ApiError('invalid_request', 'Select a page_id from pages.');
    const page = this.pages.get(page_id);
    if (!page) throw new ApiError('stale_handle', 'Unknown page in this session.');
    const element = () => page.locator(stringArg(a.selector, 'selector'));
    switch (a.action) {
      case 'close_page': await page.close(); return { ok: true };
      case 'navigate':
        await page.goto(browserUrl(a.url).href, { waitUntil: 'domcontentloaded' });
        break;
      case 'click':
        if (a.selector !== undefined) await element().click();
        else if (typeof a.x === 'number' && typeof a.y === 'number' && a.x >= 0 && a.x < VIEWPORT.width && a.y >= 0 && a.y < VIEWPORT.height)
          await page.mouse.click(a.x, a.y);
        else throw new ApiError('invalid_request', 'Click requires a selector or viewport coordinates.');
        break;
      case 'fill': await element().fill(stringArg(a.text, 'text', true)); break;
      case 'press': {
        const key = stringArg(a.key, 'key');
        if (a.selector === undefined) await page.keyboard.press(key);
        else await element().press(key);
        break;
      }
      case 'text': {
        const target = a.selector === undefined ? page.locator('body') : element();
        const value = await target.evaluate((el, max) => (el as HTMLElement).innerText.slice(0, max + 1), MAX_TEXT);
        return { page_id, text: value.slice(0, MAX_TEXT), truncated: value.length > MAX_TEXT };
      }
      case 'screenshot': {
        const data = await page.screenshot({ type: 'png', timeout: 10_000 });
        return { page_id, mime_type: 'image/png', data: data.toString('base64'), ...VIEWPORT };
      }
      default: throw new ApiError('invalid_request', 'Unknown browser action.');
    }
    return this.describe(page_id, page);
  }
}
