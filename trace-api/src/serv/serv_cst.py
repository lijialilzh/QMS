import logging
import io
import os
import re
from sqlalchemy import select, delete, func, or_
from sqlalchemy.sql import desc
from openpyxl import load_workbook
from openpyxl.styles import Alignment

from ..model.prod_cst import ProdCst
from ..obj.vobj_cst import CstObj, CstRcmBrief
from ..model.cst import Cst
from ..model.cst_rcm import CstRcm
from ..model.rcm import Rcm
from ..obj.tobj_cst import CstForm, CstSaveForm
from ..utils.sql_ctx import db
from ..utils.i18n import ts
from ..obj import Page, Resp
from . import msg_err_db

logger = logging.getLogger(__name__)


class Server(object):
    @staticmethod
    def __to_str(value):
        if value is None:
            return ""
        return str(value).strip()

    @staticmethod
    def __read_cell_value(cell, ws_raw):
        value = cell.value
        if value is not None and str(value).strip() != "":
            return value
        raw = ws_raw.cell(row=cell.row, column=cell.column).value
        if isinstance(raw, str) and raw.startswith("="):
            return raw
        return value

    @staticmethod
    def __norm_header(value):
        if value is None:
            return ""
        text = str(value).strip().replace("（", "(").replace("）", ")")
        return re.sub(r"\s+", " ", text).lower()

    def __cst_import_columns(self, ws):
        import_keys = ["code", "category", "module", "connection", "description", "harm"]
        max_col = max(ws.max_column or 1, len(import_keys))
        aliases = {
            "code": {"威胁编号", "threat id", "threat no"},
            "category": {"分类", "category"},
            "module": {"模块对象", "module", "module object"},
            "connection": {"通信方式", "communication", "connection", "communication mode"},
            "description": {"威胁描述", "threat description", "description"},
            "harm": {"可能后果", "possible consequence", "possible consequences", "harm", "consequence"},
        }
        colmap = {}
        for col in range(1, max_col + 1):
            header = self.__norm_header(ws.cell(row=1, column=col).value)
            if header in {"创建时间", "create time", "created time"}:
                continue
            for key, names in aliases.items():
                if header in names and key not in colmap:
                    colmap[key] = col
                    break
        if "code" not in colmap:
            return {key: idx + 1 for idx, key in enumerate(import_keys)}
        return colmap

    def __import_cell(self, ws, ws_raw, row_idx, col_idx):
        if not col_idx:
            return None
        return self.__read_cell_value(ws.cell(row=row_idx, column=col_idx), ws_raw)

    @staticmethod
    def __replace_cst_rcms(cst_id, rcm_ids):
        # 全量重置某 CST 的关联 RCM（先删后插，去重）；rcm_ids 为 None 时按空处理
        db.session.execute(delete(CstRcm).where(CstRcm.cst_id == cst_id))
        seen = set()
        for rid in (rcm_ids or []):
            if rid is None or rid in seen:
                continue
            seen.add(rid)
            db.session.add(CstRcm(cst_id=cst_id, rcm_id=rid))

    @staticmethod
    def __load_cst_rcms_map(cst_ids):
        # 返回 {cst_id: [CstRcmBrief...]}
        result = {}
        if not cst_ids:
            return result
        sql = (
            select(CstRcm.cst_id, Rcm.id, Rcm.code, Rcm.description)
            .join(Rcm, CstRcm.rcm_id == Rcm.id)
            .where(CstRcm.cst_id.in_(list(cst_ids)))
            .order_by(Rcm.code)
        )
        for cst_id, rid, code, description in db.session.execute(sql).all():
            result.setdefault(cst_id, []).append(CstRcmBrief(id=rid, code=code, description=description))
        return result

    async def add_cst(self, form: CstSaveForm):
        try:
            sql = select(func.count(Cst.id)).where(Cst.code == form.code)
            count = db.session.execute(sql).scalar()
            if count > 0:
                return Resp.resp_err(msg=ts("msg_obj_exist"))

            row = Cst(**form.dict(exclude={"rcm_ids"}))
            row.id = None
            db.session.add(row)
            db.session.flush()
            self.__replace_cst_rcms(row.id, form.rcm_ids)
            db.session.commit()
            return Resp.resp_ok()
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))

    async def import_csts(self, file):
        try:
            bys = await file.read()
            wb = load_workbook(io.BytesIO(bys), data_only=True)
            wb_raw = load_workbook(io.BytesIO(bys), data_only=False)
            ws = wb[wb.sheetnames[0]]
            ws_raw = wb_raw[wb_raw.sheetnames[0]]
            import_keys = ["code", "category", "module", "connection", "description", "harm"]
            colmap = self.__cst_import_columns(ws)
            affected = 0
            for row_idx in range(2, (ws.max_row or 1) + 1):
                vals = {key: self.__import_cell(ws, ws_raw, row_idx, colmap.get(key)) for key in import_keys}
                if all((v is None or str(v).strip() == "") for v in vals.values()):
                    continue
                code = self.__to_str(vals.get("code"))
                if not code:
                    continue
                data = dict(
                    code=code,
                    category=self.__to_str(vals.get("category")),
                    module=self.__to_str(vals.get("module")),
                    connection=self.__to_str(vals.get("connection")),
                    description=self.__to_str(vals.get("description")),
                    harm=self.__to_str(vals.get("harm")),
                )
                existed = db.session.execute(select(Cst).where(Cst.code == code)).scalars().first()
                if existed:
                    for k, v in data.items():
                        setattr(existed, k, v)
                else:
                    db.session.add(Cst(**data))
                affected += 1
            db.session.commit()
            return Resp.resp_ok(data={"count": affected})
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))
   
    async def delete_cst(self, id):
        db.session.execute(delete(Cst).where(Cst.id == id))
        db.session.execute(delete(ProdCst).where(ProdCst.cst_id == id))
        db.session.execute(delete(CstRcm).where(CstRcm.cst_id == id))
        db.session.commit()
        return Resp.resp_ok()
   
    async def update_cst(self, form: CstSaveForm):
        try:
            sql = select(Cst).where(Cst.id == form.id)
            row:Cst = db.session.execute(sql).scalars().first()
            if not row:
                return Resp.resp_err(msg=ts("msg_obj_null"))
            for key, value in form.dict(exclude={"rcm_ids"}).items():
                if key == "id" or value is None:
                    continue
                setattr(row, key, value)
            # rcm_ids 显式传入（含空列表）时全量重置关联；未传(None)则不动
            if form.rcm_ids is not None:
                self.__replace_cst_rcms(row.id, form.rcm_ids)
            db.session.commit()
            return Resp.resp_ok()
        except Exception:
            logger.exception("")
            db.session.rollback()
        return Resp.resp_err(msg=ts(msg_err_db))
   
    async def get_cst(self, id:str):
        sql = select(Cst).where(Cst.id == id)
        row = db.session.execute(sql).scalars().first()
        if not row:
            return Resp.resp_err(msg=ts("msg_obj_null"))
        obj = CstObj(**row.dict())
        rcms = self.__load_cst_rcms_map([row.id]).get(row.id, [])
        obj.rcms = rcms
        obj.rcm_ids = [item.id for item in rcms]
        return Resp.resp_ok(data=obj)

    async def list_cst(self, export = False, fuzzy: str = None, page_index: int = 0, page_size: int = 10):
        page_index = page_index if page_index >= 0 else 0
        page_size = page_size if page_size > 0 else 10 
    
        sql = select(Cst)
        if fuzzy:
            sql = sql.where(
                or_(
                    Cst.code.like(f"%{fuzzy}%"),
                    Cst.module.like(f"%{fuzzy}%"),
                    Cst.connection.like(f"%{fuzzy}%"),
                    Cst.description.like(f"%{fuzzy}%"),
                    Cst.harm.like(f"%{fuzzy}%"),
                )
            )
        
        total = 0
        if not export:
            sql_count = select(func.count()).select_from(sql)
            total = db.session.execute(sql_count).scalars().first()
        sql = sql.offset(page_size * page_index).limit(page_size).order_by(Cst.code)
        rows: list[Cst] = db.session.execute(sql).scalars().all()
        rcms_map = self.__load_cst_rcms_map([row.id for row in rows])
        objs = []
        for row in rows:
            obj = CstObj(**row.dict())
            rcms = rcms_map.get(row.id, [])
            obj.rcms = rcms
            obj.rcm_ids = [item.id for item in rcms]
            objs.append(obj)
        return Resp.resp_ok(data=Page(total=total, page_size=page_size, rows=objs, page_index=page_index))
      
    export_columns = [
        "code",
        "category",
        "module",
        "connection",
        "description",
        "harm",
        "create_time"
    ]

    async def export_csts(self, output, *args, **kwargs):
        resp = await self.list_cst(export=True, *args, **kwargs)
        rows = resp.data.rows or []

        temp_path = os.path.join(os.path.dirname(__file__), "temp_cst.xlsx")
        wb = load_workbook(temp_path)
        ws = wb[wb.sheetnames[0]]
        for ridx, row in enumerate(rows, 2):
            obj = row.dict()
            for cidx, key in enumerate(self.export_columns, 1):
                value = obj.get(key)
                ws.cell(row=ridx, column=cidx, value=value)
                ws.cell(row=ridx, column=cidx).alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
        wb.save(output)
        output.seek(0)
