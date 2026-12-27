#!/bin/bash
set -eu
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
unset NODE_OPTIONS
cd "$(dirname "$0")"
exec node workbench.mjs --demo "$@"
