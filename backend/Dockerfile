# Build context: backend/. Dependency versions/integrity come only from package-lock.json.
# Pin an independently reviewed image digest before deployment; no image is downloaded here.
ARG NODE_IMAGE=node:24.15.0-bookworm-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.container.json ./
COPY src ./src
RUN ./node_modules/.bin/tsc -p tsconfig.container.json

FROM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE} AS base-runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/container-dist/src ./dist/src
COPY --chown=node:node package.json ./
USER node
EXPOSE 8080
STOPSIGNAL SIGTERM

# Explicit opt-in target. Non-secret owner configuration is supplied by the revision,
# after the image digest is known; the SQL marker binds that exact configuration.
FROM base-runtime AS staging
CMD ["node", "dist/src/staging/main.js"]

# Default final target stays closed, regardless of environment variables.
FROM base-runtime AS runtime
CMD ["node", "dist/src/http_main.js"]
