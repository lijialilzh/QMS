#!/usr/bin/env python
# encoding: utf-8

# 设计开发输入清单服务。详见 docs/function_docs/110_设计开发输入清单.md。

import copy
import logging
import re
from io import BytesIO
from typing import List

from docx import Document
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import Cm, Pt
from sqlalchemy import delete, func, select

from ..model.ddil_doc import DdilDoc
from ..model.product import Product
from ..obj import Page, Resp
from ..obj.tobj_ddil_doc import DdilDocForm
from ..obj.vobj_ddil_doc import DdilDocObj
from ..obj.vobj_user import UserObj
from ..utils.i18n import ts
from ..utils.sql_ctx import db
from . import msg_err_db
from . import serv_review_util
from .serv_product import product_scope_filter
from .serv_utils import new_version, sync_file_no_version
from .serv_utils import docx_util

logger = logging.getLogger(__name__)

INTENDED_USE = "\n".join([
    "《产品立项报告》",
    "《产品开发计划》",
    "《需求规格说明》",
    "《软件配置管理计划》",
])

STANDARDS = "\n".join([
    "REGULATION (EU) 2017/745",
    "2. EN ISO 14971: 2021	Medical devices - Application of risk management to medical devices",
    "3. EN ISO 20417:2021  Medical device - Information supplied by the manufacturer",
    "4. EN ISO 15223-1:202116	Symbols for use in the labelling of medical devices",
    "5. EN ISO 13485:2016	Medical devices-Quality management systems-Requirements for regulatory purposes",
    "6. EN 62366-1:2015	Medical devices - Application of usability engineering to medical devices",
    "7. EN 62304:2015	Medical device software. Software life-cycle processes",
    "8. IEC TR 80001-2-2:2012	Application of risk management for IT-networks incorporating medical devices -Part 2-2: Guidance for the disclosure and communication of medical device security needs, risk and controls.",
    "9. IEC /TR 80002-1:2009	Medical device software Part 1:Guidance on application of ISO 14971 to medical device software",
    "10. ASTM-D4169-2016	Standard Practice for Performance Testing of Shipping Containers and Systems",
    "11. Content of Premarket Submissions for Management of Cybersecurity in Medical Devices-Guidance for Industry and Food and Drug Administration Staff （2014）",
    "12. Postmarket Management of Cybersecurity in Medical Devices (2016)",
    "13. MEDDEV 2.7.1 rev.4 	Clinical evaluation: A guide for manufacturers and notified bodies under directives 93/42/EEC and 90/385/EEC",
    "14. MEDDEV 2.12-2 rev. 2 	Guidelines on post market clinical follow up",
    "15. GB/T 25000.51-2016 	Software engineering--Systems and software Quality Requirements and Evaluation [SQuaRE]-Requirements for quality of Ready to Use Software Product[RUSP] and instructions for testing",
    "16. Off-The-Shelf Software Use in Medical Devices Guidance for Industry and Food and Drug Administration Staff （2019）",
    "17. Deciding When to Submit a 510(k) for a Software Change to an Existing Device （2017）",
    "18. Labeling---Regulatory Requirements for Medical Devices (FDA-89-4203)",
    "19. Format for Traditional and Abbreviated 510(k)s- Guidance for Industry and Food and Drug Administration Staff（2019）",
    "20. CFR Title 21 Part 892.2080 Radiological computer aided triage and notification software.",
    "21. CFR Title 21 part 801 labeling",
    "22. CFR Title 21 Part 830 Unique Device Identification",
    "23. DICOM3.0标准",
])

RISK_CONTROLS = "\n".join([
    "《初步危害分析清单》",
    "《风险管理计划》",
    "《网络安全能力分析》",
])

