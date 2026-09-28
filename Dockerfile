FROM node:22.21.1-bookworm-slim AS dependencies

WORKDIR /app

# better-sqlite3 is a native addon; build it for the same Linux runtime used below.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@11.0.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts \
    && pnpm rebuild better-sqlite3 \
    && node -e 'require("better-sqlite3")(":memory:").close()'

FROM node:22.21.1-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    FACTORY_HOST=127.0.0.1 \
    FACTORY_PORT=3210 \
    FACTORY_DATABASE_PATH=/var/lib/factory/factory.sqlite

COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

# Mount a persistent volume here. Do not keep the authoritative DB in the image.
RUN mkdir -p /var/lib/factory && chown node:node /var/lib/factory
USER node
EXPOSE 3210
CMD ["node", "src/api/main.ts"]
