import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { closeIfUnresponsive } from '../../src/liveness.js';

async function pair(autoPong: boolean) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  const accepted = once(wss, 'connection');
  const client = new WebSocket(`ws://127.0.0.1:${(wss.address() as { port: number }).port}`, { autoPong });
  client.on('error', () => {});
  const [server] = (await accepted) as [WebSocket];
  return { wss, client, server };
}

describe('closeIfUnresponsive', () => {
  it('terminates a peer that stops answering pings, and keeps one that answers', async () => {
    const dead = await pair(false);
    const alive = await pair(true);
    try {
      closeIfUnresponsive(dead.server, 50);
      closeIfUnresponsive(alive.server, 50);
      const [code] = await once(dead.server, 'close');
      expect(code).toBe(1006); // terminated, not a clean close
      await new Promise((r) => setTimeout(r, 300));
      expect(alive.server.readyState).toBe(WebSocket.OPEN);
    } finally {
      for (const p of [dead, alive]) { p.client.terminate(); p.wss.close(); }
    }
  });
});
