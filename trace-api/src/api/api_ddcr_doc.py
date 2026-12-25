#!/usr/bin/env python
# encoding: utf-8

# 设计开发确认报告接口。详见 docs/function_docs/109_设计开发确认报告.md。

import io
from typing import Any
from fastapi import APIRouter
from fastapi.responses import StreamingResponse

from ..obj import Page, Resp
from ..obj.tobj_role import Perms
from ..utils import download_name
from ..obj.tobj_ddcr_doc import DdcrDocForm
from ..obj.vobj_ddcr_doc import DdcrDocObj
from ..serv.serv_ddcr_doc import Server
from . import CtxUser, try_log

router = APIRouter()
server = Server()


@router.post("/add_ddcr_doc", summary="添加设计开发确认报告", response_model=Resp[DdcrDocForm])
@try_log(perm=Perms.ddcr_doc_edit)
async def add_ddcr_doc(form: DdcrDocForm):
    return await server.add_ddcr_doc(form)


@router.get("/duplicate_ddcr_doc", summary="复制设计开发确认报告", response_model=Resp[DdcrDocForm])
@try_log(perm=Perms.ddcr_doc_edit)
async def duplicate_ddcr_doc(id: int, product_id: int = None):
    return await server.duplicate_ddcr_doc(id, product_id)


@router.post("/update_ddcr_doc", summary="更新设计开发确认报告", response_model=Resp[Any])
@try_log(perm=Perms.ddcr_doc_edit)
async def update_ddcr_doc(form: DdcrDocForm):
    return await server.update_ddcr_doc(form)


@router.delete("/delete_ddcr_doc", summary="删除设计开发确认报告", response_model=Resp[Any])
@try_log(perm=Perms.ddcr_doc_edit)
async def delete_ddcr_doc(id: int):
    return await server.delete_ddcr_doc(id)


@router.get("/list_ddcr_doc", summary="查询设计开发确认报告列表", response_model=Resp[Page[DdcrDocObj]])
@try_log(perm=Perms.ddcr_doc_view)
async def list_ddcr_doc(product_id: int = 0, version: str = None, page_index: int = 0, page_size: int = 10):
    op_user = CtxUser.get()
    return await server.list_ddcr_doc(op_user=op_user, product_id=product_id, version=version, page_index=page_index, page_size=page_size)


@router.get("/get_ddcr_doc", summary="查询设计开发确认报告详情", response_model=Resp[DdcrDocObj])
@try_log(perm=Perms.ddcr_doc_view)
async def get_ddcr_doc(id: int):
    return await server.get_ddcr_doc(id)


@router.get("/export_ddcr_doc", summary="导出设计开发确认报告")
@try_log(perm=Perms.ddcr_doc_view)
async def export_ddcr_doc(id: int = 0):
    output = io.BytesIO()
    await server.export_ddcr_doc(output, id)
    doc = await server.get_ddcr_doc(id)
    filename = download_name.for_obj(getattr(doc, "data", None), "设计开发确认报告", "docx")
    return StreamingResponse(
        content=output,
        media_type="application/octet-stream",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )
