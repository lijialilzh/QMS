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

logger = logging.getLogger(__name__)

WORD_EXTS = {".doc", ".docx"}
EXCEL_EXTS = {".xls", ".xlsx", ".xlsm", ".csv"}
DELETED_SRS_VERSION_PREFIX = "__deleted_srs__"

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


def _stem(filename):
    return os.path.splitext(os.path.basename(str(filename or "")))[0]


def _norm(text):
    return re.sub(r"\s+", "", str(text or ""))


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

    def preview(self, product_id: int, filenames):
        ready = self.check_prereq(product_id)
        if not _ok(ready):
            return ready
        if not ready.data.get("ready"):
            return Resp.resp_err(msg="请先补齐：" + "、".join(ready.data.get("missing") or []))
        catalog = self._catalog(product_id)
        rows = [self._preview_one(name, catalog) for name in (filenames or [])]
        return Resp.resp_ok(data={"rows": rows})

    async def import_files(self, product_id: int, files, folder_name: str = ""):
        ready = self.check_prereq(product_id)
        if not _ok(ready):
            return ready
        if not ready.data.get("ready"):
            return Resp.resp_err(msg="请先补齐：" + "、".join(ready.data.get("missing") or []))
        catalog = self._catalog(product_id)
        items = []
        for file in files or []:
            filename = getattr(file, "filename", "") or ""
            data = await file.read()
            items.append((filename, data))
        items.sort(key=lambda x: (0 if "需求规格说明" in _stem(x[0]) else 1, x[0]))
        rows = []
        for filename, data in items:
            rows.append(await self._import_one(product_id, filename, data, catalog))
        self._save_record(product_id, rows, folder_name)
        return Resp.resp_ok(data={"rows": rows})

    def list_import_records(self, page_index: int = 0, page_size: int = 100):
        from ..model.doc_record import DocImportRecord
        from ..api import CtxUser
        op_user = CtxUser.get()
        op_name = (op_user.nick_name or op_user.name or "") if op_user else ""
        is_admin = bool(op_user and (op_user.id == 1 or (op_user.role_code or "") in ("root", "dqa")))
        where = [] if is_admin else [DocImportRecord.operator == op_name]
        total = db.session.execute(select(func.count(DocImportRecord.id)).where(*where)).scalar() or 0
        recs = db.session.execute(
            select(DocImportRecord).where(*where).order_by(DocImportRecord.id.desc())
            .offset(page_index * page_size).limit(page_size)
        ).scalars().all()
        from ..obj import Page
        return Resp.resp_ok(data=Page(total=total, rows=[{
            "id": r.id, "product_name": r.product_name or "", "full_version": r.full_version or "",
            "doc_count": r.doc_count or 0, "success_count": r.success_count or 0,
            "skip_count": r.skip_count or 0, "fail_count": r.fail_count or 0,
            "doc_names": r.doc_names or "", "operator": r.operator or "",
            "folder_name": getattr(r, "folder_name", None) or "",
            "result_detail": getattr(r, "result_detail", None) or "",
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
        return Resp.resp_ok()

    def _save_record(self, product_id, rows, folder_name=""):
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
                result_detail=json.dumps(detail, ensure_ascii=False),
                operator=op_name,
            )
            db.session.add(rec)
            db.session.commit()
        except Exception:
            logger.exception("")
            db.session.rollback()

    def _preview_one(self, filename, catalog):
        info = self._match(filename, catalog)
        version = _version_of(filename)
        if not info:
            return {"filename": filename, "title": "", "version": version, "status": "未匹配", "msg": "未匹配"}
        kind = self._file_kind(filename)
        if kind != info["format"]:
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
            if info["format"] == "docx":
                payload, save_name = _to_docx(filename, data)
            else:
                payload, save_name = _to_xlsx(filename, data)
            resp = await self._write(product_id, version, info, save_name, payload)
        except Exception as exc:
            logger.exception("")
            preview.update({"status": "失败", "msg": str(exc) or "导入失败"})
            return preview
        if _ok(resp):
            preview.update({"status": "成功", "msg": ""})
            return preview
        msg = _msg(resp)
        if "已存在" in msg or msg == ts("msg_obj_exist"):
            preview.update({"status": "跳过", "msg": "数据已存在"})
            return preview
        preview.update({"status": "失败", "msg": msg})
        return preview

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
        hits = []
        for item in catalog:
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
            items.append({"key": key, "title": title, "format": fmt, "edit_perm": perm, "group": group, "aliases": []})
        items.extend(self._model_lists(product_id))
        items.extend(self._data_lists(product_id))
        items.extend(self._test_set_lists())
        return items

    def _static_lists(self):
        return [
            ("pir_doc", "产品立项报告", "docx", "pir_doc_edit", "product"),
            ("pdp_doc", "产品开发计划", "docx", "pdp_doc_edit", "product"),
            ("srs_doc", "需求规格说明", "docx", "srs_doc_edit", "product"),
            ("acc_doc", "产品验收记录", "docx", "acc_doc_edit", "product"),
            ("release_note", "产品发布说明", "docx", "release_note_edit", "product"),
            ("vuh_doc", "版本更新历史", "docx", "vuh_doc_edit", "product"),
            ("ptr_doc", "产品技术要求", "docx", "ptr_doc_edit", "product"),
            ("research_doc", "自研软件研究报告", "docx", "research_doc_edit", "product"),
            ("rmp_doc", "风险管理计划", "docx", "rmp_doc_edit", "product"),
            ("pha_doc", "初步危害分析清单", "docx", "pha_doc_edit", "product"),
            ("nsr_doc", "自研软件网络安全研究报告", "docx", "nsr_doc_edit", "product"),
            ("cyber_cap_doc", "网络安全能力分析", "docx", "cyber_cap_doc_edit", "product"),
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
        return await self._add_and_fill(product_id, version, info, filename, data)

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
