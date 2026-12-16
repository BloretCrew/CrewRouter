#!/bin/sh
# 一键检查/更新 materials/ 下的参考仓库快照。
#
# 这些目录最初是没有 .git 的源码快照。首次更新时脚本会浅克隆上游到临时目录，
# 再 rsync 同步到目标目录（被覆盖或删除的本地文件会备份到 materials/.backups/），
# 同时把克隆得到的 .git 一起同步过去。之后的更新只做增量 fetch + checkout。
#
# 用法：
#   scripts/update-materials.sh            # 更新全部可更新仓库
#   scripts/update-materials.sh --check    # 只检查，不修改任何文件
#   scripts/update-materials.sh --dry-run  # 只显示将要执行的动作
#   scripts/update-materials.sh --only codex,opencode
#   scripts/update-materials.sh --force    # 覆盖有本地修改的仓库（会备份 diff）
#   scripts/update-materials.sh --no-backup
#
# 环境变量：
#   MATERIALS_DIR       覆盖默认的 <repo>/materials 目录。
#   MATERIALS_MANIFEST  使用自定义清单文件（每行：name|git|url|branch|note，
#                       skip 行写 name|skip|||说明）。默认使用脚本内置清单。
#   MATERIALS_RETRIES / MATERIALS_RETRY_DELAY
#                       网络操作重试次数与间隔秒数（默认 3 次 / 5 秒）。

set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
MATERIALS_DIR=${MATERIALS_DIR:-$ROOT/materials}

mode=update
only=
force=0
backup=1

usage() {
  awk 'NR > 1 { if ($0 == "") exit; sub(/^# ?/, ""); print }' "$0"
}

while [ $# -gt 0 ]; do
  case $1 in
    --check) mode=check ;;
    --dry-run|-n) mode=dry-run ;;
    --only)
      [ $# -ge 2 ] || { echo "错误：--only 需要一个参数" >&2; exit 2; }
      only=$2
      shift
      ;;
    --only=*) only=${1#--only=} ;;
    --force) force=1 ;;
    --no-backup) backup=0 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "错误：未知参数 $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if ! command -v git >/dev/null 2>&1; then
  echo "错误：找不到 git" >&2
  exit 1
fi
if [ "$mode" != check ] && ! command -v rsync >/dev/null 2>&1; then
  echo "错误：更新快照需要 rsync" >&2
  exit 1
fi

export GIT_TERMINAL_PROMPT=0

short() {
  printf '%s' "$1" | cut -c1-7
}

ls_remote_sha() { # <url> <branch>
  attempts=${MATERIALS_RETRIES:-3}
  delay=${MATERIALS_RETRY_DELAY:-5}
  n=1
  while [ "$n" -le "$attempts" ]; do
    sha=$(timeout 30 git ls-remote --heads "$1" "refs/heads/$2" 2>/dev/null | awk 'NR==1{print $1}') || sha=
    if [ -n "$sha" ]; then
      printf '%s\n' "$sha"
      return 0
    fi
    if [ "$n" -lt "$attempts" ]; then
      echo "    读取上游失败，${delay}s 后重试（$n/$attempts）…" >&2
      sleep "$delay"
    fi
    n=$((n + 1))
  done
  return 1
}

clone_upstream() { # <url> <branch> <dest>
  attempts=${MATERIALS_RETRIES:-3}
  delay=${MATERIALS_RETRY_DELAY:-5}
  n=1
  while [ "$n" -le "$attempts" ]; do
    rm -rf "$3"
    if git clone --quiet --depth 1 --single-branch --branch "$2" "$1" "$3"; then
      return 0
    fi
    if [ "$n" -lt "$attempts" ]; then
      echo "    克隆失败，${delay}s 后重试（$n/$attempts）…" >&2
      sleep "$delay"
    fi
    n=$((n + 1))
  done
  return 1
}

fetch_upstream() { # <dir> <branch>
  attempts=${MATERIALS_RETRIES:-3}
  delay=${MATERIALS_RETRY_DELAY:-5}
  n=1
  while [ "$n" -le "$attempts" ]; do
    if git -C "$1" fetch --quiet --depth 1 origin "+refs/heads/$2:refs/remotes/origin/$2"; then
      return 0
    fi
    if [ "$n" -lt "$attempts" ]; then
      echo "    fetch 失败，${delay}s 后重试（$n/$attempts）…" >&2
      sleep "$delay"
    fi
    n=$((n + 1))
  done
  return 1
}

match_only() {
  [ -z "$only" ] && return 0
  case ",$only," in
    *",$1,"*) return 0 ;;
  esac
  # 也允许 shell 通配符，例如 --only 'open*'
  case $1 in
    $only) return 0 ;;
  esac
  return 1
}

mkdir -p "$MATERIALS_DIR"

updated=0
uptodate=0
skipped=0
blocked=0
planned=0
failed=0
matched=0
checked_update=0
checked_current=0
checked_snapshot=0
checked_skip=0
checked_failed=0

