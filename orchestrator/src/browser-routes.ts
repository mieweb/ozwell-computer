// Browser cookie API of one computer, for a trusted backend acting for the computer's owner
// (e.g. Ozwell handing a user's WebChart session to their browser). Same auth as /mcp:
// the PSK plus X-Ozwell-User-Id. Bodies carry cookie values, so they are never logged.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ComputerApi } from './computer-api.ts';
import { InstanceError } from './instance-client.ts';
import type { Provider } from './providers/types.ts';
import { requesterOf } from './server.ts';

/** One cookie set or delete: up to 10 s for the browser to connect, then two calls of up
 * to 15 s each (src/browser/bridge.ts), plus margin. Deletes are one exact path, so bounded. */
const COOKIE_TIMEOUT_MS = 50_000;

const STATUS: Record<string, number> = {
  invalid_request: 400, permission_denied: 403, target_unavailable: 404,
  computer_stopped: 409, feature_unsupported: 501,
};

function statusOf(e: InstanceError): number {
  if (e.unreachable) return 503;
  // The computer rejected the orchestrator's own token: not the caller's fault.
  if (e.reason === 'unauthenticated') return 502;
  return STATUS[e.reason] ?? 500;
}

export function registerBrowserRoutes(app: FastifyInstance, provider: Provider) {
  /** The requester's computer, ready for API calls; others' computers look missing. */
  const owned = async (req: FastifyRequest): Promise<ComputerApi> => {
    const { id } = req.params as { id: string };
    const c = await provider.get(id);
    if (!c || c.owner !== requesterOf(req)!.id) throw new InstanceError('target_unavailable', `no computer ${id}`);
    if (c.stopped) throw new InstanceError('computer_stopped', `computer ${id} is stopped; start it first`);
    return new ComputerApi(c, COOKIE_TIMEOUT_MS);
  };

  const respond = async (reply: FastifyReply, fn: () => Promise<object>) => {
    reply.header('cache-control', 'no-store');
    try {
      return reply.send(await fn());
    } catch (e) {
      const err = e instanceof InstanceError ? e : new InstanceError('internal', 'browser cookie request failed');
      // The computer's own answer passes through unchanged (e.g. feature_unsupported with its feature).
      if (err.upstream) return reply.code(err.upstream.status).send({ error: err.upstream.error });
      return reply.code(statusOf(err)).send({ error: { reason: err.reason, message: err.message } });
    }
  };

  app.get('/instances/:id/capabilities', (req, reply) => respond(reply, async () => (await owned(req)).capabilities()));
  app.put('/instances/:id/browser/cookies', (req, reply) =>
    respond(reply, async () => (await owned(req)).setCookie((req.body ?? {}) as object)));
  app.delete('/instances/:id/browser/cookies', (req, reply) => respond(reply, async () => {
    const { name, domain, path } = req.query as Record<string, string | undefined>;
    // An exact path keeps a delete to one cookie (and so within the timeout); the computer validates it.
    if (!name || !domain || path === undefined) throw new InstanceError('invalid_request', 'name, domain and path are required');
    return (await owned(req)).deleteCookies({ name, domain, path });
  }));
}
