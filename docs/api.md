# HTTP 接口

基址 `/api`。请求与响应均为 JSON（上传用 `multipart/form-data`，助手问答用 SSE）。
交互式文档：服务启动后访问 `/docs`。

错误统一为 `{"detail": "中文说明"}`。常见状态码：

| 码 | 含义 |
| --- | --- |
| 400 | 请求不合法（非 PDF、超大小、文档未解析完成等） |
| 404 | 资源不存在 |
| 410 | 记录还在但源文件已丢失 |
| 422 | 参数校验失败（FastAPI 生成） |
| 502 | 外部服务失败（翻译引擎、词典、AI 接口） |

---

## 登录与注册

多用户应用，认证**始终开启**：未登录时所有 `/api/*` 返回 `401`
（`detail: "请先登录"`），前端显示登录页。两个例外：`/api/auth/*`（登录注册
本身）与 `/api/health`（容器健康检查）。

会话保存在 HttpOnly Cookie 中，签名密钥为 `AUTH_SECRET`（未设置时自动生成并
存入 `DATA_DIR/secret.key`），因此**服务重启不会掉线**。密码以 PBKDF2 哈希
存储，数据库不落明文。

### `GET /api/auth/status`

```json
{ "required": true, "authenticated": false, "is_admin": false }
```

### `GET /api/auth/captcha`

```json
{ "challenge_id": 12, "expression": "3 + 7" }
```

取一道算术人机验证题。答案在**后端只存 hash**、单次使用、5 分钟过期；
客户端把解出的答案连同 `challenge_id` 一起提交，服务端比对 hash。

**发送验证码邮件、注册、找回密码都必须携带 `challenge_id` 与 `answer`**，
否则返回 `400`。这样脚本无法直接调 API 绕过人机验证去批量注册或轰炸任意邮箱。

### `POST /api/auth/request-code`

```json
{ "email": "alice@example.com", "challenge_id": 12, "answer": "10" }
```

向邮箱发送一个注册验证码（SMTP 需已配置，否则返回 `503`）。**必须先通过
`GET /api/auth/captcha` 获取并答对算术题**，否则返回 `400` 且不发邮件。
验证码 10 分钟有效、单次使用。同一邮箱重复请求会使旧验证码失效。

### `POST /api/auth/register`

```json
{ "username": "alice", "password": "你的密码", "email": "alice@example.com", "code": "123456", "challenge_id": 12, "answer": "10" }
```

创建账号并直接下发会话 Cookie，返回 `201`。用户名须为字母数字及 `_.-`，
密码至少 6 位；用户名已占用返回 `409`。当注册被管理员关闭时返回 `403`；
但用 `ADMIN_USERNAME`/`ADMIN_PASSWORD` 登录/注册不受此限制。

**`challenge_id` 与 `answer` 必填**（人机验证，防批量注册）。

当 **SMTP 已配置**时，`email` 与 `code` 也必填，且需通过
`POST /api/auth/request-code` 获取并校验，否则返回 `400`。SMTP 未配置时
`email`/`code` 可省略，回退到简单的用户名+密码注册。

一个邮箱只能绑定一个账号：`email` 已被占用时返回 `409`（保持找回密码的确定性）。

### `POST /api/auth/login`

```json
{ "username": "alice", "password": "你的密码" }
```

成功返回 `200` 并下发 Cookie；用户名或密码错误、账号被停用返回 `401`
（`detail: "用户名或密码错误"`）。若用户名与密码匹配 `.env` 的
`ADMIN_USERNAME`/`ADMIN_PASSWORD`，该账号会被提升为管理员（不存在则创建）。

### `POST /api/auth/logout`

`204`，清除 Cookie。

### `POST /api/auth/change-password`

```json
{ "old_password": "原密码", "new_password": "新密码" }
```

登录后修改当前账号密码。需校验原密码，错误返回 `401`；成功返回 `204`。忘记密码走邮箱找回。

### `POST /api/auth/forgot`

```json
{ "email": "alice@example.com", "challenge_id": 12, "answer": "10" }
```

向绑定该邮箱的账号发送一个重置链接（SMTP 需已配置）。**必须先通过人机验证**
（`challenge_id` + `answer`），否则返回 `400`——重置邮件否则也会成为向已绑定
地址轰炸的向量。无论邮箱是否存在都返回 `204`（不泄露哪些地址有账号）。

