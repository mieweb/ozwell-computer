import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { parsePairingLink, readPairingLinkFile, type PairingLink } from './neb/pairing.js';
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
  service: z.enum(['computer', 'neb']).optional(),
  sharedAssets: z.array(z.enum(['desktop', 'shell', 'files'])).optional(),
  sharingFile: z.string().min(1).optional(),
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

export function defaults(service: 'computer' | 'neb' = 'computer'): Config {
  const container = inContainer();
  return {
    service,
    ...(service === 'neb' ? { sharedAssets: ['desktop', 'shell', 'files'] } : {}),
    port: service === 'neb' ? 2069 : 8080,
    backend: service === 'neb' && process.platform === 'darwin' ? 'macos' : service === 'neb' && process.platform === 'win32' ? 'windows' : 'x11',
    host: service === 'computer' && container ? '0.0.0.0' : '127.0.0.1',
    token: undefined,
    tokenFile: service === 'neb' ? join(homedir(), '.config', 'nebuchadnezzar', 'token') : container ? '/var/lib/ozwell-computer/token' : join(homedir(), '.config', 'ozwell-computer', 'token'),
    authDisabled: false,
    display: process.env.DISPLAY || ':0',
    spawnXvfb: false,
    screen: '1920x1080x24',
    viewOnly: false,
    a11y: 'auto',
    exec: true,
    vncBackend: 'builtin',
    logLevel: 'info',
    fsRoot: service === 'neb' ? homedir() : '/',
    publicUrl: undefined,
    updateUrl: service === 'neb' ? 'off' : 'https://github.com/mieweb/ozwell-computer/releases/latest/download/Packages',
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
  'sharing-file': 'sharingFile',
};

const BOOLEAN_FLAGS = new Set(['auth-disabled', 'no-auth', 'spawn-xvfb', 'view-only', 'exec', 'no-exec', 'open']);

export interface ParsedArgs {
  overrides: Partial<Record<keyof Config, unknown>>;
  pairing?: PairingLink;
  printMcpTools: boolean;
  help: boolean;
  version: boolean;
  emp: boolean;
  rearm: boolean;
}

export function parseArgs(argv: string[], service: 'computer' | 'neb' = 'computer'): ParsedArgs {
  let pairing: PairingLink | undefined;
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
    if (service === 'neb' && (!a.startsWith('-') || a === '--pairing-link-file' || a.startsWith('--pairing-link-file='))) {
      if (pairing) throw new Error('Supply exactly one pairing link.');
      if (a.startsWith('--')) {
        const path = a === '--pairing-link-file' ? argv[++i] : a.slice('--pairing-link-file='.length);
        if (!path || path.startsWith('--')) throw new Error('--pairing-link-file requires a file path.');
        pairing = readPairingLinkFile(path);
      } else pairing = parsePairingLink(a);
      continue;
    }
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
  return { overrides, pairing, printMcpTools, help, version, emp, rearm };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, argv: string[] = [], service: 'computer' | 'neb' = 'computer'): { config: Config; args: ParsedArgs } {
  const args = parseArgs(argv, service);
  const merged: Record<string, unknown> = { ...defaults(service) };
  const envMap = service === 'neb' ? { ...Object.fromEntries(Object.entries(ENV_MAP).filter(([key]) => key.startsWith('OZWELL_COMPUTER_')).map(([key, value]) => [key.replace('OZWELL_COMPUTER_', 'NEB_'), value])), DISPLAY: 'display', NEB_DISPLAY: 'display', NEB_EMP_FILE: 'empFile', NEB_SHARING_FILE: 'sharingFile' } : ENV_MAP;
  for (const [envName, key] of Object.entries(envMap)) {
    const v = env[envName];
    if (v !== undefined && v !== '') merged[key] = v;
  }
  Object.assign(merged, args.overrides);
  if (args.pairing) {
    if (merged.orchestratorUrl && URL.parse(String(merged.orchestratorUrl))?.href !== args.pairing.origin + '/')
      throw new Error('The pairing link and configured Orchestrator refer to different servers.');
    if (merged.enrollmentTokenFile) throw new Error('Choose either a pairing link or an enrollment token file.');
    merged.orchestratorUrl = args.pairing.origin;
  }
  if (service === 'computer' && merged.backend !== 'x11') {
    // Native mode controls the daemon user's host. Shell/files are a separate opt-in.
    if (!env.OZWELL_COMPUTER_EXEC && args.overrides.exec === undefined) merged.exec = false;
    if (!env.OZWELL_COMPUTER_TOKEN_FILE && args.overrides.tokenFile === undefined)
      merged.tokenFile = join(homedir(), '.config', 'ozwell-computer', String(merged.backend), 'token');
    if (merged.backend === 'windows' && !env.OZWELL_COMPUTER_FS_ROOT && args.overrides.fsRoot === undefined)
      merged.fsRoot = homedir();
  }
  const config = ConfigSchema.parse(merged);
  if (service === 'neb') {
    if (args.overrides.exec !== undefined || env.NEB_EXEC || args.overrides.fsRoot !== undefined || env.NEB_FS_ROOT) throw new Error('Select Neb assets locally with neb configure --share; --exec and runtime --fs-root cannot grant access');
    if (config.spawnXvfb) throw new Error('Neb attaches to actual devices; it cannot spawn an X11 virtual desktop');
    if (config.authDisabled) throw new Error('Neb requires authentication');
    if (config.vncBackend !== 'builtin') throw new Error('Neb cannot proxy an unrelated external VNC server');
  }
  if (config.backend !== 'x11') {
    if (config.spawnXvfb) throw new Error('--spawn-xvfb is only supported with --backend x11');
    if (config.vncBackend !== 'builtin') throw new Error('--vnc-backend is only supported with --backend x11');
  }
  return { config, args };
}

export const HELP = `ozwell-computer — X11 virtual desktop service (HTTP + MCP + noVNC)

Usage: ozwell-computer [flags]

  --backend <x11|macos|windows>  OZWELL_COMPUTER_BACKEND (default x11)
  --port <n>              OZWELL_COMPUTER_PORT (8080)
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
  --print-mcp-tools       Print the MCP tool catalog (name, description, input schema) and exit
  --orchestrator <url>    OZWELL_COMPUTER_ORCHESTRATOR_URL: outbound device connection
  --enrollment-token-file <file>  Single-use device enrollment token file
  --connector-state-file <file>  Private persistent connector identity (one per daemon)
  --device-name <name>    Human-readable registered device/session label
`;

export const NEB_HELP = `Nebuchadnezzar (neb) — actual-device remote access agent

Usage: neb configure [--sharing-file path] [--fs-root path]
       neb configure --share desktop,shell,files|none [--sharing-file path] [--fs-root path]
       neb [flags]
       npx ozwell neb <pairing-url>
       npx ozwell neb --orchestrator <url>
Full command: nebuchadnezzar. ozwell-computer is the separate X11 virtual desktop service.

Setup opens a checkbox menu with all assets checked on a fresh installation.
Saved selections are preserved. Unattended setup uses --share. Restart Neb after
changing its sharing file. Shell is unrestricted execution as this OS account;
asset selection controls tool exposure, not an operating-system sandbox.

  --sharing-file <path>   NEB_SHARING_FILE (~/.config/nebuchadnezzar/sharing.json)
  --backend <backend>     NEB_BACKEND (macos/windows auto-detected; Linux uses existing X11)
  --port <n>              NEB_PORT (2069)
  --host <address>        NEB_HOST (127.0.0.1)
  --token-file <path>     NEB_TOKEN_FILE (~/.config/nebuchadnezzar/token)
  --token <token>         NEB_TOKEN
  --display <:n>          NEB_DISPLAY or DISPLAY (existing Linux desktop)
  --a11y <auto|on|off>     NEB_A11Y (auto, only for a shared desktop)
  --orchestrator <url>    NEB_ORCHESTRATOR_URL (first pairing prompts for a one-time key)
  --pairing-link-file <file>  Read the complete Add device URL from a local file
  --enrollment-token-file <file>  NEB_ENROLLMENT_TOKEN_FILE (unattended pairing)
  --connector-state-file <file>  NEB_CONNECTOR_STATE_FILE
  --device-name <name>    NEB_DEVICE_NAME
  --emp                   Sever all Neb remote access and latch off
  --rearm                 Clear the EMP only while Neb is stopped
  --emp-file <path>       NEB_EMP_FILE (neb.emp beside the token)
  --open                  Open Neb's local status/preview page
  --log-level <level>     NEB_LOG_LEVEL (info)
  --help / --version
`;

export const helpFor = (service: 'computer' | 'neb') => service === 'neb' ? NEB_HELP : HELP;
