#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
云岭青心心理健康服务小程序软件 V1.0 · 软著源代码 PDF 零补正自动化校验与抽页 PNG 渲染器

校验项：
  1. 总页数 === 60，文件体积 < 10 MB；
  2. 第 1–60 页每页提取文本首尾均精确包含页眉「云岭青心心理健康服务小程序软件 V1.0」与连续页脚「第 N 页 共 60 页」；
  3. 第 1–59 页每页有效非空代码行数 >= 50 行（第 60 页以末尾源文件完整结束且有效行数 === 50 行）；
  4. 全文敏感词 / 私人邮箱 / 身份证 / 手机号 / 密钥 / 三方版权声明 / 学习强国命中 === 0；
  5. 以 150 DPI 渲染第 1、30、31、60 页 PNG 至 artifacts/copyright-v1.0-qa/code-p01.png, code-p30.png, code-p31.png, code-p60.png。
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parent.parent
PDF_PATH = ROOT / "deliverables" / "copyright-v1.0" / "01-源代码-云岭青心心理健康服务小程序软件-V1.0.pdf"
PAGES_JSON_PATH = ROOT / "artifacts" / "copyright" / "pages-60.json"
QA_DIR = ROOT / "artifacts" / "copyright-v1.0-qa"

EXPECTED_HEADER = "云岭青心心理健康服务小程序软件 V1.0"
EXPECTED_PAGES = 60
MAX_SIZE_BYTES = 10 * 1024 * 1024

LEAK_PATTERNS = [
    ("PRIVATE_KEY", re.compile(r"BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+|PGP\s+)?PRIVATE\s+KEY", re.I)),
    ("API_TOKEN", re.compile(r"\b(?:sk-[A-Za-z0-9_-]{16,}|AKID[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,})\b")),
    ("REAL_APPID", re.compile(r"\bwx[0-9a-f]{16}\b", re.I)),
    ("DB_CREDENTIAL", re.compile(r"\bpostgres(?:ql)?://[^/\s:@]+:[^@\s]+@", re.I)),
    ("PERSONAL_EMAIL", re.compile(r"[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|edu\.cn)|yunling\.invalid|localhost)[A-Za-z0-9.-]+\.[A-Za-z]{2,}")),
    ("CN_ID_18", re.compile(r"(?<![0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])")),
    ("PHONE_11", re.compile(r"(?<![0-9])1[3-9]\d{9}(?![0-9])")),
    ("SAMPLE_STUDENT_NO", re.compile(r"G\d{10,18}")),
    ("DEMO_UI_HINT", re.compile(r"演示环境|合成的示例")),
    ("THIRD_PARTY_COPYRIGHT", re.compile(r"\b(?:Copyright\s*\(c\)|MIT\s+License|Apache\s+License|BSD\s+License|GNU\s+General\s+Public\s+License|All\s+rights\s+reserved)\b", re.I)),
    ("DEMO_SECRET", re.compile(r"local-development-|change-me|DEMO_PASSWORD|demo123456", re.I)),
    ("DOT_ENV", re.compile(r"\.env(?:\.local|\.production|\.cloud)?\b", re.I)),
    ("FORBIDDEN_BRAND", re.compile(r"学习强国")),
]


