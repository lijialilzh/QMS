#!/usr/bin/env python
# encoding: utf-8

# 全局视图一键导入接口。

import json
from typing import List
from fastapi import APIRouter, File, Form, UploadFile

from ..obj import Resp
from ..obj.tobj_role import Perms
from ..serv.serv_doc_one_click_import import Server
from . import try_log, ROLES_BASE_WRITE

router = APIRouter()
server = Server()


@router.get("/check_prereq", summary="检查一键导入前置数据", response_model=Resp)
@try_log(perm=Perms.product_view, roles=ROLES_BASE_WRITE)
async def check_prereq(product_id: int = 0):
    return server.check_prereq(product_id)


@router.post("/preview", summary="预览一键导入匹配结果", response_model=Resp)
@try_log(perm=Perms.product_view, roles=ROLES_BASE_WRITE)
async def preview(product_id: int = Form(...), filenames: str = Form("[]"), archive_only: str = Form("0")):
    try:
        names = json.loads(filenames or "[]")
    except Exception:
        names = []
    if not isinstance(names, list):
        names = []
    return server.preview(product_id, names, archive_only)


@router.post("/import_files", summary="一键导入文件", response_model=Resp)
@try_log(perm=Perms.product_view, roles=ROLES_BASE_WRITE)
async def import_files(product_id: int = Form(...), files: List[UploadFile] = File(...), folder_name: str = Form(""), record_id: int = Form(0), archive_only: str = Form("0")):
    return await server.import_files(product_id, files, folder_name, record_id, archive_only)


@router.post("/retry_saved", summary="用已保存失败文件重新导入", response_model=Resp)
@try_log(perm=Perms.product_view, roles=ROLES_BASE_WRITE)
async def retry_saved(record_id: int = Form(...)):
    return await server.retry_saved(record_id)


@router.get("/list_import_records", summary="查询一键导入记录", response_model=Resp)
@try_log(perm=Perms.product_view)
async def list_import_records(page_index: int = 0, page_size: int = 100, product_id: int = 0):
    return server.list_import_records(page_index, page_size, product_id)


@router.post("/delete_import_record", summary="删除一键导入记录", response_model=Resp)
@try_log(perm=Perms.product_view, roles=ROLES_BASE_WRITE)
async def delete_import_record(id: int = Form(...)):
    return server.delete_import_record(id)
