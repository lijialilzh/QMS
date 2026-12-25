#!/usr/bin/env python
# encoding: utf-8

# 数据文件服务层，详见 docs/function_docs/100_数据文件管理.md。
# 单表 data_doc + doc_type；导出结构与产品立项报告一致：封面→分页→修订记录→分页→目录→分页→正文。

import base64
import copy
import logging
import re
from datetime import date, timedelta
from io import BytesIO
from typing import List
from sqlalchemy import delete, func, or_, select
from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT, WD_TABLE_ALIGNMENT, WD_ROW_HEIGHT_RULE

from ..model.product import Product
from ..model.data_doc import DataDoc
from ..model.project_timeline import ProjectTimelineRow, ProjectTimelineCell
from ..model.project_member import ProjectMember
from ..model.prod_algo_chapter import ProdAlgoChapter
from ..obj import Page, Resp
from ..obj.tobj_role import Roles
from ..obj.vobj_user import UserObj
from ..obj.tobj_data_doc import DataDocForm
from ..obj.vobj_data_doc import DataDocObj
from ..utils.i18n import ts
from ..utils.sql_ctx import db
from . import msg_err_db
from . import serv_review_util
from .serv_utils import new_version, sync_file_no_version
from .serv_utils import docx_util
from .serv_utils.doc_blocks import fill_chapter_images, split_body_blocks
from .data_doc_templates import DOC_META, DEFAULT_CONTENTS, REVIEW_TABLES
from .serv_data_stats_scan import (
    StatsScanError, common_parent_paths, host_of, paths_from_dd010,
    resolve_stats_path, scan_case_rows, scan_case_rows_sftp, strip_host,
)
from .serv_product import product_scope_filter

logger = logging.getLogger(__name__)

COVER_DEPT = "数据部"
ENV_DOC_TYPES = ("dd_016", "dd_017")
RECORD_DOC_TYPES = {
    "dd_002", "dd_003", "dd_004",
    "dd_005_01", "dd_005_02",
    "dd_008_01", "dd_008_02",
    "dd_009_01", "dd_009_02", "dd_009_03",
    "dd_010", "dd_011", "dd_012",
    "dd_013_01", "dd_013_02", "dd_013_03", "dd_013_04",
    "dd_013_05", "dd_013_06", "dd_013_07",
    "dd_014",
    "dd_015_01", "dd_015_02", "dd_015_03",
    "dd_eq",
}
ENV_CHECK_GROUPS = {
    ("dd_016", "server"): [
        ("日期", []),
        ("硬件环境", ["CPU", "GPU", "内存", "网卡"]),
        ("软件环境", ["操作系统\n运行是否正常", "数据库\n运行是否正常", "应用服务\n运行是否正常"]),
        ("开发环境\n是否更新升级", []),
        ("服务器\n是否杀毒", []),
        ("网络环境\n是否正常", []),
        ("开发工具", ["是否正常运行", "是否更新升级"]),
        ("服务器\n是否备份", []),
        ("服务器\n日志是否错误", []),
        ("出现的问题及处理方式", []),
        ("检查人", []),
    ],
    ("dd_016", "dev"): [
        ("日期", []),
        ("硬件环境", ["CPU", "GPU", "内存", "网卡"]),
        ("软件环境", ["操作系统\n运行是否正常", "浏览器\n运行是否正常"]),
        ("开发环境\n是否更新升级", []),
        ("开发机\n是否杀毒", []),
        ("网络环境\n是否正常", []),
        ("开发工具", ["是否正常运行", "是否更新升级"]),
        ("出现的问题及处理方式", []),
        ("检查人", []),
    ],
    ("dd_017", "server"): [
        ("日期", []),
        ("硬件环境", ["CPU", "GPU", "内存", "网卡"]),
        ("软件环境", ["操作系统\n运行是否正常", "数据库\n运行是否正常", "应用服务\n运行是否正常"]),
        ("标注环境\n是否更新升级", []),
        ("服务器\n是否杀毒", []),
        ("网络环境\n是否正常", []),
        ("标注工具", ["是否正常运行", "是否更新升级"]),
        ("服务器\n是否备份", []),
        ("服务器\n日志是否错误", []),
        ("出现的问题及处理方式", []),
        ("检查人", []),
    ],
    ("dd_017", "dev"): [
        ("日期", []),
        ("硬件环境", ["CPU", "GPU", "内存", "网卡"]),
        ("软件环境", ["操作系统\n运行是否正常", "浏览器\n运行是否正常"]),
        ("标注环境\n是否更新升级", []),
        ("标注机\n是否杀毒", []),
        ("网络环境\n是否正常", []),
        ("标注工具", ["是否正常运行", "是否更新升级"]),
        ("出现的问题及处理方式", []),
        ("检查人", []),
    ],
}


# 按章节模块各一份的人员培训/试标注/标注记录：dd_00x_m{章节模块id}，模板与规则同肺叶分割那份。
# 数据标注规则按导航模块各一份：md_002_01_m{章节模块id}。模板仍是肺栓塞那份，封面标题换成「模块名数据标注规则」。
ANNO_RULE_RE = re.compile(r"^md_002_01_m(\d+)$")
ANNO_RULE_BASE = "md_002_01"
ANNO_RULE_SUFFIX = "数据标注规则"

MODULE_RECORD_RE = re.compile(r"^(dd_005|dd_008|dd_009)_m(\d+)$")
MODULE_RECORD_BASE = {"dd_005": "dd_005_02", "dd_008": "dd_008_02", "dd_009": "dd_009_02"}
MODULE_RECORD_SUFFIX = {"dd_005": "人员培训记录", "dd_008": "试标注记录", "dd_009": "标注记录"}
MODULE_RECORD_GENERIC = {"dd_005": "人员培训记录", "dd_008": "试标注记录", "dd_009": "数据标注记录"}
# 培训记录模板里属于肺叶分割那次培训的样例值：标签 → 清空的列。
TRAIN_SAMPLE_CELLS = {"培训日期": (1, 3, 5), "讲解人员": (1, 3)}
TRAIN_NAME_BLOCKS = ("参与培训人员名单", "审核人员", "考核通过人员")

# 初次/定期/日常考核按章节模块各一份：类型为「模板类型_m章节模块id」，如 dd_013_02_m8。
# 模板在建档时按模块名选定（见 pick_exam_base），之后不随改名变化；名称随模块名。
EXAM_GROUPS = {
    "dd_013_first": (["dd_013_01", "dd_013_02"], "初次考核记录", "dd_013_02"),
    "dd_013_periodic": (["dd_013_03", "dd_013_04"], "定期考核记录", "dd_013_04"),
    "dd_013_daily": (["dd_013_05", "dd_013_06", "dd_013_07"], "日常考核", "dd_013_06"),
}
EXAM_RE = re.compile(r"^(dd_013_0[1-7])_m(\d+)$")
EXAM_ALIAS_RE = re.compile(r"^(dd_013_(?:first|periodic|daily))_m(\d+)$")
EXAM_DAILY = {"dd_013_05", "dd_013_06", "dd_013_07"}


def set_record_title_row(content, title):
    """记录表首行通栏标题（如人员培训记录）跟着模块名。"""
    for n in (content or {}).get("sections") or []:
        if not isinstance(n, dict) or n.get("ref_type") in ("cover", "revision", "basic_info"):
            continue
        for tb in n.get("tables") or []:
            if isinstance(tb, list) and tb and isinstance(tb[0], list) and tb[0] \
                    and str(tb[0][0] or "").strip().endswith(("人员培训记录", "试标注记录", "标注记录")):
                tb[0][0] = title


def anno_rule_chapter_id(doc_type):
    m = ANNO_RULE_RE.match(str(doc_type or ""))
    return int(m.group(1)) if m else None


def module_record_parts(doc_type):
    m = MODULE_RECORD_RE.match(str(doc_type or ""))
    return (m.group(1), int(m.group(2))) if m else None


def exam_parts(doc_type):
    """(模板类型, 章节模块id)；不是按模块建的考核记录返回 None。"""
    m = EXAM_RE.match(str(doc_type or ""))
    return (m.group(1), int(m.group(2))) if m else None


def exam_group_of_base(base):
    for group, (bases, _suffix, _default) in EXAM_GROUPS.items():
        if base in bases:
            return group
    return ""


def exam_template_name(base):
    """模板原表里的模块名，如 dd_013_02 → 肺叶分割，dd_013_06 → 肺叶分割。"""
    title = (DOC_META.get(base) or {}).get("title") or ""
    if "-" in title:
        return title.split("-", 1)[1]
    if title.endswith("日常考核"):
        return title[:-len("日常考核")]
    return ""


def exam_name_variants(base):
    old = exam_template_name(base)
    variants = [old] if old else []
    if old == "肺栓塞分割分诊":
        variants.append("肺栓塞分割/分诊")
    return [v for v in variants if v]


def pick_exam_base(group, name):
    """新模块用哪套考核模板：同名优先，其次名称互相包含，再按前缀，都一样取肺叶分割那份。"""
    bases, _suffix, default = EXAM_GROUPS[group]
    name = str(name or "").strip()

    def score(base):
        old = exam_template_name(base)
        if name and name == old:
            return (3, len(old), base == default)
        if name and old and (old.startswith(name) or name.startswith(old)):
            return (2, min(len(name), len(old)), base == default)
        prefix = 0
        for a, b in zip(name, old):
            if a != b:
                break
            prefix += 1
        kind = ("分诊" in name) == ("分诊" in old) and ("肺叶" in name) == ("肺叶" in old)
        return (1 if kind and prefix else 0, prefix, base == default)

    return max(bases, key=score)


def _exam_chapter(chapter_id):
    return db.session.execute(select(ProdAlgoChapter).where(ProdAlgoChapter.id == chapter_id)).scalars().first()


def resolve_exam_alias(doc_type, prod_id):
    """列表新增传 dd_013_first_m{id}，这里换成选定的模板类型。该模块这一类已有则用已有类型。"""
    m = EXAM_ALIAS_RE.match(str(doc_type or ""))
    if not m:
        return doc_type
    group, chapter_id = m.group(1), int(m.group(2))
    ch = _exam_chapter(chapter_id)
    if not ch or ch.prod_id != prod_id or not str(ch.name or "").strip():
        return ""
    for base in EXAM_GROUPS[group][0]:
        hit = db.session.execute(
            select(DataDoc.doc_type).where(
                DataDoc.product_id == prod_id, DataDoc.doc_type == f"{base}_m{chapter_id}",
            )
        ).first()
        if hit:
            return hit[0]
    return f"{pick_exam_base(group, ch.name)}_m{chapter_id}"


def base_doc_type(doc_type):
    if anno_rule_chapter_id(doc_type) is not None:
        return ANNO_RULE_BASE
    parts = module_record_parts(doc_type)
    if parts:
        return MODULE_RECORD_BASE[parts[0]]
    ep = exam_parts(doc_type)
    return ep[0] if ep else doc_type


def _module_doc_kind(doc_type):
    """按模块建的文档：返回 (模块名, 种类)。种类用来限定 DHF 文件名。"""
    if anno_rule_chapter_id(doc_type) is not None:
        return str(getattr(_anno_rule_chapter(doc_type), "name", "") or "").strip(), "anno"
    parts = module_record_parts(doc_type)
    if parts:
        ch = module_record_chapter(doc_type)
        return str(getattr(ch, "name", "") or "").strip(), parts[0]
    ep = exam_parts(doc_type)
    if ep:
        ch = _exam_chapter(ep[1])
        return str(getattr(ch, "name", "") or "").strip(), exam_group_of_base(ep[0]) or ""
    return "", ""


_MODULE_FILE_TOKEN = {
    "anno": "MD-002",
    "dd_005": "DD-005",
    "dd_008": "DD-008",
    "dd_009": "DD-009",
    "dd_013_first": "DD-013",
    "dd_013_periodic": "DD-013",
    "dd_013_daily": "DD-013",
}


def _module_chapter_id(doc_type):
    cid = anno_rule_chapter_id(doc_type)
    if cid is not None:
        return cid
    parts = module_record_parts(doc_type)
    if parts:
        return parts[1]
    ep = exam_parts(doc_type)
    return ep[1] if ep else None


def _module_seq(prod_id, chapter_id):
    """有名称的章节模块按排序从 1 开始。空名称不占号。"""
    if not prod_id or not chapter_id:
        return 0
    rows = db.session.execute(
        select(ProdAlgoChapter).where(ProdAlgoChapter.prod_id == prod_id)
        .order_by(ProdAlgoChapter.sort_order.asc(), ProdAlgoChapter.id.asc())
    ).scalars().all()
    seq = 0
    for row in rows:
        if not str(row.name or "").strip():
            continue
        seq += 1
        if row.id == chapter_id:
            return seq
    return 0


def module_dhf_file_no(prod_id, doc_type):
    """按模块顺序编号：第一个模块 01，之后 02、03、04。前缀用当前产品代码。"""
    _name, kind = _module_doc_kind(doc_type)
    token = _MODULE_FILE_TOKEN.get(kind)
    seq = _module_seq(prod_id, _module_chapter_id(doc_type))
    if not token or seq < 1:
        return ""
    product = db.session.get(Product, prod_id)
    code = (getattr(product, "product_code", None) or "").strip()
    if not code:
        return ""
    return f"TX-TF-{code}-{token}-{seq:02d}-A0"


def resolve_module_file_no(prod_id, doc_type, version):
    hit = module_dhf_file_no(prod_id, doc_type)
    if not hit:
        return ""
    return sync_file_no_version(hit, version) or hit


def module_record_chapter(doc_type):
    parts = module_record_parts(doc_type)
    if not parts:
        return None
    return db.session.execute(select(ProdAlgoChapter).where(ProdAlgoChapter.id == parts[1])).scalars().first()


def ensure_module_records(prod_id, chapter_id):
    """章节模块有名称后，给它建试标注/标注/培训记录，以及初次/定期/日常考核（A0，已有任意版本则跳过）。调用方负责 commit。"""
    ch = db.session.execute(select(ProdAlgoChapter).where(ProdAlgoChapter.id == chapter_id)).scalars().first()
    name = str(getattr(ch, "name", "") or "").strip()
    if not ch or ch.prod_id != prod_id or not name:
        return 0
    made = 0
    for group in MODULE_RECORD_BASE:
        doc_type = f"{group}_m{chapter_id}"
        hit = db.session.execute(
            select(DataDoc.id).where(DataDoc.product_id == prod_id, DataDoc.doc_type == doc_type)
        ).first()
        if hit:
            continue
        row = DataDoc(product_id=prod_id, doc_type=doc_type, version="A0", change_log="按算法模块自动建档")
        row.file_no = resolve_module_file_no(prod_id, doc_type, "A0") or None
        row.content = Server()._Server__normalize_content(None, doc_type, product_id=prod_id)
        db.session.add(row)
        made += 1
    for group, (bases, _suffix, _default) in EXAM_GROUPS.items():
        hit = db.session.execute(
            select(DataDoc.id).where(
                DataDoc.product_id == prod_id,
                DataDoc.doc_type.in_([f"{base}_m{chapter_id}" for base in bases]),
            )
        ).first()
        if hit:
            continue
        doc_type = f"{pick_exam_base(group, name)}_m{chapter_id}"
        row = DataDoc(product_id=prod_id, doc_type=doc_type, version="A0", change_log="按算法模块自动建档")
        row.file_no = resolve_module_file_no(prod_id, doc_type, "A0") or None
        row.content = Server()._Server__normalize_content(None, doc_type, product_id=prod_id)
        db.session.add(row)
        made += 1
    return made


def _anno_rule_chapter(doc_type):
    cid = anno_rule_chapter_id(doc_type)
    if cid is None:
        return None
    return db.session.execute(select(ProdAlgoChapter).where(ProdAlgoChapter.id == cid)).scalars().first()


def ensure_anno_rule_docs(prod_id):
    """每个导航模块一份数据标注规则。已有的不带模块编号的那条，归到名称里含「肺栓塞」的导航模块。调用方负责 commit。"""
    from ..model.prod_algo_module import ProdAlgoModule
    if not prod_id:
        return 0
    nav_names = [
        str(n or "").strip()
        for n in db.session.execute(
            select(ProdAlgoModule.name).where(ProdAlgoModule.prod_id == prod_id)
        ).scalars().all()
        if str(n or "").strip()
    ]
    if not nav_names:
        return 0
    chapters = db.session.execute(
        select(ProdAlgoChapter).where(ProdAlgoChapter.prod_id == prod_id, ProdAlgoChapter.name.in_(nav_names))
        .order_by(ProdAlgoChapter.sort_order.asc(), ProdAlgoChapter.id.asc())
    ).scalars().all()
    seen = set()
    ordered = []
    for ch in chapters:
        name = str(ch.name or "").strip()
        if not name or name in seen:
            continue
        seen.add(name)
        ordered.append(ch)
    if not ordered:
        return 0
    made = 0
    legacy = db.session.execute(
        select(DataDoc).where(DataDoc.product_id == prod_id, DataDoc.doc_type == ANNO_RULE_BASE)
        .order_by(DataDoc.id.asc())
    ).scalars().first()
    if legacy:
        best = next((ch for ch in ordered if "肺栓塞" in str(ch.name or "")), ordered[0] if len(ordered) == 1 else None)
        if best is not None:
            target = f"{ANNO_RULE_BASE}_m{best.id}"
            taken = db.session.execute(
                select(DataDoc.id).where(DataDoc.product_id == prod_id, DataDoc.doc_type == target)
            ).first()
            if not taken:
                legacy.doc_type = target
                made += 1
                db.session.flush()
    for ch in ordered:
        doc_type = f"{ANNO_RULE_BASE}_m{ch.id}"
        hit = db.session.execute(
            select(DataDoc.id).where(DataDoc.product_id == prod_id, DataDoc.doc_type == doc_type)
        ).first()
        if hit:
            continue
        row = DataDoc(product_id=prod_id, doc_type=doc_type, version="A0", change_log="按算法模块自动建档")
        row.file_no = resolve_module_file_no(prod_id, doc_type, "A0") or None
        row.content = Server()._Server__default_content(doc_type, prod_id)
        try:
            with db.session.begin_nested():
                db.session.add(row)
            made += 1
        except Exception:
            logger.exception("")
    return made


