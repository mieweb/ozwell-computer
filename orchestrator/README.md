# ozwell-computer-orchestrator

One MCP endpoint for a whole Ozwell workspace that gives every user their own
ozwell-computers. It creates, lists and destroys computers through a pluggable
provider, and proxies every ozwell-computer tool with an extra `instance_id` argument.

## Concurrent workers

For a compatible upgrade, leave the computer mode and client headers unchanged.
Clients without a worker header keep their existing tools and schemas. Upgrade
the orchestrator and computer before enabling workers. Keep legacy clients on
single-user computers. A worker request requires an opted-in computer, and a
computer in multi-agent mode requires a trusted worker identity for MCP calls.

Set `COMPUTER_MULTI_AGENT=true` to enable [multi-agent mode](../docs/multi-agent.md)
on newly provisioned computers. Existing instances keep their configuration.
For Docker, run `node scripts/browser-seccomp.mjs` from the repository root
and set `COMPUTER_BROWSER_SECCOMP` to the generated file's path as seen by
the orchestrator. Mount it read-only when running the orchestrator in a
container. Other providers must supply equivalent browser sandbox support,
resource limits and temporary storage.

A trusted host sends the PSK, `X-Ozwell-User-Id` and a stable
`X-Ozwell-Worker-Id` on every worker request. The proxy checks ownership,
keeps MCP connections separate by worker, strips login links from computer
results and omits private arguments from logs and traces. Workers can inspect
computers and use session and leased desktop tools. Keep lifecycle calls
and login links on the host connection without a worker header. The proxy
rejects worker calls to older computers that cannot confirm isolation.

Give each in-flight tool call a distinct JSON-RPC ID within the same user and
worker. Send `notifications/cancelled` with that ID and the same authenticated
headers to withdraw a desktop wait. With multiple replicas, route a worker's
calls and cancellations to the same replica. The in-flight request table is
local to each process.

## How it works

- **Computer ownership.** The provider stores ownership, metadata, URLs and
  access tokens. Docker uses container labels and environment variables.
  Restarting the orchestrator preserves this information.
- **Per user.** Ozwell calls with one workspace-wide configuration, plus
  `X-Ozwell-User-Id` (required), `X-Ozwell-User-Email` and `X-Ozwell-User-Name`. Every
  tool is scoped to that user id: other users' computers are reported as not found.
  These headers are only trusted on requests carrying the pre-shared key. On the
  computer, the agent's cursor and roster entry are labelled with the optional
  `X-Ozwell-Agent-Name` header, or `agent`; never with the user's name.
- **Tools.**
  - Management: `list_computers`, `create_computer`, `get_computer`, `start_computer`
    and `destroy_computer`. `create_computer` takes an optional `display_name`. It,
    `get_computer` and `start_computer` wait up to about 40 s for the computer to start, then return
    `ready: false` if it is still starting (under the 60 s MCP client limit); the agent
    calls `get_computer` again. They return `instance_id`, `status`, `stopped` and
    `viewer_url`, which embeds the computer's token for the user to open.
  - Quota: with `ORCHESTRATOR_MAX_INSTANCES` set, `create_computer` fails with
    `quota_exceeded` once the user has that many computers (counted from the provider,
    whatever their status). The error lists them and tells the agent to reuse one, or to
    `destroy_computer` one only after the user explicitly agrees.
  - Stopped computers: a platform may stop idle computers. `list_computers` reports
    `stopped: true` for them, and tools called on them fail with `computer_stopped`,
    telling the agent to call `start_computer`. When a call gets a 503 (from a proxy) or
    a refused connection, the orchestrator asks the provider whether the computer is
    stopped; if the provider says it is running, the original error is returned.
  - The orchestrator adds `instance_id` to each proxied tool. It uses
    [the legacy catalog](../docs/mcp-tools.json) by default and selects
    [the worker catalog](../docs/mcp-tools.multi-agent.json) for authenticated
    requests with `X-Ozwell-Worker-Id`. Run `npm run mcp-tools` at the repository
    root to regenerate both files.
  - Setting `TOOL_CATALOG` alone preserves your custom allowlist and disables
    worker requests. Set `MULTI_AGENT_TOOL_CATALOG` to supply a separate worker
    allowlist. A missing bundled worker file leaves legacy calls available and
    returns HTTP 403 for workers. Explicit catalog paths must be readable.
    The orchestrator rejects worker catalogs that include lifecycle tools,
    unrestricted execution, host file access or updates.

## Computer lifecycle

As the agent sees it. The orchestrator stores none of this: readiness is worked out on
each call from the provider's status and the computer's `GET /health` (204 once its X
display is connected).

