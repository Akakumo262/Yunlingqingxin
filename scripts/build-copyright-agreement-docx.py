#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成并严格校验《04-合作开发协议模板.docx》（标准 OOXML Word 文档）

特点：
  1. 零第三方库依赖，直接输出符合 ECMA-376 / ISO-29500 标准的纯正 OOXML (.docx)；
  2. 预设标准 A4 纸张（210mm × 297mm，w=11906 DXA, h=16838 DXA），页边距上下 22mm、左右 25mm，
     精确控制 2 页内排版端正，可直接用 Microsoft Word / WPS Office 打开填写、打印签字上传；
  3. 显式声明 w:tblW / w:tblGrid / w:tcW 表格几何宽度、单元格内边距与宋体/微软雅黑双字体映射；
  4. 生成后自动使用 zipfile.testzip() + xml.etree.ElementTree 全量解析校验所有 XML 部件及中文字段完整性。
"""

from __future__ import annotations

import json
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parent.parent
OUT_DOCX = ROOT / "deliverables" / "copyright-v1.0" / "04-合作开发协议模板.docx"
QA_DIR = ROOT / "artifacts" / "copyright-v1.0-qa"

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def rpr_xml(
    font_cn: str = "宋体",
    font_en: str = "Times New Roman",
    size_half_pt: int = 21,  # 五号 10.5pt = 21
    bold: bool = False,
    color: str = "111827",
) -> str:
    b_tag = "<w:b/><w:bCs/>" if bold else ""
    return (
        f"<w:rPr>"
        f'<w:rFonts w:ascii="{escape(font_en)}" w:hAnsi="{escape(font_en)}" '
        f'w:eastAsia="{escape(font_cn)}" w:cs="{escape(font_en)}"/>'
        f"{b_tag}"
        f'<w:color w:val="{color}"/>'
        f'<w:sz w:val="{size_half_pt}"/><w:szCs w:val="{size_half_pt}"/>'
        f"</w:rPr>"
    )


def run_xml(
    text: str,
    font_cn: str = "宋体",
    font_en: str = "Times New Roman",
    size_half_pt: int = 21,
    bold: bool = False,
    color: str = "111827",
) -> str:
    return f"<w:r>{rpr_xml(font_cn, font_en, size_half_pt, bold, color)}<w:t xml:space=\"preserve\">{escape(text)}</w:t></w:r>"


def para_xml(
    runs: list[str],
    align: str = "both",
    before_dxa: int = 60,
    after_dxa: int = 60,
    line_dxa: int = 340,
    first_line_dxa: int = 0,
    keep_next: bool = False,
    bottom_border: bool = False,
) -> str:
    ind = f'<w:ind w:firstLine="{first_line_dxa}"/>' if first_line_dxa > 0 else ""
    kn = "<w:keepNext/>" if keep_next else ""
    bdr = (
        '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="94A3B8"/></w:pBdr>'
        if bottom_border
        else ""
    )
    return (
        f"<w:p>"
        f"<w:pPr>"
        f"{kn}{bdr}"
        f'<w:spacing w:before="{before_dxa}" w:after="{after_dxa}" w:line="{line_dxa}" w:lineRule="auto"/>'
        f"{ind}"
        f'<w:jc w:val="{align}"/>'
        f"</w:pPr>"
        f"{''.join(runs)}"
        f"</w:p>"
    )


def heading_xml(title: str) -> str:
    return para_xml(
        [run_xml(title, font_cn="微软雅黑", font_en="Segoe UI", size_half_pt=23, bold=True, color="0F172A")],
        align="left",
        before_dxa=160,
        after_dxa=70,
        line_dxa=320,
        keep_next=True,
    )


def body_para(text: str, indent: bool = True) -> str:
    return para_xml(
        [run_xml(text, font_cn="宋体", font_en="Times New Roman", size_half_pt=21)],
        align="both",
        before_dxa=40,
        after_dxa=50,
        line_dxa=340,
        first_line_dxa=420 if indent else 0,
    )


def table_xml(col_widths: list[int], rows: list[list[tuple[str, bool, str]]], header_fill: str = "F1F5F9") -> str:
    total_w = sum(col_widths)
    grid_cols = "".join(f'<w:gridCol w:w="{w}"/>' for w in col_widths)
    tr_list: list[str] = []
    for r_idx, row in enumerate(rows):
        tc_list: list[str] = []
        is_hdr = r_idx == 0
        for c_idx, (cell_text, is_bold, align) in enumerate(row):
            cw = col_widths[c_idx]
            shd = f'<w:shd w:val="clear" w:color="auto" w:fill="{header_fill}"/>' if is_hdr else ""
            font_cn = "微软雅黑" if is_hdr else "宋体"
            p = para_xml(
                [run_xml(cell_text, font_cn=font_cn, size_half_pt=20, bold=is_bold)],
                align=align,
                before_dxa=40,
                after_dxa=40,
                line_dxa=300,
            )
            tc_list.append(
                f"<w:tc>"
                f"<w:tcPr>"
                f'<w:tcW w:w="{cw}" w:type="dxa"/>'
                f"{shd}"
                f'<w:vAlign w:val="center"/>'
                f"</w:tcPr>"
                f"{p}"
                f"</w:tc>"
            )
        tr_hdr = "<w:tblHeader/>" if is_hdr else ""
        tr_list.append(f"<w:tr><w:trPr>{tr_hdr}<w:cantSplit/></w:trPr>{''.join(tc_list)}</w:tr>")

    return (
        f"<w:tbl>"
        f"<w:tblPr>"
        f'<w:tblW w:w="{total_w}" w:type="dxa"/>'
        f'<w:jc w:val="center"/>'
        f"<w:tblBorders>"
        f'<w:top w:val="single" w:sz="6" w:space="0" w:color="64748B"/>'
        f'<w:left w:val="single" w:sz="6" w:space="0" w:color="64748B"/>'
        f'<w:bottom w:val="single" w:sz="6" w:space="0" w:color="64748B"/>'
        f'<w:right w:val="single" w:sz="6" w:space="0" w:color="64748B"/>'
        f'<w:insideH w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>'
        f'<w:insideV w:val="single" w:sz="4" w:space="0" w:color="94A3B8"/>'
        f"</w:tblBorders>"
        f"<w:tblCellMar>"
        f'<w:top w:w="80" w:type="dxa"/>'
        f'<w:left w:w="120" w:type="dxa"/>'
        f'<w:bottom w:w="80" w:type="dxa"/>'
        f'<w:right w:w="120" w:type="dxa"/>'
        f"</w:tblCellMar>"
        f"</w:tblPr>"
        f"<w:tblGrid>{grid_cols}</w:tblGrid>"
        f"{''.join(tr_list)}"
        f"</w:tbl>"
    )


def build_document_xml() -> str:
    # A4 width 11906 DXA - left 1418 - right 1418 = 9070 DXA usable width
    blocks: list[str] = []

    # 标题区
    blocks.append(
        para_xml(
            [run_xml("计算机软件合作开发与著作权归属协议", font_cn="微软雅黑", font_en="Segoe UI", size_half_pt=32, bold=True, color="0F172A")],
            align="center",
            before_dxa=40,
            after_dxa=80,
            line_dxa=380,
            keep_next=True,
        )
    )
    blocks.append(
        para_xml(
            [
                run_xml(
                    "（适用于《云岭青心心理健康服务小程序软件》V1.0 计算机软件著作权合作开发登记）",
                    font_cn="微软雅黑",
                    font_en="Segoe UI",
                    size_half_pt=19,
                    color="475569",
                )
            ],
            align="center",
            before_dxa=0,
            after_dxa=140,
            line_dxa=280,
            bottom_border=True,
        )
    )

    # 合作各方信息表（总宽 9070 DXA）
    party_rows = [
        [("合作方身份", True, "center"), ("姓名 / 单位名称", True, "center"), ("身份证号 / 统一社会信用代码", True, "center"), ("联系地址与电话", True, "center")],
        [
            ("甲方（合作方一）", True, "center"),
            ("[填写合作方一姓名]", False, "center"),
            ("[填写身份证号码]", False, "center"),
            ("地址：[填写联系地址]  电话：[填写联系电话]", False, "left"),
        ],
        [
            ("乙方（合作方二）", True, "center"),
            ("[填写合作方二姓名]", False, "center"),
            ("[填写身份证号码]", False, "center"),
            ("地址：[填写联系地址]  电话：[填写联系电话]", False, "left"),
        ],
    ]
    blocks.append(table_xml([1650, 1820, 2500, 3100], party_rows))
    blocks.append(
        para_xml(
            [run_xml("注：如合作开发人超过 2 人，可按上表格式顺延增列丙方、丁方信息并在文末共同签署；若为 1 人独立开发则无需提交本协议。", size_half_pt=18, color="475569")],
            align="left",
            before_dxa=60,
            after_dxa=80,
            line_dxa=280,
        )
    )

    blocks.append(
        body_para(
            "甲、乙双方（以下合称“合作各方”）本着平等自愿、诚实信用的原则，依据《中华人民共和国民法典》《中华人民共和国著作权法》及《计算机软件保护条例》等相关法律法规，就共同合作研发计算机软件及明确软件著作权归属事宜达成如下协议，以资共同遵守："
        )
    )

    blocks.append(heading_xml("第一条  合作开发软件名称与项目概况"))
    blocks.append(
        body_para(
            "1. 软件全称：云岭青心心理健康服务小程序软件；软件简称：云岭青心；版本号：V1.0。"
        )
    )
    blocks.append(
        body_para(
            "2. 软件功能与架构概述：本软件系面向中小学师生、家长及教育管理与社会协同人员的心理健康成长支持与家校社协同软件系统，由微信小程序端（学生端与家长端）、Web 辅导员/教师与管理工作台以及 Node.js/PostgreSQL 后端业务服务共同组成。"
        )
    )

    blocks.append(heading_xml("第二条  研发分工与开发完成时间"))
    blocks.append(
        body_para(
            "1. 甲方主要承担：[填写甲方分工，如：系统总体架构设计、共享契约定义、后端核心业务服务与数据库行级安全模块研发及联调测试]。"
        )
    )
    blocks.append(
        body_para(
            "2. 乙方主要承担：[填写乙方分工，如：微信小程序学生端与家长端界面研发、Web 教师与管理工作台组件实现及技术文档整理]。"
        )
    )
    blocks.append(
        body_para(
            "3. 开发完成日期：合作各方确认《云岭青心心理健康服务小程序软件》V1.0 于 [填写年份，如 2026] 年 [填写月份，如 11] 月 [填写日期，如 25] 日全部研发与测试完成（须与版权中心网报申请表“开发完成日期”保持一致）。"
        )
    )

    blocks.append(heading_xml("第三条  软件著作权归属与行使规则"))
    blocks.append(
        body_para(
            "1. 共有权属确认：合作各方一致同意，《云岭青心心理健康服务小程序软件》V1.0 的源程序、目标程序、数据库结构及全部配套文档的计算机软件著作权由合作各方共同享有，权利取得方式为原始取得，权利范围为全部权利（含发表权、署名权、修改权、复制权、发行权、出租权、信息网络传播权、翻译权及应当由软件著作权人享有的其他权利）。"
        )
    )
    blocks.append(
        body_para(
            "2. 权益比例约定：合作各方约定按以下方式共有（填写时保留适用项）：甲方享有 [填写权属比例%]、乙方享有 [填写权属比例%]（合计 100%）；或约定由合作各方共同共有、不作份额分割，署名顺序依次为：[填写甲方姓名]、[填写乙方姓名]。"
        )
    )
    blocks.append(
        body_para(
            "3. 权利行使：本软件用于教学科研展示、校园公益应用及版本迭代升级时由合作各方协商一致行使；未经全体共有著作权人书面同意，任何一方不得擅自将本软件独占许可或转让给第三方。"
        )
    )

    blocks.append(heading_xml("第四条  著作权登记办理与费用承担"))
    blocks.append(
        body_para(
            "合作各方一致同意向中国版权保护中心共同申请办理《云岭青心心理健康服务小程序软件》V1.0 计算机软件著作权登记，并委托 [填写经办合作方姓名] 负责在线填报、材料上传及电子证书领取，其余合作方积极配合完成实名认证与签章确认。软件著作权登记官方受理费为 0 元；如产生打印或邮寄等必要工本费，由 [填写费用承担方式，如：合作各方平均分担]。"
        )
    )

    blocks.append(heading_xml("第五条  原创性承诺、违约责任与争议解决"))
    blocks.append(
        body_para(
            "1. 合作各方均保证各自编写的代码与文档系独立原创，不侵犯任何第三方知识产权或合法权益，且不含任何真实学生个人隐私或敏感密钥。如因一方违约导致第三方索赔，由违约方独立承担责任并赔偿守约方损失。"
        )
    )
    blocks.append(
        body_para(
            "2. 因履行本协议产生的争议，由合作各方友好协商解决；协商不成的，任何一方均可向甲方住所地有管辖权的人民法院提起诉讼。"
        )
    )

    blocks.append(heading_xml("第六条  协议生效与份数"))
    blocks.append(
        body_para(
            "本协议自全体合作开发人亲笔签字（或盖章）之日起生效（签署日期应早于或等于本软件开发完成日期）。本协议一式 [填写份数，如：叁] 份，合作各方各执壹份，提交中国版权保护中心软件著作权登记备案壹份，具有同等法律效力。"
        )
    )

    blocks.append(
        para_xml(
            [run_xml("全体合作开发人签署栏（请使用黑色签字笔正楷亲笔签名）", font_cn="微软雅黑", size_half_pt=21, bold=True)],
            align="left",
            before_dxa=160,
            after_dxa=80,
            line_dxa=300,
            keep_next=True,
        )
    )

    sign_rows = [
        [("合作方身份", True, "center"), ("亲笔签名（单位加盖公章）", True, "center"), ("签署日期", True, "center")],
        [
            ("甲方（合作方一）", True, "center"),
            ("签名：__________________________", False, "left"),
            ("[填写年] 年 [填写月] 月 [填写日] 日", False, "center"),
        ],
        [
            ("乙方（合作方二）", True, "center"),
            ("签名：__________________________", False, "left"),
            ("[填写年] 年 [填写月] 月 [填写日] 日", False, "center"),
        ],
    ]
    blocks.append(table_xml([2070, 4200, 2800], sign_rows))

    sect_pr = (
        "<w:sectPr>"
        '<w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1247" w:right="1418" w:bottom="1247" w:left="1418" w:header="720" w:footer="720" w:gutter="0"/>'
        '<w:docGrid w:type="lines" w:linePitch="312"/>'
        "</w:sectPr>"
    )

    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:document xmlns:w="{W_NS}" xmlns:r="{R_NS}">'
        f"<w:body>{''.join(blocks)}{sect_pr}</w:body>"
        "</w:document>"
    )


CONTENT_TYPES_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
  <Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>
"""