def doc_title(doc_type):
    if anno_rule_chapter_id(doc_type) is not None:
        name = str(getattr(_anno_rule_chapter(doc_type), "name", "") or "").strip()
        return f"{name}{ANNO_RULE_SUFFIX}" if name else ANNO_RULE_SUFFIX
    parts = module_record_parts(doc_type)
    if parts:
        ch = module_record_chapter(doc_type)
        name = str(getattr(ch, "name", "") or "").strip()
        return f"{name}{MODULE_RECORD_SUFFIX[parts[0]]}" if name else MODULE_RECORD_GENERIC[parts[0]]
    ep = exam_parts(doc_type)
    if ep:
        ch = _exam_chapter(ep[1])
        name = str(getattr(ch, "name", "") or "").strip()
        suffix = EXAM_GROUPS.get(exam_group_of_base(ep[0]), (None, "考核记录", None))[1]
        return f"{name}{suffix}" if name else suffix
    return (DOC_META.get(doc_type) or {}).get("title") or "数据文件"


def doc_keywords(doc_type):
    if anno_rule_chapter_id(doc_type) is not None:
        kws = list((DOC_META.get(ANNO_RULE_BASE) or {}).get("keywords") or [])
        title = doc_title(doc_type)
        if title and title not in kws:
            kws.append(title)
        return kws or [title]
    parts = module_record_parts(doc_type)
    if parts:
        return [MODULE_RECORD_GENERIC[parts[0]], doc_title(doc_type)]
    ep = exam_parts(doc_type)
    if ep:
        kws = list((DOC_META.get(ep[0]) or {}).get("keywords") or [])
        name = str(getattr(_exam_chapter(ep[1]), "name", "") or "").strip()
        for old in exam_name_variants(ep[0]):
            if name and old:
                kws = [k.replace(old, name) for k in kws]
        return kws or [doc_title(doc_type)]
    return list((DOC_META.get(doc_type) or {}).get("keywords") or [])


def doc_format(doc_type):
    return (DOC_META.get(base_doc_type(doc_type)) or {}).get("format") or "docx"


def _empty_template(doc_type):
    title = doc_title(doc_type)
    return {
        "sections": [
            {
                "title": title, "ref_type": "cover", "body": "", "children": [],
                "tables": [[
                    ["编制部门", COVER_DEPT, "文件版本", "A0"],
                    ["编制人", "", "日期", ""],
                    ["审核人", "", "日期", ""],
                    ["批准人", "", "日期", ""],
                    ["生效日期", "", "", ""],
                ]],
            },
            {
                "title": "文件修订记录", "ref_type": "revision", "body": "", "children": [],
                "tables": [[
                    ["修改日期", "版本号", "修订说明", "修订人", "批准人"],
                    ["", "", "首次发布", "", ""],
                    ["", "", "", "", ""],
                    ["", "", "", "", ""],
                    ["", "", "", "", ""],
                    ["", "", "", "", ""],
                ]],
            },
        ]
    }


