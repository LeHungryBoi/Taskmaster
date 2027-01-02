#!/usr/bin/env bash
# ZITADEL v4 用户态（非 root）服务管理脚本，管理三个进程：
#   pg    -> 独立 PostgreSQL 17（127.0.0.1:15432，数据目录 $BASE_DIR/pg）
#   api   -> ZITADEL Go 服务（127.0.0.1:14121，start-from-init）
#   login -> ZITADEL Login V2 Next.js standalone UI（127.0.0.1:14122）
# 全部文件限制在 ZITADEL_HOME（默认 ~/data/zitadel）内：
#   PID 在 run/，日志在 logs/，密钥环境文件在 data/zitadel.env（0600），bootstrap PAT 在 bootstrap/。
# 不使用 root / sudo / systemd / docker。杀进程前校验 /proc/<pid>/cmdline 与 /proc/<pid>/cwd，
# 确保不会误杀其他目录或系统级进程。
#
# 用法：
#   bash scripts/zitadel-user-service.sh init
#   bash scripts/zitadel-user-service.sh start   [all|pg|api|login]
#   bash scripts/zitadel-user-service.sh stop    [all|pg|api|login]
#   bash scripts/zitadel-user-service.sh restart [all|pg|api|login]
#   bash scripts/zitadel-user-service.sh status  [all]

set -euo pipefail

BASE_DIR="${ZITADEL_HOME:-$HOME/data/zitadel}"
PG_ROOT="$BASE_DIR/pgsql-root"
PG_BIN="$PG_ROOT/usr/lib/postgresql/17/bin"
PG_DATA="$BASE_DIR/pg"
PG_PORT="${ZITADEL_PG_PORT:-15432}"
PG_LD_PATH="$PG_ROOT/usr/lib/x86_64-linux-gnu:$PG_ROOT/lib/x86_64-linux-gnu"

ZITADEL_BIN="$BASE_DIR/bin/zitadel"
API_PORT="${ZITADEL_API_PORT:-14121}"
LOGIN_DIR="$BASE_DIR/login"
LOGIN_PORT="${ZITADEL_LOGIN_PORT:-14122}"

PID_DIR="$BASE_DIR/run"
LOG_DIR="$BASE_DIR/logs"
CONF="$BASE_DIR/data/zitadel.env"
LOGIN_PAT="$BASE_DIR/bootstrap/login-client.pat"

mkdir -p "$PID_DIR" "$LOG_DIR" "$BASE_DIR/bootstrap"
chmod 700 "$BASE_DIR/data" 2>/dev/null || true

rand_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 | tr -d '\r\n'
  else
    node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))'
  fi
}

rand_alnum() {
  local n="${1:-24}"
  openssl rand -hex 64 | cut -c1-"$n"
}

