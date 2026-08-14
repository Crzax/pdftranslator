# 架构

## 全貌

```
┌─────────────────────────────────────────────────────────┐
│  浏览器                                                  │
│  ┌───────────────────┬─────────────────────────────┐    │
│  │  pdf.js 三层渲染   │  译文面板 / AI 助手面板       │    │
│  │  canvas           │  段落一一对应                 │    │
│  │  + 文本层(可选中)  │  ◄── 双向同步高亮 ──►         │    │
│  │  + 段落覆盖层      │                             │    │
│  └───────────────────┴─────────────────────────────┘    │
└────────────────────────┬────────────────────────────────┘
                         │  /api（nginx 反代，SSE 不缓冲）
┌────────────────────────▼────────────────────────────────┐
│  FastAPI                                                 │
│  api/        路由与校验                                   │
│  services/   library · translator · vocabulary            │
│              assistant · retrieval                        │
│  translation/ 引擎注册表 → google / bing / mymemory / ai   │
│  pdf/        PyMuPDF 段落解析                             │
└──────┬─────────────────────────────┬─────────────────────┘
       │                             │
┌──────▼────────┐          ┌─────────▼──────────────────┐
│ SQLite (WAL)  │          │ 外部服务                    │
│ 文档/段落/译文 │          │ 翻译引擎 · 词典 · AI 接口   │
│ 单词本/会话    │          └────────────────────────────┘
│ + PDF 原文件   │
└───────────────┘
```

分层原则：`api/` 只做 HTTP 与校验，业务逻辑一律在 `services/`，外部调用一律在 `translation/`。服务层不认识 `Request`，引擎不认识数据库——这样任何一层都能单独测试。

## 数据模型

```
User ──1:N──> Document ──1:N──> Block ──1:N──> BlockTranslation
  │              │                              (engine, target_lang) 唯一
  │              ├──1:1──> DocumentSummary      AI 摘要缓存
  │              ├──1:N──> ChatMessage          助手会话
  └──1:N──> VocabularyEntry      单词本（文档删除后置空，生词保留）

GlobalConfig (单行 id=1)      管理员维护：注册开关 + 共享 AI 全局配置
EmailCode / PasswordReset     邮箱验证码与密码重置令牌（哈希存储、单次有效）
TranslationCache              划词翻译的内容寻址缓存（独立表）
```

多用户设计：`Document` / `VocabularyEntry` 带 `user_id`，其余子表（Block、
BlockTranslation、DocumentSummary、ChatMessage）经其 Document 归属到用户。
每个账号的 AI 配置（base_url / 密钥 / 模型 / 请求头 / 默认引擎）也存在 `User`
行上，经 contextvar 按请求隔离——见下文「多用户与 AI 隔离」。

几个刻意的设计：

- **`BlockTranslation` 按 `(block_id, engine, target_lang)` 唯一**。同一段落可以同时存有 Google 译文和 AI 译文，前端切换引擎时看到的是对应引擎的结果，互不覆盖。
- **`Block` 坐标归一化到 0..1**，而不是存绝对像素。前端缩放时覆盖层只需按百分比定位，不必重算也不必重新请求。
- **`VocabularyEntry.document_id` 用 `ON DELETE SET NULL`**。删掉文档不该带走辛苦收集的生词，界面会显示「来源文档已删除」。
- **`ChatMessage` / `DocumentSummary` 用 `ON DELETE CASCADE`**。这些是文档的附属物，文档没了就该一起清掉。
- **SQLite 开 WAL**。翻译任务在后台写库的同时，前端还在轮询进度、读段落，WAL 让读不阻塞写。

## 多用户与 AI 隔离

登录/注册见 `docs/api.md`。数据隔离靠 `user_id` 外键：`api/` 层用一个
`CurrentUser` 依赖（`app/dependencies.py`）解析会话并加载当前用户，路由与
服务层据此过滤查询；访问他人文档/单词返回 `404`，而不是越权。

**AI 配置隔离**：每个账号的 `base_url` / `api_key` / `model` / 请求头 /
`auth_scheme` 存在 `User` 行上，另有 `allow_global_ai` / `use_global_ai` 两个
开关控制是否可用共享的全局 AI 配置。管理员维护的全局配置存在 `global_config`
表（含注册开关）。`app/user_config.py` 用一个 contextvar 暴露当前请求的
`UserConfig`，`AIClient` / 引擎注册表 / 翻译编排都从它读配置——**不再读
`runtime.json`，也不读环境变量的 AI 字段**。`asyncio.create_task` 会复制当前
context，因此后台的文档翻译任务也能拿到发起者账号的 AI 配置。

