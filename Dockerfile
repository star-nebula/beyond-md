# syntax=docker/dockerfile:1
#
# Demo image for bmd (beyond-md). Builds the CLI from source, bakes in the
# bundled sample corpus (test/fixtures/vault) as a writable vault, and warms the
# index + embedding model at build time so the container answers real searches
# on first request.
#
# This is a DEMO image: no auth, no TLS, not hardened for the public internet.

FROM node:22-bookworm-slim

# npm 12.2.0 is pinned by package.json devEngines; the image ships an older npm,
# so upgrade it before install. HUSKY / CI keep the repo's prepare scripts quiet.
ENV DEBIAN_FRONTEND=noninteractive \
    HUSKY=0 \
    CI=1

RUN npm install -g npm@12.2.0

WORKDIR /app

# 1) Dependencies. `--ignore-scripts` skips the repo's husky/codegraph prepare
#    hooks; native binaries that need no build (better-sqlite3 prebuilds,
#    sqlite-vec / sherpa-onnx-node platform packages) are shipped in the tarballs.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# 2) onnxruntime-node (the embedding backend) needs its own postinstall to fetch
#    the Linux native binary; run it explicitly because scripts were disabled.
RUN node node_modules/onnxruntime-node/script/install

# 3) Compile TypeScript. Dev dependencies are intentionally reused for the build
#    (kept in the final image — allowed for a demo; tsc/typescript add a few MB).
#    tsconfig.json includes src/test/eval, so copy all three: with only `src`
#    present tsc would infer `rootDir=src` and emit `dist/cli.js` instead of
#    `dist/src/cli.js`, which the CMD/DEMO_CLI path expects.
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
COPY eval ./eval
RUN npm run build

# 4) Demo HTTP layer + a writable sample corpus at /data/vault.
COPY demo ./demo
COPY test/fixtures/vault ./data/vault

# 5) Warm-up: build the SQLite index (.bmd.db) inside /data/vault and download
#    the Xenova/multilingual-e5-small embedding model into /root/.cache/huggingface
#    so the first request is instant and offline.
ENV OBSIDIAN_VAULT_PATH=/data/vault \
    BMD_SERVE_DISABLED=1
RUN node dist/src/cli.js reindex \
 && node dist/src/cli.js search "笔记" --json --limit 1 > /dev/null

# 6) Runtime configuration for the demo server.
ENV DEMO_VAULT=/data/vault \
    DEMO_PORT=8080 \
    NODE_ENV=production

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.DEMO_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "demo/server.mjs"]