# 首次生成 data/zitadel.env（含 32 字符 masterkey、会话 cookie 密钥、强初始管理员密码）。
init_conf() {
  umask 077
  mkdir -p "$BASE_DIR/data"
  chmod 700 "$BASE_DIR/data"
  if [ ! -s "$CONF" ]; then
    local pg_pass masterkey cookie_secret admin_pass domain
    domain="${ZITADEL_PUBLIC_DOMAIN:-zitadel.eating-shits.dynv6.net}"
    if [ -s "$BASE_DIR/data/pg-password" ]; then
      pg_pass="$(tr -d '\r\n' < "$BASE_DIR/data/pg-password")"
    else
      pg_pass="$(rand_hex)"
      printf '%s\n' "$pg_pass" > "$BASE_DIR/data/pg-password"
      chmod 600 "$BASE_DIR/data/pg-password"
    fi
    masterkey="$(rand_alnum 32)"
    cookie_secret="$(rand_hex)"
    admin_pass="Zt$(rand_alnum 20)!9aA"
    cat > "$CONF" <<EOF
ZITADEL_PUBLIC_DOMAIN="$domain"
ZITADEL_PUBLIC_SCHEME="https"
ZITADEL_PORT="$API_PORT"
ZITADEL_EXTERNALDOMAIN="$domain"
ZITADEL_EXTERNALPORT="443"
ZITADEL_EXTERNALSECURE="true"
ZITADEL_TLS_ENABLED="false"
ZITADEL_DATABASE_POSTGRES_DSN="postgresql://postgres:${pg_pass}@127.0.0.1:${PG_PORT}/zitadel?sslmode=disable"
ZITADEL_MASTERKEY="$masterkey"
ZITADEL_FIRSTINSTANCE_LOGINCLIENTPATPATH="$LOGIN_PAT"
ZITADEL_FIRSTINSTANCE_ORG_HUMAN_USERNAME="master"
ZITADEL_FIRSTINSTANCE_ORG_HUMAN_FIRSTNAME="Taskmaster"
ZITADEL_FIRSTINSTANCE_ORG_HUMAN_LASTNAME="Owner"
ZITADEL_FIRSTINSTANCE_ORG_HUMAN_EMAIL_ADDRESS="master@zitadel.local"
ZITADEL_FIRSTINSTANCE_ORG_HUMAN_EMAIL_VERIFIED="true"
ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORD="$admin_pass"
ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORDCHANGEREQUIRED="false"
ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_USERNAME="login-client"
ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_NAME="Automatically Initialized IAM_LOGIN_CLIENT"
ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_PAT_EXPIRATIONDATE="2099-01-01T00:00:00Z"
ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_REQUIRED="true"
ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_BASEURI="https://$domain/ui/v2/login/"
ZITADEL_OIDC_DEFAULTLOGINURLV2="https://$domain/ui/v2/login/login?authRequest="
ZITADEL_OIDC_DEFAULTLOGOUTURLV2="https://$domain/ui/v2/login/logout?post_logout_redirect="
ZITADEL_SAML_DEFAULTLOGINURLV2="https://$domain/ui/v2/login/login?samlRequest="
ZITADEL_LOGSTORE_ACCESS_STDOUT_ENABLED="false"
ZITADEL_INSTRUMENTATION_TRACE_EXPORTER_TYPE="none"
ZITADEL_INSTRUMENTATION_SERVICENAME="zitadel-api"
LOGIN_SESSION_COOKIE_SECRET="$cookie_secret"
EOF
    chmod 600 "$CONF"
    # 初始凭据单独留档（0600），绝不提交 git；仅在首次生成配置文件时写入。
    if [ ! -s "$BASE_DIR/data/initial-credentials.txt" ]; then
      cat > "$BASE_DIR/data/initial-credentials.txt" <<EOF
ZITADEL 初始凭据（请勿泄露，0600）
Issuer: https://$domain
登录名: master@zitadel.local （或组织内登录名 master）
密码: $admin_pass
说明: 该账号为首次初始化组织管理员；可通过 Passkey 绑定后免密码登录。
EOF
      chmod 600 "$BASE_DIR/data/initial-credentials.txt"
    fi
    echo "Generated $CONF (mode 600) and initial-credentials.txt"
  else
    chmod 600 "$CONF"
  fi
}

