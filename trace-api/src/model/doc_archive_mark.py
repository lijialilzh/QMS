#!/usr/bin/env python
# encoding: utf-8

# 一键导入历史留档标记。详见 docs/function_docs/107_一键导入.md。

from sqlalchemy import Column, Integer, String, UniqueConstraint
from . import Model


class DocArchiveMark(Model):
    __tablename__ = "doc_archive_mark"
    doc_table = Column(String(64), nullable=False, comment="文档表名")
    doc_id = Column(Integer, nullable=False, comment="文档ID")

    __table_args__ = (
        UniqueConstraint("doc_table", "doc_id"),
    )
