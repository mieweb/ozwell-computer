import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DeviceBroker } from '@mieweb/neb/device/broker';
import { DeviceConnector } from '@mieweb/neb/device/connector';
import { DESKTOP_TOOLS, FILE_TOOLS, SHELL_TOOLS } from '@mieweb/neb/device/session-info';
import type { ComputerDeviceStatus } from '@mieweb/neb/device/protocol';
import { applianceSession } from './appliance-session.js';
import { buildMcp } from './mcp/server.js';
import type { AppContext } from './server.js';

/** The VM's browser, files and shell all run inside this same X11 session. */
const applianceTools = new Set(['get_cookies', 'set_cookie', 'delete_cookie', 'update_computer', ...SHELL_TOOLS, ...FILE_TOOLS]);

export async function connectorOrigin(stateFile: string, configured?: string): Promise<string | undefined> {
  if (configured) return configured;
  let state: string;
  try { state = await readFile(stateFile, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const identity = JSON.parse(state) as { origin?: unknown };
  if (typeof identity.origin !== 'string' || !identity.origin) throw new Error('Invalid appliance connector identity');
  return identity.origin;
}

export async function applianceConnector(ctx: AppContext, env: NodeJS.ProcessEnv) {
  const stateFile = env.OZWELL_COMPUTER_CONNECTOR_STATE_FILE || join(dirname(ctx.config.tokenFile), 'device.json');
  const origin = await connectorOrigin(stateFile, env.OZWELL_COMPUTER_ORCHESTRATOR_URL);
  if (!origin) return;
  const name = env.OZWELL_COMPUTER_DEVICE_NAME || hostname();
  const broker = new DeviceBroker(stateFile + '.lease.json', async () => { ctx.desktop.x.require(); },
    () => ctx.config.exec, () => ctx.config.exec,
    tool => tool !== 'update_computer' || !!ctx.updater, applianceTools);
  // Request-scoped transports call into the already-running appliance desktop. There is no
  // loopback HTTP credential, secondary listener, or independent X connection.
  async function withClient<T>(caller: string, work: (client: Client) => Promise<T>): Promise<T> {
    const server = buildMcp(ctx, () => ({ id: 'device:' + caller, name: caller.slice(0, 64), kind: 'agent' }));
    const client = new Client({ name: 'ozwell-computer', version: ctx.version });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(b);
      await client.connect(a);
      return await work(client);
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  }

  let inventory: string[] | undefined;
  async function status(): Promise<Omit<ComputerDeviceStatus, 'coordination' | 'lease'>> {
    inventory ??= await withClient('inventory', async client => {
      const { tools } = await client.listTools();
      return tools.map(t => t.name).filter(name =>
        (name === 'get_session' || DESKTOP_TOOLS.has(name) || applianceTools.has(name)) && (name !== 'update_computer' || ctx.updater));
    });
    const info = applianceSession(ctx);
    return {
      name, platform: process.platform, hostname: hostname(), backend: info.backend, user: info.user,
      session: { state: info.state, session_id: info.session_id, session_generation: info.session_generation },
      shared_assets: [...info.shared_assets], desktop_available: info.desktop_available,
      shell_available: info.shell_available, files_available: info.files_available,
      tools: inventory,
    };
  }
  const connector = new DeviceConnector({
    url: origin, stateFile, name, runtime: {
      log: ctx.log, broker, status,
      call: (tool, args, caller) => withClient(caller, client => client.callTool({ name: tool, arguments: args }, undefined, { timeout: 11 * 60_000 })),
    },
  });
  return { connector, broker };
}
