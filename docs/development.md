# 开发指南

面向第一次接触这个仓库的人。读完能跑起来、找到代码、并按既有风格改动。

## 环境准备

需要 Python 3.11+、Node 22+。Docker 可选（只用来验证部署）。

```bash
git clone git@github.com:Crzax/pdftranslator.git
cd pdftranslator
cp .env.example .env
```

### 后端

```bash
cd src/backend
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -e ".[dev]"
uvicorn app.main:app --reload --port 8000
```

- 健康检查 <http://localhost:8000/api/health>
- 交互式 API 文档 <http://localhost:8000/docs>

首次启动会在 `DATA_DIR`（默认 `./data`）下建库和上传目录。删掉这个目录就是彻底重置。

### 前端

```bash
cd src/frontend
npm install
npm run dev
```

打开 <http://localhost:5173>。`/api` 由 Vite 代理到 8000 端口，改后端地址用 `VITE_API_TARGET=http://host:port npm run dev`。

### 不配 AI 也能开发

免费翻译引擎无需任何密钥。只有 AI 翻译、全文摘要、AI 问答需要在「设置」页填 `base_url` + `api_key` + 模型名。任何 OpenAI 兼容接口都行（OpenAI、NVIDIA NIM、DeepSeek、Moonshot、SiliconFlow、本地 Ollama / vLLM）。

## 常用命令

```bash
# 后端
pytest -q                        # 全部测试
pytest tests/test_pdf_parser.py -v
pytest -k "translate and cache"  # 按名字筛
ruff check app tests             # 检查
ruff check app tests --fix       # 自动修
ruff format app tests            # 格式化

# 前端
npm test                         # vitest 单次
npm run test:watch               # 监听
npm run typecheck                # tsc --noEmit
npm run lint                     # eslint，零告警门槛
npm run build                    # 生产构建

# Docker
docker compose up -d --build
docker compose logs -f backend
docker compose down              # 加 -v 连数据卷一起删
```

## 代码地图

改某个功能时该看哪里：

| 想改什么 | 去哪 |
| --- | --- |
| 登录、会话签名 | `backend/app/auth/session.py`、`backend/app/api/auth.py`、`frontend/src/features/auth/` |
| 邮箱验证码、人机验证 | `backend/app/auth/codes.py`、`backend/app/auth/captcha.py` |
| 发邮件 | `backend/app/services/emailing.py` |
| 段落切分、栏序、分类不准 | `backend/app/pdf/parser.py` |
| 加一个翻译引擎 | `backend/app/translation/`，见 [translation-engines.md](translation-engines.md) |
| 翻译任务编排、进度、续跑 | `backend/app/services/translator.py` |
| 导入、去重、图书馆列表 | `backend/app/services/library.py` |
| 查词、词根回退、单词本 | `backend/app/services/vocabulary.py` |
| 摘要、问答、上下文组装 | `backend/app/services/assistant.py` |
| 检索排序 | `backend/app/services/retrieval.py` |
| 接口形状、状态码 | `backend/app/api/`、`backend/app/schemas.py` |
| 数据库表结构 | `backend/app/models.py` |
| 阅读器编排（数据流） | `frontend/src/features/reader/ReaderPage.tsx` |
| PDF 渲染、覆盖层、`--scale-factor`、超链接 | `frontend/src/features/reader/components/PdfPage.tsx` |
| 阅读器可关闭的错误横幅 | `frontend/src/features/reader/components/ReaderErrorBanner.tsx` |
| 顶部工具栏（三段式布局） | `frontend/src/features/reader/components/ReaderToolbar.tsx` |
| 三栏主体（左右独立可调） | `frontend/src/features/reader/components/ReaderLayout.tsx` |
| 右侧译文样式与占位 | `frontend/src/features/reader/components/TranslationPane.tsx` |
| 划词弹窗 | `frontend/src/features/reader/components/SelectionPopover.tsx` |
| 高亮/批注管理卡片 | `frontend/src/features/reader/components/AnnotationPopover.tsx` |
| 书签/目录面板 | `frontend/src/features/reader/components/OutlinePanel.tsx` |
| 引擎/页码/缩放控件 | `frontend/src/features/reader/components/ReaderControls.tsx` |
| 划词取词时机 | `frontend/src/features/reader/hooks/useTextSelection.ts` |
| 可拖动分栏 | `frontend/src/features/reader/hooks/useSplitter.ts` |
| 阅读位置保存与恢复 | `frontend/src/features/reader/hooks/useReadingPosition.ts` |
| 段落对位、坐标、选区逻辑 | `frontend/src/features/reader/lib/alignment.ts` |
| pdf.js 封装 | `frontend/src/features/reader/lib/pdfjs.ts` |
| Markdown 渲染 | `frontend/src/features/assistant/Markdown.tsx` |
| 回答复制按钮 | `frontend/src/features/assistant/CopyButton.tsx` |
| 助手面板与流式渲染 | `frontend/src/features/assistant/AssistantPanel.tsx` |
| 全局渲染错误兜底 | `frontend/src/ErrorBoundary.tsx` |
| 接口调用、SSE 解析 | `frontend/src/api/client.ts` |
| 配色、布局、主题 | `frontend/src/styles/app.css` |

