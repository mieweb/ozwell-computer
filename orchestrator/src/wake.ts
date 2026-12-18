// GET /wake on the internal listener: Caddy's forward_auth check for every viewer request
// (deploy/caddy/Caddyfile, :8092). It checks the computer's token, restores it if needed, and
// answers 200 with its address in X-Ozwell-Upstream, which Caddy proxies to; any other answer
// goes back to the browser. The orchestrator never carries viewer traffic.
import { createHash, createHmac } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IdleController } from './lifecycle.ts';
import type { Computer } from './providers/types.ts';
import { InstanceError } from './instance-client.ts';
import { tokenOk } from './server.ts';

export interface WakeOptions {
  lifecycle: IdleController;
  /** The viewers' origin, with {id} as one complete DNS label: https://{id}.computers.example.com */
  publicUrl: string;
}

const matches = (expected: string, given: unknown) => tokenOk(expected, typeof given === 'string' ? given : undefined);
/**
 * GETs that never wake a computer: probes, log/trace pulls, and event streams. Only
 * interaction wakes it: an idle tab's stream reconnecting must not (the guest doesn't count
 * an open stream as keeping it awake either), so it gets 503 while the computer sleeps.
 */
const PASSIVE = new Set(['/health', '/api/v1/metrics', '/api/v1/lifecycle', '/api/v1/update', '/api/v1/logs/entries', '/api/v1/traces', '/api/v1/events', '/mcp']);
const passive = (method: string, path: string) => (['GET', 'HEAD'].includes(method) &&
  (PASSIVE.has(path) || /^\/api\/v1\/exec\/jobs\/[^/]+\/stream$/.test(path))) || (method === 'DELETE' && path === '/mcp');
const PAGE = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; form-action 'self'; base-uri 'none'" };

/** The id in a viewer host name, or null. Throws at startup for a template it can't use. */
export function viewerHost(publicUrl: string): (host: string) => string | null {
  const u = new URL(publicUrl.replace('{id}', 'ozwell-placeholder'));
  const labels = u.hostname.split('.');
  // Checked on the raw text too: URL() drops an empty trailing ? or #, which viewer_url would keep.
  if (publicUrl.split('{id}').length !== 2 || /[?#@]/.test(publicUrl) || !['http:', 'https:'].includes(u.protocol) || u.pathname !== '/' || u.search || u.hash || u.username || u.password || labels.filter((l) => l === 'ozwell-placeholder').length !== 1) {
    throw new Error('the computers\' public URL must be an http(s) origin with {id} as one complete DNS label');
  }
  const at = labels.indexOf('ozwell-placeholder');
  return (host) => {
    const got = host.toLowerCase().replace(/:\d+$/, '').split('.');
    if (got.length !== labels.length || got.some((l, i) => i !== at && l !== labels[i])) return null;
    return /^[a-z0-9][a-z0-9-]{0,62}$/.test(got[at]) ? got[at] : null;
  };
}

function cookie(header: string | undefined, name: string): string | undefined {
  // The guest uses the last value when cookies with different paths share a name.
  for (const part of (header?.split(';') ?? []).reverse()) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(i + 1).trim().replace(/^"(.*)"$/, '$1')); } catch { return undefined; }
  }
}

/** The same credentials the guest accepts (src/auth/plugin.ts), including signed /files/ URLs. */
function authorized(c: Computer, req: FastifyRequest, method: string, url: URL): boolean {
  if (!c.token) return false;
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization?.trim() ?? '')?.[1].trim();
  if ([url.searchParams.get('token'), bearer, req.headers['x-auth-token'], cookie(req.headers.cookie, 'ozwell_computer_token')]
    .some((given) => matches(c.token!, given))) return true;
  // HEAD uses a GET signature; PUT has its own.
  if (!['GET', 'HEAD', 'PUT'].includes(method) || !url.pathname.startsWith('/files/')) return false;
  let path: string;
  try { path = '/' + url.pathname.slice('/files/'.length).split('/').map(decodeURIComponent).join('/'); } catch { return false; }
  const exp = Number(url.searchParams.get('exp'));
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const key = createHash('sha256').update('ozwell-computer:files:').update(c.token).digest();
  const sig = createHmac('sha256', key).update(`${method === 'PUT' ? 'PUT' : 'GET'}\n${path}\n${exp}`).digest('base64url');
  return matches(sig, url.searchParams.get('sig'));
}