echo "materials 目录：$MATERIALS_DIR"
[ "$mode" = check ] && echo "模式：检查（只读）"
[ "$mode" = dry-run ] && echo "模式：预演（不修改文件）"

manifest=${MATERIALS_MANIFEST:-}
manifest_tmp=
if [ -z "$manifest" ]; then
  manifest_tmp=$(mktemp "${TMPDIR:-/tmp}/blora-materials.XXXXXX")
  manifest=$manifest_tmp
  trap 'rm -f "$manifest_tmp"' 0 1 2 15
  cat > "$manifest" <<'EOF'
codex|git|https://github.com/openai/codex|main|
opencode|git|https://github.com/anomalyco/opencode|dev|上游默认分支是 dev
qwen-code|git|https://github.com/QwenLM/qwen-code|main|
hermes-agent|git|https://github.com/NousResearch/Hermes-Agent|main|
kimi-cli|git|https://github.com/MoonshotAI/kimi-cli|main|上游已归档，通常不会再有新提交
pi-mono|git|https://github.com/earendil-works/pi|main|上游仓库名为 pi
grok-build|git|https://github.com/xai-org/grok-build|main|
zcode-ai-connect|git|https://github.com/xiao-hans/zcode-ai-connect|main|
claude-code-source-code|skip|||npm 包 @anthropic-ai/claude-code v2.1.88 的提取快照，无公开上游，需人工更新
BloraDesign3-ARCHIVE|skip|||本地设计归档，无上游
EOF
elif [ ! -f "$manifest" ]; then
  echo "错误：清单文件不存在：$manifest" >&2
  exit 2
fi

