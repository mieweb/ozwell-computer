# ozwell-computer orchestrator. Build from the repo root (it needs docs/mcp-tools.json):
#   docker build -f orchestrator/Dockerfile -t ozwell-computer-orchestrator .
# Usually run through orchestrator/compose.yml.
# Build the portable CLI for the per-device downloads on clean source checkouts.
FROM node:26-trixie-slim AS neb-package
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY scripts/package-neb.mjs scripts/neb-notices.mjs ./scripts/
COPY docs/neb.md docs/orchestrator.md ./docs/
RUN npm run pack:neb

FROM node:26-trixie-slim
ENV NODE_ENV=production
WORKDIR /app/orchestrator
COPY orchestrator/package.json orchestrator/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY orchestrator/installers/standalone-release.json ./installers/standalone-release.json
COPY orchestrator/src/installer-release.ts ./src/installer-release.ts
RUN node --input-type=module -e "import { installDownloads } from './src/installer-release.ts'; await installDownloads()"
COPY --from=neb-package /build/orchestrator/downloads/neb.tgz ./downloads/neb.tgz
COPY orchestrator/src ./src
COPY orchestrator/bin ./bin
# The default TOOL_CATALOG: ../../docs/mcp-tools.json relative to src/.
COPY docs/mcp-tools.json /app/docs/mcp-tools.json
# Shared reverse-channel wire contract used by the opt-in device pilot.
COPY src/device/protocol.ts /app/src/device/protocol.ts
ENV ORCHESTRATOR_DATA_DIR=/var/lib/ozwell-orchestrator
RUN mkdir -p /var/lib/ozwell-orchestrator && chown node:node /var/lib/ozwell-orchestrator
USER node
EXPOSE 8080 8091
# telemetry.ts first, so its instrumentations see fastify, pino, undici and http load.
CMD ["node", "--import", "./src/telemetry.ts", "src/cli.ts"]
