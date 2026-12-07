# One image for the three services (facilitator, box office, fans' agents); the command picks which one runs.
FROM node:24-bookworm-slim
RUN npm install -g pnpm@12.25.1 && apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
RUN CI=true pnpm install --frozen-lockfile \
      --filter @stubborn/facilitator... --filter @stubborn/box-office... --filter @stubborn/agent... \
 && pnpm store prune
ENV NODE_ENV=production \
    STUBBORN_SECRETS_DIR=/secrets \
    NODE_OPTIONS=--max-http-header-size=262144
USER node
