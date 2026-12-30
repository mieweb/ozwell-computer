import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import type { DeviceStore } from '../src/device-store.ts';
import type { Command } from '../src/device-hub.ts';

export const identity = () => generateKeyPairSync('ed25519');
export async function enroll(store: DeviceStore, owner: string) {
  const pair = identity();
  const { token } = await store.issueEnrollment(owner);
  const record = await store.enroll(token, pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'Test machine');
  return { ...pair, id: record.device_id };
}

// Uses the production handshake over a real socket. Never controls a host.
export async function connect(origin: string, device: Awaited<ReturnType<typeof enroll>>,
  handle: (cmd: Command) => unknown = cmd => cmd.name) {
  const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/device/v1/connect');
  const [raw] = await once(ws, 'message');
  const { nonce } = JSON.parse(raw.toString());
  const signature = sign(null, Buffer.from(`ozwell-device-v1\n${device.id}\n${nonce}`), device.privateKey);
  ws.send(JSON.stringify({ type: 'hello', protocol: 1, device_id: device.id, signature: signature.toString('base64url') }));
  const ready = await Promise.race([once(ws, 'message'), once(ws, 'close')]);
  if (typeof ready[0] === 'number') throw Error('Connection rejected');
  ws.on('message', async raw => {
    const frame = JSON.parse(raw.toString());
    const result = await handle(frame);
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'result', id: frame.id, result }));
  });
  ws.send(JSON.stringify({ type: 'status', status: {
    name: 'Fixture', platform: 'linux', backend: 'x11', hostname: 'fixture',
    shared_assets: ['desktop', 'shell'], viewer: { control: true }, tools: ['screenshot', 'click', 'type_text', 'run_command'],
  } }));
  return ws;
}
