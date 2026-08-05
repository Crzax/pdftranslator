# 部署

## Docker Compose（推荐）

```bash
git clone git@github.com:Crzax/pdftranslator.git
cd pdftranslator
cp .env.example .env      # 按需填写
docker compose up -d --build
```

访问 <http://localhost:8080>。

拓扑很简单：nginx 容器提供前端静态资源并把 `/api` 反代到后端容器；只有前端对外暴露端口，后端待在内部网络里。

```
浏览器 ──> frontend:80 (nginx) ──┬─> 静态资源
                                 └─> /api ──> backend:8000 ──> pdf-data 卷
```

### 常用操作

```bash
docker compose ps                    # 状态
docker compose logs -f backend       # 跟日志
docker compose restart backend       # 重启
docker compose up -d --build         # 更新代码后重建
docker compose down                  # 停止（数据保留）
docker compose down -v               # 停止并删除数据卷（PDF 与数据库一并清空）
```

### 改端口

```bash
WEB_PORT=9000 docker compose up -d
```

或写进 `.env`。

### 直接访问后端 API

默认后端不暴露端口。想直接调 API 或看 `/docs`，取消 `docker-compose.yml` 里 backend 的 `ports` 注释后重建。

## 数据与备份

所有状态都在 `pdf-data` 卷里：

```
/data
├── library.db      SQLite（用户、文档、段落、译文、单词本、会话、AI 配置）
├── secret.key      会话签名密钥（AUTH_SECRET 为空时自动生成）
└── uploads/        PDF 原文件，按内容哈希命名
```

注意：分栏比例等纯界面偏好存在浏览器 `localStorage`，不在此目录，换浏览器会回到默认值。

### 备份

```bash
docker compose exec backend tar czf - -C /data . > backup-$(date +%F).tar.gz
```

### 恢复

```bash
docker compose down
docker volume rm pdftranslator_pdf-data
docker compose up -d backend
docker compose exec -T backend tar xzf - -C /data < backup-2026-08-04.tar.gz
docker compose restart backend
```

`library.db` 含每个账号的明文 API 密钥（存放在用户行），备份文件请妥善保管。
若丢弃了 `/data`（例如 `docker compose down -v`），记得设回 `AUTH_SECRET`，
否则既有会话全部失效。

### 迁移到另一台机器

拷走上面的 tar 包，在新机器上恢复即可——SQLite 里存的是相对路径，换机器不用改任何东西。

## 不用 Docker

### 后端

```bash
cd src/backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
DATA_DIR=/var/lib/pdftranslator uvicorn app.main:app --host 0.0.0.0 --port 8000
```

生产环境建议交给 systemd 托管：

```ini
# /etc/systemd/system/pdftranslator.service
[Unit]
Description=PDF Translator backend
After=network.target

[Service]
Type=simple
User=pdftranslator
WorkingDirectory=/opt/pdftranslator/src/backend
Environment=DATA_DIR=/var/lib/pdftranslator
EnvironmentFile=-/etc/pdftranslator.env
ExecStart=/opt/pdftranslator/src/backend/.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

密钥等敏感配置放 `/etc/pdftranslator.env`（权限 600），不要写在 unit 文件里。

**不要加 `--workers`**：翻译任务用进程内 `asyncio.Task` 跟踪，多进程下 A 进程启动的任务，B 进程查不到状态。需要更高吞吐时应改造成外部任务队列。

### 前端

```bash
cd src/frontend
npm ci
npm run build          # 产物在 dist/
```

把 `dist/` 交给任意静态服务器，并把 `/api` 反代到后端。`src/frontend/nginx.conf.template` 可用作参考（其中 `${MAX_UPLOAD_MB}` / `${BACKEND_HOST}` / `${BACKEND_PORT}` 是容器启动时由 envsubst 替换的占位符，手写配置时直接填成实际值），其中三点必须照做：

- **`/api` 关闭 `proxy_buffering`** 并放宽读写超时（600s）。助手问答是 SSE 流式的，开着缓冲会导致回答一次性吐出、甚至超时中断。
- **`client_max_body_size` 与 `MAX_UPLOAD_MB` 匹配**，否则大 PDF 会被 nginx 直接拒掉。
- **`index.html` 设 `no-store`**，hash 资源设长缓存。反了的话用户在部署后会继续加载旧应用。

同时前端是 SPA，未知路径要回退到 `index.html`，否则刷新 `/vocabulary` 会 404。

## 公网部署

应用自带注册登录，认证**始终开启**，任何人访问都会先看到登录页。随机端口只能让
服务不容易被人工发现，**挡不住扫描器**——但**注册是开放的**，任何能访问服务的
人都能自助注册并占用配额。

因此公网部署建议设好 `AUTH_SECRET`（会话持久）并把 `CORS_ORIGINS` 收紧到实际
域名；若要限制谁能注册，需要在更上层（如反代 Basic 认证）加一道门槛。

在此之上，若要 HTTPS 与更严格的隔离，再叠一层反代：

在此之上，若要 HTTPS 与更严格的隔离，再叠一层反代：

```nginx
server {
    listen 443 ssl http2;
    server_name reader.example.com;

    ssl_certificate     /etc/letsencrypt/live/reader.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/reader.example.com/privkey.pem;

    # 应用自带登录页；如需再加一层，可叠 Basic 认证
    # auth_basic "PDF Translator";
    # auth_basic_user_file /etc/nginx/.htpasswd;

    client_max_body_size 128m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 同样必须为 SSE 关闭缓冲
        proxy_buffering off;
        proxy_read_timeout 600s;
    }
}
```

同时把 `CORS_ORIGINS` 从 `*` 收紧到实际域名。

## 出网与代理

免费引擎需要访问 Google / 必应 / MyMemory，AI 引擎需要访问你配置的接口。若服务器出网受限：

```bash
# .env
HTTPS_PROXY=http://127.0.0.1:7890
```

容器里 `127.0.0.1` 指向容器自身，要用宿主地址：

```yaml
# docker-compose.yml 的 backend 下
extra_hosts:
  - "host.docker.internal:host-gateway"
```

然后配 `HTTPS_PROXY=http://host.docker.internal:7890`。

配好后到设置页点「重新检测」确认各引擎状态。

## 资源占用

| 项 | 说明 |
| --- | --- |
| 内存 | 后端约 150–300 MB（PyMuPDF 解析大文件时峰值更高）；nginx 约 10 MB |
| 磁盘 | 镜像约 400 MB；数据 = PDF 原文件 + 少量数据库 |
| CPU | 平时接近空闲；解析与翻译时短时上升 |

调 `TRANSLATE_CONCURRENCY` 可在速度与被限流风险之间取舍，默认 6 比较稳。

## 升级

```bash
cd pdftranslator
git pull
docker compose up -d --build
```

数据卷不受影响。

**关于数据库结构变更**：当前用 `create_all` 建表，没有迁移工具。新增可空列对老库无害；若某次升级改了列类型或约束，release notes 会写明处理方式。升级前建议先备份。
