import type { CSSProperties } from "react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useSelector } from "@/store";
import type { Root } from "@/store";
import { C_OK, httpGet } from "@/api/http";

type Item = { name: string; path: string; perm: string };
type Stage = { no: string; title: string; items: Item[] };

const STAGES: Stage[] = [
    {
        no: "01",
        title: "立项",
        items: [
            { name: "立项报告", path: "/pir_docs", perm: "pir_doc_view" },
            { name: "开发计划", path: "/pdp_docs", perm: "pdp_doc_view" },
        ],
    },
    {
        no: "02",
        title: "需求输入",
        items: [
            { name: "需求规格", path: "/srs_docs", perm: "srs_doc_view" },
            { name: "模型需求", path: "/model_docs/pd_003", perm: "model_doc_view" },
        ],
    },
    {
        no: "03",
        title: "风险分析",
        items: [
            { name: "危害清单", path: "/pha_docs", perm: "pha_doc_view" },
            { name: "控制措施", path: "/prod_rcms", perm: "prod_rcm_view" },
            { name: "网络安全报告", path: "/cybersec_docs", perm: "cybersec_doc_view" },
            { name: "风险报告", path: "/risk_mgmt_docs", perm: "risk_mgmt_doc_view" },
        ],
    },
    {
        no: "04",
        title: "设计",
        items: [
            { name: "设计说明", path: "/sds_docs", perm: "sds_doc_view" },
            { name: "模型方案", path: "/model_docs/md_004", perm: "model_doc_view" },
        ],
    },
    {
        no: "05",
        title: "开发",
        items: [
            { name: "代码审查", path: "/crr_docs", perm: "crr_doc_view" },
            { name: "训练记录", path: "/model_docs/md_012", perm: "model_doc_view" },
        ],
    },
    {
        no: "06",
        title: "测试",
        items: [
            { name: "测试报告", path: "/str_docs", perm: "str_doc_view" },
            { name: "模型测试报告", path: "/model_docs/md_014", perm: "model_doc_view" },
        ],
    },
    {
        no: "07",
        title: "质控",
        items: [
            { name: "数据统计", path: "/data_stats", perm: "data_doc_view" },
            { name: "检验记录", path: "/qa_docs/inspect_record", perm: "qa_file_view" },
        ],
    },
    {
        no: "08",
        title: "评审放行",
        items: [
            { name: "评审记录", path: "/qa_docs/output_review", perm: "qa_file_view" },
            { name: "发布说明", path: "/release_notes", perm: "release_note_view" },
        ],
    },
    {
        no: "09",
        title: "变更",
        items: [
            { name: "关闭记录", path: "/qa_docs/change_close", perm: "qa_file_view" },
            { name: "变更申请表", path: "/qa_docs/change_request", perm: "qa_file_view" },
        ],
    },
];

const keep = (items: Item[], perms: Set<string>) => items.filter((item) => perms.has(item.perm));

const PAGE = { page_index: 0, page_size: 1 };

