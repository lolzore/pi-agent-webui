# Pi Agent WebUI — runs the pi coding agent in RPC mode and serves the browser UI.
FROM node:22-bookworm-slim AS build

WORKDIR /app

# Toolchain first so the dependency layer is cached independently of the code.
COPY package.json package-lock.json /app/
RUN npm ci --no-audit --no-fund

COPY bridge/package.json bridge/package-lock.json /app/bridge/
RUN cd /app/bridge && npm ci --no-audit --no-fund

COPY bridge /app/bridge
COPY web /app/web

# The web is an esbuild bundle and the bridge is TypeScript ESM compiled in place;
# the final image gets only the emitted JavaScript and web/dist.
RUN npm run build:web && npm run build:bridge

RUN mkdir -p /out/bridge/routes \
 && cp bridge/*.js bridge/package.json bridge/package-lock.json /out/bridge/ \
 && cp bridge/routes/*.js /out/bridge/routes/ \
 && rm -f /out/bridge/mock_agent.js

# ── runtime ────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim

# git is useful for the agent's repo tools; ca-certs for API calls
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep \
 && rm -rf /var/lib/apt/lists/*

# Which pi the container runs. The default matches the package/version this
# WebUI is developed and tested against; @mariozechner/pi-coding-agent (the
# original pi-mono package) works as well. Built as an argument so a build can
# pick a different one without editing the file. The version is pinned rather
# than @latest: the RPC surface is what the bridge talks to, and a silent major
# bump should not be able to break an image that used to build.
ARG PI_PACKAGE=@earendil-works/pi-coding-agent
ARG PI_VERSION=1.10.0
RUN npm install -g "${PI_PACKAGE}@${PI_VERSION}"

WORKDIR /app
COPY --from=build /out/bridge /app/bridge
COPY --from=build /app/web/dist /app/web/dist

# Runtime dependency only (ws).
RUN cd /app/bridge && npm ci --omit=dev --no-audit --no-fund

# PI_SKIP_VERSION_CHECK=1: the agent must not fetch its latest version on every
# start. /statistics is local (it folds the session files) and keeps working.
#
# PI_TELEMETRY used to be set here as well. pi removed telemetry reporting and
# that variable in 1.7.0, so on the version this image installs it is dead - and
# setting it in the image while bridge/agent.ts still forces it on the child it
# spawns would have been cosmetic anyway. The bridge keeps forcing it because it
# is the only thing holding the default off for anyone who runs the WebUI against
# a pi older than 1.7.0, where the variable still means something.
# Bind every interface inside the container: Docker forwards a published port to
# the container's address, never to its loopback, so the default 127.0.0.1 left
# `docker compose up` serving a UI that could not connect. The port mapping, not
# the bridge, is the boundary here.
ENV PI_WEBUI_HOST=0.0.0.0     PORT=3000 \
    WORKSPACE_DIR=/workspace \
    PI_SESSION_DIR=/root/.pi/agent/sessions \
    PI_COMMAND="pi --mode rpc" \
    PI_SKIP_VERSION_CHECK=1

EXPOSE 3000
WORKDIR /workspace
CMD ["node", "/app/bridge/server.js"]