## 代码风格

### 通用

- **注释解释「为什么」，不解释「是什么」**。`# 自增计数器` 是噪音；`# 阅读顺序可能把右栏正文排在参考文献之后，单靠开关会误标` 才值得写。
- 不留死代码、不留调试输出、不留「以后可能有用」的分支。
- 命名照抄周围的既有风格。

### Python

- 行宽 100，ruff 管格式（`E,F,I,UP,B,C4,SIM`）。
- 全量类型注解。`from __future__ import annotations` 打头。
- 业务错误用领域异常（`LibraryError` / `TranslationError` / `VocabularyError` / `AssistantError`），在 `api/` 层转成 `HTTPException`。服务层不碰 HTTP。
- 错误信息面向用户，用中文，说清楚发生了什么以及能怎么办。

### TypeScript / React

- `strict` 全开，另开 `noUncheckedIndexedAccess`；不用 `any`。
- `import type` 导入类型（eslint 会强制）。
- 函数组件 + hooks。副作用一律清理：`AbortController`、`clearInterval`、取消渲染任务。
- 能抽成纯函数的逻辑就抽出去（如 `alignment.ts`），这样测试不用碰 DOM。

## 测试要求

**改动必须带测试。** 当前 229（后端）+ 176（前端）。

关于该测什么：

- 测行为与契约，不测实现细节。「引擎返回列表与输入等长」是契约；「内部用了几次 gather」不是。
- 边界比正常路径值钱：越界坐标、反向框、空输入、加密 PDF、限流、令牌过期、跨分片的 SSE 帧。
- **一切外部网络必须 mock**。后端用 `respx`，前端 stub `fetch`。CI 不该需要密钥或外网。
- 测试名说清意图。`test_prose_reordered_after_references_is_not_a_citation` 比 `test_classify_3` 有用得多。
- **静默失效的行为必须有测试**。本项目已经反复吃过这个亏：代码看着对、也不报错，功能就是不生效，只有真机点一遍才发现。踩过的坑见下节，都补了回归测试。

后端的 `api` fixture 会为每个测试重建独立数据目录与应用实例，测试之间不会互相污染。

真实联通性（Google、必应、NVIDIA 接口等）靠人工验证与 CI 的 compose 冒烟测试覆盖，不进单元测试。

## 已知易错点

写前端时特别注意这几处，它们都曾经**静默失效**（不报错、不告警，功能就是不生效）：

1. **`useEffect` 里读 `ref.current` 挂事件监听**。阅读器面板要等 PDF 加载完才挂载，
   而 `setPdf` 与 `setLoading(false)` 处于不同渲染批次，effect 运行时 ref 仍是
   `null`，监听**从未挂上**。缩放手势与阅读进度先后栽在这里。
   → 用 React 的 `onScroll` / `onWheel` 属性，或监听更外层的稳定节点。

2. **组件内状态与全局对象同名**。`ReaderPage` 里有个 `document` 状态（当前 PDF），
   它会遮蔽全局 `document`，于是 `document.addEventListener` 实际调到了 ORM 对象上。
   → 写 `window.document`。

3. **pdf.js 文本层的 `--scale-factor`**。pdf.js 用
   `calc(var(--scale-factor) * …px)` 定位每个 span；变量缺失时 `calc()` 无效，
   span 全部向原点坍缩。文字**仍然可选**，但命中框与字形错开，划词得到的是页面
   别处的词。`PdfPage.test.tsx` 专门守着这条，含缩放变化。

3.5. **pdf.js 注解层缺定位 CSS**。`AnnotationLayer` 渲染的链接 `<section>` 依赖
   `pdfjs-dist/web/pdf_viewer.css` 里的 `position: absolute` 定位。项目**不引入**
   那份样式表（用自研文本层），所以必须在 `app.css` 里补齐 `section { position:
   absolute }` 与 `a { top/left/width/height: 100% }`，否则链接盒子是静态布局——
   既错位也点不到，且完全不报错。`--scale-factor` 也要在注解层上设置。

3.6. **划词高亮的几何**。① 归一化基准必须是 `.pdf-page__stack`（高亮层所在盒子），
   不是外层 `pdf-page`（它横向撑满面板、还含页码标签），否则高亮偏移到别行。
   ② 不能用 `range.getBoundingClientRect()`：端点落在 span 之间时它会把整个文本层 /
   `endOfContent` 的盒子算进来，高亮盖满整页。用 `lib/selectionRects.ts` 只量文本节点并按行合并。

