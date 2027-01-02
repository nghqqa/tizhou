#!/usr/bin/env bash
# 题舟服务端（dist-server + dist-web + package.json）一键原子发布脚本（带健康检查与失败自动回滚）。
#
# 用法（在仓库根目录或任意目录执行，Git Bash / Linux 均可）：
#   bash scripts/deploy-server.sh              # 构建 server + web → 原子同步 → 重启容器 → 健康检查
#   bash scripts/deploy-server.sh --no-build   # 跳过构建，直接发布现有 dist-server/ 与 dist-web/
#   bash scripts/deploy-server.sh --dry-run    # 仅校配置与本地产物，不执行任何远端写入
#
# 配置来源：复用 website/deploy/.env.deploy（已被 .gitignore 忽略；绝不在仓库内保存真实 IP/密钥）：
#   DEPLOY_HOST / DEPLOY_USER / DEPLOY_PORT(默认 22) / DEPLOY_SSH_KEY(可选)
#   SERVER_DEPLOY_DIR(默认 /opt/tizhou-server)
#   SERVER_CONTAINER_NAME(默认 tizhou-server)
#   SERVER_HEALTH_URL(默认 http://127.0.0.1:8787/api/health)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$ROOT_DIR/website/deploy/.env.deploy"

NO_BUILD=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --no-build) NO_BUILD=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help)
      sed -n '2,14p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      echo "[deploy-server] 未知参数：$arg" >&2
      exit 2
      ;;
  esac
done

if [ ! -f "$ENV_FILE" ]; then
  echo "[deploy-server] 缺少配置文件：$ENV_FILE" >&2
  echo "[deploy-server] 请参考 website/deploy/.env.deploy.example 填写服务器配置" >&2
  exit 1
fi

# shellcheck disable=SC1090
set -a
source "$ENV_FILE"
set +a

: "${DEPLOY_HOST:?未配置 DEPLOY_HOST}"
: "${DEPLOY_USER:?未配置 DEPLOY_USER}"
DEPLOY_PORT="${DEPLOY_PORT:-22}"
SERVER_DEPLOY_DIR="${SERVER_DEPLOY_DIR:-/opt/tizhou-server}"
SERVER_CONTAINER_NAME="${SERVER_CONTAINER_NAME:-tizhou-server}"
SERVER_HEALTH_URL="${SERVER_HEALTH_URL:-http://127.0.0.1:8787/api/health}"

SSH_OPTS=(-p "$DEPLOY_PORT" -o BatchMode=yes -o ConnectTimeout=10)
if [ -n "${DEPLOY_SSH_KEY:-}" ]; then
  SSH_OPTS+=(-i "$DEPLOY_SSH_KEY")
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# 仅在 SSH 握手/连接中断（退出码 255）时重试，远端命令本身报错立即失败
ssh_retry_file() {
  local input_file="$1"
  local remote_cmd="$2"
  local attempt=1
  local max_attempts=5
  local rc=0
  while [ "$attempt" -le "$max_attempts" ]; do
    set +e
    ssh "${SSH_OPTS[@]}" "$DEPLOY_USER@$DEPLOY_HOST" "$remote_cmd" < "$input_file"
    rc=$?
    set -e
    if [ "$rc" -eq 0 ]; then
      return 0
    fi
    if [ "$rc" -ne 255 ]; then
      return "$rc"
    fi
    if [ "$attempt" -lt "$max_attempts" ]; then
      echo "[deploy-server] SSH 连接被远端断开（255），2s 后重试（${attempt}/${max_attempts}）…" >&2
      sleep 2
    fi
    attempt=$((attempt + 1))
  done
  return "$rc"
}

if [ "$NO_BUILD" -eq 0 ]; then
  echo "[deploy-server] 构建 dist-server 与 dist-web…"
  (cd "$ROOT_DIR" && npm run build:server && npm run build:web)
else
  echo "[deploy-server] 跳过构建，直接校验现有 dist-server/ 与 dist-web/"
fi