while IFS='|' read -r name kind url branch note; do
  [ -z "$name" ] && continue
  case $name in \#*) continue ;; esac
  match_only "$name" || continue
  matched=$((matched + 1))
  dir=$MATERIALS_DIR/$name

  if [ "$kind" = skip ]; then
    if [ "$mode" = check ]; then
      printf '  %-26s %s\n' "$name" "跳过：$note"
      checked_skip=$((checked_skip + 1))
    else
      printf '  %-26s 跳过：%s\n' "$name" "$note"
      skipped=$((skipped + 1))
    fi
    continue
  fi

  if [ "$mode" = check ]; then
    remote_sha=$(ls_remote_sha "$url" "$branch") || remote_sha=
    if [ -z "$remote_sha" ]; then
      printf '  %-26s 失败：无法读取上游 %s (%s)\n' "$name" "$url" "$branch"
      checked_failed=$((checked_failed + 1))
      continue
    fi
    if [ -e "$dir/.git" ] && git -C "$dir" rev-parse --git-dir >/dev/null 2>&1; then
      local_sha=$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)
      dirty=$(git -C "$dir" status --porcelain --untracked-files=no 2>/dev/null | wc -l | tr -d ' ')
      state=
      if [ "$local_sha" = "$remote_sha" ]; then
        state="已是最新 ($branch@$(short "$local_sha"))"
        checked_current=$((checked_current + 1))
      else
        state="可更新 $(short "$local_sha") -> $(short "$remote_sha") ($branch)"
        checked_update=$((checked_update + 1))
        [ "${local_sha:-}" = "" ] && state="可更新 -> $(short "$remote_sha") ($branch)"
      fi
      [ "$dirty" -gt 0 ] && state="$state；本地 $dirty 处已跟踪修改"
      printf '  %-26s %s\n' "$name" "$state"
    else
      printf '  %-26s 快照，无 .git；上游 %s@%s（首次更新将转换为 git 检出）\n' \
        "$name" "$branch" "$(short "$remote_sha")"
      checked_snapshot=$((checked_snapshot + 1))
    fi
    continue
  fi

  # ---- 更新模式 ----
  if [ ! -d "$dir" ] || [ -z "$(ls -A "$dir" 2>/dev/null | head -n 1)" ]; then
    action=clone
  elif [ -e "$dir/.git" ] && git -C "$dir" rev-parse --git-dir >/dev/null 2>&1; then
    action=incremental
  else
    action=convert
  fi

  if [ "$mode" = dry-run ]; then
    case $action in
      clone) printf '  %-26s 将克隆 %s (%s) 到 %s\n' "$name" "$url" "$branch" "$dir" ;;
      convert) printf '  %-26s 将克隆上游并接管现有快照，本地差异会备份\n' "$name" ;;
      incremental) printf '  %-26s 将 fetch %s (%s) 并更新\n' "$name" "$url" "$branch" ;;
    esac
    planned=$((planned + 1))
    continue
  fi

  if [ "$action" = clone ]; then
    echo "==> $name：克隆 $branch"
    if ! clone_upstream "$url" "$branch" "$dir"; then
      echo "    失败：无法克隆 $url" >&2
      failed=$((failed + 1))
      continue
    fi
    new_sha=$(git -C "$dir" rev-parse HEAD)
    echo "    完成：$branch@$(short "$new_sha")"
    updated=$((updated + 1))
    continue
  fi

  if [ "$action" = convert ]; then
    echo "==> $name：首次接管快照，克隆 $branch"
    tmp=$MATERIALS_DIR/.update-tmp/$name
    rm -rf "$tmp"
    mkdir -p "$MATERIALS_DIR/.update-tmp"
    if ! clone_upstream "$url" "$branch" "$tmp"; then
      echo "    失败：无法克隆 $url" >&2
      rm -rf "$tmp"
      failed=$((failed + 1))
      continue
    fi
    new_sha=$(git -C "$tmp" rev-parse HEAD)

    if [ "$backup" = 1 ]; then
      backup_dir=$MATERIALS_DIR/.backups/$name-$(date +%Y%m%d-%H%M%S)
      mkdir -p "$backup_dir"
      if ! rsync -a --checksum --delete --backup --backup-dir="$backup_dir" "$tmp"/ "$dir"/; then
        echo "    失败：同步到 $dir 失败" >&2
        rm -rf "$tmp"
        failed=$((failed + 1))
        continue
      fi
      if find "$backup_dir" -mindepth 1 -print -quit 2>/dev/null | grep -q .; then
        echo "    本地差异已备份：$backup_dir"
      else
        rmdir "$backup_dir" 2>/dev/null || true
      fi
    else
      if ! rsync -a --checksum --delete "$tmp"/ "$dir"/; then
        echo "    失败：同步到 $dir 失败" >&2
        rm -rf "$tmp"
        failed=$((failed + 1))
        continue
      fi
    fi
    rm -rf "$tmp"
    echo "    完成：$branch@$(short "$new_sha")"
    updated=$((updated + 1))
    continue
  fi

  # ---- 已有 git 检出：增量更新 ----
  echo "==> $name：增量更新 $branch"
  origin_url=$(git -C "$dir" remote get-url origin 2>/dev/null || true)
  if [ -n "$origin_url" ] && [ "$origin_url" != "$url" ]; then
    if [ "$force" != 1 ]; then
      echo "    跳过：origin 是 $origin_url，与清单中的 $url 不一致（用 --force 修正）"
      skipped=$((skipped + 1))
      continue
    fi
    git -C "$dir" remote set-url origin "$url"
  fi

  dirty=$(git -C "$dir" status --porcelain --untracked-files=no 2>/dev/null | wc -l | tr -d ' ')

  old_sha=$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)
  if ! fetch_upstream "$dir" "$branch"; then
    echo "    失败：无法 fetch $url ($branch)" >&2
    failed=$((failed + 1))
    continue
  fi
  new_sha=$(git -C "$dir" rev-parse "refs/remotes/origin/$branch")

  if [ -n "$old_sha" ] && [ "$old_sha" = "$new_sha" ]; then
    echo "    已是最新：$branch@$(short "$new_sha")"
    uptodate=$((uptodate + 1))
    continue
  fi

  if [ "$dirty" -gt 0 ] && [ "$force" != 1 ]; then
    echo "    受阻：上游有更新，但工作区有 $dirty 处已跟踪修改；查看：git -C \"$dir\" diff"
    echo "          确认可丢弃后用 --force 覆盖（会先备份 diff）"
    blocked=$((blocked + 1))
    continue
  fi

  if [ "$dirty" -gt 0 ] && [ "$backup" = 1 ]; then
    backup_dir=$MATERIALS_DIR/.backups/$name-$(date +%Y%m%d-%H%M%S)
    mkdir -p "$backup_dir"
    git -C "$dir" diff HEAD > "$backup_dir/local-changes.patch" 2>/dev/null || true
    echo "    本地修改已备份：$backup_dir/local-changes.patch"
  fi

  if ! git -C "$dir" checkout --quiet -f -B "$branch" "$new_sha"; then
    echo "    失败：无法切换到 $branch@$(short "$new_sha")，可能有未跟踪文件冲突" >&2
    failed=$((failed + 1))
    continue
  fi
  git -C "$dir" branch --set-upstream-to="origin/$branch" "$branch" >/dev/null 2>&1 || true
  echo "    已更新：$(short "$old_sha") -> $(short "$new_sha")"
  updated=$((updated + 1))
done < "$manifest"

if [ "$matched" -eq 0 ]; then
  echo "错误：--only '$only' 没有匹配任何仓库" >&2
  exit 2
fi

echo
if [ "$mode" = check ]; then
  echo "检查完成：可更新 $checked_update，已最新 $checked_current，快照 $checked_snapshot，跳过 $checked_skip，失败 $checked_failed"
  [ "$checked_failed" -eq 0 ]
elif [ "$mode" = dry-run ]; then
  echo "预演完成：将处理 $planned 个仓库（未修改任何文件）"
else
  echo "完成：更新 $updated，已最新 $uptodate，跳过 $skipped，受阻 $blocked，失败 $failed"
  [ "$failed" -eq 0 ] && [ "$blocked" -eq 0 ]
fi