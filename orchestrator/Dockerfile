# ozwell-computer orchestrator. Build from the repo root (it needs both MCP catalogs):
#   docker build -f orchestrator/Dockerfile -t ozwell-computer-orchestrator .
# Usually run through orchestrator/compose.yml.
FROM node:26-trixie-slim
ENV NODE_ENV=production
WORKDIR /app/orchestrator
COPY orchestrator/package.json orchestrator/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY orchestrator/src ./src
COPY orchestrator/bin ./bin
# Keep the legacy and multi-agent catalogs paired with the proxy.
COPY docs/mcp-tools.json docs/mcp-tools.multi-agent.json /app/docs/
USER node
EXPOSE 8090 8091
# telemetry.ts first, so its instrumentations see fastify, pino, undici and http load.
CMD ["node", "--import", "./src/telemetry.ts", "src/cli.ts"]
