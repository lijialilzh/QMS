#!/usr/bin/env python
# encoding: utf-8

# 全局视图一键导入。只新增文档，不改各列表原有导入、打开、导出。
# 详见 docs/function_docs/107_一键导入.md。

import copy
import csv
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
from io import BytesIO, StringIO

from docx import Document
from docx.table import Table as DocxTable
from docx.text.paragraph import Paragraph
from openpyxl import Workbook, load_workbook
from sqlalchemy import func, select

from ..model.prod_cst import ProdCst
from ..model.prod_dhf import ProdDhf
from ..model.prod_haz import ProdHaz
from ..model.prod_rcm import ProdRcm
from ..model.prod_runtime_env import ProdRuntimeEnv
from ..model.product import Product
from ..model.project_member import ProjectMember
from ..model.project_timeline import ProjectTimelineRow
from ..model.prod_algo_chapter import ProdAlgoChapter
from ..model.srs_doc import SrsDoc
from ..obj import Resp
from ..utils.i18n import ts
from ..utils.sql_ctx import db
from .serv_utils.word_section_import import fill_sections_from_docx
from .serv_archive import mark as archive_mark, reset_importing, set_importing

logger = logging.getLogger(__name__)

WORD_EXTS = {".doc", ".docx"}
EXCEL_EXTS = {".xls", ".xlsx", ".xlsm", ".csv"}
DELETED_SRS_VERSION_PREFIX = "__deleted_srs__"
FAIL_FILE_ROOT = os.path.join("data.trace_import", "fail")

PREREQS = [
    ("时间逻辑线", ProjectTimelineRow, "prod_id"),
    ("运行环境", ProdRuntimeEnv, "prod_id"),
    ("DHF", ProdDhf, "prod_id"),
    ("参与人员", ProjectMember, "prod_id"),
    ("产品HAZ", ProdHaz, "prod_id"),
    ("产品RCM", ProdRcm, "prod_id"),
    ("产品THREAT", ProdCst, "prod_id"),
]


class MemUpload:
    def __init__(self, filename, data):
        self.filename = filename
        self._data = data or b""

    async def read(self):
        return self._data


def _ext(filename):
    name = str(filename or "").strip().lower()
    _, ext = os.path.splitext(name)
    return ext


def _base_name(filename):
    return os.path.basename(str(filename or "").replace("\\", "/"))


def _folder_from_name(filename):
    path = str(filename or "").replace("\\", "/").strip("/")
    parts = [p for p in path.split("/") if p]
    return parts[0] if len(parts) > 1 else ""


def _stem(filename):
    return os.path.splitext(_base_name(filename))[0]


def _norm(text):
    return re.sub(r"\s+", "", str(text or ""))


def _fail_dir(record_id):
    return os.path.join(FAIL_FILE_ROOT, str(int(record_id or 0)))


def _fail_path(record_id, filename):
    name = _base_name(filename)
    if not name or name in (".", ".."):
        return ""
    return os.path.join(_fail_dir(record_id), name)


def _version_of(filename):
    found = re.findall(r"(?<![A-Za-z0-9])A(\d+)(?![A-Za-z0-9])", _stem(filename), flags=re.I)
    if found:
        return f"A{found[-1]}"
    return "A0"


def _soffice():
    for path in ("/usr/bin/soffice", "/usr/bin/libreoffice", "/usr/local/bin/soffice"):
        if os.path.isfile(path):
            return path
    try:
        out = subprocess.run(["which", "soffice"], capture_output=True, timeout=3)
        if out.returncode == 0:
            return "soffice"
    except Exception:
        pass
    return None


def _convert(data, src_ext, dst_ext):
    soffice = _soffice()
    if not soffice:
        raise RuntimeError("无法转换该文件")
    tmp = tempfile.mkdtemp(prefix="qms_oci_")
    try:
        src = os.path.join(tmp, f"src{src_ext}")
        with open(src, "wb") as fh:
            fh.write(data)
        subprocess.run(
            [soffice, "--headless", "--convert-to", dst_ext.lstrip("."), "--outdir", tmp, src],
            capture_output=True, timeout=120, check=True,
        )
        out = os.path.join(tmp, f"src{dst_ext}")
        if not os.path.isfile(out):
            raise RuntimeError("无法转换该文件")
        with open(out, "rb") as fh:
            return fh.read()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _to_docx(filename, data):
    ext = _ext(filename)
    if ext == ".docx":
        return data, os.path.splitext(os.path.basename(filename))[0] + ".docx"
    if ext == ".doc":
        return _convert(data, ".doc", ".docx"), os.path.splitext(os.path.basename(filename))[0] + ".docx"
    raise RuntimeError("格式与该列表不符")


def _book_to_xlsx(rows_by_sheet):
    wb = Workbook()
    first = True
    for title, rows in rows_by_sheet:
        ws = wb.active if first else wb.create_sheet()
        first = False
        ws.title = (title or "Sheet1")[:31]
        for row in rows:
            ws.append(list(row))
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _csv_to_xlsx(data):
    text = None
    for enc in ("utf-8-sig", "utf-8", "gbk"):
        try:
            text = data.decode(enc)
            break
        except Exception:
            continue
    if text is None:
        raise RuntimeError("无法转换该文件")
    rows = [row for row in csv.reader(StringIO(text))]
    return _book_to_xlsx([("Sheet1", rows)])


def _xls_to_xlsx(data):
    import xlrd
    book = xlrd.open_workbook(file_contents=data)
    sheets = []
    for sheet in book.sheets():
        rows = []
        for r in range(sheet.nrows):
            rows.append([_cell_text(sheet.cell_value(r, c)) for c in range(sheet.ncols)])
        sheets.append((sheet.name, rows))
    return _book_to_xlsx(sheets or [("Sheet1", [])])


def _xlsm_to_xlsx(data):
    book = load_workbook(BytesIO(data), data_only=True)
    sheets = []
    for sheet in book.worksheets:
        rows = []
        for row in sheet.iter_rows(values_only=True):
            rows.append([_cell_text(v) for v in row])
        sheets.append((sheet.title, rows))
    return _book_to_xlsx(sheets or [("Sheet1", [])])


def _to_xlsx(filename, data):
    ext = _ext(filename)
    name = os.path.splitext(os.path.basename(filename))[0] + ".xlsx"
    if ext == ".xlsx":
        return data, name
    if ext == ".csv":
        return _csv_to_xlsx(data), name
    if ext == ".xls":
        return _xls_to_xlsx(data), name
    if ext == ".xlsm":
        return _xlsm_to_xlsx(data), name
    raise RuntimeError("格式与该列表不符")


def _cell_text(value):
    if value is None:
        return ""
    return re.sub(r"\s+", " ", str(value).strip())


def _cyber_cap_text(value):
    if value is None:
        return ""
    return str(value).replace("\r\n", "\n").strip()


def _cyber_cap_merged_value(ws, coord):
    cell = ws[coord]
    for merged in ws.merged_cells.ranges:
        if cell.coordinate in merged:
            return ws.cell(merged.min_row, merged.min_col).value
    return cell.value


def _cyber_cap_cells(data):
    from .serv_cyber_cap_doc import SCHEMA, SHEET_NAME
    book = load_workbook(BytesIO(data), data_only=True)
    if SHEET_NAME not in book.sheetnames:
        raise RuntimeError("工作表与模板不符")
    ws = book[SHEET_NAME]
    coords = []
    for section in SCHEMA.get("sections") or []:
        for item in section.get("items") or []:
            if item.get("kind") == "qa":
                if item.get("answer_cell"):
                    coords.append(item["answer_cell"])
                if item.get("note_cell"):
                    coords.append(item["note_cell"])
            elif item.get("kind") == "remark" and item.get("cell"):
                coords.append(item["cell"])
    for coord in SCHEMA.get("rdmp_cells") or []:
        if coord not in coords:
            coords.append(coord)
    if not coords:
        raise RuntimeError("工作表与模板不符")
    return {"cells": {coord: _cyber_cap_text(_cyber_cap_merged_value(ws, coord)) for coord in coords}}