解析规则：账号自己的 AI 字段非空则用之；否则仅当「管理员授权（或本身就是
管理员）且用户勾选 `use_global_ai`」时回退到 `global_config` 表；否则为空。
全局配置的细节（密钥 / base_url）**不回显给用户**，设置页只显示开关。

`CurrentUser` 依赖在请求上下文里 `set_user_config(user, global_config)`，把账号
配置与全局配置注入到 contextvar；`GET/PUT /api/settings` 读写当前账号的 `User` 行，
`GET/PUT /api/admin/config` 只允许管理员读写全局配置与用户授权。

## 核心流程

### 导入与解析

```
POST /api/documents
  → 校验（非空、PDF 魔数、大小上限）
  → SHA-256 去重：同一份文件重复导入直接复用已有记录
  → 先写临时文件再原子重命名（崩溃不会留下截断的 PDF）
  → 返回 201，parse_status=pending
  → 后台任务解析段落 → parse_status=ready
```

前端轮询文档详情直到 `ready`。解析失败（如加密 PDF）会把原因写进 `parse_error`，不会抛异常也不会静默。

### 段落解析

PyMuPDF 给出的原始 block 太碎，且多栏排版下阅读顺序不可靠。`pdf/parser.py` 做四件事：

1. **重建行并接连字符**。跨块断开的 `transduc-` / `tion` 必须还原成 `transduction`，否则送去翻译的就是垃圾。
2. **判栏并排序**。统计块宽度投票判断单栏/双栏；双栏时用整宽块（标题、大图）把页面切成横带，每带内先左栏后右栏。
3. **合并续段**。字号相近、上一块没有句末标点、下一块以小写开头，判定为同一段的延续。
4. **分类**。heading / paragraph / caption / formula / reference。分类不只是标签：formula 与 reference 默认跳过翻译，省额度也避免公式被翻坏。

参考文献的判定要留意：阅读顺序可能把右栏正文排在「References」标题之后，所以只有同时满足「在参考文献区之后」且「长得像引文条目」才算 reference——单靠一个开关会把正文误标。

### 全文翻译

```
POST /api/documents/{id}/translate
  → 校验已解析、引擎存在
  → status=queued，创建后台任务，立即返回
  → 后台按 24 段一批取出 → 引擎翻译 → upsert 落库 → 累加进度
  → status=done
```

- **可续跑**。默认只取还没有译文的段落，中断后重新点击即从断点继续；`force=true` 才全量重译。
- **进度写在文档行上**，前端轮询 `GET .../translate` 即可，不需要额外的任务表。
- **落库用 upsert**，重跑不会撞唯一约束。
- **等长契约**：引擎的 `translate(texts)` 必须返回等长列表，段落靠下标对位。空白输入不发网络请求但仍占位——这是对照不错位的关键，有专门的测试守着。

### 划词翻译与查词

选中文本后前端判断形态：

- 单个英文词 → `/api/vocabulary/lookup`：先查 dictionaryapi.dev；查不到就按后缀规则试词根（`modeling` → `model`）；仍无结果则请 AI 结合上下文给释义。中文释义始终由翻译引擎提供，所以没有 AI key、词典也没收录时，查词依然可用。
- 词组或句子 → `/api/translate`：走内容寻址缓存，同一句话不会翻两次。

前端还会用 `findSourceBlock` 按内容反查选中文本属于哪个段落，从而记录所在句子、来源文档与页码——单词本里的「原文语境」就是这么来的。

### AI 助手

```
首次打开面板：GET .../summary?cached_only=true   ← 只读缓存，不花 token
点「生成摘要」：GET .../summary                   ← 调用模型并缓存

提问：POST .../ask
  → BM25 取最相关段落（无命中则回退到开头段落）
  → 组装：摘要 + 相关段落 + 最近 6 轮对话 + 问题（可带多张图，走 image_url）
  → SSE 流式返回：citations → (reasoning|delta)… → done
  → 两轮对话入库（assistant 轮含 reasoning，user 轮含图片）
```

**先发 citations 再发正文**，用户能在模型还在生成时就看到答案基于哪几页。上游报错会作为 `error` 事件下发并落库，会话记录里不会出现无声的空档。

**为什么是 BM25 而不是向量检索**：单篇文档段落数量有限，内存里算完即弃，省掉一个 embedding 服务和一套索引存储。中文按单字与二元组切分（廉价的分词替代），并且把译文也一起入索引——所以中文提问可以命中英文原文段落。

### AI 助手的流式