MANAGEMENT = "\n".join([
    "《医疗器械监督管理条例》",
    "《医疗器械注册管理办法》",
    "《医疗器械生产监督管理办法》",
    "《医疗器械生产质量管理规范附录独立软件》",
    "《医疗器械生产质量管理规范现场检查指导原则》",
    "YY/T 0664-2020 医疗器械软件 软件生存周期过程",
    "IEC62304：2015 Medical Device Software - Software Life Cycle Processes",
    "ISO 14971-2021 医疗器械-风险管理对医疗器械的应用",
    "YY/ T 0316-2016 医疗器械 风险管理对医疗器械的应用",
    "YY/T 1406.1-2016 医疗器械软件 第1部分：YY/T 0316应用于医疗器械软件的指南",
    "Title 21, Code of Federal Regulations PART820—QUALITY SYSTEM REGULATION",
    "FDA-2020-D-0957医疗器械设计控制指南	Design Control Guidance For Medical Device Manufacturers",
    "510k器械变更指南	Deciding When to Submit a 510(k) for a Change to an Existing Device",
    "510k软件变更指南	Deciding When to Submit a 510(k) for a Software Change to an Existing Device",
    "MDR-EU2017-745	Regulation(EU)2017/745 of the European Parliament and of the Council of 5 April 2017 on medical devices",
])

TEXT_KEYS = ("intended_use", "standards", "risk_controls", "management", "other")
HEADINGS = (
    ("产品预期用途规定的功能、性能以及实施计划", "intended_use"),
    ("产品法规、标准及技术标准要求", "standards"),
    ("风险管理控制措施", "risk_controls"),
    ("管理要求", "management"),
    ("其他输入", "other"),
)


def _empty_cover(version=""):
    return [
        ["编制部门", "产品部", "文件版本", str(version or "")],
        ["编制人", "", "日期", ""],
        ["审核人", "", "日期", ""],
        ["批准人", "", "日期", ""],
        ["生效日期", "", "", ""],
    ]


def _empty_revisions():
    return [
        ["修改日期", "版本号", "修订说明", "修订人", "批准人"],
        ["", "", "", "", ""],
        ["", "", "", "", ""],
        ["", "", "", "", ""],
        ["", "", "", "", ""],
    ]


def default_content(version=""):
    return {
        "cover": _empty_cover(version),
        "revisions": _empty_revisions(),
        "intended_use": INTENDED_USE,
        "standards": STANDARDS,
        "risk_controls": RISK_CONTROLS,
        "management": MANAGEMENT,
        "other": "无。",
    }


def _norm_table(table, rows, cols):
    out = []
    src = table if isinstance(table, list) else []
    for i in range(rows):
        row = src[i] if i < len(src) and isinstance(src[i], list) else []
        out.append([str(row[j] if j < len(row) and row[j] is not None else "") for j in range(cols)])
    return out


def normalize_content(content, version=""):
    base = default_content(version)
    if not isinstance(content, dict):
        return base
    if isinstance(content.get("cover"), list):
        base["cover"] = _norm_table(content.get("cover"), 5, 4)
        if not str(base["cover"][0][0] or "").strip():
            base["cover"][0][0] = "编制部门"
        if not str(base["cover"][0][2] or "").strip():
            base["cover"][0][2] = "文件版本"
    if isinstance(content.get("revisions"), list) and content.get("revisions"):
        rows = content.get("revisions")
        base["revisions"] = _norm_table(rows, max(5, len(rows)), 5)
        base["revisions"][0] = ["修改日期", "版本号", "修订说明", "修订人", "批准人"]
    for key in TEXT_KEYS:
        if key in content and content.get(key) is not None:
            base[key] = str(content.get(key) or "")
    return base


def _table_rows(table):
    rows = []
    for row in table.rows:
        seen = set()
        cells = []
        for cell in row.cells:
            if id(cell._tc) in seen:
                continue
            seen.add(id(cell._tc))
            cells.append((cell.text or "").strip())
        rows.append(cells)
    return rows