def _sheet_rows(data):
    book = load_workbook(BytesIO(data), data_only=True)
    ws = book[book.sheetnames[0]]
    rows = []
    max_col = min(max(ws.max_column or 1, 9), 20)
    for r in range(1, ws.max_row + 1):
        values = []
        for c in range(1, max_col + 1):
            values.append(_cyber_cap_text(_cyber_cap_merged_value(ws, ws.cell(r, c).coordinate)))
        rows.append(values)
    return rows


def _deq_excel_content(data):
    from .serv_deq_doc import _HEADER
    rows = _sheet_rows(data)
    header_idx = next((i for i, row in enumerate(rows) if row and _norm(row[0]) == "序号" and any("名称" in _norm(x) for x in row)), -1)
    if header_idx < 0:
        raise RuntimeError("表头与模板不符")
    out = [list(_HEADER)]
    width = len(_HEADER)
    for row in rows[header_idx + 1:]:
        cells = [(row[i] if i < len(row) else "") for i in range(width)]
        if any(cells):
            out.append(cells)
    if len(out) <= 1:
        raise RuntimeError("表头与模板不符")
    return {"rows": out}


def _teq_excel_content(data):
    from .serv_teq_doc import _HEADER
    rows = _sheet_rows(data)
    header_idx = next((i for i, row in enumerate(rows) if row and _norm(row[0]) == "序号" and any("名称" in _norm(x) for x in row)), -1)
    if header_idx < 0:
        raise RuntimeError("表头与模板不符")
    out = [list(_HEADER)]
    width = len(_HEADER)
    for row in rows[header_idx + 1:]:
        cells = [(row[i] if i < len(row) else "") for i in range(width)]
        if any(cells):
            out.append(cells)
    if len(out) <= 1:
        raise RuntimeError("表头与模板不符")
    return {"rows": out}


def _crr_label_value(rows, label):
    want = _norm(label)
    for row in rows:
        for i, cell in enumerate(row):
            if _norm(cell) != want:
                continue
            for nxt in row[i + 1:]:
                text = str(nxt or "").strip()
                if text and _norm(text) not in (want, "检查日期", "审核人", "被审核人", "审核依据", "代码地址"):
                    return text
    return ""


def _crr_excel_content(data):
    rows = _sheet_rows(data)
    header_idx = next((i for i, row in enumerate(rows) if row and _norm(row[0]) == "编号" and any("问题" in _norm(x) for x in row)), -1)
    if header_idx < 0:
        raise RuntimeError("表头与模板不符")
    checklist = [["编号", "问题", "是", "否", "不适用", "备注"]]
    categories = ("结构", "文档", "变量", "算法操作", "循环和分支")
    for row in rows[header_idx + 1:]:
        first = str(row[0] if row else "").strip()
        if first.startswith("结论"):
            break
        if not any(str(x or "").strip() for x in row):
            continue
        if _norm(first) in categories:
            checklist.append([first, "", "", "", "", ""])
            continue
        checklist.append([
            first,
            str(row[1] if len(row) > 1 else "").strip(),
            str(row[3] if len(row) > 3 else "").strip(),
            str(row[4] if len(row) > 4 else "").strip(),
            str(row[5] if len(row) > 5 else "").strip(),
            str(row[6] if len(row) > 6 else "").strip(),
        ])
    conclusion = ""
    for row in rows:
        text = " ".join(str(x or "") for x in row)
        if "结论" not in text:
            continue
        for name in ("有条件通过", "不通过", "通过"):
            if name in text and ("☑" in text or "√" in text or "■" in text or "✓" in text):
                conclusion = name
                break
        if conclusion:
            break
    return {
        "code_url": _crr_label_value(rows, "代码地址"),
        "check_date": _crr_label_value(rows, "检查日期"),
        "auditee": _crr_label_value(rows, "被审核人"),
        "auditor": _crr_label_value(rows, "审核人"),
        "basis": _crr_label_value(rows, "审核依据") or "《代码管理制度》",
        "checklist": checklist,
        "conclusion": conclusion,
    }


def _excel_tables(data):
    book = load_workbook(BytesIO(data), data_only=True)
    tables = []
    for sheet in book.worksheets:
        rows = []
        for row in sheet.iter_rows(values_only=True):
            values = [_cell_text(v) for v in row]
            if any(values):
                rows.append(values)
        if rows:
            tables.append({"title": sheet.title, "rows": rows})
    return tables


def _word_tables_and_paras(data):
    docx = Document(BytesIO(data))
    tables = []
    paras = []
    for child in docx.element.body.iterchildren():
        tag = str(child.tag).lower()
        if tag.endswith("}p"):
            text = (Paragraph(child, docx._body).text or "").strip()
            if text:
                paras.append(text)
        elif tag.endswith("}tbl"):
            rows = []
            table = DocxTable(child, docx._body)
            for row in table.rows:
                values = []
                prev = None
                for cell in row.cells:
                    tc = cell._tc
                    if prev is not None and tc is prev:
                        values.append("")
                    else:
                        values.append(_cell_text(cell.text))
                    prev = tc
                if any(values):
                    rows.append(values)
            if rows:
                tables.append({"title": "", "rows": rows})
    return tables, paras, docx


def _md5_part(filename):
    stem = _norm(_stem(filename))
    if "MD5值附件" in stem:
        return "attachment"
    if "MD5值" in stem and "评审记录" in stem:
        return "review"
    return ""


def _str_compat(filename):
    stem = _norm(_stem(filename))
    return "软件测试报告" in stem and "兼容性测试" in stem


def _word_blocks(data):
    docx = Document(BytesIO(data))
    blocks = []
    for child in docx.element.body.iterchildren():
        tag = str(child.tag).lower()
        if tag.endswith("}p"):
            text = _cell_text(Paragraph(child, docx._body).text)
            if text:
                blocks.append(("p", text))
        elif tag.endswith("}tbl"):
            rows = []
            table = DocxTable(child, docx._body)
            for row in table.rows:
                values = []
                prev = None
                for cell in row.cells:
                    tc = cell._tc
                    if prev is not None and tc is prev:
                        values.append("")
                    else:
                        values.append(_cell_text(cell.text))
                    prev = tc
                if any(values):
                    rows.append(values)
            if rows:
                blocks.append(("tbl", rows))
    return blocks


def _attachment_parts(data):
    parts = {}
    current = ""
    for kind, value in _word_blocks(data):
        if kind == "p":
            title = _norm(value)
            hit = ""
            for token in ("确认安装包信息", "验证获取MD5", "确认产品信息", "概述"):
                if token in title and len(title) <= 24:
                    hit = token
                    break
            if hit:
                current = hit
                parts.setdefault(current, {"body": [], "tables": []})
                continue
            if current:
                parts[current]["body"].append(value)
        elif current:
            parts[current]["tables"].append(value)
    return parts


def _review_tables(data):
    content_tbl = None
    person_tbl = None
    for kind, value in _word_blocks(data):
        if kind != "tbl" or not value:
            continue
        head = _norm("".join(value[0]))
        if "评审内容" in head and content_tbl is None:
            content_tbl = value
        elif ("参评" in head or "人员角色" in head or "评审时间" in head) and person_tbl is None:
            person_tbl = value
    return content_tbl, person_tbl


