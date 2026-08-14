# PDF Translator

一个基于网页的 PDF 翻译阅读器，功能：导入英文 PDF，左侧原版排版、右侧中文译文段段对照，划词即查即译，生词入本长期复习，还能就这篇文档直接问 AI。

前后端分离 + Docker 一键部署，任何有浏览器的操作系统都能用。

---

## 功能

| 功能 | 说明 |
| --- | --- |
| **全文翻译** | 左边 pdf.js 渲染原版 PDF，右边按段落输出中文译文，段落一一对应 |
| **单段翻译** | 只想读一段就点「翻译本段」，不必为整篇付费；与全文任务共用译文，不重复消耗 |
| **中英对照高亮** | 鼠标滑过任意一侧，两侧对应段落同步高亮；点击则跳转并锁定 |
| **划词翻译** | 选中单词或句子即弹出译文；单词额外给出音标、词性释义与例句 |
| **单词本** | 一键收藏，自动记录所在句子、来源文档与页码；支持复习模式与熟悉度 |
| **图书馆** | 导入即入库，长期保存，记住读到第几页，支持搜索、重命名、删除；大 PDF 首页就绪、其余页后台解析 |
| **AI 小助手** | 生成结构化全文摘要；就文档提问，流式回答（Markdown 渲染、思考过程可折叠）并附可点击的页码引用；支持粘贴多图提问、回答一键复制 |
| **多引擎可插拔** | Google、必应、MyMemory 免费引擎 + 任意 OpenAI 兼容 AI 接口，随时切换；单引擎失败自动回退 |
| **高亮与批注** | 选中文字后高亮或写笔记，点击已有标记可取消；后端存储，跨设备同步；侧边栏展示 PDF 原生书签跳转 |

**阅读体验**：接着上次的位置继续读；工具栏可输入任意页码跳转、可输入任意百分比缩放；
侧边栏展示 PDF 原生书签(目录)一键跳转；PDF 里的超链接可点击（外部链接新标签页打开，目录跳转走内部翻页）；
`Ctrl/⌘ + 滚轮`（或 `Ctrl/⌘` 加 `+`/`-`/`0`）缩放；
原文与译文、摘要与对话之间的分隔条都可拖动调整占比，比例会被记住（双击复位）。
界面亮暗双主题，窄屏自动上下堆叠。

**多用户**：注册即开账号，登录后可配置自己的 AI 接口（base_url / 密钥 / 模型均按账号隔离）；
文档、单词本与会话数据同样按账号隔离，互不可见。

**邮箱验证**：配置 SMTP 后，注册需填邮箱并输入邮件验证码（10 分钟有效），
支持通过邮箱找回密码；未配置 SMTP 时注册仅需用户名+密码。一个邮箱只能绑定一个账号。

**人机验证**：注册、发送验证码邮件与找回密码都要求先解一道算术题（a + b）。
答案在**后端校验**（只存 hash、单次使用、5 分钟过期），脚本直接调 API 也无法伪造，
从而防住批量注册和无限制向任意邮箱发送验证码邮件。

---

## 截图

图书馆与导入：

![图书馆](figures/library.png)

左 PDF / 右逐段译文（核心体验），顶部三段式工具栏，右侧抽屉是 AI 助手与对照译文：

![阅读器](figures/translate.png)

划词后浮出三个动作：**高亮** / **批注** / **翻译**：

![划词浮窗](figures/window.png)

就文档提问，AI 流式返回 Markdown 回答（思考过程单独折叠展示）与可点击的页码引用；支持直接粘贴多张图片提问（需视觉模型，纯文本模型会提示不支持）：

![AI 助手](figures/assistant.png)

---

## 快速开始

### Docker（推荐）

```bash
git clone git@github.com:Crzax/pdftranslator.git
cd pdftranslator
cp .env.example .env      # 可选：管理员账号、SMTP 邮箱、代理等
docker compose up -d --build
```

打开 <http://localhost:8080> 即可使用。免费翻译引擎无需任何配置。

导入的 PDF 与数据库存放在项目根目录的 `./data`（compose 以 bind mount 挂到容器
`/data`），重建镜像不会丢数据。

### 本地开发

需要 Python 3.11+ 与 Node 22+。

```bash
# 后端（终端 1）
cd src/backend
python -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"
uvicorn app.main:app --reload --port 8000

# 前端（终端 2）
cd src/frontend
npm install
npm run dev
```