def parse_ddil_docx(data):
    try:
        doc = Document(BytesIO(data))
    except Exception:
        return None
    texts = [(p.text or "").strip() for p in doc.paragraphs]
    joined = "\n".join(texts)
    table_text = "\n".join(cell for table in doc.tables for row in _table_rows(table) for cell in row)
    if "设计开发输入清单" not in joined and "设计开发输入清单" not in table_text:
        return None
    cover = None
    revisions = None
    for table in doc.tables:
        rows = _table_rows(table)
        flat = " ".join(cell for row in rows for cell in row)
        if cover is None and "编制部门" in flat:
            cover = rows
        elif revisions is None and "修改日期" in flat and "版本号" in flat:
            revisions = rows
    if not cover:
        return None
    content = default_content()
    content["cover"] = _norm_table(cover, 5, 4)
    if revisions:
        content["revisions"] = _norm_table(revisions, max(5, len(revisions)), 5)
    current = None
    buckets = {key: [] for key in TEXT_KEYS}
    skip_heads = {
        "设计开发输入清单", "文件修订记录", "产品信息",
        "产品预期用途规定的功能、性能以及实施计划",
        "产品法规、标准及技术标准要求", "风险管理控制措施", "管理要求", "其他输入",
    }
    for text in texts:
        if not text:
            continue
        hit = next((key for title, key in HEADINGS if text == title), None)
        if hit:
            current = hit
            continue
        if text in skip_heads or text.startswith("产品名称") or text.startswith("产品版本"):
            continue
        if current:
            buckets[current].append(text)
    for key in TEXT_KEYS:
        if buckets[key]:
            content[key] = "\n".join(buckets[key])
    return normalize_content(content)


