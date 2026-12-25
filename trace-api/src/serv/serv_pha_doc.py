#!/usr/bin/env python
# encoding: utf-8

# 初步危害分析清单服务层。整份文档以 content(JSON) 存储；导出复用 docx_util.fonted_txt 生成 Word。
# 自动获取：
#   1) 全文产品名称（模板内置基准名 BASE_NAME，按所选产品名称全文替换）。
#   2) A.2/A.3/A.4(CFMEA/DFMEA/PFMEA) 表按「危害编号」从产品HAZ管理回填
#      潜在故障模式←来源，故障的潜在原因←HAZ事件序列，失效的潜在影响←伤害，分类←分类。
#   3) 封面/修订记录日期按产品时间逻辑线更新。

import base64
import copy
import json
import logging
import os
import re
from io import BytesIO
from typing import List
from sqlalchemy import delete, func, select

from docx import Document
from docx.shared import Inches, Pt
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT

from ..model.product import Product
from ..model.prod_dhf import ProdDhf
from ..model.haz import Haz
from ..model.prod_haz import ProdHaz
from ..model.pha_doc import PhaDoc
from ..model.project_timeline import ProjectTimelineRow, ProjectTimelineCell
from ..obj import Page, Resp
from ..obj.tobj_role import Roles
from ..obj.vobj_user import UserObj
from ..obj.tobj_pha_doc import PhaDocForm
from ..obj.vobj_pha_doc import PhaDocObj
from ..utils.i18n import ts
from ..utils.sql_ctx import db
from . import msg_err_db
from .serv_utils import new_version, sync_file_no_version
from .serv_utils import docx_util
from .serv_utils.doc_blocks import emit_free_body, has_free_body_markers, write_body_image
from . import serv_review_util
from .serv_product import product_scope_filter

logger = logging.getLogger(__name__)

# 本文档名（用于从产品 DHF 匹配文件编号）
DOC_NAME = "初步危害分析清单"
# 模板内置的基准产品名称，导出/编辑时按所选产品名称全文替换
BASE_NAME = "肿瘤CT图像随访与评估软件"
# 封面/修订日期从时间逻辑线匹配的关键字。不用「风险管理」，避免命中风险管理报告/计划。
DATE_KEYWORDS = ["初步危害分析", "危害分析"]
# 评审时间从时间线匹配的关键字（需同时命中「评审」）
REVIEW_DATE_KEYWORDS = ["初步危害分析", "危害分析"]

# 「评审记录」章节模板（内容模板化，评审时间从时间线自动获取）
REVIEW_CONCLUSION = (
    "评审结论：\n通过，已经按照ISO14971、GB/T 42062的附录识别了产品的安全特性，"
    "已知或可预见的危险（源）已识别，网络安全初步危害已识别，初步危害分析表可追溯，"
    "产品的初步危害分析活动已完成。"
)
REVIEW_ITEMS = [
    "是否按照ISO14971、GB/T 42062的附录识别了产品的安全特性",
    "已知或可预见的危险（源）是否识别？",
    "软件功能初步危害是否识别？",
    "模型相关初步危害是否识别？",
    "数据标注初步危害是否识别？",
    "网络安全初步危害是否识别？",
    "初步危害分析表是否可追溯？",
]
REVIEW_PERSONS = [
    ["研发总监", "沈宏", "", "产品部经理", "夏晨", ""],
    ["开发负责人", "宁随军", "", "测试负责人", "王小敏", ""],
    ["RA", "张淑芳", "", "QA", "林金贵", ""],
    ["临床人员", "齐济", "", "产品经理", "杨静", ""],
    ["其他参评人员", "", "", "", "", ""],
    ["批准人员签字/日期", "", "", "", "", ""],
]