for required in "$ROOT_DIR/dist-server/index.js" "$ROOT_DIR/dist-web/index.html" "$ROOT_DIR/package.json"; do
  if [ ! -f "$required" ]; then
    echo "[deploy-server] 缺少必要产物：$required" >&2
    exit 1
  fi
done

tar czf "$TMP_DIR/server-bundle.tar.gz" -C "$ROOT_DIR" dist-server dist-web package.json
BUNDLE_SIZE="$(wc -c < "$TMP_DIR/server-bundle.tar.gz" | tr -d ' ')"
echo "[deploy-server] 归档完成（${BUNDLE_SIZE} bytes）：dist-server + dist-web + package.json"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[deploy-server] --dry-run 模式：跳过远端上传与容器重启（目标：$SERVER_DEPLOY_DIR，容器：$SERVER_CONTAINER_NAME）"
  exit 0
fi

echo "[deploy-server] 同步至 $SERVER_DEPLOY_DIR 并重启容器 $SERVER_CONTAINER_NAME…"
ssh_retry_file "$TMP_DIR/server-bundle.tar.gz" "
  set -euo pipefail
  BASE='$SERVER_DEPLOY_DIR'
  CONTAINER='$SERVER_CONTAINER_NAME'
  HEALTH_URL='$SERVER_HEALTH_URL'
  STAGE=\"\$BASE/.incoming\"

  rm -rf \"\$STAGE\"
  mkdir -p \"\$STAGE\"
  tar xzf - -C \"\$STAGE\"
  test -f \"\$STAGE/dist-server/index.js\"
  test -f \"\$STAGE/dist-web/index.html\"
  test -f \"\$STAGE/package.json\"

  docker stop \"\$CONTAINER\" >/dev/null
  rm -rf \"\$BASE/dist-server.prev\" \"\$BASE/dist-web.prev\" \"\$BASE/package.json.prev\"
  mv \"\$BASE/dist-server\" \"\$BASE/dist-server.prev\"
  mv \"\$BASE/dist-web\" \"\$BASE/dist-web.prev\"
  cp \"\$BASE/package.json\" \"\$BASE/package.json.prev\"

  rollback() {
    echo '[deploy-server] 健康检查失败，自动回滚到上一版本…' >&2
    docker stop \"\$CONTAINER\" >/dev/null 2>&1 || true
    rm -rf \"\$BASE/dist-server\" \"\$BASE/dist-web\"
    mv \"\$BASE/dist-server.prev\" \"\$BASE/dist-server\"
    mv \"\$BASE/dist-web.prev\" \"\$BASE/dist-web\"
    cat \"\$BASE/package.json.prev\" > \"\$BASE/package.json\"
    rm -f \"\$BASE/package.json.prev\"
    docker start \"\$CONTAINER\" >/dev/null
    echo '[deploy-server] 已回滚并恢复旧版容器' >&2
  }

  mv \"\$STAGE/dist-server\" \"\$BASE/dist-server\"
  mv \"\$STAGE/dist-web\" \"\$BASE/dist-web\"
  cat \"\$STAGE/package.json\" > \"\$BASE/package.json\"
  rm -rf \"\$STAGE\"
  docker start \"\$CONTAINER\" >/dev/null

  HEALTH_OK=0
  for _ in \$(seq 1 15); do
    if curl -fsS \"\$HEALTH_URL\" >/dev/null 2>&1; then
      HEALTH_OK=1
      break
    fi
    sleep 1
  done

  if [ \"\$HEALTH_OK\" -ne 1 ]; then
    rollback
    exit 1
  fi

  rm -rf \"\$BASE/dist-server.prev\" \"\$BASE/dist-web.prev\" \"\$BASE/package.json.prev\"
  echo '[deploy-server] 健康检查通过：'
  curl -fsS \"\$HEALTH_URL\"
  echo ''
"

echo "[deploy-server] 发布完成：$SERVER_DEPLOY_DIR（$SERVER_CONTAINER_NAME）"
