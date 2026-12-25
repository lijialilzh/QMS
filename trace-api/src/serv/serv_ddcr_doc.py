#!/usr/bin/env python
# encoding: utf-8

# 设计开发确认报告服务。详见 docs/function_docs/109_设计开发确认报告.md。

import base64
import copy
import logging
import re
from io import BytesIO
from typing import List

from docx import Document
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Cm, Pt
from sqlalchemy import delete, func, select

from ..model.ddcr_doc import DdcrDoc
from ..model.product import Product
from ..obj import Page, Resp
from ..obj.tobj_ddcr_doc import DdcrDocForm
from ..obj.vobj_ddcr_doc import DdcrDocObj
from ..obj.vobj_user import UserObj
from ..utils.i18n import ts
from ..utils.sql_ctx import db
from . import msg_err_db
from . import serv_review_util
from .serv_product import product_scope_filter
from .serv_utils import new_version, sync_file_no_version
from .serv_utils import docx_util

logger = logging.getLogger(__name__)

PLAN_TEXT = """设计开发确认方案：
产品是否达到设计任务及客户要求：依据《需求规格说明书》、《用户测试报告》，确认满足要求。
产品是否满足标准及规范的要求：依据《医疗器械注册与备案管理办法》、《医疗器械生产质量管理规范》附录独立软件，确认满足要求。
产品图纸、设计文件、工艺文件、检验文件是否齐全正确：依据《产品开发计划》确认产品从需求策划，到设计输入、输出、验证、确认、转化等过程的完整性，确认文件齐全正确。
产品结构功能、技术指标是否满足要求：依据《设计开发验证报告》确认满足要求。
临床评价的结果是否满足预期用途的要求：依据临床评价或同品种对比报告，确认满足预期用途。
设计的可靠性、稳定性及可制造性的评价：依据《设计开发转换报告》确认可制造和量产条件。
风险管理：依据《风险管理控制程序》，确认实施完整有效的风险管理工作，检验《风险管理报告》是否对风险进行了识别，并采取了对应的措施。"""

DUTIES_TEXT = """设计开发确认相关人员职责：
研发部、质量部负责：确认产品是否达到设计任务及客户要求；
注册及临床事务部、质量部负责：确认产品是否满足标准及规范的要求；
研发部、质量部负责：确认产品图纸、设计文件、工艺文件、检验文件是否齐全正确；
研发部、质量部负责：产品结构功能、技术指标是否满足要求；
注册及临床事务部负责：确认临床评价的结果是否满足预期用途的要求；
生产部、质量部负责：确认设计的可靠性、稳定性及可制造性的评价；
风险管理小组负责：确认风险管理的实施完整有效；"""

ANALYSIS_TEXT = """设计开发确认数据分析：
用户测试：
DHF及DMR文档确认：
软件测试：
现场测试：
同品种对比：
试生产：
风险管理："""

CONCLUSION_TEXT = """设计开发确认结论：
产品达到设计任务及客户要求；
产品满足标准及规范的要求；
产品图纸、设计文件、工艺文件、检验文件齐全正确；
产品结构功能、技术指标满足要求；
临床评价的结果满足预期用途的要求；
具备设计的可靠性、稳定性及可制造性；
具备设计定型的条件。
风险管理的实施完整有效"""

TEXT_KEYS = (
    "author", "submit_date", "intended_use", "plan", "duties", "analysis",
    "conclusion", "leftover", "review_reason", "approve_reason", "sign", "sign_date",
)


def default_content():
    return {
        "author": "",
        "submit_date": "",
        "intended_use": "",
        "plan": PLAN_TEXT,
        "duties": DUTIES_TEXT,
        "analysis": ANALYSIS_TEXT,
        "conclusion": CONCLUSION_TEXT,
        "leftover": "设计开发确认遗留问题：\n无",
        "review_choice": "",
        "review_reason": "",
        "approve_choice": "",
        "approve_reason": "",
        "sign": "",
        "sign_date": "",
        "images_before": [],
        "images_after": [],
    }


