import time
import logging
from sqlalchemy.sql import expression
from sqlalchemy import create_engine
from sqlalchemy_utils import database_exists, create_database
from sqlalchemy.dialects.postgresql import insert as pg_insert
from src import env
from src.utils import sql_ctx
from src.model import Base, user, role
from src.obj.tobj_role import Roles, Perms, get_default_role_perm_codes
from src.serv.serv_user import pwd_sign


logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.DEBUG, format="%(asctime)s %(levelname)s [%(filename)s.%(lineno)s]: %(message)s")

def create_tables():
    ok = False
    while not ok:
        try:
            time.sleep(1)
            if not database_exists(env.DB_URL):
                create_database(env.DB_URL)

            engine = create_engine(env.DB_URL, echo=True)
            sql_ctx.init(engine)
            with sql_ctx.db():
                sql = expression.text("drop table if exists alembic_version")
                sql_ctx.db.session.execute(sql)
                # Lightweight schema migration for local deployment.
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS product ADD COLUMN IF NOT EXISTS product_code VARCHAR(256)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS product ADD COLUMN IF NOT EXISTS create_user_id INTEGER"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS product ADD COLUMN IF NOT EXISTS overall_desc TEXT"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS product ADD COLUMN IF NOT EXISTS design_address VARCHAR(512)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS srs_node ALTER COLUMN img_url TYPE TEXT"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS sds_node ALTER COLUMN img_url TYPE TEXT"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS srs_doc ADD COLUMN IF NOT EXISTS folder_name VARCHAR(128)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS company_info ADD COLUMN IF NOT EXISTS representative VARCHAR(128)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS prod_hospital ADD COLUMN IF NOT EXISTS province VARCHAR(64)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS prod_hospital ADD COLUMN IF NOT EXISTS city VARCHAR(128)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS project_member ADD COLUMN IF NOT EXISTS dept VARCHAR(64)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS test_case ADD COLUMN IF NOT EXISTS sheet_name VARCHAR(128)"))
                # SDS 追溯：设计编号手改标记。手改后刷新/打开/导出都保留，只有「获取SRS追溯」才清掉重取。
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS sds_trace ADD COLUMN IF NOT EXISTS design_manual BOOLEAN DEFAULT FALSE"))
                # HAZ/RCM/CST 英文内容超过原 256 上限，危险情况、RCM 描述、威胁后果加长到 1024。
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS haz ALTER COLUMN situation TYPE VARCHAR(1024)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS prod_haz ALTER COLUMN situation TYPE VARCHAR(1024)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS rcm ALTER COLUMN description TYPE VARCHAR(1024)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS cst ALTER COLUMN harm TYPE VARCHAR(1024)"))
                # 一键导入记录保存每份文件的结果和原因。
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS doc_import_record ADD COLUMN IF NOT EXISTS result_detail TEXT"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS doc_import_record ADD COLUMN IF NOT EXISTS folder_name VARCHAR(256)"))
                sql_ctx.db.session.execute(expression.text("ALTER TABLE IF EXISTS doc_import_record ADD COLUMN IF NOT EXISTS archive_only INTEGER DEFAULT 0"))
                sql_ctx.db.session.commit()
            Base.metadata.create_all(bind=engine)

            ok = True
        except Exception:
            logger.exception("")

def init_data():
    pwd_hash, pwd_sk = pwd_sign(env.ADMIN_PWD)
    default_role_perms = get_default_role_perm_codes()
    role_rows = [item.value.dict(exclude_none=True) for item in Roles]
    role_perm_rows = []
    for role_code, perm_codes in default_role_perms.items():
        for perm_code in perm_codes:
            role_perm_rows.append(dict(role_code=role_code, perm_code=perm_code))
    data = [
        (role.Role, role_rows),
        (role.Perm, [dict(**perm.value.dict(exclude_none=True), priority=idx) for idx, perm in enumerate(Perms)]),
        (role.RolePerm, role_perm_rows),
        (user.User, [dict(name=env.ADMIN_NAME, nick_name=env.ADMIN_NAME, pwd=pwd_hash, pwd_sk=pwd_sk, role_code=Roles.root.value.code)]),
    ]
    engine = create_engine(env.DB_URL, echo=True)
    sql_ctx.init(engine)
    with sql_ctx.db():
        for table, rows in data:
            for row in rows:
                logger.info("init: %s row: %s", table.__tablename__, row)
                if table == role.Perm:
                    sql = pg_insert(table).values(row).on_conflict_do_update(
                        index_elements=[table.code],
                        set_=dict(name=row["name"]),
                    )
                if table == role.Perm:
                    sql = pg_insert(table).values(row).on_conflict_do_update(
                        index_elements=[table.code],
                        set_=dict(priority=row["priority"]),
                    )
                else:
                    sql = pg_insert(table).values(row).on_conflict_do_nothing()
                sql_ctx.db.session.execute(sql)
            sql_ctx.db.session.commit()
            # 收回不应再持有的默认权限（init 对 role_perm 为 DO NOTHING，需显式删除）
            # QA：不可导入测试集、用户测试记录只读；开发/RA：无用户测试记录
            sql_ctx.db.session.execute(expression.text(
                "DELETE FROM role_perm WHERE role_code = 'qa' AND perm_code IN ('test_set_edit', 'utp_record_doc_edit')"
            ))
            sql_ctx.db.session.execute(expression.text(
                "DELETE FROM role_perm WHERE role_code IN ('developer', 'ra') "
                "AND perm_code IN ('utp_record_doc', 'utp_record_doc_view', 'utp_record_doc_edit')"
            ))
            sql_ctx.db.session.commit()
            from src.serv.serv_ecr import seed_ecr_if_empty
            seed_ecr_if_empty()

if __name__ == "__main__":
    create_tables()
    init_data()