前端开发服务器在 <http://localhost:5173>，`/api` 自动代理到后端。
API 文档见 <http://localhost:8000/docs>。

---

## 配置

全部通过环境变量或 `.env` 配置，详见 [`.env.example`](.env.example)。常用项：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATA_DIR` | `./data` | PDF 与 SQLite 数据库存放目录 |
| `DEFAULT_ENGINE` | `google` | 默认引擎：`google` / `bing` / `mymemory` / `ai` |
| `DEFAULT_TARGET_LANG` | `zh-CN` | 默认目标语言 |
| `AUTH_SECRET` | — | 会话签名密钥；留空则自动生成并存入 `DATA_DIR/secret.key` |
| `ADMIN_USERNAME` | — | 管理员账号；用该凭据登录即自动成为管理员 |
| `ADMIN_PASSWORD` | — | 管理员密码 |
| `SMTP_HOST` | — | 邮件服务器；配置后注册需邮箱验证码、支持找回密码 |
| `SMTP_PORT` | `587` | SMTP 端口；`SMTP_SECURE=false` 走 STARTTLS |
| `SMTP_USER` / `SMTP_PASS` | — | 发件账号（QQ 邮箱等需授权码） |
| `SMTP_NAME` | — | 发件显示名 |
| `WEB_PORT` | `8080` | 网页对外端口（compose） |
| `PUBLIC_URL` | — | 站点公开地址（如 `https://reader.example.com`）；设置后用于邮件链接、Cookie Secure、Host 白名单 |
| `HTTPS_PROXY` | — | 出网代理，国内访问 Google 时可能需要 |
| `MAX_UPLOAD_MB` | `100` | 单文件上传上限，nginx 会自动跟随 |

**AI 接口配置不在 `.env`**：每个账号在应用内「设置」页填写自己的 `base_url` / `api_key` / 模型等；
管理员可在「管理」页维护一份全局 AI 配置并按用户授权。`.env` 只负责服务级配置（上表）。

**AI 接口兼容性**：任何暴露 `/chat/completions` 的服务都可以，包括 OpenAI、NVIDIA NIM、DeepSeek、Moonshot、SiliconFlow、以及本地的 Ollama / vLLM。每个账号在「设置」页填写自己的 `base_url` + `api_key` 即可启用 AI 翻译与小助手；不填则免费引擎照常工作，仅 AI 功能不可用。

若对接的是**只认自定义请求头**的内部网关，把鉴权方式设为「仅自定义请求头」，
并按 `名称: 值` 逐行填写请求头即可（设置页可直接操作）。

**AI 配置按账号隔离**：每个账号在「设置」页自填接口与密钥，互不影响。管理员可在后台维护一份
**全局 AI 配置**，并按用户单独授权——被授权的用户在「设置」页可勾选「使用全局 AI 配置」，
选择用管理员的配置还是自己的。**全局配置的密钥等细节不会暴露给普通用户**，界面只显示开关。
密钥只写不读——保存后接口永不回显。

**管理员**：用 `.env` 的 `ADMIN_USERNAME`/`ADMIN_PASSWORD` 登录即成为管理员，
可进入「管理」页管理用户（添加/删除/启停/授权全局 AI）、维护全局 AI 配置与注册开关。
管理员自己也可像普通用户一样选择用全局配置还是自己的。关闭注册后，新用户无法自助注册，
既有账号与管理员仍可登录。

**HTTPS 安全**：设置 `PUBLIC_URL=https://你的域名` 后会自动开启三项防护——密码找回邮件
链接指向该域名、会话 Cookie 加 `Secure` 标志（仅经 HTTPS 传输）、拒绝非该域名的
Host 头（防 DNS rebinding）。

---

## 项目结构