class Server(object):

    @staticmethod
    def __exam_module_content(content, doc_type):
        """按模块建的考核记录：标题和考核项目换成模块名，去掉模板里的样例日期、人员和日常打分行。考核要点里的原模块名换成当前模块名。"""
        ep = exam_parts(doc_type)
        if not ep:
            return content
        name = str(getattr(_exam_chapter(ep[1]), "name", "") or "").strip()
        variants = sorted(exam_name_variants(ep[0]), key=len, reverse=True)
        daily = ep[0] in EXAM_DAILY

        def repl(value):
            if not isinstance(value, str) or not name:
                return value
            for old in variants:
                value = value.replace(old, name)
            return value

        for n in (content or {}).get("sections") or []:
            if not isinstance(n, dict) or n.get("ref_type") in ("cover", "revision", "basic_info"):
                continue
            tables = []
            for tb in n.get("tables") or []:
                if not isinstance(tb, list):
                    tables.append(tb)
                    continue
                rows = []
                in_names = False
                past_daily_head = False
                for raw in tb:
                    if not isinstance(raw, list):
                        rows.append(raw)
                        continue
                    row = [repl(c) for c in raw]
                    label = str(row[0] or "").strip() if row else ""
                    if re.search(r"-DD-\d+", label):
                        row[0] = ""
                        label = ""
                    for ci, cell in enumerate(list(row)):
                        text = str(cell or "").strip()
                        if text in ("考核时间", "参与考核人数") and ci + 1 < len(row):
                            row[ci + 1] = ""
                    if daily and any(str(c or "").strip() == "标注人员姓名" for c in row):
                        past_daily_head = True
                        rows.append(row)
                        continue
                    if daily and past_daily_head:
                        blob = "".join(str(c or "") for c in row)
                        if "记录人" in blob or "审核人" in blob:
                            rows.append(row)
                        continue
                    if label.startswith("参与考核人员"):
                        in_names = True
                    elif label:
                        in_names = False
                    if in_names:
                        if label:
                            rows.append([row[0]] + [""] * (len(row) - 1))
                        continue
                    rows.append(row)
                tables.append(rows)
            n["tables"] = tables
        return Server.__apply_exam_live(content, doc_type)

    @staticmethod
    def __apply_exam_live(content, doc_type):
        """打开/导出时标题和考核项目跟着当前模块名。"""
        ep = exam_parts(doc_type)
        if not ep:
            return content
        title = doc_title(doc_type)
        name = str(getattr(_exam_chapter(ep[1]), "name", "") or "").strip()
        for n in (content or {}).get("sections") or []:
            if not isinstance(n, dict):
                continue
            if n.get("ref_type") == "cover":
                n["title"] = title
                continue
            if n.get("ref_type") in ("revision", "basic_info"):
                continue
            for tb in n.get("tables") or []:
                if not isinstance(tb, list):
                    continue
                for row in tb:
                    if not isinstance(row, list) or not row:
                        continue
                    if name and str(row[0] or "").startswith("标注人员日常评价"):
                        row[0] = f"标注人员日常评价-{name}"
                    for ci, cell in enumerate(row):
                        if name and str(cell or "").strip() == "考核项目" and ci + 1 < len(row):
                            row[ci + 1] = name
        if ep[0] in EXAM_DAILY:
            Server.__ensure_sign_footer(
                content,
                lambda tb: any(
                    isinstance(row, list) and any(str(c or "").strip() == "标注人员姓名" for c in row)
                    for row in tb
                ),
            )
        return content

    @staticmethod
    def __module_record_content(content, doc_type):
        """按模块建的记录：标题换成「模块名+记录名」，去掉肺叶分割的样例内容。
        试标注/标注记录只留表头；人员培训记录留表结构与通用培训条目，清空样例日期/人员/名单、去掉肺叶专用的注意事项。
        考核记录换成模块名并清掉样例人员、日期和日常打分行。"""
        if exam_parts(doc_type):
            return Server.__exam_module_content(content, doc_type)
        title = doc_title(doc_type)
        if module_record_parts(doc_type)[0] == "dd_005":
            for n in (content or {}).get("sections") or []:
                if isinstance(n, dict) and n.get("ref_type") == "cover":
                    n["title"] = title
            set_record_title_row(content, title)
            for n in (content or {}).get("sections") or []:
                if not isinstance(n, dict) or n.get("ref_type") in ("cover", "revision", "basic_info"):
                    continue
                n["tables"] = [Server.__clean_train_table(tb) for tb in n.get("tables") or []]
            return content
        for n in (content or {}).get("sections") or []:
            if not isinstance(n, dict):
                continue
            if n.get("ref_type") == "cover":
                n["title"] = title
                continue
            if n.get("ref_type") in ("revision", "basic_info"):
                continue
            tables = []
            for tb in n.get("tables") or []:
                rows = tb if isinstance(tb, list) else []
                head = next((i for i, r in enumerate(rows)
                             if isinstance(r, list) and any(str(c or "").strip() == "PID" for c in r)), -1)
                tables.append(rows[:head + 1] if head >= 0 else rows)
            n["tables"] = tables
        return content

    @staticmethod
    def __clean_train_table(tb):
        if not isinstance(tb, list):
            return tb
        out = []
        block = False
        for i, r in enumerate(tb):
            if not isinstance(r, list) or not r:
                out.append(r)
                continue
            row = list(r)
            label = str(row[0] or "").strip()
            if i == 1 and re.search(r"-DD-\d+", label):
                row[0] = ""
                label = ""
            if label:
                block = label.startswith(TRAIN_NAME_BLOCKS)
            for c in TRAIN_SAMPLE_CELLS.get(label, ()):
                if c < len(row):
                    row[c] = ""
            if block:
                # 名单只留标签行，姓名打开时按参与人员带出。
                if label:
                    out.append([row[0]] + [""] * (len(row) - 1))
                continue
            if not label and len(row) > 1 and re.match(r"^\s*(需要注意|[（(]\d+[)）])", str(row[1] or "")):
                continue
            out.append(row)
        return out

    @staticmethod
    def __anno_rule_content(content, doc_type):
        """封面标题换成「模块名数据标注规则」。评审表题同样换成该模块。正文不改。"""
        title = doc_title(doc_type)
        banner = f"评审记录（{title}）"

        def walk(nodes):
            for n in nodes or []:
                if not isinstance(n, dict):
                    continue
                if n.get("ref_type") == "cover":
                    n["title"] = title
                for tb in n.get("tables") or []:
                    if not (isinstance(tb, list) and tb and isinstance(tb[0], list) and "评审记录" in str(tb[0][0] or "")):
                        continue
                    row = tb[0]
                    if isinstance(row, list):
                        for i in range(len(row)):
                            row[i] = banner
                walk(n.get("children") or [])

        walk((content or {}).get("sections") or [])
        return content

    def __default_content(self, doc_type, product_id=None):
        base = base_doc_type(doc_type)
        raw = DEFAULT_CONTENTS.get(base)
        content = copy.deepcopy(raw) if raw else _empty_template(doc_type)
        if base != doc_type and (module_record_parts(doc_type) or exam_parts(doc_type)):
            self.__module_record_content(content, doc_type)
        self.__drop_product_info(content)
        self.__ensure_review_annex(content, base)
        if anno_rule_chapter_id(doc_type) is not None:
            self.__anno_rule_content(content, doc_type)
        if doc_type in ENV_DOC_TYPES:
            self.__complete_env_maint_chapter(content, doc_type)
        if doc_type == "dd_007":
            self.__fill_dd007_chapters(content, product_id)
        if doc_type == "md_003":
            self.__fill_md003_chapters(content, product_id)
        return content

    def __fill_dd007_chapters(self, content, product_id=None):
        """dd_007人员考核评价方法：模块相关章节（考核要点/考核细则/考核结果评价下的「（N）xxx」子章节）
        及考核项目/考核人员正文，从章节模块管理自动获取。保留可匹配模块的原有内容。"""
        if not isinstance(content, dict) or not isinstance(content.get("sections"), list):
            return
        modules = []
        if product_id:
            rows = db.session.execute(
                select(ProdAlgoChapter)
                .where(ProdAlgoChapter.prod_id == product_id)
                .order_by(ProdAlgoChapter.sort_order.asc(), ProdAlgoChapter.id.asc())
            ).scalars().all()
            modules = [r.name for r in rows if r.name]
        if not modules:
            return

        def match_module(name, old_titles, used):
            """只按模块名精确对应。肺结节检测不能套到肺结节分割。"""
            key = re.sub(r"^[（(]\d+[）)]", "", str(name)).strip()
            key_core = key.replace("模块", "").strip()
            for ot in old_titles:
                if ot in used:
                    continue
                old_key = re.sub(r"^[（(]\d+[）)]", "", str(ot)).strip()
                old_core = old_key.replace("模块", "").strip()
                if old_key == key or (key_core and old_core == key_core):
                    return ot
            return None

        # 「考核项目」body 用模块列表拼接
        for s in content["sections"]:
            if "考核项目" == str(s.get("title") or "").strip():
                s["body"] = f"本方法适用于{'、'.join(modules)}的考核场景。"
        # 「考核要点」/「考核细则」/「考核结果评价」下的（N）xxx 子章节按模块重建
        for s in content["sections"]:
            if "考核流程" not in str(s.get("title") or ""):
                continue
            for sub in (s.get("children") or []):
                if str(sub.get("title") or "") not in ("考核要点", "考核细则", "考核结果评价"):
                    continue
                old_children = sub.get("children") or []
                if not old_children:
                    continue
                old_map = {str(oc.get("title") or ""): oc for oc in old_children}
                old_titles = list(old_map.keys())
                default_template = old_children[0]
                new_children = []
                used_titles = set()
                for idx, name in enumerate(modules, start=1):
                    matched_title = match_module(name, old_titles, used_titles)
                    if matched_title:
                        used_titles.add(matched_title)
                    if matched_title:
                        child = copy.deepcopy(old_map[matched_title])
                        child["title"] = f"（{idx}）{name}"
                    else:
                        child = copy.deepcopy(default_template)
                        child["title"] = f"（{idx}）{name}"
                        old_keyword = re.sub(r"^[（(]\d+[）)]", "", str(default_template.get("title") or "")).strip()
                        if child.get("body"):
                            child["body"] = child["body"].replace(old_keyword, name)
                    new_children.append(child)
                sub["children"] = new_children

    def __fill_md003_chapters(self, content, product_id=None):
        """md_003 顶级模块章从章节模块管理获取；子树仍为任务分类/描述及规则～数据。无模块则保留原树。"""
        if not isinstance(content, dict) or not isinstance(content.get("sections"), list):
            return
        modules = []
        if product_id:
            rows = db.session.execute(
                select(ProdAlgoChapter)
                .where(ProdAlgoChapter.prod_id == product_id)
                .order_by(ProdAlgoChapter.sort_order.asc(), ProdAlgoChapter.id.asc())
            ).scalars().all()
            modules = [r.name for r in rows if r.name]
        if not modules:
            return

        def plain(n):
            return self.__strip_num(n.get("title"))

        def is_meta(n):
            t = plain(n)
            return n.get("ref_type") in ("cover", "revision", "basic_info") or t in ("文件修订记录", "产品信息")

        def is_fixed(n):
            t = plain(n)
            return t == "交付时间" or t.startswith("附件") or self.__is_annex_title(t)

        sections = content["sections"]
        meta = [n for n in sections if is_meta(n)]
        body = [n for n in sections if not is_meta(n)]
        module_secs = [n for n in body if not is_fixed(n)]
        fixed = [n for n in body if is_fixed(n)]
        if not module_secs:
            return

        old_map_exact = {}
        old_map_fuzzy = {}
        for oc in module_secs:
            old_name = plain(oc)
            if old_name:
                old_map_exact[old_name] = oc
            old_key = old_name.replace("模块", "").strip()
            if old_key and old_key not in old_map_fuzzy:
                old_map_fuzzy[old_key] = oc

        def best_fuzzy(name):
            mk = name.replace("模块", "").strip()
            best_oc, best_len = None, 0
            for old_key, oc in old_map_fuzzy.items():
                m, nlen = len(mk), len(old_key)
                if m == 0 or nlen == 0:
                    continue
                prev = [0] * (nlen + 1)
                common = 0
                for i in range(1, m + 1):
                    cur = [0] * (nlen + 1)
                    for j in range(1, nlen + 1):
                        if mk[i - 1] == old_key[j - 1]:
                            cur[j] = prev[j - 1] + 1
                            if cur[j] > common:
                                common = cur[j]
                    prev = cur
                if common >= 3 and common > best_len:
                    best_len = common
                    best_oc = oc
            return best_oc

        def pick_template(name):
            if "肺叶" in name:
                for s in module_secs:
                    if "肺叶" in plain(s):
                        return s
            if "肺栓塞" in name:
                for s in module_secs:
                    if "肺栓塞" in plain(s):
                        return s
            return module_secs[0]

        def replace_kw(node, old_title, new_name):
            old_keyword = old_title.replace("模块", "").strip()
            if node.get("body"):
                node["body"] = node["body"].replace(old_title, new_name).replace(old_keyword, new_name)
            for tbl in (node.get("tables") or []):
                for r in tbl:
                    for i in range(len(r)):
                        if isinstance(r[i], str):
                            r[i] = r[i].replace(old_title, new_name).replace(old_keyword, new_name)
            for c in (node.get("children") or []):
                replace_kw(c, old_title, new_name)

        used_ids = set()
        new_secs = []
        for name in modules:
            match_key = name.replace("模块", "").strip()
            src = None
            if name in old_map_exact and id(old_map_exact[name]) not in used_ids:
                src = old_map_exact[name]
            elif match_key in old_map_fuzzy and id(old_map_fuzzy[match_key]) not in used_ids:
                src = old_map_fuzzy[match_key]
            else:
                cand = best_fuzzy(name)
                if cand is not None and id(cand) not in used_ids:
                    src = cand
            if src is not None:
                sec = copy.deepcopy(src)
                used_ids.add(id(src))
                sec["title"] = name
            else:
                tmpl = pick_template(name)
                sec = copy.deepcopy(tmpl)
                sec["title"] = name
                replace_kw(sec, plain(tmpl), name)
            new_secs.append(sec)
        content["sections"] = meta + new_secs + fixed

    MD003_DATASETS = {
        "lobe": (
            ("训练数据量要求", "肺叶分割训练集"),
            ("测试数据量要求", "肺叶分割测试集"),
            ("调优数据量要求", "肺叶分割调优集"),
        ),
        "pe": (
            ("训练数据量要求", "肺栓塞分割训练集"),
            ("测试数据量要求", "肺栓塞分诊测试集"),
            ("调优数据量要求", "肺栓塞分割调优集"),
        ),
    }

    def __plain_title(self, title):
        t = str(title or "").strip()
        t = re.sub(r"^\d+(?:\.\d+)*[、.\s]*", "", t)
        t = re.sub(r"^[（(]\d+[）)]\s*", "", t)
        return t.strip()

    def __latest_data_content(self, product_id, doc_type):
        if not product_id or not doc_type:
            return {}
        row = db.session.execute(
            select(DataDoc).where(DataDoc.product_id == product_id, DataDoc.doc_type == doc_type)
            .order_by(DataDoc.id.desc())
        ).scalars().first()
        if not row:
            return {}
        return row.content if isinstance(row.content, dict) else {}

    def __iter_content_tables(self, content):
        def walk(ns):
            for n in ns or []:
                if not isinstance(n, dict):
                    continue
                yield str(n.get("title") or ""), n.get("tables") or []
                yield from walk(n.get("children") or [])
        yield from walk((content or {}).get("sections") or [])

    def __parse_dd010_counts(self, content):
        out = {}
        for title, tables in self.__iter_content_tables(content):
            t = title.replace(" ", "")
            for tb in tables:
                if not isinstance(tb, list) or not tb:
                    continue
                first = "".join(str(c or "") for c in (tb[0] if isinstance(tb[0], list) else []))
                if t not in ("标注",) and "标注数据库" not in first:
                    continue
                header = None
                name_i = qty_i = None
                for row in tb:
                    if not isinstance(row, list):
                        continue
                    cells = [str(c or "").strip() for c in row]
                    if "数据集" in cells and any("数据量" in x for x in cells):
                        header = cells
                        name_i = cells.index("数据集")
                        qty_i = next(i for i, x in enumerate(cells) if "数据量" in x)
                        continue
                    if header is None or name_i is None or qty_i is None:
                        continue
                    name = cells[name_i] if name_i < len(cells) else ""
                    qty = cells[qty_i] if qty_i < len(cells) else ""
                    if name and qty and name not in ("数据集",):
                        out[name] = qty.split(".")[0] if qty.replace(".", "", 1).isdigit() else qty
        return out

    def __parse_dd012_counts(self, content):
        out = {}
        for _title, tables in self.__iter_content_tables(content):
            for tb in tables:
                if not isinstance(tb, list):
                    continue
                header = None
                name_i = qty_i = None
                for row in tb:
                    if not isinstance(row, list):
                        continue
                    cells = [str(c or "").strip() for c in row]
                    if "批次" in cells and "数据量" in cells:
                        header = cells
                        name_i = cells.index("批次")
                        qty_i = cells.index("数据量")
                        continue
                    if header is None:
                        continue
                    name = cells[name_i] if name_i < len(cells) else ""
                    qty = cells[qty_i] if qty_i < len(cells) else ""
                    if name and qty and name not in ("批次",):
                        out[name] = qty.split(".")[0] if qty.replace(".", "", 1).isdigit() else qty
        return out

    def __norm_qty(self, qty):
        s = str(qty or "").strip()
        if not s:
            return ""
        if s.replace(".", "", 1).isdigit():
            return s.split(".")[0]
        m = re.search(r"\d+", s)
        return m.group(0) if m else ""

    def __md003_qty_map(self, product_id):
        counts = self.__parse_dd010_counts(self.__latest_data_content(product_id, "dd_010"))
        if not counts:
            counts = self.__parse_dd012_counts(self.__latest_data_content(product_id, "dd_012"))
        return counts or {}

    def __count_case_rows(self, content):
        n = 0

        def walk(ns):
            nonlocal n
            for node in ns or []:
                if not isinstance(node, dict):
                    continue
                rows = node.get("case_rows")
                if isinstance(rows, list):
                    n += sum(1 for r in rows if isinstance(r, dict))
                walk(node.get("children") or [])

        walk((content or {}).get("sections") or [])
        return n

    def __parse_dd002_qty_sum(self, content):
        total = 0
        found = False
        for _title, tables in self.__iter_content_tables(content):
            for tb in tables:
                if not isinstance(tb, list) or not tb:
                    continue
                header = None
                i_org = i_no = i_ret = i_act = None
                for row in tb:
                    if not isinstance(row, list):
                        continue
                    cells = [str(c or "").strip() for c in row]
                    if header is None and "数据来源" in cells and "医院编号" in cells:
                        header = cells
                        i_org = cells.index("数据来源")
                        i_no = cells.index("医院编号")
                        i_ret = cells.index("回传数据量") if "回传数据量" in cells else None
                        i_act = cells.index("实际接收量") if "实际接收量" in cells else None
                        continue
                    if header is None:
                        continue
                    if any("签字" in x for x in cells):
                        break
                    org = cells[i_org] if i_org is not None and i_org < len(cells) else ""
                    no = cells[i_no] if i_no is not None and i_no < len(cells) else ""
                    if not no or not org or org in ("数据来源", "无"):
                        continue
                    qty = ""
                    if i_ret is not None and i_ret < len(cells):
                        qty = cells[i_ret]
                    if not self.__norm_qty(qty) and i_act is not None and i_act < len(cells):
                        qty = cells[i_act]
                    n = self.__norm_qty(qty)
                    if n:
                        total += int(n)
                        found = True
        return str(total) if found else ""

    def __md003_actual_qty(self, product_id):
        for dt in ("dd_015_01", "dd_015_02", "dd_015_03"):
            n = self.__count_case_rows(self.__latest_data_content(product_id, dt))
            if n:
                return str(n)
        return self.__parse_dd002_qty_sum(self.__latest_data_content(product_id, "dd_002")) or ""

    def __fill_md003_qty_line(self, body, label, qty):
        n = self.__norm_qty(qty)
        if not n:
            return body
        pat = rf"{re.escape(label)}[：:]\s*\d+\s*例?\s*左右?"
        if not re.search(pat, body):
            return body
        return re.sub(pat, f"{label}：{n}例左右", body, count=1)

    def __apply_md003_qty(self, content, product_id):
        """各模块「数据」里的训练/测试/调优数据量要求是可编辑的需求数，打开和导出不按病例总数改写。"""
        return
        if not product_id or not isinstance(content, dict):
            return
        actual = self.__md003_actual_qty(product_id)
        counts = {} if actual else self.__md003_qty_map(product_id)
        if not actual and not counts:
            return
        last_kind = ""
        qty_labels = ("训练数据量要求", "测试数据量要求", "调优数据量要求")

        def walk(nodes):
            nonlocal last_kind
            for n in nodes or []:
                if not isinstance(n, dict):
                    continue
                title = self.__plain_title(n.get("title"))
                body = str(n.get("body") or "")
                blob = title + body
                kid_titles = [self.__plain_title(c.get("title")) for c in (n.get("children") or [])]
                if "标注任务分类" in kid_titles or "标注任务描述" in kid_titles:
                    if "肺叶" in title:
                        last_kind = "lobe"
                    elif "肺栓塞" in title:
                        last_kind = "pe"
                if title == "标注规则" or "肺叶" in title or "肺栓塞" in title:
                    if "肺叶" in blob:
                        last_kind = "lobe"
                    if "肺栓塞" in blob:
                        last_kind = "pe"
                if title == "数据":
                    new_body = body
                    if actual:
                        for label in qty_labels:
                            new_body = self.__fill_md003_qty_line(new_body, label, actual)
                    else:
                        kind = last_kind
                        if "交付时间" in body:
                            kind = "pe"
                        elif not kind:
                            kind = "lobe" if "肺叶" in body else "pe"
                        for label, ds_name in self.MD003_DATASETS.get(kind) or ():
                            new_body = self.__fill_md003_qty_line(new_body, label, counts.get(ds_name) or "")
                    n["body"] = new_body
                walk(n.get("children") or [])

        walk(content.get("sections") or [])

    def __to_obj(self, row: DataDoc, product: Product = None):
        obj = DataDocObj(**row.dict())
        obj.content = self.__normalize_content(obj.content, row.doc_type)
        # dd_007：查看时从章节模块管理自动获取模块章节（不修改数据库，只影响返回内容）
        if (row.doc_type or "") == "dd_007":
            self.__fill_dd007_chapters(obj.content, row.product_id)
        if (row.doc_type or "") == "md_003":
            self.__fill_md003_chapters(obj.content, row.product_id)
            self.__apply_md003_qty(obj.content, row.product_id)
        fill_chapter_images(obj.content, base_doc_type(row.doc_type or ""))
        from .serv_archive import archive_active
        if not archive_active():
            self.__fill_cover_meta(obj.content, obj.version)
        if anno_rule_chapter_id(row.doc_type) is not None:
            self.__anno_rule_content(obj.content, row.doc_type)
        if module_record_parts(row.doc_type):
            # 标题跟着算法模块名走，模块改名后打开即是新名称。
            title = doc_title(row.doc_type)
            for n in (obj.content or {}).get("sections") or []:
                if isinstance(n, dict) and n.get("ref_type") == "cover":
                    n["title"] = title
            set_record_title_row(obj.content, title)
        elif exam_parts(row.doc_type):
            self.__apply_exam_live(obj.content, row.doc_type)
        key = base_doc_type(row.doc_type or "")
        cover = serv_review_util.cover_date(row.product_id, key, row.version) if row.product_id else ""
        serv_review_util.fill_cover_dates(
            obj.content, cover,
            force=bool(serv_review_util.raised_doc_version(row.version) and cover) or serv_review_util.cover_date_overwrite(row.version, cover),
        )
        serv_review_util.fill_cover_signers(
            obj.content, serv_review_util.cover_signers(row.product_id, key) if row.product_id else {}
        )
        serv_review_util.fill_annex_reviews(
            obj.content, row.product_id, key, getattr(product, "name", "") or "", version=row.version,
        )
        if product:
            obj.product_name = product.name
            obj.product_version = product.full_version
            obj.product_full_version = product.full_version
            obj.product_type_code = product.type_code
            is_mod = bool(
                anno_rule_chapter_id(row.doc_type) is not None
                or module_record_parts(row.doc_type)
                or exam_parts(row.doc_type)
            )
            resolved = resolve_module_file_no(product.id, row.doc_type, obj.version) if is_mod else ""
            if not is_mod:
                resolved = serv_review_util.resolve_doc_file_no(product.id, "", obj.version, key)
            stored = (obj.file_no or "").strip()
            parts = stored.split("-")
            token = parts[2] if len(parts) >= 3 and parts[0].upper() == "TX" and parts[1].upper() == "TF" else ""
            prod_code = (getattr(product, "product_code", "") or "").strip()

            def _stem(no):
                bits = str(no or "").split("-")
                if bits and re.match(r"^A\d+$", bits[-1], re.I):
                    bits = bits[:-1]
                return "-".join(bits).upper()

            # 空编号按规则带出。已存编号的产品代号不是当前产品代码时重取。
            # 按模块建的文件，序号按模块顺序重取。手填的非 TX-TF 编号不动。
            if resolved and (not stored or (token and prod_code and token != prod_code)):
                obj.file_no = resolved
            elif resolved and stored and token and (is_mod or str(key or "").startswith("dd_005")):
                if _stem(stored) != _stem(resolved):
                    obj.file_no = resolved
        obj.file_no = sync_file_no_version(obj.file_no or "", getattr(row, "version", None) or "") or obj.file_no
        return obj

    @staticmethod
    def __migrate_cover_table(rows):
        """把旧版 2 列或「使用部门/版本号」封面迁移为 4 列：编制部门 / 数据部。"""
        rows = [r for r in (rows or []) if isinstance(r, list)]
        if rows and len(rows[0]) >= 4 and str(rows[0][0]).strip() == "编制部门":
            if not str(rows[0][1] if len(rows[0]) > 1 else "").strip():
                rows[0][1] = COVER_DEPT
            return rows
        items = [(str(r[0]).strip(), str(r[1]).strip() if len(r) > 1 else "") for r in rows if r]
        def val(*labels):
            for want in labels:
                for l, v in items:
                    if l == want:
                        return v
            return ""
        dates = [v for l, v in items if l == "日期"]
        d = lambda i: dates[i] if i < len(dates) else ""
        dept = val("编制部门", "使用部门", "编写部门") or COVER_DEPT
        ver = val("文件版本", "版本号") or "A0"
        return [
            ["编制部门", dept, "文件版本", ver],
            ["编制人", val("编制人"), "日期", d(0)],
            ["审核人", val("审核人"), "日期", d(1)],
            ["批准人", val("批准人"), "日期", d(2)],
            ["生效日期", val("生效日期"), "", ""],
        ]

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
        if result.get("ref_type") == "cover" and norm_tables:
            norm_tables = [self.__migrate_cover_table(norm_tables[0])] + norm_tables[1:]
        result["tables"] = norm_tables
        children = result.get("children")
        result["children"] = [self.__normalize_node(c) for c in children] if isinstance(children, list) else []
        return result

    @staticmethod
    def __ensure_sign_footer(content, header_pred):
        """表尾没有记录人/审核人时补两行，已有的不改。"""
        for n in (content or {}).get("sections") or []:
            if not isinstance(n, dict) or n.get("ref_type") in ("cover", "revision", "basic_info"):
                continue
            for tb in n.get("tables") or []:
                if not isinstance(tb, list) or not tb or not header_pred(tb):
                    continue
                blob = "\n".join(
                    "".join(str(c or "") for c in row) for row in tb if isinstance(row, list)
                )
                if "记录人" in blob:
                    continue
                width = max((len(r) for r in tb if isinstance(r, list)), default=4)
                for lab in ("记录人签字", "审核人签字"):
                    row = [""] * width
                    row[0] = lab
                    if width > 2:
                        row[2] = "日期"
                    tb.append(row)

    def __normalize_content(self, content, doc_type=None, product_id=None):
        if not isinstance(content, dict) or not isinstance(content.get("sections"), list):
            return self.__default_content(doc_type, product_id=product_id)
        out = {"sections": [self.__normalize_node(s) for s in content["sections"]]}
        self.__drop_product_info(out)
        annex_type = base_doc_type(doc_type) if anno_rule_chapter_id(doc_type) is not None else doc_type
        self.__ensure_review_annex(out, annex_type)
        if doc_type == "dd_006":
            self.__flatten_dd006_process(out)
        if doc_type == "md_003":
            self.__reshape_md003_tree(out)
        if doc_type in ENV_DOC_TYPES:
            self.__complete_env_maint_chapter(out, doc_type)
        base = base_doc_type(doc_type or "")
        if str(base).startswith("dd_008") or str(base).startswith("dd_009"):
            self.__ensure_sign_footer(
                out,
                lambda tb: any(
                    isinstance(row, list) and any(str(c or "").strip() in ("标注人员", "PID", "测试医生1") for c in row)
                    for row in tb
                ),
            )
        if base == "dd_010":
            self.__ensure_sign_footer(
                out,
                lambda tb: any(
                    isinstance(row, list) and any(x in [str(c or "").strip() for c in row] for x in ("数据所属医院", "数据集"))
                    for row in tb
                ),
            )
        return out

    @classmethod
    def __flatten_dd006_process(cls, content):
        """源 Word「评估流程」下 2.1～2.5 是正文，不是子章节；子章正文都空时折回。"""
        def walk(ns):
            for n in ns or []:
                if cls.__strip_num(n.get("title")) == "评估流程":
                    kids = n.get("children") or []
                    if kids and all(
                        not str(k.get("body") or "").strip()
                        and not (k.get("tables") or [])
                        and not (k.get("children") or [])
                        for k in kids
                    ):
                        lines = []
                        for i, k in enumerate(kids):
                            title = str(k.get("title") or "").strip()
                            if not title:
                                continue
                            if not re.match(r"^\d+\.\d+", title):
                                title = "2.%d %s" % (i + 1, title)
                            lines.append(title)
                        if lines:
                            old = str(n.get("body") or "").strip()
                            n["body"] = (old + "\n" + "\n".join(lines)).strip() if old else "\n".join(lines)
                        n["children"] = []
                walk(n.get("children") or [])
        walk((content or {}).get("sections") or [])

    @classmethod
    def __reshape_md003_tree(cls, content):
        """原 Word：1 肺叶分割 / 2 肺栓塞（各含任务分类、任务描述及规则～数据）/ 3 交付时间 / 附件不编号。扁平旧稿收成该树。"""
        sections = (content or {}).get("sections")
        if not isinstance(sections, list):
            return

        def plain(n):
            return cls.__strip_num(n.get("title"))

        def is_meta(n):
            t = plain(n)
            return n.get("ref_type") in ("cover", "revision", "basic_info") or t in ("文件修订记录", "产品信息")

        body = [n for n in sections if isinstance(n, dict) and not is_meta(n)]
        nested = False
        for n in body:
            t = plain(n)
            if t == "交付时间" or t.startswith("附件"):
                continue
            if any(plain(k) in ("标注任务分类", "标注任务描述") for k in (n.get("children") or [])):
                nested = True
                break
        if nested:
            return

        found = {"标注规则": [], "标注人员": [], "标注工具": [], "标注环节": [], "数据": []}

        def collect(ns):
            for n in ns or []:
                if not isinstance(n, dict):
                    continue
                t = plain(n)
                if t in found:
                    found[t].append(n)
                collect(n.get("children") or [])

        collect(sections)
        if len(found["标注规则"]) < 2 and len(found["数据"]) < 2:
            return

        lobe_class = (
            "本标注任务根据数据模态属于图像标注，数据模态CTPA图像；执行主体为人工标注。"
            "本标注任务属于结构化标注；标注结果以nii格式进行存储。"
            "标注结果给出肺叶分割的mask，作为肺叶分割模块的训练调优测试数据。"
        )
        pe_class = (
            "本标注任务根据数据模态属于图像标注，数据模态为CTPA图像；执行主体为人工标注。"
            "本标注任务属于结构化标注；标注结果以nii格式进行存储。"
            "标注结果给出栓子的分割mask，作为肺栓塞分割的训练调优数据。\n"
            "肺栓塞分诊的测试集只需要标记有无肺栓塞。"
        )
        lobe_data_fb = "训练数据量要求：3500例左右\n测试数据量要求：600例左右\n调优数据量要求：280例左右"
        pe_data_fb = "训练数据量要求：5900例左右\n测试数据量要求：600例左右\n调优数据量要求：280例左右"
        lobe_people = (
            "标注相关人员要求：标注人员要求为经过主治医生培训和考核的质控人员，培训由5年以上临床经验的医生进行。"
            "审核人员要求7年以上临床经验的医生，职称在中级及以上。仲裁人员要求职称在副主任医师及以上。"
        )
        pe_people = "训练集调优集" + lobe_people
        lobe_step = "请1位标注人员标记训练、调优和测试影像，标记肉眼可见的肺叶边缘，之后审核医生对标注人员的标记做审核，并且针对标记的边缘做调整。"
        pe_step = (
            "训练集调优集：请1位标注人员标记测试影像，标记肺栓塞栓子标签，之后审核医生对标注人员的标记做审核，并且针对分割标记做调整。\n"
            "测试集标记：两个标记人员背靠背标记有无肺栓塞，两个标记人员不一致的由仲裁医生仲裁。"
        )

        def qty_only(body, fallback):
            lines = []
            for ln in str(body or "").splitlines():
                s = ln.strip()
                if s.startswith("训练数据量要求") or s.startswith("测试数据量要求") or s.startswith("调优数据量要求"):
                    lines.append(s)
            return "\n".join(lines) if lines else fallback

        def node(title, body="", tables=None, children=None, images=None):
            out = {"title": title, "body": body or "", "tables": tables or [], "children": children or []}
            if images:
                out["images"] = images
            return out

        def take(src, title, default_body=""):
            if not src:
                return node(title, default_body)
            return node(title, src.get("body") or default_body, src.get("tables") or [], [], src.get("images") or [])

        datas = found["数据"]
        lobe_data_src = datas[0] if datas else None
        pe_data_src = datas[1] if len(datas) > 1 else None
        lobe_data_body = qty_only(lobe_data_src.get("body") if lobe_data_src else "", lobe_data_fb)
        pe_raw = pe_data_src.get("body") if pe_data_src else ""
        pe_data_body = qty_only(pe_raw, pe_data_fb)

        deliver_src = next((n for n in body if plain(n) == "交付时间"), None)
        deliver_body = str((deliver_src or {}).get("body") or "").strip()
        if not deliver_body:
            m = re.search(r"交付时间\s*\n\s*([^\n]+)", pe_raw or "")
            deliver_body = (m.group(1).strip() if m else "") or "2023.1.17下班前。"

        annex = next((n for n in body if cls.__is_annex_title(n.get("title"))), None)
        rules, people, tools, steps = found["标注规则"], found["标注人员"], found["标注工具"], found["标注环节"]

        lobe_desc = [
            take(rules[0] if rules else None, "标注规则", "见《肺叶分割数据标注规则》。"),
            take(people[0] if people else None, "标注人员", lobe_people),
            take(tools[0] if tools else None, "标注工具", "标注工具：3D Slicer（4.10.2）。"),
            take(steps[0] if steps else None, "标注环节", lobe_step),
            take(lobe_data_src, "数据", lobe_data_fb),
        ]
        lobe_desc[-1]["body"] = lobe_data_body
        pe_desc = [
            take(rules[1] if len(rules) > 1 else None, "标注规则", "见《肺栓塞分割数据标注规则》。"),
            take(people[1] if len(people) > 1 else None, "标注人员", pe_people),
            take(tools[1] if len(tools) > 1 else None, "标注工具", "训练调优标注工具：3D Slicer（4.10.2）。\n测试数据标记工具：fancyviewer"),
            take(steps[1] if len(steps) > 1 else None, "标注环节", pe_step),
            take(pe_data_src, "数据", pe_data_fb),
        ]
        pe_desc[-1]["body"] = pe_data_body

        new_body = [
            node("肺叶分割", "", [], [node("标注任务分类", lobe_class), node("标注任务描述", "", [], lobe_desc)]),
            node("肺栓塞", "", [], [node("标注任务分类", pe_class), node("标注任务描述", "", [], pe_desc)]),
            node("交付时间", deliver_body),
        ]
        if annex:
            new_body.append(annex)
        content["sections"] = [n for n in sections if is_meta(n)] + new_body

    @classmethod
    def __drop_product_info(cls, content):
        """原样例没有独立「产品信息」章；新增/打开/导出时去掉。"""
        def drop(ns):
            out = []
            for n in ns or []:
                t = cls.__strip_num(n.get("title"))
                if n.get("ref_type") == "basic_info" or t == "产品信息":
                    continue
                n["children"] = drop(n.get("children") or [])
                out.append(n)
            return out
        content["sections"] = drop((content or {}).get("sections") or [])

    @classmethod
    def __is_annex_title(cls, title):
        t = cls.__strip_num(title).replace(" ", "")
        return t.startswith("附件") and "评审记录" in t

    @staticmethod
    def __is_review_grid(tb):
        return isinstance(tb, list) and tb and isinstance(tb[0], list) and "评审记录" in str(tb[0][0] or "")

    @staticmethod
    def __cell_eq_nonempty(a, b):
        sa, sb = str(a or ""), str(b or "")
        return sa == sb and sa.strip() != ""

    def __grid_span_origins(self, grid):
        rows = [list(r) for r in grid]
        r_n = len(rows)
        c_n = max((len(r) for r in rows), default=0)
        for r in rows:
            while len(r) < c_n:
                r.append("")
        skip = [[False] * c_n for _ in range(r_n)]
        colspan = [[1] * c_n for _ in range(r_n)]
        rowspan = [[1] * c_n for _ in range(r_n)]
        for r in range(r_n):
            c = 0
            while c < c_n:
                if skip[r][c]:
                    c += 1
                    continue
                c2 = c
                while c2 + 1 < c_n and self.__cell_eq_nonempty(rows[r][c], rows[r][c2 + 1]):
                    c2 += 1
                colspan[r][c] = c2 - c + 1
                for k in range(c + 1, c2 + 1):
                    skip[r][k] = True
                c = c2 + 1
        for r in range(r_n):
            for c in range(c_n):
                if skip[r][c]:
                    continue
                if c != 0:
                    continue
                if not str(rows[r][c] or "").strip():
                    continue
                cs = colspan[r][c]
                r2 = r
                while r2 + 1 < r_n:
                    if skip[r2 + 1][c] or colspan[r2 + 1][c] != cs:
                        break
                    if not self.__cell_eq_nonempty(rows[r][c], rows[r2 + 1][c]):
                        break
                    r2 += 1
                rs = r2 - r + 1
                if rs > 1:
                    rowspan[r][c] = rs
                    for k in range(r + 1, r2 + 1):
                        skip[k][c] = True
        origins = []
        for r in range(r_n):
            for c in range(c_n):
                if skip[r][c]:
                    continue
                origins.append((r, c, rowspan[r][c], colspan[r][c]))
        return rows, origins

    @classmethod
    def __ensure_review_annex(cls, content, doc_type=None):
        """原 Word 有评审表的，附件为空则补上；误挂在其它章节的评审表挪回附件。"""
        sections = (content or {}).get("sections")
        if not isinstance(sections, list):
            return

        def strip_annex_line(n):
            body = str(n.get("body") or "")
            lines = [ln for ln in body.split("\n") if ln.strip() not in ("附件 1 评审记录", "附件1 评审记录")]
            n["body"] = "\n".join(lines).rstrip()

        annex_nodes = []

        def find(ns):
            for n in ns or []:
                if not isinstance(n, dict):
                    continue
                strip_annex_line(n)
                if cls.__is_annex_title(n.get("title")):
                    annex_nodes.append(n)
                find(n.get("children") or [])

        find(sections)
        annex = annex_nodes[0] if annex_nodes else None
        annex_ids = {id(n) for n in annex_nodes}
        pulled = []

        def pull(ns):
            for n in ns or []:
                if not isinstance(n, dict):
                    continue
                if id(n) in annex_ids:
                    pull(n.get("children") or [])
                    continue
                keep = []
                for tb in (n.get("tables") or []):
                    if cls.__is_review_grid(tb):
                        pulled.append(tb)
                    else:
                        keep.append(tb)
                n["tables"] = keep
                pull(n.get("children") or [])

        pull(sections)
        src = copy.deepcopy(REVIEW_TABLES.get(doc_type) or []) if doc_type else []
        table = None
        if annex:
            existing = [tb for tb in (annex.get("tables") or []) if cls.__is_review_grid(tb)]
            table = existing[0] if existing else (pulled[0] if pulled else (src or None))
            if table:
                annex["tables"] = [table]
                annex["title"] = "附件 1 评审记录"
        elif pulled or src:
            table = pulled[0] if pulled else src
            sections.append({"title": "附件 1 评审记录", "body": "", "tables": [table], "children": []})

    @staticmethod
    def __fill_cover_meta(content, version):
        """封面编制部门 / 文件版本：仅填空。"""
        for section in (content or {}).get("sections") or []:
            if not isinstance(section, dict):
                continue
            for table in (section.get("tables") or []):
                if not isinstance(table, list):
                    continue
                for row in table:
                    if not isinstance(row, list) or not row:
                        continue
                    label = str(row[0] or "").strip()
                    if label in ("编制部门", "使用部门", "编写部门") and len(row) >= 2:
                        if not str(row[1] or "").strip():
                            row[1] = COVER_DEPT
                    if label in ("文件版本", "版本号") and len(row) >= 4:
                        if version and not str(row[3] or "").strip():
                            row[3] = version

    def __autofill_for_export(self, content, obj: DataDocObj):
        from .serv_archive import archive_active
        if archive_active():
            return content
        sections = (content or {}).get("sections") or []
        prod_id = obj.product_id
        if not prod_id:
            return content
        product = db.session.execute(select(Product).where(Product.id == prod_id)).scalars().first()
        info = self.__collect_autofill(prod_id, product, obj.version, obj.doc_type)
        for node in sections:
            self.__fill_node(node, info)
        if obj.doc_type in ENV_DOC_TYPES:
            def walk(ns):
                for n in ns or []:
                    if isinstance(n, dict):
                        self.__fill_env_maint_node(n, info)
                        walk(n.get("children") or [])
            walk(sections)
            self.__rebuild_env_checks(content, info)
        self.__fill_cover_meta(content, obj.version)
        key = ANNO_RULE_BASE if anno_rule_chapter_id(obj.doc_type) is not None else (obj.doc_type or "")
        cover = info.get("env_cover_date") or serv_review_util.cover_date(prod_id, key, obj.version)
        serv_review_util.fill_cover_dates(
            content, cover,
            force=bool(serv_review_util.raised_doc_version(obj.version) and cover) or serv_review_util.cover_date_overwrite(obj.version, cover),
        )
        serv_review_util.fill_cover_signers(content, serv_review_util.cover_signers(prod_id, key))
        serv_review_util.fill_annex_reviews(content, prod_id, key, getattr(product, "name", "") or "", version=obj.version)
        if key == "md_003":
            self.__fill_md003_chapters(content, prod_id)
            self.__apply_md003_qty(content, prod_id)
        fill_chapter_images(content, base_doc_type(key))
        return content

    def __collect_autofill(self, prod_id, product, doc_version, doc_type):
        prod_name = (getattr(product, "name", "") or "").strip()
        full_version = (getattr(product, "full_version", "") or "").strip()
        product_code = (getattr(product, "product_code", "") or "").strip()
        scope = (getattr(product, "scope", "") or "").strip()

        tl_rows = db.session.execute(
            select(ProjectTimelineRow).where(ProjectTimelineRow.prod_id == prod_id)
        ).scalars().all()
        cell_map = {}
        data_dept_map = {}
        if tl_rows:
            for c in db.session.execute(
                select(ProjectTimelineCell).where(ProjectTimelineCell.row_id.in_([r.id for r in tl_rows]))
            ).scalars().all():
                cell_map.setdefault(c.row_id, []).append(c.output_result or "")
                if c.dept == "数据部":
                    data_dept_map[c.row_id] = c.output_result or ""

        def to_int(v):
            digits = re.sub(r"[^\d]", "", str(v or ""))
            return int(digits) if digits else None

        date_rows = [r for r in tl_rows if (r.row_type or "date") == "date" and to_int(r.year) and to_int(r.month)]

        def date_key(r):
            return to_int(r.year) * 10000 + to_int(r.month) * 100 + (to_int(r.day) or 0)

        kws = doc_keywords(doc_type) or [doc_title(doc_type)]
        file_rows = [
            r for r in date_rows
            if any(serv_review_util.text_matches_doc_version(v, kws, doc_version) for v in cell_map.get(r.id, []))
        ]
        file_date = ""
        if file_rows:
            fr = min(file_rows, key=date_key)
            file_date = f"{to_int(fr.year)}年{to_int(fr.month)}月{to_int(fr.day)}日"

        members = db.session.execute(select(ProjectMember).where(ProjectMember.prod_id == prod_id)).scalars().all()
        def find_member(pred):
            for m in members:
                if pred(str(m.role or "")):
                    return (m.name or "").strip()
            return ""
        def member_names(pred):
            return [(m.name or "").strip() for m in members if (m.name or "").strip() and pred(str(m.role or ""))]
        modeler = find_member(lambda r: "模型" in r)
        algo = find_member(lambda r: "算法" in r)
        approver = find_member(lambda r: "负责人" in r)

        env_weeks = []
        env_assets = None
        env_checker = env_title = ""
        env_cover_date = ""
        if doc_type in ENV_DOC_TYPES:
            env_title = "开发环境维护记录" if doc_type == "dd_016" else "标注环境维护记录"
            env_rows = date_rows
            env_dept = data_dept_map
            if not date_rows:
                sib = serv_review_util.timeline_rows_with_sibling(prod_id)
                env_rows = [r for r in sib if (r.row_type or "date") == "date" and to_int(r.year) and to_int(r.month)]
                env_dept = {}
                if env_rows:
                    for c in db.session.execute(
                        select(ProjectTimelineCell).where(ProjectTimelineCell.row_id.in_([r.id for r in env_rows]))
                    ).scalars().all():
                        if c.dept == "数据部":
                            env_dept[c.row_id] = c.output_result or ""
            starts, ends, marked = [], [], []
            for r in env_rows:
                y, m, d = to_int(r.year), to_int(r.month), to_int(r.day) or 1
                try:
                    dt = date(y, m, d)
                except Exception:
                    continue
                text = env_dept.get(r.id, "") or ""
                if not serv_review_util.timeline_text_for_version(text, doc_version):
                    continue
                if "试标注记录" in text:
                    starts.append(dt)
                if "数据库维护记录" in text:
                    ends.append(dt)
                if env_title in text:
                    marked.append(dt)
            if not starts:
                starts = marked
            if not ends:
                ends = marked
            if starts and ends and min(starts) <= max(ends):
                env_weeks = self.__week_ranges_from_dates([min(starts), max(ends)])
                last = max(ends)
                file_date = f"{last.year}年{last.month}月{last.day}日"
                env_cover_date = f"{last.year}.{last.month:02d}.{last.day:02d}"
            eq_doc = db.session.execute(
                select(DataDoc).where(DataDoc.product_id == prod_id, DataDoc.doc_type == "dd_eq").order_by(DataDoc.id.desc())
            ).scalars().first()
            if eq_doc:
                env_assets = self.__parse_eq_codes(eq_doc.content if isinstance(eq_doc.content, dict) else {})
            checkers = member_names(lambda r: r == "数据部负责人") or member_names(lambda r: r == "数据负责人") or member_names(lambda r: "数据" in r)
            env_checker = serv_review_util._sign_by_name(checkers[0] if checkers else "") or (checkers[0] if checkers else "")

        return {
            "prod_name": prod_name, "full_version": full_version, "product_code": product_code,
            "scope": scope, "file_date": file_date, "version": doc_version,
            "prod_id": prod_id, "revision_keywords": kws,
            "reviser": modeler or algo, "approver": approver,
            "doc_type": doc_type, "env_weeks": env_weeks, "env_assets": env_assets,
            "env_checker": env_checker, "env_title": env_title, "env_cover_date": env_cover_date,
        }

    @staticmethod
    def __strip_num(title):
        return re.sub(r"^\s*\d+(?:\.\d+)*[\.、\s]*", "", str(title or "")).strip()

    def __fill_node(self, node, info):
        ref = node.get("ref_type")
        title = self.__strip_num(node.get("title"))
        if ref == "revision" or title == "文件修订记录":
            tables = node.get("tables") or []
            if tables and isinstance(tables[0], list):
                t = tables[0]
                cols = len(t[0]) if t and t[0] else 5
                while len(t) < 6:
                    t.append([""] * cols)
                row = t[1]
                def set_if(i, val):
                    if val and not str(row[i] if i < len(row) else "").strip():
                        row[i] = val
                env_rev = ""
                if info.get("doc_type") in ENV_DOC_TYPES and info.get("env_cover_date"):
                    env_rev = serv_review_util._revision_date_text(info.get("env_cover_date"), cn_date=True)
                if env_rev:
                    row[0] = env_rev
                elif not serv_review_util.fill_list_revision_dates(
                    t, info.get("prod_id"), info.get("revision_keywords") or [], cn_date=True,
                ):
                    set_if(0, info["file_date"])
                set_if(1, info["version"])
                if not str(row[2] if len(row) > 2 else "").strip():
                    row[2] = "首次发布"
                set_if(3, info["reviser"])
                set_if(4, info["approver"])
        if ref == "basic_info" or title == "产品信息":
            label_map = {
                "产品名称": info["prod_name"],
                "软件版本": info["full_version"],
                "完整版本": info["full_version"],
                "产品标识": info["product_code"],
                "产品代码": info["product_code"],
                "适用范围": info["scope"],
                "预期用途": info["scope"],
                "项目名称": info["prod_name"],
            }
            for table in (node.get("tables") or []):
                for row in table:
                    if not isinstance(row, list) or len(row) < 2:
                        continue
                    key = str(row[0]).strip()
                    if key in label_map and label_map[key] and not str(row[1] or "").strip():
                        row[1] = label_map[key]
        for child in (node.get("children") or []):
            self.__fill_node(child, info)

    def __exists(self, product_id, doc_type, version, exclude_id=None):
        sql = select(func.count(DataDoc.id)).where(
            DataDoc.product_id == product_id,
            DataDoc.doc_type == doc_type,
            DataDoc.version == version,
        )
        if exclude_id:
            sql = sql.where(DataDoc.id != exclude_id)
        return (db.session.execute(sql).scalar() or 0) > 0

    @staticmethod
    def __is_env_check_grid(tb):
        return isinstance(tb, list) and tb and isinstance(tb[0], list) and str(tb[0][0] or "").strip() == "env_check"

    @staticmethod
    def __asset_cell_text(value):
        text = str(value or "").replace("\u200b", "").replace("\u200c", "").replace("\u200d", "").replace("\ufeff", "").replace("\u00a0", " ")
        return re.sub(r"\s+", " ", text).strip()

    @staticmethod
    def __merge_asset_name_version(table, grid):
        """资产表「产品名称」「完整版本」连续相同非空格纵向合并。"""
        header = [Server.__asset_cell_text(c) for c in grid[0]] if grid and isinstance(grid[0], list) else []
        cols = [i for i, h in enumerate(header) if h in ("产品名称", "完整版本")]
        if not cols:
            cols = [2, 3]
        n = len(grid)
        for col in cols:
            r = 1
            while r < n:
                row = grid[r] if isinstance(grid[r], list) else []
                val = Server.__asset_cell_text(row[col] if col < len(row) else "")
                if not val:
                    r += 1
                    continue
                r2 = r
                while r2 + 1 < n:
                    nxt = grid[r2 + 1] if isinstance(grid[r2 + 1], list) else []
                    nv = Server.__asset_cell_text(nxt[col] if col < len(nxt) else "")
                    if nv != val:
                        break
                    r2 += 1
                if r2 > r:
                    for rr in range(r + 1, r2 + 1):
                        table.cell(rr, col).text = ""
                    table.cell(r, col).merge(table.cell(r2, col))
                r = r2 + 1

    @staticmethod
    def __set_table_widths(table, widths):
        table.autofit = False
        tbl_pr = table._tbl.tblPr
        layout = tbl_pr.find(qn("w:tblLayout"))
        if layout is None:
            layout = OxmlElement("w:tblLayout")
            tbl_pr.append(layout)
        layout.set(qn("w:type"), "fixed")
        grid = table._tbl.find(qn("w:tblGrid"))
        if grid is not None:
            for old in list(grid):
                grid.remove(old)
            for w in widths:
                col = OxmlElement("w:gridCol")
                col.set(qn("w:w"), str(w))
                grid.append(col)
        for row in table.rows:
            cells = row.cells
            seen = set()
            for i, w in enumerate(widths):
                if i >= len(cells):
                    break
                tc = cells[i]._tc
                if id(tc) in seen:
                    continue
                seen.add(id(tc))
                tc_pr = tc.get_or_add_tcPr()
                tc_w = tc_pr.find(qn("w:tcW"))
                if tc_w is None:
                    tc_w = OxmlElement("w:tcW")
                    tc_pr.append(tc_w)
                tc_w.set(qn("w:w"), str(w))
                tc_w.set(qn("w:type"), "dxa")

    def __fit_asset_table(self, table):
        self.__set_table_widths(table, [2400, 6800, 3400, 2200])

    def __fit_check_table(self, table, leaves):
        weights = []
        for col in leaves:
            kind = col.get("type")
            if kind == "date":
                weights.append(16)
            elif kind == "problem":
                weights.append(20)
            elif kind == "checker":
                weights.append(12)
            else:
                weights.append(8)
        total = sum(weights) or 1
        self.__set_table_widths(table, [max(700, int(w * 14800 / total)) for w in weights])

    def __stamp_env_page(self, document):
        """周检表横向排。方向写进 w:orient，避免只改宽高时被当成竖向。"""
        for section in document.sections:
            pg_sz = section._sectPr.find(qn("w:pgSz"))
            if pg_sz is None:
                pg_sz = OxmlElement("w:pgSz")
                section._sectPr.insert(0, pg_sz)
            pg_sz.set(qn("w:w"), "16838")
            pg_sz.set(qn("w:h"), "11906")
            pg_sz.set(qn("w:orient"), "landscape")
            pg_sz.set(qn("w:code"), "9")

    @staticmethod
    def __is_asset_grid(tb):
        if not (isinstance(tb, list) and tb and isinstance(tb[0], list) and tb[0]):
            return False
        hdr = [str(c or "") for c in tb[0]]
        return str(hdr[0] or "").strip() == "资产编码" and any("设备信息" in h for h in hdr)

    @staticmethod
    def __env_check_leaves(doc_type, kind):
        cols = []
        for gl, leaves in ENV_CHECK_GROUPS.get((doc_type, kind), ENV_CHECK_GROUPS[("dd_016", "dev")]):
            if leaves:
                for lf in leaves:
                    cols.append({"label": lf, "type": "check"})
            else:
                t = "date" if gl == "日期" else "problem" if gl.startswith("出现的问题") else "checker" if gl == "检查人" else "check"
                cols.append({"label": gl, "type": t})
        return cols

    @classmethod
    def __env_check_defaults(cls, doc_type, kind):
        out = []
        for c in cls.__env_check_leaves(doc_type, kind):
            if c["type"] != "check":
                continue
            lb = c["label"]
            out.append("否" if ("更新升级" in lb or "日志是否错误" in lb) else "是")
        return out

    def __complete_env_maint_chapter(self, content, doc_type):
        if doc_type not in ENV_DOC_TYPES:
            return
        want = "开发环境维护记录" if doc_type == "dd_016" else "标注环境维护记录"
        after = "开发环境定期检查" if doc_type == "dd_016" else "标注环境定期检查"
        old = "开发环境定期验证" if doc_type == "dd_016" else "标注环境定期验证"
        sections = (content or {}).get("sections")
        if not isinstance(sections, list):
            return

        def rename(ns):
            for n in ns or []:
                if not isinstance(n, dict):
                    continue
                if self.__strip_num(n.get("title")) == old:
                    n["title"] = after
                rename(n.get("children") or [])

        rename(sections)

        def find_title(ns, name):
            for n in ns or []:
                if not isinstance(n, dict):
                    continue
                if self.__strip_num(n.get("title")) == name:
                    return n
                hit = find_title(n.get("children") or [], name)
                if hit:
                    return hit
            return None

        if find_title(sections, want):
            inspect = find_title(sections, after)
            self.__ensure_asset_header(inspect)
            return
        new_node = {"title": want, "body": "", "tables": [], "children": []}
        idx = next((i for i, n in enumerate(sections) if isinstance(n, dict) and self.__strip_num(n.get("title")) == after), -1)
        if idx >= 0:
            sections.insert(idx + 1, new_node)
        else:
            sections.append(new_node)
        self.__ensure_asset_header(find_title(sections, after))

    @staticmethod
    def __ensure_asset_header(node):
        if not isinstance(node, dict):
            return
        tables = node.get("tables") or []
        for i, tb in enumerate(tables):
            if not (isinstance(tb, list) and tb and isinstance(tb[0], list)):
                continue
            hdr = [str(c or "") for c in tb[0]]
            if str(hdr[0] or "").strip() == "资产编码":
                continue
            if len(hdr) >= 2:
                tables[i] = [["资产编码", "设备信息", "产品名称", "完整版本"]] + tb
        node["tables"] = tables

    @staticmethod
    def __week_ranges_from_dates(dates):
        if not dates:
            return []
        start_d, end_d = min(dates), max(dates)
        if start_d > end_d:
            return []

        def fmt(d):
            return f"{d.year}.{d.month:02d}.{d.day:02d}"

        ranges = []
        cur = start_d - timedelta(days=start_d.weekday())
        while cur <= end_d:
            monday = cur
            friday = monday + timedelta(days=4)
            ws = max(monday, start_d)
            we = min(friday, end_d)
            if ws.weekday() >= 5:
                cur = monday + timedelta(days=7)
                continue
            if we.weekday() >= 5:
                we = friday
            if ws <= we:
                ranges.append(f"{fmt(ws)}- {fmt(we)}")
            cur = monday + timedelta(days=7)
        return ranges

    def __parse_eq_table(self, tb, usage_contains=""):
        out, seen = [], set()
        if not isinstance(tb, list):
            return out
        hi = brand_i = code_i = name_i = usage_i = -1
        for i, row in enumerate(tb):
            if not isinstance(row, list):
                continue
            cells = [str(c or "").strip() for c in row]
            if any(c == "品牌" for c in cells) and any("资产编码" in c for c in cells):
                hi = i
                brand_i = next(j for j, c in enumerate(cells) if c == "品牌")
                code_i = next(j for j, c in enumerate(cells) if "资产编码" in c)
                name_i = next((j for j, c in enumerate(cells) if c == "名称"), -1)
                usage_i = next((j for j, c in enumerate(cells) if c == "用途"), -1)
                break
        if hi < 0:
            return out
        for row in tb[hi + 1:]:
            if not isinstance(row, list):
                continue
            brand = str(row[brand_i] if brand_i < len(row) else "").strip()
            code = str(row[code_i] if code_i < len(row) else "").strip()
            name = str(row[name_i] if 0 <= name_i < len(row) else "").strip()
            usage = str(row[usage_i] if 0 <= usage_i < len(row) else "").strip()
            if name == "显示器":
                continue
            if usage_contains and usage_contains not in usage:
                continue
            if brand in ("组装机", "Apple") and code and code not in seen:
                seen.add(code)
                out.append((code, usage))
        return out

    def __parse_eq_codes(self, content, usage_contains=""):
        if isinstance(content, dict) and isinstance(content.get("rows"), list):
            return self.__parse_eq_table(content.get("rows"), usage_contains)
        out, seen = [], set()
        for code, usage in self.__parse_eq_table_walk((content or {}).get("sections") or [], usage_contains):
            if code not in seen:
                seen.add(code)
                out.append((code, usage))
        return out

    def __parse_eq_table_walk(self, ns, usage_contains=""):
        out = []
        for n in ns or []:
            if not isinstance(n, dict):
                continue
            for tb in n.get("tables") or []:
                out.extend(self.__parse_eq_table(tb, usage_contains))
            out.extend(self.__parse_eq_table_walk(n.get("children") or [], usage_contains))
        return out

    def __fill_env_maint_node(self, node, info):
        eq_assets = info.get("env_assets")
        prod_name = info.get("prod_name") or ""
        full_version = info.get("full_version") or ""
        tables = node.get("tables") or []
        for ti, tb in enumerate(tables):
            if not isinstance(tb, list) or not self.__is_asset_grid(tb):
                continue
            old = {}
            for row in tb[1:]:
                if isinstance(row, list) and row:
                    code = str(row[0] or "").strip()
                    if code:
                        old[code] = str(row[1] if len(row) > 1 else "")
            hdr = [str(c or "") for c in tb[0]]
            hdr = hdr[:4] if len(hdr) >= 4 else ["资产编码", "设备信息", "产品名称", "完整版本"]
            doc_type = info.get("doc_type") or ""
            from src.serv.serv_model_doc import default_device_info
            if eq_assets is not None:
                body = []
                for code, _u in eq_assets:
                    kept = str(old.get(code, "") or "")
                    body.append([code, kept if kept.strip() else default_device_info(code, doc_type), prod_name, full_version])
                tables[ti] = [hdr] + body
            else:
                new_tb = [hdr]
                for row in tb[1:]:
                    if not isinstance(row, list):
                        continue
                    next_row = list(row)
                    while len(next_row) < 4:
                        next_row.append("")
                    if not str(next_row[1] or "").strip():
                        next_row[1] = default_device_info(next_row[0], doc_type)
                    next_row[2] = prod_name
                    next_row[3] = full_version
                    new_tb.append(next_row)
                tables[ti] = new_tb
        node["tables"] = tables

    def __collect_asset_codes(self, content):
        out, seen = [], set()

        def walk(ns):
            for n in ns or []:
                if not isinstance(n, dict):
                    continue
                for tb in n.get("tables") or []:
                    if not self.__is_asset_grid(tb):
                        continue
                    for row in tb[1:]:
                        if not isinstance(row, list) or not row:
                            continue
                        code = str(row[0] or "").strip()
                        if code and code not in seen:
                            seen.add(code)
                            out.append((code, ""))
                walk(n.get("children") or [])

        walk((content or {}).get("sections") or [])
        return out

    def __rebuild_env_checks(self, content, info):
        want = info.get("env_title") or ""
        doc_type = info.get("doc_type") or "dd_016"
        weeks = info.get("env_weeks") or []
        checker = info.get("env_checker") or ""
        assets = info.get("env_assets")
        if assets is None:
            assets = self.__collect_asset_codes(content)

        def find_title(ns, name):
            for n in ns or []:
                if not isinstance(n, dict):
                    continue
                if self.__strip_num(n.get("title")) == name:
                    return n
                hit = find_title(n.get("children") or [], name)
                if hit:
                    return hit
            return None

        node = find_title((content or {}).get("sections") or [], want)
        if not node:
            return
        old = {}
        for tb in node.get("tables") or []:
            if not self.__is_env_check_grid(tb):
                continue
            code = str(tb[0][2] if len(tb[0]) > 2 else "")
            by_date = {}
            for row in tb[1:]:
                if isinstance(row, list) and row:
                    by_date[str(row[0] or "")] = [str(c or "") for c in row]
            old[code] = by_date
        tables = []
        for code, usage in assets or []:
            kind = "server" if "共用" in str(usage or "") else "dev"
            defaults = self.__env_check_defaults(doc_type, kind)
            prev = old.get(code) or {}
            rows = [["env_check", kind, code]]
            for w in weeks:
                p = prev.get(w) or []
                same = len(p) == len(defaults) + 3
                marks = []
                for i, d in enumerate(defaults):
                    v = str(p[i + 1] if same and i + 1 < len(p) else "").strip()
                    marks.append(v if v in ("是", "否") else d)
                problem = str(p[len(defaults) + 1] if same and len(p) > len(defaults) + 1 else "").strip() or "无"
                rows.append([w] + marks + [problem, checker])
            tables.append(rows)
        node["tables"] = tables

    def __apply_env_eq_assets(self, obj: DataDocObj, product: Product = None):
        if obj.doc_type not in ENV_DOC_TYPES or not obj.product_id:
            return
        info = self.__collect_autofill(obj.product_id, product, obj.version, obj.doc_type)

        def walk(ns):
            for n in ns or []:
                if isinstance(n, dict):
                    self.__fill_env_maint_node(n, info)
                    walk(n.get("children") or [])

        walk((obj.content or {}).get("sections") or [])
        self.__rebuild_env_checks(obj.content, info)

    async def add_data_doc(self, form: DataDocForm):
        try:
            doc_type = resolve_exam_alias((form.doc_type or "").strip(), form.product_id)
            if EXAM_ALIAS_RE.match((form.doc_type or "").strip()) and not doc_type:
                return Resp.resp_err(msg="该算法模块不属于所选产品")
            if module_record_parts(doc_type):
                ch = module_record_chapter(doc_type)
                if not ch or ch.prod_id != form.product_id:
                    return Resp.resp_err(msg="该算法模块不属于所选产品")
            elif exam_parts(doc_type):
                ch = _exam_chapter(exam_parts(doc_type)[1])
                if not ch or ch.prod_id != form.product_id:
                    return Resp.resp_err(msg="该算法模块不属于所选产品")
            elif anno_rule_chapter_id(doc_type) is not None:
                from ..model.prod_algo_module import ProdAlgoModule
                ch = _anno_rule_chapter(doc_type)
                nav = ch and db.session.execute(
                    select(ProdAlgoModule.id).where(
                        ProdAlgoModule.prod_id == form.product_id,
                        ProdAlgoModule.name == str(ch.name or "").strip(),
                    )
                ).first()
                if not ch or ch.prod_id != form.product_id or not nav:
                    return Resp.resp_err(msg="该算法模块不属于所选产品")
            elif doc_type not in DOC_META:
                return Resp.resp_err(msg=ts("msg_err_param"))
            if self.__exists(form.product_id, doc_type, form.version):
                return Resp.resp_err(msg=ts("msg_obj_exist"))
            payload = form.dict(exclude_none=True)
            payload["doc_type"] = doc_type
            row = DataDoc(**payload)
            row.id = None
            is_mod = bool(
                anno_rule_chapter_id(doc_type) is not None
                or module_record_parts(doc_type)
                or exam_parts(doc_type)
            )
            if is_mod and not (form.file_no or "").strip():
                row.file_no = resolve_module_file_no(form.product_id, doc_type, form.version) or None
            else:
                no_key = ANNO_RULE_BASE if anno_rule_chapter_id(doc_type) is not None else doc_type
                row.file_no = serv_review_util.resolve_doc_file_no(form.product_id, form.file_no, form.version, no_key) or None
            row.content = self.__normalize_content(row.content, doc_type, product_id=form.product_id)
            db.session.add(row)
            db.session.commit()
            return Resp.resp_ok(data=DataDocForm(id=row.id, doc_type=doc_type))
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def duplicate_data_doc(self, id: int, product_id: int = None):
        try:
            fromdoc: DataDoc = db.session.execute(select(DataDoc).where(DataDoc.id == id)).scalars().first()
            if not fromdoc:
                return Resp.resp_err(msg=ts("msg_obj_null"))
            target_pid = product_id or fromdoc.product_id
            if target_pid != fromdoc.product_id and (
                module_record_parts(fromdoc.doc_type) or exam_parts(fromdoc.doc_type) or anno_rule_chapter_id(fromdoc.doc_type) is not None
            ):
                return Resp.resp_err(msg="按算法模块建的记录不能复制到其它产品")
            all_versions = db.session.execute(
                select(DataDoc.version).where(DataDoc.product_id == target_pid, DataDoc.doc_type == fromdoc.doc_type)
            ).scalars().all()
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
            newdoc = DataDoc(
                product_id=target_pid,
                doc_type=fromdoc.doc_type,
                version=version,
                file_no=sync_file_no_version(
                    (fromdoc.file_no or "").strip()
                    or serv_review_util.resolve_doc_file_no(
                        target_pid, "", version,
                        ANNO_RULE_BASE if anno_rule_chapter_id(fromdoc.doc_type) is not None else fromdoc.doc_type,
                    )
                    or "",
                    version,
                ) or None,
                change_log=fromdoc.change_log,
                content=copy.deepcopy(self.__normalize_content(fromdoc.content, fromdoc.doc_type)),
            )
            db.session.add(newdoc)
            serv_review_util.add_raised_copy_dhf(
                target_pid, fromdoc.product_id, getattr(fromdoc, "file_no", None), version, '',
            )
            db.session.commit()
            return Resp.resp_ok(data=DataDocForm(id=newdoc.id))
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def update_data_doc(self, form: DataDocForm):
        try:
            row: DataDoc = db.session.execute(select(DataDoc).where(DataDoc.id == form.id)).scalars().first()
            if not row:
                return Resp.resp_err(msg=ts("msg_obj_null"))
            payload = form.dict(exclude_none=True)
            payload.pop("doc_type", None)
            next_pid = payload.get("product_id", row.product_id)
            next_ver = payload.get("version", row.version)
            product_changed = next_pid != row.product_id
            if product_changed or next_ver != row.version:
                if self.__exists(next_pid, row.doc_type, next_ver, exclude_id=row.id):
                    return Resp.resp_err(msg=ts("msg_obj_exist"))
            for key, value in payload.items():
                if key == "id":
                    continue
                if key == "content":
                    value = self.__normalize_content(value, row.doc_type)
                    if product_changed:
                        prod = db.session.execute(select(Product).where(Product.id == next_pid)).scalars().first()
                        value = serv_review_util.fill_annex_reviews(
                            value, next_pid, row.doc_type, getattr(prod, "name", "") or "", force=True,
                            version=next_ver,
                        )
                setattr(row, key, value)
            if getattr(form, "version", None) and hasattr(row, "file_no"):
                row.file_no = sync_file_no_version(row.file_no or "", form.version or row.version) or row.file_no
            db.session.commit()
            return Resp.resp_ok()
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def delete_data_doc(self, id: int):
        db.session.execute(delete(DataDoc).where(DataDoc.id == id))
        db.session.commit()
        return Resp.resp_ok()

    async def get_data_doc(self, id: int):
        sql = select(DataDoc, Product).join(Product, DataDoc.product_id == Product.id).where(DataDoc.id == id)
        row = db.session.execute(sql).first()
        if not row:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        doc, product = row
        obj = self.__to_obj(doc, product)
        from .serv_archive import archive_active
        if not archive_active():
            self.__apply_env_eq_assets(obj, product)
        return Resp.resp_ok(data=obj)

    def parse_stats_excel(self, raw: bytes):
        """解析统计脚本输出的 xlsx：每个工作表一章，供编辑页展示。不落库。"""
        from openpyxl import load_workbook
        if not raw:
            return Resp.resp_err(msg="请选择 Excel 文件")
        try:
            wb = load_workbook(BytesIO(raw), data_only=True)
        except Exception:
            return Resp.resp_err(msg="无法读取 Excel")
        sections = []
        for name in wb.sheetnames:
            ws = wb[name]
            grid = []
            max_col = ws.max_column or 1
            max_row = ws.max_row or 1
            used_cols = []
            for col in range(1, max_col + 1):
                if any(ws.cell(r, col).value not in (None, "") for r in range(1, max_row + 1)):
                    used_cols.append(col)
            if not used_cols:
                used_cols = [1]
            for r in range(1, max_row + 1):
                cells = []
                for col in used_cols:
                    cell = ws.cell(r, col)
                    v = cell.value
                    if v is None:
                        cells.append("")
                    elif isinstance(v, float) and "%" in str(cell.number_format or ""):
                        cells.append("%.2f%%" % (v * 100))
                    elif isinstance(v, float) and v == int(v):
                        cells.append(str(int(v)))
                    else:
                        cells.append(str(v))
                if not any(str(c).strip() for c in cells):
                    continue
                while cells and not str(cells[-1]).strip():
                    cells.pop()
                grid.append(cells)
            sections.append({
                "title": (name or "Sheet")[:64],
                "body": "",
                "tables": [grid] if grid else [],
                "children": [],
            })
        if not sections or not any((s.get("tables") or [None])[0] for s in sections):
            return Resp.resp_err(msg="Excel 无有效表格")
        return Resp.resp_ok(data={"sections": sections})

    def resolve_dd010_path(self, product_id: int = 0, kind: str = "raw"):
        kind = kind if kind in ("raw", "base", "ann") else "raw"
        if not product_id:
            return ""
        row = db.session.execute(
            select(DataDoc).where(DataDoc.product_id == product_id, DataDoc.doc_type == "dd_010")
            .order_by(DataDoc.id.desc())
        ).scalars().first()
        if not row:
            return ""
        content = row.content if isinstance(row.content, dict) else {}
        return common_parent_paths(paths_from_dd010(content, kind))

    def scan_dicom_dir(self, path: str = "", username: str = "", password: str = ""):
        used = str(path or "").strip()
        if not used:
            return Resp.resp_err(msg="请填写服务器路径，或先选择产品并确保已有数据库上传记录")
        root = resolve_stats_path(used)
        if root:
            rows = scan_case_rows(root)
            if not rows:
                return Resp.resp_err(msg="未找到病例文件夹")
            return Resp.resp_ok(data={"path": used, "root": root, "rows": rows})
        host = host_of(used)
        remote = strip_host(used)
        if host and str(remote).startswith("/"):
            if not str(username or "").strip() or not str(password or ""):
                return Resp.resp_err(msg="请填写服务器用户名和密码")
            try:
                rows = scan_case_rows_sftp(host, remote, str(username).strip(), str(password))
            except StatsScanError as exc:
                return Resp.resp_err(msg=exc.msg)
            if not rows:
                return Resp.resp_err(msg="未找到病例文件夹")
            return Resp.resp_ok(data={"path": used, "root": f"{host}:{remote}", "rows": rows})
        return Resp.resp_err(msg=f"服务器上找不到该目录：{used}")

    def scan_dicom_stats(self, path: str = "", product_id: int = 0, kind: str = "raw",
                         username: str = "", password: str = ""):
        used = str(path or "").strip() or self.resolve_dd010_path(product_id, kind)
        return self.scan_dicom_dir(used, username, password)

    async def list_data_doc(self, op_user: UserObj = None, product_id: int = 0, version: str = None,
                             doc_type: str = None, doc_type_prefix: str = None, doc_types: str = None,
                             page_index: int = 0, page_size: int = 10):
        wheres = []
        rule_types = [t.strip() for t in (doc_types or "").split(",") if t.strip()]
        wants_rules = doc_type == ANNO_RULE_BASE or any(
            t == ANNO_RULE_BASE or t.startswith("md_002_01_m") for t in rule_types
        )
        if wants_rules:
            try:
                from ..model.prod_algo_module import ProdAlgoModule
                pids = [product_id] if product_id else [
                    pid for pid in db.session.execute(select(ProdAlgoModule.prod_id).distinct()).scalars().all() if pid
                ]
                made = 0
                for pid in pids:
                    made += ensure_anno_rule_docs(pid)
                if made:
                    db.session.commit()
            except Exception:
                logger.exception("")
                db.session.rollback()
        if doc_type:
            wheres.append(DataDoc.doc_type == doc_type)
        if doc_type_prefix:
            wheres.append(DataDoc.doc_type.like(f"{doc_type_prefix}%"))
        if doc_types:
            types = [t.strip() for t in (doc_types or "").split(",") if t.strip()]
            exact = [t for t in types if not t.endswith("*")]
            prefixes = [t[:-1] for t in types if t.endswith("*") and len(t) > 1]
            conds = ([DataDoc.doc_type.in_(exact)] if exact else []) + [DataDoc.doc_type.like(f"{p}%") for p in prefixes]
            if conds:
                wheres.append(or_(*conds))
        if product_id:
            wheres.append(DataDoc.product_id == product_id)
        if version:
            wheres.append(DataDoc.version.like(f"%{version}%"))
        scope = product_scope_filter(op_user)
        if scope is not None:
            wheres.append(scope)
        sql_total = select(func.count(DataDoc.id)).join(Product, DataDoc.product_id == Product.id).where(*wheres)
        total = db.session.execute(sql_total).scalar() or 0
        sql = (
            select(DataDoc, Product)
            .join(Product, DataDoc.product_id == Product.id)
            .where(*wheres)
            .order_by(DataDoc.id.desc())
            .offset(page_index * page_size)
            .limit(page_size)
        )
        rows: List[DataDocObj] = [self.__to_obj(doc, product) for doc, product in db.session.execute(sql).all()]
        return Resp.resp_ok(data=Page(total=total, rows=rows, page_index=page_index, page_size=page_size))

    @staticmethod
    def __is_meta_section(node):
        if not isinstance(node, dict):
            return False
        if node.get("ref_type") in ("cover", "revision", "basic_info"):
            return True
        title = re.sub(r"^\s*\d+(?:\.\d+)*[\.、\s]*", "", str(node.get("title") or "")).strip()
        return title in ("文件修订记录", "产品信息")

    def __iter_record_sections(self, sections):
        for node in sections or []:
            if not isinstance(node, dict):
                continue
            if self.__is_meta_section(node):
                yield from self.__iter_record_sections(node.get("children") or [])
                continue
            yield node

    @staticmethod
    @staticmethod
    def __strip_dd003_banner(grid):
        """去掉表头下只有产品名称、没有采集单位的那一行。"""
        rows = [r if isinstance(r, list) else [] for r in (grid or [])]
        header = unit = proj = -1
        for r, row in enumerate(rows):
            cells = [str(c or "").strip() for c in row]
            if any("采集单位" in x for x in cells) and any("所属项目" in x for x in cells):
                header = r
                unit = next((i for i, x in enumerate(cells) if "采集单位" in x), -1)
                proj = next((i for i, x in enumerate(cells) if "所属项目" in x), 0)
                break
        if header < 0 or unit < 0:
            return rows
        sub = rows[header + 1] if header + 1 < len(rows) else []
        has_sub = any(re.search(r"数据量|检查方式", str(c or "")) for c in sub)
        data = header + (2 if has_sub else 1)
        if data >= len(rows):
            return rows
        row = rows[data] or []
        proj_v = str(row[proj] if proj < len(row) else "" or "").strip()
        unit_v = str(row[unit] if unit < len(row) else "" or "").strip()
        if proj_v and not unit_v:
            return rows[:data] + rows[data + 1:]
        return rows

    @staticmethod
    def __clamp_dd003_header(rows, spans):
        """所属项目等到清洗人员向下并一行，质量评估向右并到最后一列。"""
        if not spans:
            return rows, spans
        header = -1
        for r, row in enumerate(rows or []):
            cells = [str(c or "").strip() for c in (row or [])]
            if any("采集单位" in x for x in cells) and any("所属项目" in x for x in cells):
                header = r
                break
        if header < 0 or header + 1 >= len(rows) or header >= len(spans):
            return rows, spans
        sub = rows[header + 1] or []
        if not any(re.search(r"数据量|检查方式", str(c or "")) for c in sub):
            return rows, spans
        c_n = len(spans[header])

        def shown(row, c):
            if c >= len(row or []):
                return ""
            return str((row or [None])[c] or "").replace("\u200b", "").strip()

        for c in range(c_n):
            h = shown(rows[header], c)
            if not h or spans[header][c].get("skip"):
                continue
            if "质量评估" in h:
                for k in range(c + 1, c_n):
                    spans[header][k]["skip"] = True
                    spans[header][k]["col"] = 1
                    spans[header][k]["row"] = 1
                spans[header][c]["skip"] = False
                spans[header][c]["col"] = c_n - c
                spans[header][c]["row"] = 1
            elif not shown(sub, c):
                spans[header][c]["row"] = 2
                if c < len(spans[header + 1]):
                    spans[header + 1][c]["skip"] = True
        return rows, spans

    def __clamp_dd003_prod_banner(rows, spans):
        def cell(r, c):
            if r >= len(rows) or c >= len(rows[r] or []):
                return ""
            return str((rows[r] or [None])[c] or "").strip()

        header = -1
        unit = staff = proj = -1
        for r, row in enumerate(rows or []):
            cells = [str(c or "").strip() for c in (row or [])]
            if any("采集单位" in x for x in cells) and any("所属项目" in x for x in cells):
                header = r
                unit = next((i for i, x in enumerate(cells) if "采集单位" in x), -1)
                staff = next((i for i, x in enumerate(cells) if "清洗人员" in x), -1)
                proj = next((i for i, x in enumerate(cells) if "所属项目" in x), 0)
                break
        if header < 0 or unit < 0 or staff < 0 or not spans:
            return rows, spans
        sub = rows[header + 1] if header + 1 < len(rows) else []
        has_sub = any(re.search(r"数据量|检查方式", str(c or "")) for c in (sub or []))
        data_start = header + (2 if has_sub else 1)
        if data_start >= len(rows):
            return rows, spans
        name = cell(data_start, proj if proj >= 0 else 0)
        if not name or cell(data_start, unit):
            return rows, spans
        start_c = proj if proj >= 0 else 0
        want = staff - start_c + 1
        if want < 2 or data_start >= len(spans) or start_c >= len(spans[data_start]):
            return rows, spans
        sp = spans[data_start][start_c]
        if sp.get("skip"):
            return rows, spans
        old_cs = int(sp.get("col") or 1)
        if old_cs > want:
            for c in range(start_c + want, start_c + old_cs):
                if c < len(spans[data_start]):
                    spans[data_start][c]["skip"] = False
                    spans[data_start][c]["col"] = 1
            sp["col"] = want
        elif old_cs < want:
            for c in range(start_c + old_cs, start_c + want):
                if c < len(spans[data_start]) and not cell(data_start, c) and not spans[data_start][c].get("skip"):
                    spans[data_start][c]["skip"] = True
                    sp["col"] = int(sp.get("col") or 1) + 1
                else:
                    break
        return rows, spans

    @staticmethod
    def __span_row_cols(spans, r, start, end):
        if not spans or r >= len(spans) or start > end or start >= len(spans[r]):
            return
        sp = spans[r][start]
        if sp.get("skip"):
            return
        want = end - start + 1
        old = int(sp.get("col") or 1)
        if old > want:
            for c in range(start + want, start + old):
                if c < len(spans[r]):
                    spans[r][c]["skip"] = False
                    spans[r][c]["col"] = 1
            sp["col"] = want
        elif old < want:
            for c in range(start + old, start + want):
                if c < len(spans[r]) and not spans[r][c].get("skip"):
                    spans[r][c]["skip"] = True
                    sp["col"] = int(sp.get("col") or 1) + 1
                else:
                    break
        for c in range(start + 1, end + 1):
            if c < len(spans[r]):
                spans[r][c]["skip"] = True
        sp["col"] = want

    @staticmethod
    def __clamp_dd004_req_act(rows, spans):
        header = req = act = ok = -1
        for r, row in enumerate(rows or []):
            cells = [str(c or "").strip() for c in (row or [])]
            if "文档需求" in cells and "实际情况" in cells:
                header = r
                req = cells.index("文档需求")
                act = cells.index("实际情况")
                ok = cells.index("是否符合需求") if "是否符合需求" in cells else -1
                break
        if header < 0 or req < 0 or act < 0 or not spans:
            return rows, spans
        end_req = act - 1
        end_act = (ok - 1) if ok > act else act
        last = ok if ok >= 0 else end_act
        for r in range(header, len(rows or [])):
            cells = [str(c or "").strip() for c in (rows[r] or [])]
            if any(re.match(r"^(评估人|复核人|记录人)", x) for x in cells):
                break
            if cells and cells[0] == "结论":
                Server.__span_row_cols(spans, r, req, last)
                continue
            if cells and cells[0] == "问题描述":
                Server.__span_row_cols(spans, r, req, last)
                r2 = r
                while r2 + 1 < len(rows or []):
                    below = [str(c or "").replace("\u200b", "").strip() for c in (rows[r2 + 1] or [])]
                    if any(below):
                        break
                    r2 += 1
                if r2 > r and r < len(spans) and req < len(spans[r]):
                    sp = spans[r][req]
                    sp["row"] = r2 - r + 1
                    cs = int(sp.get("col") or 1)
                    for k in range(r + 1, r2 + 1):
                        for j in range(cs):
                            if k < len(spans) and req + j < len(spans[k]):
                                spans[k][req + j]["skip"] = True
                continue
            if end_req > req:
                Server.__span_row_cols(spans, r, req, end_req)
            if end_act > act:
                Server.__span_row_cols(spans, r, act, end_act)
        return rows, spans

    @staticmethod
    def __clamp_dd011_type_rows(rows, spans):
        """标注类型每一行的文档需求、实际情况、是否符合不纵向合并。左侧标签仍合并。"""
        if not spans:
            return rows, spans
        start = end = -1
        prev = ""
        for i, row in enumerate(rows or []):
            cells = row if isinstance(row, list) else []
            label = str((cells[0] if cells else "") or "").strip()
            if label:
                prev = label
            if prev == "标注类型" and start < 0:
                start = i
            elif start >= 0 and end < 0 and label and label != "标注类型":
                end = i
        if start < 0:
            return rows, spans
        if end < 0:
            end = len(rows or [])
        for r in range(start, end):
            if r >= len(spans):
                break
            c = 1
            while c < len(spans[r]):
                sp = spans[r][c]
                rs = int(sp.get("row") or 1)
                cs = int(sp.get("col") or 1)
                if sp.get("skip") or rs <= 1:
                    c += 1
                    continue
                sp["row"] = 1
                for k in range(r + 1, min(r + rs, end)):
                    for j in range(cs):
                        if k >= len(spans) or c + j >= len(spans[k]):
                            continue
                        cell = spans[k][c + j]
                        cell["skip"] = j > 0
                        cell["row"] = 1
                        cell["col"] = cs if j == 0 else 1
                c += cs
        return rows, spans

    @staticmethod
    def __clamp_dd013_exam_rows(rows, spans):
        """初次/定期考核结果的人员行不合并。通栏标题和总体评价仍合并。"""
        if not spans:
            return rows, spans

        def txt(v):
            return str(v or "").replace("\u200b", "").strip()

        for r, row in enumerate(rows or []):
            cells = row if isinstance(row, list) else []
            if txt(cells[0] if cells else "") != "考核结果":
                continue
            start = r + 1
            head = start if start < len(rows) and txt((rows[start] or [""])[0]) == "人员" else -1
            if head >= 0:
                start += 1
            foot = len(rows)
            for i in range(start, len(rows)):
                if txt((rows[i] or [""])[0]) == "总体评价":
                    foot = i
                    break
            for i in range(start):
                if i >= len(spans):
                    break
                for sp in spans[i]:
                    if sp.get("skip"):
                        continue
                    if i + int(sp.get("row") or 1) > start:
                        sp["row"] = start - i
            head_spans = spans[head] if head >= 0 and head < len(spans) else None
            for i in range(start, foot):
                if i >= len(spans):
                    break
                for c, sp in enumerate(spans[i]):
                    hs = head_spans[c] if head_spans and c < len(head_spans) else None
                    sp["skip"] = bool(hs and hs.get("skip"))
                    sp["col"] = int(hs.get("col") or 1) if hs and not hs.get("skip") else 1
                    sp["row"] = 1
        return rows, spans

    @staticmethod
    def __clamp_dd010_prod_banner(rows, spans):
        header = hosp = dataset = proj = person = -1
        for r, row in enumerate(rows or []):
            cells = [str(c or "").strip() for c in (row or [])]
            if "数据所属项目" not in cells:
                continue
            if "数据所属医院" in cells or "数据集" in cells:
                header = r
                proj = cells.index("数据所属项目")
                hosp = cells.index("数据所属医院") if "数据所属医院" in cells else -1
                dataset = cells.index("数据集") if "数据集" in cells else -1
                person = next((i for i, x in enumerate(cells) if "上传人员" in x), -1)
                break
        if header < 0 or proj < 0 or not spans:
            return rows, spans
        data_start = header + 1
        if data_start >= len(rows):
            return rows, spans

        def cell(r, c):
            if r >= len(rows) or c >= len(rows[r] or []):
                return ""
            return str((rows[r] or [None])[c] or "").strip()

        if not cell(data_start, proj):
            return rows, spans
        if hosp >= 0 and cell(data_start, hosp):
            return rows, spans
        if dataset >= 0 and cell(data_start, dataset):
            return rows, spans
        end = person if person >= 0 else proj
        Server.__span_row_cols(spans, data_start, proj, end)
        return rows, spans

    @staticmethod
    def __clamp_dd005_body(rows, spans):
        """培训内容概述/详情/考核方式/培训结果的正文横向铺到行尾。名单姓名格不并。"""
        if not spans:
            return rows, spans
        c_n = max((len(r) for r in spans), default=0)
        if c_n < 2:
            return rows, spans
        text_labels = ("培训内容概述", "培训内容详情", "培训考核方式", "培训结果")
        name_labels = ("参与培训人员名单", "审核人员", "考核通过人员", "检查人员")

        def norm(s):
            return re.sub(r"\s+", "", str(s or ""))

        def cell(r, c):
            if r >= len(rows) or c >= len(rows[r] or []):
                return ""
            return str((rows[r] or [None])[c] or "")

        in_text = False
        for r, _row in enumerate(rows or []):
            a = norm(cell(r, 0))
            if any(a.startswith(lab) for lab in name_labels):
                in_text = False
                continue
            is_label = any(a.startswith(lab) for lab in text_labels)
            cont = (not a) and in_text and bool(norm(cell(r, 1)))
            if is_label:
                in_text = a.startswith("培训内容")
            elif not cont:
                if a:
                    in_text = False
                continue
            if r >= len(spans) or spans[r][1].get("skip"):
                continue
            sp = spans[r][1]
            old = int(sp.get("col") or 1)
            for c in range(2, min(1 + old, c_n)):
                spans[r][c]["skip"] = False
                spans[r][c]["col"] = 1
                spans[r][c]["row"] = 1
            for c in range(2, c_n):
                spans[r][c]["skip"] = True
                spans[r][c]["col"] = 1
                spans[r][c]["row"] = 1
            sp["col"] = c_n - 1
        return rows, spans

    def __clamp_dd012_body(rows, spans):
        if not spans:
            return rows, spans
        header = time_i = qty_i = -1
        vcols = []
        for r, row in enumerate(rows or []):
            cells = [str(c or "").strip() for c in (row or [])]
            if "批次" in cells and "数据量" in cells:
                header = r
                time_i = cells.index("时间") if "时间" in cells else -1
                qty_i = cells.index("数据量")
                for name in ("时间", "查重结果", "检查人", "检查时间", "复核人", "复核时间"):
                    if name in cells:
                        vcols.append(cells.index(name))
                break
        if header < 0:
            return rows, spans

        def cell(r, c):
            if r >= len(rows) or c >= len(rows[r] or []):
                return ""
            return str((rows[r] or [None])[c] or "").strip()

        if qty_i >= 0:
            for r in range(header + 1, len(rows or [])):
                cells = [str(c or "").strip() for c in (rows[r] or [])]
                if any(re.match(r"^(评估人|复核人|记录人)", x) for x in cells):
                    break
                if not cell(r, qty_i) or r >= len(spans) or qty_i >= len(spans[r]) or spans[r][qty_i].get("skip"):
                    continue
                sp = spans[r][qty_i]
                old = int(sp.get("col") or 1)
                if old <= 1:
                    continue
                for c in range(qty_i + 1, qty_i + old):
                    if c < len(spans[r]):
                        spans[r][c]["skip"] = False
                        spans[r][c]["col"] = 1
                        spans[r][c]["row"] = 1
                sp["col"] = 1
        r = header + 1
        while r < len(rows or []):
            cells = [str(c or "").strip() for c in (rows[r] or [])]
            if any(re.match(r"^(评估人|复核人|记录人)", x) for x in cells):
                break
            r2 = r
            if time_i >= 0 and cell(r, time_i):
                while r2 + 1 < len(rows):
                    below = [str(c or "").strip() for c in (rows[r2 + 1] or [])]
                    if any(re.match(r"^(评估人|复核人|记录人)", x) for x in below) or (time_i < len(below) and below[time_i]):
                        break
                    r2 += 1
            if r2 > r:
                for c in vcols:
                    if r >= len(spans) or c >= len(spans[r]) or spans[r][c].get("skip"):
                        continue
                    spans[r][c]["row"] = r2 - r + 1
                    cs = int(spans[r][c].get("col") or 1)
                    for k in range(r + 1, r2 + 1):
                        for j in range(cs):
                            if k < len(spans) and c + j < len(spans[k]):
                                spans[k][c + j]["skip"] = True
            r = r2 + 1
        return rows, spans

    @staticmethod
    def __grid_spans(grid):
        rows = [r if isinstance(r, list) else [] for r in (grid or [])]
        r_n = len(rows)
        c_n = max((len(r) for r in rows), default=0)
        spans = [[{"skip": False, "col": 1, "row": 1} for _ in range(c_n)] for _ in range(r_n)]

        def txt(r, c):
            if r >= r_n or c >= len(rows[r]):
                return ""
            return str(rows[r][c] or "")

        def shown(r, c):
            return txt(r, c).replace("\u200b", "").strip()

        def only_first(r):
            if not shown(r, 0):
                return False
            return all(not shown(r, c) for c in range(1, c_n))

        header = -1
        for r in range(r_n):
            if only_first(r) or all(not shown(r, c) for c in range(c_n)):
                continue
            header = r
            break
        headed = [False] * c_n
        def mark_head(r):
            for c in range(c_n):
                if shown(r, c):
                    headed[c] = True
        if header >= 0:
            mark_head(header)
            sub = header + 1
            if sub < r_n and not shown(sub, 0) and any(shown(sub, c) for c in range(1, c_n)):
                mark_head(sub)
        for r in range(r_n):
            if all(not shown(r, c) for c in range(c_n)):
                continue
            cells = [shown(r, c) for c in range(c_n)]
            if any(re.match(r"^(评估人|复核人|记录人)", x) for x in cells):
                continue
            banner = only_first(r)
            for c in range(c_n):
                if spans[r][c]["skip"]:
                    continue
                c2 = c + spans[r][c]["col"] - 1
                while c2 + 1 < c_n and not spans[r][c2 + 1]["skip"] and not shown(r, c2 + 1):
                    if not banner and headed[c2 + 1]:
                        break
                    spans[r][c2 + 1]["skip"] = True
                    spans[r][c]["col"] += 1
                    c2 += 1
        for r in range(r_n):
            for c in range(c_n):
                # 只有左侧标签向下并。内容列保持各自一格，新增行不会并进上一行。
                if c != 0:
                    continue
                if spans[r][c]["skip"] or not shown(r, c):
                    continue
                cs = spans[r][c]["col"]
                r2 = r
                while r2 + 1 < r_n:
                    nxt = spans[r2 + 1][c]
                    if nxt["skip"] or nxt["col"] != cs:
                        break
                    below = txt(r2 + 1, c)
                    if not below.strip():
                        r2 += 1
                        continue
                    break
                if r2 > r:
                    spans[r][c]["row"] = r2 - r + 1
                    cs = spans[r][c]["col"]
                    for k in range(r + 1, r2 + 1):
                        for j in range(cs):
                            if c + j < c_n:
                                spans[k][c + j]["skip"] = True
        return rows, spans

    def __export_record_xlsx(self, output, obj: DataDocObj, content):
        from openpyxl import Workbook
        from openpyxl.cell.cell import MergedCell
        from openpyxl.styles import Font, Alignment, Border, Side
        from openpyxl.utils import get_column_letter

        wb = Workbook()
        default = wb.active
        used_names = set()
        thin = Border(
            left=Side(style="thin"), right=Side(style="thin"),
            top=Side(style="thin"), bottom=Side(style="thin"),
        )
        center = Alignment(wrap_text=True, vertical="center", horizontal="center")
        left_mid = Alignment(wrap_text=True, vertical="center", horizontal="left")
        right_mid = Alignment(wrap_text=True, vertical="center", horizontal="right")

        def sheet_name(title):
            raw = self.__strip_num(title) or "Sheet"
            if re.match(r"^Sheet\d*$", raw, re.I) or re.match(r"^工作表\d*$", raw):
                raw = doc_title(obj.doc_type) or raw
            name = re.sub(r'[:\\/\?\*\[\]]', "_", raw)[:31] or "Sheet"
            base = name
            idx = 2
            while name.lower() in used_names:
                suffix = str(idx)
                name = (base[: 31 - len(suffix)] + suffix)
                idx += 1
            used_names.add(name.lower())
            return name

        def write_table(ws, grid, start_row=1):
            doc_type_now = str(getattr(obj, "doc_type", "") or "")
            if base_doc_type(doc_type_now).startswith("dd_005"):
                kept = []
                for row in grid or []:
                    if isinstance(row, list) and any(str(c or "").strip() for c in row):
                        kept.append(list(row))
                grid = kept
                file_no = str(obj.file_no or "").strip()
                if file_no:
                    for i, row in enumerate(grid):
                        head = str(row[0] if row else "").strip()
                        if not head.endswith("人员培训记录"):
                            continue
                        if any(str(c or "").strip() for c in row[1:]):
                            continue
                        if i + 1 < len(grid):
                            nxt = str(grid[i + 1][0] if grid[i + 1] else "").strip()
                            if re.search(r"TX-|DD-|MD-", nxt):
                                grid[i + 1][0] = file_no
                                break
                        blank = [""] * max(len(row), 1)
                        blank[0] = file_no
                        grid.insert(i + 1, blank)
                        break
            if str(getattr(obj, "doc_type", "") or "") == "dd_003":
                grid = self.__strip_dd003_banner(grid)
            rows, spans = self.__grid_spans(grid)
            if str(getattr(obj, "doc_type", "") or "") == "dd_003":
                rows, spans = self.__clamp_dd003_header(rows, spans)
            elif str(getattr(obj, "doc_type", "") or "") == "dd_004":
                rows, spans = self.__clamp_dd004_req_act(rows, spans)
            elif str(getattr(obj, "doc_type", "") or "") == "dd_010":
                rows, spans = self.__clamp_dd010_prod_banner(rows, spans)
            elif str(getattr(obj, "doc_type", "") or "") == "dd_011":
                rows, spans = self.__clamp_dd011_type_rows(rows, spans)
            elif base_doc_type(getattr(obj, "doc_type", "") or "") in ("dd_013_01", "dd_013_02", "dd_013_03", "dd_013_04"):
                rows, spans = self.__clamp_dd013_exam_rows(rows, spans)
            elif str(getattr(obj, "doc_type", "") or "") == "dd_012":
                rows, spans = self.__clamp_dd012_body(rows, spans)
            elif base_doc_type(getattr(obj, "doc_type", "") or "").startswith("dd_005"):
                rows, spans = self.__clamp_dd005_body(rows, spans)
            r_n = len(rows)
            c_n = max((len(r) for r in rows), default=0)

            def row_only_first(r):
                a = str((rows[r][0] if rows[r] else "") or "").strip()
                if not a:
                    return False
                return all(not str((rows[r][k] if k < len(rows[r]) else "") or "").strip() for k in range(1, c_n))

            def cell_align(s, r):
                t = str(s or "")
                if t.startswith("评估人") or t.startswith("复核人"):
                    return left_mid
                if row_only_first(r) and re.search(r"TX-|DD-|MD-", t):
                    return right_mid
                return center

            def sheet_file_no(cell_no, doc_no):
                """各表自带的 -01/-02/-03 保留，产品代号和版本跟当前文件。"""
                cell_no = str(cell_no or "").strip()
                doc_no = str(doc_no or "").strip()
                pat = re.compile(r"^(TX-TF-.+?-DD-\d+)(-\d+)?(-A\d+)$", re.I)
                m = pat.match(cell_no)
                d = pat.match(doc_no)
                if not m or not d:
                    return doc_no or cell_no
                seq = m.group(2) or d.group(2) or ""
                return d.group(1) + seq + (d.group(3) or m.group(3))

            for r in range(r_n):
                for c in range(c_n):
                    sp = spans[r][c]
                    if sp["skip"]:
                        continue
                    val = rows[r][c] if c < len(rows[r]) else ""
                    s = str(val or "").replace("\u200b", "")
                    s = s.replace("þ", "☑").replace("¨", "☐")
                    s = re.sub(r"(^|[\s])o(?=正常|不正常|不适用|是|否|无重复|有重复)", r"\1☐", s)
                    only_first = row_only_first(r)
                    if c == 0 and only_first and re.search(r"TX-|DD-|MD-", s) and (obj.file_no or "").strip():
                        s = sheet_file_no(s, str(obj.file_no).strip())
                    if s.startswith("data:image"):
                        s = "[签名]"
                    is_file = only_first and c == 0 and bool(re.search(r"TX-|DD-|MD-", s))
                    is_title = only_first and c == 0 and not is_file and not re.match(r"^(评估人|复核人|记录人|审核人)", s)
                    if isinstance(ws.cell(start_row + r, c + 1), MergedCell):
                        continue
                    cell = ws.cell(start_row + r, c + 1, s)
                    font = Font(name="宋体", bold=bool(is_title), size=14 if (is_title or is_file) else (12 if only_first else 10))
                    cell.font = font
                    cell.alignment = cell_align(s, r)
                    cell.border = thin
                    cs, rs = sp["col"], sp["row"]
                    if cs > 1 or rs > 1:
                        ws.merge_cells(
                            start_row=start_row + r, start_column=c + 1,
                            end_row=start_row + r + rs - 1, end_column=c + 1 + cs - 1,
                        )
                    align = cell_align(s, r)
                    for rr in range(start_row + r, start_row + r + rs):
                        for cc in range(c + 1, c + 1 + cs):
                            cur = ws.cell(rr, cc)
                            cur.border = thin
                            cur.alignment = align
                            cur.font = font
                if row_only_first(r):
                    ws.row_dimensions[start_row + r].height = 22
                elif r <= 3:
                    ws.row_dimensions[start_row + r].height = 28
                else:
                    ws.row_dimensions[start_row + r].height = 36
            for c in range(1, c_n + 1):
                widest = 8
                for r in range(r_n):
                    raw = str((rows[r][c - 1] if c - 1 < len(rows[r]) else "") or "")
                    for line in raw.split("\n") or [""]:
                        widest = max(widest, min(36, len(line) + 2))
                ws.column_dimensions[get_column_letter(c)].width = max(10, min(36, widest * 1.1))
            return start_row + r_n

        def write_node(ws, node, row):
            for table in (node.get("tables") or []):
                if isinstance(table, list) and table:
                    row = write_table(ws, table, row) + 1
            for child in (node.get("children") or []):
                if isinstance(child, dict) and not self.__is_meta_section(child):
                    row = write_node(ws, child, row)
            return row

        nodes = list(self.__iter_record_sections((content or {}).get("sections") or []))
        first = True
        for node in nodes:
            ws = default if first else wb.create_sheet()
            first = False
            ws.title = sheet_name(node.get("title"))
            write_node(ws, node, 1)
        if first:
            default.title = (doc_title(obj.doc_type) or "数据文件")[:31]
        wb.save(output)
        output.seek(0)

    def __export_xlsx(self, output, obj: DataDocObj, content):
        from openpyxl import Workbook
        from openpyxl.styles import Font, Alignment, Border, Side

        wb = Workbook()
        default = wb.active
        used_names = set()
        thin = Border(
            left=Side(style="thin"), right=Side(style="thin"),
            top=Side(style="thin"), bottom=Side(style="thin"),
        )

        def sheet_name(title):
            raw = self.__strip_num(title) or "Sheet"
            name = re.sub(r'[:\\/\?\*\[\]]', "_", raw)[:31] or "Sheet"
            base = name
            idx = 2
            while name.lower() in used_names:
                suffix = str(idx)
                name = (base[: 31 - len(suffix)] + suffix)
                idx += 1
            used_names.add(name.lower())
            return name

        def write_table(ws, grid, start_row=1):
            r_idx = start_row
            for r_i, row in enumerate(grid or []):
                if not isinstance(row, list):
                    continue
                for c_i, val in enumerate(row, 1):
                    s = str(val or "")
                    if s.startswith("data:image"):
                        s = "[签名]"
                    cell = ws.cell(r_idx, c_i, s)
                    cell.alignment = Alignment(wrap_text=True, vertical="center")
                    cell.border = thin
                    if r_i == 0:
                        cell.font = Font(bold=True, name="宋体")
                    else:
                        cell.font = Font(name="宋体")
                r_idx += 1
            return r_idx

        first = True
        for node in (content or {}).get("sections") or []:
            ws = default if first else wb.create_sheet()
            first = False
            ws.title = sheet_name(node.get("title"))
            title = self.__strip_num(node.get("title"))
            ws.cell(1, 1, title).font = Font(bold=True, size=14, name="宋体")
            row = 3
            if (node.get("body") or "").strip():
                ws.cell(row, 1, node.get("body"))
                row += 2
            for table in (node.get("tables") or []):
                row = write_table(ws, table, row) + 2
            for child in (node.get("children") or []):
                ws.cell(row, 1, self.__strip_num(child.get("title"))).font = Font(bold=True, name="宋体")
                row += 1
                if (child.get("body") or "").strip():
                    ws.cell(row, 1, child.get("body"))
                    row += 1
                for table in (child.get("tables") or []):
                    row = write_table(ws, table, row) + 2
        if first:
            default.title = "数据文件"
        wb.save(output)
        output.seek(0)

    async def export_data_doc(self, output, id: int):
        resp = await self.get_data_doc(id)
        obj: DataDocObj = resp.data
        if obj is None:
            Document().save(output)
            output.seek(0)
            return "数据文件", "docx"
        c = self.__autofill_for_export(self.__normalize_content(obj.content, obj.doc_type), obj)
        if (obj.doc_type or "") == "dd_007":
            self.__fill_dd007_chapters(c, obj.product_id)
        title = doc_title(obj.doc_type)
        if doc_format(obj.doc_type) == "xlsx":
            if base_doc_type(obj.doc_type) in RECORD_DOC_TYPES:
                self.__export_record_xlsx(output, obj, c)
            else:
                self.__export_xlsx(output, obj, c)
            return title, "xlsx"
        sections = c.get("sections") or []
        document = Document()
        section = document.sections[0]
        section.top_margin = Inches(0.8)
        section.bottom_margin = Inches(0.8)
        section.left_margin = Inches(0.7)
        section.right_margin = Inches(0.7)
        docx_util.enable_update_fields_on_open(document)
        header_para = section.header.add_paragraph()
        header_para.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        docx_util.fonted_txt(header_para, obj.file_no or "")
        docx_util.add_page_number_footer(section, obj.file_no or "")

        def write_center_title(text, size=22.0, bold=False):
            p = document.add_paragraph()
            p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            p.paragraph_format.first_line_indent = Pt(0)
            p.paragraph_format.left_indent = Pt(0)
            p.paragraph_format.right_indent = Pt(0)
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
            if "data:image" in s:
                cell.text = ""
                para = cell.paragraphs[0]
                para.alignment = align
                para.paragraph_format.space_before = Pt(0)
                para.paragraph_format.space_after = Pt(0)
                para.paragraph_format.line_spacing = 1
                if serv_review_util.write_mixed_sign_paragraph(para, s, docx_util.fonted_txt, 33):
                    cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
                    return
            if s.startswith("data:image"):
                try:
                    b64 = s.split(",", 1)[1] if "," in s else ""
                    cell.text = ""
                    para = cell.paragraphs[0]
                    para.alignment = align
                    para.paragraph_format.space_before = Pt(0)
                    para.paragraph_format.space_after = Pt(0)
                    para.paragraph_format.line_spacing = 1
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

        def set_yesno(cell, mark):
            cell.text = ""
            yes = str(mark or "").strip() == "是"
            no = str(mark or "").strip() == "否"
            p1 = cell.paragraphs[0]
            p1.alignment = WD_ALIGN_PARAGRAPH.CENTER
            r1 = p1.add_run(("\u2611\ufe0e" if yes else "\u2610") + " 是")
            r1.font.size = Pt(9)
            p2 = cell.add_paragraph()
            p2.alignment = WD_ALIGN_PARAGRAPH.CENTER
            r2 = p2.add_run(("\u2610" if not no else "\u2611\ufe0e") + " 否")
            r2.font.size = Pt(9)
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER

        def add_env_check_grid(grid):
            kind = str(grid[0][1] if len(grid[0]) > 1 else "dev") or "dev"
            code = str(grid[0][2] if len(grid[0]) > 2 else "")
            doc_t = obj.doc_type or "dd_016"
            leaves = self.__env_check_leaves(doc_t, kind)
            groups = ENV_CHECK_GROUPS.get((doc_t, kind), ENV_CHECK_GROUPS[("dd_016", "dev")])
            ncols = len(leaves)
            if doc_t == "dd_017":
                title_txt = ("标注共用-服务器检查表（%s）" if kind == "server" else "标注机检查表（%s）") % code
            else:
                title_txt = ("开发共用-服务器检查表（%s）" if kind == "server" else "开发机检查表（%s）") % code
            tb = document.add_table(rows=0, cols=ncols)
            tb.style = "Table Grid"
            tb.alignment = WD_TABLE_ALIGNMENT.CENTER
            trow = tb.add_row().cells
            tmerge = trow[0]
            for i in range(1, ncols):
                tmerge = tmerge.merge(trow[i])
            set_cell(tmerge, title_txt, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER)
            grow = tb.add_row().cells
            lrow = tb.add_row().cells
            ci = 0
            for gl, gleaves in groups:
                if gleaves:
                    gm = grow[ci]
                    for k in range(1, len(gleaves)):
                        gm = gm.merge(grow[ci + k])
                    set_cell(gm, gl, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER)
                    for k, lf in enumerate(gleaves):
                        set_cell(lrow[ci + k], lf, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER)
                    ci += len(gleaves)
                else:
                    vm = grow[ci].merge(lrow[ci])
                    set_cell(vm, gl, bold=True, align=WD_ALIGN_PARAGRAPH.CENTER)
                    ci += 1
            for row in grid[1:]:
                cells = tb.add_row().cells
                j = 0
                for idx, col in enumerate(leaves):
                    t = col["type"]
                    if t == "date":
                        set_cell(cells[idx], str(row[0] if row else "").replace("- ", "-\n"), align=WD_ALIGN_PARAGRAPH.CENTER)
                    elif t == "check":
                        set_yesno(cells[idx], row[j + 1] if j + 1 < len(row) else "")
                        j += 1
                    elif t == "problem":
                        set_cell(cells[idx], row[j + 1] if j + 1 < len(row) else "", align=WD_ALIGN_PARAGRAPH.CENTER)
                    elif t == "checker":
                        set_cell(cells[idx], row[j + 2] if j + 2 < len(row) else "", align=WD_ALIGN_PARAGRAPH.CENTER)
            self.__fit_check_table(tb, leaves)
            document.add_paragraph()

        def add_grid(grid):
            grid = [row for row in (grid or []) if isinstance(row, list)]
            if self.__is_env_check_grid(grid):
                add_env_check_grid(grid)
                return
            cols = max((len(row) for row in grid), default=0)
            if cols <= 0:
                return
            table = document.add_table(rows=0, cols=cols)
            table.style = "Table Grid"
            table.alignment = WD_TABLE_ALIGNMENT.CENTER
            table.autofit = True
            if self.__is_review_grid(grid):
                padded, origins = self.__grid_span_origins(grid)
                for _ in padded:
                    table.add_row()
                for r, c, rs, cs in origins:
                    cell = table.cell(r, c)
                    if rs > 1 or cs > 1:
                        cell = cell.merge(table.cell(r + rs - 1, c + cs - 1))
                    set_cell(cell, padded[r][c], bold=(r == 0))
                for r, src in enumerate(padded):
                    fit_sign_row(table.rows[r], src)
            else:
                asset = self.__is_asset_grid(grid)
                for r_idx, row in enumerate(grid):
                    cells = table.add_row().cells
                    for c_idx in range(cols):
                        align = WD_ALIGN_PARAGRAPH.LEFT
                        if asset and (r_idx == 0 or c_idx != 1):
                            align = WD_ALIGN_PARAGRAPH.CENTER
                        set_cell(cells[c_idx], row[c_idx] if c_idx < len(row) else "", bold=(r_idx == 0), align=align)
                        fit_sign_row(table.rows[r_idx], row)
                if asset:
                    self.__merge_asset_name_version(table, grid)
                    self.__fit_asset_table(table)
            document.add_paragraph()

        def fit_sign_row(row, src):
            if any(str(c or "").startswith("data:image") for c in (src or [])):
                row.height = Pt(50)
                row.height_rule = WD_ROW_HEIGHT_RULE.AT_LEAST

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
                wr = table.add_row()
                cells = wr.cells
                for c_idx in range(cols):
                    text = row[c_idx] if c_idx < len(row) else ""
                    set_cell(cells[c_idx], text, bold=(c_idx % 2 == 0), align=WD_ALIGN_PARAGRAPH.CENTER)
                if (str(row[0]).strip() if row else "") == "生效日期" and cols > 2:
                    merged = cells[1]
                    for c_idx in range(2, cols):
                        merged = merged.merge(cells[c_idx])
                    set_cell(merged, row[1] if len(row) > 1 else "", align=WD_ALIGN_PARAGRAPH.CENTER)
                fit_sign_row(wr, row)
            document.add_paragraph()

        def add_body_heading(title, level):
            size = {1: 16.0, 2: 14.0, 3: 12.0}.get(level, 11.0)
            p = document.add_heading("", level=max(1, min(level, 9)))
            p.alignment = WD_ALIGN_PARAGRAPH.LEFT
            p.paragraph_format.first_line_indent = Pt(0)
            p.paragraph_format.left_indent = Pt(0)
            p.paragraph_format.line_spacing = 1.5
            p.paragraph_format.space_before = Pt(0)
            p.paragraph_format.space_after = Pt(0)
            docx_util.fonted_txt(p, title, font_size=size, bold=True)

        def png_wh(raw):
            if raw[:8] == b"\x89PNG\r\n\x1a\n" and len(raw) >= 24:
                return int.from_bytes(raw[16:20], "big"), int.from_bytes(raw[20:24], "big")
            return 0, 0

        def add_picture_fit(run, raw, max_w, max_h):
            w, h = png_wh(raw)
            if w > 0 and h > 0 and (h * max_w) > (w * max_h):
                run.add_picture(BytesIO(raw), height=Inches(max_h))
            else:
                run.add_picture(BytesIO(raw), width=Inches(max_w))

        def add_chapter_image(url, caption=""):
            s = str(url or "")
            if s.startswith("data:image"):
                try:
                    raw = base64.b64decode(s.split(",", 1)[1] if "," in s else "")
                    p = document.add_paragraph()
                    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    w, h = png_wh(raw)
                    inch_w = (w / 96.0) if w else 5.5
                    inch_h = (h / 96.0) if h else 3.6
                    if inch_w > 5.5 or inch_h > 3.6:
                        add_picture_fit(p.add_run(), raw, 5.5, 3.6)
                    else:
                        p.add_run().add_picture(BytesIO(raw), width=Inches(max(inch_w, 0.9)))
                except Exception:
                    logger.exception("export_chapter_image_failed")
            if str(caption or "").strip():
                cap = document.add_paragraph()
                cap.alignment = WD_ALIGN_PARAGRAPH.CENTER
                docx_util.fonted_txt(cap, str(caption), font_size=10.5)

        def render_body_section(node, level, number=""):
            name = self.__strip_num(node.get("title"))
            heading = f"{number} {name}".strip() if number else name
            tables_all = list(node.get("tables") or [])
            lead_tables = []
            body_tables = tables_all
            if env_doc:
                lead_tables = [tb for tb in tables_all if self.__is_asset_grid(tb)]
                body_tables = [tb for tb in tables_all if not self.__is_asset_grid(tb)]
            for tb in lead_tables:
                add_grid(tb)
            add_body_heading(heading, level=max(1, min(level, 9)))
            blocks = split_body_blocks(node.get("body"), body_tables, node.get("images"))
            if blocks:
                for b in blocks:
                    if b.get("type") == "text":
                        add_text(b.get("text"))
                    elif b.get("type") == "image":
                        add_chapter_image(b.get("url"), b.get("caption") or "")
                    elif b.get("type") == "table":
                        tb = b.get("table")
                        if tb is None:
                            t_i = b.get("tableIndex") or 0
                            tbs = node.get("tables") or []
                            tb = tbs[t_i] if t_i < len(tbs) else None
                        if tb:
                            add_grid(tb)
            else:
                if (node.get("body") or "").strip():
                    add_text(node.get("body"))
                for table in body_tables:
                    add_grid(table)
            idx = 0
            for child in (node.get("children") or []):
                idx += 1
                child_num = f"{number}.{idx}" if number else f"{idx}"
                render_body_section(child, level + 1, child_num)

        cover = next((s for s in sections if s.get("ref_type") == "cover"), None)
        revision = next((s for s in sections if s.get("ref_type") == "revision"), None)
        body = [s for s in sections if s.get("ref_type") not in ("cover", "revision")]
        title = (self.__strip_num(cover.get("title")) if cover else "") or doc_title(obj.doc_type)
        env_doc = (obj.doc_type or "") in ENV_DOC_TYPES
        if env_doc:
            body = [
                s for s in body
                if s.get("ref_type") != "basic_info" and self.__strip_num(s.get("title")) != "产品信息"
            ]
        else:
            add_blank_lines(6)
            write_center_title(title, size=22.0, bold=True)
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
            write_center_title("目录", size=16.0, bold=True)
            docx_util.insert_toc_field(document)

            document.add_page_break()
        if env_doc:
            hoisted = []

            def pull_assets(ns):
                for n in ns or []:
                    if not isinstance(n, dict):
                        continue
                    kept = []
                    for tb in n.get("tables") or []:
                        if self.__is_asset_grid(tb):
                            hoisted.append(tb)
                        else:
                            kept.append(tb)
                    n["tables"] = kept
                    pull_assets(n.get("children") or [])

            pull_assets(body)
            for tb in hoisted:
                add_grid(tb)
            self.__stamp_env_page(document)
        idx = 0
        for node in body:
            name = self.__strip_num(node.get("title"))
            if node.get("ref_type") == "basic_info" or name == "产品信息" or self.__is_annex_title(name) or name.startswith("附件"):
                render_body_section(node, 1, "")
                continue
            idx += 1
            render_body_section(node, 1, str(idx))

        docx_util.fill_toc_cache(document)
        document.save(output)
        output.seek(0)
        return title, "docx"
