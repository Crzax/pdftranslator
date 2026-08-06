#!/usr/bin/env python3
"""End-to-end smoke test against a running stack.

Exercises the paths that must work with no API key and no outbound network:
import -> parse -> paragraph geometry -> engine listing -> vocabulary -> search.

Deliberately dependency-free (standard library only). CI used to `pip install`
PyMuPDF here just to build a fixture, which added a failure mode for no reason;
the PDF below is assembled by hand instead.

    python3 scripts/smoke_test.py --base-url http://localhost:8080
"""

from __future__ import annotations

import argparse
import http.cookiejar
import json
import sys
import time
import urllib.error
import urllib.request

TIMEOUT = 30
PARSE_TIMEOUT = 60
# Total budget for the stack to come up. Bounded by wall clock rather than an
# attempt count, so a hanging connect cannot stretch the wait indefinitely.
HEALTH_TIMEOUT = 90

# Auth is always on for this multi-user app; every /api call carries this jar.
_OPENER = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


# --- minimal PDF ------------------------------------------------------------


def build_pdf(lines: list[tuple[int, int, int, str]]) -> bytes:
    """Assemble a one-page PDF from (x, y, font_size, text) items.

    `y` is measured from the top, matching how the app talks about pages; PDF
    coordinates start at the bottom, so it is flipped here.
    """
    height = 842
    text_ops = ["BT"]
    for x, y, size, text in lines:
        escaped = text.replace("\\", r"\\").replace("(", r"\(").replace(")", r"\)")
        text_ops.append(f"/F1 {size} Tf 1 0 0 1 {x} {height - y} Tm ({escaped}) Tj")
    text_ops.append("ET")
    stream = "\n".join(text_ops).encode("ascii")

    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream),
    ]

    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % number + body + b"\nendobj\n"

    # The xref table indexes every object by byte offset; a wrong offset here
    # makes the file unreadable, so it is derived rather than hardcoded.
    xref_at = len(out)
    out += b"xref\n0 %d\n" % (len(objects) + 1)
    out += b"0000000000 65535 f \n"
    for offset in offsets:
        out += b"%010d 00000 n \n" % offset
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
        len(objects) + 1,
        xref_at,
    )
    return bytes(out)


SAMPLE_PDF_LINES = [
    (72, 90, 16, "Smoke Test Heading"),
    (72, 130, 11, "Attention mechanisms have become integral to sequence modeling."),
    (72, 150, 11, "Recurrent networks process their input step by step."),
]


# --- HTTP helpers -----------------------------------------------------------


def get(url: str, timeout: int = TIMEOUT):
    with _OPENER.open(url, timeout=timeout) as response:
        return json.load(response)


def post_json(url: str, payload: dict, timeout: int = TIMEOUT):
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with _OPENER.open(request, timeout=timeout) as response:
        return json.load(response)


def post_pdf(url: str, content: bytes, filename: str = "smoke.pdf", timeout: int = 60):
    boundary = "----pdftranslatorsmokeboundary"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
        "Content-Type: application/pdf\r\n\r\n"
    ).encode() + content + f"\r\n--{boundary}--\r\n".encode()
    request = urllib.request.Request(
        url, data=body, headers={"Content-Type": f"multipart/form-data; boundary={boundary}"}
    )
    with _OPENER.open(request, timeout=timeout) as response:
        return json.load(response)


def solve_captcha(base: str) -> dict:
    """Fetch an arithmetic human-check and solve it.

    Registration is gated by a server-side human check; a real script must
    present the correct answer, so this mirrors what the frontend does.
    """
    challenge = get(f"{base}/api/auth/captcha")
    a, b = (int(part) for part in challenge["expression"].split("+"))
    return {"challenge_id": challenge["challenge_id"], "answer": str(a + b)}