### `POST /api/auth/reset`

```json
{ "token": "邮件中的重置链接", "password": "新密码" }
```

用邮件中的链接重置密码，成功后下发会话 Cookie。链接 30 分钟有效、单次使用；
无效或过期返回 `400`。

### 数据与配置隔离

文档、单词本、AI 助手会话、以及「设置」页的 AI 配置（base_url / 密钥 / 模型 /
请求头）全部按账号隔离。A 用户的文档与配置对 B 用户不可见；`PUT /api/settings`
只改当前登录账号的配置。

**AI 隔离**：普通用户必须自填 AI 配置，**不会**继承环境变量或全局默认
（避免共享配额被打爆）。仅管理员会回退到全局默认。

---

## 管理员

以下接口仅 `role == "admin"` 可用（否则返回 `403`）。

### 用户管理

- `GET /api/admin/users` — 用户列表（含文档数）
- `POST /api/admin/users` — 添加用户，`{ username, password, role? }`
- `PATCH /api/admin/users/{id}` — `{ is_active?, role?, allow_global_ai? }`，
  启停、改角色或授权/撤销「允许使用全局 AI 配置」
- `DELETE /api/admin/users/{id}` — 删除用户及其文档

### 全局配置（注册开关 + AI 默认）

- `GET /api/admin/config`
- `PUT /api/admin/config` — 可改 `registration_open` 及 AI 默认字段
  （`ai_base_url` / `ai_api_key` / `ai_model` / `ai_auth_scheme` /
  `ai_extra_headers`）。

被授权的用户（`allow_global_ai=true`）在「设置」页有 `use_global_ai` 开关；
勾选后服务端解析到全局配置，但**全局配置的字段不会回显给该用户**。

---

## 图书馆

### `GET /api/documents`

列出全部文档，按最近打开、其次创建时间倒序。

| 参数 | 说明 |
| --- | --- |
| `q` | 可选，标题模糊搜索 |

```json
[
  {
    "id": 1,
    "title": "Attention Is All You Need",
    "filename": "attention.pdf",
    "file_size": 2159043,
    "page_count": 15,
    "author": "Vaswani et al.",
    "parse_status": "ready",
    "parse_error": null,
    "translate_status": "done",
    "translated_blocks": 128,
    "translate_error": null,
    "translate_engine": "google",
    "target_lang": "zh-CN",
    "last_read_page": 3,
    "last_opened_at": "2026-08-04T03:21:00Z",
    "created_at": "2026-08-04T02:10:00Z"
  }
]
```

`parse_status`：`pending` / `parsing` / `ready` / `failed`
`translate_status`：`none` / `queued` / `running` / `done` / `failed`

### `POST /api/documents`

导入 PDF。`multipart/form-data`，字段名 `file`。

同一份文件（按 SHA-256）重复导入会复用已有记录，不会产生副本。

响应 `201`，比列表多一个 `block_total`。此时 `parse_status` 通常是 `pending`——解析在后台进行，需轮询本文档直到 `ready` 或 `failed`。

```bash
curl -F "file=@paper.pdf" http://localhost:8080/api/documents
```

### `GET /api/documents/{id}`

单个文档详情，含 `block_total`。轮询解析进度就用这个。

### `PATCH /api/documents/{id}`

```json
{ "title": "新标题", "last_read_page": 5 }
```

两个字段都可选。传 `last_read_page` 会同时刷新 `last_opened_at`（图书馆的排序依据）。

### `DELETE /api/documents/{id}`

`204`。同时删除段落、译文、摘要与会话，以及磁盘上的 PDF。单词本条目会保留，其 `document_id` 置为 `null`。

### `GET /api/documents/{id}/file`

返回 PDF 原文件，`Content-Disposition: inline`，供 pdf.js 加载。源文件丢失时返回 `410`。

### `POST /api/documents/{id}/reparse`

重新解析。用于解析失败后重试，或解析逻辑改进后刷新旧文档。段落会被整体替换。

---

## 段落与翻译

### `GET /api/documents/{id}/blocks`

段落及其译文——左右对照的数据来源。

| 参数 | 说明 |
| --- | --- |
| `page` | 可选，只取某页；省略返回全文 |
| `engine` | 可选，取哪个引擎的译文；默认当前默认引擎 |
| `target_lang` | 可选，取哪种目标语言的译文 |

