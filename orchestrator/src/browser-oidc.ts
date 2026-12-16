import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import * as oidc from 'openid-client';
import { DeviceError, validateOidcIdentity } from './device-store.ts';

export interface BrowserOidcOptions {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  idTokenSignedResponseAlg?: string;
  tokenEndpointAuthMethod?: 'client_secret_basic' | 'client_secret_post' | 'none';
}

export interface BrowserOidcIdentity {
  issuer: string;
  subject: string;
  displayName: string;
}

type ReturnPath = '/' | '/downloads/neb.tgz';
type Flow = { state: string; nonce: string; verifier: string; returnTo: ReturnPath; expires: number };
type Session = BrowserOidcIdentity & { expires: number };
const flowCookie = '__Host-ozwell-oidc-flow';
const sessionCookie = '__Host-ozwell-session';
const flowSeconds = 600;
const sessionSeconds = 8 * 60 * 60;

function cookie(name: string, value: string, seconds: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
}

function readCookie(header: string | undefined, name: string): string | undefined {
  const prefix = name + '=';
  const values = header?.split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
  const value = values?.length === 1 ? values[0].slice(prefix.length) : '';
  return /^[\w-]{43}$/.test(value) ? value : undefined;
}

function active<T extends { expires: number }>(entries: Map<string, T>, key: string | undefined): T | undefined {
  if (!key) return;
  const entry = entries.get(key);
  if (entry && entry.expires > Date.now()) return entry;
  entries.delete(key);
}

function sweep<T extends { expires: number }>(entries: Map<string, T>, now: number): void {
  for (const [key, entry] of entries) if (entry.expires <= now) entries.delete(key);
}

function store<T>(entries: Map<string, T>, limit: number, entry: T): string {
  if (entries.size >= limit) throw new DeviceError('target_unavailable', 'Browser sign-in is at capacity. Try again later.', 503);
  const id = randomBytes(32).toString('base64url');
  entries.set(id, entry);
  return id;
}

