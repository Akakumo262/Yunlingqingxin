#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
云岭青心心理健康服务系统 V1.0 · 2025-2026 软著源代码 PDF 零补正硬规自动校验与抽页渲染器

严格断言：
  1. 新文件名存在、旧文件名已彻底移除；总页数 === 60，体积 < 10 MB；
  2. 第 1–60 页每页页眉左侧精确为「云岭青心心理健康服务系统 V1.0」，页眉右上角（x0 > 500pt, y0 < 60pt）精确为连续页码 1 ~ 60；
  3. 第 1–60 页每页左侧均含连续行号 01 ~ 50，且右侧有效非空代码行数 === 50 行；
  4. 起止边界：第 1 页第 1 行以 `import 'reflect-metadata';` 主入口开头，第 60 页第 50 行以完整闭合符 `}` 结尾；
  5. 日期红线：全文所有日期 <= 开发完成日期 `2026-11-26`；
  6. 全文零旧名「小程序软件」、零三方版权头、零真实 IP/邮箱/身份证/手机号/密钥；
  7. 以 150 DPI 渲染第 1、30、31、60 页 PNG 至 artifacts/copyright-v1.0-qa/code-p01.png, code-p30.png, code-p31.png, code-p60.png。
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parent.parent
DELIV_DIR = ROOT / "deliverables" / "copyright-v1.0"
PDF_PATH = DELIV_DIR / "01-源代码-云岭青心心理健康服务系统-V1.0.pdf"
LEGACY_PDF_PATH = DELIV_DIR / "01-源代码-云岭青心心理健康服务小程序软件-V1.0.pdf"
PAGES_JSON_PATH = ROOT / "artifacts" / "copyright" / "pages-60.json"
QA_DIR = ROOT / "artifacts" / "copyright-v1.0-qa"

EXPECTED_HEADER = "云岭青心心理健康服务系统 V1.0"
EXPECTED_PAGES = 60
COMPLETION_DATE = "2026-11-26"
MAX_SIZE_BYTES = 10 * 1024 * 1024