# 严格校验：PID 文件为纯数字、/proc/<pid> 存在、cmdline 包含固定字符串 marker、
# 且可选要求 cwd 等于指定目录（防误杀）。marker 绝不含密钥。
pid_alive_for() {
  local pid_file="$1" marker="$2" expect_cwd="${3:-}"
  [ -f "$pid_file" ] || return 1
  local pid cwd
  pid="$(tr -d '[:space:]' < "$pid_file")"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  [ "$pid" -ne "$$" ] || return 1
  [ -d "/proc/$pid" ] || return 1
  [ -r "/proc/$pid/cmdline" ] || return 1
  grep -aqF -- "$marker" "/proc/$pid/cmdline" || return 1
  if [ -n "$expect_cwd" ]; then
    cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)"
    case "$cwd" in
      "$expect_cwd"|"$expect_cwd"/*) ;;
      *) return 1 ;;
    esac
  fi
  return 0
}

read_pid() {
  tr -d '[:space:]' < "$1"
}

# Next.js 16 启动后会把 process.title 改成 "next-server (vX)"，覆盖 /proc/<pid>/cmdline。
# 因此 login 额外用 cwd（必须在 $LOGIN_DIR 下）与 environ 中的 token 文件路径双重确认身份。
login_pid_ok() {
  local pid_file="$1" server_js="$2" pid cwd
  [ -f "$pid_file" ] || return 1
  pid="$(tr -d '[:space:]' < "$pid_file")"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  [ "$pid" -ne "$$" ] || return 1
  [ -d "/proc/$pid" ] || return 1
  if ! grep -aqF -- "$server_js" "/proc/$pid/cmdline" 2>/dev/null; then
    grep -aq -- "next-server" "/proc/$pid/cmdline" 2>/dev/null || return 1
  fi
  cwd="$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)"
  case "$cwd" in
    "$LOGIN_DIR"|"$LOGIN_DIR"/*) ;;
    *) return 1 ;;
  esac
  [ -r "/proc/$pid/environ" ] || return 1
  grep -azqF -- "ZITADEL_SERVICE_USER_TOKEN_FILE=$LOGIN_PAT" "/proc/$pid/environ" 2>/dev/null
}

pg_is_up() {
  [ -x "$PG_BIN/pg_isready" ] || return 1
  LD_LIBRARY_PATH="$PG_LD_PATH" "$PG_BIN/pg_isready" -h 127.0.0.1 -p "$PG_PORT" -q
}

start_pg() {
  local pf="$PID_DIR/pg.pid"
  if pid_alive_for "$pf" "$PG_BIN/postgres" "$BASE_DIR"; then
    echo "pg already running (PID $(read_pid "$pf"))"
    return 0
  fi
  rm -f "$pf"
  [ -x "$PG_BIN/postgres" ] || { echo "Missing postgres binary: $PG_BIN/postgres" >&2; exit 1; }
  [ -s "$PG_DATA/PG_VERSION" ] || { echo "PostgreSQL data dir not initialized: $PG_DATA (请先运行 initdb -L $PG_ROOT/usr/share/postgresql/17)" >&2; exit 1; }
  (
    export LD_LIBRARY_PATH="$PG_LD_PATH${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    cd "$BASE_DIR"
    exec "$PG_BIN/postgres" -D "$PG_DATA" \
      -c listen_addresses=127.0.0.1 \
      -c port="$PG_PORT" \
      -c "unix_socket_directories=$PID_DIR" \
      -c dynamic_shared_memory_type=posix
  ) >> "$LOG_DIR/pg.log" 2>&1 < /dev/null &
  echo $! > "$pf"
  local i
  for i in $(seq 1 40); do
    if pg_is_up; then
      echo "Started pg on 127.0.0.1:$PG_PORT (PID $(cat "$pf"), log: $LOG_DIR/pg.log)"
      return 0
    fi
    sleep 0.5
  done
  echo "pg failed to become ready; see $LOG_DIR/pg.log" >&2
  exit 1
}

start_api() {
  init_conf
  local pf="$PID_DIR/api.pid"
  if pid_alive_for "$pf" "$ZITADEL_BIN" "$BASE_DIR"; then
    echo "api already running (PID $(read_pid "$pf"))"
    return 0
  fi
  rm -f "$pf"
  [ -x "$ZITADEL_BIN" ] || { echo "Missing zitadel binary: $ZITADEL_BIN" >&2; exit 1; }
  (
    set -a
    . "$CONF"
    set +a
    cd "$BASE_DIR"
    exec "$ZITADEL_BIN" start-from-init --masterkey "$ZITADEL_MASTERKEY"
  ) >> "$LOG_DIR/api.log" 2>&1 < /dev/null &
  echo $! > "$pf"
  echo "Started api on port $API_PORT (PID $(cat "$pf"), log: $LOG_DIR/api.log)"
}

start_login() {
  init_conf
  local pf="$PID_DIR/login.pid"
  local server_js="$LOGIN_DIR/apps/login/server.js"
  if login_pid_ok "$pf" "$server_js"; then
    echo "login already running (PID $(read_pid "$pf"))"
    return 0
  fi
  rm -f "$pf"
  [ -f "$server_js" ] || { echo "Missing login server.js: $server_js" >&2; exit 1; }
  local domain cookie_secret
  domain="$(sed -n 's/^ZITADEL_EXTERNALDOMAIN=//p' "$CONF" | head -n1 | tr -d '"')"
  cookie_secret="$(sed -n 's/^LOGIN_SESSION_COOKIE_SECRET=//p' "$CONF" | head -n1 | tr -d '"')"
  (
    export NODE_ENV=production
    export PORT="$LOGIN_PORT"
    export HOSTNAME=127.0.0.1
    export ZITADEL_API_URL="http://127.0.0.1:$API_PORT"
    export NEXT_PUBLIC_BASE_PATH="/ui/v2/login"
    export ZITADEL_SESSION_COOKIE_SECRET="$cookie_secret"
    export ZITADEL_SERVICE_USER_TOKEN_FILE="$LOGIN_PAT"
    export ZITADEL_TLS_ENABLED="false"
    export CUSTOM_REQUEST_HEADERS="Host:${domain},X-Forwarded-Proto:https"
    if [ -s "$LOGIN_PAT" ]; then
      export ZITADEL_SERVICE_USER_TOKEN="$(tr -d '[:space:]' < "$LOGIN_PAT")"
    fi
    cd "$LOGIN_DIR"
    exec node "$server_js"
  ) >> "$LOG_DIR/login.log" 2>&1 < /dev/null &
  echo $! > "$pf"
  echo "Started login on 127.0.0.1:$LOGIN_PORT (PID $(cat "$pf"), log: $LOG_DIR/login.log)"
}

stop_one() {
  local name="$1" marker="$2" expect_cwd="$3" sig="${4:-TERM}"
  local pf="$PID_DIR/$name.pid"
  if pid_alive_for "$pf" "$marker" "$expect_cwd"; then
    local pid
    pid="$(read_pid "$pf")"
    kill -"$sig" "$pid" 2>/dev/null || true
    local i
    for i in $(seq 1 40); do
      [ -d "/proc/$pid" ] || break
      sleep 0.25
    done
    if [ -d "/proc/$pid" ] && pid_alive_for "$pf" "$marker" "$expect_cwd"; then
      kill -KILL "$pid" 2>/dev/null || true
      sleep 0.5
    fi
    echo "Stopped $name (PID $pid)"
  else
    echo "$name is not running"
  fi
  rm -f "$pf"
}

status_one() {
  local name="$1" marker="$2" expect_cwd="$3"
  local pf="$PID_DIR/$name.pid"
  if pid_alive_for "$pf" "$marker" "$expect_cwd"; then
    echo "$name: running (PID $(read_pid "$pf"))"
  else
    echo "$name: stopped"
  fi
}

start_targets() {
  case "$1" in
    all) start_pg; start_api; start_login ;;
    pg) start_pg ;;
    api) start_api ;;
    login) start_login ;;
    *) echo "Unknown target: $1 (expected all|pg|api|login)" >&2; exit 2 ;;
  esac
}

stop_login() {
  local pf="$PID_DIR/login.pid" server_js="$LOGIN_DIR/apps/login/server.js"
  if login_pid_ok "$pf" "$server_js"; then
    local pid i
    pid="$(read_pid "$pf")"
    kill -TERM "$pid" 2>/dev/null || true
    for i in $(seq 1 40); do
      [ -d "/proc/$pid" ] || break
      sleep 0.25
    done
    if [ -d "/proc/$pid" ] && login_pid_ok "$pf" "$server_js"; then
      kill -KILL "$pid" 2>/dev/null || true
      sleep 0.5
    fi
    echo "Stopped login (PID $pid)"
  else
    echo "login is not running"
  fi
  rm -f "$pf"
}

stop_targets() {
  case "$1" in
    all)
      stop_login
      stop_one api "$ZITADEL_BIN" "$BASE_DIR"
      stop_one pg "$PG_BIN/postgres" "$BASE_DIR" INT
      ;;
    login) stop_login ;;
    api) stop_one api "$ZITADEL_BIN" "$BASE_DIR" ;;
    pg) stop_one pg "$PG_BIN/postgres" "$BASE_DIR" INT ;;
    *) echo "Unknown target: $1 (expected all|pg|api|login)" >&2; exit 2 ;;
  esac
}

CMD="${1:-status}"
TARGET="${2:-all}"

case "$CMD" in
  init) init_conf ;;
  start) start_targets "$TARGET" ;;
  stop) stop_targets "$TARGET" ;;
  restart) stop_targets "$TARGET"; start_targets "$TARGET" ;;
  status)
    status_one pg "$PG_BIN/postgres" "$BASE_DIR"
    status_one api "$ZITADEL_BIN" "$BASE_DIR"
    if login_pid_ok "$PID_DIR/login.pid" "$LOGIN_DIR/apps/login/server.js"; then
      echo "login: running (PID $(read_pid "$PID_DIR/login.pid"))"
    else
      echo "login: stopped"
    fi
    ;;
  *)
    echo "Unknown command: $CMD (expected start|stop|restart|status|init)" >&2
    exit 2
    ;;
esac