```json
{
  "document_id": 1,
  "page": 0,
  "blocks": [
    {
      "id": 12,
      "page": 1,
      "index": 3,
      "text": "Recurrent neural networks have been firmly established...",
      "kind": "paragraph",
      "x0": 0.101, "y0": 0.142, "x1": 0.462, "y1": 0.238,
      "translation": "循环神经网络已被牢固地确立为..."
    }
  ]
}
```

- 坐标为页面宽高的 0..1 比例，可直接换算成任意缩放下的覆盖层位置。
- `kind`：`heading` / `paragraph` / `caption` / `formula` / `reference`。
- 未翻译的段落 `translation` 为 `null`，但**仍会出现在列表中**——前端靠它维持左右对位。
- `formula` 与 `reference` 默认不翻译，因此其 `translation` 通常恒为 `null`。

### `POST /api/documents/{id}/translate`

启动（或继续）全文翻译，立即返回，翻译在后台进行。

```json
{ "engine": "google", "source_lang": "auto", "target_lang": "zh-CN", "force": false }
```

全部字段可选，缺省用默认配置。`force=true` 会重译已有译文的段落，否则只补缺失的——因此中断后再次调用即从断点继续。

文档尚未解析完成时返回 `400`；引擎名未知返回 `400`。同一文档已有任务在跑时，本次调用不会重复启动。

### `GET /api/documents/{id}/translate`

任务状态，供轮询。

```json
{
  "document_id": 1,
  "status": "running",
  "translated_blocks": 42,
  "block_total": 128,
  "engine": "google",
  "target_lang": "zh-CN",
  "error": null
}
```

失败时 `status` 为 `failed`，`error` 是人话原因（如「必应翻译拒绝了访问令牌」）。

### `DELETE /api/documents/{id}/translate`

取消正在跑的任务，返回最新状态。已完成的部分保留，之后可继续。

### `POST /api/documents/{id}/blocks/{block_id}/translate`

只翻译一个段落。段落已经切分好，读一段不必为整篇付费。

```json
{ "engine": "google", "target_lang": "zh-CN", "force": false }
```

返回该段落的 `BlockOut`（含 `translation`）。

- 已有译文默认直接复用、不发起网络请求；`force=true` 才重译。
- 译文与全文任务**共用同一张表**，因此单段译过的段落会被后续全文翻译跳过，
  不会重复消耗额度。
- `block_id` 不属于该文档时返回 `404`；公式与参考文献返回 `502`
  （`detail` 含「无需翻译」）。

### `POST /api/translate`

划词翻译——任意文本片段。

```json
{ "text": "attention mechanism", "engine": "google", "target_lang": "zh-CN" }
```

```json
{
  "source_text": "attention mechanism",
  "translated_text": "注意力机制",
  "engine": "google",
  "source_lang": "auto",
  "target_lang": "zh-CN",
  "cached": false
}
```

结果按 (文本, 引擎, 源语言, 目标语言) 内容寻址缓存，重复请求 `cached=true` 且不产生网络调用。空白文本返回 `422`，引擎失败返回 `502`。

---

## 引擎与设置

### `GET /api/engines`

列出引擎并**实时探测可用性**（会真的发一次探测请求，故有几百毫秒开销）。

```json
[
  { "name": "google",   "label": "Google 翻译（免费）",       "kind": "free", "available": true,  "detail": "" },
  { "name": "bing",     "label": "必应翻译（免费）",           "kind": "free", "available": true,  "detail": "" },
  { "name": "mymemory", "label": "MyMemory（免费备用）",       "kind": "free", "available": true,  "detail": "" },
  { "name": "ai",       "label": "AI 翻译（OpenAI 兼容接口）", "kind": "ai",   "available": false, "detail": "未配置 base_url 或 api_key" }
]
```

### `GET /api/settings` · `PUT /api/settings`

```json
{
  "default_engine": "google",
  "default_target_lang": "zh-CN",
  "ai_base_url": "https://integrate.api.nvidia.com/v1",
  "ai_model": "minimaxai/minimax-m3",
  "ai_key_set": true,
  "ai_auth_scheme": "bearer",
  "ai_extra_headers": "",
  "proxy": null,
  "allow_global_ai": false,
  "use_global_ai": false
}
```

