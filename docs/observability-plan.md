# Observability plan: orchestrator and instances

The Orchestrator source paths in this plan refer to [mieweb/ozwell](https://github.com/mieweb/ozwell/pull/1). The appliance providers, alert rules, dashboards and rollout scripts are maintained in this repository.

Status: plan with decisions recorded. Phases 0–8 are implemented (`telemetry.ts`, `metrics.ts`, `operations.ts`,
`instrument-provider.ts`, `internal-server.ts`, `log-puller.ts` in `packages/orchestrator/src/`; `journal.ts`, `routes/logs.ts`,
`trace-context.ts` in the instance's `src/`; `orchestrator/Dockerfile` and `orchestrator/deploy/`).
The "Later" items are not.

## Goals

1. **Operation timing.** Measure each provider operation end to end, from the first
   request until the result is usable. That means create (enqueue to `/health` 204),
   start (request to ready), destroy (request to gone), and list/get.
2. **Instance metrics.** Scrape every known instance's existing Prometheus endpoint.
3. **Logs** from every known instance and the orchestrator, pulled so that instances
   don't need to know where logs go.
4. **Distributed tracing** for every MCP tool call, rooted in the orchestrator.

## Decisions

| Topic | Decision |
|---|---|
| Packaging | New `orchestrator/Dockerfile` + `orchestrator/compose.yml` (its config files in `orchestrator/deploy/`), which always runs the observability services on one default network. The docker:// provider is an optional override, `orchestrator/compose.docker.yml`. |
| Host | The stack runs on the same host as the orchestrator. |
| Backends | VictoriaMetrics, VictoriaLogs, VictoriaTraces, vmagent, Grafana. |
| OTel Collector | None. The SDK exports OTLP directly to VictoriaLogs and VictoriaTraces. |
| Metrics transport | All metrics are pulled by vmagent. The orchestrator exposes `/metrics`, and there is no OTLP metrics push. |
| Instance scrape auth | An orchestrator scrape proxy adds the instance token. |
| Operation completion | A background readiness watcher. |
| Computer lookups | Desktop tools use a cached lookup (running computers only), revalidated when a call fails without reaching the computer (refused, 503, 401) and after 1 h. Real lookups stay `get` operations; `ozwell_orchestrator_computer_cache_total{result}` counts hits, misses and revalidations. Management tools always ask the provider. |
| Operation persistence | In memory only. In-flight operations are lost on orchestrator restart. |
| Operation ↔ trace | Operation spans are separate traces; tool-call spans link to them. |
| Phase timing | Yes: enqueue, provision, boot. |
| Observed time-to-ready | Yes. |
| Operation timeout | 10 minutes, configurable. |
| Instance logs | Pulled through a new `/api/v1/logs/entries`, a gatewayd-compatible subset implemented with `journalctl` (not the gatewayd package, not `sd-journal`). Journal Export Format forwarded to VictoriaLogs `/insert/journald/upload`. Polling only. Older instances without the route are skipped and re-checked. |
| Journal access | `ozwell-computer.service` gets `SupplementaryGroups=systemd-journal`, in the image and the `.deb` alike. The `desktop` user's processes (agent commands, the terminal) can read the whole journal as a result, including on bare metal: accepted. |
| Log units | All journald units are collected. Dashboards filter to `ozwell-computer.service` by default. |
| Cursor on restart | Resume from "now". A small gap is acceptable. |
| Drain before destroy | No. |
| Logs as an MCP tool | No. |
| Orchestrator logs | stdout and OTLP to VictoriaLogs, with trace ids. |
| Instance tracing | `traceparent` is propagated and `trace_id` added to instance logs. Computers also record spans that continue it into a bounded buffer served at `GET /api/v1/traces` (OTLP JSON); the log puller forwards them to VictoriaTraces tagged `ozwell.instance_id` (workstream 4, #64). No relay: computers never push. |
| Propagation | `traceparent` HTTP header plus `params._meta.traceparent`. |
| Sampling | 100%, configurable. |
| Tool argument capture | Full arguments, except credentials: `set_cookie`'s `value` is replaced with `[REDACTED]` (`observedArgs` in `packages/orchestrator/src/mcp.ts`). Tool results, including `get_cookies` and `delete_cookie` cookie values, are never logged or traced. PHI handling (anonymization) is a later layer. |
| Computer metadata | An info metric (`ozwell_orchestrator_computer_info`), not labels on scraped series, so metadata changes never split a computer's series. Dashboards aggregate per `instance_id`, which also merges series split before this change. |
| User identity | Email (`X-Ozwell-User-Email`, or the computer's stored owner email); the user id only when there is no email. Access is still enforced by user id. |
| `/internal/*` security | A separate port and listener (`ORCHESTRATOR_INTERNAL_PORT`), not exposed publicly. Off loopback it requires a bearer token (`ORCHESTRATOR_INTERNAL_TOKEN`), which vmagent sends. |
| Compose networks | `compose.yml` has only its default network, with no computers on it. `compose.docker.yml` puts docker:// computers on their own `ozwell-computers` network, shared only with the orchestrator. |
| opensource-server pull path | Same path as MCP traffic: public HTTPS unless `internal=ip`. |
| Metric cardinality | No limits for now. Revisit if series growth becomes a problem. |
| Grafana auth | Local admin only, with credentials set in compose. Dashboards are committed to the repo and read-only in the UI. |
| Grafana access | Grafana publishes its own dedicated port (`GRAFANA_PORT`, default 3000). The existing external reverse proxy handles routing and TLS. The orchestrator does not proxy Grafana. |
| Alerting | Grafana Alerting only (no vmalert, no Alertmanager), declarative: rules, contact point, notification policy and templates in `orchestrator/deploy/grafana/provisioning/alerting/`, read at Grafana startup. Email only for now, SMTP from `.env` (`GF_SMTP_*`), recipients `ALERT_EMAIL_TO`. Notifications only: no paging. Grouped by `alertname` and `provider`. Every rule has `severity` (`critical`/`warning`) for routing later. Per-computer rules are gated on `up{job="orchestrator"}` instead of inhibition, and keep their state while it is down. What each alert means: `docs/alerts.md`. Alerts carry `instance_id`, never owner emails or tool arguments; emails link to the Instance drill-down. |
| Replicas | One orchestrator replica, two briefly during an update: `docker rollout orchestrator` (docker-rollout plugin) starts the new one, then the old one drains. Caddy (`proxy`) owns port 8090 and retries refused connections on the other replica. Computer logs may be pulled twice for the few seconds of overlap. |
| Retention | Metrics 30 days, logs 14 days, traces 7 days. |
| LLM access (RCA) | One MCP server, `grafana/mcp-grafana` (pinned), as `grafana-mcp` in `orchestrator/compose.yml`, over Streamable HTTP. Not the VictoriaMetrics/Logs/Traces MCP servers, and the backends are unchanged. Metrics through the VictoriaMetrics datasource, logs through VictoriaLogs (mcp-grafana's Loki tools speak LogsQL to it), traces through a Tempo datasource on VictoriaTraces' Tempo API (its trace tools are Tempo-only). See "LLM access for root-cause analysis" below. |
| LLM access: credentials | One shared Grafana Viewer service account (`mcp`), with a token minted on every `docker compose up` by the one-shot `grafana-mcp-token` and older tokens revoked; nothing set by hand. Callers authenticate to grafana-mcp with a separate token, `MCP_GRAFANA_SERVER_TOKEN` from `.env`. No per-person attribution for now. |
| LLM access: read-only | `--disable-write`, `--disable-api`, only the tool categories RCA needs, and a Viewer token. |
| LLM access: publishing | Like Grafana: grafana-mcp publishes its own port (`GRAFANA_MCP_PORT`, default 8000) on loopback, and the external reverse proxy handles routing and TLS. Not through `proxy` (Caddy is there for orchestrator rollouts), never on the computers network. It accepts only `Host` values for that port on loopback plus `GRAFANA_MCP_ALLOWED_HOSTS`. |

## Current state (summary)

- The orchestrator (`packages/orchestrator/src/cli.ts`, `server.ts`, `mcp.ts`) runs on Fastify 5
  with pino JSON logs to stdout. It has no metrics and no OpenTelemetry, and it is
  deployed as a systemd unit.
- Per-tool-call logging (`mcp.ts:163`, `:213`) uses `deps.log`, which `cli.ts` never
  sets, so it is never emitted.
- Readiness is decided only by the orchestrator: `isReady` / `waitReady`
  (`mcp.ts:86-112`) poll `GET {internalUrl}/health`.
- Instances expose `prom-client` metrics at `GET /api/v1/metrics` on port 8080. The
  endpoint needs the per-instance token.
- Instances run systemd as PID 1 and log to journald. No HTTP endpoint exposes logs.

## Architecture

```
┌───────────────────────────── orchestrator host (compose) ─────────────────────────────┐
│ orchestrator                                                                          │
│  public :8090   POST /mcp, GET /health                                                │
│  internal :8091 GET /metrics, /sd, /instances/:id/metrics                             │
│  OTel SDK ──OTLP traces──► VictoriaTraces                                             │
│           ──OTLP logs────► VictoriaLogs                                               │
│  log puller ──GET instance /api/v1/logs/entries──► VictoriaLogs (journald/upload)     │
│                                                                                       │
│ vmagent ──scrape──► :8091/metrics, :8091/instances/*/metrics (via http_sd :8091/sd)   │
│         ──remote write──► VictoriaMetrics                                             │
│ Grafana :3000 (published; external reverse proxy routes + terminates TLS)            │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

Everything is opt-in. With no OTLP endpoints set, no internal port and no log-ship URL,
the orchestrator behaves as it does today.

## Configuration

| Var | Purpose |
|---|---|
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | VictoriaTraces OTLP endpoint. Unset disables tracing export. |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | VictoriaLogs OTLP endpoint. Unset disables orchestrator log export. |
| `OTEL_SERVICE_NAME` | Default `ozwell-computer-orchestrator`. |
| `OTEL_TRACES_SAMPLER` / `_ARG` | Default `parentbased_traceidratio` / `1.0`. |
| `ORCHESTRATOR_INTERNAL_HOST` / `_PORT` | Internal listener. Default `127.0.0.1` / unset (disabled). The compose file sets `0.0.0.0:8091` on its network. |
| `ORCHESTRATOR_INTERNAL_TOKEN` | Bearer token the internal listener requires. Required unless it is on loopback; required by `compose.yml`, which gives vmagent the same value. |
| `ORCHESTRATOR_SD_ADDRESS` | `host:port` vmagent reaches the internal listener at, used as `__address__` in `/sd` targets. Default: the internal host and port. Compose sets `orchestrator:8091`. |
| `ORCHESTRATOR_LOG_SHIP_URL` | VictoriaLogs journald ingest (`…/insert/journald/upload`). Unset disables the instance log puller. |
| `ORCHESTRATOR_LOG_POLL_MS` | Default 5000. |
| `ORCHESTRATOR_OP_TIMEOUT_MS` | Default 600000. |

## Workstream 1: Operation timing

### Model

An **operation** is one logical intent (`create`, `start`, `destroy`, `list` or `get`)
whose lifetime is independent of the tool calls that observe it.

- An operation starts when the provider call is issued.
- It completes when its terminal condition is first observed:
  - create and start: `/health` returns 204.
  - destroy: `get` returns not-found.
  - list and get: the call returns.
- Failure means a provider error, a failed or dead status, or the timeout.

### Implementation

1. **`packages/orchestrator/src/operations.ts`: `OperationTracker`.**
   - Keeps an in-memory map `instanceId → {op, provider, startedAt, phase, span}`. On
     orchestrator restart, in-flight operations are dropped, by decision.
   - `begin()` opens an `operation.<op>` span **as its own root trace**. The tool-call
     spans that start or observe the operation carry a **span link** to it. That way a
     tool-call trace stays short, and the operation trace shows the full
     create-to-ready duration.
   - Metrics, using the Prometheus registry served on `/metrics`:
     - `ozwell_orchestrator_operation_duration_seconds{provider,operation,outcome}`,
       a histogram from 0.1 s to 900 s with exemplars carrying the operation trace id.
     - `ozwell_orchestrator_operation_phase_seconds{provider,operation,phase}`, where
       phase is one of:
       - `enqueue`: the provider API call.
       - `provision`: until the provider reports running or online.
       - `boot`: until `/health` returns 204.
     - `ozwell_orchestrator_operations_total{provider,operation,outcome}`.
     - `ozwell_orchestrator_operations_in_flight{provider,operation}`.
     - `ozwell_orchestrator_time_to_ready_observed_seconds{provider}`, measured from
       create until the first tool call that returns `ready:true`. This helps tune
       `CREATE_WAIT_MS`.
2. **Background readiness watcher.** Every in-flight create and start is polled by the
   tracker every 1.5 s, using the existing `isReady`, with capped concurrency. It
   records the provision → boot transition and completion, independently of client
   polling. It gives up at `ORCHESTRATOR_OP_TIMEOUT_MS`.
3. **Hook points.**
   - The `mcp.ts` management tool handlers call `begin` and `observe`.
   - The opensource-server `starting` dedupe map reuses the existing operation, so a
     repeated start doesn't create a second one.
   - `instrumentProvider(provider)` wraps every provider method with a span and times
     list and get. No per-provider changes are needed.

## Workstream 2: Instance metrics scrape

All scrape routes are served **only on the internal listener**.

1. **Service discovery.** `GET /sd` returns Prometheus `http_sd` JSON built from
   `provider.list()`, cached for about 15 s. It returns one target per running instance,
   with labels:
   - `instance_id` and `provider` only. These go on every scraped series, and a label that
     changes starts new series, so metadata isn't put here. The owner (email), display name
     and creation time are `ozwell_orchestrator_computer_info{instance_id, user,
     display_name, created_at} 1` on the orchestrator's `/metrics`, joined in queries on
     `instance_id`.
   - `__metrics_path__=/instances/<id>/metrics`
   - `__address__=orchestrator:8091`
   - Failures are counted for alerting: `ozwell_orchestrator_sd_requests_total{outcome}`
     (`ok`, `error`) and, for the listing `/sd` shares with the computer metadata,
     `ozwell_orchestrator_computer_listings_total{provider,outcome}`.
2. **Scrape proxy.** `GET /instances/:id/metrics` fetches
   `{internalUrl}/api/v1/metrics` with the instance bearer token (timeout 10 s) and
   streams the response back. It returns 404 for an unknown instance and 503 for a
   stopped or unreachable one.
   - It uses the same URL as MCP traffic: the public HTTPS URL for opensource-server
     unless `internal=ip` is set.
3. **Orchestrator metrics.** `GET /metrics` uses `prom-client`, or the OTel Prometheus
   exporter if that is simpler with the SDK. It includes the default process metrics,
   the operation metrics and the tool-call metrics.
4. **vmagent.** One `http_sd_configs` job against `/sd`, plus a static job for
   `/metrics`. It runs with no `sample_limit` for now.
5. **Self-monitoring.** Static jobs `victoriametrics`, `victorialogs`, `victoriatraces`
   and `vmagent` scrape the stack's own `/metrics`, for alerts on disk space, read-only
   storage, dropped rows and the remote-write backlog.

## Workstream 3: Logs

### Orchestrator

- Wire `deps.log` in `cli.ts` (`app.log.child({component:'mcp'})`).
- Tool-call log lines include the tool name and the **full arguments**, by decision, with credentials (`set_cookie`'s `value`) redacted.
  - Exception: screenshot and image payloads in *results* are replaced by their size,
    to keep log volume sane.
  - Tokens are still redacted: auth headers, the instance token, and the viewer
    `?token=` URLs.
- pino keeps writing to stdout. `@opentelemetry/instrumentation-pino` adds
  `trace_id`/`span_id` and sends records over OTLP to VictoriaLogs.
- The admin CLI (`bin/admin`, see `orchestrator/README.md`) preloads the same
  `telemetry.ts`: its audit lines (`component: admin`, one per create, delete and update,
  with the operator) and its `admin <command>` / `provider.*` spans reach VictoriaLogs
  and VictoriaTraces when the OTLP endpoints are set, as the service
  `ozwell-computer-admin`. It is a separate process, so its
  operations are not in the orchestrator's operation metrics.

### Instances (pull)

1. **New instance route: `GET /api/v1/logs/entries`, a gatewayd-compatible subset.**
   It speaks the [`systemd-journal-gatewayd`](https://www.freedesktop.org/software/systemd/man/latest/systemd-journal-gatewayd.service.html)
   `/entries` API rather than a custom protocol, implemented by running `journalctl` with
   `execFile`. Options considered and rejected:
   - Running the real gatewayd behind a proxy. The package (`systemd-journal-remote`)
     pins `libsystemd-shared`, so installing it upgrades systemd on live computers. It
     also needs enable-on-upgrade logic in both `postinst` and `make install`.
   - `sd-journal` through a native addon. That means a C++ addon to maintain, an
     in-process crash risk, and producing the formats ourselves. journald has no D-Bus or
     varlink API for reading entries.

   The supported subset (anything else gets 400 or 416, never an approximation):
   - **`Accept`:** `application/vnd.fdo.journal` (Journal Export Format, the default for
     the puller) or `application/json` (Journal JSON Format). The output is
     `journalctl -o export|json` byte for byte.
   - **`Range: entries=<cursor>[:<skip>:<n>]`** and **`Range: realtime=<since>:[<until>][:<skip>:<n>]`**.
     Every entry carries `__CURSOR`, so there is no custom cursor header.
   - **Query:** `KEY=match` field matches, with journalctl's AND/OR semantics, and
     `boot`. `follow` may be added later.
   - **Default** (no `Range`): the last entries of the current boot.
   - Token-auth'd like every other route. Not exposed as an MCP tool.

   Security requirements:
   - **No option injection.** `KEY` must match `^[A-Z0-9_]+$`. Cursors are
     format-checked and passed as one `--after-cursor=…` argument. Every flag is set by
     the route, and matches go after `--`. No shell.
   - **Bounded.** `n` is capped (default 1000, max 5000). Concurrent requests per
     instance are limited. Each request has a wall-clock timeout, and `journalctl` is
     killed when the client disconnects.
   - **No scope restriction.** The route serves whatever the `systemd-journal` group can
     read; there is no unit or field allow-list.
   - **Access.** `ozwell-computer.service` gets `SupplementaryGroups=systemd-journal`.
     Child processes (`run_command`, the terminal) inherit it, so they can read the
     whole journal too. That is accepted, including on bare-metal `.deb` installs (in
     the container image `desktop` already has root through sudo).
   - **Conformance test.** An integration test runs the real `systemd-journal-gatewayd`
     in the test container only and compares its responses with the route's for the
     same requests.
2. **Orchestrator puller: `packages/orchestrator/src/log-puller.ts`.**
   - One loop per running instance (from the same discovery as `/sd`) with a global
     concurrency cap on calls in flight.
   - The first pull for an instance, including after an orchestrator restart, uses
     `Range: realtime=<now>:`. Logs from while the orchestrator was down are not
     backfilled, by decision. After that it uses the last `__CURSOR` with `skip` 1.
   - It requests the export format and forwards it to VictoriaLogs `/insert/journald/upload`
     (native journald ingestion: `PRIORITY` becomes the level, `__REALTIME_TIMESTAMP`
     the time). It adds `OZWELL_INSTANCE_ID`, `OZWELL_USER` and `OZWELL_PROVIDER` lines
     to each entry (the format is `KEY=value` lines per entry), so it parses nothing
     else.
   - Stops when the instance stops or disappears. There is no drain before destroy.
   - **Mixed versions degrade gracefully.** Instances update independently of the
     orchestrator, and older ones lack the route. Their not-found handler returns a
     JSON 404 regardless of token, which the puller can tell apart from other failures:
     - **404:** marked unsupported. It is re-checked every 10 minutes and when the
       instance restarts, and logged once per instance, not per poll.
     - **401:** backed off the same way, with a warning (a token problem, not a
       version one).
     - **5xx, timeout or refused connection:** exponential backoff up to a cap.
     - One instance never delays another.
     - **VictoriaLogs refuses a batch:** the cursor doesn't advance, and the same range
       is pulled again after a backoff.
     - **The instance no longer knows the cursor (400):** start again from now.
     - Metrics: `ozwell_orchestrator_log_pulls_total{outcome}` (`ok`, `unsupported`,
       `unauthorized`, `unavailable`, `ship_error`, `error`),
       `ozwell_orchestrator_log_entries_shipped_total` and
       `ozwell_orchestrator_log_pull_unsupported_instances`.
3. **Correlation.** The instance's request logger binds `trace_id`/`span_id` from an
   incoming `traceparent` header or `_meta.traceparent`.

## Workstream 4: Distributed tracing

1. **`packages/orchestrator/src/telemetry.ts`.** Loaded with `node --import` in `npm start`, the
   Dockerfile and the systemd unit.
   - `NodeSDK` with an OTLP HTTP trace exporter and log exporter.
   - Instrumentations: `@fastify/otel`, `instrumentation-undici` (`fetch`),
     `instrumentation-http` (the docker socket), and `instrumentation-pino`.
2. **Span structure for one tool call:**
   ```
   POST /mcp                               (fastify server span)
   └─ mcp.tools/call <tool>                (manual)
      ├─ provider.<method>                 (instrumentProvider)
      │  └─ HTTP client spans              (docker / opensource-server API)
      ├─ readiness.poll                     (waitReady; event per attempt)
      └─ instance.callTool
          └─ HTTP POST {internalUrl}/mcp    (undici client span: the traceparent header;
             │                                _meta.traceparent carries instance.callTool)
             └─ POST /mcp                   (computer, pulled later; see 4)
                └─ mcp.tool <tool>
                   └─ screenshot / input.* / exec / a11y.* …
   link → operation.<op> trace
   ```
   Attributes:
   - `mcp.method.name`, `gen_ai.tool.name`, `mcp.session.id`
   - `ozwell.instance_id`, `ozwell.provider`, `enduser.id` (the user's email)
   - `ozwell.ready`, `error.type`
   - the full tool arguments as `ozwell.tool.arguments`, credentials redacted, with large binary result
     payloads summarised by size
3. **Tool-call metrics:** `ozwell_orchestrator_tool_call_duration_seconds{tool,outcome}`
   (with exemplars) and `ozwell_orchestrator_tool_calls_total{tool,outcome,reason}`.
   `reason` is a fixed set so alerts can tell real failures from agent mistakes:
   `none` (ok); the orchestrator's `invalid_request`, `target_unavailable`,
   `computer_stopped`, `quota_exceeded`, `unauthenticated`, `internal`; a computer's own
   reasons passed through (`src/errors.ts`: `path_not_found`, `stale_handle`, ...); and
   `other` for anything unrecognised. MCP argument validation errors (JSON-RPC -32600,
   -32601, -32602, as an error or the SDK's "MCP error -32602" result) are
   `invalid_request`, so only real failures are `internal`.
4. **Instance spans (pull, issue #64).** Tracing is push-only (no OTLP pull protocol), and
   computers must not know where telemetry goes or reach the observability network, so
   the orchestrator collects them like logs:
   - **Computer (`src/tracing.ts`).** A small tracer (no OTel SDK) records a SERVER span
     per API/MCP request and a span per MCP tool call, continuing the incoming
     `traceparent` (header, or `params._meta.traceparent` for tool calls), plus spans
     around the expensive steps: `screenshot` → `screenshot.capture` / `.cursor` /
     `.encode` / `.ocr`, `input.pointer`, `input.keyboard`, `exec` (no command line:
     it may hold secrets), `a11y.tree` / `.find` / `.act`. Background jobs (MCP
     `run_command`, `POST /api/v1/exec` with `wait_ms`) get an `exec` span that is a child
     of the call that started them but covers the command's whole run: it ends when the
     job ends, even after the call has returned (at most 64 open at once; lost if the
     server restarts first). A `traceparent` header sent twice (`a, b`) uses the first
     valid value. An unsampled `traceparent` (flags `-00`, e.g. `OTEL_TRACES_SAMPLER`
     below 100%) records nothing for that request. Failed exec and tool spans record only
     the error's reason, since messages can quote arguments. Polled, scraped and streaming
     routes (`/health`, metrics, logs, traces, events, presence, pty, websockify,
     `GET /mcp`) and work outside a request are never traced.
   - **Bounded cost.** Finished spans sit in an in-memory ring of 4096 spans (oldest
     dropped first, lost on restart); at most 32 attributes of 1 KiB per span; one
     response is at most 2000 spans and about 4 MiB.
   - **`GET /api/v1/traces?cursor=&limit=`** serves them as an OTLP/JSON
     `ExportTraceServiceRequest`. Response headers: `ozwell-trace-cursor` (next cursor;
     it carries a per-boot id, so a restarted computer's buffer is read from its start),
     `ozwell-trace-more`, `ozwell-trace-dropped`. `cursor=end` returns only a cursor.
   - **Orchestrator (`log-puller.ts`, `otlp.ts`).** The log puller runs a second stream
     per computer with its own cursor: first pull `cursor=end` (no backfill, as logs),
     then the spans are tagged `ozwell.instance_id`, `ozwell.user`, `ozwell.provider`,
     re-encoded as OTLP protobuf (only known fields copied) and posted to
     `ORCHESTRATOR_TRACE_SHIP_URL` (default `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`;
     `off` disables). The cursor advances only after VictoriaTraces accepts. Reads are
     capped at `maxResponseBytes` (16 MiB): an oversized response halves the span limit
     and retries at once; a single oversized span is skipped. 404 (an older computer)
     and 401 are re-checked every 10 min, like logs.
   - Metrics: `ozwell_orchestrator_trace_pulls_total{outcome}`,
     `…_trace_spans_shipped_total`, `…_trace_spans_dropped_total` (buffer overflow
     reported by computers), `…_trace_pull_unsupported_instances`.
   - Trade-offs: spans arrive up to one poll interval (5 s) late, and a computer restart
     or a full buffer between pulls loses spans (option 2 in #64, spans in the journal,
     would be durable if that becomes unacceptable).

## Grafana

- **Auth:** local admin only. The username and password come from compose env
  (`GF_SECURITY_ADMIN_USER`/`_PASSWORD`). Anonymous access, sign-up and other users
  are disabled.
- **Access:** Grafana is the only observability service with a published port:
  `${GRAFANA_BIND:-127.0.0.1}:${GRAFANA_PORT:-3000}:3000`.
  - The existing reverse proxy in front of the stack routes a hostname or path to that
    port and terminates TLS.
  - Set `GF_SERVER_ROOT_URL` to the public URL. If the proxy uses a sub-path, also set
    `GF_SERVER_SERVE_FROM_SUB_PATH=true`.
  - The proxy must forward websockets (Grafana Live).
  - VictoriaMetrics, VictoriaLogs, VictoriaTraces and vmagent publish no ports.
- **Provisioning:** under `orchestrator/deploy/grafana/provisioning/`.
  - Datasources: VictoriaMetrics, VictoriaLogs (plugin), VictoriaTraces (Jaeger
    type), "VictoriaTraces (Tempo)" (the Tempo API, for grafana-mcp; below), and
    "VictoriaTraces (spans)": the same VictoriaTraces through the VictoriaLogs
    plugin, querying spans with LogsQL. Jaeger search can filter on span tags, but its
    results are one row per trace named after the root span, with no tool, status or
    arguments, and it can't filter on resource attributes (the computer spans'
    `ozwell.instance_id`). LogsQL returns any span with any attribute as a table row.
  - Correlations: trace → logs on `trace_id`, and logs → trace via a derived field.
    Metrics → trace via exemplars is **not available**: vmagent and VictoriaMetrics
    (v1.156) drop exemplars. The orchestrator still exposes them on `/metrics`; the
    Operations and Tool calls dashboards have recent-trace panels instead.
- **Read-only dashboards:** JSON files in `orchestrator/deploy/grafana/dashboards/`,
  provisioned with `allowUiUpdates: false` and `editable: false`. Changes are made in the
  repo only.
- Dashboards:
  - **Operations:** p50/p95/p99 by provider and operation, phase breakdown, in-flight
    count, failure rate, observed vs actual time-to-ready.
  - **Tool calls:** RED metrics per tool, slowest traces.
  - **Fleet:** instance count by state, scrape `up`, instance memory and CPU, instance
    HTTP and MCP metrics.
  - **Instance drill-down:** variables for `instance_id`, `unit` and `calls`. The `unit`
    variable defaults to `ozwell-computer.service`. Alert emails link here.
    - **Tool calls on this computer:** the orchestrator's `mcp.tools/call` spans for
      `$instance_id` in the time range: time, tool, duration, status, error type and
      arguments (the command, for `run_command`). Clicking the trace id opens the trace,
      with the computer's spans under it. `calls` = "errors only" shows failed calls.
    - **Commands run on this computer:** the computer's own `exec` spans: duration, job
      id, state, exit code, timeout, redacted error. A background job's span lasts until
      the command ends, so long jobs show their real duration even though the tool call
      that started them returned early.
  - **Orchestrator logs.**
- **Alerting:** provisioned from `orchestrator/deploy/grafana/provisioning/alerting/`
  (see the Alerting decision and the orchestrator README, "Alerts"). Rule groups:
  `orchestrator` (down, creates/starts failing, internal tool-call errors, provider API
  errors, service discovery, slow creates, log shipping, logged errors), `computers`
  (unreachable, cgroup pressure, low on memory) and `stack` (component down,
  disk low or read-only, ingestion errors, remote-write backlog). What each means and what
  to do: [alerts.md](alerts.md). There is no X display rule: the computer's server stops
  with X, so it shows as unreachable. While the orchestrator is down, computer alerts keep
  their state (`noDataState: KeepLast`) instead of resolving.
  Not covered: Grafana itself stopping, and an outside check of the public URL.

## LLM access for root-cause analysis

Issue #71. An MCP client (an LLM assistant) investigates incidents through one MCP server,
[`grafana/mcp-grafana`](https://github.com/grafana/mcp-grafana), with Grafana's read-only
view of all three signals. Setup and client configuration: `orchestrator/README.md`,
"LLM access for root-cause analysis".

```
MCP client ──Bearer MCP_GRAFANA_SERVER_TOKEN──► grafana-mcp 127.0.0.1:8000
             (external reverse proxy or a tunnel)   │ Viewer token (file, re-read per request)
                                                    ▼
                                      Grafana ──► VictoriaMetrics, VictoriaLogs,
                                                  VictoriaTraces (/select/tempo)
grafana-mcp-token (one-shot, every `up`) ──admin──► Grafana: ensure SA `mcp` = Viewer, new token, revoke old
```

- **Signals.** Metrics: `query_prometheus` and friends on `victoriametrics`. Logs:
  `query_loki_logs` with LogsQL on `victorialogs`. Traces: `search_tempo_traces` (TraceQL),
  `get_tempo_trace` and the attribute tools on `victoriatraces-tempo`.
- **Tempo API, verified.** VictoriaTraces calls its Tempo API experimental; it was checked
  against our data with mcp-grafana 2.3.0 and VictoriaTraces v0.13.0: search by span name
  (`{ name = "mcp.tools/call run_command" }`), by `ozwell.*` attributes
  (`{ span.ozwell.instance_id = "…" && status = error }`, `{ span.ozwell.kind =
  "operation" }`, `{ resource.ozwell.instance_id = "…" }` for computer spans) and fetch by
  trace id (orchestrator and computer spans in one trace). Limits found: attributes must be
  scoped (`span.`/`resource.`; unscoped `.attr` matches nothing),
  `list_tempo_attribute_names` returns nothing when given a `scope` (it works without
  one), and LogsQL `| stats` results only come back through `query_loki_logs` with a
  `_time` field. All three are in the RCA guide. `deploy/smoke.sh` reads a metric, a log line and a trace back through
  grafana-mcp, so a regression shows there.
- **Bootstrap.** Grafana's file provisioning can't create service accounts or tokens, so
  `orchestrator/deploy/grafana-mcp/bootstrap-token.ts` runs as the one-shot
  `grafana-mcp-token` (plain `node` image, admin credentials only there): wait for
  Grafana, ensure the `mcp` account with role Viewer (create, or reset a changed role or a
  disabled account), mint a token, check it works, write it atomically (`0600`, owned by
  mcp-grafana's image user `1000:999`) to the `grafana-mcp-token` volume, revoke the
  account's older tokens. It rotates on every `up` rather than only when the token stops
  working: simpler, and a leaked token lives at most until the next `up`. grafana-mcp
  mounts the volume read-only and starts only after the one-shot succeeded.
- **Teaching the model our data.** `orchestrator/deploy/grafana-mcp/rca-guide.md`: the
  datasources, metric names and labels (and the join on
  `ozwell_orchestrator_computer_info`), log fields of the orchestrator and the journals,
  span names and attributes, a recipe (instance id and time → metadata, scrape status and
  pressure → logs → traces) and pitfalls. grafana-mcp sends it to every client in its
  server instructions (`--instructions-append`).
- **Privacy (open decision).** Tool results go to the LLM provider behind the client: full
  tool arguments, user emails and computers' journals (anonymization is still deferred).
  Only models or providers under an appropriate agreement, or self-hosted, should be used;
  which ones is not decided yet. grafana-mcp logs at `info`, never `debug` (which logs
  Grafana responses), and sends no usage statistics.
- **Later.** Per-person identity once Grafana has SSO (Grafana JWT auth plus mcp-grafana's
  `GRAFANA_FORWARD_HEADERS`; configuration only); higher-level tools
  (`investigate_computer`, `explain_tool_call`) if the generic tools and the guide fall
  short; automatic first-draft RCAs from alerts.
- **Limits.** No self-monitoring of the stack yet (#65, gap 3); computers' journals,
  pressure and versions exist only from 2026.11.3, and their spans from 2026.11.4.

## Retention

- VictoriaMetrics: `-retentionPeriod=30d`
- VictoriaLogs: `-retentionPeriod=14d`
- VictoriaTraces: `-retentionPeriod=7d`

## Delivery phases

| Phase | Scope | Verify |
|---|---|---|
| 0 | Wire `deps.log`; `telemetry.ts` (no-op without endpoints); `instrumentProvider` | `orchestrator`: typecheck + `npm test` |
| 1 | Internal listener; `/metrics`; tool-call spans + metrics; propagation (header + `_meta`) | in-memory span exporter; assert traceparent reaches fake instance |
| 2 | `OperationTracker` + readiness watcher + phases + observed time-to-ready | fake provider + fake timers: create→ready over 3 tool calls = 1 operation, correct phases, links present; timeout path |
| 3 | `/sd` + scrape proxy | fake instance serving metrics; 404/503 cases |
| 4 | Instance `GET /api/v1/logs/entries` (gatewayd subset), journal group, trace_id log binding | root `typecheck` + `test:unit` (argument building, `Range` parsing, rejection of unsupported requests); `docker compose up -d --build`; new `test/integration/logs.test.ts` (route coverage, conformance against the real gatewayd in the test container) |
| 5 | Log puller | fake instance + fake VictoriaLogs |
| 6 | Dockerfile, compose (plus a docker:// override), vmagent config, Grafana provisioning + dashboards | manual bring-up; smoke script asserting a trace, a metric series and a log line arrive |
| 7 | Instance spans: `GET /api/v1/traces` span buffer; puller traces stream to VictoriaTraces | root `test:unit` (buffer, route); `test/integration/traces.test.ts`; orchestrator fake instance + fake VictoriaTraces |
| 8 | grafana-mcp (LLM access for RCA): Tempo datasource, token bootstrap, RCA guide | `orchestrator`: `npm test` (`test/grafana-mcp.test.ts`: bootstrap against a fake Grafana, compose and proxy flags); `docker compose up -d`; `deploy/smoke.sh` (metric, log and trace through grafana-mcp) |
| Later | Paging and other alert destinations; PHI/anonymization layer; cardinality limits; per-person Grafana identity for grafana-mcp | — |

If computer MCP tools change, regenerate the catalog: `make build && npm run mcp-tools`.

## New dependencies (orchestrator)

- `@opentelemetry/api` and `@opentelemetry/sdk-node`
- `@opentelemetry/exporter-trace-otlp-proto` and `@opentelemetry/exporter-logs-otlp-proto` (OTLP over HTTP
  with protobuf: VictoriaLogs rejects the JSON encoding)
- `@opentelemetry/instrumentation-undici`, `-http` and `-pino`
- `@fastify/otel`
- `prom-client`

The instance gets no new runtime dependencies; it uses the existing `journalctl`.

## Known trade-offs from the decisions

- Restarting the orchestrator loses in-flight operation timings, and instance logs
  emitted while it was down are not backfilled.
- Full arguments and user emails in logs and traces mean the observability stack holds
  PHI. Access is limited to the Grafana admin on the same host, and to grafana-mcp's
  callers (and so their LLM provider), until the anonymization layer lands. Cookie values
  are redacted, but other secrets an agent types as arguments (e.g. in `type_text`) are not.
- Admin CLI creates, deletes and updates are in the audit log and traces only, not on the
  operation dashboards (separate process, no metrics endpoint).
- Having no cardinality limit means a large fleet can grow VictoriaMetrics series
  quickly. Watch `vm_cache_entries` and the active-series metrics.
