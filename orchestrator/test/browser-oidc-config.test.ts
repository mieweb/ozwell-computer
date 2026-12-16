import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { browserOidcConfig } from '../src/device-config.ts';

const client = { ORCHESTRATOR_OIDC_ISSUER: 'https://id.example/tenant/', ORCHESTRATOR_OIDC_CLIENT_ID: 'client' };

it('opts in with an exact issuer and client ID and detects partial configuration', () => {
  expect(browserOidcConfig({})).toBeUndefined();
  expect(browserOidcConfig(client)).toMatchObject({ issuer: 'https://id.example/tenant/', clientId: 'client' });
  for (const partial of [{ ORCHESTRATOR_OIDC_ISSUER: client.ORCHESTRATOR_OIDC_ISSUER }, { ORCHESTRATOR_OIDC_CLIENT_SECRET: 'partial' }])
    expect(() => browserOidcConfig(partial)).toThrow(/requires/);
  expect(() => browserOidcConfig({ ...client, ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD: 'unsupported' })).toThrow(/Unsupported/);
});

it('loads a confidential client secret from one source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ozwell-test-oidc-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'client-secret');
  const env = { ...client, ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE: path, ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD: 'client_secret_post' };
  await writeFile(path, 'test secret\r\n', { mode: 0o600 });
  expect(browserOidcConfig(env)).toMatchObject({ clientSecret: 'test secret', tokenEndpointAuthMethod: 'client_secret_post' });
  expect(() => browserOidcConfig({ ...env, ORCHESTRATOR_OIDC_CLIENT_SECRET: 'second' })).toThrow(/only one/);
  await writeFile(path, '\n');
  expect(() => browserOidcConfig(env)).toThrow(/empty/);
});