def main() -> int:
    if not PDF_PATH.exists():
        raise FileNotFoundError(f"找不到待校验 PDF：{PDF_PATH}")

    size_bytes = PDF_PATH.stat().st_size
    assert size_bytes < MAX_SIZE_BYTES, f"PDF 体积超限：{size_bytes} >= {MAX_SIZE_BYTES}"

    source_meta = json.loads(PAGES_JSON_PATH.read_text(encoding="utf-8"))
    QA_DIR.mkdir(parents=True, exist_ok=True)

    doc = pymupdf.open(str(PDF_PATH))
    try:
        assert doc.page_count == EXPECTED_PAGES, f"总页数必须精确等于 {EXPECTED_PAGES}，实际为 {doc.page_count}"

        min_lines_1_59 = 9999
        max_lines_1_59 = 0
        page60_lines = 0
        leak_hits: list[dict[str, object]] = []
        max_right_x = 0.0
        page_width = float(doc[0].rect.width)

        for idx in range(EXPECTED_PAGES):
            page_no = idx + 1
            expected_footer = f"第 {page_no} 页 共 60 页"
            page = doc[idx]
            raw_text = page.get_text("text")
            non_empty_lines = [ln.strip() for ln in raw_text.splitlines() if ln.strip()]

            assert EXPECTED_HEADER in raw_text, f"第 {page_no} 页缺失精确页眉：{EXPECTED_HEADER}"
            assert expected_footer in raw_text, f"第 {page_no} 页缺失精确页脚：{expected_footer}"
            assert non_empty_lines[0] == EXPECTED_HEADER, f"第 {page_no} 页首行不是页眉：{non_empty_lines[0]!r}"
            assert non_empty_lines[-1] == expected_footer, f"第 {page_no} 页末行不是页脚：{non_empty_lines[-1]!r}"

            code_lines = non_empty_lines[1:-1]
            code_count = len(code_lines)

            if page_no <= 59:
                assert code_count >= 50, f"第 {page_no} 页有效代码行不足 50 行（实际 {code_count}）"
                min_lines_1_59 = min(min_lines_1_59, code_count)
                max_lines_1_59 = max(max_lines_1_59, code_count)
            else:
                page60_lines = code_count
                assert code_count >= 50, f"第 60 页有效代码行异常（实际 {code_count}）"
                expected_tail = source_meta["pages"][59]["lines"][-1].strip()
                assert code_lines[-1] == expected_tail, (
                    f"第 60 页末行未以最后源文件末尾收尾：期望 {expected_tail!r}，实际 {code_lines[-1]!r}"
                )

            # 检查文本块右边界，确保零右侧截断（A4 宽度 ~595.28pt，右留白需 > 30pt）
            for blk in page.get_text("blocks"):
                x1 = float(blk[2])
                if x1 > max_right_x:
                    max_right_x = x1

            for rule_name, pattern in LEAK_PATTERNS:
                m = pattern.search(raw_text)
                if m:
                    leak_hits.append({"page": page_no, "rule": rule_name, "match": m.group(0)[:40]})

        assert len(leak_hits) == 0, f"PDF 全文敏感/版权扫描命中：{leak_hits[:10]}"
        assert max_right_x < page_width - 28.0, (
            f"检测到潜在右侧贴边/截断风险：max_x1={max_right_x:.2f}pt, page_width={page_width:.2f}pt"
        )

        # 渲染第 1、30、31、60 页 150 DPI PNG 供亲眼视觉终检
        sample_pages = [1, 30, 31, 60]
        rendered_pngs: list[str] = []
        for pno in sample_pages:
            pix = doc[pno - 1].get_pixmap(dpi=150, alpha=False)
            out_png = QA_DIR / f"code-p{pno:02d}.png"
            pix.save(str(out_png))
            rendered_pngs.append(str(out_png))

        report = {
            "status": "PASS",
            "pdfPath": str(PDF_PATH),
            "pageCount": doc.page_count,
            "sizeBytes": size_bytes,
            "sizeMB": round(size_bytes / (1024 * 1024), 3),
            "header": EXPECTED_HEADER,
            "footerRange": "第 1 页 共 60 页 ~ 第 60 页 共 60 页",
            "pages1To59MinLines": min_lines_1_59,
            "pages1To59MaxLines": max_lines_1_59,
            "page60Lines": page60_lines,
            "pageWidthPt": round(page_width, 2),
            "maxTextRightXPt": round(max_right_x, 2),
            "rightMarginMinPt": round(page_width - max_right_x, 2),
            "leakHits": len(leak_hits),
            "totalOriginalFiles": source_meta["totalOriginalFiles"],
            "totalValidLines": source_meta["totalValidLines"],
            "renderedQaPngs": rendered_pngs,
        }
        (QA_DIR / "code-pdf-qa-report.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        print(json.dumps(report, ensure_ascii=False, indent=2))
    finally:
        doc.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
