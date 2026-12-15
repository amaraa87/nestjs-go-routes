# Build it from the repository root:
#   docker build -f examples/basic/Dockerfile -t nestjs-go-routes-example .
#
# An application of your own does not need the "library" stage. It installs
# nestjs-go-routes like any other dependency.
FROM node:24-bookworm-slim AS library
WORKDIR /library
COPY package.json package-lock.json tsconfig.json tsconfig.build.json go.mod ./
COPY scripts ./scripts
COPY src ./src
COPY cmd ./cmd
COPY internal ./internal
RUN npm ci --no-audit --no-fund && npm pack --pack-destination /tmp

FROM node:24-bookworm-slim AS build
COPY --from=golang:1.27-bookworm /usr/local/go /usr/local/go
ENV PATH="/usr/local/go/bin:${PATH}" CGO_ENABLED=0
WORKDIR /app
COPY examples/basic/package.json examples/basic/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY --from=library /tmp/*.tgz /tmp/
RUN npm install --no-save --no-audit --no-fund /tmp/*.tgz
COPY examples/basic/tsconfig.json ./
COPY examples/basic/src ./src
COPY examples/basic/go ./go
RUN npm run build && npm prune --omit=dev --no-save && npm install --no-save --omit=dev --no-audit --no-fund /tmp/*.tgz

# Node.js and one static executable. There is no Go toolchain here.
FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
