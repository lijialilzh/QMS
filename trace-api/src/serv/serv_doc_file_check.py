#!/usr/bin/env python
# encoding: utf-8

# 全局视图文件完整性校验。只读对照 DHF 清单，不改文档、不改 DHF。
# 详见 docs/function_docs/108_文件完整性校验.md。

import re

from sqlalchemy import select

from ..model.acc_doc import AccDoc
from ..model.bug_doc import BugDoc
from ..model.crr_doc import CrrDoc
from ..model.cyber_cap_doc import CyberCapDoc
from ..model.ddcr_doc import DdcrDoc
from ..model.ddil_doc import DdilDoc
from ..model.cybersec_doc import CybersecDoc
from ..model.cybersec_plan_doc import CybersecPlanDoc
from ..model.data_doc import DataDoc
from ..model.dat_doc import DatDoc
from ..model.dem_doc import DemDoc
from ..model.deq_doc import DeqDoc
from ..model.dev_test_record_doc import DevTestRecordDoc
from ..model.ftr_doc import FtrDoc
from ..model.ftr_record_doc import FtrRecordDoc
from ..model.hld_doc import HldDoc
from ..model.imm_doc import ImmDoc
from ..model.label_doc import LabelDoc
from ..model.model_doc import ModelDoc
from ..model.nsmp_doc import NsmpDoc
from ..model.nsr_doc import NsrDoc
from ..model.pdp_doc import PdpDoc
from ..model.pha_doc import PhaDoc
from ..model.pir_doc import PirDoc
from ..model.prod_dhf import ProdDhf
from ..model.product import Product
from ..model.ptr_doc import PtrDoc
from ..model.qa_doc import QaDoc
from ..model.release_note import ReleaseNote
from ..model.research_doc import ResearchDoc
from ..model.risk_mgmt_doc import RiskMgmtDoc
from ..model.rmp_doc import RmpDoc
from ..model.scm_doc import ScmDoc
from ..model.scs_doc import ScsDoc
from ..model.sd_doc import SdDoc
from ..model.sds_doc import SdsDoc
from ..model.srs_doc import SrsDoc
from ..model.stp_doc import StpDoc
from ..model.str_doc import StrDoc
from ..model.tem_doc import TemDoc
from ..model.teq_doc import TeqDoc
from ..model.test_set import TestSet
from ..model.train_record_doc import TrainRecordDoc
from ..model.utp_doc import UtpDoc
from ..model.utp_record_doc import UtpRecordDoc
from ..model.utr_doc import UtrDoc
from ..model.vuh_doc import VuhDoc
from ..obj import Resp
from ..utils.i18n import ts
from ..utils.sql_ctx import db
from .qa_doc_templates import KINDS as QA_KINDS
from .serv_dev_test_record_doc import STAGE_META
from .serv_review_util import _normalize_dhf_code

DELETED_SRS_VERSION_PREFIX = "__deleted_srs__"
SKIP_DATA_TYPES = {"dd_016_qr", "dd_017_qr"}
GROUP_ORDER = ["产品文件", "开发文件", "测试文件", "模型文件", "数据文件", "质量文件", "其他"]
HAN_PAREN = re.compile(r"[（(]含[^）)]*[）)]")
VER_TAIL = re.compile(r"-A\d+$", re.I)
NAME_ALIASES = {
    "评审记录（设计开发输出）": "设计开发输出评审",
    "评审记录(设计开发输出)": "设计开发输出评审",
    "追溯分析": "软件可追溯性分析报告",
}

