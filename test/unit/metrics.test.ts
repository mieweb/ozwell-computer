import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { availableCpus, memoryHeadroom, parseCpuMax, parseMemoryStat, parseMeminfo, parsePressure, render, setCpus, setVersion } from '../../src/metrics.js';
import { cpuPercent, perfTitle, readMetrics } from '../../web/src/metrics.js';

describe('pressure', () => {
  it('reads the stall totals from a cgroup v2 pressure file', () => {
    expect(parsePressure('some avg10=0.24 avg60=0.08 avg300=0.01 total=91862\nfull avg10=0.08 avg60=0.02 avg300=0.00 total=49775\n'))
      .toEqual({ some: 0.091862, full: 0.049775 });
    expect(parsePressure('some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')).toEqual({ some: 0 }); // older kernels: no "full" for cpu
    expect(parsePressure('')).toEqual({});
  });
});

describe('memory headroom', () => {
  const GiB = 2 ** 30;
  const meminfo = (total: number, available: number) =>
    `MemTotal:       ${total / 1024} kB\nMemFree:          1024 kB\nMemAvailable:   ${available / 1024} kB\nActive(anon):     4 kB\nHugePages_Total:       0\n`;

  it('parses /proc/meminfo and memory.stat into bytes', () => {
    expect(parseMeminfo(meminfo(8 * GiB, 2 * GiB))).toEqual({ MemTotal: 8 * GiB, MemFree: 1024 * 1024, MemAvailable: 2 * GiB, HugePages_Total: 0 });
    expect(parseMemoryStat('anon 100\nfile 200\nactive_file 50\n')).toEqual({ anon: 100, file: 200, active_file: 50 });
  });

  it('uses /proc/meminfo when no cgroup limit is visible (a Proxmox LXC, under LXCFS)', () => {
    const root = mkdtempSync(join(tmpdir(), 'ozwell-mem-'));
    writeFileSync(join(root, 'memory.max'), 'max\n');
    writeFileSync(join(root, 'memory.current'), `${7 * GiB}\n`);
    expect(memoryHeadroom(root, meminfo(8 * GiB, GiB))).toEqual({ total: 8 * GiB, available: GiB });
    expect(memoryHeadroom(null, meminfo(8 * GiB, GiB))).toEqual({ total: 8 * GiB, available: GiB });
    expect(memoryHeadroom(root, '')).toBeNull();
  });

  it('takes the tightest cgroup limit on the cgroup or its ancestors, counting page cache as free', () => {
    const root = mkdtempSync(join(tmpdir(), 'ozwell-mem-'));
    const leaf = join(root, 'docker', 'ct');
    mkdirSync(leaf, { recursive: true });
    const host = meminfo(64 * GiB, 32 * GiB);
    writeFileSync(join(leaf, 'memory.max'), `${4 * GiB}\n`);
    writeFileSync(join(leaf, 'memory.current'), `${4 * GiB}\n`); // at the limit, half of it cache
    writeFileSync(join(leaf, 'memory.stat'), `anon ${2 * GiB}\nactive_file ${GiB}\ninactive_file ${GiB / 2}\nslab_reclaimable ${GiB / 2}\n`);
    expect(memoryHeadroom(leaf, host)).toEqual({ total: 4 * GiB, available: 2 * GiB });
    writeFileSync(join(root, 'docker', 'memory.max'), `${3 * GiB}\n`); // a tighter parent, nearly full
    writeFileSync(join(root, 'docker', 'memory.current'), `${3 * GiB - GiB / 4}\n`);
    expect(memoryHeadroom(leaf, host)).toEqual({ total: 3 * GiB, available: GiB / 4 });
    expect(memoryHeadroom(leaf, meminfo(2 * GiB, GiB / 8))).toEqual({ total: 2 * GiB, available: GiB / 8 }); // LXCFS tighter still
  });

  it('exports total and available, which the toolbar shows as in use of total', async () => {
    const { body } = await render();
    expect(body).toMatch(/^ozwell_memory_total_bytes \d+$/m);
    expect(body).toMatch(/^ozwell_memory_available_bytes \d+$/m);
    const t = readMetrics('ozwell_cgroup_memory_bytes{scope="container",unit=""} 900\nozwell_memory_total_bytes 1000\nozwell_memory_available_bytes 400\n');
    expect([t.mem, t.limit]).toEqual([600, 1000]);
    const old = readMetrics('ozwell_cgroup_memory_bytes{scope="container",unit=""} 900\nozwell_cgroup_memory_limit_bytes 1000\n');
    expect([old.mem, old.limit]).toEqual([900, 1000]);
    // No /proc/meminfo: the gauges still export 0, which must not hide the cgroup readings.
    const unread = readMetrics('ozwell_cgroup_memory_bytes{scope="container",unit=""} 900\nozwell_cgroup_memory_limit_bytes 1000\nozwell_memory_total_bytes 0\nozwell_memory_available_bytes 0\n');
    expect([unread.mem, unread.limit]).toEqual([900, 1000]);
  });
});

