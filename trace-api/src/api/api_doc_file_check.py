#!/usr/bin/env python
# encoding: utf-8

# 全局视图文件完整性校验接口。

from fastapi import APIRouter

from ..obj import Resp
from ..obj.tobj_role import Perms
from ..serv.serv_doc_file_check import Server
from . import try_log

router = APIRouter()
server = Server()


@router.get("/check", summary="按产品对照 DHF 校验文件完整性", response_model=Resp)
@try_log(perm=Perms.product_view)
async def check(product_id: int = 0):
    return server.check(product_id)