def _fill_content(content, filename, data, fmt):
    content = copy.deepcopy(content) if isinstance(content, dict) else {}
    if fmt == "docx":
        tables, paras, docx = _word_tables_and_paras(data)
        if isinstance(content.get("sections"), list) and content.get("sections"):
            fill_sections_from_docx(content, docx)
            _copy_body_to_text(content)
            return content
    else:
        tables = _excel_tables(data)
        paras = []
        if isinstance(content.get("sections"), list) and content.get("sections"):
            _fill_sections_from_tables(content, tables)
            return content
    _overlay_plain(content, tables, paras)
    return content


def _copy_body_to_text(content):
    def walk(items):
        for section in items or []:
            if not isinstance(section, dict):
                continue
            if section.get("body") and not section.get("text"):
                section["text"] = section.get("body")
            walk(section.get("children") or [])
    walk((content or {}).get("sections") or [])


def _fill_sections_from_tables(content, tables):
    sections = []

    def walk(items):
        for section in items or []:
            if isinstance(section, dict):
                sections.append(section)
                walk(section.get("children") or [])

    walk(content.get("sections") or [])
    used = set()
    for table in tables:
        title = _norm(table.get("title"))
        hit = None
        if title:
            hit = next((s for s in sections if _norm(s.get("title")) == title or title in _norm(s.get("title"))), None)
        if hit is None:
            hit = next((s for s in sections if s.get("ref_type") not in ("cover", "revision", "basic_info") and id(s) not in used), None)
        if hit is None:
            continue
        used.add(id(hit))
        hit["tables"] = [table.get("rows") or []]
        hit["body"] = hit.get("body") or ""


def _overlay_plain(content, tables, paras):
    rows = (tables[0].get("rows") if tables else []) or []
    if isinstance(content.get("rows"), list) and rows:
        content["rows"] = rows
    if isinstance(content.get("checklist"), list):
        hit = next((t.get("rows") for t in tables if t.get("rows") and any("问题" in str(c) for c in (t["rows"][0] or []))), None)
        if hit:
            content["checklist"] = hit
    if isinstance(content.get("assets"), list) and rows:
        content["assets"] = rows
    if isinstance(content.get("result_rows"), list):
        hit = next((t.get("rows") for t in tables if t.get("rows") and any("因素" in str(c) for c in (t["rows"][0] or []))), None)
        if hit:
            content["result_rows"] = hit
    labels = {
        "编写人": "author", "编写日期": "write_date", "审核人": "auditor",
        "模型名称": "model_name", "测试模型名称": "model_name", "测试集": "test_set",
        "测试方法": "method", "测试时间": "test_time", "训练时间": "train_time",
        "硬件环境": "hw_env", "软件环境": "sw_env", "结论": "conclusion",
        "代码地址": "code_url", "检查日期": "check_date", "被审核人": "auditee",
    }
    for table in tables:
        for row in table.get("rows") or []:
            if len(row) < 2:
                continue
            key = labels.get(str(row[0] or "").strip())
            if key and key in content and str(row[1] or "").strip():
                content[key] = str(row[1]).strip()
    if paras and isinstance(content.get("desc"), str) and not str(content.get("desc") or "").strip():
        content["desc"] = "\n".join(paras)


async def _call(fn, *args, **kwargs):
    ret = fn(*args, **kwargs)
    if hasattr(ret, "__await__"):
        return await ret
    return ret


def _ok(resp):
    return resp is not None and getattr(resp, "code", 0) == 1


def _msg(resp, fallback="导入失败"):
    return (getattr(resp, "msg", None) or fallback) if resp is not None else fallback


def _as_bool(value):
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def _new_id(resp):
    data = getattr(resp, "data", None)
    if data is None:
        return 0
    if isinstance(data, dict):
        return int(data.get("id") or 0)
    return int(getattr(data, "id", 0) or 0)


