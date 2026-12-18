import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Lifecycle } from './state.js';

// Scheduled scrapes must leave an idle desktop eligible for hibernation. So must the
// orchestrator asking whether an update is available before it saves an idle computer:
// reading the update status, and checking the release source, change nothing.
const passiveReads = new Set(['/health', '/api/v1/metrics', '/api/v1/logs/entries', '/api/v1/traces', '/api/v1/update']);

function excluded(req: FastifyRequest) {
  const path = req.routeOptions.url;
  if (!path) return false;
  if (path === '/api/v1/lifecycle' || path.startsWith('/api/v1/lifecycle/')) return true;
  if (req.method === 'POST' && path === '/api/v1/update/check') return true;
  return (req.method === 'GET' || req.method === 'HEAD') && passiveReads.has(path);
}

interface RequestWork {
  begin(): () => void;
  established(): void;
  terminal(): void;
  transportEnded(): void;
  replying(): void;
  observeReply(fn: () => void): () => void;
}
const requestWork = new AsyncLocalStorage<RequestWork>();

/** SDK dispatch can outlive its HTTP adapter (notably disconnected MCP calls). */
export async function retainRequestWork<T>(fn: () => Promise<T>): Promise<T> {
  const finish = requestWork.getStore()?.begin();
  try { return await fn(); } finally { finish?.(); }
}

/**
 * A server-sent event stream has started: from here the request stops holding the computer
 * awake. SSE has no channel back, so a client that vanished (a sleeping laptop, a dropped
 * network) can't be detected, and the keepalives make every hop look busy. Setting up the
 * stream (opening it counts as activity) is held like any request, so a prepare can't slip
 * in before it starts. Called by openSse() and before the MCP SDK takes over GET /mcp,
 * whose handler stays pending for the stream's whole life.
 */
export function streamEstablished(): void {
  requestWork.getStore()?.established();
}

type Work = (this: FastifyInstance, ...args: any[]) => any;
const hookNames = ['onRequest', 'preParsing', 'preValidation', 'preHandler', 'preSerialization', 'onSend', 'onError'] as const;

/**
 * Register after auth and before routes. Transport closure does not cancel work.
 *
 * Each route's handler and its own hooks are tracked until they settle, even after an
 * early reply or a disconnect. Hooks added with `app.addHook` are not wrapped (Fastify
 * offers no public way to), so they are tracked only until the response is sent: an
 * app-level hook must not keep working after it replies; put such work in a route's own
 * hooks or handler. (retainRequestWork() doesn't help there: an app-level hook has no
 * tracking context unless a wrapped hook ran before it.)
 */
export function registerLifecycle(app: FastifyInstance, lifecycle: Lifecycle, authDisabled: boolean) {
  const reservations = new WeakMap<FastifyRequest, RequestWork>();
  const wrap = (fn: Work, handler = false): Work => function (...args) {
    const state = reservations.get(args[0]);
    if (!state) return fn.apply(this, args);
    const finish = state.begin();
    const settle = () => {
      stopReply();
      if (handler) state.terminal();
      finish();
    };
    const last = args.length - 1;
    const callback = !handler && typeof args[last] === 'function' ? args[last] : undefined;
    let returned = false;
    let replied = false;
    // Callback hooks may legally send an early reply instead of calling done.
    // Observe send, rather than close: disconnect does not complete that work.
    const stopReply = callback ? state.observeReply(() => {
      replied = true;
      if (returned) settle();
    }) : () => {};
    if (callback) args[last] = (...values: any[]) => { try { return callback(...values); } finally { settle(); } };
    try {
      const result = requestWork.run(state, () => fn.apply(this, args));
      returned = true;
      if (result && typeof result.then === 'function') {
        stopReply();
        return Promise.resolve(result).finally(settle);
      }
      if (!callback || replied) settle();
      return result;
    } catch (error) { settle(); throw error; }
  };
  // onRoute is public Fastify API. Keep each function's receiver, return value, promise
  // and callback convention: forcing them into async functions would change callback
  // hooks and hijacked WebSocket/SSE responses.
  app.addHook('onRoute', (route) => {
    route.handler = wrap(route.handler, true);
    for (const name of hookNames) {
      const hooks = route[name] as Work | Work[] | undefined;
      if (hooks) (route as unknown as Record<string, unknown>)[name] = Array.isArray(hooks) ? hooks.map((hook) => wrap(hook)) : wrap(hooks);
    }
  });
  app.addHook('onSend', (req, reply, payload, done) => {
    // Also covers validation failures and prehandlers that reply without calling
    // the handler. A still-running wrapped hook/handler keeps its execution pin.
    const state = reservations.get(req);
    state?.replying();
    state?.terminal();
    // Drain control-plane keep-alives before saving the guest, including this response.
    if (lifecycle.admissionClosed) {
      reply.header('connection', 'close');
      app.server.closeIdleConnections();
    }
    done(null, payload);
  });
  app.addHook('onError', (req, _reply, _error, done) => { reservations.get(req)?.terminal(); done(); });
  app.addHook('onRequest', async (req, reply) => {
    if (excluded(req)) return;
    // Signed file routes call admit after checking their HMAC.
    if (req.routeOptions.url === '/files/*') return;
    if (authDisabled || req.authSource) admit(req, reply);
  });
  return admit;

  function admit(req: FastifyRequest, reply: FastifyReply) {
    const path = req.routeOptions.url;
    const upgrade = req.headers.upgrade?.toLowerCase() === 'websocket';
    // The orchestrator reaps unused MCP sessions. Let teardown finish before
    // preparing, without restarting the idle grace period for an absent user.
    const countActivity = !(path === '/mcp' && req.method === 'DELETE');
    // Only WebSockets count as connections; event streams are released once they start
    // (streamEstablished).
    let leave = lifecycle.enter(upgrade, countActivity);
    let released = false;
    let executions = 0;
    let terminal = false;
    let transportEnded = false;
    let streaming = false;
    const replyObservers = new Set<() => void>();
    const release = () => {
      if (!released && (streaming || (terminal && transportEnded && executions === 0))) {
        released = true;
        leave();
      }
    };
    const state: RequestWork = {
      begin() {
        // A delayed SDK callback must acquire admission again if its adapter has
        // already finished, and must fail before starting if prepare won the race.
        if (released && !streaming) {
          leave = lifecycle.enter(false, countActivity);
          released = false;
        }
        executions++;
        let finished = false;
        return () => {
          if (finished) return;
          finished = true;
          executions--;
          release();
        };
      },
      terminal() { terminal = true; release(); },
      established() { streaming = true; release(); },
      transportEnded() { transportEnded = true; release(); },
      replying() { for (const fn of [...replyObservers]) fn(); },
      observeReply(fn) { replyObservers.add(fn); return () => { replyObservers.delete(fn); }; },
    };
    reservations.set(req, state);
    const eventTarget = upgrade ? req.raw.socket : reply.raw;
    const finish = () => {
      eventTarget.removeListener('close', finish);
      if (!upgrade) reply.raw.removeListener('finish', finish);
      state.transportEnded();
    };
    eventTarget.once('close', finish);
    if (!upgrade) reply.raw.once('finish', finish);
    if (eventTarget.destroyed) finish();
  }
}
