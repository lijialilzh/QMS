#!/usr/bin/env python
# encoding: utf-8

# 按模板章节标题，把 Word 正文、表格、图片写入章节树。

import base64
import logging
import re

from docx.table import Table as DocxTable
from docx.text.paragraph import Paragraph

logger = logging.getLogger(__name__)

_SKIP_TITLES = {"目录", "产品信息"}


def normalize_section_title(value):
    txt = re.sub(r"\s+", "", str(value or "").strip())
    txt = re.sub(r"^[0-9０-９]+(?:[.．][0-9０-９]+)*(?:[、.．\s]+|(?=[\u4e00-\u9fffA-Za-z]))", "", txt)
    return txt


def _looks_like_toc_line(raw):
    text = str(raw or "").strip()
    return bool(re.search(r"[\t\.·…]+\s*\d+\s*$", text) or re.search(r"\s+\d+\s*$", text))


def _iter_docx_blocks(docx):
    for child in docx.element.body.iterchildren():
        tag = str(child.tag).lower()
        if tag.endswith("}p"):
            yield Paragraph(child, docx._body)
        elif tag.endswith("}tbl"):
            yield DocxTable(child, docx._body)


def _paragraph_images(para):
    urls = []
    used = set()
    mime_map = {
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
        "gif": "image/gif", "bmp": "image/bmp", "webp": "image/webp",
    }
    for blip in para._element.xpath(".//*[local-name()='blip']"):
        rid = blip.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed")
        if not rid or rid in used:
            continue
        used.add(rid)
        try:
            rel = para.part.rels[rid]
            target = getattr(rel, "target_ref", "")
            ext = target.rsplit(".", 1)[-1].lower() if "." in target else "png"
            mime = mime_map.get(ext, "image/png")
            b64 = base64.b64encode(rel.target_part.blob).decode("ascii")
            urls.append(f"data:{mime};base64,{b64}")
        except Exception:
            logger.exception("解析 Word 图片失败")
    return urls


def _parse_table(table):
    rows = []
    for row in table.rows:
        values = []
        prev_tc = None
        for cell in row.cells:
            tc = cell._tc
            if prev_tc is not None and tc is prev_tc:
                values.append("")
            else:
                values.append(re.sub(r"\s+", " ", (cell.text or "").strip()))
            prev_tc = tc
        if any(values):
            rows.append(values)
    return rows


def _heading_style(para):
    try:
        name = str(para.style.name or "")
    except Exception:
        return False
    return name.lower().startswith("heading") or name.startswith("标题")


def fill_sections_from_docx(content, docx):
    sections = (content or {}).get("sections") or []
    ordered = []

    def walk(items):
        for section in items or []:
            if isinstance(section, dict):
                ordered.append(section)
                walk(section.get("children") or [])

    walk(sections)
    keyed = [(normalize_section_title(section.get("title")), section) for section in ordered]
    cover = next((section for section in ordered if section.get("ref_type") == "cover"), None)
    current = cover
    cursor = 0
    cleared = set()
    in_toc = False
    skip_unknown = False

    def clear_once(section):
        sid = id(section)
        if sid in cleared:
            return
        cleared.add(sid)
        section["body"] = ""
        section["tables"] = []
        section["images"] = []

    def match_title(raw):
        key = normalize_section_title(raw)
        if not key or key in _SKIP_TITLES:
            return None
        idx = next((i for i in range(cursor, len(keyed)) if keyed[i][0] == key), None)
        if idx is None:
            idx = next((i for i in range(0, len(keyed)) if keyed[i][0] == key), None)
        if idx is None:
            return None
        return idx

    for block in _iter_docx_blocks(docx):
        if isinstance(block, Paragraph):
            raw = (block.text or "").strip()
            txt = re.sub(r"\s+", " ", raw)
            images = _paragraph_images(block)
            key = normalize_section_title(txt)
            if key == "目录":
                in_toc = True
                continue
            if in_toc:
                if _heading_style(block) or (key and not _looks_like_toc_line(raw) and match_title(txt) is not None):
                    in_toc = False
                else:
                    continue
            if key in _SKIP_TITLES:
                skip_unknown = True
                continue
            hit = match_title(txt) if txt else None
            if hit is not None:
                skip_unknown = False
                current = keyed[hit][1]
                cursor = hit + 1
                clear_once(current)
            elif skip_unknown:
                continue
            elif txt and current is not None:
                clear_once(current)
                body = str(current.get("body") or "").strip()
                current["body"] = f"{body}\n{txt}".strip() if body else txt
            if images and current is not None and not skip_unknown:
                clear_once(current)
                current.setdefault("images", []).extend(images)
        elif isinstance(block, DocxTable) and current is not None and not skip_unknown and not in_toc:
            rows = _parse_table(block)
            if not rows:
                continue
            clear_once(current)
            current.setdefault("tables", []).append(rows)
    return content
