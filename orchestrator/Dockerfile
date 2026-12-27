# Build from the repository root to include the appliance's generated tool catalog.
FROM node:26-trixie-slim AS provider
WORKDIR /app/packages/computer-provider
COPY packages/computer-provider/package*.json ./
RUN npm ci --no-audit --no-fund
COPY packages/computer-provider/ ./
COPY docs/mcp-tools.json /app/docs/mcp-tools.json
RUN npm run build

FROM node:26-trixie-slim
ENV NODE_ENV=production
WORKDIR /app/orchestrator
COPY vendor/orchestrator-0.2.0.tgz /app/vendor/orchestrator-0.2.0.tgz
COPY orchestrator/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=provider /app/packages/computer-provider/dist /app/packages/computer-provider/dist
COPY packages/computer-provider/package.json /app/packages/computer-provider/package.json
COPY orchestrator/bin ./bin
USER node
EXPOSE 8090 8091
CMD ["node", "bin/orchestrator"]