def normalize_content(content):
    base = default_content()
    if not isinstance(content, dict):
        return base
    for key in TEXT_KEYS:
        if key in content and content.get(key) is not None:
            base[key] = str(content.get(key) or "")
    for key in ("review_choice", "approve_choice"):
        value = str(content.get(key) or "").strip()
        base[key] = value if value in ("pass", "fail") else ""
    for key in ("images_before", "images_after"):
        items = content.get(key) if isinstance(content.get(key), list) else []
        base[key] = [str(x) for x in items if str(x or "").strip()]
    return base


_NUM_RE = re.compile(r"^\s*\d+[、.．]\s*")
_BULLET_RE = re.compile(r"^\s*[■]\s*")
_ANALYSIS_HEADS = ("用户测试", "DHF", "软件测试", "现场测试", "同品种对比", "试生产", "风险管理")


def _choice_text(choice, reason):
    passed = "☑通过" if choice == "pass" else "□通过"
    failed = "☑不通过" if choice == "fail" else "□不通过"
    text = f"{passed} {failed}，原因为：{reason or ''}"
    return text


def _strip_num(line):
    return _NUM_RE.sub("", str(line or ""), count=1)


def _strip_bullet(line):
    return _BULLET_RE.sub("", str(line or ""), count=1)


def _numbered_lines(text, mark):
    lines = str(text or "").split("\n")
    out = [lines[0] if lines else ""]
    seq = 0
    for line in lines[1:]:
        body = _strip_num(line)
        if body.strip():
            seq += 1
            if _NUM_RE.match(line or ""):
                out.append(line)
            else:
                out.append(f"{seq}{mark}{body.strip()}")
        else:
            out.append(line)
    return out


def _analysis_lines(text):
    lines = str(text or "").split("\n")
    out = []
    for index, line in enumerate(lines):
        if index == 0:
            out.append(line)
            continue
        body = _strip_bullet(line).strip()
        if body and any(body.startswith(head) for head in _ANALYSIS_HEADS):
            out.append(line if _BULLET_RE.match(line or "") else f"■ {body}")
        else:
            out.append(line)
    return out


def _read_choice(text):
    raw = str(text or "")
    if "☑不通过" in raw or "■不通过" in raw:
        return "fail"
    if "☑通过" in raw or "■通过" in raw:
        return "pass"
    return ""


def _reason_of(text):
    raw = str(text or "")
    mark = "原因为："
    if mark in raw:
        return raw.split(mark, 1)[1].strip()
    return ""


def _cell_images(cell):
    images = []
    for blip in cell._tc.findall(".//" + qn("a:blip")):
        rid = blip.get(qn("r:embed"))
        if not rid:
            continue
        part = cell.part.related_parts.get(rid)
        if part is None:
            continue
        blob = getattr(part, "blob", None)
        if blob:
            images.append(base64.b64encode(blob).decode("ascii"))
    return images


def parse_ddcr_docx(data):
    try:
        doc = Document(BytesIO(data))
    except Exception:
        return None
    if not doc.tables:
        return None
    table = doc.tables[0]
    rows = []
    for row in table.rows:
        seen = set()
        cells = []
        for cell in row.cells:
            if id(cell._tc) in seen:
                continue
            seen.add(id(cell._tc))
            cells.append(cell)
        rows.append(cells)
    joined = "\n".join(cell.text or "" for cells in rows for cell in cells)
    if "设计开发确认报告" not in joined or "设计开发确认方案" not in joined:
        return None
    content = default_content()
    if len(rows) > 2 and len(rows[2]) >= 4:
        content["author"] = (rows[2][1].text or "").strip()
        content["submit_date"] = (rows[2][3].text or "").strip()
    if len(rows) > 3 and len(rows[3]) >= 2:
        content["intended_use"] = (rows[3][1].text or "").strip()
    label_map = (
        (4, "plan"),
        (5, "duties"),
        (6, "analysis"),
        (7, "conclusion"),
        (8, "leftover"),
    )
    for idx, key in label_map:
        if len(rows) > idx and rows[idx]:
            text = (rows[idx][0].text or "").strip()
            if text:
                content[key] = text
    if len(rows) > 6 and rows[6]:
        images = _cell_images(rows[6][0])
        half = (len(images) + 1) // 2
        content["images_before"] = images[:half]
        content["images_after"] = images[half:]
        analysis = content["analysis"]
        if "初始风险分布" in analysis:
            content["analysis"] = analysis.split("初始风险分布", 1)[0].strip()
    if len(rows) > 9 and rows[9]:
        text = rows[9][0].text or ""
        content["review_choice"] = _read_choice(text)
        content["review_reason"] = _reason_of(text)
    if len(rows) > 10 and rows[10]:
        text = rows[10][0].text or ""
        content["approve_choice"] = _read_choice(text)
        content["approve_reason"] = _reason_of(text).split("签字：", 1)[0].strip()
        sign = re.search(r"签字：\s*(.*?)\s*日期：\s*(.*)$", text, re.S)
        if sign:
            content["sign"] = sign.group(1).strip()
            content["sign_date"] = sign.group(2).strip()
    return normalize_content(content)


