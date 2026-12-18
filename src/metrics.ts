// Prometheus metrics: Node process defaults, container/unit memory from cgroup v2,
// per-command RSS from /proc, and application counters/gauges.
import { readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, eventLoopMonitoringPrecision: 20 });

const counter = (name: string, help: string, labelNames: string[] = []) =>
  new client.Counter({ name, help, labelNames, registers: [registry] });
const gauge = (name: string, help: string, labelNames: string[] = []) =>
  new client.Gauge({ name, help, labelNames, registers: [registry] });
const histogram = (name: string, help: string, buckets: number[], labelNames: string[] = []) =>
  new client.Histogram({ name, help, buckets, labelNames, registers: [registry] });

export const m = {
  vncSessions: gauge('ozwell_vnc_sessions', 'Open VNC (RFB) sessions'),
  vncBytes: counter('ozwell_vnc_sent_bytes_total', 'Bytes sent to VNC clients'),
  vncUpdates: counter('ozwell_vnc_updates_total', 'FramebufferUpdate messages sent'),
  vncEncodeSeconds: histogram('ozwell_vnc_update_seconds', 'Time to capture and encode one FramebufferUpdate',
    [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1]),
  mcpSessions: gauge('ozwell_mcp_sessions', 'Open MCP sessions'),
  mcpToolCalls: counter('ozwell_mcp_tool_calls_total', 'MCP tool calls', ['tool', 'outcome']),
  sseClients: gauge('ozwell_sse_clients', 'Open /api/v1/events streams'),
  screenshotSeconds: histogram('ozwell_screenshot_seconds', 'Screenshot capture + encode time',
    [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5], ['format']),
  httpSeconds: histogram('ozwell_http_request_duration_seconds', 'HTTP request duration',
    [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 10], ['method', 'route', 'status']),
  xConnected: gauge('ozwell_x_connected', '1 when the X display is connected'),
  presence: gauge('ozwell_presence_participants', 'Presence participants', ['kind']),
};

// ---- memory from the environment (collected at scrape time)

/** cgroup v2 directory of the whole container (parent of PID 1's init.scope under systemd), or null. */
function containerCgroup(): string | null {
  try {
    const line = readFileSync('/proc/1/cgroup', 'utf8').split('\n').find((l) => l.startsWith('0::'));
    if (!line) return null;
    let p = line.slice(3).trim();
    if (p.endsWith('/init.scope')) p = dirname(p);
    return join('/sys/fs/cgroup', p);
  } catch {
    return null;
  }
}
const cgroupRoot = containerCgroup();

const readNum = (f: string): number | null => {
  try {
    const v = readFileSync(f, 'utf8').trim();
    return v === 'max' ? null : Number(v);
  } catch {
    return null;
  }
};

new client.Gauge({
  name: 'ozwell_cgroup_memory_bytes',
  help: 'cgroup v2 memory.current; scope="container" for the whole container, unit=<systemd unit> per service',
  labelNames: ['scope', 'unit'],
  registers: [registry],
  collect() {
    this.reset();
    if (!cgroupRoot) return;
    const total = readNum(join(cgroupRoot, 'memory.current'));
    if (total !== null) this.set({ scope: 'container', unit: '' }, total);
    try {
      for (const u of readdirSync(join(cgroupRoot, 'system.slice'))) {
        if (!u.endsWith('.service')) continue;
        const v = readNum(join(cgroupRoot, 'system.slice', u, 'memory.current'));
        if (v) this.set({ scope: 'unit', unit: u }, v);
      }
    } catch { /* no system.slice (not under systemd) */ }
  },
});

