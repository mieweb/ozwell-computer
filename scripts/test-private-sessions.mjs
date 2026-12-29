// Opt-in native Linux smoke test. Run after npm run build as the service user,
// with systemd, passwordless sudo, Landlock and sandboxed Chromium available.
// No internet access or live desktop required. --shell-only omits Chromium.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { PrivateBrowser } from '../dist/sessions/browser.js';
import { BrowserNetwork } from '../dist/sessions/browser-network.js';
import { DesktopLease } from '../dist/sessions/lease.js';
import { SessionRegistry } from '../dist/sessions/registry.js';
import { PrivateShell } from '../dist/sessions/shell.js';

const desktop = new DesktopLease({ x: new EventEmitter() }, 90_000);
const sessions = new SessionRegistry((kind) => kind === 'shell' ? new PrivateShell()
  : new PrivateBrowser(new BrowserNetwork(async (host) => {
    assert.equal(host, 'fixture.test');
    return '127.0.0.1';
  })));
const arrived = new Map();
// Neither navigation can finish until both browsers have contacted the server.
const site = createServer((req, res) => {
  if (req.url !== '/a' && req.url !== '/b') return res.writeHead(404).end();
  arrived.set(req.url, res);
  if (arrived.size === 2) {
    for (const [path, response] of arrived) response.writeHead(200, { 'content-type': 'text/html' })
      .end(`<title>${path}</title><body>session ${path}</body>`);
  }
});

async function session(owner, type) {
  const { session_id } = await sessions.create(owner, type, 'open');
  return {
    id: session_id,
    run: (args) => sessions.execute(owner, session_id, type, args),
    close: () => sessions.close(owner, session_id),
  };
}

async function checkBrowsers() {
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const origin = 'http://fixture.test:' + site.address().port;
  const [a, b] = await Promise.all([session('browser-a', 'browser'), session('browser-b', 'browser')]);
  await Promise.all([a, b].map(async (browser, i) => {
    const label = i ? 'b' : 'a';
    const url = origin + '/' + label;
    await browser.run({ action: 'set_cookie', name: 'test', value: label, url });
    const page = await browser.run({ action: 'navigate', url });
    assert.equal(page.title, '/' + label);
    assert.deepEqual((await browser.run({ action: 'get_cookies', url })).cookies.map(c => c.value), [label]);
    assert.equal((await browser.run({ action: 'text', page_id: page.page_id })).text, 'session /' + label);
    const screenshot = await browser.run({ action: 'screenshot', page_id: page.page_id });
    assert.equal(screenshot.page_id, page.page_id);
    assert.equal(screenshot.mime_type, 'image/png');
  }));
  await a.close();
  assert.equal((await b.run({ action: 'text' })).text, 'session /b');
  await b.close();
}

try {
  const lease = desktop.acquire('driver');
  const pending = desktop.wait('queued', 90_000);
  pending.catch(() => {}); // Dispose also rejects outstanding waits on assertion failures.
  const [a, b] = await Promise.all([session('shell-a', 'shell'), session('shell-b', 'shell')]);
  const job = await a.run({
    action: 'run', env: { LABEL: 'first' }, wait_ms: 0,
    command: 'echo "$LABEL" > file; while ! test -e done; do sleep 0.05; done; cat file',
  });
  assert.equal(job.state, 'running');
  await assert.rejects(b.run({ action: 'output', job_id: job.job_id, cancel: true }), { reason: 'target_unavailable' });
  const second = await b.run({
    action: 'run', env: { LABEL: 'second' },
    command: `set -e
      test "$(id -u)" -ne 0
      test -z "$DISPLAY$DBUS_SESSION_BUS_ADDRESS$OZWELL_COMPUTER_TOKEN"
      if cat /etc/passwd 2>/dev/null || sudo -n true 2>/dev/null; then exit 1; fi
      printf '%s' "$LABEL" > file
      cat file`,
  });
  assert.equal(second.exit_code, 0);
  assert.equal(second.stdout, 'second');
  const home = (await b.run({ action: 'run', command: 'printf %s "$HOME"' })).stdout;
  assert.match(home, /^\/run\/ozwell-shell-[a-f0-9-]+$/);
  assert.notEqual((await a.run({ action: 'run', command: 'cat ' + home + '/file' })).exit_code, 0);
  const uid = (await b.run({ action: 'run', command: 'id -u' })).stdout.trim();
  assert.match(uid, /^\d+$/);
  const reserve = () => spawnSync('/usr/bin/sudo', ['-n', '/usr/bin/flock', '-n',
    '/run/ozwell-uid-' + uid + '.lock', '/usr/bin/true']).status;
  assert.equal(reserve(), 1, 'numeric identity must remain exclusively reserved after exec');
  // Simulate a wedged supervisor. A plain stdin EOF cannot clean this up.
  execFileSync('/usr/bin/sudo', ['-n', '/usr/bin/systemctl', 'kill', '--kill-whom=main', '--signal=STOP',
    home.slice('/run/'.length) + '.service'], { stdio: 'pipe' });
  await b.close();
  assert.equal(existsSync(home), false);
  assert.equal(reserve(), 0, 'numeric identity should be free after teardown');
  const term = await a.run({ action: 'run', command: 'sh -i', pty: true });
  await a.run({ action: 'input', job_id: term.job_id, text: 'x=private\n' });
  await a.run({ action: 'input', job_id: term.job_id, text: 'echo "pty-$x"\nexit\n' });
  assert.match((await a.run({ action: 'output', job_id: term.job_id })).stdout, /pty-private/);
  const stubborn = await a.run({ action: 'run', command: 'trap "" HUP; echo $$; exec sleep 60', pty: true, wait_ms: 250 });
  const pid = stubborn.stdout.trim();
  assert.match(pid, /^\d+$/);
  await a.run({ action: 'output', job_id: stubborn.job_id, cancel: true });
  const gone = await a.run({ action: 'run', command:
    'for i in $(seq 1 20); do kill -0 ' + pid + ' 2>/dev/null || exit 0; sleep 0.05; done; exit 1' });
  assert.equal(gone.exit_code, 0, 'cancelled PTY left a detached command behind');
  if (!process.argv.includes('--shell-only')) await checkBrowsers();
  assert.equal(desktop.status().waiting, 1);
  assert.equal((await a.run({ action: 'output', job_id: job.job_id, wait_ms: 0 })).state, 'running');
  desktop.renew('driver', lease.lease_id);
  desktop.release('driver', lease.lease_id);
  assert.equal((await pending).driver, 'queued');
  await a.run({ action: 'write_file', path: 'done', content: '' });
  assert.equal((await a.run({ action: 'output', job_id: job.job_id })).stdout, 'first\n');
  console.log('Concurrent session checks passed.');
} finally {
  desktop.dispose();
  await sessions.dispose();
  site.close();
  site.closeAllConnections();
}
