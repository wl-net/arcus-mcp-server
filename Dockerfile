# Serves MCP over HTTP once ARCUS_MCP_TRANSPORT=http is set (README, "HTTP mode").
# No setting is baked in: writes stay off unless the container turns them on.
#
# The node image is pinned by digest; keep both stages on the same one.
# Compile on the build machine's own platform: the output is plain JavaScript,
# so multi-platform builds don't run tsc under emulation
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ src/
RUN npm run build

# Runtime: production dependencies and the compiled output only
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist dist/
# It writes no files, so it runs with a read-only filesystem
USER node
EXPOSE 8000
# Exec form, so node is the process that gets SIGTERM
ENTRYPOINT ["node", "dist/index.js"]
