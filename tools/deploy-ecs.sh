#!/usr/bin/env bash
# =============================================================
# 一键部署：本机(开发) -> ECS(运行)  游戏 + 教材
# 用法:
#   ./tools/deploy-ecs.sh                     # 游戏(git HEAD) + 已组装教材
#   ./tools/deploy-ecs.sh --rebuild           # 先从教材源 pnpm build 教材再部署
#   ./tools/deploy-ecs.sh --dry-run           # 只列将同步文件，不传不重启
#   ./tools/deploy-ecs.sh --rebuild --dry-run # 组合可用
# =============================================================
set -euo pipefail

# ====== 配置 ======
GAME_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"  # 本脚本所在仓库根
TEXTBOOK_SITE="/home/lee/教材编写/textbook-site"  # 教材站源码(VitePress, 独立仓库)
ECS_HOST="ecs"                            # ~/.ssh/config 别名 -> siit.duckdns.org
ECS_DIR="/home/ecs-user/闯关游戏"
ECS_APP="xingyu"
ECS_PORT="28080"
PUB_URL="http://118.178.235.189:${ECS_PORT}"

REBUILD=0
DRYRUN=0
for a in "$@"; do
  case "$a" in
    --rebuild)  REBUILD=1 ;;
    --dry-run)  DRYRUN=1 ;;
    -h|--help)  sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "未知参数: $a"; sed -n '2,11p' "$0"; exit 1 ;;
  esac
done

echo "══════════════════════════════════════════════"
echo "  部署 ECS: 游戏(git HEAD) + 教材(/textbook/)"
(( REBUILD==1 )) && echo "  [教材: 重新 build]"
(( DRYRUN==1 ))  && echo "  [DRY-RUN: 仅预览不上传]"
echo "══════════════════════════════════════════════"

# ---------- 0) 预检 ----------
echo "🔍 [0/5] 预检..."
command -v git >/dev/null || { echo "缺 git"; exit 1; }
if (( DRYRUN==0 )); then
  timeout 15 ssh -o BatchMode=yes "$ECS_HOST" "true" 2>/dev/null \
    || { echo "❌ ECS 不可达（ssh $ECS_HOST）"; exit 1; }
fi

# ---------- 1) 教材构建(可选) ----------
STAGE="/tmp/game_deploy_$$"
rm -rf "$STAGE" && mkdir -p "$STAGE"
LOCAL_TEXTBOOK="$GAME_REPO/public/textbook"
if (( REBUILD==1 )); then
  echo "🔨 [1/5] 重新构建教材站..."
  ( cd "$TEXTBOOK_SITE" && pnpm run build )  # 产物 docs/.vitepress/dist
  TEXTBOOK_SRC="$TEXTBOOK_SITE/docs/.vitepress/dist"
  [[ -d "$TEXTBOOK_SRC" ]] || { echo "❌ 教材 build 失败"; exit 1; }
else
  echo "🔨 [1/5] 使用已组装的教材站（未重建）..."
  TEXTBOOK_SRC="$LOCAL_TEXTBOOK"
fi

# ---------- 2) 组装: git HEAD + 教材(site) + 视频 ----------
echo "📦 [2/5] 导出游戏 git HEAD + 并入教材..."
git -C "$GAME_REPO" archive --format=tar HEAD | tar -x -C "$STAGE"
mkdir -p "$STAGE/public/textbook"
if (( REBUILD==1 )); then
  # 全新 site；assessment 已在 git HEAD 里
  rsync -a "$TEXTBOOK_SRC/" "$STAGE/public/textbook/"
else
  # 用现成 site（排除 assessment/videos，这两部分分别由 git 与下方视频步提供）
  rsync -a --exclude='assessment/' --exclude='videos/' \
        "$TEXTBOOK_SRC/" "$STAGE/public/textbook/"
fi
# 视频不在 git 也不在 build，始终从本地权威目录带上
mkdir -p "$STAGE/public/textbook/videos"
if [ -d "$LOCAL_TEXTBOOK/videos" ]; then
  rsync -a "$LOCAL_TEXTBOOK/videos/" "$STAGE/public/textbook/videos/"
fi

# ---------- 3) rsync 到 ECS ----------
EXCL=(--exclude='node_modules/' --exclude='.git/' --exclude='.gitignore'
      --exclude='ecosystem.config.js'
      --exclude='data/game.db' --exclude='data/game.db.*'
      --exclude='data/exam.db' --exclude='data/exam.db.*'
      --exclude='data/*.bak*')
echo "🚀 [3/5] rsync → ECS ($ECS_HOST)..."
if (( DRYRUN==1 )); then
  rsync -avz --dry-run "${EXCL[@]}" "$STAGE/" "$ECS_HOST:$ECS_DIR/" | tail -40
  echo "（DRY-RUN 结束，未上传）"; rm -rf "$STAGE"; exit 0
else
  rsync -avz "${EXCL[@]}" "$STAGE/" "$ECS_HOST:$ECS_DIR/"
fi

# ---------- 4) 重启 PM2 ----------
echo "🔧 [4/5] 重启 PM2 ($ECS_APP)..."
timeout 40 ssh -o BatchMode=yes "$ECS_HOST" "cd $ECS_DIR && pm2 restart $ECS_APP >/dev/null 2>&1; sleep 3; pm2 list | grep -E '$ECS_APP|online' | head -1"

# ---------- 5) 验证 ----------
echo "✅ [5/5] 验证..."
sleep 1
curl -s -o /dev/null -w "  首页        -> %{http_code}\n" --max-time 10 "$PUB_URL/index.html"    || true
curl -s -o /dev/null -w "  教材 /textbook/ -> %{http_code}\n" --max-time 10 "$PUB_URL/textbook/" || true
curl -s --max-time 10 "$PUB_URL/api/game/content" | grep -q '"ok":true' && echo "  内容接口    -> ok" || echo "  内容接口    -> FAIL"

rm -rf "$STAGE"
echo "🎉 部署完成：$PUB_URL/   教材：$PUB_URL/textbook/"
