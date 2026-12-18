// Detects WebSocket peers that vanished without closing (a laptop that went to sleep, a
// network that dropped): no close ever arrives, so without this the socket, the session
// behind it and the presence it holds would stay until TCP gives up, which can take tens
// of minutes. Browsers answer pings themselves, even for a tab whose scripts are frozen.
//
// This only finds dead peers. Keeping a quiet connection alive through proxies is not its
// purpose: the viewer disconnects itself when idle (web/src/session.ts).
import type { WebSocket } from 'ws';

export const PING_MS = 30_000;

/** Ping every intervalMs; a peer that hasn't answered the previous ping is terminated. */
export function closeIfUnresponsive(ws: WebSocket, intervalMs = PING_MS) {
  let answered = true;
  ws.on('pong', () => { answered = true; });
  const timer = setInterval(() => {
    if (ws.readyState !== 1) return;
    if (!answered) { ws.terminate(); return; }
    answered = false;
    ws.ping();
  }, intervalMs);
  timer.unref();
  ws.once('close', () => clearInterval(timer));
}