new client.Gauge({
  name: 'ozwell_cgroup_memory_peak_bytes',
  help: 'cgroup v2 memory.peak (high-water mark since the cgroup was created)',
  labelNames: ['scope', 'unit'],
  registers: [registry],
  collect() {
    this.reset();
    if (!cgroupRoot) return;
    const total = readNum(join(cgroupRoot, 'memory.peak'));
    if (total !== null) this.set({ scope: 'container', unit: '' }, total);
    try {
      for (const u of readdirSync(join(cgroupRoot, 'system.slice'))) {
        if (!u.endsWith('.service')) continue;
        const v = readNum(join(cgroupRoot, 'system.slice', u, 'memory.peak'));
        if (v) this.set({ scope: 'unit', unit: u }, v);
      }
    } catch { /* ignore */ }
  },
});

new client.Gauge({
  name: 'ozwell_cgroup_memory_stat_bytes',
  help: 'Container cgroup memory.stat: anon (process memory; what leaks and OOMs) vs file (page cache, reclaimable)',
  labelNames: ['type'],
  registers: [registry],
  collect() {
    this.reset();
    if (!cgroupRoot) return;
    try {
      const stat = readFileSync(join(cgroupRoot, 'memory.stat'), 'utf8');
      for (const t of ['anon', 'file', 'kernel', 'shmem', 'sock']) {
        const v = new RegExp(`^${t} (\\d+)$`, 'm').exec(stat)?.[1];
        if (v !== undefined) this.set({ type: t }, Number(v));
      }
    } catch { /* ignore */ }
  },
});

new client.Counter({
  name: 'ozwell_cgroup_cpu_seconds_total',
  help: 'CPU time used by the whole container (cgroup v2 cpu.stat usage_usec)',
  registers: [registry],
  collect() {
    this.reset();
    if (!cgroupRoot) return;
    try {
      const usec = /^usage_usec (\d+)$/m.exec(readFileSync(join(cgroupRoot, 'cpu.stat'), 'utf8'))?.[1];
      if (usec) this.inc(Number(usec) / 1e6);
    } catch { /* ignore */ }
  },
});

/** CPUs from a cgroup v2 cpu.max ("<quota> <period>" or "max <period>"), or null when unlimited. */
export function parseCpuMax(text: string): number | null {
  const [quota, period] = text.trim().split(/\s+/);
  if (quota === 'max' || !Number(quota) || !Number(period)) return null;
  return Number(quota) / Number(period);
}

/** The directory and each of its parents, up to the filesystem root. */
const ancestors = (p: string): string[] => (dirname(p) === p ? [p] : [p, ...ancestors(dirname(p))]);

/** CPUs available: the tightest cpu.max quota on the cgroup or its ancestors, capped by scheduler affinity. */
export function availableCpus(cgroup: string | null, parallelism = availableParallelism()): number {
  const quotas = (cgroup ? ancestors(cgroup) : []).map((p) => {
    try {
      return parseCpuMax(readFileSync(join(p, 'cpu.max'), 'utf8'));
    } catch {
      return null; // no cpu controller here (e.g. the namespace root)
    }
  });
  return Math.min(parallelism, ...quotas.filter((q) => q !== null));
}

/** Seconds stalled per kind from a cgroup v2 *.pressure file ("some|full avg10=… total=<usec>"). */
export function parsePressure(text: string): Partial<Record<'some' | 'full', number>> {
  const out: Partial<Record<'some' | 'full', number>> = {};
  for (const m of text.matchAll(/^(some|full) .*\btotal=(\d+)/gm)) out[m[1] as 'some' | 'full'] = Number(m[2]) / 1e6;
  return out;
}

new client.Counter({
  name: 'ozwell_cgroup_pressure_seconds_total',
  help: 'Time the container was stalled on a resource (cgroup v2 pressure stall information): kind="some" when at ' +
    'least one task waited, "full" when all did. rate() is the share of time stalled (0-1)',
  labelNames: ['resource', 'kind'],
  registers: [registry],
  collect() {
    this.reset();
    if (!cgroupRoot) return;
    for (const resource of ['cpu', 'memory', 'io']) {
      let text: string;
      try { text = readFileSync(join(cgroupRoot, `${resource}.pressure`), 'utf8'); } catch { continue; } // no PSI (kernel psi=0)
      for (const [kind, seconds] of Object.entries(parsePressure(text))) this.inc({ resource, kind }, seconds);
    }
  },
});

