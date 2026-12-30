#!/bin/zsh
# Recreate the host and plugin dependency trees from their own lock files.
# Freeze only this test copy. All profiles remain outside its package paths.
set -euo pipefail
umask 077
cd -- "${0:A:h:h:h}"
export PATH="$PWD/node/bin:/usr/bin:/bin" HOME="$PWD/isolation/home"
export TMPDIR="$PWD/isolation/tmp" npm_config_cache="$PWD/isolation/npm"
export GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0
root=$PWD
fixture=$(mktemp -d "$PWD/isolation/readonly-XXXXXX")
app="$fixture/native"
mkdir -p "$app/.instances" "$fixture/plugins"
cp native/*.{mjs,yml,json} "$app/"
mkdir -p "$fixture/runtime"
cp -cR runtime/agent "$fixture/runtime/"
ln -s "${root}/runtime/env" "$fixture/runtime/env"
for src in plugins/dsh-pangea*; do
  dst="$fixture/$src"
  mkdir -p "$dst"
  for file in "$src"/{package*.json,*.yml,*.js,src,scripts,vendor}(N); do
    cp -cR "$file" "$dst/"
  done
done
ln -s native/node_modules "$fixture/node_modules"
for dir in "$fixture/plugins/dsh-pangea-acp" "$app"; do
  (cd "$dir" && npm ci --offline --ignore-scripts --no-audit --no-fund)
done
node "$root/../scripts/install-tool-sidebar.mjs" "$app"
node "$root/../scripts/install-wait-feedback.mjs" "$app"
for src in dsh-pangea dsh-pangea-asset-catalog dsh-pangea-companion; do
  (cd "$fixture/plugins/$src" && node scripts/build-client.mjs)
  if [[ "$src" == dsh-pangea ]]; then
    # Compare the same installed navigation and tool client as prepare-rc4.
    node --input-type=module - "$fixture/plugins/$src" <<'NODE'
import { installSettings } from '../scripts/installed-settings.mjs'
import pkg from '../package.json' with {type:'json'}
import versions from './components.json' with {type:'json'}
installSettings(process.argv[2], pkg.version, versions)
NODE
  fi
  cmp "$root/plugins/$src/lib/client.js" "$fixture/plugins/$src/lib/client.js"
done
diff -qr "$app/node_modules/@deepseek-ai" "$root/native/node_modules/@deepseek-ai"
echo "Identical installed @deepseek-ai files and three rebuilt product clients"
find "$app/node_modules" "$fixture/plugins" -type f -exec chmod u-w {} +
find "$app/node_modules" "$fixture/plugins" -type d -exec chmod u-w {} +
chmod u-w "$app"/*.{mjs,yml,json} "$app"
[[ ! -w "$app" && ! -w "$app/node_modules" && -w "$app/.instances" ]]
for pass in 1 2; do
  (cd "$app" && node launcher.mjs --acp --instance=readonly --smoke)
done
echo "Read-only product install passed first and second launch."