def _ensure_review_once(content, prod_id, version=None):
    """没有评审记录时按模板生成。已有章节保留用户改过的单元格，不再整章覆盖。"""
    sections = (content or {}).get("sections")
    if not isinstance(sections, list):
        return content
    if any(isinstance(s, dict) and (s.get("ref_type") == "review" or str(s.get("title") or "").strip() == "评审记录") for s in sections):
        return content
    return serv_review_util.ensure_review(
        content, "pha",
        serv_review_util.review_date(prod_id, serv_review_util.REVIEW_DEFS["pha"]["name_keywords"], version=version) if prod_id else "",
        prod_id,
    )


def _keep_review_last(content):
    """正文顶级章节排在评审记录前面。评审记录保持目录最后一项。"""
    sections = (content or {}).get("sections")
    if not isinstance(sections, list):
        return content
    idx = next((
        i for i, s in enumerate(sections)
        if isinstance(s, dict) and (s.get("ref_type") == "review" or str(s.get("title") or "").strip() == "评审记录")
    ), None)
    if idx is None or idx == len(sections) - 1:
        return content
    sections.append(sections.pop(idx))
    return content


def _build_review_section(review_date=""):
    content_tbl = [["评审内容", "评审项", "评审结论"]]
    for q in REVIEW_ITEMS:
        content_tbl.append(["初步危害分析清单", q, "☑通过 □存在问题"])
    content_tbl.append([REVIEW_CONCLUSION, REVIEW_CONCLUSION, REVIEW_CONCLUSION])
    person_tbl = [
        ["参评人员签字"] * 6,
        [f"评审时间：{review_date}"] * 6,
        ["人员角色", "姓名", "签字", "人员角色", "姓名", "签字"],
    ] + [list(r) for r in REVIEW_PERSONS]
    return {
        "title": "评审记录",
        "ref_type": "review",
        "body": "",
        "tables": [content_tbl, person_tbl],
        "children": [],
    }

_TEMPLATE_PATH = os.path.join(os.path.dirname(__file__), "pha_template.json")