def register(base: str) -> None:
    """Create a throwaway user so subsequent calls carry a valid session."""
    payload = {"username": "smoke", "password": "smokepw123"}
    payload.update(solve_captcha(base))
    request = urllib.request.Request(
        f"{base}/api/auth/register",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with _OPENER.open(request, timeout=TIMEOUT) as response:
        check(response.status == 201, "用户注册失败")
    step("已注册测试用户")


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def step(message: str) -> None:
    print(f"  ✓ {message}", flush=True)


# --- checks -----------------------------------------------------------------


def wait_for_health(base: str, budget: float = HEALTH_TIMEOUT) -> None:
    """Poll /api/health until it answers, or give up after `budget` seconds."""
    deadline = time.monotonic() + budget
    last_error = "无响应"
    while time.monotonic() < deadline:
        try:
            if get(f"{base}/api/health", timeout=4).get("status") == "ok":
                step("服务已就绪")
                return
            last_error = "健康检查返回了非 ok 状态"
        except (urllib.error.URLError, OSError, json.JSONDecodeError, TimeoutError) as exc:
            last_error = str(exc)
        time.sleep(2)
    raise AssertionError(f"服务在 {budget:.0f} 秒内未就绪（最后一次错误：{last_error}）")


def wait_for_parse(base: str, document_id: int) -> dict:
    deadline = time.monotonic() + PARSE_TIMEOUT
    while time.monotonic() < deadline:
        detail = get(f"{base}/api/documents/{document_id}")
        if detail["parse_status"] == "ready":
            return detail
        if detail["parse_status"] == "failed":
            raise AssertionError(f"解析失败：{detail['parse_error']}")
        time.sleep(1)
    raise AssertionError("解析超时")


def run(base: str) -> None:
    base = base.rstrip("/")
    api = f"{base}/api"

    wait_for_health(base)
    register(base)

    document = post_pdf(f"{api}/documents", build_pdf(SAMPLE_PDF_LINES))
    document_id = document["id"]
    step(f"导入文档 id={document_id}")

    detail = wait_for_parse(base, document_id)
    check(detail["block_total"] > 0, "未解析出任何段落")
    check(detail["page_count"] == 1, f"页数应为 1，实际 {detail['page_count']}")
    step(f"解析完成，段落数 {detail['block_total']}")

    blocks = get(f"{api}/documents/{document_id}/blocks")["blocks"]
    check(any("Attention" in b["text"] for b in blocks), "段落文本缺失")
    for block in blocks:
        check(0.0 <= block["x0"] < block["x1"] <= 1.0, f"横坐标未归一化：{block}")
        check(0.0 <= block["y0"] < block["y1"] <= 1.0, f"纵坐标未归一化：{block}")
        # Untranslated blocks must still be returned, or the side-by-side view
        # loses its alignment.
        check("translation" in block, "缺少 translation 字段")
    step("段落文本与归一化坐标正常")

    engines = {e["name"]: e for e in get(f"{api}/engines", timeout=90)}
    check({"google", "bing", "mymemory", "ai"} <= set(engines), f"引擎缺失：{list(engines)}")
    check(engines["ai"]["kind"] == "ai", "AI 引擎类型标记错误")
    step(f"引擎列表正常：{', '.join(engines)}")

    # The vocabulary book must not depend on any network engine.
    entry = post_json(f"{api}/vocabulary", {"word": "attention", "translation": "注意力"})
    check(entry["word"] == "attention", "单词写入失败")
    listed = get(f"{api}/vocabulary")
    check(any(e["id"] == entry["id"] for e in listed), "单词未出现在列表中")
    step("单词本读写正常")

    # BM25 search needs no AI key either.
    hits = get(f"{api}/documents/{document_id}/assistant/search?q=attention")
    check(bool(hits), "文档检索无结果")
    check("Attention" in hits[0]["snippet"], f"检索命中内容异常：{hits[0]}")
    step(f"段落检索正常，命中 {len(hits)} 条")

    # Cached-only summary must succeed even with no AI configured.
    summary = get(f"{api}/documents/{document_id}/assistant/summary?cached_only=true")
    check(summary["summary"] == "", "未配置 AI 时缓存摘要应为空")
    step("未配置 AI 时摘要接口降级正常")

    index = urllib.request.urlopen(f"{base}/", timeout=TIMEOUT).read().decode("utf-8")
    check('<div id="root">' in index, "前端首页未正确返回")
    step("前端首页可访问")


def main() -> int:
    parser = argparse.ArgumentParser(description="PDF Translator 冒烟测试")
    parser.add_argument("--base-url", default="http://localhost:8080")
    arguments = parser.parse_args()

    print(f"开始冒烟测试：{arguments.base_url}", flush=True)
    try:
        run(arguments.base_url)
    except AssertionError as exc:
        print(f"\n✗ 冒烟测试失败：{exc}", file=sys.stderr)
        return 1
    except (urllib.error.HTTPError, urllib.error.URLError, OSError) as exc:
        print(f"\n✗ 请求失败：{exc}", file=sys.stderr)
        return 1
    print("\n冒烟测试全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