function headers(reply: FastifyReply): void {
  reply.headers({
    'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
}

function displayClaim(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 &&
    value === value.trim() && !/[\p{Cc}\p{Bidi_Control}]/u.test(value);
}

export function createBrowserOidc(publicOrigin: string, options: BrowserOidcOptions) {
  const base = new URL(publicOrigin);
  const issuer = new URL(options.issuer);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/' ||
      issuer.protocol !== 'https:' || issuer.username || issuer.password || issuer.search || issuer.hash || issuer.pathname.includes('/.well-known/'))
    throw new Error('Browser OIDC requires a fixed HTTPS public origin and an HTTPS issuer identifier.');
  const method = options.tokenEndpointAuthMethod ?? (options.clientSecret ? 'client_secret_basic' : 'none');
  if (!options.clientId?.trim() || !['client_secret_basic', 'client_secret_post', 'none'].includes(method) ||
      (method === 'none' ? options.clientSecret !== undefined : !options.clientSecret))
    throw new Error('Browser OIDC requires a client ID and credentials matching its token endpoint authentication method.');

  const signingAlgorithm = options.idTokenSignedResponseAlg ?? 'RS256';
  if (!['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'Ed25519', 'EdDSA'].includes(signingAlgorithm))
    throw new Error('Browser OIDC requires a supported asymmetric ID token signing algorithm.');

  const callback = new URL('/auth/callback', base);
  const pending = new Map<string, Flow>();
  const sessions = new Map<string, Session>();
  let discovered: Promise<oidc.Configuration> | undefined;
  function configuration(): Promise<oidc.Configuration> {
    if (discovered) return discovered;
    const authenticate = method === 'none' ? oidc.None() : method === 'client_secret_post'
      ? oidc.ClientSecretPost(options.clientSecret) : oidc.ClientSecretBasic(options.clientSecret);
    const metadata = { token_endpoint_auth_method: method, id_token_signed_response_alg: signingAlgorithm };
    discovered = oidc.discovery(issuer, options.clientId, metadata, authenticate, {
      execute: [oidc.enableNonRepudiationChecks], timeout: 10,
    }).then(config => {
      if (config.serverMetadata().issuer !== options.issuer) throw new Error('issuer mismatch');
      return config;
    }).catch(() => {
      discovered = undefined;
      throw new DeviceError('target_unavailable', 'Unable to discover the configured sign-in provider.', 503);
    });
    return discovered;
  }

  const failed = () => new DeviceError('unauthenticated', 'Sign-in could not be verified. Start a new sign-in.', 401);
  return {
    loginPath(returnTo: ReturnPath): string {
      return returnTo === '/downloads/neb.tgz' ? '/auth/login?returnTo=%2Fdownloads%2Fneb.tgz' : '/auth/login';
    },
    session(cookieHeader: string | undefined): BrowserOidcIdentity | null {
      const found = active(sessions, readCookie(cookieHeader, sessionCookie));
      return found ? { issuer: found.issuer, subject: found.subject, displayName: found.displayName } : null;
    },
    register(app: FastifyInstance): void {
      // Suppress request/response access logs for front-channel codes and state.
      app.get('/auth/login', { exposeHeadRoute: false, logLevel: 'silent' }, async (req, reply) => {
        headers(reply);
        const config = await configuration();
        const query = req.query as { returnTo?: string };
        const flow: Flow = {
          state: oidc.randomState(), nonce: oidc.randomNonce(), verifier: oidc.randomPKCECodeVerifier(),
          returnTo: query.returnTo === '/downloads/neb.tgz' ? query.returnTo : '/', expires: Date.now() + flowSeconds * 1000,
        };
        const params = {
          response_type: 'code', redirect_uri: callback.href,
          scope: config.serverMetadata().scopes_supported?.includes('profile') === false ? 'openid' : 'openid profile',
          code_challenge_method: 'S256', code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier),
          state: flow.state, nonce: flow.nonce,
        };
        const authorization = oidc.buildAuthorizationUrl(config, params);
        const previous = readCookie(req.headers.cookie, flowCookie);
        if (previous) pending.delete(previous);
        const id = store(pending, 4096, flow);
        return reply.header('set-cookie', cookie(flowCookie, id, flowSeconds)).redirect(authorization.href, 303);
      });

      app.get('/auth/callback', { exposeHeadRoute: false, logLevel: 'silent' }, async (req, reply) => {
        headers(reply);
        // Use only the query from the request. Host and proxy headers cannot select the redirect URI.
        const current = new URL(callback);
        const query = req.url.indexOf('?');
        if (query >= 0) current.search = req.url.slice(query + 1);
        const id = readCookie(req.headers.cookie, flowCookie);
        const flow = active(pending, id);
        if (!id || !flow || current.searchParams.getAll('state').length !== 1 || current.searchParams.get('state') !== flow.state)
          throw failed();
        pending.delete(id); // consume before the first await, including failed exchanges and provider cancellations
        reply.header('set-cookie', cookie(flowCookie, '', 0));
        const config = await configuration();
        let claims: oidc.IDToken | undefined;
        try {
          const tokens = await oidc.authorizationCodeGrant(config, current, {
            expectedState: flow.state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier, idTokenExpected: true,
          });
          claims = tokens.claims();
          if (!claims || claims.iss !== options.issuer || (claims.azp !== undefined && claims.azp !== options.clientId)) throw failed();
          validateOidcIdentity(claims.iss, claims.sub);
        } catch {
          // Provider errors may include tokens, authorization codes or personal claims.
          throw failed();
        }
        const now = Date.now();
        const lifetime = Math.min(sessionSeconds, Math.floor(claims.exp - now / 1000));
        if (!(lifetime > 0)) throw failed();
        const previous = readCookie(req.headers.cookie, sessionCookie);
        if (previous) sessions.delete(previous);
        const session = store(sessions, 8192, {
          issuer: claims.iss, subject: claims.sub,
          displayName: [claims.preferred_username, claims.name].find(displayClaim) ?? claims.sub,
          expires: now + lifetime * 1000,
        });
        // Fastify appends Set-Cookie fields, preserving the expired flow cookie.
        return reply.header('set-cookie', cookie(sessionCookie, session, lifetime)).redirect(flow.returnTo, 303);
      });

      app.post('/auth/logout', { logLevel: 'silent' }, async (req, reply) => {
        headers(reply);
        if (req.headers.origin !== base.origin) throw new DeviceError('forbidden', 'Sign out from this Orchestrator.', 403);
        const id = readCookie(req.headers.cookie, sessionCookie);
        if (id) sessions.delete(id);
        const flow = readCookie(req.headers.cookie, flowCookie);
        if (flow) pending.delete(flow);
        return reply.header('set-cookie', [cookie(sessionCookie, '', 0), cookie(flowCookie, '', 0)])
          .type('text/html; charset=utf-8')
          .send('<!doctype html><html lang="en"><title>Signed out</title><p>You are signed out of Orchestrator.</p><a href="/auth/login">Sign in</a></html>');
      });
      const cleanup = setInterval(() => {
        const now = Date.now();
        sweep(pending, now);
        sweep(sessions, now);
      }, 60_000).unref();
      app.addHook('onClose', async () => { clearInterval(cleanup); pending.clear(); sessions.clear(); });
    },
  };
}