问答与摘要都走 SSE 流式，避免"等整段生成完才显示"。

- **问答** `POST .../assistant/ask`：先发 `citations`（来源），再逐块 `delta`（正文）与 `reasoning`（思考），最后 `done`。前端增量渲染；思考过程单独进可折叠框（生成中展开、结束后收起），正文用 Markdown 渲染。可选 `images` 数组（base64 data URL）走 OpenAI 多模态 `image_url`，需视觉模型；纯文本模型的报错原样透传提示换模型。多图随提问持久化，历史重载后仍显示在用户气泡。
- **摘要** `POST .../assistant/summary/stream`：`delta` 逐块流式；若已缓存立即发 `cached`（不调模型）；结束发 `done`。结果照常持久化到 `document_summaries`，二次打开直接命中缓存。

推理模型（Qwen3/DeepSeek-R1 等）流式把思考放 `reasoning`、正文放 `content`，字段名又因框架而异（`reasoning`/`reasoning_content`），后端统一归一化为 `(reasoning, content)` 元组。**AI 翻译**也走流式，并额外传 `chat_template_kwargs: {"enable_thinking": false}` 跳过思考让译文直达 `content`；翻译只信任 `content`，content 为空即报错，不拿思考过程当译文。

两者都用 fetch + 手动 SSE 解析（POST body 排除 EventSource）。nginx 对 `/api/` 已关 gzip 与代理缓冲，避免压缩把流攒成一个块再发。

### 全局 AI 与用户 AI 的关系

每账号可以自配 AI 接口，也可以由管理员在后台配一份全局 AI 并授权给某些用户。**一旦用户勾选「使用全局 AI 配置」，所有 AI 字段（base_url / model / api_key / auth_scheme / extra_headers）整体取自全局，用户自身字段被忽略**——不是逐字段合并。

之所以必须整体取：用户自身的 `ai_auth_scheme` 默认是 `"bearer"`（一个真值），若做逐字段合并，它会掩盖全局的 `"none"`，`is_configured()` 检查 api_key 时判定为空 → 全局 AI"看着没配置"。整体取用从根上消除了这类默认值掩盖全局的问题。

## 前端要点

### pdf.js 四层结构

```
┌─ 链接注释层 (z-index 4)  pdf.js 超链接锚点，最上层 → 链接可点击
├─ 文本层     (z-index 3)  pdf.js 的透明字形 → 原生选中永远优先
├─ 段落覆盖层 (z-index 2, pointer-events: none)  只负责画高亮，完全穿透
└─ canvas     (z-index 1)  栅格化页面
```

**层序是刻意的，且踩过坑**：最初覆盖层在文本层之上、每个段落框 `pointer-events: auto`，结果抢走指针事件，划词几乎选不动。现在覆盖层纯装饰（`<div>` 而非 `<button>`，避免受全局按钮样式影响），悬停与点击改由文本层的指针坐标经 `blockAtPoint` 反查段落。

**PDF 超链接**由 pdf.js 的 `AnnotationLayer` 渲染（不是 `TextLayer`——它只产出纯字形 span）。链接层放在最上层，但整层默认 `pointer-events: none`、只有链接锚点可点，这样既支持点击跳转又不挡住划词与段落点击。项目**没有引入 `pdfjs-dist/web/pdf_viewer.css`**，所以注解层的定位规则（`section { position: absolute }`、`a { top/left/width/height: 100% }`）必须在 `app.css` 里补齐——漏了链接盒子就是静态布局，既错位也点不到。自定义 `linkService` 负责接线：外部 URL 新标签页打开，内部 goto 目标解析成页码走阅读器自己的翻页。

**`--scale-factor` 必须设置。** pdf.js 用 `calc(var(--scale-factor) * …px)` 定位每个 span。这个变量缺失时 `calc()` 无效，所有 span 向原点坍缩——文字**仍可选中**，但隐形命中框与你看到的字形错开，于是划词选到的是页面别处的词。这个故障完全静默，因此有 `PdfPage.test.tsx` 专门守着，并覆盖缩放变化时的更新。文本层的 CSS 也需与 `pdfjs-dist/web/pdf_viewer.css` 保持一致（含 `.markedContent` 的零尺寸规则），否则同样错位。

canvas 按 `devicePixelRatio` 渲染，高分屏不模糊。组件卸载时取消渲染任务，快速滚动不会泄漏或刷警告。

### 同步高亮

`ReaderPage` 持有 `hoveredBlockId` 与 `activeBlockId` 两个状态，同时下发给左右两侧。任一侧触发 hover 或 click，两侧都据同一 id 变色——不需要跨组件通信，也不会出现两侧状态不一致。`active` 优先级高于 `hovered`。