```mermaid
stateDiagram-v2
    [*] --> Starting: create_computer
    Starting --> Starting: get_computer, ready false
    Starting --> Ready: GET /health returns 204
    Starting --> Stopped: status failed, exited, dead, missing or offline
    Ready --> Ready: proxied tool calls
    Ready --> Stopped: container stops
    Stopped --> Starting: start_computer
    Starting --> [*]: destroy_computer
    Ready --> [*]: destroy_computer
    Stopped --> [*]: destroy_computer
```

Every request is a stateless `POST /mcp` with Ozwell's headers. The orchestrator checks
them before any tool runs:

```mermaid
sequenceDiagram
    participant C as MCP client (Ozwell)
    participant O as Orchestrator
    C->>O: POST /mcp<br/>Authorization: Bearer psk, X-Ozwell-User-Id/-Email/-Name
    alt PSK missing or wrong
        O-->>C: 401 unauthenticated
    else no X-Ozwell-User-Id
        O-->>C: 400 invalid_request
    else
        O->>O: fresh MCP server for this user (no session)
        O-->>C: SSE response: tools/list or tools/call result
    end
```

### create_computer and get_computer

```mermaid
sequenceDiagram
    autonumber
    participant C as MCP client
    participant O as Orchestrator
    participant P as Provider
    participant I as ozwell-computer
    C->>O: tools/call create_computer (display_name)
    O->>P: create(owner = user, displayName)
    P-->>O: Computer: id, status, internalUrl, externalUrl, token
    loop every 1.5 s until ready, a dead status, or 40 s
        O->>P: get(id)
        P-->>O: Computer (URLs may only appear while it starts)
        O->>I: GET internalUrl/health
        I-->>O: 204 when ready, otherwise 503 or unreachable
    end
    O-->>C: instance_id, display_name, status, created_at, viewer_url, ready
    opt ready is false
        C->>O: tools/call get_computer (instance_id)
        O->>P: get(instance_id)
        alt missing, or owned by another user
            O-->>C: error target_unavailable
        else
            O->>O: same 40 s wait loop
            O-->>C: same fields as create_computer
        end
    end
```

`viewer_url` is `externalUrl/?token=...`: the user opens it to watch or take over.

### list_computers

```mermaid
sequenceDiagram
    participant C as MCP client
    participant O as Orchestrator
    participant P as Provider
    C->>O: tools/call list_computers
    O->>P: list(user id)
    P-->>O: that user's computers
    O-->>C: computers: instance_id, display_name, status, created_at, viewer_url
```

No readiness check: `status` is the provider's own.

### Proxied tool calls

Any tool from `docs/mcp-tools.json` (`screenshot`, `click`, `run_command`, ...):

```mermaid
sequenceDiagram
    autonumber
    participant C as MCP client
    participant O as Orchestrator
    participant P as Provider
    participant I as ozwell-computer
    C->>O: tools/call screenshot (instance_id, args)
    O->>P: get(instance_id)
    P-->>O: Computer
    alt missing, or owned by another user
        O-->>C: error target_unavailable
    else no internalUrl or token yet
        O-->>C: error target_unavailable (not reachable)
    else
        opt no cached session for this computer and user
            O->>I: POST /mcp initialize (Bearer instance token)
            I-->>O: Mcp-Session-Id
            O->>I: POST /mcp notifications/initialized
        end
        O->>I: POST /mcp tools/call screenshot (args without instance_id)
        opt HTTP 400 or 404: session lost (computer restarted)
            O->>I: initialize again, then retry tools/call once
        end
        I-->>O: CallToolResult
        O-->>C: CallToolResult, unchanged
    end
    Note over O,I: Sessions idle for 5 min are closed with DELETE /mcp.
```

The session's client name is the user's name, so the agent appears under it in the
viewer.

Each proxied call has an 11-minute HTTP timeout; that is not a command limit.
`run_command` waits at most 50 s (`wait_ms`, default 25 s), then returns the still-running
job, which the agent follows with `command_output`. The command itself may run for up
to 24 hours (`timeout_ms`, default 1 hour).

### destroy_computer

```mermaid
sequenceDiagram
    participant C as MCP client
    participant O as Orchestrator
    participant P as Provider
    C->>O: tools/call destroy_computer (instance_id)
    O->>P: get(instance_id)
    alt missing, or owned by another user
        O-->>C: error target_unavailable
    else
        O->>P: destroy(id)
        P-->>O: done (the computer and its storage are gone)
        O-->>C: ok true, instance_id
    end
```

## Run

