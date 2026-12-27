#!/bin/zsh
set -eu
cd -- "${0:A:h}"
exec "$PWD/../node/bin/node" ../../scripts/pangea-entry.cjs "$@"
