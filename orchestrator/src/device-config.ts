import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { BrowserOidcOptions } from './browser-oidc.ts';

export function browserOidcConfig(env: NodeJS.ProcessEnv): BrowserOidcOptions | undefined {
  const {
    ORCHESTRATOR_OIDC_ISSUER: issuer,
    ORCHESTRATOR_OIDC_CLIENT_ID: clientId,
    ORCHESTRATOR_OIDC_CLIENT_SECRET: inlineSecret,
    ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE: secretFile,
    ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD: method,
    ORCHESTRATOR_OIDC_ID_TOKEN_SIGNED_RESPONSE_ALG: idTokenSignedResponseAlg,
  } = env;
  if ([issuer, clientId, inlineSecret, secretFile, method, idTokenSignedResponseAlg].every(value => value === undefined)) return;
  if (!issuer || !clientId) throw new Error('Browser OIDC requires ORCHESTRATOR_OIDC_ISSUER and ORCHESTRATOR_OIDC_CLIENT_ID.');
  if (method !== undefined && method !== 'none' && method !== 'client_secret_basic' && method !== 'client_secret_post')
    throw new Error('Unsupported ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD.');
  if (inlineSecret !== undefined && secretFile !== undefined)
    throw new Error('Set only one of ORCHESTRATOR_OIDC_CLIENT_SECRET and ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE.');
  const clientSecret = secretFile !== undefined ? readFileSync(secretFile, 'utf8').replace(/\r?\n$/, '') : inlineSecret;
  if (clientSecret === '') throw new Error('The OIDC client secret is empty.');
  return { issuer, clientId, clientSecret, tokenEndpointAuthMethod: method, idTokenSignedResponseAlg };
}

/** Persistent pilot storage; SQL/network adapters are not silently inferred from a URL. */
export function deviceDatabasePath(env: NodeJS.ProcessEnv, platform = process.platform, userHome?: string): string {
  if (env.DEPLOYMENT_MODE && env.DEPLOYMENT_MODE !== 'local') throw new Error('registered-device pilot supports DEPLOYMENT_MODE=local only; PostgreSQL/cluster mode is not implemented');
  if (env.DATABASE_URL) {
    let url: URL;
    try { url = new URL(env.DATABASE_URL); } catch { throw new Error('DATABASE_URL must be an absolute sqlite:///path URL'); }
    if (url.protocol !== 'sqlite:' || url.hostname || url.search || url.hash || url.username || url.password)
      throw new Error('registered-device pilot supports an absolute sqlite:///path URL only');
    let path = decodeURIComponent(url.pathname);
    if (platform === 'win32' && /^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    if (!path || path === '/' || !isAbsolute(path)) throw new Error('DATABASE_URL must select an absolute SQLite file path');
    return path;
  }
  // Service accounts with an explicit state directory may have no home in passwd.
  const home = () => userHome ?? homedir();
  const dataDir = env.ORCHESTRATOR_DATA_DIR || (platform === 'darwin' ? join(home(), 'Library', 'Application Support', 'ozwell-orchestrator')
    : platform === 'win32' ? join(env.LOCALAPPDATA || join(home(), 'AppData', 'Local'), 'ozwell-orchestrator')
      : join(env.XDG_DATA_HOME || join(home(), '.local', 'share'), 'ozwell-orchestrator'));
  if (!isAbsolute(dataDir)) throw new Error('ORCHESTRATOR_DATA_DIR must be an absolute directory');
  return join(dataDir, 'orchestrator.sqlite');
}