```bash
npm ci
cp .env.example .env   # then edit
npm start
```

`npm start` reads `orchestrator/.env` if it exists (git-ignored). Variables already set in
the environment take precedence.

| Variable | Default | |
|---|---|---|
| `PROVIDER_URI` | (required) | provider and its settings; the scheme selects the provider |
| `ORCHESTRATOR_TOKEN` | (required) | pre-shared key; Ozwell sends `Authorization: Bearer <psk>` |
| `ORCHESTRATOR_AUTH_DISABLED` | `false` | development only: no PSK, so any caller can claim any user |
| `ORCHESTRATOR_HOST` / `ORCHESTRATOR_PORT` | `127.0.0.1` / `8090` | listen address |
| `TOOL_CATALOG` | `../docs/mcp-tools.json` | Legacy tool definitions |
| `MULTI_AGENT_TOOL_CATALOG` | `../docs/mcp-tools.multi-agent.json` when `TOOL_CATALOG` is unset | Worker tool definitions |
| `ORCHESTRATOR_MAX_INSTANCES` | unlimited | computers each user may have |
| `COMPUTER_FRAME_ANCESTORS` | none | origins (e.g. `https://app.ozwell.ai`) allowed to embed the viewer in an iframe; passed to computers when they are created as `OZWELL_COMPUTER_FRAME_ANCESTORS`, so existing computers keep their value |
| `LOG_LEVEL` | `info` | |
| `ORCHESTRATOR_INTERNAL_HOST` / `ORCHESTRATOR_INTERNAL_PORT` | `127.0.0.1` / off | internal listener for vmagent: `/metrics`, `/sd`, `/instances/:id/metrics`. Never public |
| `ORCHESTRATOR_INTERNAL_TOKEN` | none | bearer token the internal listener requires; required unless it's on loopback |
| `ORCHESTRATOR_SD_ADDRESS` | the internal host:port | address vmagent uses to reach the internal listener |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `_LOGS_ENDPOINT` | off | OTLP (HTTP, protobuf) export of traces and the orchestrator's logs |
| `ORCHESTRATOR_LOG_SHIP_URL` | off | VictoriaLogs `…/insert/journald/upload`: pull every computer's journal there |
| `ORCHESTRATOR_TRACE_SHIP_URL` | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | VictoriaTraces `…/insert/opentelemetry/v1/traces`: pull every computer's spans (`GET /api/v1/traces`) there, tagged `ozwell.instance_id`; `off` disables it |
| `ORCHESTRATOR_LOG_POLL_MS` / `ORCHESTRATOR_OP_TIMEOUT_MS` | `5000` / `600000` | log pull interval; operation timing timeout |

Configure Ozwell's workspace MCP server as `http(s)://<orchestrator>/mcp` (Streamable
HTTP) with the header `Authorization: Bearer <psk>`. Put TLS in front of it.

### With Docker Compose (orchestrator + metrics, logs, traces, Grafana, grafana-mcp)

Rollout on the orchestrator host:

1. `cd orchestrator && sudo install -m 600 -o $USER /etc/default/ozwell-computer-orchestrator .env`
   (or `cp .env.example .env` on a new host).
2. Add to `.env` (generate each with `openssl rand -base64 32`):
   `ORCHESTRATOR_INTERNAL_TOKEN=…`, `GF_SECURITY_ADMIN_PASSWORD=…` and
   `MCP_GRAFANA_SERVER_TOKEN=…`.
