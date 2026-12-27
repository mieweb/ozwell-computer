#!/usr/bin/env node
import pino from 'pino';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, openSync, writeSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { helpFor, loadConfig, sessionEnv, type Config } from './config.js';
import { fileURLToPath } from 'node:url';
import { resolveToken } from './auth/token.js';
import { redactUrl } from './auth/plugin.js';
import { Desktop } from './desktop.js';
import type { DesktopBackend, AccessibilityBackend } from './backend.js';
import { buildServer, VERSION } from './server.js';
import { A11y } from './a11y/atspi.js';
import { ptyAvailable } from './process/pty.js';
import { Updater } from './update.js';
import { ensureSettingsDaemon } from './theme.js';
import { BrowserBridge } from './browser/bridge.js';
import { browserSocketPath } from './browser/protocol.js';
import type { Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { DeviceConnector as Connector } from './device/connector.js';
import { EmergencyCircuit, emergencyPath, fireEmp, rearmEmp, EMP_EXIT, EMP_LATCHED_EXIT, EMP_MESSAGE, PLAQUE } from './neb/emergency.js';
import { hasAsset } from './neb/assets.js';
import { promptEnrollmentKey } from './neb/pairing.js';
import { configureSharing, loadSharing, defaultSharingFile } from './neb/sharing.js';
import { UnsharedDesktop } from './neb/unshared-desktop.js';

let product: 'ozwell-computer' | 'nebuchadnezzar' = 'ozwell-computer';

/**
 * Mirror of our output onto a terminal named by OZWELL_COMPUTER_CONSOLE. The container's
 * systemd unit sets it to /dev/console so that `docker logs` (with a TTY) shows this
 * service's output, and only that. Without a TTY the path doesn't exist and this is a no-op.
 */
const consoleFd: number | null = (() => {
  const path = process.env.OZWELL_COMPUTER_CONSOLE;
  if (!path) return null;
  try { return openSync(path, 'a'); } catch { return null; }
})();
function toConsole(text: string) {
  if (consoleFd === null) return;
  try { writeSync(consoleFd, text); } catch { /* console went away */ }
}

export function createLogger(level: string, name = product) {
  const opts = {
    level,
    base: { pid: process.pid, hostname: hostname(), daemon: name },
    redact: { paths: ['req.headers.authorization', 'req.headers["x-auth-token"]', 'req.headers.cookie'], censor: 'REDACTED' },
    serializers: {
      req: (req: any) => ({ method: req.method, url: redactUrl(req.url ?? ''), route: req.routeOptions?.url, remoteAddress: req.ip }),
    },
  };
  if (consoleFd === null) return pino(opts);
  return pino(opts, pino.multistream([
    { level: level as pino.Level, stream: pino.destination({ fd: 1, sync: true }) },
    { level: level as pino.Level, stream: { write: toConsole } },
  ]));
}

function displaySocket(display: string): string | null {
  const m = /^:(\d+)/.exec(display);
  return m ? `/tmp/.X11-unix/X${m[1]}` : null;
}

async function maybeSpawnXvfb(config: Config, log: pino.Logger): Promise<ChildProcess | null> {
  if (!config.spawnXvfb) return null;
  const sock = displaySocket(config.display);
  if (sock && existsSync(sock)) {
    log.info({ display: config.display }, 'display already running; not spawning Xvfb');
    return null;
  }
  const [w, h, d = '24'] = config.screen.split('x');
  const child = spawn('Xvfb', [config.display, '-screen', '0', `${w}x${h}x${d}`, '-nolisten', 'tcp', '+extension', 'RANDR', '+extension', 'DAMAGE'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (b: Buffer) => {
    stderr = (stderr + b.toString()).slice(-2000);
    log.debug({ xvfb: b.toString().trim() });
  });
  // Fail startup if Xvfb can't be executed, exits early, or never creates its socket.
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      child.off('exit', onExit);
      err ? reject(err) : resolve();
    };
    const onExit = (code: number | null, sig: string | null) =>
      finish(new Error(`Xvfb exited during startup (code ${code}${sig ? `, signal ${sig}` : ''})${stderr ? `: ${stderr.trim()}` : ''}`));
    child.once('error', (e: NodeJS.ErrnoException) =>
      finish(new Error(e.code === 'ENOENT' ? 'Xvfb not found in PATH; install it (e.g. apt install xvfb) or omit --spawn-xvfb' : `failed to start Xvfb: ${e.message}`)));
    child.once('exit', onExit);
    const poll = setInterval(() => { if (!sock || existsSync(sock)) finish(); }, 100);
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`Xvfb did not create ${sock} within 10s`));
    }, 10_000);
  });
  // We own this X server: if it dies later, the service is useless, so exit non-zero.
  child.once('exit', (code, sig) => {
    log.fatal({ code, sig }, 'spawned Xvfb exited; shutting down');
    process.exit(1);
  });
  log.info({ display: config.display, screen: config.screen }, 'spawned Xvfb');
  return child;
}