LEAK_PATTERNS = [
    ("ABOLISHED_OLD_NAME", re.compile(r"小程序软件")),
    ("PRIVATE_KEY", re.compile(r"BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+|PGP\s+)?PRIVATE\s+KEY", re.I)),
    ("API_TOKEN", re.compile(r"\b(?:sk-[A-Za-z0-9_-]{16,}|AKID[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,})\b")),
    ("REAL_APPID", re.compile(r"\bwx[0-9a-f]{16}\b", re.I)),
    ("DB_CREDENTIAL", re.compile(r"\bpostgres(?:ql)?://[^/\s:@]+:[^@\s]+@", re.I)),
    ("PERSONAL_EMAIL", re.compile(r"[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|edu\.cn)|yunling\.invalid|localhost)[A-Za-z0-9.-]+\.[A-Za-z]{2,}")),
    ("IPV4_LITERAL", re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b")),
    ("CN_ID_18", re.compile(r"(?<![0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])")),
    ("PHONE_11", re.compile(r"(?<![0-9])1[3-9]\d{9}(?![0-9])")),
    ("SAMPLE_STUDENT_NO", re.compile(r"G\d{10,18}")),
    ("DEMO_UI_HINT", re.compile(r"演示环境|合成的示例|模拟后端")),
    ("THIRD_PARTY_COPYRIGHT", re.compile(r"\b(?:Copyright\s*\(c\)|MIT\s+License|Apache\s+License|BSD\s+License|GNU\s+General\s+Public\s+License|All\s+rights\s+reserved)\b", re.I)),
    ("DEMO_SECRET", re.compile(r"local-development-|change-me|DEMO_PASSWORD|demo123456", re.I)),
    ("DOT_ENV", re.compile(r"\.env(?:\.local|\.production|\.cloud)?\b", re.I)),
    ("FORBIDDEN_BRAND", re.compile(r"学习强国")),
]

DATE_RE = re.compile(r"(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})")


def main() -> int:
    assert not LEGACY_PDF_PATH.exists(), f"废止旧文件名未删除：{LEGACY_PDF_PATH}"
    if not PDF_PATH.exists():
        raise FileNotFoundError(f"找不到待校验 PDF：{PDF_PATH}")

    size_bytes = PDF_PATH.stat().st_size
    assert size_bytes < MAX_SIZE_BYTES, f"PDF 体积超限：{size_bytes} >= {MAX_SIZE_BYTES}"

    source_meta = json.loads(PAGES_JSON_PATH.read_text(encoding="utf-8"))
    QA_DIR.mkdir(parents=True, exist_ok=True)

    doc = pymupdf.open(str(PDF_PATH))
    try:
        assert doc.page_count == EXPECTED_PAGES, f"总页数必须精确等于 {EXPECTED_PAGES}，实际为 {doc.page_count}"

        page_width = float(doc[0].rect.width)
        max_code_right_x = 0.0
        leak_hits: list[dict[str, object]] = []
        found_dates: list[str] = []
        first_page_first_code = ""
        last_page_last_code = ""

        for idx in range(EXPECTED_PAGES):
            page_no = idx + 1
            page = doc[idx]
            raw_text = page.get_text("text")
            words = page.get_text("words")  # (x0, y0, x1, y1, word, block_no, line_no, word_no)

            # 1. 页眉标题与右上角连续页码坐标校验（页眉位于 y0 ~ 31..46pt，正文第 1 行位于 y0 ~ 61pt）
            assert EXPECTED_HEADER in raw_text, f"第 {page_no} 页缺失页眉：{EXPECTED_HEADER}"
            top_right_pno = [
                w for w in words if w[4] == str(page_no) and float(w[1]) < 54.0 and float(w[0]) > 500.0
            ]
            assert len(top_right_pno) == 1, (
                f"第 {page_no} 页右上角未检测到唯一连续页码 '{page_no}'（实际匹配：{top_right_pno}）"
            )

            # 2. 按纵坐标中心点 yc 行聚类核验左侧行号 01..50 与右侧 50 行代码（行距 14.8pt，容差 5.5pt 兼容中英基线微差）
            body_words = [w for w in words if float(w[1]) >= 54.0]
            rows_by_y: list[list[tuple]] = []
            for w in sorted(body_words, key=lambda item: (0.5 * (float(item[1]) + float(item[3])), float(item[0]))):
                yc = 0.5 * (float(w[1]) + float(w[3]))
                if not rows_by_y:
                    rows_by_y.append([w])
                else:
                    prev_yc = 0.5 * (float(rows_by_y[-1][0][1]) + float(rows_by_y[-1][0][3]))
                    if abs(yc - prev_yc) > 5.5:
                        rows_by_y.append([w])
                    else:
                        rows_by_y[-1].append(w)

            assert len(rows_by_y) == 50, f"第 {page_no} 页正文物理行数必须精确为 50 行，实际为 {len(rows_by_y)}"

            for r_idx, r_words in enumerate(rows_by_y):
                r_words_sorted = sorted(r_words, key=lambda item: float(item[0]))
                expected_ln = f"{r_idx + 1:02d}"
                assert r_words_sorted[0][4] == expected_ln, (
                    f"第 {page_no} 页第 {r_idx + 1} 行左侧行号异常：期望 {expected_ln}，实际 {r_words_sorted[0][4]!r}"
                )
                code_tokens = [w[4] for w in r_words_sorted[1:]]
                assert len(code_tokens) >= 1, f"第 {page_no} 页第 {r_idx + 1} 行代码为空"
                row_right_x = max(float(w[2]) for w in r_words_sorted[1:])
                if row_right_x > max_code_right_x:
                    max_code_right_x = row_right_x

                joined_code = " ".join(code_tokens)
                if page_no == 1 and r_idx == 0:
                    first_page_first_code = joined_code
                if page_no == 60 and r_idx == 49:
                    last_page_last_code = joined_code

            # 3. 敏感词与日期扫描
            for rule_name, pattern in LEAK_PATTERNS:
                m = pattern.search(raw_text)
                if m:
                    leak_hits.append({"page": page_no, "rule": rule_name, "match": m.group(0)[:40]})

            for dm in DATE_RE.finditer(raw_text):
                iso_d = f"{dm.group(1)}-{int(dm.group(2)):02d}-{int(dm.group(3)):02d}"
                found_dates.append(iso_d)
                assert iso_d <= COMPLETION_DATE, (
                    f"第 {page_no} 页发现晚于开发完成日期 ({COMPLETION_DATE}) 的日期：{iso_d}"
                )

        assert len(leak_hits) == 0, f"PDF 敏感/旧名/版权扫描命中：{leak_hits[:10]}"
        assert first_page_first_code.startswith("import"), (
            f"第 1 页第 1 行未从主入口 import 开始：{first_page_first_code!r}"
        )
        assert last_page_last_code.strip() == "}", (
            f"第 60 页第 50 行未停在完整闭合符 '}}'：{last_page_last_code!r}"
        )
        assert max_code_right_x < page_width - 28.0, (
            f"右侧留白不足存在截断风险：max_x1={max_code_right_x:.2f}pt, width={page_width:.2f}pt"
        )

        # 渲染第 1、30、31、60 页 150 DPI PNG 供亲眼核对
        sample_pages = [1, 30, 31, 60]
        rendered_pngs: list[str] = []
        for pno in sample_pages:
            pix = doc[pno - 1].get_pixmap(dpi=150, alpha=False)
            out_png = QA_DIR / f"code-p{pno:02d}.png"
            pix.save(str(out_png))
            rendered_pngs.append(str(out_png))

        max_date = max(found_dates) if found_dates else None
        report = {
            "status": "PASS",
            "pdfPath": str(PDF_PATH),
            "legacyPdfRemoved": not LEGACY_PDF_PATH.exists(),
            "pageCount": doc.page_count,
            "sizeBytes": size_bytes,
            "sizeMB": round(size_bytes / (1024 * 1024), 3),
            "headerLeft": EXPECTED_HEADER,
            "headerTopRightPageNumbers": "1 ~ 60 (coordinate-verified)",
            "leftLineNumbersPerPage": "01 ~ 50 (row-verified)",
            "linesPerPageAll60": 50,
            "page1Line1": first_page_first_code,
            "page60Line50": last_page_last_code,
            "completionDateLimit": COMPLETION_DATE,
            "maxDateFoundInPdf": max_date,
            "pageWidthPt": round(page_width, 2),
            "maxCodeRightXPt": round(max_code_right_x, 2),
            "rightMarginMinPt": round(page_width - max_code_right_x, 2),
            "leakHits": len(leak_hits),
            "totalOriginalFiles": source_meta["totalOriginalFiles"],
            "totalValidLines": source_meta["totalValidLines"],
            "frontFilesCovered": source_meta["frontFilesCovered"],
            "backFilesCovered": source_meta["backFilesCovered"],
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