ROOT_RELS_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>
"""

DOC_RELS_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable" Target="fontTable.xml"/>
</Relationships>
"""

STYLES_XML = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="{W_NS}">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/>
        <w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/>
        <w:sz w:val="21"/>
        <w:szCs w:val="21"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="60" w:line="340" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:qFormat/>
  </w:style>
</w:styles>
"""

SETTINGS_XML = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="{W_NS}">
  <w:zoom w:percent="100"/>
  <w:characterSpacingControl w:val="compressPunctuation"/>
  <w:compat>
    <w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/>
  </w:compat>
</w:settings>
"""

FONT_TABLE_XML = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:fonts xmlns:w="{W_NS}">
  <w:font w:name="宋体"><w:altName w:val="SimSun"/></w:font>
  <w:font w:name="微软雅黑"><w:altName w:val="Microsoft YaHei"/></w:font>
  <w:font w:name="Times New Roman"/>
  <w:font w:name="Segoe UI"/>
</w:fonts>
"""

APP_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>Yunling Copyright Package Builder</Application>
  <AppVersion>1.0000</AppVersion>
</Properties>
"""


def build_core_xml() -> str:
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties
  xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:dcterms="http://purl.org/dc/terms/"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>计算机软件合作开发与著作权归属协议（云岭青心心理健康服务小程序软件 V1.0）</dc:title>
  <dc:creator>[填写著作权人姓名]</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">{now_iso}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">{now_iso}</dcterms:modified>
