import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { isGitUpdateUrl } from './update.js';

export function inContainer(): boolean {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv') || process.env.container !== undefined;
}

/**
 * The user's session bus, as pam_systemd and dbus-user-session set it up: a system unit
 * running as that user doesn't get XDG_RUNTIME_DIR or DBUS_SESSION_BUS_ADDRESS (and %U in
 * the unit is the manager's UID, not User='s), so derive them from our own UID when unset.
 */
export function sessionEnv(env: NodeJS.ProcessEnv, uid = process.getuid?.(), exists = existsSync): NodeJS.ProcessEnv {
  if (uid === undefined) return {};
  const out: NodeJS.ProcessEnv = {};
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  if (!env.XDG_RUNTIME_DIR && exists(runtime)) out.XDG_RUNTIME_DIR = runtime;
  if (!env.DBUS_SESSION_BUS_ADDRESS && exists(`${runtime}/bus`)) out.DBUS_SESSION_BUS_ADDRESS = `unix:path=${runtime}/bus`;
  return out;
}

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

// A CSP host-source origin: scheme://host[:port], host may start with a "*." wildcard.
const ORIGIN = /^https?:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:(\d{1,5}|\*))?$/i;

const origins = z
  .union([z.array(z.string()), z.string()])
  .transform((v) => (typeof v === 'string' ? v.split(/[\s,]+/).filter(Boolean) : v))
  .pipe(z.array(z.string().regex(ORIGIN, 'must be an origin such as https://app.example.com')));

