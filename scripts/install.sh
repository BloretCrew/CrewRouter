#!/usr/bin/env bash
# CrewRouter 服务器一行安装与部署脚本
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/BloretCrew/CrewRouter/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/BloretCrew/CrewRouter/main/scripts/install.sh | bash -s -- --yes --port 20003

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

info()    { echo -e "${BLUE}[CrewRouter]${NC} $1"; }
success() { echo -e "${GREEN}[CrewRouter]${NC} $1"; }
warn()    { echo -e "${YELLOW}[CrewRouter]${NC} $1"; }
error()   { echo -e "${RED}[CrewRouter]${NC} $1" >&2; exit 1; }

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    error "请使用 root 用户或安装 sudo 后重试。"
  fi
fi

USE_MIRROR=0
DEPLOY_ARGS=()
for arg in "$@"; do
  if [ "$arg" = "--mirror" ]; then
    USE_MIRROR=1
  fi
  DEPLOY_ARGS+=("$arg")
done

# 1. 确保 curl 可用
if ! command -v curl >/dev/null 2>&1; then
  info "安装 curl..."
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO apt-get update -qq && $SUDO apt-get install -y -qq curl ca-certificates
  elif command -v dnf >/dev/null 2>&1; then
    $SUDO dnf install -y -q curl ca-certificates
  elif command -v yum >/dev/null 2>&1; then
    $SUDO yum install -y -q curl ca-certificates
  elif command -v apk >/dev/null 2>&1; then
    $SUDO apk add --no-cache curl ca-certificates
  else
    error "未找到 curl，请先手动安装 curl。"
  fi
fi

# 2. 安装 Docker（如缺失）
if ! command -v docker >/dev/null 2>&1; then
  info "未检测到 Docker，正在自动安装..."
  if [ "$USE_MIRROR" -eq 1 ]; then
    curl -fsSL https://get.docker.com | $SUDO sh -s -- --mirror Aliyun
  else
    curl -fsSL https://get.docker.com | $SUDO sh
  fi
  if command -v systemctl >/dev/null 2>&1; then
    $SUDO systemctl enable --now docker >/dev/null 2>&1 || true
  fi
  success "Docker 安装完成。"
fi

if ! $SUDO docker info >/dev/null 2>&1; then
  if command -v systemctl >/dev/null 2>&1; then
    $SUDO systemctl start docker >/dev/null 2>&1 || true
  fi
  $SUDO docker info >/dev/null 2>&1 || error "Docker 守护进程未启动，请检查 systemctl status docker。"
fi

# 3. 安装 Node.js >= 20（如缺失或版本过低）
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)
  if [ "$NODE_MAJOR" -ge 20 ]; then
    NEED_NODE=0
  fi
fi

if [ "$NEED_NODE" -eq 1 ]; then
  info "正在安装 Node.js 20 LTS..."
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | $SUDO bash -
    $SUDO apt-get install -y -qq nodejs
  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_20.x | $SUDO bash -
    if command -v dnf >/dev/null 2>&1; then
      $SUDO dnf install -y -q nodejs
    else
      $SUDO yum install -y -q nodejs
    fi
  elif command -v apk >/dev/null 2>&1; then
    $SUDO apk add --no-cache nodejs npm
  else
    error "请先安装 Node.js >= 20 后重试。"
  fi
  success "Node.js $(node -v) 安装完成。"
fi

# 4. 安装 @bloret-crew/crewrouter CLI
if ! command -v cr >/dev/null 2>&1; then
  info "正在安装 CrewRouter CLI (cr)..."
  NPM_FLAGS=()
  if [ "$USE_MIRROR" -eq 1 ]; then
    NPM_FLAGS+=(--registry=https://registry.npmmirror.com)
  fi
  $SUDO npm install -g @bloret-crew/crewrouter "${NPM_FLAGS[@]}"
  success "CrewRouter CLI 安装完成。"
fi

# 5. 执行一键部署（若 stdin 非 TTY 且未传 --yes，自动补 --yes）
HAS_YES=0
for arg in "${DEPLOY_ARGS[@]:-}"; do
  if [ "$arg" = "--yes" ] || [ "$arg" = "-y" ]; then
    HAS_YES=1
    break
  fi
done

if [ ! -t 0 ] && [ "$HAS_YES" -eq 0 ]; then
  DEPLOY_ARGS+=(--yes)
fi

info "开始执行 cr deploy..."
if [ "$(id -u)" -ne 0 ] && ! docker info >/dev/null 2>&1; then
  exec $SUDO cr deploy "${DEPLOY_ARGS[@]}"
else
  exec cr deploy "${DEPLOY_ARGS[@]}"
fi
