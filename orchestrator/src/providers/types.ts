// Provider contract. The orchestrator keeps no state of its own: everything about a
// computer (owner, metadata, URLs, token) lives in, and is read back from, the provider.

/** Who is asking, from Ozwell's X-Ozwell-User-* headers. */
export interface Requester {
  /** Opaque, stable user id (X-Ozwell-User-Id). Instances are scoped to it. */
  id: string;
  email?: string;
  name?: string;
  /** The calling agent's name (X-Ozwell-Agent-Name), if Ozwell sends one. */
  agentName?: string;
}

export interface Computer {
  /** Provider-generated, DNS-compatible identifier (the instance_id tools take). */
  id: string;
  /** Opaque owner string; equals Requester.id of the creator. */
  owner: string;
  /** Optional user-friendly label, metadata only. */
  displayName?: string;
  ownerEmail?: string;
  ownerName?: string;
  /** Provider-specific state, e.g. running / exited / creating. */
  status: string;
  /** Stopped (e.g. by the platform when idle) and needs start() before use. */
  stopped: boolean;
  /** Put to sleep by the idle controller: a viewer or desktop tool wakes it (restoring saved state, where the provider keeps it). */
  hibernated?: boolean;
  createdAt?: string;
  /** Base URL the orchestrator uses to reach the instance (API + MCP). */
  internalUrl?: string;
  /** Base URL given to the user/LLM for the viewer; defaults to internalUrl. */
  externalUrl?: string;
  /** The instance's access token (orchestrator use, and embedded in viewer links). */
  token?: string;
}

export interface CreateOptions {
  owner: Requester;
  displayName?: string;
  /** Use this id instead of generating one (admin CLI). Must pass validId(); an existing id is an error. */
  id?: string;
}

/** Ids both providers accept: a DNS label. */
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const validId = (id: string) => ID_PATTERN.test(id);

/** The id a create should use: the requested one (validated) or a generated one. */
export function createId(opts: CreateOptions): string {
  if (opts.id === undefined) return generateId();
  if (!validId(opts.id)) throw new Error(`invalid id ${JSON.stringify(opts.id)}: use a DNS label (${ID_PATTERN.source})`);
  return opts.id;
}

export interface Provider {
  /** Scheme(s) this provider registered under, for logs. */
  readonly scheme: string;
  /** Computers owned by `owner`. */
  list(owner: string): Promise<Computer[]>;
  /** Every computer this provider manages, for every owner (metrics/log discovery). */
  listAll(): Promise<Computer[]>;
  /** One computer by id, or null when it doesn't exist (or isn't managed by us). */
  get(id: string): Promise<Computer | null>;
  /** Create and start a computer. May return before it is ready to serve. */
  create(opts: CreateOptions): Promise<Computer>;
  /** Start a stopped computer. May return before it is ready to serve. */
  start(id: string): Promise<Computer>;
  /** Viewer origin with {id} as a DNS label, routed through Caddy's /wake check (wake.ts). */
  readonly publicUrl?: string;
  /** Save execution state if the platform can, stop the computer, and release its resources. */
  hibernate?(id: string): Promise<Computer>;
  /** hibernate() saves memory, so open applications and unsaved work survive it. */
  readonly preservesMemory?: boolean;
  /** Serialize lifecycle changes per id across every orchestrator replica sharing the
   * provider, independently of other ids. Not reentrant. */
  withLock?<T>(id: string, fn: () => Promise<T>, purpose?: 'destroy'): Promise<T>;
  /** Destroy a computer and its storage. */
  destroy(id: string): Promise<void>;
}

/** A provider factory receives the parsed PROVIDER_URI and the environment. */
export type ProviderFactory = (uri: URL, env: NodeJS.ProcessEnv) => Provider | Promise<Provider>;

/** Settings from the orchestrator's environment that every new computer gets. */
export function computerEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return env.COMPUTER_FRAME_ANCESTORS ? { OZWELL_COMPUTER_FRAME_ANCESTORS: env.COMPUTER_FRAME_ANCESTORS } : {};
}

/** DNS-label-safe id: prefix plus random lowercase base32 (no repeats needed per provider). */
export function generateId(prefix = 'ozc'): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let out = '';
  for (const b of bytes) out += alphabet[b & 31];
  return `${prefix}-${out}`;
}

/** The user as observability records it (metrics, logs, traces): the email, else the id. */
export const observedUser = (r: Requester): string => r.email || r.id;
/** The same for a computer's owner. */
export const observedOwner = (c: Computer): string => c.ownerEmail || c.owner;