const STAT: Record<string, { url: string; query?: Record<string, string | number> }> = {
    "/pir_docs": { url: "/trace-api/pir_doc/list_pir_doc" },
    "/pdp_docs": { url: "/trace-api/pdp_doc/list_pdp_doc" },
    "/srs_docs": { url: "/trace-api/srs_doc/list_srs_doc" },
    "/model_docs/pd_003": { url: "/trace-api/model_doc/list_model_doc", query: { doc_type: "pd_003" } },
    "/pha_docs": { url: "/trace-api/pha_doc/list_pha_doc" },
    "/prod_rcms": { url: "/trace-api/prod_rcm/list_prod_rcm", query: { brief: 1 } },
    "/cybersec_docs": { url: "/trace-api/cybersec_doc/list_cybersec_doc" },
    "/risk_mgmt_docs": { url: "/trace-api/risk_mgmt_doc/list_risk_mgmt_doc" },
    "/sds_docs": { url: "/trace-api/sds_doc/list_sds_doc" },
    "/model_docs/md_004": { url: "/trace-api/model_doc/list_model_doc", query: { doc_type: "md_004" } },
    "/crr_docs": { url: "/trace-api/crr_doc/list_crr_doc" },
    "/model_docs/md_012": { url: "/trace-api/model_doc/list_model_doc", query: { doc_type_prefix: "md_012" } },
    "/str_docs": { url: "/trace-api/str_doc/list_str_doc" },
    "/model_docs/md_014": { url: "/trace-api/model_doc/list_model_doc", query: { doc_type: "md_014" } },
    "/data_stats": { url: "/trace-api/data_doc/list_data_doc", query: { doc_type_prefix: "dd_015" } },
    "/qa_docs/inspect_record": { url: "/trace-api/qa_doc/list_qa_doc", query: { kind: "inspect_record" } },
    "/qa_docs/output_review": { url: "/trace-api/qa_doc/list_qa_doc", query: { kind: "output_review" } },
    "/release_notes": { url: "/trace-api/release_note/list_release_note" },
    "/qa_docs/change_close": { url: "/trace-api/qa_doc/list_qa_doc", query: { kind: "change_close" } },
    "/qa_docs/change_request": { url: "/trace-api/qa_doc/list_qa_doc", query: { kind: "change_request" } },
};

