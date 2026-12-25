#!/usr/bin/env python3
# 按产品名称和完整版本删除该产品下的文件。
# 保留产品、参与人员、时间逻辑线、运行环境、设备资源、DHF、
# 产品 HAZ、产品 RCM、产品 THREAT、风险参与人员、产品图示和一键导入记录。
#
# 在项目根目录执行：
#   python3 clear_product_files.py "InferCare RECIST" "1.0.0.0"

import os
import subprocess
import sys

KEEP = [
    ("product", "id"),
    ("prod_user", "product_id"),
    ("project_member", "prod_id"),
    ("project_timeline_row", "prod_id"),
    ("prod_runtime_env", "prod_id"),
    ("prod_device_res", "prod_id"),
    ("prod_dhf", "prod_id"),
    ("prod_haz", "prod_id"),
    ("prod_rcm", "prod_id"),
    ("prod_cst", "prod_id"),
    ("prod_algo_chapter", "prod_id"),
    ("prod_algo_module", "prod_id"),
    ("prod_hospital", "prod_id"),
    ("risk_participant", "product_id"),
    ("doc_file", "product_id"),
    ("doc_import_record", "product_id"),
]
FILE_TABLES = [
    "acc_doc", "bug_doc", "crr_doc", "cyber_cap_doc", "cybersec_doc", "cybersec_plan_doc",
    "dat_doc", "data_doc", "dem_doc", "deq_doc", "dev_test_record_doc", "ftr_doc", "ftr_record_doc",
    "hld_doc", "imm_doc", "label_doc", "model_doc", "nsmp_doc", "nsr_doc", "pdp_doc", "pha_doc",
    "pir_doc", "ptr_doc", "qa_doc", "release_note", "research_doc", "risk_mgmt_doc", "rmp_doc",
    "scm_doc", "scs_doc", "sd_doc", "sds_doc", "srs_doc", "stp_doc", "str_doc", "tem_doc", "teq_doc",
    "train_record_doc", "utp_doc", "utp_record_doc", "utr_doc", "vuh_doc", "ddcr_doc", "ddil_doc", "test_set",
]
CHILD_BY_PRODUCT = [
    "cybersec_threat", "cybersec_control_internal", "cybersec_control_sbom", "cybersec_control_scan",
    "risk_analysis", "risk_control",
]


def ids_sql(values):
    return ",".join(str(i) for i in values)


def run_inside():
    from sqlalchemy import create_engine, text
    from src.utils.sql_ctx import init, DBSession

    name = os.environ.get("QMS_PRODUCT_NAME", "").strip()
    version = os.environ.get("QMS_FULL_VERSION", "").strip()
    if not name or not version:
        raise SystemExit("请传入产品名称和完整版本")

    init(create_engine("postgresql://trace:test@trace-db:5432/trace"))
    with DBSession():
        s = DBSession.session
        products = s.execute(text(
            "select id, name, full_version from product where name=:name and full_version=:ver"
        ), {"name": name, "ver": version}).fetchall()
        if len(products) != 1:
            raise SystemExit(f"产品对不上，停止。查到 {len(products)} 条：{products}")
        pid = products[0][0]
        print("将删除产品", products[0])

        before = {
            table: s.execute(text(f"select count(*) from {table} where {col}={pid}")).scalar()
            for table, col in KEEP
        }
        srs_ids = [r[0] for r in s.execute(text(f"select id from srs_doc where product_id={pid}")).fetchall()]
        sds_ids = [r[0] for r in s.execute(text(f"select id from sds_doc where product_id={pid}")).fetchall()]
        hld_ids = [r[0] for r in s.execute(text(f"select id from hld_doc where product_id={pid}")).fetchall()]
        set_ids = [r[0] for r in s.execute(text(f"select id from test_set where product_id={pid}")).fetchall()]
        req_ids = [r[0] for r in s.execute(text(
            f"select id from srs_req where doc_id in ({ids_sql(srs_ids)})"
        )).fetchall()] if srs_ids else []
        reqd_ids = [r[0] for r in s.execute(text(
            f"select id from sds_reqd where doc_id in ({ids_sql(sds_ids)})"
        )).fetchall()] if sds_ids else []

        if reqd_ids:
            s.execute(text(f"delete from logic where reqd_id in ({ids_sql(reqd_ids)})"))
        if srs_ids:
            if req_ids:
                s.execute(text(f"delete from srs_reqd where req_id in ({ids_sql(req_ids)})"))
                s.execute(text(f"delete from req_rcm where req_id in ({ids_sql(req_ids)})"))
            s.execute(text(f"delete from srs_req where doc_id in ({ids_sql(srs_ids)})"))
            s.execute(text(f"delete from srs_type where doc_id in ({ids_sql(srs_ids)})"))
            s.execute(text(f"delete from srs_node where doc_id in ({ids_sql(srs_ids)})"))
        if sds_ids:
            s.execute(text(f"delete from sds_trace where doc_id in ({ids_sql(sds_ids)})"))
            s.execute(text(f"delete from sds_reqd where doc_id in ({ids_sql(sds_ids)})"))
            s.execute(text(f"delete from sds_node where doc_id in ({ids_sql(sds_ids)})"))
        if hld_ids:
            s.execute(text(f"delete from hld_node where doc_id in ({ids_sql(hld_ids)})"))
        if set_ids:
            s.execute(text(f"delete from test_case where set_id in ({ids_sql(set_ids)})"))
        for table in CHILD_BY_PRODUCT:
            s.execute(text(f"delete from {table} where product_id={pid}"))
        for table in FILE_TABLES:
            res = s.execute(text(f"delete from {table} where product_id={pid}"))
            if res.rowcount:
                print("删除", table, res.rowcount)
        s.commit()
        print("保留核对")
        for table, col in KEEP:
            now = s.execute(text(f"select count(*) from {table} where {col}={pid}")).scalar()
            print(table, before[table], now)


def main():
    if os.environ.get("QMS_CLEAR_INSIDE") == "1":
        run_inside()
        return
    if len(sys.argv) != 3:
        raise SystemExit('用法: python3 clear_product_files.py "产品名称" "完整版本"')
    script = open(__file__, "rb").read()
    cmd = [
        "docker", "exec", "-i", "-w", "/work",
        "-e", "QMS_CLEAR_INSIDE=1",
        "-e", f"QMS_PRODUCT_NAME={sys.argv[1]}",
        "-e", f"QMS_FULL_VERSION={sys.argv[2]}",
        "trace-api-local", "python", "-",
    ]
    result = subprocess.run(cmd, input=script)
    raise SystemExit(result.returncode)


if __name__ == "__main__":
    main()