STATIC_DOCS = [
    (PirDoc, "产品立项报告", "产品文件"),
    (PdpDoc, "产品开发计划", "产品文件"),
    (DdilDoc, "设计开发输入清单", "产品文件"),
    (SrsDoc, "需求规格说明", "产品文件"),
    (AccDoc, "产品验收记录", "产品文件"),
    (DdcrDoc, "设计开发确认报告", "产品文件"),
    (ReleaseNote, "产品发布说明", "产品文件"),
    (VuhDoc, "版本更新历史", "产品文件"),
    (PtrDoc, "产品技术要求", "产品文件"),
    (ResearchDoc, "自研软件研究报告", "产品文件"),
    (RmpDoc, "风险管理计划", "产品文件"),
    (PhaDoc, "初步危害分析清单", "产品文件"),
    (NsrDoc, "自研软件网络安全研究报告", "产品文件"),
    (CyberCapDoc, "网络安全能力分析", "产品文件"),
    (LabelDoc, "产品标签样稿", "产品文件"),
    (NsmpDoc, "网络安全维护计划", "产品文件"),
    (RiskMgmtDoc, "风险管理报告", "产品文件"),
    (TrainRecordDoc, "培训记录表", "产品文件"),
    (CybersecPlanDoc, "网络安全风险管理计划", "产品文件"),
    (CybersecDoc, "网络安全风险管理报告", "产品文件"),
    (ScmDoc, "软件配置管理计划", "开发文件"),
    (ScsDoc, "软件配置状态报告", "开发文件"),
    (SdDoc, "软件开发计划", "开发文件"),
    (HldDoc, "软件概要设计", "开发文件"),
    (SdsDoc, "软件详细设计", "开发文件"),
    (DemDoc, "开发环境维护说明", "开发文件"),
    (CrrDoc, "代码审查记录", "开发文件"),
    (DeqDoc, "开发设备清单", "开发文件"),
    (StpDoc, "软件测试计划", "测试文件"),
    (DatDoc, "数据申请单", "测试文件"),
    (BugDoc, "Bug管理及回归测试", "测试文件"),
    (StrDoc, "软件测试报告", "测试文件"),
    (TemDoc, "测试环境维护说明", "测试文件"),
    (ImmDoc, "安装维护手册", "测试文件"),
    (FtrDoc, "现场测试规程", "测试文件"),
    (FtrRecordDoc, "现场测试记录", "测试文件"),
    (UtpDoc, "用户测试计划", "测试文件"),
    (UtpRecordDoc, "用户测试记录", "测试文件"),
    (UtrDoc, "用户测试报告", "测试文件"),
    (TeqDoc, "测试设备清单", "测试文件"),
]

TEST_SET_TITLES = {
    "单元测试": "单元测试用例",
    "集成测试": "集成测试用例",
    "系统测试": "系统测试用例",
    "用户测试": "用户测试用例",
}


def _norm_code(code):
    txt = _normalize_dhf_code(code).upper().replace(" ", "")
    return VER_TAIL.sub("", txt)


def _code_tail(code):
    txt = _norm_code(code)
    if txt.startswith("TX-TF-"):
        txt = txt[6:]
    parts = txt.split("-", 1)
    return parts[1] if len(parts) == 2 else txt


def _code_score(left, right):
    a, b = _norm_code(left), _norm_code(right)
    if a and b and a == b:
        return 2
    if a and b and _code_tail(a) and _code_tail(a) == _code_tail(b):
        return 1
    return 0


def _norm_name(text):
    raw = str(text or "").strip()
    raw = NAME_ALIASES.get(raw, raw)
    raw = HAN_PAREN.sub("", raw)
    raw = NAME_ALIASES.get(raw, raw)
    raw = re.sub(r"\s+", "", raw)
    raw = raw.replace("－", "-").replace("—", "-").replace("/", "")
    raw = raw.replace("数据试标注记录", "试标注记录").replace("数据标注记录", "标注记录")
    return raw


def _name_key(text):
    return _norm_name(text).replace("-", "")


def _names_match(left, right):
    a, b = _name_key(left), _name_key(right)
    if not a or not b:
        return False
    if a == b:
        return True
    return len(a) >= 6 and len(b) >= 6 and sorted(a) == sorted(b)


def _doc_names(title, aliases=None):
    names = []
    for item in [title] + list(aliases or []):
        item = str(item or "").strip()
        if item and item not in names:
            names.append(item)
    return names