const buildInfo = new client.Gauge({
  name: 'ozwell_build_info',
  help: 'Always 1; the version label is the running ozwell-computer version',
  labelNames: ['version'],
  registers: [registry],
});
/** Record the running version (the server calls this once at startup). */
export const setVersion = (version: string) => { buildInfo.reset(); buildInfo.set({ version }, 1); };

let cpusOverride: number | undefined;
/** Use an admin-supplied CPU capacity instead of the detected one (config `cpus`). */
export const setCpus = (n: number | undefined) => { cpusOverride = n; };

new client.Gauge({
  name: 'ozwell_cpus',
  help: 'CPUs available to the container (OZWELL_COMPUTER_CPUS, else cgroup v2 cpu.max quota, else scheduler affinity); divide CPU rates by this for a 0-100% figure',
  registers: [registry],
  collect() {
    this.set(cpusOverride ?? availableCpus(cgroupRoot));
  },
});

new client.Gauge({
  name: 'ozwell_cgroup_memory_limit_bytes',
  help: 'cgroup v2 memory.max of the container (0 when unlimited or not visible, as in a Proxmox LXC; see ozwell_memory_total_bytes)',
  registers: [registry],
  collect() {
    this.reset();
    const v = cgroupRoot ? readNum(join(cgroupRoot, 'memory.max')) : null;
    if (v !== null) this.set(v);
  },
});

/** "Key: <n> kB" lines of /proc/meminfo, in bytes. */
export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of text.matchAll(/^(\w+):\s+(\d+)(?: kB)?$/gm)) out[m[1]] = Number(m[2]) * (m[0].endsWith('kB') ? 1024 : 1);
  return out;
}

/** "key <n>" lines of a cgroup v2 memory.stat, in bytes. */
export function parseMemoryStat(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of text.matchAll(/^(\w+) (\d+)$/gm)) out[m[1]] = Number(m[2]);
  return out;
}

const readText = (f: string): string => {
  try { return readFileSync(f, 'utf8'); } catch { return ''; }
};

/**
 * Memory the computer has (total) and can still use before reclaim fails and the OOM
 * killer runs (available): the tightest of /proc/meminfo and every memory.max on its
 * cgroup and the ancestors it can see. The limit isn't always on the computer's own
 * cgroup: a Proxmox LXC's is on the parent of the cgroup namespace (invisible, so
 * memory.max reads "max"), but LXCFS shows it as MemTotal in /proc/meminfo. For a cgroup
 * with a limit, available is the limit minus what's in use, counting page cache and
 * reclaimable slab as free, as the kernel's MemAvailable does. Null without /proc/meminfo.
 */
export function memoryHeadroom(cgroup: string | null, meminfo: string): { total: number; available: number } | null {
  const info = parseMeminfo(meminfo);
  if (info.MemTotal === undefined) return null;
  let total = info.MemTotal;
  let available = info.MemAvailable ?? info.MemFree ?? 0;
  for (const p of cgroup ? ancestors(cgroup) : []) {
    const limit = readNum(join(p, 'memory.max'));
    const current = readNum(join(p, 'memory.current'));
    if (limit === null || current === null) continue;
    const s = parseMemoryStat(readText(join(p, 'memory.stat')));
    const reclaimable = (s.active_file ?? 0) + (s.inactive_file ?? 0) + (s.slab_reclaimable ?? 0);
    total = Math.min(total, limit);
    available = Math.min(available, Math.max(0, limit - current + Math.min(reclaimable, current)));
  }
  return { total, available: Math.min(available, total) };
}

let headroomCache: { at: number; data: ReturnType<typeof memoryHeadroom> } | null = null;
const headroom = () => {
  if (!headroomCache || Date.now() - headroomCache.at > 500) {
    headroomCache = { at: Date.now(), data: memoryHeadroom(cgroupRoot, readText('/proc/meminfo')) };
  }
  return headroomCache.data;
};

