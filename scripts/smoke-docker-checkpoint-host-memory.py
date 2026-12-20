#!/usr/bin/env python3
"""Observe shared Mac RSS and verify RAM continuity in a disposable Docker engine."""
import json
from pathlib import Path
import secrets
import statistics
import subprocess
import sys
import time


def run(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.PIPE).strip()


def require(condition, explanation):
    if not condition:
        raise RuntimeError(explanation)


def wait_for(sample, timeout=60):
    deadline = time.monotonic() + timeout
    while True:
        try:
            value = sample()
            if value:
                return value
        except subprocess.CalledProcessError:
            pass
        if time.monotonic() >= deadline:
            raise TimeoutError("Probe did not answer with the expected state")
        time.sleep(0.25)


def observe(lab, output):
    def inside(*args):
        return run("docker", "exec", lab, *args)

    def engine(*args):
        return inside("docker", *args)

    info = json.loads(engine("info", "--format", "{{json .}}"))
    marker = json.loads(inside("cat", "/lab/.ozwell-checkpoint-lab"))
    require(info["ID"] == marker["daemonId"], "The marker must match the private engine")
    require(engine("ps", "-q") == "", "The private engine must have no running workloads")
    helpers = [parts[0] for line in run("ps", "-axo", "pid=,comm=").splitlines()
               if len(parts := line.split(None, 1)) == 2 and parts[1].endswith("/Contents/MacOS/OrbStack Helper")]
    require(len(helpers) == 1, "Expected one OrbStack Helper process")
    result = {
        "continuity_passed": False, "host_reclamation": "inconclusive", "samples": {}, "medians": {},
        "architecture": info["Architecture"], "kernel": info["KernelVersion"], "payload_bytes": 1024**3,
        "helper_pid": int(helpers[0]), "daemon_id": info["ID"], "started_at": time.time(),
        "measurement": "OrbStack Helper RSS includes unrelated containers and Linux filesystem caches.",
    }

    def write():
        output.write_text(json.dumps(result, indent=2) + "\n")

    def sample(stage, seconds):
        rows = []
        for _ in range(seconds):
            rss = int(run("ps", "-p", helpers[0], "-o", "rss=")) * 1024
            rows.append({"time": time.time(), "rss_bytes": rss})
            time.sleep(1)
        result["samples"][stage] = rows
        result["medians"][stage] = statistics.median(r["rss_bytes"] for r in rows[-10:])
        write()
        print(f"{stage} {result['medians'][stage]/1024**2:.1f} MiB", flush=True)

    main = "ozc-mac-checkpoint-memory-" + secrets.token_hex(6)
    anchor = main + "-net"
    created = []
    try:
        sample("baseline", 15)
        engine("run", "-d", "--name", anchor, "--entrypoint", "/bin/sleep", "--read-only",
               "--cap-drop", "ALL", "alpine:3.19", "infinity")
        created.append(anchor)
        ip = engine("inspect", anchor, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}")
        code = """
const { randomBytes, createHash } = require('node:crypto');
const payload = randomBytes(1024 ** 3);
const nonce = randomBytes(32).toString('hex');
let counter = 0;
setInterval(() => counter++, 100);
require('node:http').createServer((req, res) => {
  const sha256 = createHash('sha256').update(payload).digest('hex');
  res.setHeader('connection', 'close');
  res.end(JSON.stringify({ pid: process.pid, nonce, counter, bytes: payload.length, sha256 }));
}).listen(8088, '0.0.0.0');
"""
        engine("run", "-d", "--name", main, "--network", "container:" + anchor,
               "--annotation", "org.criu.config=/opt/ozc-criu/ozwell.conf", "node:24-bookworm-slim", "node", "-e", code)
        created.append(main)

        def status():
            return json.loads(inside("wget", "-T", "10", "-qO-", f"http://{ip}:8088/"))

        before = result["before"] = wait_for(status)
        require(before["bytes"] == result["payload_bytes"], "The RAM payload must be exactly one GiB")
        sample("active", 20)
        started = time.monotonic()
        engine("checkpoint", "create", main, "memory-proof")
        result["save_ms"] = round((time.monotonic() - started) * 1000)
        state = json.loads(engine("inspect", main, "--format", "{{json .State}}"))
        stats = json.loads(engine("stats", "--all", "--no-stream", "--format", "{{json .}}", main))
        require(not state["Running"] and state["Pid"] == 0 and stats["PIDs"] == "0", "Saved payload still has processes")
        result.update(saved_state=state, saved_stats=stats)
        sample("saved", 35)
        started = time.monotonic()
        engine("start", "--checkpoint", "memory-proof", main)
        result["restore_ms"] = round((time.monotonic() - started) * 1000)
        after = result["after"] = wait_for(status)

        def advanced():
            reading = status()
            return reading if reading["counter"] > after["counter"] else None

        second = result["second_after"] = wait_for(advanced)
        require(all(before[k] == after[k] == second[k] for k in ("pid", "nonce", "bytes", "sha256")),
                "Restored process identity or RAM contents changed")
        result["continuity_passed"] = True
        sample("restored", 15)
        result["host_rss_release_bytes"] = result["medians"]["active"] - result["medians"]["saved"]
        # A shift inside the observed host variability is inconclusive.
        active = [r["rss_bytes"] for r in result["samples"]["active"][-10:]]
        saved = [r["rss_bytes"] for r in result["samples"]["saved"][-10:]]
        if min(active) > max(saved):
            result["host_reclamation"] = "observed"
        print("Guest continuity passed. Shared host RSS reclamation:", result["host_reclamation"], flush=True)
    except Exception as error:
        result["error"] = str(error)
        raise
    finally:
        result["finished_at"] = time.time()
        write()
        for name in reversed(created):
            engine("rm", "-f", "-v", name)


if __name__ == "__main__":
    if sys.platform != "darwin" or len(sys.argv) != 3 or not sys.argv[1].startswith("ozc-mac-checkpoint-"):
        raise SystemExit("Usage on Mac: smoke-docker-checkpoint-host-memory.py <owned lab container> <results.json>")
    observe(sys.argv[1], Path(sys.argv[2]))