/** Caddy dials host:port; only plain-HTTP internal URLs can be proxied this way. */
function upstream(c: Computer): string | null {
  try {
    const u = new URL(c.internalUrl ?? '');
    return u.protocol === 'http:' && !u.username && u.pathname === '/' ? u.host : null;
  } catch { return null; }
}

export function wakeRoutes(app: FastifyInstance, opts: WakeOptions) {
  const idFor = viewerHost(opts.publicUrl);
  const { lifecycle } = opts;
  const text = (reply: FastifyReply, code: number, message: string) =>
    reply.code(code).header('cache-control', 'no-store').type('text/plain; charset=utf-8').send(message);

  // Polled for every viewer request (each asset, each WebSocket): no request logs.
  app.get('/wake', { logLevel: 'warn', config: { otel: false } }, async (req, reply) => {
    const header = (name: string) => { const v = req.headers[name]; return typeof v === 'string' ? v : undefined; };
    // Caddy sets these, overwriting the client's; without them this isn't forward_auth.
    const method = header('x-forwarded-method'), uri = header('x-forwarded-uri');
    if (!method || !uri) return text(reply, 400, 'Bad request');
    let url: URL;
    try { url = new URL(uri, 'http://viewer'); } catch { return text(reply, 400, 'Bad request'); }
    // Host, not X-Forwarded-Host, which a client sets if Caddy ever gets trusted_proxies.
    const id = idFor(req.headers.host ?? '');
    let c = id ? await lifecycle.known(id).catch(() => undefined) : undefined;
    // A rejected token may be for a recreated id: look again (rate-limited) before refusing.
    if (c && !authorized(c, req, method, url)) c = await lifecycle.known(c.id, true).catch(() => undefined);
    // Unknown and unauthorized ids get the same answer: no way to probe which ids exist.
    if (!c || !authorized(c, req, method, url)) {
      if (method === 'GET' && ['/', '/index.html'].includes(url.pathname) && req.headers.accept?.includes('text/html')) {
        return reply.code(401).headers(PAGE).send('<!doctype html><meta name="viewport" content="width=device-width"><title>Computer login</title><h1>Computer login</h1><form action="/" method="get"><label>Access token <input type="password" name="token" required autocomplete="off"></label><button>Connect</button></form>');
      }
      return text(reply, 401, 'Missing or invalid computer token');
    }
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch { return text(reply, 400, 'Bad request'); }
    // Only the controller prepares and resumes a guest.
    if (/^\/api\/v1\/lifecycle\/(prepare|resume)(\/|$)/.test(path)) return text(reply, 403, 'Lifecycle controls are private');

    let target: Computer | undefined;
    if (passive(method, path)) {
      // A computer listed as asleep may have been woken elsewhere: look again (rate-limited).
      const now = c.stopped ? await lifecycle.known(c.id, true).catch(() => c) : c;
      target = lifecycle.awakeComputer(c.id, c) ?? (now && !now.stopped && now.token === c.token ? now : undefined);
      if (!target) return text(reply, 503, 'Computer is hibernated');
    } else {
      try {
        target = await lifecycle.wake(c.id, false, c);
      } catch (e) {
        const starting = e instanceof InstanceError && e.reason === 'computer_starting';
        if (starting && method === 'GET' && req.headers.accept?.includes('text/html')) {
          // A restore can take longer than one request may wait. Only page loads retry by
          // themselves: never replay a request body.
          return reply.code(503).headers({ ...PAGE, 'retry-after': '3', refresh: '3' })
            .send('<!doctype html><meta name="viewport" content="width=device-width"><title>Computer starting</title><p>Your computer is starting. Reconnecting shortly.</p>');
        }
        const reason = e instanceof InstanceError && e.reason === 'computer_stopped' ? 'Computer is stopped; start it with start_computer' : 'Computer unavailable';
        req.log.warn({ instance: c.id, err: (e as Error).message }, 'viewer wake failed');
        return text(reply, 503, reason);
      }
    }
    const to = upstream(target);
    if (!to) return text(reply, 502, 'Computer has no reachable address');
    return reply.code(200).header('x-ozwell-upstream', to).header('cache-control', 'no-store').send();
  });
}
