import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { ToolDef } from './mcp.ts';
import type { Requester } from './providers/types.ts';
import { DeviceHub } from './device-hub.ts';
import { DeviceError } from './device-store.ts';

const id = { device_id: { type: 'string', description: 'Registered device ID from list_devices' } };
const lease = { lease_id: { type: 'string' }, fence: { type: 'integer', minimum: 0 } };
const ttl = { ttl_ms: { type: 'integer', minimum: 1000, maximum: 300000, description: 'Lease lifetime, default 60000 ms' } };
const def = (name: string, description: string, properties: Record<string, unknown>, required: string[]): ToolDef =>
  ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } });

export const deviceTools: ToolDef[] = [
  def('list_devices', 'List your registered devices, including offline registrations, OS session availability, advertised tools and desktop lease status.', {}, []),
  def('device_status', 'Read the latest inventory for one device. Offline inventory is historical; desktop readiness and shell availability are separate.', id, ['device_id']),
  def('acquire_device', 'Acquire the device desktop lease for this caller before desktop or accessibility mutations. Keep its lease_id and fence for device_call. Independent shell calls do not require this desktop lease.', { ...id, ...ttl }, ['device_id']),
  def('renew_device', 'Renew this caller\'s desktop lease before it expires. An expired or replaced lease must be acquired again.', { ...id, ...lease, ...ttl }, ['device_id', 'lease_id', 'fence']),
  def('release_device', 'Release this caller\'s desktop lease. Does not cancel work already admitted by the local broker.', { ...id, ...lease }, ['device_id', 'lease_id', 'fence']),
  def('device_call', 'Call one advertised computer MCP tool through its device connector. Desktop mutations require this caller\'s lease_id and fence. Never blindly replay completion_unknown.', {
    ...id, name: { type: 'string', description: 'Advertised computer MCP tool name' },
    arguments: { type: 'object', additionalProperties: true }, ...lease,
  }, ['device_id', 'name']),
];
const names = new Set(deviceTools.map(tool => tool.name));
export const isDeviceTool = (name: string) => names.has(name);

const target = z.object({ device_id: z.string().min(1).max(128) });
const leaseFields = { lease_id: z.string().min(1).max(256), fence: z.number().int().nonnegative() };
const ttlMs = z.number().int().min(1000).max(300000).default(60000);

/** Caller labels are supplied by the trusted PSK holder in this pilot, not by tool arguments. */
export const deviceCaller = (user: Requester) => `${encodeURIComponent(user.id)}/${encodeURIComponent(user.agentName ?? 'agent')}`;

export async function executeDeviceTool(hub: DeviceHub, user: Requester, name: string, args: unknown): Promise<unknown> {
  const caller_id = deviceCaller(user);
  try {
    switch (name) {
      case 'list_devices': z.object({}).strict().parse(args); return { devices: await hub.list(user.id) };
      case 'device_status': { const a = target.strict().parse(args); return hub.status(user.id, a.device_id); }
      case 'acquire_device': {
        const a = target.extend({ ttl_ms: ttlMs }).strict().parse(args);
        return hub.request(user.id, a.device_id, { action: 'acquire', caller_id, ttl_ms: a.ttl_ms });
      }
      case 'renew_device': {
        const a = target.extend({ ...leaseFields, ttl_ms: ttlMs }).strict().parse(args);
        return hub.request(user.id, a.device_id, { action: 'renew', caller_id, lease_id: a.lease_id, fence: a.fence, ttl_ms: a.ttl_ms });
      }
      case 'release_device': {
        const a = target.extend(leaseFields).strict().parse(args);
        return hub.request(user.id, a.device_id, { action: 'release', caller_id, lease_id: a.lease_id, fence: a.fence });
      }
      case 'device_call': {
        const a = target.extend({ name: z.string().min(1).max(128), arguments: z.record(z.string(), z.unknown()).default({}), lease_id: leaseFields.lease_id.optional(), fence: leaseFields.fence.optional() }).strict().parse(args);
        if ((a.lease_id === undefined) !== (a.fence === undefined)) throw new DeviceError('invalid_request', 'lease_id and fence must be supplied together');
        return hub.request(user.id, a.device_id, { action: 'call', caller_id, name: a.name, arguments: a.arguments, ...(a.lease_id ? { lease_id: a.lease_id, fence: a.fence } : {}) });
      }
      default: throw new DeviceError('invalid_request', 'unknown device tool');
    }
  } catch (error) {
    if (error instanceof z.ZodError) throw new DeviceError('invalid_request', error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    throw error;
  }
}

export async function callDeviceTool(hub: DeviceHub, user: Requester, name: string, args: unknown) {
  try {
    const result = await executeDeviceTool(hub, user, name, args);
    // Preserve computer images and structured tool errors rather than JSON-wrapping MCP content.
    if (name === 'device_call' && result && typeof result === 'object' && Array.isArray((result as any).content)) return result;
    return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? null) }] };
  } catch (error) {
    const known = error instanceof DeviceError;
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: { reason: known ? error.reason : 'internal', message: known ? error.message : 'device operation failed' } }) }] };
  }
}

export function buildDeviceMcp(hub: DeviceHub, user: Requester, version: string): Server {
  const server = new Server({ name: 'ozwell-device-orchestrator', version }, {
    capabilities: { tools: {} }, instructions: 'Use list_devices to discover registered devices. Check OS session state separately from shell availability. Acquire and renew a device lease for desktop mutations; pass its lease_id and fence to device_call. Do not retry mutations with unknown completion.',
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: deviceTools }));
  server.setRequestHandler(CallToolRequestSchema, async req => callDeviceTool(hub, user, req.params.name, req.params.arguments ?? {}));
  return server;
}