class Server(object):

    def __to_obj(self, row: DdcrDoc, product: Product = None):
        obj = DdcrDocObj(**row.dict())
        obj.content = normalize_content(obj.content)
        if product:
            obj.product_name = product.name
            obj.product_version = product.full_version
            obj.product_full_version = product.full_version
            obj.product_type_code = product.type_code
            obj.product_code = product.product_code
            obj.content["project_name"] = product.name or ""
            obj.content["project_code"] = product.product_code or ""
            if not (obj.file_no or "").strip():
                resolved = serv_review_util.resolve_doc_file_no(product.id, obj.file_no, obj.version, "ddcr")
                if resolved:
                    obj.file_no = resolved
        obj.file_no = sync_file_no_version(obj.file_no or "", getattr(row, "version", None) or "") or obj.file_no
        return obj

    async def add_ddcr_doc(self, form: DdcrDocForm):
        try:
            sql = select(func.count(DdcrDoc.id)).where(DdcrDoc.product_id == form.product_id, DdcrDoc.version == form.version)
            if db.session.execute(sql).scalar() > 0:
                return Resp.resp_err(msg=ts("msg_obj_exist"))
            row = DdcrDoc(**form.dict(exclude_none=True))
            row.id = None
            row.file_no = serv_review_util.resolve_doc_file_no(form.product_id, form.file_no, form.version, "ddcr") or None
            row.content = normalize_content(row.content)
            db.session.add(row)
            db.session.commit()
            return Resp.resp_ok(data=DdcrDocForm(id=row.id))
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def duplicate_ddcr_doc(self, id: int, product_id: int = None):
        try:
            fromdoc: DdcrDoc = db.session.execute(select(DdcrDoc).where(DdcrDoc.id == id)).scalars().first()
            if not fromdoc:
                return Resp.resp_err(msg=ts("msg_obj_null"))
            target_pid = product_id or fromdoc.product_id
            all_versions = db.session.execute(select(DdcrDoc.version).where(DdcrDoc.product_id == target_pid)).scalars().all()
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
            newdoc = DdcrDoc(
                product_id=target_pid,
                version=version,
                file_no=sync_file_no_version(
                    (fromdoc.file_no or "").strip()
                    or serv_review_util.resolve_doc_file_no(target_pid, "", version, "ddcr")
                    or "",
                    version,
                ) or None,
                change_log=fromdoc.change_log,
                content=copy.deepcopy(normalize_content(fromdoc.content)),
            )
            db.session.add(newdoc)
            serv_review_util.add_raised_copy_dhf(
                target_pid, fromdoc.product_id, getattr(fromdoc, "file_no", None), version, "设计开发确认报告",
            )
            db.session.commit()
            return Resp.resp_ok(data=DdcrDocForm(id=newdoc.id))
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def update_ddcr_doc(self, form: DdcrDocForm):
        try:
            row: DdcrDoc = db.session.execute(select(DdcrDoc).where(DdcrDoc.id == form.id)).scalars().first()
            if not row:
                return Resp.resp_err(msg=ts("msg_obj_null"))
            next_pid = form.product_id if form.product_id is not None else row.product_id
            next_ver = form.version if form.version is not None else row.version
            clash = db.session.execute(
                select(func.count(DdcrDoc.id)).where(
                    DdcrDoc.product_id == next_pid,
                    DdcrDoc.version == next_ver,
                    DdcrDoc.id != row.id,
                )
            ).scalar()
            if clash:
                return Resp.resp_err(msg=ts("msg_obj_exist"))
            for key, value in form.dict(exclude_none=True).items():
                if key == "id":
                    continue
                if key == "content":
                    value = normalize_content(value)
                setattr(row, key, value)
            if getattr(form, "version", None) and hasattr(row, "file_no"):
                row.file_no = sync_file_no_version(row.file_no or "", form.version or row.version) or row.file_no
            db.session.commit()
            return Resp.resp_ok()
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def delete_ddcr_doc(self, id: int):
        db.session.execute(delete(DdcrDoc).where(DdcrDoc.id == id))
        db.session.commit()
        return Resp.resp_ok()

    async def get_ddcr_doc(self, id: int):
        sql = select(DdcrDoc, Product).join(Product, DdcrDoc.product_id == Product.id).where(DdcrDoc.id == id)
        row = db.session.execute(sql).first()
        if not row:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        doc, product = row
        return Resp.resp_ok(data=self.__to_obj(doc, product))

    async def list_ddcr_doc(self, op_user: UserObj = None, product_id: int = 0, version: str = None, page_index: int = 0, page_size: int = 10):
        wheres = []
        if product_id:
            wheres.append(DdcrDoc.product_id == product_id)
        if version:
            wheres.append(DdcrDoc.version.like(f"%{version}%"))
        scope = product_scope_filter(op_user)
        if scope is not None:
            wheres.append(scope)
        sql_total = select(func.count(DdcrDoc.id)).join(Product, DdcrDoc.product_id == Product.id).where(*wheres)
        total = db.session.execute(sql_total).scalar() or 0
        sql = (
            select(DdcrDoc, Product)
            .join(Product, DdcrDoc.product_id == Product.id)
            .where(*wheres)
            .order_by(DdcrDoc.id.desc())
            .offset(page_index * page_size)
            .limit(page_size)
        )
        rows: List[DdcrDocObj] = [self.__to_obj(doc, product) for doc, product in db.session.execute(sql).all()]
        return Resp.resp_ok(data=Page(total=total, rows=rows, page_index=page_index, page_size=page_size))

    async def import_ddcr_doc(self, product_id, version, data):
        content = parse_ddcr_docx(data)
        if not content:
            return Resp.resp_err(msg="表头与模板不符")
        added = await self.add_ddcr_doc(DdcrDocForm(product_id=product_id, version=version))
        if getattr(added, "code", 0) != 1:
            return added
        doc_id = getattr(getattr(added, "data", None), "id", None)
        if not doc_id:
            return Resp.resp_err(msg="导入失败")
        updated = await self.update_ddcr_doc(DdcrDocForm(id=doc_id, content=content))
        if getattr(updated, "code", 0) != 1:
            await self.delete_ddcr_doc(doc_id)
            return updated
        return added

    async def export_ddcr_doc(self, output, id: int):
        resp = await self.get_ddcr_doc(id)
        obj: DdcrDocObj = resp.data
        document = Document()
        if obj is None:
            document.save(output)
            output.seek(0)
            return
        content = normalize_content(obj.content)
        section = document.sections[0]
        section.page_width = Cm(21.0)
        section.page_height = Cm(29.7)
        section.left_margin = Cm(2.0)
        section.right_margin = Cm(2.0)
        section.top_margin = Cm(2.0)
        section.bottom_margin = Cm(2.0)
        file_no = str(obj.file_no or "").strip()
        header = section.header.paragraphs[0]
        header.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        if file_no:
            docx_util.fonted_txt(header, file_no, font_size=12, bold=False)
        table = document.add_table(rows=11, cols=4)
        table.style = "Table Grid"
        table.alignment = WD_TABLE_ALIGNMENT.CENTER
        widths = (Cm(2.1), Cm(6.9), Cm(2.2), Cm(5.9))
        for row in table.rows:
            for idx, width in enumerate(widths):
                row.cells[idx].width = width

        def write_lines(cell, lines, bold=False, center=False, size=12, title_bold=False):
            cell.text = ""
            rows = list(lines or [""]) or [""]
            for i, line in enumerate(rows):
                para = cell.paragraphs[0] if i == 0 else cell.add_paragraph()
                para.alignment = WD_ALIGN_PARAGRAPH.CENTER if center else WD_ALIGN_PARAGRAPH.LEFT
                para.paragraph_format.space_before = Pt(0)
                para.paragraph_format.space_after = Pt(0)
                docx_util.fonted_txt(para, line, font_size=size, bold=bold or (title_bold and i == 0))
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER

        def write_cell(cell, text, bold=False, center=False, size=12):
            write_lines(cell, str(text or "").split("\n") or [""], bold=bold, center=center, size=size)

        def merge_row(row_idx):
            cell = table.cell(row_idx, 0)
            for col in range(1, 4):
                cell = cell.merge(table.cell(row_idx, col))
            return table.cell(row_idx, 0)

        write_cell(merge_row(0), "设计开发确认报告", bold=True, center=True, size=15)
        write_cell(table.cell(1, 0), "项目名称", bold=True, center=True)
        write_cell(table.cell(1, 1), obj.product_name or "")
        write_cell(table.cell(1, 2), "项目编号", bold=True, center=True)
        write_cell(table.cell(1, 3), obj.product_code or "")
        write_cell(table.cell(2, 0), "编制人", bold=True, center=True)
        write_cell(table.cell(2, 1), content.get("author") or "")
        write_cell(table.cell(2, 2), "提交日期", bold=True, center=True)
        write_cell(table.cell(2, 3), content.get("submit_date") or "")
        write_cell(table.cell(3, 0), "预期用途", bold=True, center=True)
        use_cell = table.cell(3, 1)
        for col in range(2, 4):
            use_cell = use_cell.merge(table.cell(3, col))
        write_cell(table.cell(3, 1), content.get("intended_use") or "", size=10.5)
        write_lines(merge_row(4), _numbered_lines(content.get("plan") or "", "、"), title_bold=True)
        write_lines(merge_row(5), _numbered_lines(content.get("duties") or "", "、"), title_bold=True)
        analysis_cell = merge_row(6)
        self._write_analysis(analysis_cell, content)
        write_lines(merge_row(7), _numbered_lines(content.get("conclusion") or "", ". "), title_bold=True)
        write_cell(merge_row(8), content.get("leftover") or "")
        review = "设计开发确认评审意见：\n" + _choice_text(content.get("review_choice"), content.get("review_reason"))
        write_cell(merge_row(9), review)
        approve_cell = merge_row(10)
        write_lines(approve_cell, [
            "审批意见：",
            _choice_text(content.get("approve_choice"), content.get("approve_reason")),
            f"签字：{content.get('sign') or ''}              日期：{content.get('sign_date') or ''}",
        ])
        approve_cell.paragraphs[-1].alignment = WD_ALIGN_PARAGRAPH.RIGHT
        document.save(output)
        output.seek(0)

    def _write_analysis(self, cell, content):
        cell.text = ""
        lines = _analysis_lines(content.get("analysis") or "")
        charts = list(content.get("images_before") or [])
        risks = list(content.get("images_after") or [])
        first = True

        def add_line(text, bold=False, center=False):
            nonlocal first
            para = cell.paragraphs[0] if first else cell.add_paragraph()
            first = False
            para.alignment = WD_ALIGN_PARAGRAPH.CENTER if center else WD_ALIGN_PARAGRAPH.LEFT
            para.paragraph_format.space_before = Pt(0)
            para.paragraph_format.space_after = Pt(0)
            docx_util.fonted_txt(para, text, font_size=12, bold=bold)

        for index, line in enumerate(lines):
            add_line(line, bold=(index == 0))
            body = _strip_bullet(line).strip()
            if body.startswith("用户测试") and charts:
                self._add_picture(cell, charts[0])
            if body.startswith("现场测试") and len(charts) > 1:
                self._add_picture(cell, charts[1])
        if risks:
            add_line("初始风险分布", center=True)
            self._add_picture(cell, risks[0])
        if len(risks) > 1:
            add_line("采取措施后风险分布", center=True)
            self._add_picture(cell, risks[1])
        cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.TOP

    def _add_picture(self, cell, item):
        raw = str(item or "")
        if not raw.strip():
            return
        if "," in raw and raw.strip().startswith("data:"):
            raw = raw.split(",", 1)[1]
        try:
            blob = base64.b64decode(raw)
        except Exception:
            return
        pic = cell.add_paragraph()
        pic.alignment = WD_ALIGN_PARAGRAPH.CENTER
        try:
                pic.add_run().add_picture(BytesIO(blob), width=Cm(12.0))
        except Exception:
            logger.exception("ddcr image export failed")
