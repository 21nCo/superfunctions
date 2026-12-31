#!/bin/sh
set -eu

export HOST=127.0.0.1 PORT=4178 ORIGIN=http://127.0.0.1:4178
export SUPERCONSOLE_INSTALLATION="$PWD/local-installation.mjs"
exec node superconsole/build