3. `sudo systemctl disable --now ozwell-computer-orchestrator`
4. `docker compose up -d --build`, then `deploy/smoke.sh`.
5. Reverse proxy: the orchestrator is on `127.0.0.1:8090` (`ORCHESTRATOR_PUBLISH_PORT`). Add Grafana at
   `127.0.0.1:3000` and set `GF_SERVER_ROOT_URL` in `.env` to its public URL. If
   grafana-mcp should be reachable from other machines, add it at `127.0.0.1:8000` and set
   `GRAFANA_MCP_ALLOWED_HOSTS` to its public hostname (see "LLM access for root-cause
   analysis").

Rollback: `docker compose down && sudo systemctl enable --now ozwell-computer-orchestrator`.

An existing stack needs `MCP_GRAFANA_SERVER_TOKEN` in `.env` before its next `git pull`
and `docker compose up` (or `docker rollout`): compose refuses to start without it.

#### Alerts

Grafana Alerting evaluates the rules in `deploy/grafana/provisioning/alerting/` and
emails them: `rules.yml` (the rules, with `severity` `critical` or `warning`),
`contact-points.yml` (email), `policies.yml` (one email per alert name and provider, not
one per computer) and `templates.yml` (the email, with a link to the Instance
drill-down dashboard). They are read-only in the UI; change them in the repo. Emails
carry computer ids, never owner emails or tool arguments.

What each alert means, its threshold and what to check first:
[docs/alerts.md](../docs/alerts.md). Update it with `rules.yml` (a test checks every rule
is listed).

Set in `.env` (nothing secret is committed):

| Variable | |
|---|---|
| `ALERT_EMAIL_TO` | recipients, `;`-separated |
| `GF_SMTP_ENABLED` | `true` to send email |
| `GF_SMTP_HOST` | `host:port`, e.g. `smtp.example.com:587` |
| `GF_SMTP_USER` / `GF_SMTP_PASSWORD` | SMTP login, if any |
| `GF_SMTP_FROM_ADDRESS` / `GF_SMTP_FROM_NAME` | sender |
| `GF_SMTP_STARTTLS_POLICY` | `OpportunisticStartTLS` (default), `MandatoryStartTLS` or `NoStartTLS` |
| `GF_SERVER_ROOT_URL` | Grafana's public URL: the links in emails use it |

Unlike dashboards, alerting files are only read when Grafana starts: after changing them
or these variables, run `docker compose up -d grafana` (`.env` changes) or
`docker compose restart grafana` (file changes). Alert state survives restarts (it is in
the `grafana` volume). To check the email settings, use **Test** on the `ozwell-email`
contact point (Alerting → Contact points).

Not covered: if Grafana or the host stops, alerts stop silently, and nothing checks the
orchestrator's public URL from outside.

#### LLM access for root-cause analysis

`grafana-mcp` ([grafana/mcp-grafana](https://github.com/grafana/mcp-grafana), pinned)
gives an MCP client (Claude Code, OpenCode, VS Code, ...) read-only access to the
metrics, logs and traces through Grafana, to investigate incidents.

- **Endpoint:** `http://127.0.0.1:8000/mcp` (Streamable HTTP). Like Grafana, it
  publishes its own port (`GRAFANA_MCP_BIND`, `GRAFANA_MCP_PORT`), and is never on the
  computers network. From another machine, tunnel it (`ssh -L 8000:127.0.0.1:8000
  <host>`) or route a hostname to it in the external reverse proxy, with TLS.
- **Host check:** grafana-mcp answers only requests whose `Host` is
  `localhost`/`127.0.0.1`/`[::1]` with the published port, or one of
  `GRAFANA_MCP_ALLOWED_HOSTS` (comma-separated; set it to the reverse proxy's hostname,
  e.g. `grafana-mcp.example.com`). Anything else gets 403 `host not allowed`. A tunnel
  must use the same local port.
- **Caller token:** clients send `Authorization: Bearer <MCP_GRAFANA_SERVER_TOKEN>` (from
  `.env`). It only opens grafana-mcp; it is not a Grafana credential.
- **Grafana credential:** one Viewer service account, `mcp`, shared by every caller. The
  one-shot `grafana-mcp-token` service (`deploy/grafana-mcp/bootstrap-token.ts`) runs on
  every `docker compose up`: it creates the account or resets its role to Viewer, writes
  a new token to the `grafana-mcp-token` volume, which grafana-mcp re-reads on every
  request, then revokes the older tokens. Nothing is set by hand. If it fails (see
  `docker compose logs grafana-mcp-token`), grafana-mcp doesn't start. Grafana applies
  `GF_SECURITY_ADMIN_PASSWORD` only on its first start: after changing it, also run
  `docker compose exec grafana grafana cli admin reset-admin-password '<new>'`.
- **Read-only:** `--disable-write` (no create, update or delete tools), `--disable-api`
  (no raw Grafana API passthrough), only the tool categories RCA needs, and a Viewer
  token, so Grafana refuses writes anyway. Choosing another Grafana (`X-Grafana-URL`) is
  off; a caller can still send its own `X-Grafana-Service-Account-Token`, which only
  gives it what that token already allows.
- **Data:** metrics through VictoriaMetrics, logs through VictoriaLogs (LogsQL, with the
  Loki tools), traces through `VictoriaTraces (Tempo)`, a Tempo datasource on
  VictoriaTraces' Tempo-compatible API (experimental there; the dashboards keep the
  Jaeger one).
- **RCA guide:** [`deploy/grafana-mcp/rca-guide.md`](deploy/grafana-mcp/rca-guide.md)
  explains our data (metric names, log fields, span names, a recipe and pitfalls). Every
  client gets it in the server instructions (`--instructions-append`); it can also be
  loaded as a prompt or skill. Restart grafana-mcp after changing it
  (`docker compose up -d --force-recreate grafana-mcp`).
- **Privacy:** whatever the tools read goes to the LLM provider behind the client: full
  tool arguments, user emails, computers' journals. Only use models covered by an
  appropriate agreement (or self-hosted). grafana-mcp logs at `info`; don't raise it to
  `debug`, which logs Grafana responses.

Connect a client, e.g. Claude Code. The token is read from the running container, so it
is exactly what Compose resolved from `.env` (quotes and all):

```bash
token=$(cd orchestrator && docker compose exec -T grafana-mcp printenv MCP_GRAFANA_SERVER_TOKEN)
claude mcp add --transport http ozwell-grafana http://127.0.0.1:8000/mcp \
  --header "Authorization: Bearer $token"
```

or any client's JSON configuration:

```json
{ "mcpServers": { "ozwell-grafana": { "type": "http", "url": "http://127.0.0.1:8000/mcp",
  "headers": { "Authorization": "Bearer <MCP_GRAFANA_SERVER_TOKEN>" } } } }
```

Then ask, e.g., "why did create_computer fail for ozc-abc123 around 14:00 UTC?".

#### Updating without dropping calls

Install [docker-rollout](https://github.com/wowu/docker-rollout) once:

```bash
mkdir -p ~/.docker/cli-plugins
curl -fsSL https://raw.githubusercontent.com/wowu/docker-rollout/main/docker-rollout -o ~/.docker/cli-plugins/docker-rollout
chmod +x ~/.docker/cli-plugins/docker-rollout
```

Then update with:

```bash
git pull
docker rollout orchestrator   # builds, starts the new one, then drains and removes the old one
docker compose up -d          # the other services (the orchestrator is already current)
```

With the docker:// provider, pass both files to both commands (otherwise the new
orchestrator starts without the Docker socket and the computers network):

```bash
docker rollout -f compose.yml -f compose.docker.yml orchestrator
docker compose -f compose.yml -f compose.docker.yml up -d
```

`proxy` (Caddy) owns port 8090 and sends calls to whichever orchestrators are running.
A stopping orchestrator finishes its in-flight calls (up to 11 min) and refuses new ones,
which Caddy retries on the new one. Plain `docker compose up -d` still updates the
orchestrator, but by stopping it first: calls wait up to 30 s in Caddy for the new one.

Computers need no change: they get the logs route from the next release. Until then
their metrics are scraped but their logs aren't collected.

docker:// provider: also set `DOCKER_GID` (`stat -c %g /var/run/docker.sock`) and add
`-f compose.yml -f compose.docker.yml` to the `docker compose` and `deploy/smoke.sh`
commands.

#### Continuous deployment (os.mieweb.org)

Every push to `main` (except docs-only changes) is deployed to the orchestrator at
`https://computer-mcp.os.mieweb.org` by [`deploy.yml`](../.github/workflows/deploy.yml),
in the GitHub environment `os.mieweb.org`. It deploys `main`, not the latest release; the
computers (`:main` images, git update channel) update to the head of `main`.

On the host (`desktop-dev.os.mieweb.org`), the stack runs as root from
`/srv/ozwell-computer` (root's checkout, at the deployed commit; `orchestrator/.env`,
mode 600, holds every secret). The runner runs as `github-runner`, which isn't in the
`docker` group and can't read `.env`. Its one sudo rule (`/etc/sudoers.d/ozwell-deploy`)
lets it run `deploy/deploy.sh` as root, which is all the job does:
`sudo -n /srv/ozwell-computer/orchestrator/deploy/deploy.sh [--force] <commit sha>`.

`deploy.sh` is the part the runner controls, so it only checks the arguments, fetches
`main` from GitHub and refuses a commit that isn't on it (the runner, or any job that
reaches it, can only deploy what is on `main`) or that predates the deploy scripts, and
checks it out. It then runs
`deploy/rollout.sh` from that commit, so changes to the steps apply in the deploy that
brings them:

1. `docker compose build orchestrator`, then `docker rollout orchestrator` with its output
   hidden (when the new orchestrator isn't healthy, it prints that container's logs, with
   users and tool arguments), then `docker compose up -d`;
2. restarts what doesn't see changed files by itself: Grafana for `provisioning/`, vmagent for
   `vmagent/`, grafana-mcp for the RCA guide, compared with the last deploy that got this
   far (`refs/deployed`), so a retry after a failure still restarts them;
3. `bin/admin update --all` (operator `deploy`). Its output names owners and the people
   connected, and this repo's Actions logs are public, so it is discarded; its audit lines
   and traces are in Grafana (service `ozwell-computer-admin`).

Computers with someone connected are not updated (the job ends with a warning), unless
the run asked for it: **Actions → Deploy → Run workflow** with `force_update`, or always
with the environment variable `FORCE_COMPUTER_UPDATES=true`. Stopped computers are
skipped, as with `bin/admin`. **Run workflow** also takes the full sha of an older commit
of `main`, to roll the orchestrator back. Extra compose files (the docker:// provider) go
in `.env` as `COMPOSE_FILE=compose.yml:compose.docker.yml`, which every command reads.

By hand on the host: `sudo /srv/ozwell-computer/orchestrator/deploy/deploy.sh <sha>`
deploys, and `cd /srv/ozwell-computer/orchestrator && sudo docker compose exec -e
OZWELL_ADMIN_OPERATOR=$USER orchestrator bin/admin list` runs the admin CLI (compose
reads `.env`, hence `sudo`). Don't edit the checkout: a deploy refuses to overwrite local
changes.

Setting it up (once; any Debian/Ubuntu host with Docker):

1. GitHub: create the environment `os.mieweb.org` (Settings → Environments), with
   deployment branches limited to `main`. It needs no secrets. Since the repository is
   public, keep fork pull request workflows requiring approval (Settings → Actions →
   General), so a fork can't send its own workflow to the runner.
2. The checkout, its `.env`, and docker rollout (for root):
   ```bash
   sudo git clone https://github.com/mieweb/ozwell-computer /srv/ozwell-computer
   sudo install -m 600 <your .env> /srv/ozwell-computer/orchestrator/.env
   sudo install -d /usr/local/lib/docker/cli-plugins
   sudo curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-rollout \
     https://github.com/wowu/docker-rollout/releases/download/v0.14/docker-rollout
   sudo chmod 755 /usr/local/lib/docker/cli-plugins/docker-rollout
   ```
3. The runner's user and its one sudo rule:
   ```bash
   sudo useradd --system --create-home --home-dir /var/lib/github-runner \
     --shell /usr/sbin/nologin github-runner
   echo 'github-runner ALL=(root) NOPASSWD: /srv/ozwell-computer/orchestrator/deploy/deploy.sh' \
     | sudo tee /etc/sudoers.d/ozwell-deploy
   sudo chmod 440 /etc/sudoers.d/ozwell-deploy && sudo visudo -cf /etc/sudoers.d/ozwell-deploy
   ```
4. The runner: take the version and registration token from Settings → Actions → Runners →
   New self-hosted runner (Linux, x64), then:
   ```bash
   v=2.339.1   # the page's version
   sudo -u github-runner sh -c "cd /var/lib/github-runner && curl -fsSL https://github.com/actions/runner/releases/download/v$v/actions-runner-linux-x64-$v.tar.gz | tar xz"
   sudo /var/lib/github-runner/bin/installdependencies.sh
   sudo -u github-runner sh -c 'cd /var/lib/github-runner && ./config.sh --unattended --url https://github.com/mieweb/ozwell-computer \
     --token <token> --name os-mieweb-deploy --labels ozwell-deploy-os-mieweb'
   sudo sh -c 'cd /var/lib/github-runner && ./svc.sh install github-runner && ./svc.sh start'
   ```
   CI's image job, which needs Docker, asks for the `computer-builder` label, so it never
   lands on this runner.
5. Deploy: **Actions → Deploy → Run workflow** (or wait for the next push). Moving an
   existing stack to `/srv` this way keeps its data (same Compose project,
   `ozwell-orchestrator`), but recreates the services whose bind mounts moved: the proxy is
   down for a few seconds. Then remove the old checkout.

## Admin CLI

`bin/admin` manages computers for every user with the orchestrator's own configuration
(`PROVIDER_URI` and the provider's secrets). It talks to the provider and to the computers
directly, not to a running orchestrator. Being able to run it (shell on the host or in the
container) is the admin check: there is no network API or extra token.

```bash
# Docker Compose (the container already has the configuration)
docker compose exec -e OZWELL_ADMIN_OPERATOR=$USER orchestrator bin/admin list

# systemd install: load its environment first
sudo sh -c 'set -a; . /etc/default/ozwell-computer-orchestrator; /opt/ozwell-computer/orchestrator/bin/admin list'

# development, from orchestrator/ (also `npm run -s admin -- list`)
bin/admin list
```

`bin/admin` works from any directory. It loads `orchestrator/.env` when there is one
(variables already set win; no notice when there isn't), then preloads `src/telemetry.ts`
so its audit lines and traces are exported like the orchestrator's.

```
admin list   [--user <id|email>] [--json]
admin create --user <id> [--email <email>] [--name <display name>] [--id <id>] [--wait] [--timeout <duration>] [--json]
admin delete (--id <id>… | --user <id|email> | --all) [--yes] [--json]
admin update (--id <id>… | --user <id|email> | --all) [--parallel <n>] [--timeout <duration>] [--force] [--json]
```

- **`--user`** matches the owner id, or the owner email (case-insensitive). `--id` can be repeated.
- **`list`** shows id, owner, name, status, stopped and created, plus for running computers
  their version and who is connected now (blank when a computer doesn't answer within 5 s).
- **`create`** requires `--user`; `--email` too with `opensource-server` `owner=email` (it
  picks the account). `--id` sets the id (a DNS label; an existing id is an error).
  `ORCHESTRATOR_MAX_INSTANCES` is not enforced, only warned about. `--wait` waits for it to
  be ready (default 5 min), like `create_computer`.
- **`delete`** shows the targets (with who's connected) first. `--all` and `--user` need
  `--yes`, or typing `delete <n>` on a terminal; `--id` doesn't ask.
- **`update`** uses each computer's own update (`/api/v1/update`, the same as the viewer's),
  not a system upgrade. It skips computers that are stopped (it won't start them), have
  updates switched off, or have someone connected (an update restarts the server, dropping
  viewers and MCP sessions; `--force` updates anyway). Current computers are reported as
  such. It waits for each upgrade, through the restart, up to `--timeout` (default `15m`),
  `--parallel` at a time (default 4), and prints the end of the upgrade log on failure.
- **Output:** a table, or with `--json` one JSON object per computer (stdout; messages and
  the summary go to stderr). Tokens are never printed.
- **Exit codes:** `0` all succeeded, `1` some failed (`create` and `delete`: or were
  skipped), `2` usage or configuration error. `update` also exits `0` when it skipped
  computers that are stopped or have updates off, and `3` when none failed but some were
  skipped because someone was connected (`--force` updates them).
- **Audit:** every create, delete and update is a structured log line on stderr
  (`component: admin`, with an `operator`). With the OTLP endpoints set (they are in
  `compose.yml`), the lines and the CLI's traces also go to VictoriaLogs and VictoriaTraces,
  under the service name `ozwell-computer-admin` (unless `OTEL_SERVICE_NAME` is set);
  output from `docker compose exec` otherwise isn't kept.
- **Operator:** `--operator <name>` (with any command), else `OZWELL_ADMIN_OPERATOR`, else
  `$SUDO_USER`, `$USER`, the OS account name, the uid. `docker compose exec` has no
  `$USER` and runs as `node`, so pass `-e OZWELL_ADMIN_OPERATOR=$USER` (as above) or
  `--operator` to record the real person.

Known gaps: the CLI is a separate process, so its operations don't appear in the running
orchestrator's operation metrics; and a computer it deletes stays in the running
orchestrator's lookup cache until its next tool call fails and is looked up again (then
reported as not found).

## Providers

`PROVIDER_URI`'s scheme selects a provider (`src/providers/index.ts`). The rest of the
URI, and the environment, are passed to it. A provider implements `list(owner)`, `listAll()`,
`get(id)`, `create({ owner, displayName })`, `start(id)` and `destroy(id)`. Each computer reports:
- `id`: provider-generated and DNS-compatible;
- `owner` and metadata;
- `status`, and `stopped` when it must be started before use;
- `internalUrl` (orchestrator → instance) and `externalUrl` (given to users);
- `token`.

### `docker` (reference)

```
docker:///var/run/docker.sock                  local daemon
docker://host:2375                             remote daemon (plain TCP)
  ?image=ghcr.io/mieweb/ozwell-computer:latest image (pulled if missing)
  &network=<name>                              network to attach to
  &publish=1&publish_host=<host>               publish 8080 on a random host port and use
                                               http://<publish_host>:<port>; otherwise the
                                               container's IP is used for both URLs
```

Containers are named `ozc-<random>` and labelled `org.mieweb.ozwell-computer.*` (owner,
display name, email, user name, created). The token is in the container's environment.
It's a reference implementation: it uses the same systemd settings as `compose.yml`,
applies no resource limits, and anyone with the Docker socket can read every token.

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant D as Docker Engine API
    participant K as Container ozc-xxxx
    Note over O,D: create(owner, displayName)
    O->>D: POST /containers/create?name=ozc-xxxx<br/>labels org.mieweb.ozwell-computer.*, env OZWELL_COMPUTER_TOKEN
    opt HTTP 404: image not present
        O->>D: POST /images/create?fromImage=...
        O->>D: POST /containers/create (retry)
    end
    O->>D: POST /containers/ozc-xxxx/start
    D->>K: start: systemd boots Xvfb, the session and the server
    O->>D: GET /containers/ozc-xxxx/json
    D-->>O: labels, token, container IP or published port
    Note over O,D: list(owner)
    O->>D: GET /containers/json?all=1, filtered on the managed and owner labels
    O->>D: GET /containers/{id}/json for each (token and network)
    Note over O,D: get(id)
    O->>D: GET /containers/{id}/json
    D-->>O: null unless it has the managed label
    Note over O,D: destroy(id)
    O->>D: GET /containers/{id}/json (must be managed)
    O->>D: DELETE /containers/{id}?force=1&v=1
    D->>K: kill, remove it and its anonymous volumes
```

`status` is Docker's container state (`created`, `running`, `exited`, ...). Both URLs
are `http://<container IP>:8080`, or `http://<publish_host>:<host port>` with `publish=1`.

### `opensource-server`

```
opensource-server://manager.os.mieweb.org?site=<id>&domain=<external domain id>
  &template=ghcr.io/mieweb/ozwell-computer:latest
  &owner=tag|email
  &default_owner=<username>                     (owner=email only)
  &internal=external|ip
  &tls=0                                        (http, development only)
```

The API key comes from `OPENSOURCE_SERVER_API_KEY`.
- **Container:** each computer is an opensource-server container named `ozc-<random>`,
  with an `http` service on port 8080 published as `https://ozc-<random>.<domain>`.
  `authRequired` is off, because the computer has its own token.
- **Ownership:** it is always enforced by the Ozwell user id, kept in environment-variable
  tags (`OZWELL_ORCHESTRATOR_*`) next to `OZWELL_COMPUTER_TOKEN`. That is the only
  free-form metadata the API has.
  - `owner=tag` (default): containers belong to the API key's account.
  - `owner=email`: each container is also attributed to the opensource-server user whose
    email matches `X-Ozwell-User-Email`, so it appears in their dashboard. This needs an
    admin key, and creation fails for users without an opensource-server account,
    unless `default_owner=<username>` is set: then containers of users whose email is
    missing or matches no account are attributed to that opensource-server user instead.
- **Internal URL:** `internal=external` (default) reaches computers through their public
  URL. `internal=ip` uses `http://<ipv4>:8080`, for an orchestrator running on the
  site's network.
- **Starting:** the API has no start route. `start` asks for a restart job
  (`PUT /sites/<id>/containers/<id>` with `restart: true`), which starts an `offline`
  container. Only `offline` containers are restarted, concurrent starts share one
  request, and the request is stamped in `OZWELL_ORCHESTRATOR_START_REQUESTED`: for
  3 minutes no orchestrator enqueues another job, so a late job can't restart a
  computer that just came up.
- **Note:** an admin key lists every container on the site; non-orchestrator containers
  are ignored.

The paths below are relative to the API base `/api/v1`, e.g. `GET /users` is
`GET /api/v1/users`.

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant S as opensource-server API
    participant K as Container ozc-xxxx
    Note over O,S: create(owner, displayName)
    opt owner=email
        O->>S: GET /users
        S-->>O: the uid whose mail is X-Ozwell-User-Email (else default_owner, or creation fails)
    end
    O->>S: POST /sites/{site}/containers<br/>hostname ozc-xxxx, template, username (owner=email),<br/>env OZWELL_ORCHESTRATOR_* and OZWELL_COMPUTER_TOKEN,<br/>http service 8080 as ozc-xxxx.{domain}, authRequired false
    S->>K: create and start from the template image
    O->>S: GET /sites/{site}/containers?hostname=ozc-xxxx
    S-->>O: status, ipv4Address, externalUrl (may be empty while starting)
    Note over O,S: list(owner)
    O->>S: GET /sites/{site}/containers
    S-->>O: all containers, kept if MANAGED and OWNER tags match
    Note over O,S: get(id)
    O->>S: GET /sites/{site}/containers?hostname={id}
    Note over O,S: destroy(id)
    O->>S: GET /sites/{site}/containers?hostname={id}
    S-->>O: numeric container id
    O->>S: DELETE /sites/{site}/containers/{numeric id}
    S->>K: delete
```

`status` is opensource-server's. The orchestrator polls `/health` on the internal URL
(`https://ozc-xxxx.<domain>` or `http://<ipv4>:8080`) until the computer answers.