**未翻译的段落也保留占位行**，并在该行提供「翻译本段」按钮——段落已经切好，看一段不必为整篇付费。单段译文与全文任务共用 `BlockTranslation` 表，因此零散译过的段落会被后续全文任务跳过。少一行，右侧的视觉对位就整体错开了。

**翻译报错可手动关闭**：顶部的红色错误横幅（`ReaderErrorBanner`）现在带「知道了」按钮。之前一旦翻译失败（如免费引擎 429），横幅会一直挂着没有关闭入口——单段翻译的 `error` 只在下次发起翻译前才清，全文任务的 `translate_error` 持久化到库里、只能靠重新翻译重置。现在横幅记录"已关闭的那条消息"，同一条不再显示，但**新的**错误（重新发起翻译后）会照常弹出。

### 划词取词的时机

选区**只在指针释放后提交**。早期实现监听 `selectionchange` 并做防抖，拖拽途中就会触发，锁定的是中途的部分选区——用户拖完一个词组，查到的却是前几个字符。现在 `pointerdown`/`pointerup` 界定一次拖拽，双击、三击与键盘选择无拖拽，仍走 `selectionchange`。`pointerup` 挂在 `window` 上，否则在容器外松手会让拖拽状态卡死。

**单字符也算选区**。`MIN_SELECTION_CHARS = 1`；下界足够宽松，单个英文词或单个汉字都会弹气泡。早期默认要求多字符，结果划单字时气泡不出现，用户以为功能坏了。

**anchorNode 是 Text 节点**。真实拖拽选区的 `selection.anchorNode` 几乎总是 Text 节点，而 Text 没有 `.closest`——直接调用会抛 TypeError，提交静默死掉、气泡永不出现。先上溯到 `parentElement` 再查页面容器。

**空选区不清空气泡**。在气泡里点任何按钮（如「批注」），浏览器会折叠原生选区并触发 `selectionchange`；若此时把空选区当成"用户取消了选择"而清空状态，气泡会在 60ms 后被卸载，批注输入框根本来不及出现。空选区一律忽略，关闭气泡只由两条路径负责：PDF 内的 `pointerdown`（开始新选择）和气泡自己的外部点击。

### 高亮与批注

划词气泡提供高亮/批注/翻译三个动作，存 `document_annotations` 表随账号跨设备同步。保存后气泡内直接给**撤销**按钮（删回刚创建的那条）。点击页面上已有的高亮/批注会弹出管理卡片（`AnnotationPopover`）——命中检测在文本层的 click 里做：点击坐标归一化后先查批注矩形（后画的优先），命中则打开卡片，否则按段落选中处理。翻译结果带**来源页脚**：单词查词显示词典名（`Lookup.source`），句子翻译显示引擎名。

### 继续阅读的位置保存

`useReadingPosition` 负责"恢复上次阅读"和"持续保存当前页"。它与 pdf.js 的懒渲染配合时容易踩到 race：保存页 7 的时候目标页可能尚未挂载，poll 5 秒后超时放弃，此时如果保存循环也跟着启动，就会把当前可见的 page 1 写回覆盖真实进度 7。

修复用两个 ref 守护：

- `restoredRef`：只有恢复确实完成（滚到目标页 / 目标页超出范围 / 目标就是 page 1）才置为 `true`
- `hasScrolledRef`：只有 viewport 真的被滚动过才置为 `true`

保存循环只在两者都为 `true` 时才把 `visiblePage` 写回服务端。这样即使 poll 放弃，保存循环也不会把 page 1 错误地写回。

### 可调分栏

`useSplitter` 提供三处可拖动分隔条：

- 左侧（书签/目录）与 PDF 之间的垂直分隔条
- PDF 与右侧（对照译文 / AI 助手）之间的垂直分隔条
- AI 助手的摘要区与对话区之间的水平分隔条

每处的比例按 key 存入 `localStorage`，刷新后保持；双击复位，方向键微调，`role="separator"` 保证可访问性。拖动时容器加 `--dragging` 类以屏蔽选中与指针事件，避免快速拖动误选文本。被分隔的面板必须用固定尺寸（`flex: 0 0 auto` + 显式宽/高），否则 flex 增长会覆盖拖出来的比例。

### 阅读器三栏布局

`ReaderPage` 只负责数据流（加载文档、轮询翻译、保存阅读位置）。它把 UI 拆给三个小组件：