class Server(object):

    def check_prereq(self, product_id: int):
        if not product_id:
            return Resp.resp_err(msg="请选择产品和完整版本")
        product = db.session.execute(select(Product).where(Product.id == product_id)).scalars().first()
        if not product:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        missing = []
        for name, model, field in PREREQS:
            count = db.session.execute(
                select(func.count()).select_from(model).where(getattr(model, field) == product_id)
            ).scalar() or 0
            if count <= 0:
                missing.append(name)
        return Resp.resp_ok(data={"ready": not missing, "missing": missing})

    def preview(self, product_id: int, filenames, archive_only=False):
        ready = self.check_prereq(product_id)
        if not _ok(ready):
            return ready
        if not _as_bool(archive_only) and not ready.data.get("ready"):
            return Resp.resp_err(msg="请先补齐：" + "、".join(ready.data.get("missing") or []))
        catalog = self._catalog(product_id)
        rows = [self._preview_one(name, catalog) for name in (filenames or [])]
        return Resp.resp_ok(data={"rows": rows})

    async def import_files(self, product_id: int, files, folder_name: str = "", record_id: int = 0, archive_only=False):
        archive = _as_bool(archive_only)
        if record_id:
            from ..model.doc_record import DocImportRecord
            rec = db.session.execute(select(DocImportRecord).where(DocImportRecord.id == record_id)).scalars().first()
            if rec:
                archive = bool(getattr(rec, "archive_only", 0))
        ready = self.check_prereq(product_id)
        if not _ok(ready):
            return ready
        if not archive and not ready.data.get("ready"):
            return Resp.resp_err(msg="请先补齐：" + "、".join(ready.data.get("missing") or []))
        catalog = self._catalog(product_id)
        folder = str(folder_name or "").strip()
        retry_names = None
        if record_id:
            retry_names = self._retry_names(record_id, product_id)
            if retry_names is None:
                return Resp.resp_err(msg=ts("msg_obj_null"))
        items = []
        for file in files or []:
            raw_name = getattr(file, "filename", "") or ""
            if not folder:
                folder = _folder_from_name(raw_name)
            filename = _base_name(raw_name)
            data = await file.read()
            if retry_names is not None and filename not in retry_names:
                continue
            items.append((filename, data))
        if record_id and not items:
            return Resp.resp_err(msg="文件名与失败文件不一致")
        def _order(name):
            stem = _norm(_stem(name))
            if "需求规格说明" in stem:
                return 0
            if "软件测试报告" in stem and "兼容性测试" not in stem:
                return 1
            if _str_compat(name):
                return 2
            if "安装维护手册" in stem and "MD5" not in stem:
                return 3
            return 4
        self._new_imm_ids = set()
        self._archive = archive
        items.sort(key=lambda x: (_order(x[0]), x[0]))
        token = set_importing(archive)
        rows = []
        try:
            for filename, data in items:
                rows.append(await self._import_one(product_id, filename, data, catalog))
        finally:
            reset_importing(token)
            self._archive = False
        if record_id:
            updated = self._update_record(record_id, product_id, rows)
            if not _ok(updated):
                return updated
            rec_id = record_id
        else:
            rec_id = self._save_record(product_id, rows, folder, archive)
        if rec_id:
            self._sync_fail_files(rec_id, items, rows)
        return Resp.resp_ok(data={"rows": rows, "record_id": rec_id or 0})

    async def retry_saved(self, record_id: int):
        from ..model.doc_record import DocImportRecord
        if not record_id:
            return Resp.resp_err(msg=ts("msg_err_param"))
        rec = db.session.execute(select(DocImportRecord).where(DocImportRecord.id == record_id)).scalars().first()
        if not rec:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        names = self._retry_names(record_id, rec.product_id) or set()
        files = []
        for name in names:
            path = _fail_path(record_id, name)
            if not path or not os.path.isfile(path):
                continue
            with open(path, "rb") as fh:
                files.append(MemUpload(name, fh.read()))
        if not files:
            return Resp.resp_err(msg="请重新选择文件")
        return await self.import_files(rec.product_id, files, rec.folder_name or "", record_id, getattr(rec, "archive_only", 0))

    def list_import_records(self, page_index: int = 0, page_size: int = 100, product_id: int = 0):
        from ..model.doc_record import DocImportRecord
        from ..api import CtxUser
        op_user = CtxUser.get()
        op_name = (op_user.nick_name or op_user.name or "") if op_user else ""
        is_admin = bool(op_user and (op_user.id == 1 or (op_user.role_code or "") in ("root", "dqa")))
        where = [] if is_admin else [DocImportRecord.operator == op_name]
        if product_id:
            where.append(DocImportRecord.product_id == product_id)
        total = db.session.execute(select(func.count(DocImportRecord.id)).where(*where)).scalar() or 0
        recs = db.session.execute(
            select(DocImportRecord).where(*where).order_by(DocImportRecord.id.desc())
            .offset(page_index * page_size).limit(page_size)
        ).scalars().all()
        from ..obj import Page
        return Resp.resp_ok(data=Page(total=total, rows=[{
            "id": r.id, "product_id": r.product_id or 0, "product_name": r.product_name or "", "full_version": r.full_version or "",
            "doc_count": r.doc_count or 0, "success_count": r.success_count or 0,
            "skip_count": r.skip_count or 0, "fail_count": r.fail_count or 0,
            "doc_names": r.doc_names or "", "operator": r.operator or "",
            "folder_name": getattr(r, "folder_name", None) or "",
            "archive_only": int(getattr(r, "archive_only", 0) or 0),
            "result_detail": getattr(r, "result_detail", None) or "",
            "has_saved_files": self._has_saved_files(r.id),
            "create_time": str(r.create_time or ""),
        } for r in recs], page_index=page_index, page_size=page_size))

    def delete_import_record(self, rec_id: int):
        from ..model.doc_record import DocImportRecord
        if not rec_id:
            return Resp.resp_err(msg=ts("msg_err_param"))
        rec = db.session.execute(select(DocImportRecord).where(DocImportRecord.id == rec_id)).scalars().first()
        if not rec:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        db.session.delete(rec)
        db.session.commit()
        self._clear_fail_files(rec_id)
        return Resp.resp_ok()

    def _save_record(self, product_id, rows, folder_name="", archive_only=False):
        from ..model.doc_record import DocImportRecord
        from ..api import CtxUser
        try:
            product = db.session.execute(select(Product).where(Product.id == product_id)).scalars().first()
            op_user = CtxUser.get()
            op_name = (op_user.nick_name or op_user.name or "") if op_user else ""
            names = "、".join([str(r.get("filename") or "") for r in (rows or []) if r.get("filename")])
            detail = [{
                "filename": r.get("filename") or "",
                "title": r.get("title") or "",
                "status": r.get("status") or "",
                "msg": r.get("msg") or ("数据已存在" if r.get("status") == "跳过" else (r.get("status") if r.get("status") in ("失败", "未匹配") else "")),
            } for r in (rows or [])]
            rec = DocImportRecord(
                product_id=product_id,
                product_name=(product.name if product else "") or "",
                full_version=(product.full_version if product else "") or "",
                doc_count=len(rows or []),
                success_count=sum(1 for r in (rows or []) if r.get("status") == "成功"),
                skip_count=sum(1 for r in (rows or []) if r.get("status") == "跳过"),
                fail_count=sum(1 for r in (rows or []) if r.get("status") in ("失败", "未匹配")),
                doc_names=names[:2048],
                folder_name=str(folder_name or "")[:256],
                archive_only=1 if archive_only else 0,
                result_detail=json.dumps(detail, ensure_ascii=False),
                operator=op_name,
            )
            db.session.add(rec)
            db.session.commit()
            return rec.id
        except Exception:
            logger.exception("")
            db.session.rollback()
        return 0

    def _has_saved_files(self, record_id):
        folder = _fail_dir(record_id)
        if not os.path.isdir(folder):
            return False
        return any(os.path.isfile(os.path.join(folder, name)) for name in os.listdir(folder))

    def _sync_fail_files(self, record_id, items, rows):
        data_map = {str(name or ""): data for name, data in (items or [])}
        folder = _fail_dir(record_id)
        try:
            os.makedirs(folder, exist_ok=True)
            for row in rows or []:
                name = str(row.get("filename") or "")
                path = _fail_path(record_id, name)
                if not path:
                    continue
                if row.get("status") in ("失败", "未匹配"):
                    data = data_map.get(name)
                    if data is None:
                        continue
                    with open(path, "wb") as fh:
                        fh.write(data)
                elif os.path.isfile(path):
                    os.remove(path)
            if os.path.isdir(folder) and not os.listdir(folder):
                os.rmdir(folder)
        except Exception:
            logger.exception("")

    def _clear_fail_files(self, record_id):
        folder = _fail_dir(record_id)
        if os.path.isdir(folder):
            shutil.rmtree(folder, ignore_errors=True)

    def _retry_names(self, record_id, product_id):
        from ..model.doc_record import DocImportRecord
        rec = db.session.execute(select(DocImportRecord).where(DocImportRecord.id == record_id)).scalars().first()
        if not rec or rec.product_id != product_id:
            return None
        try:
            detail = json.loads(rec.result_detail or "[]")
        except Exception:
            detail = []
        if not isinstance(detail, list):
            detail = []
        return {
            str(item.get("filename") or "")
            for item in detail
            if isinstance(item, dict) and item.get("status") in ("失败", "未匹配") and item.get("filename")
        }

    def _update_record(self, record_id, product_id, rows):
        from ..model.doc_record import DocImportRecord
        rec = db.session.execute(select(DocImportRecord).where(DocImportRecord.id == record_id)).scalars().first()
        if not rec or rec.product_id != product_id:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        try:
            detail = json.loads(rec.result_detail or "[]")
        except Exception:
            detail = []
        if not isinstance(detail, list):
            detail = []
        by_name = {str(item.get("filename") or ""): item for item in detail if isinstance(item, dict)}
        for row in rows or []:
            name = str(row.get("filename") or "")
            item = {
                "filename": name,
                "title": row.get("title") or "",
                "status": row.get("status") or "",
                "msg": row.get("msg") or ("数据已存在" if row.get("status") == "跳过" else (row.get("status") if row.get("status") in ("失败", "未匹配") else "")),
            }
            if name in by_name:
                by_name[name].update(item)
            else:
                detail.append(item)
                by_name[name] = item
        rec.doc_count = len(detail)
        rec.success_count = sum(1 for item in detail if item.get("status") == "成功")
        rec.skip_count = sum(1 for item in detail if item.get("status") == "跳过")
        rec.fail_count = sum(1 for item in detail if item.get("status") in ("失败", "未匹配"))
        rec.result_detail = json.dumps(detail, ensure_ascii=False)
        db.session.commit()
        return Resp.resp_ok()

    def _preview_one(self, filename, catalog):
        info = self._match(filename, catalog)
        version = _version_of(filename)
        if not info:
            return {"filename": filename, "title": "", "version": version, "status": "未匹配", "msg": "未匹配"}
        kind = self._file_kind(filename)
        allowed = info.get("formats") or [info.get("format")]
        if kind not in allowed:
            return {"filename": filename, "title": info["title"], "version": version, "status": "失败", "msg": "格式与该列表不符"}
        return {"filename": filename, "title": info["title"], "version": version, "status": "待导入", "msg": ""}

    async def _import_one(self, product_id, filename, data, catalog):
        preview = self._preview_one(filename, catalog)
        if preview["status"] != "待导入":
            return preview
        info = self._match(filename, catalog)
        if not self._can_edit(info):
            preview.update({"status": "失败", "msg": "无权限"})
            return preview
        version = preview["version"]
        try:
            if self._file_kind(filename) == "docx":
                payload, save_name = _to_docx(filename, data)
            else:
                payload, save_name = _to_xlsx(filename, data)
            resp = await self._write(product_id, version, info, save_name, payload)
        except Exception as exc:
            logger.exception("")
            preview.update({"status": "失败", "msg": str(exc) or "导入失败"})
            return preview
        if _ok(resp):
            if getattr(self, "_archive", False):
                self._mark_archive(info, resp)
            preview.update({"status": "成功", "msg": ""})
            return preview
        msg = _msg(resp)
        if "已存在" in msg or msg == ts("msg_obj_exist"):
            preview.update({"status": "跳过", "msg": "数据已存在"})
            return preview
        preview.update({"status": "失败", "msg": msg})
        return preview

    def _mark_archive(self, info, resp):
        key = (info or {}).get("key") or ""
        if not key or key == "srs_trace":
            return
        doc_id = _new_id(resp)
        if doc_id:
            archive_mark(key, doc_id)

    def _file_kind(self, filename):
        ext = _ext(filename)
        if ext in WORD_EXTS:
            return "docx"
        if ext in EXCEL_EXTS:
            return "xlsx"
        return ""

    def _can_edit(self, info):
        from ..api import CtxPerm
        perms = CtxPerm.get() or set()
        return info.get("edit_perm") in perms

    def _match(self, filename, catalog):
        stem = _norm(_stem(filename))
        if not stem:
            return None
        if "附：评审记录" in stem or "附:评审记录" in stem:
            return None
        hits = []
        for item in catalog:
            if "评审记录" in stem and item.get("key") == "test_set":
                continue
            names = [_norm(item["title"])] + [_norm(x) for x in item.get("aliases") or []]
            best = max((n for n in names if n and n in stem), key=len, default="")
            if best:
                hits.append((len(best), item))
        if not hits:
            return None
        hits.sort(key=lambda x: x[0], reverse=True)
        top = hits[0][0]
        cands = [item for score, item in hits if score == top]
        if "模型" in stem:
            prefer = [x for x in cands if x.get("group") == "model"]
            if prefer:
                return prefer[0]
        if "数据" in stem:
            prefer = [x for x in cands if x.get("group") == "data"]
            if prefer:
                return prefer[0]
        return cands[0]

    def _catalog(self, product_id):
        items = []
        for key, title, fmt, perm, group in self._static_lists():
            formats = ["docx", "xlsx"] if key in ("deq_doc", "teq_doc", "crr_doc") else [fmt]
            aliases = []
            if key == "dem_doc":
                aliases = ["开发环境维护记说明"]
            elif key == "tem_doc":
                aliases = ["测试环境维护记录说明"]
            elif key == "imm_doc":
                aliases = ["MD5值附件", "MD5值-评审记录"]
            elif title == "设计开发输出评审":
                aliases = ["评审记录（设计开发输出）", "评审记录(设计开发输出)"]
            items.append({"key": key, "title": title, "format": fmt, "formats": formats, "edit_perm": perm, "group": group, "aliases": aliases})
        items.append({
            "key": "srs_trace", "title": "追溯分析", "format": "docx", "formats": ["docx"],
            "edit_perm": "srs_doc_edit", "group": "test", "aliases": ["软件可追溯性分析报告"],
        })
        items.extend(self._model_lists(product_id))
        items.extend(self._data_lists(product_id))
        items.extend(self._test_set_lists())
        return items

    def _static_lists(self):
        return [
            ("pir_doc", "产品立项报告", "docx", "pir_doc_edit", "product"),
            ("pdp_doc", "产品开发计划", "docx", "pdp_doc_edit", "product"),
            ("ddil_doc", "设计开发输入清单", "docx", "ddil_doc_edit", "product"),
            ("srs_doc", "需求规格说明", "docx", "srs_doc_edit", "product"),
            ("acc_doc", "产品验收记录", "docx", "acc_doc_edit", "product"),
            ("ddcr_doc", "设计开发确认报告", "docx", "ddcr_doc_edit", "product"),
            ("release_note", "产品发布说明", "docx", "release_note_edit", "product"),
            ("vuh_doc", "版本更新历史", "docx", "vuh_doc_edit", "product"),
            ("ptr_doc", "产品技术要求", "docx", "ptr_doc_edit", "product"),
            ("research_doc", "自研软件研究报告", "docx", "research_doc_edit", "product"),
            ("rmp_doc", "风险管理计划", "docx", "rmp_doc_edit", "product"),
            ("pha_doc", "初步危害分析清单", "docx", "pha_doc_edit", "product"),
            ("nsr_doc", "自研软件网络安全研究报告", "docx", "nsr_doc_edit", "product"),
            ("cyber_cap_doc", "网络安全能力分析", "xlsx", "cyber_cap_doc_edit", "product"),
            ("label_doc", "产品标签样稿", "docx", "label_doc_edit", "product"),
            ("nsmp_doc", "网络安全维护计划", "docx", "nsmp_doc_edit", "product"),
            ("risk_mgmt_doc", "风险管理报告", "docx", "risk_mgmt_doc_edit", "product"),
            ("train_record_doc", "培训记录表", "docx", "ftr_record_doc_edit", "product"),
            ("scm_doc", "软件配置管理计划", "docx", "scm_doc_edit", "dev"),
            ("scs_doc", "软件配置状态报告", "docx", "scs_doc_edit", "dev"),
            ("sd_doc", "软件开发计划", "docx", "sd_doc_edit", "dev"),
            ("sds_doc", "软件详细设计", "docx", "sds_doc_edit", "dev"),
            ("hld_doc", "软件概要设计", "docx", "hld_doc_edit", "dev"),
            ("dem_doc", "开发环境维护说明", "docx", "dem_doc_edit", "dev"),
            ("crr_doc", "代码审查记录", "docx", "crr_doc_edit", "dev"),
            ("dat_doc", "数据申请单", "docx", "dat_doc_edit", "dev"),
            ("deq_doc", "开发设备清单", "docx", "deq_doc_edit", "dev"),
            ("stp_doc", "软件测试计划", "docx", "stp_doc_edit", "test"),
            ("dat_doc", "数据申请单", "docx", "dat_doc_edit", "test"),
            ("bug_doc", "Bug管理及回归测试", "xlsx", "bug_doc_edit", "test"),
            ("str_doc", "软件测试报告", "docx", "str_doc_edit", "test"),
            ("tem_doc", "测试环境维护说明", "docx", "tem_doc_edit", "test"),
            ("imm_doc", "安装维护手册", "docx", "imm_doc_edit", "test"),
            ("ftr_doc", "现场测试规程", "docx", "ftr_doc_edit", "test"),
            ("ftr_record_doc", "现场测试记录", "docx", "ftr_record_doc_edit", "test"),
            ("utp_doc", "用户测试计划", "docx", "utp_doc_edit", "test"),
            ("utp_record_doc", "用户测试记录", "docx", "utp_record_doc_edit", "test"),
            ("utr_doc", "用户测试报告", "docx", "utr_doc_edit", "test"),
            ("teq_doc", "测试设备清单", "docx", "teq_doc_edit", "test"),
            ("cybersec_plan_doc", "网络安全风险管理计划", "docx", "cybersec_plan_doc_edit", "cyber"),
            ("cybersec_doc", "网络安全风险管理报告", "docx", "cybersec_doc_edit", "cyber"),
            ("qa_doc", "设计开发输出评审", "docx", "qa_file_edit", "qa"),
            ("qa_doc", "成品检验规程", "docx", "qa_file_edit", "qa"),
            ("qa_doc", "成品检验记录", "docx", "qa_file_edit", "qa"),
            ("qa_doc", "变更评估及关闭表", "docx", "qa_file_edit", "qa"),
            ("qa_doc", "变更申请表", "docx", "qa_file_edit", "qa"),
        ]

    def _chapters(self, product_id):
        return db.session.execute(
            select(ProdAlgoChapter).where(ProdAlgoChapter.prod_id == product_id).order_by(ProdAlgoChapter.sort_order, ProdAlgoChapter.id)
        ).scalars().all()

    def _model_lists(self, product_id):
        from .serv_model_doc import DOC_META, doc_format, doc_title, pick_module_base
        items = []
        seen = set()
        for doc_type, meta in DOC_META.items():
            title = (meta or {}).get("title") or doc_type
            items.append({
                "key": "model_doc", "title": title, "format": doc_format(doc_type),
                "edit_perm": "model_doc_edit", "group": "model", "doc_type": doc_type, "aliases": [],
            })
            seen.add(doc_type)
        for chapter in self._chapters(product_id):
            name = str(chapter.name or "").strip()
            if not name:
                continue
            for group in ("md_008", "md_009", "md_010", "md_011", "md_012", "md_013", "md_015"):
                base = pick_module_base(group, name)
                doc_type = f"{base}_m{chapter.id}"
                if doc_type in seen:
                    continue
                items.append({
                    "key": "model_doc", "title": doc_title(doc_type), "format": doc_format(doc_type),
                    "edit_perm": "model_doc_edit", "group": "model", "doc_type": doc_type, "aliases": [],
                })
        return items

    def _data_lists(self, product_id):
        from .serv_data_doc import DOC_META, doc_format, doc_title
        items = []
        for doc_type, meta in DOC_META.items():
            if doc_type in ("dd_016_qr", "dd_017_qr"):
                continue
            items.append({
                "key": "data_doc", "title": (meta or {}).get("title") or doc_type, "format": doc_format(doc_type),
                "edit_perm": "data_doc_edit", "group": "data", "doc_type": doc_type, "aliases": [],
            })
        for chapter in self._chapters(product_id):
            name = str(chapter.name or "").strip()
            if not name:
                continue
            for doc_type in (f"md_002_01_m{chapter.id}", f"dd_005_m{chapter.id}", f"dd_008_m{chapter.id}", f"dd_009_m{chapter.id}"):
                items.append({
                    "key": "data_doc", "title": doc_title(doc_type), "format": doc_format(doc_type),
                    "edit_perm": "data_doc_edit", "group": "data", "doc_type": doc_type, "aliases": [],
                })
            for base in ("dd_013_02", "dd_013_04", "dd_013_06"):
                doc_type = f"{base}_m{chapter.id}"
                items.append({
                    "key": "data_doc", "title": doc_title(doc_type), "format": doc_format(doc_type),
                    "edit_perm": "data_doc_edit", "group": "data", "doc_type": doc_type, "aliases": [],
                })
        return items

    def _test_set_lists(self):
        return [
            {"key": "test_set", "title": "单元测试用例", "format": "xlsx", "edit_perm": "test_set_edit", "group": "test", "stage": "单元测试", "aliases": ["单元测试"]},
            {"key": "test_set", "title": "集成测试用例", "format": "xlsx", "edit_perm": "test_set_edit", "group": "test", "stage": "集成测试", "aliases": ["集成测试"]},
            {"key": "test_set", "title": "系统测试用例", "format": "xlsx", "edit_perm": "test_set_edit", "group": "test", "stage": "系统测试", "aliases": ["系统测试"]},
            {"key": "test_set", "title": "用户测试用例", "format": "xlsx", "edit_perm": "test_set_edit", "group": "test", "stage": "用户测试", "aliases": ["用户测试用例"]},
        ]

    async def _write(self, product_id, version, info, filename, data):
        key = info["key"]
        upload = MemUpload(filename, data)
        if key == "srs_doc":
            from .serv_srs_doc import Server as S
            return await S().import_srs_doc_word(product_id, version, "", upload)
        if key == "sds_doc":
            from .serv_sds_doc import Server as S
            srs = db.session.execute(
                select(SrsDoc).where(
                    SrsDoc.product_id == product_id,
                    ~SrsDoc.version.like(f"{DELETED_SRS_VERSION_PREFIX}%"),
                ).order_by(SrsDoc.id.desc())
            ).scalars().all()
            same = next((x for x in srs if x.version == version), None)
            srs_id = (same or (srs[0] if srs else None))
            if not srs_id:
                return Resp.resp_err(msg="请先导入需求规格说明")
            return await S().import_sds_doc_word(product_id, srs_id.id, version, "", upload)
        if key == "hld_doc":
            from .serv_hld_doc import Server as S
            return await S().import_hld_doc_word(product_id, version, "", upload)
        if key == "scm_doc":
            from .serv_scm_doc import Server as S
            return await S().import_scm_doc_word(product_id, version, "", "", upload)
        if key == "scs_doc":
            from .serv_scs_doc import Server as S
            return await S().import_scs_doc_word(product_id, version, "", "", upload)
        if key == "risk_mgmt_doc":
            from .serv_risk_mgmt_doc import Server as S
            return await S().import_risk_mgmt_doc_word(product_id, version, "", "", upload)
        if key == "cybersec_doc":
            from .serv_cybersec_doc import Server as S
            return await S().import_cybersec_doc_word(product_id, version, "", "", upload)
        if key == "model_doc" and info.get("doc_type") in ("md_001", "md_021"):
            from .serv_model_doc import Server as S
            return await S().import_model_doc_word(product_id, info.get("doc_type"), version, "", "", upload)
        if key == "bug_doc":
            from .serv_bug_doc import Server as S
            from ..obj.tobj_bug_doc import BugDocForm
            return await S().add_bug_doc(BugDocForm(product_id=product_id, version=version), upload)
        if key == "test_set":
            from .serv_test_set import Server as S
            from ..obj.tobj_test_set import TestSetForm
            return await S().add_test_set(TestSetForm(product_id=product_id, stage=info.get("stage")), upload)
        if key == "srs_trace":
            return await self._write_trace_ref(product_id)
        if key == "imm_doc" and _md5_part(filename):
            return await self._write_imm_md5(product_id, version, filename, data)
        if key == "str_doc" and _str_compat(filename):
            return await self._write_str_compat(product_id, version, data)
        if key == "ddcr_doc":
            from .serv_ddcr_doc import Server as S
            return await S().import_ddcr_doc(product_id, version, data)
        if key == "ddil_doc":
            from .serv_ddil_doc import Server as S
            return await S().import_ddil_doc(product_id, version, data)
        if key == "qa_doc" and info.get("title") == "变更申请表":
            from .serv_qa_doc import Server as S
            return await S().import_change_request(product_id, version, data)
        if key == "cyber_cap_doc":
            return await self._write_cyber_cap(product_id, version, data)
        if key == "deq_doc" and self._file_kind(filename) == "xlsx":
            return await self._write_deq_excel(product_id, version, data)
        if key == "teq_doc" and self._file_kind(filename) == "xlsx":
            return await self._write_teq_excel(product_id, version, data)
        if key == "crr_doc" and self._file_kind(filename) == "xlsx":
            return await self._write_crr_excel(product_id, version, data)
        return await self._add_and_fill(product_id, version, info, filename, data)

    async def _write_cyber_cap(self, product_id, version, data):
        content = _cyber_cap_cells(data)
        from .serv_cyber_cap_doc import Server as S
        from ..obj.tobj_cyber_cap_doc import CyberCapDocForm
        added = await S().add_cyber_cap_doc(CyberCapDocForm(product_id=product_id, version=version))
        if not _ok(added):
            return added
        doc_id = _new_id(added)
        if not doc_id:
            return Resp.resp_err(msg="导入失败")
        updated = await S().update_cyber_cap_doc(CyberCapDocForm(id=doc_id, content=content))
        if not _ok(updated):
            return updated
        return added

    async def _write_deq_excel(self, product_id, version, data):
        content = _deq_excel_content(data)
        from .serv_deq_doc import Server as S
        from ..obj.tobj_deq_doc import DeqDocForm
        added = await S().add_deq_doc(DeqDocForm(product_id=product_id, version=version))
        if not _ok(added):
            return added
        doc_id = _new_id(added)
        if not doc_id:
            return Resp.resp_err(msg="导入失败")
        updated = await S().update_deq_doc(DeqDocForm(id=doc_id, content=content))
        if not _ok(updated):
            return updated
        return added

    async def _write_teq_excel(self, product_id, version, data):
        content = _teq_excel_content(data)
        from .serv_teq_doc import Server as S
        from ..obj.tobj_teq_doc import TeqDocForm
        added = await S().add_teq_doc(TeqDocForm(product_id=product_id, version=version))
        if not _ok(added):
            return added
        doc_id = _new_id(added)
        if not doc_id:
            return Resp.resp_err(msg="导入失败")
        updated = await S().update_teq_doc(TeqDocForm(id=doc_id, content=content))
        if not _ok(updated):
            return updated
        return added

    async def _write_crr_excel(self, product_id, version, data):
        content = _crr_excel_content(data)
        from .serv_crr_doc import Server as S
        from ..obj.tobj_crr_doc import CrrDocForm
        added = await S().add_crr_doc(CrrDocForm(product_id=product_id, version=version))
        if not _ok(added):
            return added
        doc_id = _new_id(added)
        if not doc_id:
            return Resp.resp_err(msg="导入失败")
        updated = await S().update_crr_doc(CrrDocForm(id=doc_id, content=content))
        if not _ok(updated):
            return updated
        return added

    async def _write_trace_ref(self, product_id):
        count = db.session.execute(
            select(func.count()).select_from(SrsDoc).where(
                SrsDoc.product_id == product_id,
                ~SrsDoc.version.like(f"{DELETED_SRS_VERSION_PREFIX}%"),
            )
        ).scalar() or 0
        if count <= 0:
            return Resp.resp_err(msg="请先导入需求规格说明")
        return Resp.resp_ok()

    async def _write_str_compat(self, product_id, version, data):
        from .serv_str_doc import Server as S, DEFAULT_STR_CONTENT
        from ..model.str_doc import StrDoc
        from ..obj.tobj_str_doc import StrDocForm
        row = db.session.execute(
            select(StrDoc).where(StrDoc.product_id == product_id, StrDoc.version == version)
        ).scalars().first()
        if not row:
            return Resp.resp_err(msg="请先导入软件测试报告")
        content = copy.deepcopy(row.content) if isinstance(row.content, dict) else {}
        sections = list(content.get("sections") or [])
        index = next((i for i, section in enumerate(sections) if isinstance(section, dict) and section.get("ref_type") == "attachment"), None)
        if index is None:
            template = next(
                (section for section in (DEFAULT_STR_CONTENT.get("sections") or []) if section.get("ref_type") == "attachment"),
                None,
            )
            if not template:
                return Resp.resp_err(msg="表头与模板不符")
            sections.append(copy.deepcopy(template))
            index = len(sections) - 1
        current = sections[index]
        if current.get("compat_imported"):
            return Resp.resp_err(msg="数据已存在")
        before = json.dumps(current, ensure_ascii=False, sort_keys=True)
        wrapper = {"sections": [copy.deepcopy(current)]}
        try:
            docx = Document(BytesIO(data))
        except Exception:
            return Resp.resp_err(msg="表头与模板不符")
        fill_sections_from_docx(wrapper, docx)
        filled = (wrapper.get("sections") or [None])[0]
        if not isinstance(filled, dict):
            return Resp.resp_err(msg="表头与模板不符")
        filled["ref_type"] = "attachment"
        filled["title"] = current.get("title") or "兼容性测试报告"
        filled["compat_imported"] = True
        after = json.dumps({k: v for k, v in filled.items() if k != "compat_imported"}, ensure_ascii=False, sort_keys=True)
        if after == before:
            return Resp.resp_err(msg="表头与模板不符")
        sections[index] = filled
        content["sections"] = sections
        updated = await S().update_str_doc(StrDocForm(id=row.id, content=content))
        if not _ok(updated):
            return updated
        return Resp.resp_ok()

    async def _write_imm_md5(self, product_id, version, filename, data):
        from .serv_imm_doc import Server as S
        from ..model.imm_doc import ImmDoc
        from ..obj.tobj_imm_doc import ImmDocForm
        row = db.session.execute(
            select(ImmDoc).where(ImmDoc.product_id == product_id, ImmDoc.version == version)
        ).scalars().first()
        if not row:
            return Resp.resp_err(msg="请先导入安装维护手册")
        if row.id not in getattr(self, "_new_imm_ids", set()):
            return Resp.resp_err(msg="数据已存在")
        content = copy.deepcopy(row.content) if isinstance(row.content, dict) else {}
        part = _md5_part(filename)
        if part == "attachment":
            parts = _attachment_parts(data)
            if not parts:
                return Resp.resp_err(msg="表头与模板不符")
            for section in content.get("sections") or []:
                if section.get("ref_type") != "md5_attachment":
                    continue
                for child in section.get("children") or []:
                    title = _norm(child.get("title"))
                    hit = next((token for token in ("确认安装包信息", "验证获取MD5", "确认产品信息", "概述") if token in title), "")
                    got = parts.get(hit) or {}
                    if got.get("body"):
                        child["body"] = "\n".join(got["body"])
                    if got.get("tables"):
                        child["tables"] = got["tables"]
        else:
            content_tbl, person_tbl = _review_tables(data)
            if not content_tbl:
                return Resp.resp_err(msg="表头与模板不符")
            for section in content.get("sections") or []:
                if section.get("ref_type") != "md5_review":
                    continue
                tables = list(section.get("tables") or [])
                if tables:
                    tables[0] = content_tbl
                else:
                    tables.append(content_tbl)
                if person_tbl:
                    if len(tables) > 1:
                        tables[1] = person_tbl
                    else:
                        tables.append(person_tbl)
                section["tables"] = tables
                section["title"] = "附件一 评审结论"
                section["body"] = ""
        updated = await S().update_imm_doc(ImmDocForm(id=row.id, content=content))
        if not _ok(updated):
            return updated
        return Resp.resp_ok()

    async def _add_and_fill(self, product_id, version, info, filename, data):
        spec = self._writer(info)
        if not spec:
            return Resp.resp_err(msg=ts("msg_err_param"))
        form_cls, server, add_name, update_name, model, extra = spec
        add_form = form_cls(product_id=product_id, version=version, **extra)
        added = await _call(getattr(server, add_name), add_form)
        if not _ok(added):
            return added
        doc_id = _new_id(added)
        if not doc_id:
            return Resp.resp_err(msg="导入失败")
        row = db.session.execute(select(model).where(model.id == doc_id)).scalars().first()
        if not row:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        content = _fill_content(getattr(row, "content", None) or {}, filename, data, info["format"])
        updated = await _call(getattr(server, update_name), form_cls(id=doc_id, content=content))
        if not _ok(updated):
            return updated
        if info.get("key") == "imm_doc" and not _md5_part(filename):
            self._new_imm_ids.add(doc_id)
        return added

    def _writer(self, info):
        key = info["key"]
        title = info["title"]
        if key == "qa_doc":
            from .serv_qa_doc import Server
            from ..obj.tobj_qa_doc import QaDocForm
            from ..model.qa_doc import QaDoc
            kind = {
                "设计开发输出评审": "output_review",
                "成品检验规程": "inspect_spec",
                "成品检验记录": "inspect_record",
                "变更评估及关闭表": "change_close",
                "变更申请表": "change_request",
            }.get(title)
            return QaDocForm, Server(), "add_qa_doc", "update_qa_doc", QaDoc, {"kind": kind}
        if key == "model_doc":
            from .serv_model_doc import Server
            from ..obj.tobj_model_doc import ModelDocForm
            from ..model.model_doc import ModelDoc
            return ModelDocForm, Server(), "add_model_doc", "update_model_doc", ModelDoc, {"doc_type": info.get("doc_type")}
        if key == "data_doc":
            from .serv_data_doc import Server
            from ..obj.tobj_data_doc import DataDocForm
            from ..model.data_doc import DataDoc
            return DataDocForm, Server(), "add_data_doc", "update_data_doc", DataDoc, {"doc_type": info.get("doc_type")}
        mapping = {
            "pir_doc": ("serv_pir_doc", "PirDocForm", "tobj_pir_doc", "PirDoc", "pir_doc", "add_pir_doc", "update_pir_doc"),
            "pdp_doc": ("serv_pdp_doc", "PdpDocForm", "tobj_pdp_doc", "PdpDoc", "pdp_doc", "add_pdp_doc", "update_pdp_doc"),
            "acc_doc": ("serv_acc_doc", "AccDocForm", "tobj_acc_doc", "AccDoc", "acc_doc", "add_acc_doc", "update_acc_doc"),
            "release_note": ("serv_release_note", "ReleaseNoteForm", "tobj_release_note", "ReleaseNote", "release_note", "add_release_note", "update_release_note"),
            "vuh_doc": ("serv_vuh_doc", "VuhDocForm", "tobj_vuh_doc", "VuhDoc", "vuh_doc", "add_vuh_doc", "update_vuh_doc"),
            "ptr_doc": ("serv_ptr_doc", "PtrDocForm", "tobj_ptr_doc", "PtrDoc", "ptr_doc", "add_ptr_doc", "update_ptr_doc"),
            "research_doc": ("serv_research_doc", "ResearchDocForm", "tobj_research_doc", "ResearchDoc", "research_doc", "add_research_doc", "update_research_doc"),
            "rmp_doc": ("serv_rmp_doc", "RmpDocForm", "tobj_rmp_doc", "RmpDoc", "rmp_doc", "add_rmp_doc", "update_rmp_doc"),
            "pha_doc": ("serv_pha_doc", "PhaDocForm", "tobj_pha_doc", "PhaDoc", "pha_doc", "add_pha_doc", "update_pha_doc"),
            "nsr_doc": ("serv_nsr_doc", "NsrDocForm", "tobj_nsr_doc", "NsrDoc", "nsr_doc", "add_nsr_doc", "update_nsr_doc"),
            "cyber_cap_doc": ("serv_cyber_cap_doc", "CyberCapDocForm", "tobj_cyber_cap_doc", "CyberCapDoc", "cyber_cap_doc", "add_cyber_cap_doc", "update_cyber_cap_doc"),
            "label_doc": ("serv_label_doc", "LabelDocForm", "tobj_label_doc", "LabelDoc", "label_doc", "add_label_doc", "update_label_doc"),
            "nsmp_doc": ("serv_nsmp_doc", "NsmpDocForm", "tobj_nsmp_doc", "NsmpDoc", "nsmp_doc", "add_nsmp_doc", "update_nsmp_doc"),
            "train_record_doc": ("serv_train_record_doc", "TrainRecordDocForm", "tobj_train_record_doc", "TrainRecordDoc", "train_record_doc", "add_train_record_doc", "update_train_record_doc"),
            "sd_doc": ("serv_sd_doc", "SdDocForm", "tobj_sd_doc", "SdDoc", "sd_doc", "add_sd_doc", "update_sd_doc"),
            "dem_doc": ("serv_dem_doc", "DemDocForm", "tobj_dem_doc", "DemDoc", "dem_doc", "add_dem_doc", "update_dem_doc"),
            "crr_doc": ("serv_crr_doc", "CrrDocForm", "tobj_crr_doc", "CrrDoc", "crr_doc", "add_crr_doc", "update_crr_doc"),
            "dat_doc": ("serv_dat_doc", "DatDocForm", "tobj_dat_doc", "DatDoc", "dat_doc", "add_dat_doc", "update_dat_doc"),
            "deq_doc": ("serv_deq_doc", "DeqDocForm", "tobj_deq_doc", "DeqDoc", "deq_doc", "add_deq_doc", "update_deq_doc"),
            "stp_doc": ("serv_stp_doc", "StpDocForm", "tobj_stp_doc", "StpDoc", "stp_doc", "add_stp_doc", "update_stp_doc"),
            "str_doc": ("serv_str_doc", "StrDocForm", "tobj_str_doc", "StrDoc", "str_doc", "add_str_doc", "update_str_doc"),
            "tem_doc": ("serv_tem_doc", "TemDocForm", "tobj_tem_doc", "TemDoc", "tem_doc", "add_tem_doc", "update_tem_doc"),
            "imm_doc": ("serv_imm_doc", "ImmDocForm", "tobj_imm_doc", "ImmDoc", "imm_doc", "add_imm_doc", "update_imm_doc"),
            "ftr_doc": ("serv_ftr_doc", "FtrDocForm", "tobj_ftr_doc", "FtrDoc", "ftr_doc", "add_ftr_doc", "update_ftr_doc"),
            "ftr_record_doc": ("serv_ftr_record_doc", "FtrRecordDocForm", "tobj_ftr_record_doc", "FtrRecordDoc", "ftr_record_doc", "add_ftr_record_doc", "update_ftr_record_doc"),
            "utp_doc": ("serv_utp_doc", "UtpDocForm", "tobj_utp_doc", "UtpDoc", "utp_doc", "add_utp_doc", "update_utp_doc"),
            "utp_record_doc": ("serv_utp_record_doc", "UtpRecordDocForm", "tobj_utp_record_doc", "UtpRecordDoc", "utp_record_doc", "add_utp_record_doc", "update_utp_record_doc"),
            "utr_doc": ("serv_utr_doc", "UtrDocForm", "tobj_utr_doc", "UtrDoc", "utr_doc", "add_utr_doc", "update_utr_doc"),
            "teq_doc": ("serv_teq_doc", "TeqDocForm", "tobj_teq_doc", "TeqDoc", "teq_doc", "add_teq_doc", "update_teq_doc"),
            "cybersec_plan_doc": ("serv_cybersec_plan_doc", "CybersecPlanDocForm", "tobj_cybersec_plan_doc", "CybersecPlanDoc", "cybersec_plan_doc", "add_cybersec_plan_doc", "update_cybersec_plan_doc"),
        }
        item = mapping.get(key)
        if not item:
            return None
        serv_mod, form_name, form_mod, model_name, model_mod, add_name, update_name = item
        serv = __import__(f"src.serv.{serv_mod}", fromlist=["Server"]).Server()
        form_cls = getattr(__import__(f"src.obj.{form_mod}", fromlist=[form_name]), form_name)
        model = getattr(__import__(f"src.model.{model_mod}", fromlist=[model_name]), model_name)
        return form_cls, serv, add_name, update_name, model, {}
