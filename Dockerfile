# syntax=docker/dockerfile:1.7
# VAP release images. Built only from an allowlisted source archive (see .dockerignore and
# release-allowlist.txt) in Cloud Build; never from a developer home directory or workspace.
# Base images are pinned by digest; versions are recorded in toolchain.json.

ARG NODE_SLIM=node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20
ARG NODE_FULL=node:24.21.0-bookworm@sha256:3d27e5c11e5786e309ec3e03f93ae536eb36e6e5eb3714d5eb3300a36157add0
# Runtime base: Red Hat UBI 10 minimal with Node.js 24 (freely redistributable under the UBI EULA).
# Chosen for 0.2.0-rc.1 because it scanned with no known vulnerabilities, where the Debian 12 slim
# base carried unfixed HIGH and CRITICAL findings in system packages VAP never uses.
ARG RUNTIME_BASE=registry.access.redhat.com/ubi10/nodejs-24-minimal@sha256:9664873d9beab59b0be7f099115efd4cca16163b57ce40875ed98dd69063aff8

FROM ${NODE_SLIM} AS build
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
COPY package.json package-lock.json tsconfig.base.json tsconfig.build.json ./
COPY packages ./packages
COPY apps ./apps
COPY fixtures ./fixtures
# Frozen lockfile, no install scripts (Playwright browsers are installed explicitly in the browser target).
RUN npm ci --ignore-scripts
RUN npm run build
# Playwright is a development dependency and an optional peer of
# @verified-action-protocol/adapters. npm marks it devOptional, which `prune --omit=dev` keeps, so
# it is removed explicitly: the supported runtime image carries no browser automation code. The experimental worker-browser target adds back these
# two lockfile-verified packages.
RUN mkdir -p /opt/browser-modules && cp -a node_modules/playwright node_modules/playwright-core /opt/browser-modules/
RUN npm prune --omit=dev --ignore-scripts \
 && rm -rf node_modules/playwright node_modules/playwright-core node_modules/.bin/playwright node_modules/.bin/playwright-core \
 && find packages apps fixtures -name "*.tsbuildinfo" -delete \
 && find packages apps fixtures -type d -name src -prune -exec rm -rf {} +

# tini, statically linked, for the runtime image (UBI has no tini package).
FROM ${NODE_SLIM} AS tini
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* \
 && /usr/bin/tini-static --version

# Runtime image for the API, worker jobs, sweeper, migration job and fixture.
FROM ${RUNTIME_BASE} AS runtime
ARG VAP_BUILD_VERSION=0.2.0-rc.1
ARG VAP_BUILD_COMMIT=unknown
# UBI security updates are applied on top of the pinned base. The npm CLI and nodemon are removed:
# the runtime never installs anything and never runs development tools. Setuid and setgid bits are
# cleared, so no binary can raise privileges inside the container
# (docs/security/runtime-decision-record.md). The runtime user is uid/gid 1000, as before.
USER 0
RUN microdnf -y update \
 && microdnf -y remove nodejs24-npm nodejs-nodemon \
 && microdnf clean all \
 && rm -rf /var/cache/dnf /var/cache/yum \
 && node --version \
 && find / -xdev -type f -perm /6000 -exec chmod a-s {} + \
 && test -z "$(find / -xdev -type f -perm /6000 -print -quit)" \
 && mkdir -p /app && chown 1000:1000 /app
# tini reaps orphaned children so process-group checks see real survivors, not zombies.
COPY --from=tini /usr/bin/tini-static /usr/bin/tini
WORKDIR /app
ENV NODE_ENV=production \
    VAP_ENV=production \
    VAP_BUILD_VERSION=${VAP_BUILD_VERSION} \
    VAP_BUILD_COMMIT=${VAP_BUILD_COMMIT} \
    VAP_ADAPTERS_CONFIG=/app/examples/config/adapters.fixture.json \
    VAP_WORKSPACE_ROOT=/tmp/vap-workspaces
COPY --from=build --chown=1000:1000 /app/node_modules ./node_modules
COPY --from=build --chown=1000:1000 /app/packages ./packages
COPY --from=build --chown=1000:1000 /app/apps ./apps
COPY --from=build --chown=1000:1000 /app/fixtures ./fixtures
COPY --from=build --chown=1000:1000 /app/package.json ./package.json
COPY --chown=1000:1000 examples/config ./examples/config
COPY --chown=1000:1000 LICENSE NOTICE ./
# The base image's Red Hat product labels describe Red Hat's image, not this one: they are
# replaced so VAP's image never presents itself as a Red Hat product. The license-terms label stays.
LABEL name="verified-action-protocol" \
      vendor="" \
      maintainer="" \
      version="${VAP_BUILD_VERSION}" \
      release="" \
      summary="VAP runtime: API, worker, sweeper, migration job and synthetic fixture" \
      description="VAP (Verified Action Protocol) runtime, built on Red Hat Universal Base Image 10 minimal with Node.js 24" \
      io.k8s.display-name="VAP runtime" \
      io.k8s.description="VAP (Verified Action Protocol) runtime" \
      io.openshift.tags="vap" \
      io.openshift.expose-services="8080:http" \
      com.redhat.component="" \
      url="https://github.com/arajgor1/verified-action-protocol" \
      help="https://github.com/arajgor1/verified-action-protocol/blob/main/docs/deployment-docker.md" \
      vcs-ref="" \
      vcs-type="" \
      cpe="" \
      com.redhat.deployments-dir="" \
      com.redhat.dev-mode="" \
      com.redhat.dev-mode.port="" \
      io.openshift.s2i.scripts-url="" \
      io.s2i.scripts-url="" \
      org.opencontainers.image.created="" \
      distribution-scope="public" \
      vap.base-image="registry.access.redhat.com/ubi10/nodejs-24-minimal" \
      vap.support="supported"
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "node"]
CMD ["apps/api/dist/main.js"]

# Worker image with pinned Playwright Chromium for the bounded browser adapter. Built on the same
# slim base as the runtime image; Playwright installs only Chromium's own system dependencies
# (the full node image shipped hundreds of unused packages with open HIGH/CRITICAL findings).
FROM ${NODE_SLIM} AS worker-browser
ARG VAP_BUILD_VERSION=0.2.0-rc.1
ARG VAP_BUILD_COMMIT=unknown
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    VAP_ENV=production \
    VAP_BUILD_VERSION=${VAP_BUILD_VERSION} \
    VAP_BUILD_COMMIT=${VAP_BUILD_COMMIT} \
    VAP_ENABLE_BROWSER=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    VAP_ADAPTERS_CONFIG=/app/examples/config/adapters.fixture.json \
    VAP_WORKSPACE_ROOT=/tmp/vap-workspaces
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /opt/browser-modules/ ./node_modules/
# Browser binaries are pinned by the Playwright version in the lockfile.
RUN node node_modules/playwright/cli.js install --with-deps chromium && chmod -R a+rX /ms-playwright \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY --from=build --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/apps ./apps
COPY --from=build --chown=node:node /app/fixtures ./fixtures
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --chown=node:node examples/config ./examples/config
COPY --chown=node:node LICENSE NOTICE ./
# Experimental: outside the supported v0.1 scope (docs/security/browser-image-assessment.md).
LABEL vap.support="experimental"
USER node
ENTRYPOINT ["/usr/bin/tini", "--", "node"]
CMD ["apps/worker/dist/main.js", "serve"]