export const ConfigSchema = z.object({
  backend: z.enum(['x11', 'macos', 'windows']),
  port: z.coerce.number().int().min(0).max(65535),
  host: z.string(),
  token: z.string().min(1).optional(),
  tokenFile: z.string(),
  authDisabled: bool,
  display: z.string(),
  spawnXvfb: bool,
  screen: z.string().regex(/^\d+x\d+(x\d+)?$/),
  viewOnly: bool,
  a11y: z.enum(['auto', 'on', 'off']),
  exec: bool,
  vncBackend: z.string().regex(/^(builtin|external:(?:[\w.-]+:)?\d+)$/),
  logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']),
  /** Optional root for the filesystem API; defaults to "/" (whole FS as the service user). */
  fsRoot: z.string(),
  /** Externally visible base URL for the startup link (e.g. the host port behind Docker). */
  publicUrl: z.string().url().optional(),
  /** APT `Packages` index, or git+https://<repo>#<branch> to build a branch, to check for updates; "off" disables. */
  updateUrl: z.string().refine((v) => v === 'off' || /^(https?|file):\/\//.test(v) || isGitUpdateUrl(v), 'must be a URL, git+https://<repo>#<branch>, or "off"'),
  /** Open the viewer in the default browser once listening. */
  open: bool,
  /** Extra origins allowed to embed the viewer in a frame (CSP frame-ancestors). */
  frameAncestors: origins,
  /** Fail replies that their response schema would change (tests and the dev container). */
  strictResponses: bool,
  /** CPU capacity to report, for limits the container can't see (e.g. on an LXC around a Docker host). */
  cpus: z.coerce.number().positive().optional(),
  orchestratorUrl: z.string().url().optional(),
  enrollmentTokenFile: z.string().optional(),
  connectorStateFile: z.string().optional(),
  deviceName: z.string().min(1).max(128).optional(),
  /** Persistent local-only emergency latch; defaults next to the API token. */
  empFile: z.string().min(1).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

export function defaults(): Config {
  const container = inContainer();
  return {
    port: 2069,
    backend: 'x11',
    host: container ? '0.0.0.0' : '127.0.0.1',
    token: undefined,
    tokenFile: container ? '/var/lib/ozwell-computer/token' : join(homedir(), '.config', 'ozwell-computer', 'token'),
    authDisabled: false,
    display: process.env.DISPLAY || ':0',
    spawnXvfb: false,
    screen: '1920x1080x24',
    viewOnly: false,
    a11y: 'auto',
    exec: true,
    vncBackend: 'builtin',
    logLevel: 'info',
    fsRoot: '/',
    publicUrl: undefined,
    updateUrl: 'https://github.com/mieweb/ozwell-computer/releases/latest/download/Packages',
    open: false,
    frameAncestors: [],
    strictResponses: false,
    cpus: undefined,
  };
}

const ENV_MAP: Record<string, keyof Config> = {
  OZWELL_COMPUTER_BACKEND: 'backend',
  OZWELL_COMPUTER_PORT: 'port',
  OZWELL_COMPUTER_HOST: 'host',
  OZWELL_COMPUTER_TOKEN: 'token',
  OZWELL_COMPUTER_TOKEN_FILE: 'tokenFile',
  OZWELL_COMPUTER_AUTH_DISABLED: 'authDisabled',
  DISPLAY: 'display',
  OZWELL_COMPUTER_SPAWN_XVFB: 'spawnXvfb',
  OZWELL_COMPUTER_SCREEN: 'screen',
  OZWELL_COMPUTER_VIEW_ONLY: 'viewOnly',
  OZWELL_COMPUTER_A11Y: 'a11y',
  OZWELL_COMPUTER_EXEC: 'exec',
  OZWELL_COMPUTER_VNC_BACKEND: 'vncBackend',
  OZWELL_COMPUTER_LOG_LEVEL: 'logLevel',
  OZWELL_COMPUTER_FS_ROOT: 'fsRoot',
  OZWELL_COMPUTER_PUBLIC_URL: 'publicUrl',
  OZWELL_COMPUTER_UPDATE_URL: 'updateUrl',
  OZWELL_COMPUTER_OPEN: 'open',
  OZWELL_COMPUTER_FRAME_ANCESTORS: 'frameAncestors',
  OZWELL_COMPUTER_STRICT_RESPONSES: 'strictResponses',
  OZWELL_COMPUTER_CPUS: 'cpus',
  OZWELL_COMPUTER_ORCHESTRATOR_URL: 'orchestratorUrl',
  OZWELL_COMPUTER_ENROLLMENT_TOKEN_FILE: 'enrollmentTokenFile',
  OZWELL_COMPUTER_CONNECTOR_STATE_FILE: 'connectorStateFile',
  OZWELL_COMPUTER_DEVICE_NAME: 'deviceName',
  NEB_EMP_FILE: 'empFile',
};

const FLAG_MAP: Record<string, keyof Config> = {
  backend: 'backend',
  port: 'port',
  host: 'host',
  token: 'token',
  'token-file': 'tokenFile',
  'auth-disabled': 'authDisabled',
  'no-auth': 'authDisabled',
  display: 'display',
  'spawn-xvfb': 'spawnXvfb',
  screen: 'screen',
  'view-only': 'viewOnly',
  a11y: 'a11y',
  exec: 'exec',
  'no-exec': 'exec',
  'vnc-backend': 'vncBackend',
  'log-level': 'logLevel',
  'fs-root': 'fsRoot',
  'public-url': 'publicUrl',
  'update-url': 'updateUrl',
  open: 'open',
  'frame-ancestors': 'frameAncestors',
  cpus: 'cpus',
  orchestrator: 'orchestratorUrl',
  'enrollment-token-file': 'enrollmentTokenFile',
  'connector-state-file': 'connectorStateFile',
  'device-name': 'deviceName',
  'emp-file': 'empFile',
};

const BOOLEAN_FLAGS = new Set(['auth-disabled', 'no-auth', 'spawn-xvfb', 'view-only', 'exec', 'no-exec', 'open']);

export interface ParsedArgs {
  overrides: Partial<Record<keyof Config, unknown>>;
  printMcpTools: boolean;
  help: boolean;
  version: boolean;
  emp: boolean;
  rearm: boolean;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const overrides: Partial<Record<keyof Config, unknown>> = {};
  let printMcpTools = false;
  let help = false;
  let version = false;
  let emp = false;
  let rearm = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--emp') { emp = true; continue; }
    if (a === '--rearm') { rearm = true; continue; }
    if (a === '--print-mcp-tools') { printMcpTools = true; continue; }
    if (a === '-h' || a === '--help') { help = true; continue; }
    if (a === '-v' || a === '--version') { version = true; continue; }
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    let [name, value] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    const key = FLAG_MAP[name];
    if (!key) throw new Error(`unknown flag: --${name}`);
    if (BOOLEAN_FLAGS.has(name)) {
      const v = value === undefined ? true : bool.parse(value);
      overrides[key] = name.startsWith('no-') && name !== 'no-auth' ? !v : v;
      continue;
    }
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined) throw new Error(`--${name} requires a value`);
    }
    overrides[key] = value;
  }
  if (emp && rearm) throw new Error('Choose either --emp or --rearm');
  if ((emp || rearm) && printMcpTools) throw new Error('Emergency control cannot print the MCP catalog');
  return { overrides, printMcpTools, help, version, emp, rearm };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, argv: string[] = []): { config: Config; args: ParsedArgs } {
  const args = parseArgs(argv);
  const merged: Record<string, unknown> = { ...defaults() };
  for (const [envName, key] of Object.entries(ENV_MAP)) {
    const v = env[envName];
    if (v !== undefined && v !== '') merged[key] = v;
  }
  Object.assign(merged, args.overrides);
  if (merged.backend !== 'x11') {
    // Native mode controls the daemon user's host. Shell/files are a separate opt-in.
    if (!env.OZWELL_COMPUTER_EXEC && args.overrides.exec === undefined) merged.exec = false;
    if (!env.OZWELL_COMPUTER_TOKEN_FILE && args.overrides.tokenFile === undefined)
      merged.tokenFile = join(homedir(), '.config', 'ozwell-computer', String(merged.backend), 'token');
    if (merged.backend === 'windows' && !env.OZWELL_COMPUTER_FS_ROOT && args.overrides.fsRoot === undefined)
      merged.fsRoot = homedir();
  }
  const config = ConfigSchema.parse(merged);
  if (config.backend !== 'x11') {
    if (config.spawnXvfb) throw new Error('--spawn-xvfb is only supported with --backend x11');
    if (config.vncBackend !== 'builtin') throw new Error('--vnc-backend is only supported with --backend x11');
  }
  return { config, args };
}