4. **裸 `types` 块会替换 nginx 继承的 MIME 映射**，不是追加。只写
   `types { application/javascript mjs; }` 会让 CSS 与 HTML 退化成
   `octet-stream`。必须先 `include /etc/nginx/mime.types`。

5. **可拖动分栏的面板不能同时 flex 增长**。要用 `flex: 0 0 auto` + 显式宽/高，
   否则 flex 会覆盖拖出来的比例。

6. **`selection.anchorNode` 几乎总是 Text 节点**。真实拖拽选区时 `anchorNode`
   是 Text（不是 Element），而 Text 没有 `.closest`，直接调用会抛 TypeError，
   提交函数静默死掉、划词弹窗永不出现。先 `instanceof Element` 检查再上溯
   `parentElement` 后再 `closest`。

7. **空选区不要清空气泡 state**。在气泡里点任何按钮（如「批注」），浏览器
   会折叠原生选区触发 `selectionchange`，若把空选区当成"用户取消"就清空
   state，气泡会被卸载、批注输入框根本来不及出现。空选区一律忽略——
   关闭气泡只由 PDF 内的 `pointerdown` 和气泡自己的外部点击负责。

8. **重渲染会重建 pdf.js 文本层，原生选区随之消失**。`PdfPage` 的渲染 effect
   依赖 `[near, pdf, pageNumber, scale, onJumpToPage]`，一旦 `onJumpToPage`
   引用每次渲染都变（比如依赖了 `useReadingPosition` 每次新建的 `position`
   对象），任何 ReaderPage 重渲染都会 `textLayer.replaceChildren()` 重建整层，
   浏览器把选区锚定在被替换的 span 上，于是**选中后高亮立刻消失、无法复制**。
   静默且难查。→ 回调只依赖 `position` 里稳定的 `notifyScroll`/`setVisiblePage`，
   别依赖整个 `position` 对象。文本层是否被重建有 `PdfPage.test.tsx` 守着。

## 数据库变更

目前没有引入迁移工具：表由 `Base.metadata.create_all` 在启动时创建。

- **加可空列**：改 `models.py` 即可，老库能继续用。
- **改列类型、加非空列、改约束**：老库不会自动升级。开发期最简单是删掉 `DATA_DIR` 重来；如果需要保住数据，就手写一次性迁移脚本。
- 如果以后模式变动频繁，值得引入 Alembic。

## 提交与 CI

- 提交信息用 `feat(scope): 描述` / `fix(scope): 描述`，正文说清为什么这么改。
- 一个提交做一件事，且提交时测试必须是绿的。
- CI 会跑：后端 ruff + pytest、前端 tsc + eslint + vitest + build、两个镜像构建、以及 `docker compose` 起完整栈的端到端冒烟（导入 → 解析 → 段落坐标 → 引擎列表 → 单词本 → 检索）。
- 本地跑一遍再推，比等 CI 快：

```bash
(cd src/backend && ruff check app tests && pytest -q) && \
(cd src/frontend && npm run typecheck && npm run lint && npm test && npm run build)
```

## 调试提示

**PDF 段落切错了**：直接调解析器，不用起服务。

```python
from app.pdf.parser import parse_pdf
doc = parse_pdf("某文件.pdf")
for b in doc.blocks:
    print(f"[{b.kind:9s}] p{b.page} #{b.index} y={b.y0:.3f} {b.text[:70]}")
```

**翻译没出来**：先看 `GET /api/documents/{id}/translate` 的 `error` 字段，再看 `GET /api/engines` 的 `available` 与 `detail`。免费引擎限流时那里会直接写原因。

**AI 相关报错**：错误信息已区分鉴权失败（401）、限流（429）与其他，直接看提示即可。

**前端对不齐或不高亮**：段落框带 `data-testid="block-box-{id}"`、译文行带 `data-block-id`，在浏览器里对一下 id 是否一致，`data-state` 是否变化。

**划词选到的不是想选的词**：几乎一定是文本层与 canvas 错位。在控制台执行

```js
getComputedStyle(document.querySelector('.pdf-page__text-layer'))
  .getPropertyValue('--scale-factor')     // 应等于当前缩放，如 "1"、"1.5"
```

再检查任一 span 的 `getBoundingClientRect()` 是否落在它对应的字形上；宽度为 0
即说明坍缩了。另一种可能是取词时机——确认选区是在**松手之后**才提交的。

**验证真实交互**：单元测试碰不到 canvas 与原生选区，这类问题只能驱动真实浏览器。
仓库里不常驻 e2e 依赖，需要时临时装：

```bash
cd src/frontend
npx playwright install chromium && npm i -D @playwright/test
# 然后写一段临时脚本，用 page.mouse 真实拖拽后比对
#   window.getSelection().toString() 与弹窗里的查询词
```

关键是**比对「瞄准的词」与「实得的词」**，而不只是断言弹窗出现了。

**看容器里的情况**：

```bash
docker compose logs -f backend
docker compose exec backend ls -la /data/uploads
```