```
.
├── docker-compose.yml          # 一键起完整栈
├── scripts/smoke_test.py       # 端到端冒烟测试（零依赖）
├── .env.example                # 配置模板
├── docs/                       # 开发文档
│   ├── architecture.md         # 架构与数据流
│   ├── development.md          # 上手指南与代码规范
│   ├── api.md                  # HTTP 接口说明
│   ├── translation-engines.md  # 引擎机制与新增引擎方法
│   └── deployment.md           # 部署与运维
└── src/
    ├── backend/                # FastAPI
    │   ├── app/
    │   │   ├── api/            # 路由层：documents / translate / vocabulary / assistant
    │   │   ├── auth/           # 认证域：session / codes / captcha
    │   │   ├── services/       # 业务层：library / translator / vocabulary / assistant / retrieval / emailing
    │   │   ├── translation/    # 翻译引擎：base / free / ai / registry
    │   │   ├── pdf/            # PDF 段落解析
    │   │   ├── models.py       # ORM 模型
    │   │   ├── schemas.py      # 请求响应模型
    │   │   └── main.py         # 应用工厂
    │   └── tests/              # 229 个测试
    └── frontend/               # React + TypeScript + Vite
        └── src/
            ├── api/            # 类型化 API 客户端
            ├── features/
            │   ├── auth/       # 登录/注册/找回密码
            │   ├── library/    # 图书馆
            │   ├── reader/     # 阅读器
            │   │   ├── components/  # PDF/工具栏/分栏/划词气泡/书签等 UI
            │   │   ├── hooks/       # useReadingPosition / useSplitter / useTextSelection
            │   │   ├── lib/         # alignment（坐标对位）/ pdfjs 封装
            │   │   └── ReaderPage.tsx  # 编排器：数据流
            │   ├── vocabulary/ # 单词本
            │   ├── assistant/  # AI 助手与 Markdown 渲染
            │   └── settings/   # 设置
            └── styles/
```

新人建议按 [`docs/development.md`](docs/development.md) → [`docs/architecture.md`](docs/architecture.md) 的顺序阅读。

---

## 测试

```bash
# 后端：229 个测试
cd src/backend && pytest -q && ruff check app tests && ruff format --check app tests

# 前端：176 个测试
cd src/frontend && npm test && npm run typecheck && npm run lint
```

所有对外网络调用在测试中均被 mock，因此无需密钥、无需联网即可全绿。

端到端冒烟测试（对着已启动的服务跑，纯标准库、零依赖）：

```bash
docker compose up -d --build
python3 scripts/smoke_test.py --base-url http://localhost:8080
```

CI 在每次 push 与 PR 上运行后端检查、前端检查、双镜像构建，以及用 `docker compose` 起完整栈的端到端冒烟测试（导入 → 解析 → 段落坐标 → 引擎列表 → 单词本 → 检索）。

---

## 技术选型

**后端** FastAPI · SQLAlchemy 2 (async) · SQLite · PyMuPDF · httpx

**前端** React 18 · TypeScript · Vite · pdf.js · React Router

几个关键决策：

- **段落级对照，而非重排 PDF**。中文比英文长，把译文塞回原坐标必然溢出错版；段落对照既保住原版排版，又天然支持双侧同步高亮。
- **坐标归一化到 0..1**。缩放时覆盖层无需重新计算，也不必重新请求。
- **BM25 而非向量检索**。单篇文档段落数不多，内存里算完即弃，省掉一个 embedding 服务和一套索引存储；中文按字与二元组切分，译文一并入索引，因此中文提问也能命中英文段落。
- **翻译任务可续跑**。未完成的翻译，已译段落会跳过、中断后重新点击即从断点继续；翻译完成后按钮变为「重新翻译」，会**忽略已存译文全量重译**（用于修复错位等异常），单个段落也可单独「强制重建本段」。公式与参考文献默认不翻译，省额度。AI 翻译按段落独立请求，避免批量标记错位导致的译文串段。
- **免费引擎之间自动回退**。限流、出口 IP 被拦、令牌过期都与请求内容无关，换一个引擎即可，不该让整篇翻译失败。被限流的引擎会进 60 秒熔断冷却，不再用同一个出口 IP 持续轰炸，也不在每次打开页面时反复真实探测。AI 引擎不参与隐式回退——它要花钱，必须显式选择。
- **手写 Markdown 渲染**。模型输出的标记子集很窄且稳定，直接构建 React 元素比引库更可控；数学公式（LaTeX）交给 KaTeX 渲染，`trust: false` 关闭可注入命令，注入面依然封闭。

---

## 已知限制

- **扫描版 PDF 无法翻译**。解析依赖 PDF 内嵌文字，纯图片扫描件提取不到文本，需要 OCR（暂未集成）。
- **免费引擎不保证稳定**。Google 与必应用的是网页版接口，可能因限流临时失败；设置页的「重新检测」会显示各引擎实时可用性，失败时可切换引擎或配置代理。
- **注册完全开放**。任何能访问服务的人都能注册新账号；如需限制访问，请在更上层（如反代 Basic 认证）加以控制。

---

## 许可

MIT
