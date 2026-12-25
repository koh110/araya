import fs from 'node:fs/promises'
import path from 'node:path'

// 作業 session の PATH の先頭に置く git。dev root 配下の本体の checkout（linked worktree ではない方）を
// 書き換える操作を拒否する。指示だけでは本体の branch が切り替えられたため、shell の側で止める。
// 絶対 path の git や alias までは防がない（隔離ではなく、うっかりを止める仕組み）
function guardScript(binDir: string, devRoot: string) {
  const quote = (value: string) => {
    return `'${value.replaceAll("'", "'\\''")}'`
  }

  return `#!/bin/sh
bin_dir=${quote(binDir)}
dev_root=${quote(devRoot)}
PATH=$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vxF -- "$bin_dir" | paste -sd: -)
export PATH

# subcommand と、その前にある global option の数を調べる
sub=
globals=0
skip=0
for arg in "$@"; do
  if [ "$skip" = 1 ]; then
    skip=0
  else
    case $arg in
      -C | -c | --git-dir | --work-tree | --namespace | --config-env) skip=1 ;;
      -*) ;;
      *)
        sub=$arg
        break
        ;;
    esac
  fi
  globals=$((globals + 1))
done

case $sub in
  checkout | switch | reset | stash | rebase | merge | pull | commit | cherry-pick | revert | am | restore | clean) ;;
  *) exec git "$@" ;;
esac
case " $* " in
  *" stash list "* | *" stash show "*) exec git "$@" ;;
esac

# 同じ global option（-C など）で、対象の repository を調べる
probe() {
  keep=$globals
  for arg; do
    shift
    if [ "$keep" -gt 0 ]; then
      set -- "$@" "$arg"
      keep=$((keep - 1))
    fi
  done
  git "$@" rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel 2>/dev/null
}

info=$(probe "$@") || exec git "$@"
git_dir=$(printf '%s\\n' "$info" | sed -n 1p)
common_dir=$(printf '%s\\n' "$info" | sed -n 2p)
top=$(printf '%s\\n' "$info" | sed -n 3p)

case $top/ in
  "$dev_root"/*) ;;
  *) exec git "$@" ;;
esac
[ "$git_dir" = "$common_dir" ] || exec git "$@"

cat >&2 <<EOF
araya: 作業 session は本体の checkout で git $sub を実行できません: $top
利用者や他の作業が使っている場所です。専用の worktree を作り、その中で作業してください。
  git -C "$top" fetch origin
  git -C "$top" worktree add -b <branch> "$top/.worktree/<name>" origin/<default branch>
EOF
exit 1
`
}

// 起動のたびに書き直し、作業 session の shell に渡す PATH を返す
export async function installGitGuard(input: {
  dataDir: string
  devRoot: string
  path: string | undefined
}) {
  const binDir = path.join(input.dataDir, 'agent-bin')
  await fs.mkdir(binDir, { recursive: true, mode: 0o700 })
  const file = path.join(binDir, 'git')
  await fs.writeFile(file, guardScript(binDir, await fs.realpath(input.devRoot)))
  await fs.chmod(file, 0o700)

  return `${binDir}:${input.path ?? ''}`
}
