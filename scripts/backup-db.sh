#!/bin/bash

# ============================================================
# VideoCMS 数据库备份脚本（含客户端加密与异地推送）
# 用法: ./scripts/backup-db.sh
#
# 定时任务配置（Cron）:
#   0 */6 * * * cd /path/to/videocms && ./scripts/backup-db.sh >> /var/log/videocms-backup.log 2>&1
#
# 客户端加密（推荐，二选一）:
#   - BACKUP_AGE_RECIPIENT: age 公钥（输出 .sql.gz.age）
#   - BACKUP_GPG_RECIPIENT: GPG 接收者指纹/邮箱（输出 .sql.gz.gpg）
#
# 支持的异地推送方式（通过环境变量控制）:
#   - BACKUP_S3_BUCKET:    推送到 S3 / MinIO / Cloudflare R2（默认启用 --sse AES256）
#   - BACKUP_REMOTE_HOST:  通过 rsync + SSH 严格主机校验推送到远端服务器
# ============================================================

set -euo pipefail
# 确保所有新建目录与备份文件仅属主可读写，防止同机低权限用户读取敏感库备份
umask 077

# ---------- 配置 ----------
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

# 安全加载 .env 环境变量（若存在，外部显式传入的环境变量优先）
if [ -f "${PROJECT_DIR}/.env" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        case "$line" in
            ""|\#*) continue ;;
        esac
        if [[ "$line" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
            key="${line%%=*}"
            val="${line#*=}"
            if [[ "$val" =~ ^\"(.*)\"$ ]] || [[ "$val" =~ ^\'(.*)\'$ ]]; then
                val="${BASH_REMATCH[1]}"
            fi
            if [ -z "${!key+x}" ]; then
                export "${key}=${val}"
            fi
        fi
    done < "${PROJECT_DIR}/.env"
fi

BACKUP_DIR="${BACKUP_DIR:-${PROJECT_DIR}/backups}"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
MAX_LOCAL_DAYS="${BACKUP_RETENTION_DAYS:-7}"

# 严格校验保留天数为非负整数，防止参数注入
if ! [[ "$MAX_LOCAL_DAYS" =~ ^[0-9]+$ ]]; then
    echo "❌ [$(date)] 错误：BACKUP_RETENTION_DAYS 必须为非负整数（当前值: ${MAX_LOCAL_DAYS}）" >&2
    exit 1
fi

DB_CONTAINER="${POSTGRES_CONTAINER:-videocms_db}"
DB_HOST="${POSTGRES_HOST:-}"
DB_PORT="${POSTGRES_PORT:-5432}"
DB_USER="${POSTGRES_USER:-postgres}"
DB_NAME="${POSTGRES_DB:-videocms}"
DB_PASSWORD="${POSTGRES_PASSWORD:-}"

# 临时文件追踪与失败自动清理（防止中途失败残留未压缩明文 SQL）
TMP_SQL=""
TMP_GZ=""
TMP_ENC=""

cleanup_temp_files() {
    local exit_code=$?
    for tmp in "$TMP_SQL" "$TMP_GZ" "$TMP_ENC"; do
        if [ -n "$tmp" ] && [ -e "$tmp" ]; then
            rm -f "$tmp"
        fi
    done
    if [ "$exit_code" -ne 0 ]; then
        echo "❌ [$(date)] 备份流程异常中止 (exit=${exit_code})，已清理临时文件" >&2
    fi
}
trap cleanup_temp_files EXIT

# ---------- 本地备份 ----------

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TMP_SQL="$(mktemp "${BACKUP_DIR}/.db_backup_${TIMESTAMP}.XXXXXX.sql.tmp")"
chmod 600 "$TMP_SQL"

# 使用 docker exec 调用 PostgreSQL 容器内的 pg_dump
if docker ps --format '{{.Names}}' | grep -Fxq "$DB_CONTAINER"; then
    echo "   使用 docker exec ${DB_CONTAINER} 进行 pg_dump (db=${DB_NAME}, user=${DB_USER})"
    PG_DUMP_ARGS=(-U "$DB_USER" -d "$DB_NAME" -p "$DB_PORT")
    if [ -n "$DB_HOST" ]; then
        PG_DUMP_ARGS=(-h "$DB_HOST" "${PG_DUMP_ARGS[@]}")
    fi

    # 执行备份（通过环境变量传递密码，避免暴露在命令行参数中）
    if [ -n "$DB_PASSWORD" ]; then
        PGPASSWORD="$DB_PASSWORD" docker exec -e PGPASSWORD "$DB_CONTAINER" pg_dump "${PG_DUMP_ARGS[@]}" > "$TMP_SQL"
    else
        docker exec "$DB_CONTAINER" pg_dump "${PG_DUMP_ARGS[@]}" > "$TMP_SQL"
    fi
else
    echo "❌ [$(date)] 错误：未找到运行中的 ${DB_CONTAINER} 容器" >&2
    exit 1
fi

echo "🗜️  正在压缩备份..."
TMP_GZ="${TMP_SQL}.gz"
gzip -c "$TMP_SQL" > "$TMP_GZ"
chmod 600 "$TMP_GZ"
rm -f "$TMP_SQL"
TMP_SQL=""

# ---------- 可选客户端加密（age / gpg） ----------
FINAL_BASENAME="db_backup_${TIMESTAMP}.sql.gz"
SOURCE_FOR_FINAL="$TMP_GZ"

if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
    if ! command -v age &> /dev/null; then
        echo "❌ [$(date)] 错误：已配置 BACKUP_AGE_RECIPIENT 但未安装 age" >&2
        exit 1
    fi
    echo "🔐 正在使用 age 公钥加密备份..."
    TMP_ENC="${TMP_GZ}.age"
    age -r "$BACKUP_AGE_RECIPIENT" -o "$TMP_ENC" "$TMP_GZ"
    chmod 600 "$TMP_ENC"
    rm -f "$TMP_GZ"
    TMP_GZ=""
    FINAL_BASENAME="db_backup_${TIMESTAMP}.sql.gz.age"
    SOURCE_FOR_FINAL="$TMP_ENC"
elif [ -n "${BACKUP_GPG_RECIPIENT:-}" ]; then
    if ! command -v gpg &> /dev/null; then
        echo "❌ [$(date)] 错误：已配置 BACKUP_GPG_RECIPIENT 但未安装 gpg" >&2
        exit 1
    fi
    echo "🔐 正在使用 GPG 公钥加密备份..."
    TMP_ENC="${TMP_GZ}.gpg"
    gpg --batch --yes --trust-model always --recipient "$BACKUP_GPG_RECIPIENT" --output "$TMP_ENC" --encrypt "$TMP_GZ"
    chmod 600 "$TMP_ENC"
    rm -f "$TMP_GZ"
    TMP_GZ=""
    FINAL_BASENAME="db_backup_${TIMESTAMP}.sql.gz.gpg"
    SOURCE_FOR_FINAL="$TMP_ENC"
else
    echo "⚠️  未配置 BACKUP_AGE_RECIPIENT / BACKUP_GPG_RECIPIENT，备份文件未做客户端加密（已设置 0600 权限）"
fi

BACKUP_FILE="${BACKUP_DIR}/${FINAL_BASENAME}"
mv -f "$SOURCE_FOR_FINAL" "$BACKUP_FILE"
chmod 600 "$BACKUP_FILE"
TMP_GZ=""
TMP_ENC=""

SIZE=$(du -h "$BACKUP_FILE" | cut -f1)
echo "✅ 本地备份完成: ${BACKUP_FILE} (${SIZE})"

# ---------- 异地推送 ----------

REMOTE_PUSHED=false

# 方案 A：推送到 S3 / MinIO / Cloudflare R2（强制服务端加密）
if [ -n "${BACKUP_S3_BUCKET:-}" ]; then
    echo "☁️  正在推送到 S3: ${BACKUP_S3_BUCKET} ..."
    if command -v aws &> /dev/null; then
        S3_SSE_MODE="${BACKUP_S3_SSE:-AES256}"
        S3_EXTRA_ARGS=(--sse "$S3_SSE_MODE")
        if [ -n "${BACKUP_S3_KMS_KEY_ID:-}" ]; then
            S3_EXTRA_ARGS=(--sse aws:kms --sse-kms-key-id "$BACKUP_S3_KMS_KEY_ID")
        fi
        aws s3 cp "$BACKUP_FILE" "s3://${BACKUP_S3_BUCKET}/videocms-backups/" "${S3_EXTRA_ARGS[@]}" --quiet
        echo "☁️  S3 推送成功 (SSE=${S3_SSE_MODE})"
        REMOTE_PUSHED=true
    else
        echo "⚠️  已配置 BACKUP_S3_BUCKET 但未安装 aws cli，跳过 S3 推送"
    fi
fi

# 方案 B：通过 rsync 推送到远端服务器（强制 BatchMode + StrictHostKeyChecking=yes）
if [ -n "${BACKUP_REMOTE_HOST:-}" ]; then
    REMOTE_DIR="${BACKUP_REMOTE_DIR:-~/videocms-backups}"
    echo "☁️  正在推送到远程主机: ${BACKUP_REMOTE_HOST}:${REMOTE_DIR} ..."
    if command -v rsync &> /dev/null; then
        rsync -az --chmod=F600 -e "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes" "$BACKUP_FILE" "${BACKUP_REMOTE_HOST}:${REMOTE_DIR}/"
        echo "☁️  远程推送成功"
        REMOTE_PUSHED=true
    else
        echo "⚠️  已配置 BACKUP_REMOTE_HOST 但未安装 rsync，跳过远程推送"
    fi
fi

if [ "$REMOTE_PUSHED" = false ]; then
    echo "ℹ️  未配置异地推送（设置 BACKUP_S3_BUCKET 或 BACKUP_REMOTE_HOST 以启用）"
fi

# ---------- 清理旧备份 ----------

echo "🧹 清理 ${MAX_LOCAL_DAYS} 天前的本地旧备份..."
DELETED_COUNT=$(
    find "$BACKUP_DIR" -maxdepth 1 -type f \
        \( -name "db_backup_*.sql.gz" -o -name "db_backup_*.sql.gz.age" -o -name "db_backup_*.sql.gz.gpg" \) \
        -mtime "+${MAX_LOCAL_DAYS}" -delete -print | wc -l
)
echo "   已清理 ${DELETED_COUNT} 个旧备份文件"

echo "✨ [$(date)] 备份流程全部完成！"
