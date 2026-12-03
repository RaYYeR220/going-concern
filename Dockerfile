# The fleet host: one process serving every agent's endpoint, the public API and the epoch scheduler.
FROM node:24-slim
WORKDIR /app
RUN corepack enable
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages ./packages
COPY apps/host ./apps/host
COPY apps/verifier ./apps/verifier
RUN pnpm install --frozen-lockfile --filter @going-concern/host... --filter @going-concern/verifier...
ENV NODE_ENV=production DATA_DIR=/data PORT=8787
VOLUME ["/data"]
EXPOSE 8787
CMD ["pnpm", "--filter", "@going-concern/host", "start"]
