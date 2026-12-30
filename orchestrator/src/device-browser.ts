import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { registerOidc } from './device-oidc.ts';
import { DeviceError } from './device-store.ts';
import type { DeviceHub } from './device-hub.ts';
import type { Requester } from './providers/types.ts';

const assets = ['/devices.js', '/devices.css'];
const routes = ['/', '/auth/oidc', '/auth/callback', ...assets, '/auth/session', '/auth/logout', '/devices/pair'];
export const isBrowserRoute = (route?: string) => !!route && routes.includes(route);
const key = () => randomBytes(32).toString('base64url');
export const sessionId = (req: FastifyRequest) => /(?:^|;\s*)oz_session=([\w-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
const headers = {
  'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff', vary: 'Cookie',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function browserRoutes(app: FastifyInstance, hub: DeviceHub, origin: string, requester: (req: FastifyRequest) => Requester | null, env: NodeJS.ProcessEnv) {
  const attrs = '; HttpOnly; SameSite=Lax; Path=/' + (origin.startsWith('https:') ? '; Secure' : '');
  const session = async (req: FastifyRequest) => {
    const id = sessionId(req);
    return (id && await hub.store.getSession<{ user: string }>('session:' + id)) || null;
  };
  async function login(reply: FastifyReply, user: string, expiresAt = Infinity) {
    const id = key(), until = Math.min(Date.now() + 8 * 3600_000, expiresAt);
    await hub.store.putSession('session:' + id, { user }, until);
    reply.header('set-cookie', 'oz_session=' + id + attrs + '; Expires=' + new Date(until).toUTCString());
  }
  const oidc = registerOidc(app, hub.store, origin, login, env);
  const sameOrigin = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.headers(headers);
    if (req.headers.origin !== origin) throw new DeviceError('forbidden', 'Open the configured Orchestrator address.', 403);
  };
  const post = { bodyLimit: 1024, logLevel: 'silent' as const, onRequest: sameOrigin };
  app.post('/api/v1/devices/browser', async (req, reply) => {
    const grant = key();
    await hub.store.putSession('grant:' + grant, { user: requester(req)!.id }, Date.now() + 60_000);
    reply.headers(headers);
    return { url: origin + '/#login=' + grant };
  });
  app.post('/auth/session', post, async (req, reply) => {
    const { grant } = z.strictObject({ grant: z.string().regex(/^[\w-]{43}$/) }).parse(req.body);
    const data = await hub.store.getSession<{ user: string }>('grant:' + grant, true);
    if (!data) throw new DeviceError('unauthenticated', 'Request a new sign-in link.', 401);
    await login(reply, data.user);
    return reply.code(204).send();
  });
  app.post('/auth/logout', post, async (req, reply) => {
    const id = sessionId(req);
    if (id) await hub.store.deleteSession('session:' + id);
    return reply.header('set-cookie', 'oz_session=' + attrs + '; Max-Age=0').code(204).send();
  });
  app.post('/devices/pair', post, async req => {
    const identity = await session(req);
    if (!identity) throw new DeviceError('unauthenticated', 'Sign in again.', 401);
    const { token } = await hub.store.issueEnrollment(identity.user);
    return { link: origin + '/pair/' + token };
  });
  for (const path of assets) {
    const body = readFileSync(new URL('./static' + path, import.meta.url));
    app.get(path, async (_, reply) => reply.headers(headers).type(path.endsWith('.js') ? 'text/javascript' : 'text/css').send(body));
  }
  app.get('/', async (req, reply) => {
    const identity = await session(req);
    const devices = identity ? (await hub.list(identity.user)).filter(d => !d.revoked) : [];
    const list = devices.map(d => {
      const status = d.online ? 'Online' : 'Offline';
      const desktop = d.online && d.status?.viewer && d.status.shared_assets?.includes('desktop');
      const link = desktop ? `<a href="/devices/${encodeURIComponent(d.device_id)}/desktop">Open desktop</a>` : '';
      return `<li><div><b>${escape(d.name)}</b><small>${status}</small></div>${link}</li>`;
    }).join('');
    return reply.headers(headers).type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Computers · Ozwell</title><link rel="stylesheet" href="/devices.css"><script defer src="/devices.js"></script></head>
<body><main><header><strong>Ozwell</strong>${identity ? '<button id="logout">Sign out</button>' : ''}</header>
<h1>Computers</h1><p role="alert" id="error"></p>${identity ? `
<ul>${list || '<li>No computers paired yet.</li>'}</ul>
<button id="pair">Add computer</button>
<section hidden><h2>Pair a computer</h2><p>On the computer you want to share, run <code>npx ozwell neb</code> and paste this private link at the pairing prompt. It works once and expires in five minutes.</p>
<input readonly aria-label="Pairing link"><p>Refresh this page after pairing.</p></section>` :
oidc ? '<a href="/auth/oidc">Sign in</a>' : '<p>Use a one-time link from <code>ozwell devices login</code> to sign in.</p>'}</main></body></html>`);
  });
  return session;
}
