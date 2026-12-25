#!/usr/bin/env python
# encoding: utf-8

# 设计开发输入清单接口。详见 docs/function_docs/110_设计开发输入清单.md。

import io
from typing import Any
from fastapi import APIRouter
from fastapi.responses import StreamingResponse

from ..obj import Page, Resp
from ..obj.tobj_role import Perms
from ..utils import download_name
from ..obj.tobj_ddil_doc import DdilDocForm
from ..obj.vobj_ddil_doc import DdilDocObj
from ..serv.serv_ddil_doc import Server
from . import CtxUser, try_log

router = APIRouter()
server = Server()


@router.post("/add_ddil_doc", summary="添加设计开发输入清单", response_model=Resp[DdilDocForm])
@try_log(perm=Perms.ddil_doc_edit)
async def add_ddil_doc(form: DdilDocForm):
    return await server.add_ddil_doc(form)


@router.get("/duplicate_ddil_doc", summary="复制设计开发输入清单", response_model=Resp[DdilDocForm])
@try_log(perm=Perms.ddil_doc_edit)
async def duplicate_ddil_doc(id: int, product_id: int = None):
    return await server.duplicate_ddil_doc(id, product_id)


@router.post("/update_ddil_doc", summary="更新设计开发输入清单", response_model=Resp[Any])
@try_log(perm=Perms.ddil_doc_edit)
async def update_ddil_doc(form: DdilDocForm):
    return await server.update_ddil_doc(form)


@router.delete("/delete_ddil_doc", summary="删除设计开发输入清单", response_model=Resp[Any])
@try_log(perm=Perms.ddil_doc_edit)
async def delete_ddil_doc(id: int):
    return await server.delete_ddil_doc(id)


@router.get("/list_ddil_doc", summary="查询设计开发输入清单列表", response_model=Resp[Page[DdilDocObj]])
@try_log(perm=Perms.ddil_doc_view)
async def list_ddil_doc(product_id: int = 0, version: str = None, page_index: int = 0, page_size: int = 10):
    op_user = CtxUser.get()
    return await server.list_ddil_doc(op_user=op_user, product_id=product_id, version=version, page_index=page_index, page_size=page_size)


@router.get("/get_ddil_doc", summary="查询设计开发输入清单详情", response_model=Resp[DdilDocObj])
@try_log(perm=Perms.ddil_doc_view)
async def get_ddil_doc(id: int):
    return await server.get_ddil_doc(id)


@router.get("/export_ddil_doc", summary="导出设计开发输入清单")
@try_log(perm=Perms.ddil_doc_view)
async def export_ddil_doc(id: int = 0):
    output = io.BytesIO()
    await server.export_ddil_doc(output, id)
    doc = await server.get_ddil_doc(id)
    filename = download_name.for_obj(getattr(doc, "data", None), "设计开发输入清单", "docx")
    return StreamingResponse(
        content=output,
        media_type="application/octet-stream",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )
