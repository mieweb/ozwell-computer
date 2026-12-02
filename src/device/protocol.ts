import type { DesktopSessionStatus } from '../session.js';

export const DEVICE_PROTOCOL = 1;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const HEARTBEAT_MS = 15_000;

export interface ComputerDeviceStatus {
  name: string;
  platform: string;
  hostname: string;
  backend: 'x11' | 'macos' | 'windows';
  user: { id: string; name: string };
  session: DesktopSessionStatus;
  shell_available: boolean;
  /** Optional for compatibility with previously enrolled protocol-v1 daemons. */
  shared_assets?: Array<'desktop' | 'shell' | 'files'>;
  desktop_available?: boolean;
  files_available?: boolean;
  tools: string[];
  lease: DesktopLease | null;
  coordination?: { completion_unknown: boolean };
  features?: Record<string, { available: boolean; limitation?: string }>;
}

export interface DesktopLease {
  id: string;
  owner: string;
  fence: number;
  expires_at: number;
}

export type DeviceRequest =
  | { type: 'request'; id: string; action: 'call'; name: string; arguments: Record<string, unknown>; caller_id: string; lease_id?: string; fence?: number }
  | { type: 'request'; id: string; action: 'acquire'; caller_id: string; ttl_ms: number }
  | { type: 'request'; id: string; action: 'renew'; caller_id: string; lease_id: string; fence: number; ttl_ms: number }
  | { type: 'request'; id: string; action: 'release'; caller_id: string; lease_id: string; fence: number };

export interface DeviceResult {
  type: 'result';
  id: string;
  result?: unknown;
  error?: { reason: string; message: string };
}

export type OrchestratorFrame =
  | { type: 'challenge'; nonce: string }
  | { type: 'ready'; device_id: string; connection_id: string }
  | DeviceRequest;

export type ConnectorFrame =
  | { type: 'hello'; protocol: 1; device_id: string; signature: string }
  | { type: 'status'; status: ComputerDeviceStatus }
  | DeviceResult;

/** Exact bytes signed by the enrolled connector; names and metadata confer no authority. */
export function deviceHelloPayload(deviceId: string, nonce: string): string {
  return `ozwell-device-v1\n${deviceId}\n${nonce}`;
}
