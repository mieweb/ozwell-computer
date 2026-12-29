import { randomUUID, createHash } from 'node:crypto';
import { ApiError } from '../errors.js';
import { PrivateShell } from './shell.js';
import { PrivateBrowser } from './browser.js';

type Kind = 'browser' | 'shell';
type Args = Record<string, unknown>;
export interface Backend {
  onExit?: () => void;
  start(): Promise<void>;
  close(): Promise<void>;
  execute(args: Args): Promise<any>;
}
interface Session {
  id: string;
  owner: string;
  type: Kind;
  lastUsed: number;
  backend: Backend;
  ready: Promise<void>;
  status: 'starting' | 'ready' | 'closing';
  closing?: Promise<void>;
  pending: number;
  requests: Map<string, { hash: string; result: Promise<any>; settled: boolean }>;
  artifacts: Map<string, { source: string; content: string }>;
}

const unavailable = () => new ApiError('target_unavailable', 'No such private session for this worker');
const defaultBackend = (type: Kind) => type === 'shell' ? new PrivateShell() : new PrivateBrowser();
const describe = (s: Session) => ({
  session_id: s.id, type: s.type, status: s.status, last_used: s.lastUsed,
  viewer_url: '/#session=' + s.id,
});

function operationHash(args: Args) {
  // JSON object order (including shell env) can change on a transport retry.
  // Normalize only the cache key. Preserve array order and the original input.
  const json = JSON.stringify(args, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash('sha256').update(json).digest('hex');
}

/** Owned by a single computer. Never key a session by a transport connection or agent display name. */
export class SessionRegistry {
  private sessions = new Map<string, Session>();
  private creates = new Map<string, Session>();
  private timer: NodeJS.Timeout;

  constructor(private backend: (kind: Kind) => Backend = defaultBackend,
    private maxSessions = 8, private idleMs = 30 * 60_000) {
    this.timer = setInterval(() => this.reap(), Math.min(idleMs, 60_000));
    this.timer.unref();
  }

  private owned(owner: string, id: string) {
    const s = this.sessions.get(id);
    if (!s || s.owner !== owner || s.status === 'closing') throw unavailable();
    // Owner access includes cached retries. Previews, listings and delivery
    // to another worker's inbox deliberately bypass this check.
    s.lastUsed = Date.now();
    return s;
  }

  async create(owner: string, type: Kind, requestId: string) {
    const key = owner + '/' + requestId;
    const existing = this.creates.get(key);
    if (existing) {
      if (existing.type !== type) throw new ApiError('invalid_request', 'request_id already used for a different session type');
      await existing.ready;
      return describe(this.owned(owner, existing.id));
    }
    if (this.sessions.size >= this.maxSessions) throw new ApiError('rate_limited', 'Private session limit reached');
    const backend = this.backend(type);
    const s: Session = {
      owner, type, id: randomUUID(), lastUsed: Date.now(), backend, pending: 0,
      status: 'starting', requests: new Map(), artifacts: new Map(),
      ready: Promise.resolve().then(() => backend.start()).then(() => {
        if (s.status === 'starting') s.status = 'ready';
      }),
    };
    backend.onExit = () => { void this.remove(s).catch(() => {}); };
    this.sessions.set(s.id, s);
    this.creates.set(key, s);
    try {
      await s.ready;
      return describe(this.owned(owner, s.id));
    } catch (error) {
      await this.remove(s);
      throw error;
    }
  }

  list(owner: string | null) {
    // Only the authenticated computer viewer can inspect multiple workers.
    return { sessions: [...this.sessions.values()].filter(s => !owner || s.owner === owner)
      .map(s => ({ ...describe(s), owner: s.owner })) };
  }

  async inspect(owner: string, id: string) {
    const s = this.owned(owner, id);
    await s.ready;
    return describe(this.owned(owner, id));
  }

  async execute(owner: string, id: string, kind: Kind, args: Args, requestId?: string) {
    const s = this.owned(owner, id);
    if (s.type !== kind) throw new ApiError('invalid_request', 'Wrong session type');
    await s.ready;
    this.owned(owner, id);
    // Polls must return the latest data. Never cache screenshots, downloads,
    // cookies, file contents or output pages, even when a caller supplies a key.
    if (['list', 'read_file', 'pages', 'screenshot', 'text', 'downloads', 'download', 'get_cookies'].includes(String(args.action)) ||
        (args.action === 'output' && !args.cancel)) requestId = undefined;
    const hash = requestId && operationHash(args);
    if (requestId) {
      const previous = s.requests.get(requestId);
      if (previous) {
        if (previous.hash !== hash) throw new ApiError('invalid_request', 'request_id already used for a different operation');
        return previous.result;
      }
    }
    if (s.pending >= 16) throw new ApiError('rate_limited', 'Too many concurrent session operations');
    s.pending++;
    const result = s.backend.execute(args).finally(() => {
      s.lastUsed = Date.now();
      s.pending--;
    });
    if (requestId && hash) {
      // At most 16 operations are in flight. Never evict one still running.
      if (s.requests.size >= 32) {
        for (const [key, entry] of s.requests) {
          if (entry.settled) { s.requests.delete(key); break; }
        }
      }
      const entry = { hash, result, settled: false };
      s.requests.set(requestId, entry);
      void result.then(() => { entry.settled = true; }, error => {
        // Backends reject capacity checks before doing any work. Preserve other
        // failures because retrying an uncertain operation could repeat it.
        if (error instanceof ApiError && error.reason === 'rate_limited') s.requests.delete(requestId);
        else entry.settled = true;
      });
    }
    return result;
  }

  // Transfer immutable text, never mount another worker's directory. The receiver
  // decides whether and where to write it. New versions always get a new ID.
  share(owner: string, id: string, target: string, content: string) {
    this.owned(owner, id);
    const recipient = this.sessions.get(target);
    if (recipient?.status !== 'ready') throw unavailable();
    // Re-sending the same immutable payload to the same recipient is idempotent.
    for (const [artifact_id, copy] of recipient.artifacts) {
      if (copy.source === id && copy.content === content) return { artifact_id };
    }
    if (recipient.artifacts.size >= 16) throw new ApiError('rate_limited', 'Recipient artifact limit reached');
    const artifact_id = randomUUID();
    recipient.artifacts.set(artifact_id, { source: id, content });
    return { artifact_id };
  }

  artifact(owner: string, id: string, artifactId: string) {
    const content = this.owned(owner, id).artifacts.get(artifactId)?.content;
    if (content === undefined) throw new ApiError('target_unavailable', 'No such artifact');
    return { content };
  }

  async preview(id: string, options: { page_id?: string; job_id?: string }) {
    const s = this.sessions.get(id);
    if (s?.status !== 'ready') throw unavailable();
    // Polling by the viewer must not keep idle sessions alive.
    const select = s.type === 'browser' ? 'pages' : 'list';
    const list = await s.backend.execute({ action: select });
    const detail = s.type === 'browser'
      ? options.page_id && await s.backend.execute({ action: 'screenshot', page_id: options.page_id })
      : options.job_id && await s.backend.execute({ action: 'output', job_id: options.job_id, wait_ms: 0, tail: true });
    return { ...list, detail };
  }

  private remove(s: Session) {
    // Count a slot until the actual resources have been released, even on
    // concurrent create/close or a backend crash during startup.
    if (s.closing) return s.closing;
    s.status = 'closing';
    s.closing = s.ready.catch(() => undefined).then(() => s.backend.close()).then(() => {
      this.sessions.delete(s.id);
      for (const [key, session] of this.creates) if (session === s) this.creates.delete(key);
    }, error => {
      // Keep the slot and request key reserved. The owner or reaper can retry.
      s.closing = undefined;
      throw error;
    });
    return s.closing;
  }

  async close(owner: string, id: string) {
    const s = this.sessions.get(id);
    if (s && s.owner !== owner) throw unavailable();
    if (s) await this.remove(s);
    return { closed: true };
  }

  private reap() {
    for (const s of this.sessions.values()) {
      if (s.closing) continue;
      if (s.status === 'closing' || (!s.pending && Date.now() - s.lastUsed >= this.idleMs))
        void this.remove(s).catch(() => undefined);
    }
  }

  async dispose() {
    clearInterval(this.timer);
    const results = await Promise.allSettled([...this.sessions.values()].map(s => this.remove(s)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}