- `ReaderToolbar` — 顶部三段式工具栏：左（← 图书馆 + 标题）/ 中（引擎 + 翻译全文 + 页码跳转 + 缩放）/ 右（对照译文、AI 助手、书签三个抽屉开关）
- `ReaderLayout` — 主体三栏：左抽屉 | PDF | 右抽屉，左右各有独立可拖动分隔条
- `ReaderControls` — `EnginePicker` / `PageJump` / `ZoomControls` 三个纯展示控件

抽屉（书签、AI 助手）和对照译文是**正交**的：左侧抽屉放 PDF 原生书签，右侧抽屉放 AI 助手或对照译文。可以同时打开左侧书签 + 右侧对照译文（按 `role="separator"` 拖动任一边调整占比），也可以只开其中一边。

### 纯函数抽离

`features/reader/alignment.ts` 收纳了坐标换算、按页分组、命中检测、反查来源段落、抽句子等逻辑，全是纯函数，不依赖 canvas 或 PDF worker，因此能用 35 个单元测试覆盖到边界（越界坐标、反向框、重叠框、浮点毛刺）。

### SSE 手写解析

提问要带 body，而 `EventSource` 只支持 GET，所以用 `fetch` + 手动解析。两个坑都有测试守着：帧可能跨网络分片到达（半帧需缓冲重组），一个分片也可能含多帧；坏帧跳过而不中断整段回答。

### 管理员身份以 `.env` 为唯一来源

`.env` 里的 `ADMIN_USERNAME` 是系统里"唯一可以成为管理员"的身份。启动时 `enforce_env_admin()` 会把**任何** role=admin、username ≠ env 账号的行降级为 user。这样历史残留的"环境变量换过"或"管理员面板误授权"都会被纠正回来，`.env` 是管理员的 single source of truth。

### 懒解析并发

`parse_document` 把首页写库并标 `ready`，剩余页丢给 `_parse_remaining_pages` 在后台并发跑（`asyncio.gather` + `Semaphore(3)`）。每个 `parse_pdf_pages` 调用各自 `fitz.open` 拿到独立 document handle，PyMuPDF 的 native 状态不跨线程共享，因此并发安全。结果按页序串行落库——并发只为了吃满 IO 与 CPU，不是要交错入库。

### 内容寻址的文件不互相破坏

PDF 文件以 SHA-256 命名，跨用户共享。两个用户导入同一份 PDF 在数据库里是两条 `documents` 记录、一个文件。删任一条记录时**只**在没有任何其他 `documents` 行引用 `stored_name` 时才 `unlink` 文件——由 `cleanup_unreferenced_files` 集中处理。`admin.delete_user` 删用户时同样走这条路径，避免一个用户删除自己弄坏另一个用户的同 PDF 副本。

## 可靠性约定

- **错误要能看见**。解析失败写 `parse_error`，翻译失败写 `translate_error`，引擎不可用由 `availability()` 给出人话原因并显示在设置页。宁可显示「必应拒绝了访问令牌」，也不要让整篇文档静默半译。
- **外部服务都会抽风**。免费引擎会限流，令牌会过期（被拒时清缓存并在下次请求重抓），AI 会超时。任何一个挂掉都不该拖垮其他功能：单词本与段落检索完全不依赖 AI，中文释义不依赖词典。被限流的引擎会进 60 秒熔断冷却，不再用同一个出口 IP 持续轰炸。
- **测试不碰真实网络**。后端用 `respx`、前端用 stub `fetch`，因此 CI 无需密钥、无需外网即可全绿。真实联通性靠人工与冒烟测试验证。
- **静默失效的东西要用测试钉住**。这个项目里反复出现同一类 bug：代码看起来对、也不报错，但功能就是不生效。已知的几处及其教训：
  - `useEffect` 里读 `ref.current` 挂载事件监听 —— 面板要等加载完成才挂载，effect 运行时 ref 还是 `null`，监听**从未挂上**。缩放手势与阅读进度都栽在这里，改用 React 的 `onScroll`/`onWheel` 属性或监听更外层节点。
  - 组件内的状态若与全局对象同名（如 `document`），会遮蔽全局对象，`document.addEventListener` 实际调用到 ORM 对象上。写 `window.document`。
  - CSS 变量缺失导致 `calc()` 无效（见上文 `--scale-factor`）。
  - pdf.js 注解层缺定位 CSS（见上文「PDF 超链接」）：`AnnotationLayer` 渲染的 `<section>` 依赖 `pdf_viewer.css` 里的 `position: absolute`，项目不引入那份样式表就**必须**在 `app.css` 里补齐，否则链接既错位也点不到，且毫无报错。