`PUT` 接受上述字段的任意子集，外加只写的 `ai_api_key`。**密钥永不回显**，只通过 `ai_key_set` 反映是否已配置。改动只写入当前登录账号，立即生效、无需重启。

`allow_global_ai` 表示管理员是否授权了当前账号使用共享的全局 AI 配置（管理员恒为 `true`）；
`use_global_ai` 是当前账号是否选用全局配置的开关。当 `use_global_ai` 为 `true` 时，服务端
内部解析到全局配置，但 `ai_base_url` / `ai_model` 等字段会对该用户返回空字符串——
**全局配置的细节不会回显给用户**。AI 接口配置不在 `.env`。

**对接自定义鉴权的网关**：部分内部网关不用 Bearer Token，而要求若干自定义
请求头。此时把 `ai_auth_scheme` 设为 `"none"`（不再发送 `Authorization`），
并在 `ai_extra_headers` 中按 `名称: 值` 逐行填写（也支持用 `|` 分隔）：

```json
{
  "ai_base_url": "http://gateway.internal:8000/v1/some-model",
  "ai_model": "some-model",
  "ai_auth_scheme": "none",
  "ai_extra_headers": "X-Trace-ID: abc\nX-UIN: someone\nX-Token: xxx"
}
```

此时无需 `api_key` 也算「已配置」。格式不合的行（无冒号、空值）会被忽略。

---

## 查词与单词本

### `GET /api/vocabulary/lookup`

| 参数 | 说明 |
| --- | --- |
| `word` | 必填，单词或短语 |
| `context` | 可选，所在句子，供 AI 释义参考 |
| `engine` / `target_lang` | 可选 |

```json
{
  "word": "attention",
  "phonetic": "/əˈtɛn.ʃən/",
  "translation": "注意力",
  "definitions": [
    { "pos": "noun", "meaning": "Mental focus.", "examples": ["Please direct your attention to..."] }
  ],
  "source": "dictionaryapi",
  "saved": false
}
```

`source` 表明释义来源：`dictionaryapi`、`dictionaryapi (词根)`（如查 `modeling` 命中 `model`）、`ai`、或 `translate`（词典与 AI 都没结果，只有机器翻译）。
`saved` 表示该词是否已在单词本中。

短语会跳过词典直接翻译。中文释义始终由翻译引擎提供，因此无 AI key 时查词依然可用。

### `GET /api/vocabulary`

| 参数 | 说明 |
| --- | --- |
| `q` | 单词模糊搜索 |
| `document_id` | 只看某文档收集的词 |
| `max_familiarity` | 复习模式：只取熟悉度不高于该值的词（0–5） |

### `POST /api/vocabulary`

```json
{
  "word": "attention",
  "translation": "注意力",
  "phonetic": "/əˈtɛnʃən/",
  "definitions": [{ "pos": "noun", "meaning": "专注", "examples": ["He paid attention."] }],
  "context": "Attention mechanisms have become integral.",
  "document_id": 1,
  "page": 3
}
```

除 `word` 外均可选。重复保存同一个词不会报错也不会产生副本，而是**增量补全**已有条目（已有的值不会被空值覆盖）。`document_id` 不存在时返回 `400`。

### `PATCH /api/vocabulary/{id}`

```json
{ "translation": "...", "note": "...", "familiarity": 3, "mark_reviewed": true }
```

`mark_reviewed=true` 会自增 `review_count` 并刷新 `last_reviewed_at`；若同时没传 `familiarity`，熟悉度自动 +1（上限 5）。

### `DELETE /api/vocabulary/{id}`

`204`。

---

## AI 助手

以下路径前缀均为 `/api/documents/{id}/assistant`。

### `GET .../summary`

| 参数 | 说明 |
| --- | --- |
| `force` | `true` 时重新生成并覆盖缓存 |
| `cached_only` | `true` 时只读缓存、**绝不调用模型**；无缓存返回空字符串 |

```json
{ "document_id": 1, "summary": "# 研究问题\n...", "model": "minimaxai/minimax-m3", "cached": true }
```

摘要一次生成、长期缓存，并作为后续所有提问的固定上下文。前端打开面板时用 `cached_only=true`，所以展示已有摘要不花 token。

未配置 AI 时：普通调用返回 `502`，`cached_only` 调用返回 `200` 空摘要。

### `POST .../summary/stream`

