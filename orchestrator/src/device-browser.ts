import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { registerOidc } from './device-oidc.ts';
import { DeviceError } from './device-store.ts';
import type { DeviceHub } from './device-hub.ts';
import type { Requester } from './providers/types.ts';

const assets = ['/devices.js', '/devices.css'];
const routes = ['/', '/auth/login', '/auth/oidc', '/auth/callback', ...assets, '/auth/session', '/auth/logout', '/devices/pair'];
export const isBrowserRoute = (route?: string) => !!route && routes.includes(route);
const key = () => randomBytes(32).toString('base64url');
export const sessionId = (req: FastifyRequest) => /(?:^|;\s*)oz_session=([\w-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
const headers = {
  'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff', vary: 'Cookie',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function browserRoutes(app: FastifyInstance, hub: DeviceHub, origin: string, requester: (req: FastifyRequest) => Requester | null, env: NodeJS.ProcessEnv,
  bundled: boolean, installers: { route: string; label: string }[]) {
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
      const link = desktop ? `<a class="button" href="/devices/${encodeURIComponent(d.device_id)}/desktop">Open desktop</a>` : '';
      return `<li><div><b>${escape(d.name)}</b><small class="${d.online ? 'online' : ''}">${status}</small></div>${link}</li>`;
    }).join('');
    const guides = 'https://github.com/mieweb/ozwell/blob/0d17cfbad84c/docs';
    const title = 'Ozwell Orchestrator';
    const login = oidc ? '<a class="button" href="/auth/login">Log in</a>' :
      '<p>Open a one-time sign-in link from <code>ozwell devices login</code>.</p>';
    const setup = bundled ? `
      <p>For remote desktop access, run this command in a terminal on the computer you want to share. You’ll need Node.js 24 or newer.</p>
      <pre id="command"></pre><button id="copy">Copy command</button> <span role="status" id="copied"></span>
      <details><summary>Use curl on macOS or Linux</summary><pre id="curl"></pre></details>
      ${installers.length ? `<details><summary>Standalone installers</summary>
        <p>These earlier versions support pairing and agent tools. Use the terminal command above for the browser desktop viewer.</p>
        <nav>${installers.map(i => `<a data-installer="${i.route}" download>${escape(i.label)}</a>`).join('')}</nav></details>` : ''}` :
      '<p>Run <code>npx ozwell neb</code> on the computer you want to share. Paste this private link at the pairing prompt.</p><input readonly aria-label="Pairing link">';
    return reply.headers(headers).type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="/devices.css"><script defer src="/devices.js"></script></head>
<body><main>
<header><strong><svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="#09695f"/><circle cx="16" cy="16" r="9" fill="none" stroke="white" stroke-width="3"/><circle cx="23" cy="10" r="4" fill="#81debc"/></svg>Ozwell</strong>
${identity ? '<button id="logout">Sign out</button>' : '<a href="#how">How it works</a>'}</header>
<p role="alert" id="error"></p>
${identity ? `<div class="bar"><h1 id="devices">Your computers</h1><button id="pair">Add computer</button></div>
<section hidden><h2>Pair a computer</h2><p>This invitation works once and expires in five minutes. Keep it private.</p>
${setup}<p>Choose what Neb can share, then <a href="/">refresh your computers</a>.</p></section>
<ul>${list || '<li>No computers paired yet.</li>'}</ul>` : `
<div class="welcome"><h1>${title}</h1>
<p class="intro">Connect your computers to Ozwell. Open a remote desktop in your browser or let agents work with the tools you choose to share.</p>
${login}</div>
<section id="how"><h2>How it works</h2>
<ol><li><b>Pair a computer</b><p>Log in and select Add computer to create a one-time invitation.</p></li>
<li><b>Choose what to share</b><p>Set up Neb on the computer and grant access to its desktop, shell or files.</p></li>
<li><b>Open your desktop</b><p>Keep Neb running. Select Open desktop, then Enable control when you want to use the mouse or keyboard.</p></li></ol></section>`}
<nav aria-label="Documentation"><a href="${guides}/neb.md">Neb setup guide</a><a href="${guides}/orchestrator.md">Orchestrator guide</a></nav>
</main></body></html>`);
  });
  return session;
}
