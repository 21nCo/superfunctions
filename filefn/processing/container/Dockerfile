# FileFn processing container (Cloudflare Containers image).
# Build from the repository root:
#   docker build --platform linux/amd64 -f filefn/processing/container/Dockerfile -t filefn-processing .
# The `build` stage also runs the container's test suite in CI.

ARG NODE_IMAGE=node:22-trixie-slim

FROM ${NODE_IMAGE} AS base
# CI passes the current week so cached builds still pick up Debian package
# updates at least weekly; it changes nothing in the image.
ARG APT_REFRESH=
# ffmpeg and tesseract (with English language data) are native tools the processors
# call. libvips is Debian's build, which reads PDFs through poppler; sharp is
# compiled against it below because sharp's prebuilt libvips has no PDF loader.
RUN echo "apt refresh: ${APT_REFRESH:-none}" \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates ffmpeg libvips42t64 tesseract-ocr tesseract-ocr-eng \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN corepack enable pnpm
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
  NPM_CONFIG_FUND=false \
  NPM_CONFIG_AUDIT=false

# The container's workspace and the workspaces it builds from source, in build order.
ENV FILEFN_CONTAINER_WORKSPACES="@superfunctions/observability @superfunctions/db @superfunctions/middleware @superfunctions/files @superfunctions/storage @superfunctions/storage-local @superfunctions/storage-r2 @filefn/server @filefn/processing @filefn/processing-container"

# The lockfile and the package manifests pnpm reads, so the dependency layers
# below stay cached until one of them changes. Keep this list in step with
# FILEFN_CONTAINER_WORKSPACES and Dockerfile.dockerignore.
FROM scratch AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs /
COPY packages/observability/package.json /packages/observability/
COPY packages/db/package.json /packages/db/
COPY packages/middleware/package.json /packages/middleware/
COPY packages/files/package.json /packages/files/
COPY packages/storage/package.json /packages/storage/
COPY packages/storage-local/package.json /packages/storage-local/
COPY packages/storage-r2/package.json /packages/storage-r2/
COPY filefn/server/package.json /filefn/server/
COPY filefn/processing/package.json /filefn/processing/
COPY filefn/processing/container/package.json /filefn/processing/container/

# Production dependencies. The prebuilt sharp binaries are removed so only the
# binding compiled against the system libvips can load.
FROM base AS deps-install
COPY --from=manifests / ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts \
    $(for name in $FILEFN_CONTAINER_WORKSPACES; do printf -- '--filter=%s... ' "$name"; done) \
  && find node_modules/.pnpm -type d -path '*/node_modules/@img/sharp-*' -prune -exec rm -rf {} +

# The production tree with the sources.
FROM deps-install AS deps
COPY . .
RUN rm -rf scripts

