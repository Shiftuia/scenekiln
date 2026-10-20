# Build stage: compiles backend TypeScript and Vite React frontend
FROM node:22.23.3-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392 AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json ./
COPY src ./src
COPY public ./public
COPY public-src ./public-src
COPY scripts ./scripts

RUN npm run build:server
RUN npm run ui:build

# Runtime stage: production image without devDependencies (no tsx / no typescript)
FROM node:22.23.3-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392

# Audio recording happens in the browser (MediaRecorder, see
# public/control/index.html) and chunks are uploaded over HTTP — no audio
# tooling is needed. ffmpeg is here only as the image resizer for the
# campaign-photo reference derivative (src/image/resize.ts); `sharp` would
# be lighter, but it's an optional dependency and this keeps the image
# self-contained without a native npm build.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Run as an unprivileged user whose UID/GID match the host user that owns
# the bind-mounted ./data (see docker-compose.yml build.args) — otherwise
# every file the container writes under /app/data lands owned by root and
# the host user can't clean up or back up their own recordings without
# sudo. node:22-slim ships a pre-made `node` user at 1000:1000, which is
# already the common case, but override it if the host UID/GID differ.
ARG APP_UID=1000
ARG APP_GID=1000
RUN if [ "$APP_UID" != "1000" ] || [ "$APP_GID" != "1000" ]; then \
      groupmod -g "$APP_GID" node && usermod -u "$APP_UID" -g "$APP_GID" node; \
    fi

WORKDIR /app

COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev

# Compiled backend from builder stage (tsc compiles src/ into dist/)
COPY --from=builder --chown=node:node /app/dist ./dist
# UI build artifacts (Vite compiles public-src/ into public/app/, served statically)
COPY --from=builder --chown=node:node /app/public ./public
# Operational scripts compiled to JS (runnable via `node scripts/...` or `node dist/scripts/...`)
COPY --from=builder --chown=node:node /app/dist/scripts ./scripts
# Compatibility symlink so scripts importing ../src/*.js resolve to dist
RUN ln -s dist /app/src

# Versioned system prompts are loaded at runtime from /app/prompts.
COPY --chown=node:node prompts ./prompts
# Swagger UI static assets + hand-written OpenAPI spec, served at /docs
# and /openapi.json (see src/server/swagger-docs.ts).
COPY --chown=node:node swagger-ui ./swagger-ui
COPY --chown=node:node openapi.json ./openapi.json
# Numbered schema migrations, applied idempotently on every boot (src/db/migrate.ts).
COPY --chown=node:node migrations ./migrations

# /app/data holds campaigns/sessions/characters, bind-mounted from host
# ./data (per the per-service SQLite/data convention — human-browsable,
# never a named docker volume). Owned by the app user created above so a
# fresh bind mount (or one already chowned to the host UID) is writable
# without running the process as root.
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME ["/app/data"]
USER node

EXPOSE 9004

# Every service must expose /health (HTTP 200 when healthy).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "require('http').get('http://localhost:9004/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "dist/server/index.js"]
