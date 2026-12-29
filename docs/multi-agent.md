# Concurrent workers on one computer

Use a private shell for commands and a private browser for web automation. Both
keep running while another worker or a person drives the X11 desktop. A worker
needs a desktop lease only when it wants to change that shared desktop or read
its clipboard or browser credentials.

## Run it

The default configuration keeps the single-user API and viewer. To opt in on a
native Linux Docker host, run these commands from the checkout.

```sh
npm ci
make build
node scripts/browser-seccomp.mjs
export COMPOSE_FILE=compose.yml:compose.sessions.yml
docker compose up -d --build
```

Provide the instance token through the normal secret configuration or read the
generated token privately from `/var/lib/ozwell-computer/token` inside the
container. Multi-agent mode omits generated tokens from the startup log.
`GET /api/v1/capabilities` reports `features.multi_agent.available`.

The override sets `OZWELL_COMPUTER_MULTI_AGENT=true` (also available as
`--multi-agent`). It limits the computer to four CPUs and 4 GiB by default
and puts browser data on a 512 MiB tmpfs. Adjust `OZWELL_COMPUTER_CPU_LIMIT`
and `OZWELL_COMPUTER_MEMORY_LIMIT` for the workload. The setup script verifies
a pinned Moby seccomp profile and allows the three namespace calls Chromium
needs to run its sandbox. Review that change before deploying it. Authentication
and built-in VNC are required. `--no-exec` disables both private backends.

Private shells require a systemd host with cgroup controls, a tmpfs at
`/run`, Landlock, seccomp, a recent `setpriv` with Landlock support and permission
to launch and stop transient units through noninteractive sudo. The container
provides the user-space dependencies. A bare service with `NoNewPrivileges=yes`
cannot elevate to launch the sandbox. Some emulators lack Landlock even when
the host kernel supports it. Chromium needs a non-root service user, working
user namespaces and a sandbox-capable installation. Session startup fails
when its prerequisites are missing. There is no fallback to the desktop shell
or the person's Chromium profile.

## Trust and routing

One instance belongs to one user. The trusted host selects a stable, unique
`X-Ozwell-Worker-Id` for each run or worker (1–128 ASCII letters, digits,
underscores or hyphens). Send it on **every** request, including MCP
initialization, reconnects and DELETE. Reuse it only for that worker. Keep
the bearer token, header selection and viewer login outside model-controlled
arguments. A display name is for presence only.

- Direct calls use the instance bearer token. Anyone holding that token has
  host authority, including the ability to select a different worker.
- Through the [orchestrator](../orchestrator/README.md), the host supplies
  its PSK, the verified `X-Ozwell-User-Id` and the worker header. Add
  `instance_id` to each proxied call. Workers can list and inspect their user's
  computers. The host handles provisioning, lifecycle actions and delivery of
  the token-bearing login URL to the human. The proxy checks the computer's
  isolation acknowledgement before sending a worker tool call.
- The signed-in computer owner can inspect every private session in the
  **Sessions** tab. The relative `viewer_url` in a session result selects a
  session after login. It grants no access by itself. Previews show a job's
  output or a page screenshot and cannot send commands.

Treat shared desktop control as privileged. An authorized driver can interact
with a terminal or other apps on the desktop, and the image's desktop account
has sudo. The lease prevents conflicting input. Use separate computers for
mutually untrusted users, independent full desktops or separate trust domains.
Workers can still change the same record on a remote site. Coordinate those
writes in the application.

## Upgrade existing clients

Upgrade the computer and orchestrator in either order. Keep the existing
mode and headers for legacy clients. They continue to use the
[legacy catalog](mcp-tools.json) without a worker ID or desktop lease.
The default `--print-mcp-tools` export keeps that contract even when the
deployment has `OZWELL_COMPUTER_MULTI_AGENT=true`.

Enable worker requests only after both components support them. Send them
to an opted-in computer. The [worker catalog](mcp-tools.multi-agent.json)
is available with `--print-mcp-tools --multi-agent`. The orchestrator selects
a catalog per request using the trusted worker header. Cache tool lists
separately by mode. A legacy client cannot drive a computer switched to
multi-agent mode, even if it has a cached copy of the old tools.