def _load_default():
    try:
        with open(_TEMPLATE_PATH, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        logger.exception("load pha_template.json failed")
        return {"sections": []}


DEFAULT_PHA_CONTENT = _load_default()


class Server(object):

    def __normalize_node(self, node):
        if not isinstance(node, dict):
            return {"title": str(node or ""), "body": "", "tables": [], "children": []}
        result = dict(node)
        result["title"] = str(result.get("title") or "")
        result["body"] = str(result.get("body") or "")
        tables = result.get("tables")
        if not isinstance(tables, list):
            tables = []
        norm_tables = []
        for table in tables:
            if isinstance(table, list):
                norm_tables.append([[str(c) if c is not None else "" for c in (row or [])] for row in table if isinstance(row, list)])
        result["tables"] = norm_tables
        children = result.get("children")
        result["children"] = [self.__normalize_node(c) for c in children] if isinstance(children, list) else []
        return result

    def __normalize_content(self, content):
        if not isinstance(content, dict) or not isinstance(content.get("sections"), list):
            return copy.deepcopy(DEFAULT_PHA_CONTENT)
        return {"sections": [self.__normalize_node(s) for s in content["sections"]]}

    @staticmethod
    def __strip_num(title):
        return re.sub(r"^\s*\d+(?:\.\d+)*[\.、\s]*", "", str(title or "")).strip()

    # ---------------- 自动获取 ----------------
    def __collect_autofill(self, prod_id, product, doc_version):
        name = (getattr(product, "name", "") or "").strip()

        def to_int(v):
            digits = re.sub(r"[^\d]", "", str(v or ""))
            return int(digits) if digits else None

        # 时间逻辑线日期
        tl_rows = db.session.execute(
            select(ProjectTimelineRow).where(ProjectTimelineRow.prod_id == prod_id)
        ).scalars().all()
        cell_map = {}
        if tl_rows:
            for c in db.session.execute(
                select(ProjectTimelineCell).where(ProjectTimelineCell.row_id.in_([r.id for r in tl_rows]))
            ).scalars().all():
                cell_map.setdefault(c.row_id, []).append(c.output_result or "")
        date_rows = [r for r in tl_rows if (r.row_type or "date") == "date" and to_int(r.year) and to_int(r.month)]

        def date_key(r):
            return to_int(r.year) * 10000 + to_int(r.month) * 100 + (to_int(r.day) or 0)

        def hits(r, keywords):
            return any(any(k in str(v or "") for k in keywords) for v in cell_map.get(r.id, []))

        def latest_date(keywords):
            rows = [r for r in date_rows if hits(r, keywords)]
            reviewed = [r for r in rows if hits(r, ["评审"])]
            if reviewed:
                rows = reviewed
            if not rows:
                return ""
            r = max(rows, key=date_key)
            return f"{to_int(r.year)}年{to_int(r.month)}月{to_int(r.day)}日"

        cover_date = latest_date(DATE_KEYWORDS)

        # 产品HAZ管理：code -> 内容
        haz_map = {}
        rows = db.session.execute(
            select(ProdHaz, Haz).outerjoin(Haz, ProdHaz.haz_id == Haz.id).where(ProdHaz.prod_id == prod_id)
        ).all()
        for ph, hz in rows:
            if not hz or not hz.code:
                continue
            code = str(hz.code).strip().upper()
            haz_map[code] = {
                "source": (hz.source or "").strip(),
                "event": (hz.event or "").strip(),
                "situation": ((ph.situation if ph else None) or hz.situation or "").strip(),
                "damage": ((ph.damage if ph else None) or hz.damage or "").strip(),
                "category": (hz.category or "").strip(),
            }

        return {
            "name": name,
            "prod_id": prod_id,
            "cover_date": cover_date,
            "version": doc_version,
            "haz_map": haz_map,
        }

    @staticmethod
    def __replace_name(node, old, new):
        if not old or not new or old == new:
            return
        node["title"] = str(node.get("title") or "").replace(old, new)
        node["body"] = str(node.get("body") or "").replace(old, new)
        for tbl in (node.get("tables") or []):
            for row in tbl:
                if not isinstance(row, list):
                    continue
                for i in range(len(row)):
                    if isinstance(row[i], str):
                        row[i] = row[i].replace(old, new)
        for ch in (node.get("children") or []):
            Server.__replace_name(ch, old, new)

    @staticmethod
    def __fill_fmea(tbl, haz_map):
        if not isinstance(tbl, list) or not tbl:
            return
        # 定位表头行（含「危害编号」与「潜在故障模式」）
        hidx = -1
        for i, row in enumerate(tbl):
            if isinstance(row, list) and any("危害编号" in str(c) for c in row) and any("潜在故障模式" in str(c) for c in row):
                hidx = i
                break
        if hidx < 0:
            return
        header = tbl[hidx]

        def col_of(keyword):
            for ci, c in enumerate(header):
                if keyword in str(c):
                    return ci
            return None

        code_idx = col_of("危害编号")
        process_idx = col_of("过程")
        mode_idx = col_of("潜在故障模式")
        cause_idx = col_of("故障的潜在原因")
        damage_idx = col_of("失效的潜在影响")
        category_idx = col_of("分类")
        if code_idx is None or not haz_map:
            return
        process_by_code = {}
        for row in tbl[hidx + 1:]:
            if not isinstance(row, list) or code_idx >= len(row):
                continue
            m = re.search(r"HAZ\d+", str(row[code_idx]).upper())
            if not m or m.group(0) in process_by_code:
                continue
            process_by_code[m.group(0)] = str(row[process_idx] or "") if process_idx is not None and process_idx < len(row) else ""
        codes = sorted((code for code in process_by_code if code in haz_map), key=lambda code: int(re.sub(r"\D", "", code) or 0))
        blank = [""] * len(header)
        data = []
        for code in codes:
            info = haz_map.get(code) or {}
            row = list(blank)
            if process_idx is not None and process_idx < len(row):
                row[process_idx] = process_by_code.get(code) or ""
            if mode_idx is not None and mode_idx < len(row):
                row[mode_idx] = info.get("source") or ""
            if cause_idx is not None and cause_idx < len(row):
                row[cause_idx] = info.get("event") or ""
            if damage_idx is not None and damage_idx < len(row):
                row[damage_idx] = info.get("damage") or ""
            if category_idx is not None and category_idx < len(row):
                row[category_idx] = info.get("category") or ""
            row[code_idx] = code
            data.append(row)
        del tbl[hidx + 1:]
        tbl.extend(data)

    def __fill_node(self, node, info):
        ref = node.get("ref_type")
        title = self.__strip_num(node.get("title"))
        if ref == "cover" or title == DOC_NAME:
            for tbl in (node.get("tables") or []):
                for row in tbl:
                    if not isinstance(row, list):
                        continue
                    if row and str(row[0]).strip() == "生效日期":
                        # 生效日期与编制/审核/批准日期统一为时间线同一天，打开/导出即覆盖
                        if len(row) >= 2:
                            row[1] = info["cover_date"]
                        continue
                    for ci in range(len(row)):
                        if re.sub(r"\s+", "", str(row[ci] or "")) == "日期" and ci + 1 < len(row):
                            row[ci + 1] = info["cover_date"]
        if ref == "revision" or title == "文件修订记录":
            tables = node.get("tables") or []
            if tables and isinstance(tables[0], list):
                t = tables[0]
                cols = len(t[0]) if t and t[0] else 5
                while len(t) < 2:
                    t.append([""] * cols)
                row = t[1]
                while len(row) < 5:
                    row.append("")
                if not serv_review_util.fill_list_revision_dates(
                    t, info.get("prod_id"), serv_review_util.COVER_KEYWORDS.get("pha") or [], cn_date=True,
                ):
                    row[0] = info["cover_date"] or ""
                # 修订记录版本号仅填空，不随文档升版覆盖
                if info["version"] and not str(row[1] or "").strip():
                    row[1] = info["version"]
                if not str(row[2] or "").strip():
                    row[2] = "首次发布"
                # 修订人=编制人（产品经理），批准人=产品负责人。只写姓名，不放签名图。
                names = serv_review_util.cover_signer_names(info.get("prod_id"), "pha") if info.get("prod_id") else {}
                row[3] = names.get("编制人") or ""
                row[4] = names.get("批准人") or ""
        if ref == "pha_fmea" or any(k in title for k in ("CFMEA", "DFMEA", "PFMEA")):
            for tbl in (node.get("tables") or []):
                self.__fill_fmea(tbl, info["haz_map"])
        for child in (node.get("children") or []):
            self.__fill_node(child, info)

    def __autofill_for_export(self, content, obj: PhaDocObj):
        from .serv_archive import archive_active
        if archive_active():
            return content
        sections = (content or {}).get("sections") or []
        if not obj.product_id:
            return content
        product = db.session.execute(select(Product).where(Product.id == obj.product_id)).scalars().first()
        info = self.__collect_autofill(obj.product_id, product, obj.version)
        for node in sections:
            self.__replace_name(node, BASE_NAME, info["name"])
            self.__fill_node(node, info)
        _ensure_review_once(content, obj.product_id, obj.version)
        serv_review_util.fill_cover_signers(content, serv_review_util.cover_signers(obj.product_id, "pha"))
        _keep_review_last(content)
        return content

    def __dhf_file_no(self, prod_id):
        row = db.session.execute(
            select(ProdDhf).where(ProdDhf.prod_id == prod_id, ProdDhf.name.like(f"%{DOC_NAME}%"))
        ).scalars().first()
        return (row.code or "").strip() if row and row.code else ""

    # ---------------- 评审记录：评审时间从时间线获取（文档名 + 评审） ----------------
    def __review_date(self, prod_id):
        if not prod_id:
            return ""

        def to_int(v):
            digits = re.sub(r"[^\d]", "", str(v or ""))
            return int(digits) if digits else None

        tl_rows = db.session.execute(
            select(ProjectTimelineRow).where(ProjectTimelineRow.prod_id == prod_id)
        ).scalars().all()
        if not tl_rows:
            return ""
        cell_map = {}
        for c in db.session.execute(
            select(ProjectTimelineCell).where(ProjectTimelineCell.row_id.in_([r.id for r in tl_rows]))
        ).scalars().all():
            cell_map.setdefault(c.row_id, []).append(c.output_result or "")
        date_rows = [r for r in tl_rows if (r.row_type or "date") == "date" and to_int(r.year) and to_int(r.month)]

        def date_key(r):
            return to_int(r.year) * 10000 + to_int(r.month) * 100 + (to_int(r.day) or 0)

        def match(r, need_review):
            vals = cell_map.get(r.id, [])
            hit_name = any(any(k in str(v or "") for k in REVIEW_DATE_KEYWORDS) for v in vals)
            hit_review = any("评审" in str(v or "") for v in vals)
            return hit_name and (hit_review if need_review else True)

        rows = [r for r in date_rows if match(r, True)] or [r for r in date_rows if match(r, False)]
        if not rows:
            return ""
        r = max(rows, key=date_key)
        return f"{to_int(r.year)}.{to_int(r.month):02d}.{(to_int(r.day) or 1):02d}"

    def __ensure_review(self, content, review_date=""):
        sections = (content or {}).get("sections")
        if not isinstance(sections, list):
            return content
        node = next((s for s in sections if s.get("ref_type") == "review"), None)
        if node is None:
            node = _build_review_section(review_date)
            sections.append(node)
            return content
        # 已存在：刷新评审时间行
        for tbl in (node.get("tables") or []):
            for row in tbl:
                if isinstance(row, list) and row and str(row[0]).startswith("评审时间"):
                    for i in range(len(row)):
                        row[i] = f"评审时间：{review_date}"
        return content

    def __fill_revision_names(self, node, names):
        if not isinstance(node, dict):
            return
        title = self.__strip_num(node.get("title"))
        if node.get("ref_type") == "revision" or title == "文件修订记录":
            tables = node.get("tables") or []
            if tables and isinstance(tables[0], list) and len(tables[0]) >= 2 and isinstance(tables[0][1], list):
                row = tables[0][1]
                while len(row) < 5:
                    row.append("")
                row[3] = (names or {}).get("编制人") or ""
                row[4] = (names or {}).get("批准人") or ""
        for child in (node.get("children") or []):
            self.__fill_revision_names(child, names)

    def __to_obj(self, row: PhaDoc, product: Product = None):
        obj = PhaDocObj(**row.dict())
        obj.content = self.__normalize_content(obj.content)
        from .serv_archive import archive_active
        if not archive_active():
            _ensure_review_once(obj.content, row.product_id, row.version)
            serv_review_util.fill_cover_signers(
                obj.content, serv_review_util.cover_signers(row.product_id, "pha") if row.product_id else {}
            )
            _keep_review_last(obj.content)
            if row.product_id:
                names = serv_review_util.cover_signer_names(row.product_id, "pha")
                for section in (obj.content.get("sections") or []):
                    self.__fill_revision_names(section, names)
        if product:
            obj.product_name = product.name
            obj.product_version = product.full_version
            obj.product_full_version = product.full_version
            obj.product_type_code = product.type_code
            if not (obj.file_no or "").strip():
                resolved = serv_review_util.resolve_doc_file_no(product.id, obj.file_no, obj.version, "pha")
                if resolved:
                    obj.file_no = resolved
        obj.file_no = sync_file_no_version(obj.file_no or "", getattr(row, "version", None) or "") or obj.file_no
        return obj

    # ---------------- CRUD ----------------
    async def add_pha_doc(self, form: PhaDocForm):
        try:
            sql = select(func.count(PhaDoc.id)).where(
                PhaDoc.product_id == form.product_id,
                PhaDoc.version == form.version,
            )
            if db.session.execute(sql).scalar() > 0:
                return Resp.resp_err(msg=ts("msg_obj_exist"))
            row = PhaDoc(**form.dict(exclude_none=True))
            row.id = None
            row.file_no = serv_review_util.resolve_doc_file_no(form.product_id, form.file_no, form.version, "pha") or None
            row.content = self.__normalize_content(row.content)
            db.session.add(row)
            db.session.commit()
            return Resp.resp_ok(data=PhaDocForm(id=row.id))
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def duplicate_pha_doc(self, id: int, product_id: int = None):
        try:
            fromdoc: PhaDoc = db.session.execute(select(PhaDoc).where(PhaDoc.id == id)).scalars().first()
            if not fromdoc:
                return Resp.resp_err(msg=ts("msg_obj_null"))
            target_pid = product_id or fromdoc.product_id
            all_versions = db.session.execute(select(PhaDoc.version).where(PhaDoc.product_id == target_pid)).scalars().all()
            existing_set = {v for v in all_versions if v}
            if target_pid == fromdoc.product_id:
                version = new_version(fromdoc.version)
            else:
                def _seq(v):
                    m = re.search(r"(\d+)(?!.*\d)", v or "")
                    return int(m.group(1)) if m else -1
                valid = [v for v in all_versions if v]
                version = new_version(max(valid, key=_seq)) if valid else fromdoc.version
            while version in existing_set:
                version = new_version(version)
            newdoc = PhaDoc(
                product_id=target_pid,
                version=version,
                file_no=sync_file_no_version((fromdoc.file_no or "").strip() or self.__dhf_file_no(target_pid), version) or None,
                change_log=fromdoc.change_log,
                content=copy.deepcopy(self.__normalize_content(fromdoc.content)),
            )
            db.session.add(newdoc)
            serv_review_util.add_raised_copy_dhf(
                target_pid, fromdoc.product_id, getattr(fromdoc, "file_no", None), version, DOC_NAME,
            )
            db.session.commit()
            return Resp.resp_ok(data=PhaDocForm(id=newdoc.id))
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def update_pha_doc(self, form: PhaDocForm):
        try:
            row: PhaDoc = db.session.execute(select(PhaDoc).where(PhaDoc.id == form.id)).scalars().first()
            if not row:
                return Resp.resp_err(msg=ts("msg_obj_null"))
            for key, value in form.dict(exclude_none=True).items():
                if key == "id":
                    continue
                if key == "content":
                    value = self.__normalize_content(value)
                setattr(row, key, value)
            if getattr(form, "version", None) and hasattr(row, "file_no"):
                row.file_no = sync_file_no_version(row.file_no or "", form.version or row.version) or row.file_no
            db.session.commit()
            return Resp.resp_ok()
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def delete_pha_doc(self, id: int):
        db.session.execute(delete(PhaDoc).where(PhaDoc.id == id))
        db.session.commit()
        return Resp.resp_ok()

    async def get_pha_doc(self, id: int):
        sql = select(PhaDoc, Product).join(Product, PhaDoc.product_id == Product.id).where(PhaDoc.id == id)
        row = db.session.execute(sql).first()
        if not row:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        doc, product = row
        return Resp.resp_ok(data=self.__to_obj(doc, product))

    async def list_pha_doc(self, op_user: UserObj = None, product_id: int = 0, version: str = None, page_index: int = 0, page_size: int = 10):
        wheres = []
        if product_id:
            wheres.append(PhaDoc.product_id == product_id)
        if version:
            wheres.append(PhaDoc.version.like(f"%{version}%"))
        scope = product_scope_filter(op_user)
        if scope is not None:
            wheres.append(scope)
        sql_total = select(func.count(PhaDoc.id)).join(Product, PhaDoc.product_id == Product.id).where(*wheres)
        total = db.session.execute(sql_total).scalar() or 0
        sql = (
            select(PhaDoc, Product)
            .join(Product, PhaDoc.product_id == Product.id)
            .where(*wheres)
            .order_by(PhaDoc.id.desc())
            .offset(page_index * page_size)
            .limit(page_size)
        )
        rows: List[PhaDocObj] = [self.__to_obj(doc, product) for doc, product in db.session.execute(sql).all()]
        return Resp.resp_ok(data=Page(total=total, rows=rows, page_index=page_index, page_size=page_size))

    # ---------------- 导出 Word ----------------
    async def export_pha_doc(self, output, id: int):
        resp = await self.get_pha_doc(id)
        obj: PhaDocObj = resp.data
        if obj is None:
            Document().save(output)
            output.seek(0)
            return
        c = self.__autofill_for_export(self.__normalize_content(obj.content), obj)
        sections = c.get("sections") or []
        document = Document()
        section = document.sections[0]
        section.top_margin = Inches(0.8)
        section.bottom_margin = Inches(0.8)
        section.left_margin = Inches(0.7)
        section.right_margin = Inches(0.7)
        header_para = section.header.add_paragraph()
        header_para.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        docx_util.fonted_txt(header_para, obj.file_no or "")
        docx_util.add_page_number_footer(section, obj.file_no or "")

        def write_center_title(text, size=22.0, bold=False):
            p = document.add_paragraph()
            p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            p.paragraph_format.line_spacing = 1.5
            p.paragraph_format.space_before = Pt(0)
            p.paragraph_format.space_after = Pt(0)
            docx_util.fonted_txt(p, text, font_size=size, bold=bold)

        def add_blank_lines(count):
            for _ in range(max(0, int(count or 0))):
                document.add_paragraph("")

        def add_text(text):
            docx_util.save_txt2docx(str(text or ""), document)

        def set_cell(cell, text, bold=False, align=WD_ALIGN_PARAGRAPH.LEFT):
            s = str(text or "")
            if s.startswith("data:image"):
                try:
                    b64 = s.split(",", 1)[1] if "," in s else ""
                    cell.text = ""
                    para = cell.paragraphs[0]
                    para.alignment = align
                    para.add_run().add_picture(BytesIO(base64.b64decode(b64)), height=Pt(33))
                    cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
                    return
                except Exception:
                    pass
            cell.text = ""
            lines = s.split("\n")
            for i, line in enumerate(lines):
                para = cell.paragraphs[0] if i == 0 else cell.add_paragraph()
                para.alignment = align
                para.paragraph_format.line_spacing = 1.3
                docx_util.fonted_txt(para, line, font_size=10.5, bold=bold)
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER if align == WD_ALIGN_PARAGRAPH.CENTER else WD_CELL_VERTICAL_ALIGNMENT.TOP

        def merge_col_runs(table, col):
            rows = table.rows
            n = len(rows)
            r = 0
            while r < n:
                text = rows[r].cells[col].text
                r2 = r
                while r2 + 1 < n and rows[r2 + 1].cells[col].text == text:
                    r2 += 1
                if r2 > r and text.strip():
                    merged = rows[r].cells[col].merge(rows[r2].cells[col])
                    set_cell(merged, text, align=WD_ALIGN_PARAGRAPH.CENTER)
                    merged.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
                r = r2 + 1

        def merge_row_full(table, r):
            cells = table.rows[r].cells
            if len(cells) < 2:
                return
            text = cells[0].text
            if text.strip() and all(c.text == text for c in cells):
                merged = cells[0].merge(cells[len(cells) - 1])
                set_cell(merged, text, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER)

        def add_grid(grid, merge_col0=False, merge_banner=False, header_rows=1, merge_full_rows=False):
            grid = [row for row in (grid or []) if isinstance(row, list)]
            cols = max((len(row) for row in grid), default=0)
            if cols <= 0:
                return
            table = document.add_table(rows=0, cols=cols)
            table.style = "Table Grid"
            table.alignment = WD_TABLE_ALIGNMENT.CENTER
            table.autofit = True
            for r_idx, row in enumerate(grid):
                cells = table.add_row().cells
                for c_idx in range(cols):
                    set_cell(cells[c_idx], row[c_idx] if c_idx < len(row) else "", bold=(r_idx < header_rows))
            if merge_full_rows:
                # 整行所有单元格内容相同则横向合并为一格（评审时间/评审结论/参评人员签字等）
                for r_idx in range(len(table.rows)):
                    merge_row_full(table, r_idx)
            if merge_banner and len(table.rows) > 0:
                merge_row_full(table, 0)
            if merge_col0:
                merge_col_runs(table, 0)
            document.add_paragraph()

        def add_cover_grid(grid):
            grid = [row for row in (grid or []) if isinstance(row, list)]
            cols = max((len(row) for row in grid), default=0)
            if cols <= 0:
                return
            table = document.add_table(rows=0, cols=cols)
            table.style = "Table Grid"
            table.alignment = WD_TABLE_ALIGNMENT.CENTER
            table.autofit = True
            for row in grid:
                cells = table.add_row().cells
                for c_idx in range(cols):
                    text = row[c_idx] if c_idx < len(row) else ""
                    set_cell(cells[c_idx], text, bold=(c_idx % 2 == 0), align=WD_ALIGN_PARAGRAPH.CENTER)
                if (str(row[0]).strip() if row else "") == "生效日期" and cols > 2:
                    merged = cells[1]
                    for c_idx in range(2, cols):
                        merged = merged.merge(cells[c_idx])
                    set_cell(merged, row[1] if len(row) > 1 else "", align=WD_ALIGN_PARAGRAPH.CENTER)
            document.add_paragraph()

        def add_body_heading(title, level):
            size = {1: 16.0, 2: 14.0, 3: 12.0}.get(level, 11.0)
            p = document.add_heading("", level=max(1, min(level, 9)))
            p.alignment = WD_ALIGN_PARAGRAPH.LEFT
            p.paragraph_format.line_spacing = 1.5
            p.paragraph_format.space_before = Pt(0)
            p.paragraph_format.space_after = Pt(0)
            docx_util.fonted_txt(p, title, font_size=size, bold=True)

        def render_body_section(node, level, number=""):
            name = self.__strip_num(node.get("title"))
            heading = f"{number} {name}".strip() if number else name
            add_body_heading(heading, level=max(1, min(level, 9)))
            body_text = str(node.get("body") or "")
            tables = node.get("tables") or []
            images = [x for x in (node.get("images") or []) if isinstance(x, str) and str(x).strip()]
            is_fmea = node.get("ref_type") == "pha_fmea" or any(k in name for k in ("CFMEA", "DFMEA", "PFMEA"))
            is_review = node.get("ref_type") == "review"
            if (not is_fmea and not is_review) and (has_free_body_markers(body_text) or images):
                emit_free_body(
                    body_text, tables, images, add_text, add_grid,
                    lambda url, caption="": write_body_image(document, url, caption, add_text),
                )
                idx = 0
                for child in (node.get("children") or []):
                    idx += 1
                    child_num = f"{number}.{idx}" if number else f"{idx}"
                    render_body_section(child, level + 1, child_num)
                return
            if body_text.strip():
                add_text(body_text)
            for t_idx, table in enumerate(tables):
                if is_fmea:
                    add_grid(table, merge_col0=True, merge_banner=True, header_rows=2)
                elif is_review:
                    serv_review_util.render_review_grid(document, table, set_cell)
                else:
                    add_grid(table)
            idx = 0
            for child in (node.get("children") or []):
                idx += 1
                child_num = f"{number}.{idx}" if number else f"{idx}"
                render_body_section(child, level + 1, child_num)

        cover = next((s for s in sections if s.get("ref_type") == "cover"), None)
        revision = next((s for s in sections if s.get("ref_type") == "revision"), None)
        body = [s for s in sections if s.get("ref_type") not in ("cover", "revision")]

        add_blank_lines(6)
        write_center_title((self.__strip_num(cover.get("title")) if cover else "") or DOC_NAME, size=22.0, bold=True)
        add_blank_lines(4)
        if cover:
            for table in (cover.get("tables") or []):
                add_cover_grid(table)

        document.add_page_break()
        write_center_title("文件修订记录", size=14.0, bold=True)
        add_blank_lines(2)
        if revision:
            for table in (revision.get("tables") or []):
                add_grid(table)

        document.add_page_break()
        seq = 0
        for node in body:
            if node.get("ref_type") == "review":
                render_body_section(node, 1, "")
            else:
                seq += 1
                render_body_section(node, 1, str(seq))

        document.save(output)
        output.seek(0)