export default () => {
    const navigate = useNavigate();
    const user = useSelector((state: Root) => state.user);
    const perms = new Set<string>(user?.role_perms || []);
    const stages = STAGES
        .map((stage) => ({
            ...stage,
            items: keep(stage.items, perms),
        }))
        .filter((stage) => stage.items.length > 0);
    const [counts, setCounts] = useState<Record<string, number>>({});
    const permKey = (user?.role_perms || []).join(",");

    useEffect(() => {
        const visible = STAGES.flatMap((stage) => stage.items).filter((item) => perms.has(item.perm) && STAT[item.path]);
        let alive = true;
        Promise.all(visible.map(async (item) => {
            const spec = STAT[item.path];
            const res: any = await httpGet(spec.url, { ...PAGE, ...(spec.query || {}) }).catch(() => null);
            const total = res && res.code === C_OK ? Number(res.data?.total || 0) : 0;
            return [item.path, total] as const;
        })).then((pairs) => {
            if (!alive) return;
            const next: Record<string, number> = {};
            pairs.forEach(([path, total]) => { next[path] = total; });
            setCounts(next);
        });
        return () => { alive = false; };
    }, [permKey]);

    const itemStyle: CSSProperties = {
        border: "1px solid #bfdbfe",
        background: "#ffffff",
        cursor: "pointer",
        fontSize: 13,
        color: "#1e3a8a",
        letterSpacing: 0,
        padding: "6px 10px",
        borderRadius: 999,
    };

    return (
        <div style={{
            boxSizing: "border-box",
            minHeight: "100%",
            height: "calc(100vh - 64px)",
            padding: "32px 40px 28px",
            background: "linear-gradient(135deg, #eff6ff 0%, #dbeafe 55%, #bfdbfe 100%)",
            display: "flex",
            flexDirection: "column",
            color: "#1e3a8a",
            overflow: "hidden",
        }}>
            <style>{`
                .qm-link { transition: border-color .2s, box-shadow .2s, color .2s; }
                .qm-link:hover { color: #1e3a8a; border-color: #3b82f6; background: #eff6ff; box-shadow: 0 0 14px rgba(59, 130, 246, 0.28); }
                .qm-stage { animation: qm-rise .8s ease both; }
                .qm-axis-flow {
                    position: absolute; inset: 0;
                    background: linear-gradient(90deg, transparent, rgba(59,130,246,.2), #3b82f6, #eff6ff, #3b82f6, rgba(59,130,246,.2), transparent);
                    background-size: 35% 100%;
                    background-repeat: no-repeat;
                    animation: qm-flow 2.6s linear infinite;
                }
                .qm-comet {
                    position: absolute; top: -6px; width: 14px; height: 14px; margin-left: -7px; border-radius: 50%;
                    background: #3b82f6;
                    box-shadow: 0 0 8px #fff, 0 0 16px #3b82f6, 0 0 28px #93c5fd;
                    animation: qm-run 6.5s linear infinite;
                }
                .qm-ring {
                    position: absolute; inset: -9px; border-radius: 50%;
                    border: 1px solid #3b82f6;
                    animation: qm-pulse 2.2s ease-out infinite;
                }
                .qm-risk-flow {
                    position: absolute; left: 0; right: 0; top: 0; height: 2px; overflow: hidden;
                }
                .qm-risk-flow i {
                    position: absolute; top: 0; height: 2px; width: 28%;
                    background: linear-gradient(90deg, transparent, #93c5fd, #3b82f6, transparent);
                    animation: qm-risk 4.8s linear infinite;
                }
                @keyframes qm-flow { from { background-position: -40% 0; } to { background-position: 140% 0; } }
                @keyframes qm-run { from { left: 0; } to { left: 100%; } }
                @keyframes qm-pulse { from { transform: scale(.55); opacity: .9; } to { transform: scale(1.9); opacity: 0; } }
                @keyframes qm-rise { from { opacity: 0; transform: translateY(18px); } to { opacity: 1; transform: none; } }
                @keyframes qm-risk { from { left: -30%; } to { left: 110%; } }
                @media (prefers-reduced-motion: reduce) {
                    .qm-stage, .qm-axis-flow, .qm-comet, .qm-ring, .qm-risk-flow i { animation: none; }
                }
            `}</style>
            {stages.length ? (
                <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, paddingTop: 36 }}>
                    <div style={{ position: "relative", display: "flex", alignItems: "flex-start", flex: 1 }}>
                        <div style={{ position: "absolute", left: "6%", right: "6%", top: 46, height: 2 }}>
                            <div style={{ position: "absolute", inset: 0, background: "#93c5fd", overflow: "hidden" }}>
                                <div className="qm-axis-flow" />
                            </div>
                            <div className="qm-comet" />
                        </div>
                        {stages.map((stage, index) => (
                            <div key={stage.no} className="qm-stage" style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", position: "relative", zIndex: 1, padding: "0 8px", animationDelay: `${index * 0.12}s` }}>
                                <div style={{ fontSize: 12, letterSpacing: 2, color: "#60a5fa", height: 18 }}>{stage.no}</div>
                                <div style={{ position: "relative", width: 16, height: 16, marginTop: 21 }}>
                                    <span className="qm-ring" style={{ animationDelay: `${index * 0.35}s` }} />
                                    <span style={{ position: "absolute", inset: 0, borderRadius: "50%", background: "#3b82f6", boxShadow: "0 0 10px #93c5fd" }} />
                                </div>
                                <div style={{ marginTop: 22, fontSize: 18, fontWeight: 600, letterSpacing: 1 }}>{stage.title}</div>
                                <div style={{ marginTop: 16, display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 16 }}>
                                    {stage.items.map((item) => (
                                        <button key={item.path} className="qm-link" type="button" onClick={() => navigate(item.path)} style={{ ...itemStyle, display: "flex", flexDirection: "column", alignItems: "center", gap: 4, borderRadius: 12, minWidth: 72 }}>
                                            <span style={{ fontFamily: '"Times New Roman", Times, serif', fontSize: 26, fontWeight: 700, lineHeight: 1, color: "#1d4ed8" }}>{counts[item.path] ?? "–"}</span>
                                            <span>{item.name}</span>
                                        </button>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            ) : (
                <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "#1e3a8a" }}>当前账号没有可进入的质量管理事项</div>
            )}
        </div>
    );
};
