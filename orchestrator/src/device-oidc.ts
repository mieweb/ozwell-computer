import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyReply } from 'fastify';
import * as oidc from 'openid-client';
import { DeviceError, type DeviceStore } from './device-store.ts';

type Flow = { state: string; nonce: string; verifier: string; download: boolean };
const name = '__Host-ozwell-oidc-flow';
const ttl = 600;
const cookie = (id: string) => `${name}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${id ? ttl : 0}`;

function readCookie(header?: string) {
  const values = header?.split(';').map(part => part.trim()).filter(part => part.startsWith(name + '='));
  const id = values?.length === 1 ? values[0].slice(name.length + 1) : '';
  return /^[\w-]{43}$/.test(id) ? id : undefined;
}

function headers(reply: FastifyReply) {
  reply.headers({ 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" });
}

/** Link only a verified (issuer, subject) pair to a device owner. Login creates the browser session. */
export function registerOidc(app: FastifyInstance, store: DeviceStore, origin: string,
  login: (reply: FastifyReply, owner: string, expiresAt?: number) => Promise<void>, env: NodeJS.ProcessEnv) {
  const { ORCHESTRATOR_OIDC_ISSUER: issuer, ORCHESTRATOR_OIDC_CLIENT_ID: clientId,
    ORCHESTRATOR_OIDC_CLIENT_SECRET: inline, ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE: file,
    ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD: method, ORCHESTRATOR_OIDC_ID_TOKEN_SIGNED_RESPONSE_ALG: algorithm } = env;
  if ([issuer, clientId, inline, file, method, algorithm].every(v => v === undefined)) return false;
  if (!issuer || issuer.length > 512 || !clientId?.trim()) throw new Error('OIDC requires an issuer and a client ID');
  const base = URL.parse(origin), server = URL.parse(issuer);
  if (!base || !server || [base, server].some(u => u.protocol !== 'https:' || u.username || u.password || u.search || u.hash)
    || /[\s?#\\]/u.test(issuer) || base.pathname !== '/' || server.pathname.includes('/.well-known/'))
    throw new Error('OIDC requires a fixed HTTPS public origin and an HTTPS issuer identifier');
  if (inline !== undefined && file !== undefined) throw new Error('Supply one OIDC secret source');
  const secret = file === undefined ? inline : readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  const auth = method ?? (secret === undefined ? 'none' : 'client_secret_basic');
  if ((auth !== 'none' && auth !== 'client_secret_basic' && auth !== 'client_secret_post') ||
      (auth === 'none' ? secret !== undefined : !secret)) throw new Error('Invalid OIDC client authentication settings');
  const alg = algorithm ?? 'RS256';
  if (!/^(?:(?:RS|PS|ES)(?:256|384|512)|EdDSA|Ed25519)$/.test(alg)) throw new Error('OIDC requires asymmetric ID token signatures');

  const callback = new URL('/auth/callback', base);
  const key = (id: string) => JSON.stringify(['oidc', callback.href, issuer, clientId, id]);
  const failed = () => new DeviceError('unauthenticated', 'Sign-in could not be verified. Start a new sign-in.', 401);
  let provider: Promise<oidc.Configuration> | undefined;
  const authenticate = auth === 'none' ? oidc.None() : auth === 'client_secret_post' ? oidc.ClientSecretPost(secret) : oidc.ClientSecretBasic(secret);
  const configuration = () => provider ??= oidc.discovery(server, clientId,
    { token_endpoint_auth_method: auth, id_token_signed_response_alg: alg }, authenticate,
    { execute: [oidc.enableNonRepudiationChecks], timeout: 10 }).then(config => {
      if (config.serverMetadata().issuer !== issuer) throw failed();
      return config;
    }).catch(() => {
      provider = undefined;
      throw new DeviceError('target_unavailable', 'Unable to discover the configured sign-in provider.', 503);
    });

  // Fastify and its tracing plugin otherwise record the authorization code in the query.
  const options = { exposeHeadRoute: false, logLevel: 'silent', config: { otel: false } } as const;
  for (const route of ['/auth/oidc', '/auth/login']) app.get(route, options, async (req, reply) => {
    headers(reply);
    const config = await configuration();
    const download = (req.query as { returnTo?: string }).returnTo === '/downloads/neb.tgz';
    const flow: Flow = { download, state: oidc.randomState(), nonce: oidc.randomNonce(), verifier: oidc.randomPKCECodeVerifier() };
    const url = oidc.buildAuthorizationUrl(config, {
      response_type: 'code', redirect_uri: callback.href, scope: 'openid', state: flow.state, nonce: flow.nonce,
      code_challenge_method: 'S256', code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier),
    });
    const previous = readCookie(req.headers.cookie);
    if (previous) await store.deleteSession(key(previous));
    const id = randomBytes(32).toString('base64url');
    await store.putSession(key(id), flow, Date.now() + ttl * 1000);
    return reply.header('set-cookie', cookie(id)).redirect(url.href, 303);
  });

  app.get('/auth/callback', options, async (req, reply) => {
    headers(reply);
    const current = new URL(callback);
    const query = req.url.indexOf('?');
    if (query >= 0) current.search = req.url.slice(query + 1);
    const id = readCookie(req.headers.cookie);
    const states = current.searchParams.getAll('state');
    if (!id || states.length !== 1 || (await store.getSession<Flow>(key(id)))?.state !== states[0]) throw failed();
    // Validate before consuming so a mismatched response cannot cancel the browser's login.
    const flow = await store.getSession<Flow>(key(id), true);
    if (!flow) throw failed();
    reply.header('set-cookie', cookie(''));
    const config = await configuration();
    let claims: oidc.IDToken | undefined;
    try {
      const tokens = await oidc.authorizationCodeGrant(config, current, {
        expectedState: flow.state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier, idTokenExpected: true,
      });
      claims = tokens.claims();
      if (!claims || claims.iss !== issuer || (claims.azp !== undefined && claims.azp !== clientId)
        || !(claims.exp * 1000 > Date.now())) throw failed();
    } catch { throw failed(); } // Provider error details can contain tokens or personal claims.
    const owner = await store.resolveOidcOwner(claims.iss, claims.sub).catch(error => {
      if (error instanceof DeviceError && error.reason === 'invalid_request') throw failed();
      throw error;
    });
    await login(reply, owner, claims.exp * 1000);
    return reply.redirect(flow.download ? '/downloads/neb.tgz' : '/', 303);
  });
  return true;
}