</cp:coreProperties>
"""


def verify_ooxml(docx_path: Path) -> dict[str, object]:
    assert docx_path.exists(), f"DOCX 未生成：{docx_path}"
    size_bytes = docx_path.stat().st_size
    assert size_bytes > 2048, f"DOCX 体积过小异常：{size_bytes}"

    required_members = {
        "[Content_Types].xml",
        "_rels/.rels",
        "docProps/core.xml",
        "docProps/app.xml",
        "word/document.xml",
        "word/styles.xml",
        "word/settings.xml",
        "word/fontTable.xml",
        "word/_rels/document.xml.rels",
    }

    with zipfile.ZipFile(docx_path, "r") as zf:
        bad = zf.testzip()
        assert bad is None, f"ZIP 损坏条目：{bad}"
        names = set(zf.namelist())
        missing = required_members - names
        assert not missing, f"缺失必需 OOXML 部件：{missing}"

        for name in names:
            if name.endswith(".xml") or name.endswith(".rels"):
                raw = zf.read(name)
                ET.fromstring(raw)  # 确保严格合法 XML

        doc_root = ET.fromstring(zf.read("word/document.xml"))
        all_text = "".join(el.text or "" for el in doc_root.iter(f"{{{W_NS}}}t"))
        required_phrases = [
            "计算机软件合作开发与著作权归属协议",
            "云岭青心心理健康服务小程序软件",
            "V1.0",
            "[填写合作方一姓名]",
            "[填写合作方二姓名]",
            "[填写身份证号码]",
            "[填写权属比例%]",
            "中国版权保护中心",
            "原始取得",
            "全部权利",
        ]
        for phrase in required_phrases:
            assert phrase in all_text, f"DOCX 正文缺失关键条款字段：{phrase}"

    return {
        "status": "PASS",
        "docxPath": str(docx_path),
        "sizeBytes": size_bytes,
        "partsCount": len(names),
        "textCharCount": len(all_text),
    }


def main() -> int:
    OUT_DOCX.parent.mkdir(parents=True, exist_ok=True)
    QA_DIR.mkdir(parents=True, exist_ok=True)

    parts = {
        "[Content_Types].xml": CONTENT_TYPES_XML.strip(),
        "_rels/.rels": ROOT_RELS_XML.strip(),
        "docProps/core.xml": build_core_xml().strip(),
        "docProps/app.xml": APP_XML.strip(),
        "word/document.xml": build_document_xml(),
        "word/styles.xml": STYLES_XML.strip(),
        "word/settings.xml": SETTINGS_XML.strip(),
        "word/fontTable.xml": FONT_TABLE_XML.strip(),
        "word/_rels/document.xml.rels": DOC_RELS_XML.strip(),
    }

    with zipfile.ZipFile(OUT_DOCX, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, xml_text in parts.items():
            zf.writestr(arcname, xml_text.encode("utf-8"))

    report = verify_ooxml(OUT_DOCX)
    (QA_DIR / "agreement-docx-qa.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
