// A Worker that runs one ozwell-computer in a Cloudflare Container.
//
// Every request goes to a single Durable Object, which starts the container on the first
// authenticated request and proxies HTTP and WebSockets (VNC, terminal, MCP) to port 8080.
// The server's own token auth still applies; the Worker only refuses to boot a stopped
// computer for requests that don't carry the token.

import { DurableObject } from 'cloudflare:workers';

interface Env {
  COMPUTER: DurableObjectNamespace<Computer>;
  OZWELL_COMPUTER_TOKEN?: string;
  INSTANCE_TYPE: string;
  IDLE_TIMEOUT_MINUTES: string;
  SCREEN: string;
}

type InstanceType = 'lite' | 'basic' | 'standard-1' | 'standard-2' | 'standard-3' | 'standard-4';

const PORT = 8080;
// systemd boots, then Xvfb and XFCE, then the server. /health answers 204 once the
// server has the display.
const READY_TIMEOUT_MS = 3 * 60 * 1000;
const COOKIE = 'ozwell_computer_token';

export class Computer extends DurableObject<Env> {
  private starting: Promise<void> | undefined;
  private ready = false;
  private watching = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    // A restarted Durable Object (after a deploy, say) loses the timeout and the monitor.
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(this.idleTimeoutMs()));
      this.watch();
    }
  }

  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container!;
    if (!this.ready) {
      if (!container.running) {
        if (new URL(request.url).pathname === '/health') return text(503, 'stopped\n');
        if (!(await hasToken(request, this.env.OZWELL_COMPUTER_TOKEN!)))
          return text(401, 'This computer is stopped. Open it with ?token=<token> to start it.\n');
      }
      this.starting ??= this.start(new URL(request.url).origin).finally(() => {
        this.starting = undefined;
      });
      try {
        await this.starting;
      } catch (err) {
        return text(503, `The computer did not start: ${err instanceof Error ? err.message : err}\n`, {
          'retry-after': '10',
        });
      }
    }

    // Forward once: a retry could repeat a POST.
    try {
      const response = await container.getTcpPort(PORT).fetch(toContainer(request));
      return response.webSocket ? bridge(response) : response;
    } catch {
      this.ready = false;
      return text(502, 'The computer is not responding.\n');
    }
  }

  private async start(origin: string): Promise<void> {
    const container = this.ctx.container!;
    if (!container.running) {
      container.start({
        image: container.images.computer,
        instance: this.env.INSTANCE_TYPE as InstanceType,
        // Firefox and the apps on the desktop need the Internet.
        enableInternet: true,
        // systemd (PID 1) copies its environment to /etc/environment, which the units read.
        env: {
          // Tell systemd and the server they're in a container, as under Docker.
          container: 'docker',
          OZWELL_COMPUTER_TOKEN: this.env.OZWELL_COMPUTER_TOKEN!,
          // getTcpPort() can't reach a server bound to loopback.
          OZWELL_COMPUTER_HOST: '0.0.0.0',
          OZWELL_COMPUTER_PUBLIC_URL: origin,
          OZWELL_COMPUTER_SCREEN: this.env.SCREEN,
          // The disk is fresh on every start, so an in-place upgrade wouldn't last.
          OZWELL_COMPUTER_UPDATE_URL: 'off',
        },
      });
      this.watch();
    }
    await container.setInactivityTimeout(this.idleTimeoutMs());

    const port = container.getTcpPort(PORT);
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!container.running) throw new Error('the container exited during startup');
      try {
        const res = await port.fetch('http://container/health', { signal: AbortSignal.timeout(2000) });
        await res.body?.cancel();
        if (res.status === 204) {
          this.ready = true;
          return;
        }
      } catch {
        // Not listening yet.
      }
      await scheduler.wait(1000);
    }
    throw new Error(`no answer from /health after ${READY_TIMEOUT_MS / 1000}s`);
  }

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.ctx.waitUntil(
      this.ctx
        .container!.monitor()
        .then(() => console.log('container exited'))
        .catch((err: unknown) => console.error('container failed:', err))
        .finally(() => {
          this.watching = false;
          this.ready = false;
        }),
    );
  }

  private idleTimeoutMs(): number {
    const minutes = Number(this.env.IDLE_TIMEOUT_MINUTES) || 15;
    return Math.min(minutes, 360) * 60 * 1000;
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    if (!env.OZWELL_COMPUTER_TOKEN)
      return text(500, 'Set the OZWELL_COMPUTER_TOKEN secret: npx wrangler secret put OZWELL_COMPUTER_TOKEN\n');
    return env.COMPUTER.getByName('default').fetch(request);
  },
} satisfies ExportedHandler<Env>;

/** The request as the server should see it: same path and query, original scheme and host as X-Forwarded-*. */
function toContainer(request: Request): Request {
  const url = new URL(request.url);
  // Keep the host in the string so a path like //example.com/ stays a path.
  const forwarded = new Request(`http://container${url.pathname}${url.search}`, request);
  forwarded.headers.delete('host');
  // The server marks its auth cookie Secure when the original request was HTTPS.
  forwarded.headers.set('x-forwarded-proto', url.protocol.slice(0, -1));
  forwarded.headers.set('x-forwarded-host', url.host);
  return forwarded;
}

/** Whether the request carries the token the way the server accepts it: query, Bearer, X-Auth-Token or cookie. */
async function hasToken(request: Request, token: string): Promise<boolean> {
  const candidates = [
    new URL(request.url).searchParams.get('token'),
    request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1],
    request.headers.get('x-auth-token'),
    cookie(request, COOKIE),
  ];
  const want = new TextEncoder().encode(token);
  for (const c of candidates) {
    if (!c) continue;
    const got = new TextEncoder().encode(c);
    if (got.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(got, want)) return true;
  }
  return false;
}

function cookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

/**
 * Terminate both ends of a WebSocket in the Durable Object and relay between them. A
 * WebSocket that only passes through doesn't count as activity, so an open VNC session
 * would otherwise be cut off when the inactivity timeout ends.
 */
function bridge(response: Response): Response {
  const upstream = response.webSocket!;
  const [client, server] = Object.values(new WebSocketPair());
  upstream.binaryType = 'arraybuffer';
  server.binaryType = 'arraybuffer';
  upstream.accept();
  server.accept();

  // A listener that throws drops the connection, so these never throw.
  const relay = (from: WebSocket, to: WebSocket) => {
    from.addEventListener('message', (event) => {
      try {
        to.send(event.data);
      } catch {
        from.close(1011, 'the other side closed');
      }
    });
    from.addEventListener('close', (event) => {
      // 1005 and 1006 report a missing or abnormal close and can't be sent.
      const code = event.code === 1005 || event.code === 1006 ? 1000 : event.code;
      try {
        to.close(code, event.reason);
      } catch {}
    });
  };
  relay(server, upstream);
  relay(upstream, server);

  // A browser closes a connection that asked for a subprotocol and got none.
  const headers = new Headers();
  const protocol = response.headers.get('sec-websocket-protocol');
  if (protocol) headers.set('sec-websocket-protocol', protocol);
  return new Response(null, { status: 101, webSocket: client, headers });
}

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
}
