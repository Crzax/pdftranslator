# 翻译引擎

## 现有引擎

| 名称 | 类型 | 需要密钥 | 说明 |
| --- | --- | --- | --- |
| `google` | 免费 | 否 | 默认引擎。质量与速度综合最好 |
| `bing` | 免费 | 否 | 需抓取反滥用令牌，偶发限流 |
| `mymemory` | 免费 | 否 | 翻译记忆库，公开额度有限，适合备用 |
| `ai` | AI | 是 | 任意 OpenAI 兼容接口，术语处理最好 |

在「设置」页可切换默认引擎，阅读器工具栏也能临时改。设置页的「重新检测」会实时探测每个引擎当前是否可用，失败会显示原因。

不同引擎的译文**分别存储**（`BlockTranslation` 按 `(block_id, engine, target_lang)` 唯一），所以切换引擎看到的是该引擎自己的结果，互不覆盖；已经用 Google 译过的文档换成 AI 再译一遍，两份都留着。

## 统一契约

所有引擎继承 `TranslationEngine`（`app/translation/base.py`），只需实现一个方法：

```python
async def _translate_batch(
    self, texts: list[str], source_lang: str, target_lang: str
) -> list[str]:
    ...
```

**返回列表必须与输入等长。** 段落靠下标对位，长度一旦不符，整篇文档的中英对照就会错行。这条契约有专门的测试守着。

基类免费提供：

- **长文本切分**。按句边界切到 `char_limit` 以内，单句超限则硬切；译完拼回。
- **并发控制**。`max_concurrency` 限制同时在飞的上游请求。
- **批量分组**。`batch_size > 1` 时把多段合到一次请求（AI 引擎用这个省请求数）。
- **空白占位**。空白输入不发网络请求，但仍占据结果位置——对位不能因此错开。
- **限流熔断**。免费接口按 IP 限流，一旦某个引擎返回限流类错误（429 / 5xx / rate limit / quota），基类把它置入 **60 秒冷却**；冷却期间该引擎直接拒绝请求、不再发上游请求，熔断后的备用链也会跳过它。避免用同一个出口 IP 持续轰炸被限的服务（这正是触发 IP 封禁的典型模式）。一次成功后自动恢复。详见下文「限流熔断与可用性缓存」。
- **可用性缓存**。`availability()` 的结果缓存 `availability_ttl` 秒（默认 30 秒），避免每次打开页面都真实探测。

可调的类属性：

| 属性 | 含义 |
| --- | --- |
| `name` | 接口里使用的标识 |
| `label` | 界面显示名 |
| `kind` | `"free"` 或 `"ai"` |
| `batch_size` | 每次上游请求携带几段，默认 1 |
| `max_concurrency` | 并发上游请求数 |
| `char_limit` | 单请求字符上限（属性，可重写） |
| `availability_ttl` | 可用性探测结果的缓存时长（秒），默认 30 |

可选重写 `availability()`（或 `_probe_availability()`），返回 `(bool, 原因)`。设置页显示的就是它——**宁可明确说「令牌被拒」，也不要让整篇文档静默半译**。

## 限流熔断与可用性缓存

免费引擎（Google / MyMemory / Bing）都有**按 IP 限流**的额度。早期的实现会在一个引擎被限后立刻级联到其他免费引擎，等于用同一个出口 IP 把请求量放大 2~3 倍去轰炸——这正是被拉黑的原因。现在做了两层保护：

1. **熔断冷却**：`_note_failure()` 识别限流类错误后，把该引擎置入 `_THROTTLE_COOLDOWN_SECONDS`（60 秒）冷却。冷却期间 `translate()` 直接抛「请求过于频繁，已暂停 N 秒」，`fallback_chain()` 也会跳过冷却中的引擎，且主引擎冷却时会给出一句人能看懂的原因而不是含糊的「没有可用引擎」。识别规则见 `_THROTTLE_PATTERN`（匹配 429/5xx/rate limit/too many/quota/超限/频繁 等）。
2. **可用性探测缓存**：`availability()` 把探测结果缓存 `availability_ttl` 秒，且冷却中的引擎直接报「限流」而不再发探测请求。这主要救 Bing——它的探测要真实抓页 + 真翻一个词，**每次打开阅读器/设置页都触发**，所以以前会"你没用它翻译它却也时好时坏"。现在探测结果 30 秒内复用，不再每次页面加载都打必应。

## 各引擎实现要点

### Google

用网页版 `translate.google.com/translate_a/single`。响应是嵌套数组，`payload[0]` 里**每句一项**，需要拼回整段——只取第一项会丢掉后面所有句子。

注意宿主名：`translate.googleapis.com` 会返回 404，必须用 `translate.google.com`。

### MyMemory

普通 JSON 接口。单请求上限 500 字符（比其他引擎小得多），因此重写了 `char_limit`。额度耗尽时返回 200 但 `responseStatus` 非 200，需要检查响应体而不是只看状态码。

### 必应

最复杂的一个。需要先抓取翻译页，从 HTML 里提取 `IG`、`data-iid` 和 `params_AbusePreventionHelper` 里的 `key` / `token`，再带着这些去调 `ttranslatev3`。

令牌是短期的，所以做了缓存（TTL 500 秒，比页面宣称的 3600 保守）。被拒（401）时会**清掉缓存令牌**，下次请求重新抓取——偶发限流因此能自愈。