describe('build info', () => {
  it('exports the running version as ozwell_build_info', async () => {
    setVersion('2026.11.3');
    setVersion('2026.11.4'); // a restart under a new version: only the current one
    const { body } = await render();
    expect(body).toMatch(/^ozwell_build_info\{version="2026\.11\.4"\} 1$/m);
    expect(body).not.toContain('2026.11.3');
  });
});

describe('cpu count', () => {
  it('parses cgroup v2 cpu.max', () => {
    expect(parseCpuMax('max 100000\n')).toBeNull();
    expect(parseCpuMax('200000 100000\n')).toBe(2);
    expect(parseCpuMax('150000 100000')).toBe(1.5);
  });

  it('uses the tightest quota on the cgroup or its ancestors, capped by affinity', () => {
    const root = mkdtempSync(join(tmpdir(), 'ozwell-cg-'));
    const leaf = join(root, 'lxc', 'ct');
    mkdirSync(leaf, { recursive: true });
    expect(availableCpus(leaf, 8)).toBe(8);
    writeFileSync(join(leaf, 'cpu.max'), 'max 100000\n');
    expect(availableCpus(leaf, 8)).toBe(8);
    writeFileSync(join(root, 'lxc', 'cpu.max'), '300000 100000\n');
    expect(availableCpus(leaf, 8)).toBe(3);
    writeFileSync(join(leaf, 'cpu.max'), '50000 100000\n');
    expect(availableCpus(leaf, 8)).toBe(0.5);
    expect(availableCpus(leaf, 0.25)).toBe(0.25);
    expect(availableCpus(null, 4)).toBe(4);
  });

  it('exports ozwell_cpus, or the configured override', async () => {
    expect(readMetrics((await render()).body).cpus).toBeGreaterThan(0);
    setCpus(2.5);
    expect(readMetrics((await render()).body).cpus).toBe(2.5);
    setCpus(undefined);
  });
});

describe('toolbar cpu percent', () => {
  it('normalizes by available CPUs and clamps to 0-100', () => {
    expect(cpuPercent({ cpu: 0, t: 0 }, { cpu: 3, t: 1000, cpus: 4 })).toBe(75);
    expect(cpuPercent({ cpu: 0, t: 0 }, { cpu: 5, t: 1000, cpus: 4 })).toBe(100);
    expect(cpuPercent({ cpu: 5, t: 0 }, { cpu: 0, t: 1000, cpus: 4 })).toBe(0);
    expect(cpuPercent({ cpu: 0, t: 0 }, { cpu: 0.5, t: 1000 })).toBe(50);
  });

  it('names the CPU count in the tooltip', () => {
    expect(perfTitle(4)).toMatch(/CPU is % of 4 CPUs$/);
    expect(perfTitle(1)).toMatch(/CPU is % of 1 CPU$/);
    expect(perfTitle()).not.toContain('CPU is');
  });
});