Run `make build && npm run mcp-tools` to regenerate both exports. See the
[orchestrator settings](../orchestrator/README.md#how-it-works) for custom
allowlists.

## Start and resume work

For direct HTTP, POST the same argument object to
`/api/v1/sessions/<tool_name>` with the host headers and JSON content type.
These are example direct calls from a trusted host.

```sh
session() {
  curl -fsS "$COMPUTER_URL/api/v1/sessions/$1" \
    -H "Authorization: Bearer $COMPUTER_TOKEN" \
    -H "X-Ozwell-Worker-Id: $WORKER_ID" \
    -H 'Content-Type: application/json' -d "$2"
}
session create_session '{"type":"shell","request_id":"build-1"}'
session create_session '{"type":"browser","isolation":"private","request_id":"research-1"}'
session list_sessions '{}'
```

Keep the returned `session_id` and use `get_session` with that ID to reconnect.
Creating with the same request ID returns the same live session. Give mutating
shell and browser actions a stable `request_id` on retry. The server remembers
up to 32 recent mutations per session, including in-flight requests. Polls and
screenshots always return current state. Do not blindly retry a remote write
after losing its outcome. Verify the page or job first.

| Tool | Example arguments after replacing the IDs |
| --- | --- |
| `shell_session` | `{"session_id":"…","action":"run","command":"printf hello","wait_ms":0,"request_id":"run-1"}` |
| `shell_session` | `{"session_id":"…","action":"output","job_id":"…","stdout_offset":0,"stderr_offset":0,"wait_ms":1000}` |
| `browser_session` | `{"session_id":"…","action":"pages"}` |
| `browser_session` | `{"session_id":"…","action":"navigate","page_id":"…","url":"https://example.com/"}` |
| `browser_session` | `{"session_id":"…","action":"screenshot","page_id":"…"}` |
| `share_artifact` | `{"session_id":"…","target_session_id":"…","content":"test summary"}` |
| `read_artifact` | `{"session_id":"…","artifact_id":"…"}` |
| `close_session` | `{"session_id":"…"}` |

**Shell.** Each session gets a separate unprivileged Linux identity, private
home and temporary directory, and an empty starting environment apart from
basic shell settings. Commands cannot create network sockets or connect to
X11, D-Bus or the browser bridge. Use `cwd` and `env` per job. For persistent
state, start `sh -i` with `pty: true`, then send `input` with a job ID and
`text`. Use `list` and poll `output` with the returned byte offsets. Pass
`cancel: true` to stop the job's initial process group and its PTY launcher.
An interactive shell can start other process groups. To stop every process in
the private shell, call `close_session`. This also ends the session’s other
jobs and discards its workspace. Limits include eight running jobs, 32
retained jobs, 512 KiB per output stream, one CPU, 512 MiB memory,
64 tasks and a 24-hour maximum unit lifetime.

**Files.** Use `read_file` and `write_file` actions within the shell workspace
for UTF-8 files up to 512 KiB. Writes replace the target atomically. For
exchange, send an immutable text artifact to one specific recipient session.
The recipient reads it with its own session ID and the returned artifact ID.
Changed content creates a new version. The receiver chooses whether to use it.
Treat content as untrusted. Each recipient can hold 16 artifacts of up to
65,536 characters. There is no shared writable directory.

**Browser.** Each session starts a clean, sandboxed, headless Chromium with
its own pages, profile, storage and downloads. HTTP(S) traffic goes through
a proxy that resolves public destinations and connects to the checked IP.
Loopback and private networks are unavailable. Use `new_page`, `pages` and
`close_page` to manage up to eight pages. At capacity, `new_page` returns
`rate_limited`. Close a page and retry with the same request ID.
Use the page ID for `navigate`,
`click`, `fill`, `press`, `text` and `screenshot`. Omission works only with
one page. Use `downloads` and `download` for up to eight downloads with a
16 MiB total limit. A listed download may still be transferring. If retrieval
times out after 20 seconds, retry with the same download ID. The transfer and
browser stay open. Pending downloads and previews share a limit of two reads.
Cookie actions are scoped to this session. Only transfer
sign-in data with the user's explicit authorization. The shared browser cookie
tools remain separate and retain their ambiguous-profile errors.

**Cleanup.** A computer admits eight private sessions. An idle session is
reaped after 30 minutes, including unattended jobs. Owner access resets the
timer, including artifact reads, sends and cached retries. Listing sessions,
viewer previews and incoming artifacts leave the timer unchanged. Poll ongoing
work and call `close_session` when done. Closing the transport allows reconnection.
Closing the session, losing its backend or restarting the server discards
its state. On `target_unavailable`, check `list_sessions` before creating a
replacement. On `rate_limited`, finish existing work or close unused sessions.

## Drive the shared desktop

1. Call `computer_status` to see the driver, expiry and queue length.
   `acquire_computer` returns a new `lease_id` or immediately reports
   `desktop_busy`. Alternatively call `wait_for_computer` with `timeout_ms`
   (30 seconds by default, at most ten minutes). A wait queues only that
   worker. Cancel the request to withdraw.
2. After each grant, call `screenshot`, `list_windows`, `get_ui_tree` or
   `find_element`. Anyone authorized to observe can do so while another driver
   works. Only a fresh observation by the current driver enables input.
3. Send `lease_id` on controlled MCP calls, or `X-Ozwell-Lease-Id` on the
   corresponding direct desktop HTTP requests. This covers input, window
   changes, GUI launches, theme changes, clipboard reads and writes, shared
   Chromium cookie access and mutating accessibility actions. Launches are
   limited to `chromium` and `thunar` without arguments. Legacy unrestricted
   execution, PTYs, file APIs, URL opening, log/trace reads and update actions
   are unavailable in multi-agent mode.
4. Verify the result while holding the lease. Controlled requests refresh its
   30-second lifetime. A host doing a longer verification can explicitly call
   `renew_computer_lease` with the ID. Call `release_computer` with the same
   ID before waiting on a worker that needs desktop control.
5. On `stale_lease`, reacquire and observe again. Discard old screenshot and
   accessibility handles. Never replay queued input from the previous grant.
   Expiry, release, termination of the worker's last MCP session, display loss
   and human takeover invalidate the grant. A silent transport failure is
   bounded by the lease lifetime.

The viewer starts passive. **Take control** immediately preempts automation
and releases held input. **Return control** admits the next waiting worker.
An idle viewer disconnects and pauses control and session preview polling.
Input reconnects the same tab with its viewer ID and any human reservation.
If the controlling tab disappears, automation stays paused. An authenticated
viewer can take control again and explicitly return it.

## Verify

Run `npm run typecheck`, `npm run test:unit` and the orchestrator checks from
[AGENTS.md](../AGENTS.md). With the opt-in Compose profile running, run
`npx vitest run --project integration test/integration/sessions.test.ts`.
Run the complete legacy suite separately on the default profile.

For the overlap and sandbox checks, run `node scripts/test-private-sessions.mjs`
as the service user in a built checkout on a compatible Linux host. It uses
a local fixture origin and a synchronization barrier so neither navigation can
complete until both have started. It also exercises a stuck shell supervisor,
PTY cancellation and cleanup. The script accepts `--shell-only` for hosts
without Chromium.

### Check rolling upgrades

CI runs the public MCP SDK against the single-user baseline and the current
code. It tests both computers directly and all four combinations of computer
and orchestrator versions. The servers use loopback, a temporary filesystem,
a simulated provider and a pointer handler that never touches a real display.

To reproduce it, use a separate checkout of commit `4833997` as `$BASELINE`.
In both checkouts, run `npm ci`, `npm ci --prefix orchestrator` and
`npm run build`. Then run the following in the current checkout.

```sh
npm run test:mcp-compat -- "$BASELINE"
```

To test a host's own MCP client and tool registry, append its trusted local
checkout as a second argument. Install its locked dependencies first. The
runner imports `connectMcpServer` and `assembleTools` from its `src/index.js`
and uses that checkout as the working directory for SDK resolution. Run
each client version separately.
