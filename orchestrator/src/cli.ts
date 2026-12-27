#!/usr/bin/env node
// Configuration (environment):
//   PROVIDER_URI         e.g. docker:///var/run/docker.sock or docker://host:2375 (required)
//   ORCHESTRATOR_TOKEN   pre-shared key Ozwell sends as a Bearer token (required unless
//                        ORCHESTRATOR_AUTH_DISABLED=true, for local development only)
//   ORCHESTRATOR_HOST    listen address (default 127.0.0.1)
//   ORCHESTRATOR_PORT    listen port (default 8080)
//   TOOL_CATALOG         path to the ozwell-computer tool catalog (default ../docs/mcp-tools.json)
//   ORCHESTRATOR_MAX_INSTANCES  computers each user may have (default unlimited)
//   COMPUTER_FRAME_ANCESTORS  origins allowed to embed new computers' viewers in an iframe
//                        (passed to them as OZWELL_COMPUTER_FRAME_ANCESTORS)
//   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_LOGS_ENDPOINT  optional OTLP
//                        export (see src/telemetry.ts, preloaded by `npm start`)
//   ORCHESTRATOR_INTERNAL_HOST / ORCHESTRATOR_INTERNAL_PORT  internal listener for vmagent
//                        (/metrics, /sd, /instances/:id/metrics); unset port disables it.
//                        Unauthenticated: never public.
//   ORCHESTRATOR_INTERNAL_TOKEN  bearer token the internal listener requires (vmagent sends
//                        it); required unless the internal listener is on loopback
//   ORCHESTRATOR_SD_ADDRESS  host:port vmagent reaches the internal listener at, put in /sd
//                        targets (default the internal host:port; compose: orchestrator:8091)
//   ORCHESTRATOR_LOG_SHIP_URL  VictoriaLogs journald ingest (…/insert/journald/upload): pull every
//                        running computer's journal there. Unset disables the puller.
//   ORCHESTRATOR_LOG_POLL_MS  between pulls of one computer (default 5000)
//   ORCHESTRATOR_TRACE_SHIP_URL  VictoriaTraces OTLP/HTTP traces ingest
//                        (…/insert/opentelemetry/v1/traces): pull every running computer's
//                        spans there, in the log puller's loop. Defaults to
//                        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT; "off" disables it.
//   ORCHESTRATOR_OP_TIMEOUT_MS  give up timing a create/start/destroy after this (default 600000)
//   ORCHESTRATOR_DEVICE_MODE=true / --device-mode  opt-in SQLite registered-device pilot;
//                        PROVIDER_URI is optional and authentication remains mandatory.
//   ORCHESTRATOR_DATA_DIR / DATABASE_URL  pilot persistent directory or absolute sqlite URL.
//   ORCHESTRATOR_PUBLIC_URL fixed HTTPS origin for remote connector enrollment URLs.
//   ORCHESTRATOR_OIDC_ISSUER and ORCHESTRATOR_OIDC_CLIENT_ID enable native browser sign-in.
//   ORCHESTRATOR_BROWSER_SESSION_COOKIE  oauth2-proxy cookie name for browser sign-in and device pairing.
import { readFileSync, statSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { providerFromUri } from './providers/index.ts';
import { InstanceClient } from './instance-client.ts';
import { isReady, loadCatalog } from './mcp.ts';
import { buildServer } from './server.ts';
import { instrumentProvider } from './instrument-provider.ts';
import { shutdownTelemetry } from './telemetry.ts';
import { Metrics } from './metrics.ts';
import { buildInternalServer } from './internal-server.ts';
import { OperationTracker } from './operations.ts';
import { LogPuller } from './log-puller.ts';
import { buildDeviceServer } from './device-server.ts';
import { defaultInstallerDirectory, installerRelease } from './installer-release.ts';
import { browserOidcConfig, deviceDatabasePath } from './device-config.ts';

const env = process.env;
const die = (m: string) => { process.stderr.write(`ozwell-orchestrator: ${m}\n`); process.exit(2); };

const deviceMode = process.argv.includes('--device-mode') || ['1', 'true', 'yes'].includes((env.ORCHESTRATOR_DEVICE_MODE ?? '').toLowerCase());
const browserOidc = browserOidcConfig(env);
if (browserOidc && !deviceMode) die('browser OIDC requires registered-device mode');
const uri = env.PROVIDER_URI || (deviceMode ? undefined : die('PROVIDER_URI is required (e.g. docker:///var/run/docker.sock), or enable ORCHESTRATOR_DEVICE_MODE=true'));
const authDisabled = ['1', 'true', 'yes'].includes((env.ORCHESTRATOR_AUTH_DISABLED ?? '').toLowerCase());
const psk = env.ORCHESTRATOR_TOKEN || (authDisabled ? null : die('ORCHESTRATOR_TOKEN is required (or ORCHESTRATOR_AUTH_DISABLED=true)'));
if (deviceMode && (authDisabled || !psk)) die('registered-device mode requires ORCHESTRATOR_TOKEN and cannot disable authentication');
const host = env.ORCHESTRATOR_HOST || '127.0.0.1';
if (deviceMode && !['127.0.0.1', '::1', 'localhost'].includes(host) && !env.ORCHESTRATOR_PUBLIC_URL) die('ORCHESTRATOR_PUBLIC_URL=https://<host> is required for a non-loopback registered-device listener');
const manifestPath = findPackageJSON(import.meta.url)!;
const version: string = JSON.parse(readFileSync(manifestPath, 'utf8')).version;
const bundledNeb = join(dirname(manifestPath), 'downloads', 'neb.tgz');
const rawMax = env.ORCHESTRATOR_MAX_INSTANCES;
if (rawMax !== undefined && !/^\d+$/.test(rawMax)) die('ORCHESTRATOR_MAX_INSTANCES must be a non-negative integer');
const maxInstances = rawMax === undefined ? undefined : Number(rawMax);
const rawInternal = env.ORCHESTRATOR_INTERNAL_PORT;
if (rawInternal && !/^\d+$/.test(rawInternal)) die('ORCHESTRATOR_INTERNAL_PORT must be a port number');
const internalHost = env.ORCHESTRATOR_INTERNAL_HOST || '127.0.0.1';
const internalToken = env.ORCHESTRATOR_INTERNAL_TOKEN || undefined;
// It serves every computer's metrics (each user's): never unauthenticated off loopback.
if (rawInternal && !internalToken && !['127.0.0.1', '::1', 'localhost'].includes(internalHost)) {
  die(`ORCHESTRATOR_INTERNAL_TOKEN is required when the internal listener is on ${internalHost}`);
}
const rawOpTimeout = env.ORCHESTRATOR_OP_TIMEOUT_MS;
if (rawOpTimeout && !/^\d+$/.test(rawOpTimeout)) die('ORCHESTRATOR_OP_TIMEOUT_MS must be a number of milliseconds');
const rawLogPoll = env.ORCHESTRATOR_LOG_POLL_MS;
if (rawLogPoll && !/^\d+$/.test(rawLogPoll)) die('ORCHESTRATOR_LOG_POLL_MS must be a number of milliseconds');
const logger = { level: env.LOG_LEVEL || 'info', redact: ['req.headers.authorization'] };
const metrics = new Metrics();

const provider = uri ? instrumentProvider(await providerFromUri(uri, env), metrics.onProviderCall) : undefined;
// Operation timing only when something can see it (metrics on the internal listener, or
// traces): otherwise its readiness watcher would add provider lookups and /health probes.
const observed = Boolean(rawInternal || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
const operations = observed && provider
  ? new OperationTracker({
    provider: provider.scheme, metrics, probe: (id) => isReady(provider, id),
    timeoutMs: rawOpTimeout ? Number(rawOpTimeout) : undefined,
  })
  : undefined;
operations?.start();
const catalog = provider ? loadCatalog(env.TOOL_CATALOG || new URL('../../docs/mcp-tools.json', import.meta.url)) : [];
const legacy = provider ? { provider, catalog, client: new InstanceClient(), version, maxInstances, metrics, operations, logger } : undefined;
const app = deviceMode
  ? (await buildDeviceServer({ token: psk!, databasePath: deviceDatabasePath(env), version, publicUrl: env.ORCHESTRATOR_PUBLIC_URL,
      browserOidc, browserSessionCookie: env.ORCHESTRATOR_BROWSER_SESSION_COOKIE,
      nebNpmPairingAvailable: env.ORCHESTRATOR_NEB_NPM_PAIRING_AVAILABLE === 'true',
      nebInstallerDir: env.ORCHESTRATOR_NEB_INSTALLER_DIR || defaultInstallerDirectory(await installerRelease()),
      nebPackagePath: statSync(bundledNeb, { throwIfNoEntry: false })?.isFile() ? bundledNeb : undefined, logger, legacy })).app
  : await buildServer({ ...legacy!, psk: psk as string | null });
app.log.info({ provider: provider?.scheme ?? 'disabled', deviceMode, tools: catalog.length, maxInstances: maxInstances ?? 'unlimited' }, 'orchestrator configured');
if (authDisabled) app.log.warn('AUTHENTICATION IS DISABLED: any caller can act as any X-Ozwell-User-Id');
await app.listen({ host, port: Number(env.ORCHESTRATOR_PORT || 8080) });
const sdHost = ['0.0.0.0', '::'].includes(internalHost) ? '127.0.0.1' : internalHost;
const sdAddress = env.ORCHESTRATOR_SD_ADDRESS || `${sdHost.includes(':') ? `[${sdHost}]` : sdHost}:${rawInternal}`;
const internal = rawInternal && provider ? await buildInternalServer({ metrics, provider, sdAddress, token: internalToken, logger: { ...logger, level: env.LOG_LEVEL || 'warn' } }) : null;
await internal?.listen({ host: internalHost, port: Number(rawInternal) });

const traceShipUrl = env.ORCHESTRATOR_TRACE_SHIP_URL === 'off' ? undefined
  : env.ORCHESTRATOR_TRACE_SHIP_URL || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || undefined;
const logPuller = provider && (env.ORCHESTRATOR_LOG_SHIP_URL || traceShipUrl)
  ? new LogPuller({
    provider, shipUrl: env.ORCHESTRATOR_LOG_SHIP_URL || undefined, traceShipUrl, metrics, log: app.log.child({ component: 'log-puller' }),
    pollMs: rawLogPoll ? Number(rawLogPoll) : undefined,
  })
  : null;
logPuller?.start();
if (env.ORCHESTRATOR_LOG_SHIP_URL) app.log.info({ shipUrl: env.ORCHESTRATOR_LOG_SHIP_URL }, 'pulling instance logs');
if (traceShipUrl) app.log.info({ traceShipUrl }, 'pulling instance traces');

const stop = () => Promise.all([app.close(), internal?.close(), logPuller?.stop()]).then(shutdownTelemetry).then(() => process.exit(0));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { void stop(); });
