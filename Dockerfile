FROM node:22.21.1-bookworm-slim AS runtime-tools

# The deployment contract is Linux amd64, including when built on an ARM host.
# Fail instead of silently putting amd64 executables in an ARM image.
ARG TARGETARCH
RUN test "$TARGETARCH" = amd64
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Install the canonical package, not the bare CLI asset: Codex discovers its
# version-matched helpers and sandbox resources relative to this layout.
# Release assets are pinned by version AND SHA256.
RUN mkdir -p /opt/runtime-tools/codex \
    && curl --fail --location --silent --show-error \
        https://github.com/openai/codex/releases/download/rust-v0.159.2/codex-package-x86_64-unknown-linux-musl.tar.gz \
        -o /tmp/codex.tar.gz \
    && echo "9e2d29a713b94478b240dec2f10e11324cd05fad76dc43e7c639bdf8a1337a6b  /tmp/codex.tar.gz" | sha256sum --check --strict \
    && tar -xzf /tmp/codex.tar.gz -C /opt/runtime-tools/codex \
    && curl --fail --location --silent --show-error \
        https://github.com/cli/cli/releases/download/v2.91.0/gh_2.91.0_linux_amd64.tar.gz \
        -o /tmp/gh.tar.gz \
    && echo "304a0d2460f4a8847d2f192bad4e2a32cd9420d28716e7ae32198181b65b5f9c  /tmp/gh.tar.gz" | sha256sum --check --strict \
    && tar -xzf /tmp/gh.tar.gz -C /tmp \
    && cp /tmp/gh_2.91.0_linux_amd64/bin/gh /opt/runtime-tools/gh \
    && chmod 755 /opt/runtime-tools/codex/bin/* /opt/runtime-tools/codex/codex-resources/bwrap /opt/runtime-tools/codex/codex-path/rg /opt/runtime-tools/gh \
    && rm -rf /tmp/codex.tar.gz /tmp/gh.tar.gz /tmp/gh_2.91.0_linux_amd64

FROM node:22.21.1-bookworm-slim AS software-tools

# Slack software conversations clone repositories and run their Node toolchains.
# Share native build tools with the dependency build and the nonroot runtime.
# procps: QA process-group cleanup lists processes with ps.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl git ripgrep python3 make g++ procps \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global --ignore-scripts --no-audit --no-fund pnpm@11.0.0 \
    && npm cache clean --force
# Use the mounted GitHub CLI credentials, never credentials baked into the image.
RUN git config --system credential.https://github.com.helper '!/usr/local/bin/gh auth git-credential'

FROM software-tools AS dependencies

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY client/package.json ./client/package.json
# The coordinator runtime installs only the root package's production dependencies;
# Next.js and the console's toolchain stay in the control-panel build stage.
RUN node -e 'if (require("./package.json").packageManager !== "pnpm@" + require("child_process").execFileSync("pnpm", ["--version"], {encoding:"utf8"}).trim()) process.exit(1)' \
    && pnpm --filter software-factory install --prod --frozen-lockfile --ignore-scripts \
    && pnpm rebuild better-sqlite3 \
    && node -e 'require("better-sqlite3")(":memory:").close()'

# The control panel's traced standalone output is plain JavaScript (the build fails if
# a native addon is traced), so build it on the native builder platform.
FROM --platform=$BUILDPLATFORM node:22.21.1-bookworm-slim AS control-panel

WORKDIR /build
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm install --global --ignore-scripts --no-audit --no-fund pnpm@11.0.0 \
    && npm cache clean --force
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY client/package.json ./client/package.json
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY src/control-plane/contracts.ts ./src/control-plane/contracts.ts
COPY client ./client
RUN pnpm --filter factory-client build \
    && test -f client/.next/standalone/client/server.js \
    && test -z "$(find client/.next/standalone -name '*.node' -print -quit)"

FROM software-tools

WORKDIR /app
ENV NODE_ENV=production \
    HOME=/home/node \
    GIT_TERMINAL_PROMPT=0 \
    FACTORY_HOST=127.0.0.1 \
    FACTORY_PORT=3210 \
    FACTORY_DATABASE_PATH=/var/lib/factory/factory.sqlite

COPY --from=runtime-tools --chown=0:0 /opt/runtime-tools/codex/ /usr/local/
COPY --from=runtime-tools --chown=0:0 /opt/runtime-tools/gh /usr/local/bin/
COPY --from=dependencies /app/node_modules ./node_modules
# The QA worker runs this same digest as a fresh, nonroot runner container per
# boot (docs/qa-runner-container.md). Install the lockfile-pinned MCP Playwright's
# Chromium, FFmpeg and Debian libraries, root-owned and read-only at runtime. The
# runner always launches this full build by path, so skip the headless shell.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN node -e ' \
      const { createRequire } = require("node:module"); \
      const { spawnSync } = require("node:child_process"); \
      const { dirname, join } = require("node:path"); \
      const mcp = createRequire(require.resolve("@playwright/mcp")); \
      if (mcp("playwright/package.json").version !== "1.64.0-alpha-1789764292000") process.exit(2); \
      const cli = join(dirname(mcp.resolve("playwright/package.json")), "cli.js"); \
      process.exit(spawnSync(process.execPath, [cli, "install", "--with-deps", "--no-shell", "chromium"], { stdio: "inherit" }).status ?? 1); \
    ' \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 755 /usr/local/share/product-factory-qa \
    && node -e ' \
      const mcp = require("node:module").createRequire(require.resolve("@playwright/mcp")); \
      const settings = { PLAYWRIGHT_MCP_BROWSER: "chromium", PLAYWRIGHT_MCP_HEADLESS: "true", \
        PLAYWRIGHT_MCP_SANDBOX: "true", PLAYWRIGHT_MCP_EXECUTABLE_PATH: mcp("playwright").chromium.executablePath(), \
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH }; \
      for (const [key, value] of Object.entries(settings)) { \
        if (!/^[A-Za-z0-9_./-]+$/.test(value)) process.exit(3); \
        console.log("export " + key + "=" + value); \
      } \
    ' > /usr/local/share/product-factory-qa/qa-browser.env \
    && chmod 644 /usr/local/share/product-factory-qa/qa-browser.env \
    && chmod -R go-w /opt/ms-playwright
COPY package.json ./
COPY src ./src
COPY agents ./agents
COPY tools/playwright-mcp.json tools/qa-microphone.wav tools/qa-runner-check.ts tools/qa-deployments.ts ./tools/
# Same digest, separate container: deploy-host.sh runs the panel from here, never /app.
COPY --from=control-panel --chown=0:0 /build/client/.next/standalone /opt/factory-control-panel

# Mount a persistent volume here. Do not keep the authoritative DB in the image.
RUN mkdir -p /var/lib/factory /home/node/.codex /home/node/.config/gh \
    && chown node:node /var/lib/factory /home/node /home/node/.codex /home/node/.config /home/node/.config/gh \
    && chmod 700 /home/node/.codex /home/node/.config/gh
USER node
EXPOSE 3210
CMD ["node", "src/api/main.ts"]