# Compiles sharp's binding against the system libvips (node-gyp ships with npm;
# the headers come from the Node image, so the build needs no network). It needs
# only the installed dependencies, so source changes don't rebuild it.
FROM deps-install AS sharp-native
ARG NODE_ADDON_API_VERSION=8.1.0
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential libvips-dev pkg-config python3 \
  && rm -rf /var/lib/apt/lists/*
RUN npm install --prefix /opt/sharp-build --ignore-scripts --no-save --no-package-lock "node-addon-api@${NODE_ADDON_API_VERSION}" \
  && cd "$(realpath filefn/processing/container/node_modules/sharp)/src" \
  && NODE_PATH=/opt/sharp-build/node_modules \
    node /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --nodedir=/usr/local \
  && rm -rf build/Release/obj.target build/Release/.deps \
  && mkdir -p /opt/sharp-native && cp -a build /opt/sharp-native/build

RUN <<'JS' node
const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const sharp = require(require.resolve('sharp', { paths: ['/app/filefn/processing/container'] }));

async function verifyLoaders() {
  assert.ok(sharp.format.pdf?.input?.buffer, 'sharp has no PDF buffer loader');
  assert.ok(sharp.format.svg?.input?.buffer, 'sharp has no SVG buffer loader');

  const dir = await mkdtemp(join(tmpdir(), 'filefn-svg-'));
  try {
    await sharp({ create: { width: 1, height: 1, channels: 4, background: 'blue' } })
      .png().toFile(join(dir, 'image.png'));
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="2" height="1">
      <rect width="1" height="1" fill="red"/>
      <image href="image.png" x="1" width="1" height="1"/>
    </svg>`);
    const svgPath = join(dir, 'sample.svg');
    await writeFile(svgPath, svg);

    const namedPixels = await sharp(svgPath).ensureAlpha().raw().toBuffer();
    assert.deepEqual([...namedPixels], [255, 0, 0, 255, 0, 0, 255, 255],
      'the named SVG should render both the red rectangle and the blue image');

    const png = await sharp(svg).png().toBuffer();
    assert.equal((await sharp(png).metadata()).format, 'png');
    const bufferPixels = await sharp(png).ensureAlpha().raw().toBuffer();
    assert.deepEqual([...bufferPixels], [255, 0, 0, 255, 0, 0, 0, 0],
      'the SVG buffer should render the red rectangle and leave the other pixel transparent');
    console.log('sharp', sharp.versions.sharp, 'libvips', sharp.versions.vips, 'PDF and SVG buffer loaders verified');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

verifyLoaders().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
JS

FROM base AS build
COPY --from=manifests / ./
RUN pnpm install --frozen-lockfile --ignore-scripts \
    $(for name in $FILEFN_CONTAINER_WORKSPACES; do printf -- '--filter=%s... ' "$name"; done) \
  && find node_modules/.pnpm -type d -path '*/node_modules/@img/sharp-*' -prune -exec rm -rf {} +
COPY . .
RUN for name in $FILEFN_CONTAINER_WORKSPACES; do npm run build --workspace "$name" || exit 1; done
COPY --from=sharp-native /opt/sharp-native/build /opt/sharp-native/build
RUN for manifest in filefn/processing filefn/processing/container; do \
      target="$(realpath "$manifest/node_modules/sharp")/src" \
      && cp -a /opt/sharp-native/build "$target" || exit 1; \
    done && rm -rf /opt/sharp-native

FROM base AS runtime
ENV NODE_ENV=production \
  PORT=8080
COPY --from=deps /app /app
COPY --from=sharp-native /opt/sharp-native/build /opt/sharp-native/build
RUN for manifest in filefn/processing filefn/processing/container; do \
      target="$(realpath "$manifest/node_modules/sharp")/src" \
      && cp -a /opt/sharp-native/build "$target" || exit 1; \
    done && rm -rf /opt/sharp-native
COPY --from=build /app/packages/observability/dist /app/packages/observability/dist
COPY --from=build /app/packages/db/dist /app/packages/db/dist
COPY --from=build /app/packages/middleware/dist /app/packages/middleware/dist
COPY --from=build /app/packages/files/dist /app/packages/files/dist
COPY --from=build /app/packages/storage/dist /app/packages/storage/dist
COPY --from=build /app/packages/storage-local/dist /app/packages/storage-local/dist
COPY --from=build /app/packages/storage-r2/dist /app/packages/storage-r2/dist
COPY --from=build /app/filefn/server/dist /app/filefn/server/dist
COPY --from=build /app/filefn/processing/dist /app/filefn/processing/dist
COPY --from=build /app/filefn/processing/container/dist /app/filefn/processing/container/dist
# The production install drops Middleware's dev dependency on its optional DB
# peer. FileFn supplies that peer for the rate-limit entry point in this image.
RUN mkdir -p /app/packages/middleware/node_modules/@superfunctions \
  && ln -sT /app/filefn/server/node_modules/@superfunctions/db /app/packages/middleware/node_modules/@superfunctions/db \
  && node --input-type=module -e 'await import("/app/packages/middleware/dist/rate-limit.js")'
WORKDIR /app/filefn/processing/container
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
