#!/usr/bin/env node
import { readFile, writeFile, chmod } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

const usage = `Registered-device pilot client (Node 24+)
  ozwell-orchestrator device-admin (--token-file <file> | --env-file <file>) --user <owner> [--agent <name>] <command>

Commands:
  enroll --out <file>                     Write a one-time connector enrollment credential
  list                                   List this owner's registrations and sessions
  status <device_id>                      Inspect desktop/session and shell availability
  acquire <device_id> --lease-file <file>  Save this caller's desktop lease
  renew <device_id> --lease-file <file>    Renew the saved lease
  call <device_id> <tool> [--args-file <file>] [--lease-file <file>]
  release <device_id> --lease-file <file>  Release the saved lease
  revoke <device_id>                      Revoke this registration and close its channel

Run on the Orchestrator host to bind a verified OIDC identity to a legacy owner:
  ozwell-orchestrator device-admin link-oidc --database <absolute-path> --user <owner> --issuer <https-issuer> --subject <sub>

Options: --url <origin> (default http://127.0.0.1:8080), --ttl-ms <1000..300000>
With --env-file, use ORCHESTRATOR_TOKEN from the specified server configuration.
The management token and trusted owner/agent headers are a pilot trust boundary;
they are not individual-user OAuth credentials. No credential is placed in a URL.`;

export async function deviceAdmin(argv: string[], output: (text: string) => void = text => process.stdout.write(`${text}\n`)) {
  if (argv.includes('--help') || argv.includes('-h')) { output(usage); return; }
  const options: Record<string, string> = {};
  const positional: string[] = [];
  const localOptions = ['database', 'issuer', 'subject'];
  const allowed = new Set(['url', 'token-file', 'env-file', 'user', 'agent', 'out', 'ttl-ms', 'lease-file', 'args-file', ...localOptions]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const name = arg.slice(2);
    const value = argv[++i];
    if (!allowed.has(name) || !value || (name !== 'subject' && value.startsWith('--'))) throw new Error(`Unknown or incomplete option ${arg}; use --help`);
    options[name] = value;
  }
  const [command, deviceId, tool] = positional;
  if (command === 'link-oidc') {
    const { database, issuer, subject, user } = options;
    if (argv.length !== 9 || !database || !issuer || !subject || !user)
      throw new Error('link-oidc requires exactly --database, --user, --issuer and --subject');
    const { linkOidcOwner } = await import('./device-store.ts');
    linkOidcOwner(database, issuer, subject, user);
    output(JSON.stringify({ linked: true, owner: user }));
    return;
  }
  if (localOptions.some(name => options[name] !== undefined)) throw new Error('--database, --issuer and --subject require link-oidc');
  const methods: Record<string, string> = { enroll: 'POST', list: 'GET', status: 'GET', acquire: 'POST', renew: 'POST', call: 'POST', release: 'POST', revoke: 'DELETE' };
  if (!command || !methods[command]) throw new Error('Choose a command; use --help');
  const expected = command === 'call' ? 3 : ['enroll', 'list'].includes(command) ? 1 : 2;
  if (positional.length !== expected) throw new Error(`Unexpected command arguments for ${command}; use --help`);
  const envFile = options['env-file'];
  const tokenFile = options['token-file'];
  if (Boolean(tokenFile) === Boolean(envFile)) throw new Error('Choose exactly one of --token-file or --env-file');
  if (!options.user) throw new Error('--user is required');
  const base = new URL(options.url || 'http://127.0.0.1:8080');
  if (base.username || base.password || base.search || base.hash || base.pathname !== '/' || !['http:', 'https:'].includes(base.protocol)) throw new Error('--url must be an HTTP(S) origin without credentials');
  if (base.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) throw new Error('Remote requests require HTTPS');
  const credential = envFile ? parseEnv(await readFile(envFile, 'utf8')).ORCHESTRATOR_TOKEN : (await readFile(tokenFile, 'utf8')).trim();
  if (!credential) throw new Error(envFile ? 'Missing ORCHESTRATOR_TOKEN in --env-file' : 'Token file is empty');
  let path = '/api/v1/devices';
  let body: Record<string, unknown> | undefined;
  if (command === 'enroll') {
    if (!options.out) throw new Error('enroll requires --out for the private enrollment credential');
    path += '/enrollment'; body = {};
  } else if (command !== 'list') {
    if (!deviceId) throw new Error(`${command} requires device_id`);
    path += `/${encodeURIComponent(deviceId)}`;
    if (['acquire', 'renew', 'call', 'release'].includes(command)) { path += `/${command}`; body = {}; }
    if (['acquire', 'renew'].includes(command) && options['ttl-ms']) body!.ttl_ms = Number(options['ttl-ms']);
    if (command === 'acquire' && !options['lease-file']) throw new Error('acquire requires --lease-file');
    if (['renew', 'release'].includes(command) && !options['lease-file']) throw new Error(`${command} requires --lease-file`);
    if (['renew', 'release', 'call'].includes(command) && options['lease-file']) {
      const lease = JSON.parse(await readFile(options['lease-file'], 'utf8'));
      body!.lease_id = lease.id; body!.fence = lease.fence;
    }
    if (command === 'call') {
      if (!tool) throw new Error('call requires the advertised tool name');
      body!.name = tool;
      body!.arguments = options['args-file'] ? JSON.parse(await readFile(options['args-file'], 'utf8')) : {};
    }
  }
  const response = await fetch(new URL(path, base), {
    method: methods[command], redirect: 'error', signal: AbortSignal.timeout(11 * 60_000),
    headers: { authorization: `Bearer ${credential}`, 'x-ozwell-user-id': options.user, 'x-ozwell-agent-name': options.agent || 'agent', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json() as any;
  if (!response.ok) throw new Error(`${response.status}: ${result.error?.reason || 'request_failed'}: ${result.error?.message || 'request failed'}`);
  if (command === 'enroll') {
    await writeFile(options.out!, `${result.token}\n`, { mode: 0o600 }); await chmod(options.out!, 0o600);
    output(JSON.stringify({ token_file: options.out, expires_at: result.expires_at, enroll_url: result.enroll_url }, null, 2));
  } else {
    if (['acquire', 'renew'].includes(command)) {
      await writeFile(options['lease-file']!, `${JSON.stringify(result)}\n`, { mode: 0o600 }); await chmod(options['lease-file']!, 0o600);
    }
    output(JSON.stringify(result, null, 2));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  deviceAdmin(process.argv.slice(2)).catch(error => { process.stderr.write(`${(error as Error).message}\n`); process.exitCode = 1; });
}
