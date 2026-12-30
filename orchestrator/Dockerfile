# ozwell-computer orchestrator. Build from the repo root (it needs docs/mcp-tools.json):
#   docker build -f orchestrator/Dockerfile -t ozwell-computer-orchestrator .
# Usually run through orchestrator/compose.yml.
FROM node:26-trixie-slim
ENV NODE_ENV=production
WORKDIR /app/orchestrator
COPY orchestrator/package.json orchestrator/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
# Docker seeds a new registry volume with this directory's owner and mode.
RUN install -d -o node -g node -m 0700 /var/lib/ozwell-orchestrator
COPY orchestrator/src ./src
COPY orchestrator/bin ./bin
# The default TOOL_CATALOG: ../../docs/mcp-tools.json relative to src/.
COPY docs/mcp-tools.json /app/docs/mcp-tools.json
USER node
EXPOSE 8090 8091
# telemetry.ts first, so its instrumentations see fastify, pino, undici and http load.
CMD ["node", "--import", "./src/telemetry.ts", "src/cli.ts"]
