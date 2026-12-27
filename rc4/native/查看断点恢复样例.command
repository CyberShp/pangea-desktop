#!/bin/zsh
set -euo pipefail
umask 077
cd -- "${0:A:h}"
node="$PWD/../node/bin/node"
demo=$("$node" -p "require('./evidence/business-resume.json').instance")
[[ "$demo" =~ '^biztest-[a-z0-9-]+$' && -f ".instances/$demo/dsh/dsh-pangea-companion/tasks-v1.json" ]] || {
  echo '缺少可回看的隔离样例。'
  exit 1
}
typeset -a opts
opts=(--acp --instance="$demo")
if [[ "${1:-}" == "--check-ui" ]]; then opts+=(--check-ui --suite=restart); fi
echo "隔离演示使用本地模拟回复。点最近报告查看结果，回看不调用模型。"
exec /usr/bin/env -i PATH="$PWD/../node/bin:/usr/bin:/bin" HOME="$PWD/.buildhome" LANG=en_US.UTF-8 "$node" launcher.mjs "${opts[@]}"
