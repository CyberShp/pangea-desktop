#!/usr/bin/env bash
# Build from an isolated desktop checkout. Never use a floating companion branch.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
test "$(basename "$PWD")" = desktop
test "$(git rev-parse HEAD)" = "$PANGEA_DESKTOP_SHA"
export GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0 PYTHONDONTWRITEBYTECODE=1
export PANGEA_RC4_ISOLATED_ROOT="$(cd .. && pwd -P)" PANGEA_PACKAGE_ONLY=1
export npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false
root="$PANGEA_RC4_ISOLATED_ROOT"
test ! -e "$root/release-output"
for item in dshPangea:dsh-pangea pangeaAgent:pangea-agent pangeaVerify:pangea-verify; do
  key="${item%%:*}"
  name="${item#*:}"
  revision="$(node -e 'const key=process.argv[1];const pin=require("./pangea.components.json")[key];if(pin.commit!==require("./rc4/components.json")[key]||pin.repository!=="https://github.com/CyberShp/"+process.argv[2]+".git")process.exit(1);console.log(pin.commit)' "$key" "$name")"
  [[ "$revision" =~ ^[a-f0-9]{40}$ ]]
  target="$root/$name"
  if [[ ! -d "$target/.git" ]]; then
    mkdir "$target"
    git init -q "$target"
    git -C "$target" -c core.autocrlf=false fetch -q --no-tags --no-recurse-submodules --depth=1 "https://github.com/CyberShp/$name.git" "$revision"
    git -C "$target" -c core.autocrlf=false checkout -q --detach FETCH_HEAD
  fi
  test "$(git -C "$target" rev-parse HEAD)" = "$revision"
  test -z "$(git -C "$target" status --porcelain)"
done
test -z "$(git status --porcelain)"
mkdir -p "$root/runtime"
mkdir "$root/runtime/verify"
for part in bin skills src tools; do cp -R "$root/pangea-verify/$part" "$root/runtime/verify/"; done
npm ci --ignore-scripts --no-audit --no-fund
npm run check:entry
npm run typecheck
(cd rc4/windows/manager && GO111MODULE=off go test ./...)
(cd rc4/windows && GO111MODULE=off go test project_git.go project_git_test.go agent_profile.go agent_profile_test.go)
node --test test/release-fresh.test.mjs test/release-version-check.test.mjs test/windows-receipt.test.mjs \
  rc4/native/tests/identity-history.test.mjs rc4/native/tests/build-link.test.mjs rc4/native/tests/native-input.test.mjs rc4/native/tests/desktop-diagnostics.test.mjs rc4/native/tests/installed-workspace.test.mjs \
  rc4/native/tests/project-git-channel.test.mjs rc4/native/tests/agent-path.test.mjs rc4/native/tests/stage.test.mjs rc4/native/tests/installed-update.test.mjs rc4/native/tests/installed-update-menu.test.mjs \
  rc4/native/tests/update-motion.test.mjs rc4/native/tests/product-frame.test.mjs
npm run package:win -- --cache "$root/downloads" --out "$root/release-output"
node scripts/rc4-inputs.mjs
git diff --exit-code
git -C "$root/dsh-pangea" diff --exit-code
cd "$root/release-output"
version="$(node -p "require('../desktop/package.json').version")"
installer="PANGEA-Desktop-Setup-$version-x64.exe"
test -s "$installer"
sha256sum "$installer" | cmp - SHA256SUMS
