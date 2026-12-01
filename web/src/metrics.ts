// Toolbar metrics from the Prometheus endpoint; pure so unit tests can import it.

export type Metrics = { cpu?: number; cpus?: number; mem?: number; limit?: number; vnc?: number };
export type Sample = Metrics & { t: number };

/**
 * The few series the toolbar shows, from Prometheus text format. Memory is what's in use
 * (page cache counts as free) out of what the computer can use, as the low-memory alert
 * measures it; without those series (no /proc/meminfo) it's the cgroup's usage and limit.
 */
export function readMetrics(text: string): Metrics {
  const out: Metrics = {};
  let total: number | undefined;
  let available: number | undefined;
  for (const line of text.split('\n')) {
    if (line.startsWith('#')) continue;
    const m = /^(\w+)(\{[^}]*\})? (\S+)$/.exec(line);
    if (!m) continue;
    const [, name, labels = '', value] = m;
    const v = Number(value);
    if (name === 'ozwell_cgroup_cpu_seconds_total') out.cpu = v;
    else if (name === 'ozwell_cpus') out.cpus = v;
    else if (name === 'ozwell_cgroup_memory_bytes' && labels.includes('scope="container"')) out.mem = v;
    else if (name === 'ozwell_cgroup_memory_limit_bytes') out.limit = v;
    else if (name === 'ozwell_memory_total_bytes') total = v;
    else if (name === 'ozwell_memory_available_bytes') available = v;
    else if (name === 'ozwell_vnc_sent_bytes_total') out.vnc = v;
  }
  // Unset unlabelled gauges are exported as 0 (prom-client), so 0 means "unknown" here.
  if (total && available !== undefined) {
    out.mem = total - available;
    out.limit = total;
  }
  return out;
}

/** CPU use between two samples as 0-100% of the available CPUs (older servers lack ozwell_cpus: 1 CPU). */
export function cpuPercent(prev: { cpu: number; t: number }, now: { cpu: number; t: number; cpus?: number }): number {
  const pct = ((now.cpu - prev.cpu) / ((now.t - prev.t) / 1000) / (now.cpus || 1)) * 100;
  return Math.min(100, Math.max(0, pct));
}

/** Tooltip for the toolbar readout, naming the CPU count when the server reports it. */
export function perfTitle(cpus?: number): string {
  const base = 'Container resource use (from /api/v1/metrics); Mem is in use, not counting page cache, of what the container can use';
  return cpus ? `${base}; CPU is % of ${+cpus.toFixed(2)} CPU${cpus === 1 ? '' : 's'}` : base;
}