/**
 * Print a startup message to stderr and, when OZWELL_COMPUTER_CONSOLE names a writable
 * terminal (set by the container's systemd unit), there too, so `docker logs` shows it.
 */
function banner(text: string) {
  const msg = `\n${text}\n\n`;
  process.stderr.write(msg);
  toConsole(msg);
}

/** Open a URL in the user's default browser; failures are logged, never fatal. */
function openInBrowser(url: string, log: pino.Logger) {
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]]
      : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => log.warn({ err: e.message }, 'could not open a browser'));
    child.unref();
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'could not open a browser');
  }
}

/** tools/list over plain JSON-RPC against an MCP endpoint (auth disabled). */
async function listOwnMcpTools(url: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const rpc = async (body: object) => {
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await r.text();
    const json = text.trimStart().startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
    return { res: r, msg: json ? JSON.parse(json) : null };
  };
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'catalog', version: '1' } } });
  headers['mcp-session-id'] = init.res.headers.get('mcp-session-id') ?? '';
  await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  await fetch(url, { method: 'DELETE', headers }).catch(() => undefined);
  return (list.msg?.result?.tools ?? []).map((t: any) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
}

async function main(service: 'computer' | 'neb') {
  product = service === 'neb' ? 'nebuchadnezzar' : 'ozwell-computer';
  const argv = process.argv.slice(service === 'neb' && process.argv[2] === 'neb' ? 3 : 2);
  if (service === 'neb' && argv[0] === 'configure') {
    const { path, policy } = await configureSharing(argv.slice(1));
    process.stdout.write(`Neb sharing policy saved to ${path}\nShared assets: ${policy.assets.join(', ') || 'none'}\nRestart Neb to apply this policy.\n`);
    return;
  }
  let loaded;
  try {
    loaded = loadConfig(process.env, argv, service);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n\n${helpFor(service)}`);
    process.exit(2);
  }
  const { config, args } = loaded;
  if (args.help) { process.stdout.write(helpFor(service)); return; }
  if (args.version) { process.stdout.write(VERSION + '\n'); return; }
  if (service === 'computer' && (config.backend !== 'x11' || args.emp || args.rearm || config.sharingFile))
    throw new Error('ozwell-computer serves the X11 virtual desktop. Use neb for actual devices, sharing configuration and EMP control.');
  if (args.emp) {
    fireEmp(emergencyPath(config));
    process.stdout.write(`${EMP_MESSAGE}\nLatch: ${emergencyPath(config)}\n`);
    return;
  }
  if (args.rearm) {
    rearmEmp(emergencyPath(config));
    process.stdout.write('Neb EMP rearmed. Restart the daemon when the ship is ready.\n');
    return;
  }
  if (service === 'neb') {
    const sharingFile = config.sharingFile ?? defaultSharingFile();
    if (!args.printMcpTools && !existsSync(sharingFile)) {
      if (process.stdin.isTTY && process.stdout.isTTY) await configureSharing(['--sharing-file', sharingFile]);
      else if (args.pairing) throw new Error('Open this installer in a terminal to choose what to share, or save your choices with neb configure before pairing.');
    }
    const policy = await loadSharing(config.sharingFile);
    config.sharedAssets = [...policy.assets];
    config.fsRoot = policy.fs_root ?? config.fsRoot;
    config.exec = policy.assets.includes('shell') || policy.assets.includes('files');
    if (!hasAsset(config, 'desktop')) config.a11y = 'off';
  }
  // Before anything connects to the bus or spawns: children inherit process.env.
  Object.assign(process.env, sessionEnv(process.env));

  const offline = args.printMcpTools;
  const log = createLogger(offline ? 'silent' : config.logLevel);
  let app: FastifyInstance | undefined;
  let connector: Connector | null = null;
  const sockets = new Set<Socket>();
  const emergency = offline || service !== 'neb' ? undefined : new EmergencyCircuit(emergencyPath(config));
  if (emergency) {
    process.title = 'nebuchadnezzar';
    try {
      emergency.start(() => {
        log.fatal({ event: 'neb.emp', latch: emergency.path }, EMP_MESSAGE);
        // Do not await graceful shutdown: revoke admission, sever all transports
        // (including upgraded VNC/PTY sockets), then exit with pending work intact.
        connector?.sever();
        app?.server.close();
        for (const socket of sockets) socket.destroy();
        process.exit(EMP_EXIT);
      });
    } catch (error) {
      process.stderr.write(`nebuchadnezzar: ${(error as Error).message}\n`);
      process.exit(EMP_LATCHED_EXIT);
    }
    process.once('exit', () => emergency.close());
    banner(PLAQUE);
    log.info({ assets: config.sharedAssets, sharing_file: config.sharingFile ?? defaultSharingFile() }, 'owner-selected device assets');
  }
  let token: string | null = null;
  let tokenSource: 'config' | 'file' | 'generated' | null = null;
  if (!config.authDisabled && !offline) {
    const t = await resolveToken(config.token, config.tokenFile);
    token = t.token;
    tokenSource = t.source;
  }

  const xvfb = offline ? null : await maybeSpawnXvfb(config, log);
  // A fresh Xvfb has no XSETTINGS provider: serve the saved (xfconf) theme on it.
  if (xvfb) await ensureSettingsDaemon(config.display).catch((e) => log.warn({ err: (e as Error).message }, 'cannot serve the desktop theme'));
  let desktop: DesktopBackend;
  let a11y: AccessibilityBackend | null;
  if (service === 'neb' && !hasAsset(config, 'desktop')) {
    desktop = new UnsharedDesktop(config.backend);
    a11y = null;
  } else if (config.backend === 'macos') {
    const { MacDesktop } = await import('./macos/desktop.js');
    const { MacA11y } = await import('./macos/a11y.js');
    const native = new MacDesktop(log);
    desktop = native;
    a11y = config.a11y === 'off' ? null : new MacA11y(config.a11y, log, native);
  } else if (config.backend === 'windows') {
    const { WindowsDesktop } = await import('./windows/desktop.js');
    const { WindowsA11y } = await import('./windows/a11y.js');
    const native = new WindowsDesktop(log);
    desktop = native;
    a11y = config.a11y === 'off' ? null : new WindowsA11y(config.a11y, log, native);
  } else {
    const x11 = new Desktop(config.display, log);
    desktop = x11;
    a11y = config.a11y === 'off' ? null : new A11y(config.a11y, log, x11);
  }
  const updater = offline || service === 'neb' || config.backend !== 'x11' ? null
    : new Updater(config.updateUrl === 'off' ? null : config.updateUrl, log, (s) => desktop.bus.publish('update.status', s));
  // Firefox's extension connects here for the cookie API (exec-gated, like file access).
  const browser = offline || service === 'neb' || !config.exec || config.backend !== 'x11' ? null : new BrowserBridge(browserSocketPath(), log);
  const pty = hasAsset(config, 'shell') && await ptyAvailable();
  app = await buildServer({ config, desktop, token, version: VERSION, a11y, ptyAvailable: pty, updater, browser, log, emergency });
  app.server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  if (args.printMcpTools) {
    // The catalog the orchestrator proxies (orchestrator/ reads docs/mcp-tools.json).
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    process.stdout.write(JSON.stringify({ tools: await listOwnMcpTools(`http://127.0.0.1:${port}/mcp`) }, null, 2) + '\n');
    await app.close();
    return;
  }

  await desktop.start();
  void updater?.start();
  if (browser) await browser.listen().catch((e) => log.warn({ err: (e as Error).message, path: browser.path }, 'browser bridge unavailable: cannot listen'));
  await app.listen({ port: config.port, host: config.host });

  const { DeviceConnector } = await import('./device/connector.js');
  connector = config.orchestratorUrl ? new DeviceConnector({
    url: config.orchestratorUrl, enrollmentTokenFile: config.enrollmentTokenFile,
    promptEnrollmentKey: service === 'neb' ? promptEnrollmentKey : undefined,
    stateFile: config.connectorStateFile ?? join(dirname(config.tokenFile), 'device.json'),
    name: config.deviceName, app, ctx: { config, desktop, token, version: VERSION, a11y, ptyAvailable: pty, updater, browser, log, emergency },
  }) : null;
  if (connector) await connector.start(args.pairing?.key);

  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : config.port;
  const shownHost = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
  const base = (config.publicUrl ?? `http://${shownHost}:${port}`).replace(/\/+$/, '') + '/';
  let openUrl = base;
  if (config.authDisabled) {
    log.warn('AUTHENTICATION IS DISABLED: anyone who can reach this port controls the desktop');
    if (!['127.0.0.1', '::1', 'localhost'].includes(config.host))
      log.warn({ host: config.host }, 'listening on a non-loopback address with authentication disabled');
    log.info(`viewer: ${base}`);
  } else if (tokenSource !== 'config') {
    // The token was generated by us (now or on an earlier run), so it is fine to show it.
    // Configured tokens are never printed. Written to stderr, not the structured log.
    openUrl = `${base}?token=${encodeURIComponent(token!)}`;
    const how = tokenSource === 'generated' ? 'generated a token' : 'using the generated token';
    banner(`${product}: ${how} (stored in ${config.tokenFile})\n  open ${openUrl}`);
  } else {
    log.info(`viewer: ${base}?token=<OZWELL_COMPUTER_TOKEN>`);
  }
  if (config.open) openInBrowser(openUrl, log);

  let stopping = false;
  const stop = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ sig }, service === 'neb' ? 'Dream is gone from me — Nebuchadnezzar standing down.' : 'shutting down');
    const t = setTimeout(() => process.exit(1), 5000);
    t.unref();
    await connector?.stop();
    await app?.close().catch(() => undefined);
    updater?.stop();
    await browser?.close();
    await desktop.stop();
    await a11y?.close();
    xvfb?.removeAllListeners('exit');
    xvfb?.kill();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

process.on('uncaughtException', (e) => {
  toConsole(`${product}: uncaught exception: ${e?.stack ?? e}\n`);
  process.stderr.write(`${product}: uncaught exception: ${e?.stack ?? e}\n`);
  process.exit(1);
});

export async function runCli(service: 'computer' | 'neb' = 'computer') {
  try { await main(service); }
  catch (error) {
    toConsole(`${product}: ${(error as Error)?.message ?? error}\n`);
    process.stderr.write(`${product}: ${(error as Error)?.message ?? error}\n`);
    if (process.env.OZWELL_COMPUTER_LOG_LEVEL === 'debug' || process.env.NEB_LOG_LEVEL === 'debug') process.stderr.write(`${(error as Error)?.stack}\n`);
    process.exit(1);
  }
}

// The shared runner is imported by Neb's independent executable without starting
// the virtual computer. Resolve symlinks used by npm bins and /usr/bin installs.
if (process.argv[1]) {
  try { if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await runCli('computer'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
