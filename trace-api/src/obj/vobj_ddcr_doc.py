from datetime import datetime
from typing import Optional
from pydantic import Field
from .tobj_ddcr_doc import DdcrDocForm


class DdcrDocObj(DdcrDocForm):
    product_name: Optional[str] = Field(default=None, title="产品名称")
    product_version: Optional[str] = Field(default=None, title="产品版本")
    product_full_version: Optional[str] = Field(default=None, title="完整版本")
    product_type_code: Optional[str] = Field(default=None, title="产品型号")
    product_code: Optional[str] = Field(default=None, title="产品代码")
    create_time: Optional[datetime] = Field(default=None, title="创建时间")
