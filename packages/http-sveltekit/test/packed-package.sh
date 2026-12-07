#!/usr/bin/env bash
set -euo pipefail

scratch=$(mktemp -d "${TMPDIR:-/tmp}/http-sveltekit-package.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
tarball=$(npm pack --silent --ignore-scripts --pack-destination "$scratch")

for kit in 2.69.3 3.2.0; do
  consumer="$scratch/kit-$kit"
  mkdir "$consumer"
  cp test/consumer.mts "$consumer/"

  (
    cd "$consumer"
    echo "Checking the packed adapter with SvelteKit $kit"
    npm install --strict-peer-deps --ignore-scripts --no-audit --no-fund \
      "$scratch/$tarball" '@superfunctions/http@0.3.1' "@sveltejs/kit@$kit" \
      'typescript@6' '@types/node@22'

    node --input-type=module -e '
      import assert from "node:assert/strict";
      const { toSvelteKitHandler, toSvelteKitHandlers } = await import("@superfunctions/http-sveltekit");
      assert.equal(typeof toSvelteKitHandler, "function");
      assert.equal(typeof toSvelteKitHandlers, "function");
    '
    ./node_modules/.bin/tsc --noEmit --strict --module NodeNext --moduleResolution NodeNext --types node consumer.mts
  )
done