这个接口依赖页面结构，微软改版就会失效；`availability()` 会明确报出「页面结构已变化」还是「令牌被拒」，便于判断是哪种问题。

### AI

任何暴露 `/chat/completions` 的服务。两个实现细节值得注意：

**编号标记批量翻译。** 把多段合成一次请求，让模型用 `<<<n>>>` 标记每段译文：

```
<<<1>>>
第一段原文

<<<2>>>
第二段原文
```

这样既减少请求数（对有每分钟限流的服务很关键），也让模型看到上下文、用词更连贯。解析时按标记切回；**若某段的标记缺失，会自动逐段重试那几段**，不会静默丢段落。

**忽略 `reasoning_content`。** 推理模型（如 minimax-m3）会同时返回思考过程和最终答案，只能取 `content`，否则译文里会混进思维链。

`base_url` 同时接受 `.../v1` 和 `.../v1/chat/completions` 两种写法。

## 新增一个引擎

以「某某翻译」为例。

### 1. 写引擎类

放在 `app/translation/free.py`（免费）或新建文件：

```python
class MyEngine(TranslationEngine):
    """一句话说明这个服务的特点与限制。"""

    name = "myengine"
    label = "某某翻译（免费）"
    kind = "free"
    max_concurrency = 3

    _URL = "https://api.example.com/translate"

    async def _translate_batch(
        self, texts: list[str], source_lang: str, target_lang: str
    ) -> list[str]:
        return [await self._one(t, source_lang, target_lang) for t in texts]

    async def _one(self, text: str, source_lang: str, target_lang: str) -> str:
        try:
            response = await self._client.post(
                self._URL, json={"q": text, "source": source_lang, "target": target_lang}
            )
            response.raise_for_status()
            payload = response.json()
        except httpx.HTTPError as exc:
            raise TranslationError(f"某某翻译请求失败：{exc}") from exc
        except json.JSONDecodeError as exc:
            raise TranslationError("某某翻译返回了非 JSON 响应") from exc

        translated = payload.get("translatedText", "")
        if not translated:
            raise TranslationError("某某翻译返回了空结果")
        return translated.strip()
```

要点：

- 失败统一抛 `TranslationError`，消息用中文并说清原因——它会直接显示给用户。
- 语言代码若与本项目的规范（`zh-CN` 等）不同，做一张映射表转换，参考 `_GOOGLE_LANGS` / `_BING_LANGS`。
- 用注入的 `self._client`，不要自建 `AsyncClient`——共享客户端才有连接池与代理配置。

### 2. 注册

`app/translation/registry.py`：

```python
_ENGINE_CLASSES: tuple[type[TranslationEngine], ...] = (
    GoogleFreeEngine,
    BingFreeEngine,
    MyMemoryEngine,
    MyEngine,        # 新增
    AIEngine,
)
```

前端会自动从 `GET /api/engines` 拿到它，无需改前端代码。

### 3. 写测试

用 `respx` mock 网络（见 `tests/test_translation_engines.py`）。至少覆盖：

```python
@respx.mock
async def test_myengine_translates(client):
    respx.post("https://api.example.com/translate").mock(
        return_value=httpx.Response(200, json={"translatedText": "注意力机制"})
    )
    assert await MyEngine(client).translate_one("attention", "en", "zh-CN") == "注意力机制"


@respx.mock
async def test_myengine_reports_failure(client):
    respx.post("https://api.example.com/translate").mock(return_value=httpx.Response(500))
    with pytest.raises(TranslationError, match="某某"):
        await MyEngine(client).translate_one("x", "en", "zh-CN")


@respx.mock
async def test_myengine_preserves_order(client):
    """多段并发时结果必须按输入下标对位。"""
    ...
```

顺序保持、错误上报、以及（若接口有长度限制）切分行为，都要测。

### 4. 更新文档

把新引擎加进本文开头的表格与 README 的功能表。

## 排查

**某引擎不可用**：设置页点「重新检测」，看 `detail` 里的原因。常见情况：

| 现象 | 原因与处理 |
| --- | --- |
| 「未配置 base_url 或 api_key」 | AI 引擎没配密钥，在设置页填 |
| 「拒绝了访问令牌」 | 必应临时限流，稍后重试即可自愈；持续如此可配代理 |
| 「页面结构已变化」 | 必应改版了，需要更新抓取正则 |
| 「请求失败：连接超时」 | 出网受限，配 `HTTPS_PROXY` |
| 「DAILY LIMIT EXCEEDED」 | MyMemory 免费额度用尽，换引擎 |
| 「鉴权失败（401）」 | AI 密钥无效或过期 |
| 「触发限流（429）」 | AI 服务限流，降低 `TRANSLATE_CONCURRENCY` 或等一会 |
| 「请求过于频繁，已暂停 N 秒」 | 免费引擎被限流进入 60 秒熔断冷却，冷却后自动恢复 |
| 「xxx 因请求过于频繁被暂时停用，已尝试备用引擎」 | 默认引擎冷却中，本次用备用引擎返回；冷确后恢复默认引擎 |

**整篇文档译到一半停了**：查 `GET /api/documents/{id}/translate` 的 `error`。修好原因后重新点「翻译全文」即从断点继续，已译部分不会重做。

**译文质量不满意**：AI 引擎对术语的处理明显更好，尤其是学术文献。可以先用 Google 快速过一遍，再用 AI 重译（两份译文分别保存，随时切换对比）。