生成摘要并 **SSE 流式返回**（`text/event-stream`），模型每个 token 到达即推 `delta` 事件，前端逐字渲染。`GET /summary` 的非流式版本仍然可用——按需选用。

| 查询参数 | 说明 |
| --- | --- |
| `force` | `true` 时跳过缓存重新生成并覆盖 |

事件类型：

| 事件 | 含义 |
| --- | --- |
| `cached` | 已有缓存，立即返回（`summary` 字段是完整文本），不调用模型 |
| `delta` | 一段模型输出，前端累加显示 |
| `done` | 生成结束，`content` 字段是完整摘要；已持久化到缓存 |
| `error` | 上游失败，`message` 字段是可展示的提示 |

`cached` 与 `delta` 互斥：命中缓存只发 `cached`（一条事件后结束），否则连续发 `delta` 直到 `done`。

### `POST .../ask`

提问，**SSE 流式响应**（`text/event-stream`）。

```json
{ "question": "这篇文章的核心贡献是什么？", "top_k": 6 }
```

可选 `images` 字段（base64 data URL 数组，如 `["data:image/png;base64,..."]`）携带一或多张图片，随问题一起发给模型（OpenAI 多模态 `image_url` 消息，每张图一个 content part）。需要配置**支持视觉的模型**；纯文本模型会拒绝图片，其报错会作为 `error` 事件透传给前端，提示用户换模型。兼容旧字段 `image`（单张）。

流式事件：推理模型（Qwen3/DeepSeek-R1 等）的思考过程会作为 `reasoning` 事件单独下发，前端用可折叠框展示（生成中展开、结束后收起）；`content` 仍由 `delta` 事件携带，是最终正文。

事件依次为：

```
data: {"type":"citations","citations":[{"block_id":12,"page":1,"snippet":"..."}]}
data: {"type":"delta","text":"本文提出了"}
data: {"type":"delta","text":" Transformer 架构。"}
data: {"type":"done","content":"本文提出了 Transformer 架构。","citations":[...]}
data: [DONE]
```

失败时下发 `{"type":"error","message":"..."}`（例如未配置 AI、鉴权失败、限流），随后仍以 `[DONE]` 结束。**注意：这类错误在流内下发，HTTP 状态码依然是 200**，客户端需要处理 `error` 事件。

`citations` 先于正文送出，便于立即显示来源。回答会带上最近 6 轮对话，因此追问能正确指代。

```bash
curl -N -X POST http://localhost:8080/api/documents/1/assistant/ask \
  -H 'Content-Type: application/json' \
  -d '{"question":"核心方法是什么？"}'
```

### `GET .../history` · `DELETE .../history`

获取或清空该文档的会话记录。每条含 `id` / `role` / `content` / `citations` / `created_at`。

### `GET .../search`

文档内关键词检索（BM25），**不需要 AI key**。

| 参数 | 说明 |
| --- | --- |
| `q` | 必填，查询词 |
| `top_k` | 可选，默认 8 |

```json
[{ "block_id": 12, "page": 1, "score": 3.4712, "snippet": "Attention mechanisms have become..." }]
```

中文查询也能命中英文段落（译文一并入索引）。无匹配时返回空数组。

---

## 高亮与批注

用户对文档的批注（高亮/笔记），按用户隔离。

### `GET /api/documents/{id}/annotations`

按页顺序返回当前账号在此文档的所有批注。

### `POST /api/documents/{id}/annotations`

```json
{
  "page": 1,
  "kind": "highlight",
  "x0": 0.1, "y0": 0.2, "x1": 0.5, "y1": 0.3,
  "rects": [[0.1, 0.2, 0.5, 0.25], [0.1, 0.25, 0.3, 0.3]],
  "text": "被选中的原文（可空）",
  "note": "（仅 kind=note 时有意义）"
}
```

创建一条批注。坐标均为页面归一化（0..1），缩放无关。`rects` 为每行一个 `[x0, y0, x1, y1]`（可空，旧数据为 `[]`，此时按 `x0..y1` 整块绘制）；`x0..y1` 是其外接框。`kind` 为 `highlight` 或 `note`。

### `DELETE /api/documents/{id}/annotations/{aid}`

删除一条批注（仅本人）。

---

## 其他

### `GET /api/health`

`{"status": "ok"}`。用于容器健康检查与负载均衡探活。
