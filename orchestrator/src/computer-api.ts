// A small client for a computer's REST API (/api/v1/...), with the computer's own token.
// Used by the admin CLI for versions, presence and in-place updates. Failures are
// InstanceErrors, classified like the MCP client's (unreachable = never reached it).
import { InstanceError, NOT_SENT, traceCarrier } from './instance-client.ts';
import type { Computer } from './providers/types.ts';

export interface UpgradeProgress { state: 'idle' | 'requested' | 'running' | 'succeeded' | 'unchanged' | 'failed' | string; at?: string | null; log?: string }

export interface UpdateStatus {
  supported: boolean;
  limitation?: string;
  current: string | null;
  latest: string | null;
  available: boolean;
  error: string | null;
  upgrade: UpgradeProgress;
}

/** Longer than the computer's 15 s limit on an update check (src/update.ts). */
export const CHECK_TIMEOUT_MS = 30_000;

export interface Participant { participant_id: string; name: string; kind: 'human' | 'agent' | string }

export class ComputerApi {
  readonly url: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(c: Pick<Computer, 'id' | 'internalUrl' | 'token' | 'status'>, timeoutMs = 10_000) {
    if (!c.internalUrl || !c.token) throw new InstanceError('target_unavailable', `computer ${c.id} is ${c.status} and not reachable`, true);
    this.url = c.internalUrl.replace(/\/+$/, '');
    this.token = c.token;
    this.timeoutMs = timeoutMs;
  }

  private async call<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, timeoutMs = this.timeoutMs, payload?: object): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`, accept: 'application/json', ...traceCarrier(),
          ...(payload ? { 'content-type': 'application/json' } : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new InstanceError('target_unavailable', `cannot reach the computer: ${(e as Error).message}`, NOT_SENT.has((e as any).cause?.code));
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      // Headers came, the body didn't (restart or timeout mid-response): retryable, not a result.
      throw new InstanceError('target_unavailable', `the computer's response was cut off: ${(e as Error).message}`);
    }
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* not JSON (e.g. a proxy page) */ }
    if (res.status === 503) throw new InstanceError('target_unavailable', 'the computer is unavailable (HTTP 503)', true);
    if (res.status === 401) throw new InstanceError('unauthenticated', 'the computer rejected its token');
    if (!res.ok) {
      const error = body?.error && typeof body.error === 'object' ? body.error : undefined;
      throw new InstanceError(error?.reason ?? 'internal', error?.message ?? `${method} ${path}: HTTP ${res.status}`, false,
        error ? { status: res.status, error } : undefined);
    }
    if (body === null || typeof body !== 'object') throw new InstanceError('target_unavailable', `${method} ${path}: no JSON in the response`);
    return body as T;
  }

  /** Installed version, from /api/v1/capabilities. */
  async version(): Promise<string> { return (await this.call<{ version: string }>('GET', '/api/v1/capabilities')).version; }
  /** People and agents on the desktop now. */
  async presence(): Promise<Participant[]> { return (await this.call<{ roster: Participant[] }>('GET', '/api/v1/presence')).roster ?? []; }
  /** Update status; an update-less computer (feature_unsupported) is reported as unsupported.
   * `timeoutMs` caps this request below the client's default (a caller's remaining budget). */
  async updateStatus(timeoutMs?: number): Promise<UpdateStatus> {
    try {
      return await this.call<UpdateStatus>('GET', '/api/v1/update', Math.min(timeoutMs ?? this.timeoutMs, this.timeoutMs));
    } catch (e) {
      if (e instanceof InstanceError && e.reason === 'feature_unsupported') {
        return { supported: false, limitation: e.message, current: null, latest: null, available: false, error: null, upgrade: { state: 'idle' } };
      }
      throw e;
    }
  }
  /** The computer allows its own check 15 s (index fetch or git ls-remote): give it more. */
  checkUpdate(): Promise<UpdateStatus> { return this.call('POST', '/api/v1/update/check', Math.max(CHECK_TIMEOUT_MS, this.timeoutMs)); }
  applyUpdate(): Promise<UpdateStatus> { return this.call('POST', '/api/v1/update/apply'); }
  /** Full capabilities, including `features.browser`. */
  capabilities(): Promise<object> { return this.call('GET', '/api/v1/capabilities'); }
  /** Set a browser cookie; the result is the cookie as stored, value included. */
  setCookie(cookie: object): Promise<object> { return this.call('PUT', '/api/v1/browser/cookies', undefined, cookie); }
  /** Delete browser cookies by name and domain (and path); the result lists them, values included. */
  deleteCookies(query: Record<string, string>): Promise<object> {
    return this.call('DELETE', `/api/v1/browser/cookies?${new URLSearchParams(query)}`);
  }
}