new client.Gauge({
  name: 'ozwell_memory_total_bytes',
  help: 'Memory the container can use: the lower of its tightest cgroup memory.max and /proc/meminfo MemTotal ' +
    '(under LXCFS, the LXC\'s limit). Present even when no cgroup limit is visible, unlike ozwell_cgroup_memory_limit_bytes',
  registers: [registry],
  collect() {
    this.reset();
    const h = headroom();
    if (h) this.set(h.total);
  },
});

new client.Gauge({
  name: 'ozwell_memory_available_bytes',
  help: 'Memory the container can still use without swapping or OOM kills (page cache counts as free, as in MemAvailable): ' +
    'the lower of /proc/meminfo MemAvailable and each cgroup limit\'s headroom. 1 - available/total is the share in use',
  registers: [registry],
  collect() {
    this.reset();
    const h = headroom();
    if (h) this.set(h.available);
  },
});

/** Executable name from argv[0] (the comm/Name field can be a thread name like "MainThread"). */
function commandName(pid: string): string | null {
  try {
    const argv0 = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0];
    if (!argv0) return null;
    const base = argv0.split('/').pop()!.split(' ')[0];
    return base.replace(/:$/, '') || null;
  } catch {
    return null;
  }
}

/**
 * Per command name: PSS (shared pages split between sharers, so sums are meaningful for
 * multi-process apps like browsers), RSS, and peak RSS (VmHWM), for processes this user can read.
 */
function processMemory(): Map<string, { pss: number; rss: number; hwm: number; count: number }> {
  const out = new Map<string, { pss: number; rss: number; hwm: number; count: number }>();
  let pids: string[] = [];
  try { pids = readdirSync('/proc').filter((p) => /^\d+$/.test(p)); } catch { return out; }
  for (const pid of pids) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const name = commandName(pid) ?? /^Name:\s+(.+)$/m.exec(status)?.[1] ?? '?';
      const rss = Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1] ?? 0) * 1024;
      const hwm = Number(/^VmHWM:\s+(\d+) kB$/m.exec(status)?.[1] ?? 0) * 1024;
      if (!rss) continue; // kernel threads
      let pss = rss;
      try { pss = Number(/^Pss:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? rss / 1024) * 1024; } catch { /* keep rss */ }
      const e = out.get(name) ?? { pss: 0, rss: 0, hwm: 0, count: 0 };
      e.pss += pss; e.rss += rss; e.hwm += hwm; e.count++;
      out.set(name, e);
    } catch { /* exited or not readable */ }
  }
  return out;
}

let procCache: { at: number; data: ReturnType<typeof processMemory> } | null = null;
const procMem = () => {
  if (!procCache || Date.now() - procCache.at > 500) procCache = { at: Date.now(), data: processMemory() };
  return procCache.data;
};

new client.Gauge({
  name: 'ozwell_process_pss_bytes', help: 'Proportional set size summed by command name (shared pages split between processes)', labelNames: ['command'], registers: [registry],
  collect() { this.reset(); for (const [k, v] of procMem()) this.set({ command: k }, v.pss); },
});
new client.Gauge({
  name: 'ozwell_process_resident_bytes', help: 'Resident memory summed by command name (double-counts shared pages)', labelNames: ['command'], registers: [registry],
  collect() { this.reset(); for (const [k, v] of procMem()) this.set({ command: k }, v.rss); },
});
new client.Gauge({
  name: 'ozwell_process_resident_peak_bytes', help: 'Peak resident memory (VmHWM) summed by command name', labelNames: ['command'], registers: [registry],
  collect() { this.reset(); for (const [k, v] of procMem()) this.set({ command: k }, v.hwm); },
});
new client.Gauge({
  name: 'ozwell_processes', help: 'Process count by command name', labelNames: ['command'], registers: [registry],
  collect() { this.reset(); for (const [k, v] of procMem()) this.set({ command: k }, v.count); },
});

export async function render(): Promise<{ body: string; contentType: string }> {
  return { body: await registry.metrics(), contentType: registry.contentType };
}
