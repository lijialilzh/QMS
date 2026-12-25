#!/usr/bin/env python
# encoding: utf-8

# 历史留档：标记新导入文档，打开和导出时跳过时间逻辑线、参与人员、HAZ、RCM、THREAT、运行环境的自动获取。
# 详见 docs/function_docs/107_一键导入.md。

import contextvars
import logging

from sqlalchemy import event, select
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

DOC_TABLES = {
    "acc_doc", "bug_doc", "crr_doc", "cyber_cap_doc", "cybersec_doc", "cybersec_plan_doc",
    "dat_doc", "data_doc", "dem_doc", "deq_doc", "dev_test_record_doc", "ftr_doc", "ftr_record_doc",
    "hld_doc", "imm_doc", "label_doc", "model_doc", "nsmp_doc", "nsr_doc", "pdp_doc", "pha_doc",
    "pir_doc", "ptr_doc", "qa_doc", "release_note", "research_doc", "risk_mgmt_doc", "rmp_doc",
    "scm_doc", "scs_doc", "sd_doc", "sds_doc", "srs_doc", "stp_doc", "str_doc", "tem_doc", "teq_doc",
    "train_record_doc", "utp_doc", "utp_record_doc", "utr_doc", "vuh_doc", "ddcr_doc", "ddil_doc", "test_set",
}

_flag = contextvars.ContextVar("archive_active", default=False)
_importing = contextvars.ContextVar("archive_importing", default=False)
_installed = False


def archive_active():
    return bool(_flag.get() or _importing.get())


def set_importing(on):
    return _importing.set(bool(on))


def reset_importing(token):
    _importing.reset(token)


def note_row(row):
    table = getattr(row, "__tablename__", "") or ""
    if table not in DOC_TABLES:
        return
    doc_id = int(getattr(row, "id", 0) or 0)
    _flag.set(bool(doc_id and is_marked(table, doc_id)))


def note_id(doc_table, doc_id):
    if not doc_table or not doc_id:
        return
    _flag.set(is_marked(doc_table, doc_id))


def is_marked(doc_table, doc_id):
    if not doc_table or not doc_id:
        return False
    try:
        from ..model.doc_archive_mark import DocArchiveMark
        from ..utils.sql_ctx import db
        row = db.session.execute(
            select(DocArchiveMark.id).where(
                DocArchiveMark.doc_table == str(doc_table),
                DocArchiveMark.doc_id == int(doc_id),
            )
        ).first()
        return bool(row)
    except Exception:
        logger.exception("")
        return False


def mark(doc_table, doc_id):
    if not doc_table or not doc_id or doc_table not in DOC_TABLES:
        return
    if is_marked(doc_table, doc_id):
        return
    try:
        from ..model.doc_archive_mark import DocArchiveMark
        from ..utils.sql_ctx import db
        db.session.add(DocArchiveMark(doc_table=str(doc_table), doc_id=int(doc_id)))
        db.session.commit()
    except Exception:
        logger.exception("")
        try:
            from ..utils.sql_ctx import db
            db.session.rollback()
        except Exception:
            pass


def install():
    global _installed
    if _installed:
        return
    _installed = True

    @event.listens_for(Session, "loaded_as_persistent")
    def _on_load(session, instance):
        note_row(instance)


install()