class Server(object):

    def __autofill(self, content, product_id, version):
        from .serv_archive import archive_active
        if archive_active() or not product_id:
            return content
        wrapped = {"sections": [{"tables": [content.get("cover") or []]}]}
        rev_date = serv_review_util.cover_date(product_id, "ddil", version=version) or ""
        serv_review_util.fill_cover_dates(wrapped, rev_date)
        serv_review_util.fill_cover_signers(wrapped, serv_review_util.cover_signers(product_id, "ddil", rev_date))
        content["cover"] = (wrapped.get("sections") or [{}])[0].get("tables", [content.get("cover")])[0]
        return content

    def __to_obj(self, row: DdilDoc, product: Product = None, with_autofill=True):
        obj = DdilDocObj(**row.dict())
        obj.content = normalize_content(obj.content, obj.version or "")
        if product:
            obj.product_name = product.name
            obj.product_version = product.full_version
            obj.product_full_version = product.full_version
            obj.product_type_code = product.type_code
            obj.product_code = product.product_code
            obj.content["product_name"] = product.name or ""
            obj.content["product_version"] = product.full_version or ""
            cover = obj.content.get("cover") or []
            if cover and isinstance(cover[0], list) and len(cover[0]) >= 4:
                cover[0][3] = obj.version or cover[0][3]
            if with_autofill:
                obj.content = self.__autofill(obj.content, product.id, obj.version or "")
            if not (obj.file_no or "").strip():
                resolved = serv_review_util.resolve_doc_file_no(product.id, obj.file_no, obj.version, "ddil")
                if resolved:
                    obj.file_no = resolved
        obj.file_no = sync_file_no_version(obj.file_no or "", getattr(row, "version", None) or "") or obj.file_no
        return obj

    async def add_ddil_doc(self, form: DdilDocForm):
        try:
            sql = select(func.count(DdilDoc.id)).where(DdilDoc.product_id == form.product_id, DdilDoc.version == form.version)
            if db.session.execute(sql).scalar() > 0:
                return Resp.resp_err(msg=ts("msg_obj_exist"))
            row = DdilDoc(**form.dict(exclude_none=True))
            row.id = None
            row.file_no = serv_review_util.resolve_doc_file_no(form.product_id, form.file_no, form.version, "ddil") or None
            row.content = normalize_content(row.content, form.version or "")
            db.session.add(row)
            db.session.commit()
            return Resp.resp_ok(data=DdilDocForm(id=row.id))
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def duplicate_ddil_doc(self, id: int, product_id: int = None):
        try:
            fromdoc: DdilDoc = db.session.execute(select(DdilDoc).where(DdilDoc.id == id)).scalars().first()
            if not fromdoc:
                return Resp.resp_err(msg=ts("msg_obj_null"))
            target_pid = product_id or fromdoc.product_id
            all_versions = db.session.execute(select(DdilDoc.version).where(DdilDoc.product_id == target_pid)).scalars().all()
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
            newdoc = DdilDoc(
                product_id=target_pid,
                version=version,
                file_no=sync_file_no_version(
                    (fromdoc.file_no or "").strip()
                    or serv_review_util.resolve_doc_file_no(target_pid, "", version, "ddil")
                    or "",
                    version,
                ) or None,
                change_log=fromdoc.change_log,
                content=copy.deepcopy(normalize_content(fromdoc.content, version)),
            )
            db.session.add(newdoc)
            serv_review_util.add_raised_copy_dhf(
                target_pid, fromdoc.product_id, getattr(fromdoc, "file_no", None), version, "设计开发输入清单",
            )
            db.session.commit()
            return Resp.resp_ok(data=DdilDocForm(id=newdoc.id))
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def update_ddil_doc(self, form: DdilDocForm):
        try:
            row: DdilDoc = db.session.execute(select(DdilDoc).where(DdilDoc.id == form.id)).scalars().first()
            if not row:
                return Resp.resp_err(msg=ts("msg_obj_null"))
            next_pid = form.product_id if form.product_id is not None else row.product_id
            next_ver = form.version if form.version is not None else row.version
            clash = db.session.execute(
                select(func.count(DdilDoc.id)).where(
                    DdilDoc.product_id == next_pid,
                    DdilDoc.version == next_ver,
                    DdilDoc.id != row.id,
                )
            ).scalar()
            if clash:
                return Resp.resp_err(msg=ts("msg_obj_exist"))
            for key, value in form.dict(exclude_none=True).items():
                if key == "id":
                    continue
                if key == "content":
                    value = normalize_content(value, next_ver or "")
                    value.pop("product_name", None)
                    value.pop("product_version", None)
                setattr(row, key, value)
            if getattr(form, "version", None) and hasattr(row, "file_no"):
                row.file_no = sync_file_no_version(row.file_no or "", form.version or row.version) or row.file_no
            db.session.commit()
            return Resp.resp_ok()
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def delete_ddil_doc(self, id: int):
        db.session.execute(delete(DdilDoc).where(DdilDoc.id == id))
        db.session.commit()
        return Resp.resp_ok()

    async def get_ddil_doc(self, id: int):
        sql = select(DdilDoc, Product).join(Product, DdilDoc.product_id == Product.id).where(DdilDoc.id == id)
        row = db.session.execute(sql).first()
        if not row:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        doc, product = row
        return Resp.resp_ok(data=self.__to_obj(doc, product))

    async def list_ddil_doc(self, op_user: UserObj = None, product_id: int = 0, version: str = None, page_index: int = 0, page_size: int = 10):
        wheres = []
        if product_id:
            wheres.append(DdilDoc.product_id == product_id)
        if version:
            wheres.append(DdilDoc.version.like(f"%{version}%"))
        scope = product_scope_filter(op_user)
        if scope is not None:
            wheres.append(scope)
        sql_total = select(func.count(DdilDoc.id)).join(Product, DdilDoc.product_id == Product.id).where(*wheres)
        total = db.session.execute(sql_total).scalar() or 0
        sql = (
            select(DdilDoc, Product)
            .join(Product, DdilDoc.product_id == Product.id)
            .where(*wheres)
            .order_by(DdilDoc.id.desc())
            .offset(page_index * page_size)
            .limit(page_size)
        )
        rows: List[DdilDocObj] = [self.__to_obj(doc, product, with_autofill=False) for doc, product in db.session.execute(sql).all()]
        return Resp.resp_ok(data=Page(total=total, rows=rows, page_index=page_index, page_size=page_size))

    async def import_ddil_doc(self, product_id, version, data):
        content = parse_ddil_docx(data)
        if not content:
            return Resp.resp_err(msg="表头与模板不符")
        added = await self.add_ddil_doc(DdilDocForm(product_id=product_id, version=version))
        if getattr(added, "code", 0) != 1:
            return added
        doc_id = getattr(getattr(added, "data", None), "id", None)
        if not doc_id:
            return Resp.resp_err(msg="导入失败")
        updated = await self.update_ddil_doc(DdilDocForm(id=doc_id, content=content))
        if getattr(updated, "code", 0) != 1:
            await self.delete_ddil_doc(doc_id)
            return updated
        return added

    async def export_ddil_doc(self, output, id: int):
        resp = await self.get_ddil_doc(id)
        obj: DdilDocObj = resp.data
        document = Document()
        if obj is None:
            document.save(output)
            output.seek(0)
            return
        content = normalize_content(obj.content, obj.version or "")
        content = self.__autofill(content, obj.product_id, obj.version or "")
        section = document.sections[0]
        section.page_width = Cm(21.0)
        section.page_height = Cm(29.7)

        def add_para(text, bold=False, center=False, size=12):
            para = document.add_paragraph()
            para.alignment = WD_ALIGN_PARAGRAPH.CENTER if center else WD_ALIGN_PARAGRAPH.LEFT
            para.paragraph_format.space_after = Pt(4)
            docx_util.fonted_txt(para, text, font_size=size, bold=bold)
            return para

        def write_cell(cell, text, bold=False, center=False):
            cell.text = ""
            para = cell.paragraphs[0]
            para.alignment = WD_ALIGN_PARAGRAPH.CENTER if center else WD_ALIGN_PARAGRAPH.LEFT
            docx_util.fonted_txt(para, text, font_size=10.5, bold=bold)
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER

        add_para("设计开发输入清单", bold=True, center=True, size=16)
        cover = content.get("cover") or _empty_cover(obj.version or "")
        table = document.add_table(rows=5, cols=4)
        table.style = "Table Grid"
        table.alignment = WD_TABLE_ALIGNMENT.CENTER
        for r in range(5):
            for c in range(4):
                write_cell(table.cell(r, c), cover[r][c] if r < len(cover) and c < len(cover[r]) else "", bold=(c % 2 == 0), center=True)
        add_para("文件修订记录", bold=True)
        revisions = content.get("revisions") or _empty_revisions()
        rev = document.add_table(rows=len(revisions), cols=5)
        rev.style = "Table Grid"
        rev.alignment = WD_TABLE_ALIGNMENT.CENTER
        for r, row in enumerate(revisions):
            for c in range(5):
                write_cell(rev.cell(r, c), row[c] if c < len(row) else "", bold=(r == 0), center=True)
        add_para("产品信息", bold=True)
        add_para(f"产品名称：{obj.product_name or ''}")
        add_para(f"产品版本：{obj.product_full_version or obj.product_version or ''}")
        blocks = (
            ("产品预期用途规定的功能、性能以及实施计划", content.get("intended_use") or ""),
            ("产品法规、标准及技术标准要求", content.get("standards") or ""),
            ("风险管理控制措施", content.get("risk_controls") or ""),
            ("管理要求", content.get("management") or ""),
            ("其他输入", content.get("other") or ""),
        )
        for title, body in blocks:
            add_para(title, bold=True)
            for line in str(body).split("\n"):
                add_para(line)
        document.save(output)
        output.seek(0)
