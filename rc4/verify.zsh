#!/bin/zsh
# Use a new workspace and the local test peers on each invocation.
set -euo pipefail
umask 077
cd -- "${0:A:h}"
root=$PWD
if [[ "${1:-}" != --isolated ]]; then
  exec /usr/bin/env -i PATH="$root/node/bin:/usr/bin:/bin" HOME="$root/isolation/home" \
    TMPDIR="$root/isolation/tmp" LANG=en_US.UTF-8 GIT_LFS_SKIP_SMUDGE=1 \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 \
    PANGEA_RC4_ISOLATED_ROOT="${PANGEA_RC4_ISOLATED_ROOT:-}" PYTHONDONTWRITEBYTECODE=1 /bin/zsh "$root/verify.zsh" --isolated
fi
export DSH_HOME="$HOME/dsh" XDG_CONFIG_HOME="$HOME/config" XDG_CACHE_HOME="$HOME/cache" XDG_DATA_HOME="$HOME/data"
mkdir -p "$HOME" "$TMPDIR" "$root/logs"
name=check-$(date +%s)-$$
logdir="$root/logs/$name"
mkdir "$logdir"
echo "$logdir"
function run_rc4_check () {
  local label=$1 rc=0
  shift
  "$@" > "$logdir/$label.log" 2>&1 || rc=$?
  printf '%s\t%d\n' "$label" "$rc" | tee -a "$logdir/results.tsv"
  if ((rc)); then tail -20 "$logdir/$label.log"; return "$rc"; fi
}
cd "$root/.."
run_rc4_check entry npm run check:entry
run_rc4_check build npm run build
run_rc4_check typecheck npm run typecheck
run_rc4_check host npm run test:host
cd "$root"
run_rc4_check acp node --test plugins/dsh-pangea-acp/tests/*.test.js
run_rc4_check extensionAPI node --test plugins/dsh-pangea-product/tests/*.test.mjs
cd "$root/native"
for suite in ui navigation spaces restoreSpaces extensions; do
  instance=$name-${suite/restoreSpaces/spaces}
  run_rc4_check "$suite" node launcher.mjs --acp --check-ui --suite="$suite" --instance="$instance"
done
for phase in native complete restart; do
  run_rc4_check "$phase" node checks/business.mjs "$phase"
done
run_rc4_check readback ./查看断点恢复样例.command --check-ui
cp evidence/*.json "$logdir/"
echo "验证结束，回执位于 $logdir"