def _group_of_dhf(code, name):
    text = f"{code or ''} {name or ''}".upper()
    title = str(name or "")
    if "模型需求规格" in title or "-MD-" in text:
        if "-MD-002" in text or "数据标注规则" in title or "标记规则" in title:
            return "数据文件"
        return "模型文件"
    if "-DD-" in text:
        return "数据文件"
    if "-SD-" in text and "-SDT-" not in text:
        return "开发文件"
    if "-VV-" in text or "-PD-010" in text or "-PD-011" in text or "用户测试" in title:
        return "测试文件"
    if "-PD-009" in text or "-RD-012" in text or "成品检验" in title or "设计开发输出" in title:
        return "质量文件"
    if "-PD-" in text or "-RD-" in text:
        return "产品文件"
    return "其他"


def _meta_aliases(meta):
    if not meta:
        return []
    return [k for k in (meta.get("keywords") or []) if str(k or "").strip()]


class Server(object):
    def check(self, product_id):
        if not product_id:
            return Resp.resp_err(msg="请选择产品和完整版本")
        prod = db.session.execute(select(Product).where(Product.id == product_id)).scalars().first()
        if not prod:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        dhf_rows = db.session.execute(
            select(ProdDhf).where(ProdDhf.prod_id == product_id).order_by(ProdDhf.code, ProdDhf.id)
        ).scalars().all()
        if not dhf_rows:
            return Resp.resp_err(msg="请先维护 DHF 清单")
        docs = self._collect_docs(product_id)
        used = set()
        hits = {}
        for by_code in (True, False):
            for dhf in dhf_rows:
                if dhf.id in hits:
                    continue
                hit = self._match_doc(dhf, docs, used, by_code=by_code)
                if hit:
                    used.add(hit["uid"])
                    hits[dhf.id] = hit
        rows = []
        for dhf in dhf_rows:
            hit = hits.get(dhf.id)
            group = (hit or {}).get("group") or _group_of_dhf(dhf.code, dhf.name)
            if hit:
                rows.append({
                    "group": group,
                    "dhf_code": dhf.code or "",
                    "dhf_name": dhf.name or "",
                    "doc_name": hit["title"],
                    "file_no": hit["file_no"],
                    "version": hit["version"],
                    "status": "已匹配",
                })
            else:
                rows.append({
                    "group": group,
                    "dhf_code": dhf.code or "",
                    "dhf_name": dhf.name or "",
                    "doc_name": "",
                    "file_no": "",
                    "version": "",
                    "status": "缺失",
                })
        for doc in docs:
            if doc["uid"] in used:
                continue
            if self._doc_in_dhf(doc, dhf_rows):
                continue
            rows.append({
                "group": doc["group"],
                "dhf_code": "",
                "dhf_name": "",
                "doc_name": doc["title"],
                "file_no": doc["file_no"],
                "version": doc["version"],
                "status": "未列入 DHF",
            })
        rows.sort(key=lambda r: (GROUP_ORDER.index(r["group"]) if r["group"] in GROUP_ORDER else 99, r["status"] != "缺失", r["status"] != "未列入 DHF", r["dhf_code"] or r["doc_name"]))
        missing = sum(1 for r in rows if r["status"] == "缺失")
        extra = sum(1 for r in rows if r["status"] == "未列入 DHF")
        matched = sum(1 for r in rows if r["status"] == "已匹配")
        return Resp.resp_ok(data={
            "product_id": prod.id,
            "product_name": prod.name or "",
            "full_version": prod.full_version or "",
            "dhf_count": len(dhf_rows),
            "matched_count": matched,
            "missing_count": missing,
            "extra_count": extra,
            "rows": rows,
        })

    def _match_doc(self, dhf, docs, used, by_code):
        hits = []
        for doc in docs:
            if doc["uid"] in used:
                continue
            if by_code:
                score = _code_score(dhf.code, doc["file_no"])
                if score:
                    named = 1 if any(_names_match(dhf.name, name) for name in doc["names"]) else 0
                    hits.append((score, named, doc))
            elif any(_names_match(dhf.name, name) for name in doc["names"]):
                return doc
        if not hits:
            return None
        hits.sort(key=lambda x: (x[0], x[1]), reverse=True)
        return hits[0][2]

    def _doc_in_dhf(self, doc, dhf_rows):
        for dhf in dhf_rows:
            if _code_score(dhf.code, doc["file_no"]):
                return True
            if any(_names_match(dhf.name, name) for name in doc["names"]):
                return True
        return False

    def _collect_docs(self, product_id):
        docs = []
        for model_cls, title, group in STATIC_DOCS:
            query = select(model_cls).where(model_cls.product_id == product_id)
            if model_cls is SrsDoc:
                query = query.where(~SrsDoc.version.like(f"{DELETED_SRS_VERSION_PREFIX}%"))
            rows = db.session.execute(query.order_by(model_cls.id.desc())).scalars().all()
            for row in rows:
                docs.append(self._item(f"{model_cls.__tablename__}:{row.id}", title, group, row))
            if model_cls is SrsDoc and rows:
                first = rows[0]
                docs.append({
                    "uid": f"srs_trace:{first.id}",
                    "title": "软件可追溯性分析报告",
                    "names": _doc_names("软件可追溯性分析报告", ["追溯分析"]),
                    "group": "测试文件",
                    "file_no": "",
                    "version": getattr(first, "version", "") or "",
                })
        docs.extend(self._collect_test_sets(product_id))
        docs.extend(self._collect_test_records(product_id))
        docs.extend(self._collect_model_docs(product_id))
        docs.extend(self._collect_data_docs(product_id))
        docs.extend(self._collect_qa_docs(product_id))
        return docs

    def _item(self, uid, title, group, row, aliases=None):
        return {
            "uid": uid,
            "title": title,
            "names": _doc_names(title, aliases),
            "group": group,
            "file_no": (getattr(row, "file_no", "") or "").strip(),
            "version": (getattr(row, "version", "") or "").strip(),
        }

    def _collect_test_sets(self, product_id):
        rows = db.session.execute(
            select(TestSet).where(TestSet.product_id == product_id).order_by(TestSet.id.desc())
        ).scalars().all()
        docs = []
        for row in rows:
            title = TEST_SET_TITLES.get(row.stage or "", "") or (row.file_name or "测试用例")
            docs.append(self._item(f"test_set:{row.id}", title, "测试文件", row, [row.file_name] if row.file_name else []))
        return docs

    def _collect_test_records(self, product_id):
        rows = db.session.execute(
            select(DevTestRecordDoc).where(DevTestRecordDoc.product_id == product_id).order_by(DevTestRecordDoc.id.desc())
        ).scalars().all()
        docs = []
        for row in rows:
            title = (STAGE_META.get(row.stage or "") or {}).get("title") or f"{row.stage or ''}记录"
            docs.append(self._item(f"dev_test_record:{row.id}", title, "测试文件", row))
        return docs

    def _collect_model_docs(self, product_id):
        from .serv_model_doc import DOC_META, doc_title
        rows = db.session.execute(
            select(ModelDoc).where(ModelDoc.product_id == product_id).order_by(ModelDoc.id.desc())
        ).scalars().all()
        docs = []
        for row in rows:
            title = doc_title(row.doc_type)
            group = "数据文件" if str(row.doc_type or "").startswith("md_002") else "模型文件"
            docs.append(self._item(f"model_doc:{row.id}", title, group, row, _meta_aliases(DOC_META.get(row.doc_type))))
        return docs

    def _collect_data_docs(self, product_id):
        from .serv_data_doc import DOC_META, doc_title
        rows = db.session.execute(
            select(DataDoc).where(DataDoc.product_id == product_id).order_by(DataDoc.id.desc())
        ).scalars().all()
        docs = []
        for row in rows:
            if (row.doc_type or "") in SKIP_DATA_TYPES:
                continue
            title = doc_title(row.doc_type)
            docs.append(self._item(f"data_doc:{row.id}", title, "数据文件", row, _meta_aliases(DOC_META.get(row.doc_type))))
        return docs

    def _collect_qa_docs(self, product_id):
        rows = db.session.execute(
            select(QaDoc).where(QaDoc.product_id == product_id).order_by(QaDoc.id.desc())
        ).scalars().all()
        docs = []
        for row in rows:
            title = QA_KINDS.get((row.kind or "").strip()) or "质量文件"
            aliases = ["评审记录（设计开发输出）"] if row.kind == "output_review" else []
            docs.append(self._item(f"qa_doc:{row.id}", title, "质量文件", row, aliases))
        return docs
