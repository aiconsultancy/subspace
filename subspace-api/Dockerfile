# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# The API alone by default. To build the web app in and serve it at /, name the subspace-web folder
# as the build context `web` (Compose does this through compose.yaml):
#   docker build --build-arg WEB=build --build-context web=../subspace-web -t subspace-api .
ARG WEB=none

FROM oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# The MCP Apps view: one self-contained HTML document, built with the SDK from the dev dependencies.
FROM oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e AS mcp-apps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY scripts/build-mcp-apps.ts ./scripts/
COPY src/decision-constants.ts src/web-origin.ts ./src/
COPY src/mcp-apps/contract.ts ./src/mcp-apps/
COPY src/mcp-apps/ui ./src/mcp-apps/ui
RUN bun run build:mcp-apps && test -f dist/mcp-apps/subspace-views.html

# Node 26 ships without Corepack, so install a pinned Corepack, which then runs the pnpm version
# named in the app's packageManager field.
FROM node:26.5.0-trixie-slim@sha256:715e55e4b84e4bb0ff48e49b398a848f08e55daed8eb6a0ea1839ae53bc57583 AS web-app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
RUN npm install --global corepack@0.36.0 && corepack enable pnpm
WORKDIR /web
# The manifest, lockfile and install settings first, so the installed packages stay cached until
# they change. pnpm refuses a frozen install when the lockfile's .pnpmfile.cjs checksum has no file.
COPY --from=web package.json pnpm-lock.yaml pnpm-workspace.yam[l] .pnpmfile.cj[s] .npmr[c] ./
RUN pnpm install --frozen-lockfile
# Never the host's installed packages or an earlier build, whatever the context's .dockerignore.
COPY --from=web --exclude=node_modules --exclude=dist . ./
RUN pnpm build && test -f dist/index.html

FROM oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e AS api
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends poppler-utils util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY scripts ./scripts
COPY drizzle ./drizzle
COPY drizzle-sqlite ./drizzle-sqlite
COPY --from=mcp-apps /app/dist/mcp-apps ./dist/mcp-apps
RUN install -d -o bun -g bun -m 0700 /app/.data
USER bun
ENV HOST=0.0.0.0 NODE_ENV=production
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s \
  CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:3000/health'); if (!r.ok) process.exit(1);"]
CMD ["sh", "-c", "bun run db:migrate && exec bun src/main.ts"]

# The API with the web app at /.
FROM api AS api-build
COPY --from=web-app /web/dist /app/web
ENV WEB_DIR=/app/web

# The API alone.
FROM api AS api-none

FROM api-${WEB}