export const HELP = `Nebuchadnezzar (neb) — remote access daemon (HTTP + MCP; noVNC on X11)

Usage: neb [flags]
Aliases: nebuchadnezzar, ozwell-computer

  --backend <x11|macos|windows>  OZWELL_COMPUTER_BACKEND (default x11)
  --port <n>              OZWELL_COMPUTER_PORT (2069)
  --host <addr>           OZWELL_COMPUTER_HOST (127.0.0.1 on host, 0.0.0.0 in container)
  --token <psk>           OZWELL_COMPUTER_TOKEN
  --token-file <path>     OZWELL_COMPUTER_TOKEN_FILE
  --no-auth               OZWELL_COMPUTER_AUTH_DISABLED=true
  --display <:n>          DISPLAY
  --spawn-xvfb            OZWELL_COMPUTER_SPAWN_XVFB=true (development)
  --screen <WxHxD>        OZWELL_COMPUTER_SCREEN (1920x1080x24)
  --view-only             OZWELL_COMPUTER_VIEW_ONLY=true
  --a11y <auto|on|off>    OZWELL_COMPUTER_A11Y
  --no-exec               OZWELL_COMPUTER_EXEC=false
  --exec                  OZWELL_COMPUTER_EXEC=true (native backends default to false)
  --vnc-backend <b>       OZWELL_COMPUTER_VNC_BACKEND (builtin | external:[host:]port)
  --log-level <lvl>       OZWELL_COMPUTER_LOG_LEVEL (info)
  --fs-root <dir>         OZWELL_COMPUTER_FS_ROOT (/)
  --public-url <url>      OZWELL_COMPUTER_PUBLIC_URL: base URL shown in the startup link
  --update-url <url|off>  OZWELL_COMPUTER_UPDATE_URL: APT Packages index, or git+https://<repo>#<branch>, checked for updates
  --open                  OZWELL_COMPUTER_OPEN=true: open the viewer in the default browser
  --frame-ancestors <o>   OZWELL_COMPUTER_FRAME_ANCESTORS: origins (space/comma separated) allowed to embed the viewer
  --cpus <n>              OZWELL_COMPUTER_CPUS: CPU capacity for the CPU % readout when a limit isn't visible in the container
  --emp                   Fire the local EMP: sever access and latch off until rearmed
  --rearm                 Clear the local EMP only while this daemon is stopped
  --emp-file <path>       NEB_EMP_FILE (default: neb.emp beside the token file)
  --print-mcp-tools       Print the MCP tool catalog (name, description, input schema) and exit
  --orchestrator <url>    OZWELL_COMPUTER_ORCHESTRATOR_URL: outbound device connection
  --enrollment-token-file <file>  Single-use device enrollment token file
  --connector-state-file <file>  Private persistent connector identity (one per daemon)
  --device-name <name>    Human-readable registered device/session label
`;
