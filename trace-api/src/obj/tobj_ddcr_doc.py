#!/usr/bin/env python
# encoding: utf-8

from typing import Optional, Any
from pydantic import BaseModel, Field


class DdcrDocForm(BaseModel):
    id: Optional[int] = Field(default=None, title="ID")
    product_id: Optional[int] = Field(default=None, title="产品ID")
    version: Optional[str] = Field(default=None, title="文档版本")
    file_no: Optional[str] = Field(default=None, title="文件编号")
    change_log: Optional[str] = Field(default=None, title="变更说明")
    content: Optional[Any] = Field(default=None, title="文档内容")
