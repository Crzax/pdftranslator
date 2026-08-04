#!/bin/sh
# Enable HTTP Basic auth when AUTH_USER / AUTH_PASSWORD are set.
#
# Runs from the nginx image's entrypoint directory, before nginx starts. It
# writes /etc/nginx/auth.conf either way, because the server block includes that
# path unconditionally — a missing file would stop nginx from starting.
set -eu

AUTH_CONF=/etc/nginx/auth.conf
HTPASSWD=/etc/nginx/.htpasswd

if [ -n "${AUTH_USER:-}" ] && [ -n "${AUTH_PASSWORD:-}" ]; then
    if ! command -v openssl > /dev/null 2>&1; then
        # Refuse to start rather than silently serve the app with no password.
        echo "auth: 致命错误——镜像中缺少 openssl，无法生成密码散列" >&2
        exit 1
    fi
    # APR1 is the hash format nginx's auth_basic_user_file expects.
    hash=$(openssl passwd -apr1 "$AUTH_PASSWORD")
    printf '%s:%s\n' "$AUTH_USER" "$hash" > "$HTPASSWD"
    # This script runs as root but nginx's workers run as `nginx`, so the file
    # must be group-readable by them — 600 makes every request fail with a 500.
    chown root:nginx "$HTPASSWD"
    chmod 640 "$HTPASSWD"

    cat > "$AUTH_CONF" <<EOF
auth_basic "PDF Translator";
auth_basic_user_file $HTPASSWD;
EOF
    echo "auth: 已为用户 '$AUTH_USER' 启用 HTTP Basic 认证"
else
    : > "$AUTH_CONF"
    echo "auth: 未设置 AUTH_USER/AUTH_PASSWORD，服务无需密码即可访问" >&2
    echo "auth: 若部署在公网，请务必在 .env 中设置这两项" >&2
fi
