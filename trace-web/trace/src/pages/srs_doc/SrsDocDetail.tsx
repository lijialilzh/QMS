import "./SrsDocDetail.less";
import { Form, Input, Button, message, Modal, Space, Table, Spin } from "antd";
import { ArrowLeftOutlined, EditOutlined, DownloadOutlined, FileAddOutlined, PlusOutlined } from "@ant-design/icons";
import { useEffect, useMemo, useRef } from "react";
import { useNavigate, useParams, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { renderOneLineWithTooltip, useData } from "@/common";
import ProductVersionSelect from "@/common/ProductVersionSelect";
import standardNodes from "./data/standard_nodes.json";
import * as Api from "@/api/ApiSrsDoc";
import * as ApiProduct from "@/api/ApiProduct";
import * as ApiProdRcm from "@/api/ApiProdRcm";
import * as ApiSrsReq from "@/api/ApiSrsReq";
import * as ApiSrsReqd from "@/api/ApiSrsReqd";
import * as ApiSrsType from "@/api/ApiSrsType";
import * as ApiMember from "@/api/ApiProjectMember";
import * as ApiTimeline from "@/api/ApiProjectTimeline";
import * as ApiPersonSign from "@/api/ApiPersonSign";
import * as ApiRuntime from "@/api/ApiProdRuntimeEnv";
import { ensureRevisionObjectRows } from "@/pages/doc_fill/syncDocVersion";
import TreeStructure, {
    TreeNode,
    syncTreeWithOtherReqState,
    remapProductBoundDocImages,
    validateStandardSrsCodeUnique,
    validateStandardSrsRowContentRaw,
    validateStandardSrsDataRows,
    validateStandardSrsHierarchyDuplicates,
    validateChangeReqDataRows,
    applyEffectiveSrsPreviewRows,
    ensureMissingOtherReqChapters,
    displayedOtherReqLocation,
    validateOtherReqTableRows,
} from "./components/TreeStructure";
import EditableTableGenerator, { TableDataWithHeaders } from "./components/EditableTableGenerator";

const SRS_COVER_DATE_KEYWORDS = ["需求规格说明", "需求规格"];

const DEFAULT_SRS_OTHER_REQS = [
    { code: "SRS-RCN300-001", module: "数据库要求", location: "2.5、2.6" },
    { code: "SRS-RCN300-002", module: "性能要求", location: "2.7" },
    { code: "SRS-RCN300-003", module: "基本要求", location: "3" },
    { code: "SRS-RCN300-004", module: "图像接收", location: "4" },
    { code: "SRS-RCN300-005", module: "图像存储", location: "5" },
    { code: "SRS-RCN300-006", module: "图像处理", location: "6" },
    { code: "SRS-RCN300-007", module: "图像显示", location: "7" },
    { code: "SRS-RCN300-008", module: "文档需求", location: "9" },
    { code: "SRS-RCN300-009", module: "法规符合需求", location: "1.4" },
    { code: "SRS-RCN300-010", module: "外部连接", location: "8" },
];

const buildDefaultSrsOtherReqData = () => DEFAULT_SRS_OTHER_REQS.map((row, index) => ({
    key: `other_default_${index}`,
    srs_code: row.code,
    module: row.module,
    location: row.location,
    type_code: "2",
}));

const SRS_APPROVAL_HEADERS = [
    { code: "label1", name: "" },
    { code: "value1", name: "" },
    { code: "label2", name: "" },
    { code: "value2", name: "" },
];

const getSrsTableText = (node: TreeNode) => {
    const table = node.table;
    if (!table?.rows?.length) return "";
    const headerTxt = (table.headers || []).map((h) => h.name || "").join(" ");
    const rowTxt = (table.rows || []).map((row) => Object.values(row || {}).join(" ")).join(" ");
    return `${headerTxt} ${rowTxt}`;
};

const isSrsApprovalTableNode = (node: TreeNode) => {
    const txt = getSrsTableText(node);
    return ["编制科室", "编制部门", "文件版本", "编制人", "审核人", "批准人", "生效日期"].filter((k) => txt.includes(k)).length >= 5;
};

const isSrsChangeLogTableNode = (node: TreeNode) => {
    const txt = getSrsTableText(node);
    return ["修改日期", "版本号", "修订说明", "修订人", "批准人"].every((k) => txt.includes(k));
};

const SRS_RUNTIME_TABLE_ORDER = ["srv_hw", "srv_sw", "cli", "net"];
const SRS_RUNTIME_CHILD_KEYS: Array<[string, string[]]> = [
    ["srv_hw", ["表1", "服务器硬件"]],
    ["srv_sw", ["表2", "服务器软件"]],
    ["net", ["表4", "网络"]],
    ["cli", ["表3", "用户端配置", "用户端"]],
];

const isSrsImportTableTitle = (title?: string) => /^导入表格\d*$/.test(String(title || "").trim());

const matchSrsRuntimeChildKey = (title?: string) => {
    const text = String(title || "");
    const plain = text.replace(/^\s*\d+(?:\.\d+)*[\.、\s]*/, "").trim();
    for (const [key, words] of SRS_RUNTIME_CHILD_KEYS) {
        for (const word of words) {
            if (!text.includes(word) && !plain.includes(word)) continue;
            if (key === "cli" && word === "用户端" && (text.includes("网络") || plain.includes("网络") || text.includes("表4") || plain.includes("表4"))) {
                continue;
            }
            return key;
        }
    }
    return "";
};

const runtimeCellsToSrsTable = (cells: any[][], title: string) => {
    const grid = (cells || []).filter((row) => Array.isArray(row)).map((row) => row.map((cell) => String(cell ?? "")));
    if (!grid.length) return null;
    const colCount = Math.max(...grid.map((row) => row.length));
    const padded = grid.map((row) => row.concat(Array(Math.max(0, colCount - row.length)).fill("")));
    const headers = padded[0].map((name, index) => ({ code: `col_${index + 1}`, name: name || `列${index + 1}` }));
    const rows = padded.slice(1).map((body) => {
        const row: Record<string, string> = {};
        body.forEach((value, index) => { row[`col_${index + 1}`] = value; });
        return row;
    });
    const cellObjs = padded.map((row) => row.map((value) => ({ value, row_span: 1, col_span: 1, h_align: "left", v_align: "top" })));
    return { name: title || "", show_header: 1, headers, rows, cells: cellObjs };
};

const srsRuntimeHasImportTable = (node: TreeNode): boolean => {
    const children = node.children || [];
    if (children.some((child) => isSrsImportTableTitle(child.title))) return true;
    return children.some((child) => srsRuntimeHasImportTable(child));
};

const writeSrsRuntimeTable = (node: TreeNode, table: any): TreeNode => {
    const children = node.children || [];
    const direct = children.findIndex((child) => isSrsImportTableTitle(child.title));
    if (direct >= 0) {
        const nextChildren = children.slice();
        nextChildren[direct] = { ...children[direct], table };
        return { ...node, children: nextChildren };
    }
    const nested = children.findIndex((child) => srsRuntimeHasImportTable(child));
    if (nested >= 0) {
        const nextChildren = children.slice();
        nextChildren[nested] = writeSrsRuntimeTable(children[nested], table);
        return { ...node, children: nextChildren };
    }
    return { ...node, table };
};

const applyRuntimePayloadToSrsTree = (nodes: TreeNode[], payload: any): TreeNode[] => {
    if (!payload || !nodes?.length) return nodes;
    const arch = String(payload.arch || "");
    const list = (payload.tables || []).filter((item: any) => item && typeof item === "object");
    const byKey = new Map<string, any>();
    list.forEach((item: any) => { if (item.key) byKey.set(item.key, item); });
    const keyed = SRS_RUNTIME_TABLE_ORDER.map((key) => byKey.get(key)).filter(Boolean);
    const ordered = keyed.length < 4 ? list.slice(0, 4) : keyed;
    let replaced = false;
    const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
        if (replaced) return node;
        const title = String(node.title || "");
        const heading = title.trim().match(/^\s*(\d+(?:\.\d+)*)/)?.[1] || "";
        const plain = title.replace(/^\s*\d+(?:\.\d+)*[\.、\s]*/, "").trim();
        if (heading !== "2.4" && plain !== "运行环境") {
            const children = walk(node.children || []);
            return children === node.children ? node : { ...node, children };
        }
        replaced = true;
        const children = node.children || [];
        const matched: Array<{ child: TreeNode; item: any }> = [];
        children.forEach((child) => {
            if (isSrsImportTableTitle(child.title)) return;
            const key = matchSrsRuntimeChildKey(child.title);
            const item = key ? byKey.get(key) : null;
            if (item?.cells?.length) matched.push({ child, item });
        });
        const text = arch || node.text;
        if (matched.length) {
            const nextChildren = children
                .filter((child) => !isSrsImportTableTitle(child.title))
                .map((child) => {
                    const hit = matched.find((item) => item.child === child);
                    if (!hit) return child;
                    const table = runtimeCellsToSrsTable(hit.item.cells, hit.item.title || "");
                    return table ? writeSrsRuntimeTable(child, table) : child;
                });
            return { ...node, text, table: undefined, children: nextChildren };
        }
        const built = ordered
            .map((item: any) => ({ title: item.title || "", table: runtimeCellsToSrsTable(item.cells, item.title || "") }))
            .filter((item) => item.table);
        if (!built.length) return { ...node, text };
        const [first, ...rest] = built;
        return {
            ...node,
            text,
            table: {
                ...first.table,
                name: first.title || first.table.name,
                extra_tables: rest.map((item) => ({ title: item.title, table: item.table })),
            },
            children: children.filter((child) => !isSrsImportTableTitle(child.title)),
        };
    });
    return walk(nodes);
};

const applyRuntimeEnvToSrsTree = async (nodes: TreeNode[], productId?: number): Promise<TreeNode[]> => {
    if (!productId || !nodes?.length) return nodes;
    try {
        const res: any = await ApiRuntime.get_prod_runtime_env({ prod_id: productId });
        if (res?.code !== ApiRuntime.C_OK || !res.data) return nodes;
        return applyRuntimePayloadToSrsTree(nodes, res.data);
    } catch (error) {
        console.error("加载产品运行环境失败:", error);
        return nodes;
    }
};

const normalizeSrsApprovalRows = (node: TreeNode) => {
    const headers = node.table?.headers || [];
    const rows = node.table?.rows || [];
    const first = rows[0] || {};
    if (headers.some((header: any) => header.code === "label1")) {
        return rows;
    }
    const getVal = (code: string) => (first as any)[code] || "";
    return [
        { label1: "编制部门", value1: getVal("dept"), label2: "文件版本", value2: getVal("version") },
        { label1: "编制人", value1: getVal("author"), label2: "日期", value2: "" },
        { label1: "审核人", value1: getVal("reviewer"), label2: "日期", value2: "" },
        { label1: "批准人", value1: getVal("approver"), label2: "日期", value2: "" },
        { label1: "生效日期", value1: getVal("effective_date"), label2: "", value2: "" },
    ];
};

const parseTimelineYear = (value: any): number => {
    const text = String(value ?? "").trim();
    const matched = text.match(/20\d{2}/);
    if (matched) return parseInt(matched[0], 10);
    const n = parseInt(text.replace(/[^\d]/g, ""), 10);
    return n >= 2000 && n <= 2100 ? n : 0;
};

const fillTimelineDateYears = (rows: any[]): Array<{ row: any; year: number }> => {
    const sorted = [...(rows || [])].sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
    let defaultYear = new Date().getFullYear();
    sorted.forEach((r) => {
        const y = parseTimelineYear(r.year) || parseTimelineYear(r.milestone_text);
        if (y) defaultYear = y;
    });
    let lastYear = 0;
    const dated: Array<{ row: any; year: number }> = [];
    sorted.forEach((r) => {
        const rowType = r.row_type || "date";
        if (rowType === "year") {
            const y = parseTimelineYear(r.milestone_text) || parseTimelineYear(r.year);
            if (y) lastYear = y;
            return;
        }
        if (rowType !== "date") return;
        const explicit = parseTimelineYear(r.year);
        if (explicit) lastYear = explicit;
        dated.push({ row: r, year: explicit || lastYear || defaultYear });
    });
    return dated;
};

const srsDocVersionToken = (version: string) => {
    const matched = String(version || "").trim().toUpperCase().match(/^A(\d+)$/);
    if (!matched) return "";
    return `A${parseInt(matched[1], 10)}`;
};

const srsTimelineTextVersion = (text: string) => {
    const matched = String(text || "").toUpperCase().match(/(?:^|[^A-Z0-9])A(\d+)(?!\d)/);
    if (!matched) return "";
    return `A${parseInt(matched[1], 10)}`;
};

const computeSrsCoverDate = (rows: any[], version?: string): string => {
    const num = (v: any) => parseInt(String(v ?? "").replace(/[^\d]/g, ""), 10) || 0;
    const token = srsDocVersionToken(version || "");
    const cellTexts = (r: any) => Object.values(r.cells || {}).map((v: any) => String(v || ""));
    const namedTexts = (r: any) => cellTexts(r).filter((text) => {
        if (!SRS_COVER_DATE_KEYWORDS.some((k) => text.includes(k))) return false;
        if (!token) return true;
        const found = srsTimelineTextVersion(text);
        if (token === "A0") return found === "" || found === "A0";
        return found === token;
    });
    const matchRow = (r: any, needReview: boolean) => {
        if (!num(r.month)) return false;
        const named = namedTexts(r);
        if (!named.length) return false;
        if (!needReview) return true;
        return named.some((text) => text.includes("评审"));
    };
    const dated = fillTimelineDateYears(rows).filter(({ row }) => (row.row_type || "date") === "date" && num(row.month));
    const dateKey = ({ row, year }: { row: any; year: number }) => year * 10000 + num(row.month) * 100 + (num(row.day) || 0);
    const pool = dated.filter(({ row }) => matchRow(row, true));
    const candidates = pool.length ? pool : dated.filter(({ row }) => matchRow(row, false));
    if (!candidates.length) return "";
    const best = candidates.reduce((a, b) => (dateKey(b) > dateKey(a) ? b : a));
    return `${best.year}.${String(num(best.row.month)).padStart(2, "0")}.${String(num(best.row.day) || 1).padStart(2, "0")}`;
};

const SRS_REVIEW_ROLE_KWS: Record<string, string[]> = {
    产品经理: ["产品经理"],
    研发总监: ["研发负责人", "研发总监"],
    产品部经理: ["产品负责人", "产品部经理", "产品总监"],
    开发负责人: ["开发负责人", "TPM"],
    QA: ["QA", "质量"],
    RA: ["RA", "法规"],
    临床人员: ["临床"],
};

const isSrsSignImg = (value: any) => String(value || "").startsWith("data:image");

const applySrsReviewPersonAutofill = (
    nodes: TreeNode[],
    info: {
        coverDate: string;
        resolveName: (role: string) => string;
        resolveSign: (name: string) => string;
        approverName: string;
        approverSign: string;
    },
): { nodes: TreeNode[]; changed: boolean } => {
    let changed = false;
    const fillPerson = (row: any, nameKey: string, signKey: string, role: string) => {
        const name = info.resolveName(role);
        const sign = name ? info.resolveSign(name) : "";
        const nameVal = String(row[nameKey] || "");
        const signVal = String(row[signKey] || "");
        if (isSrsSignImg(nameVal)) {
            if (!signVal.trim()) {
                row[signKey] = nameVal;
            }
            row[nameKey] = name || "";
            if (name) row[signKey] = sign || "";
            changed = true;
        } else if (name && nameVal.trim() !== name) {
            row[nameKey] = name;
            row[signKey] = sign || "";
            changed = true;
        }
        if (sign && !String(row[signKey] || "").trim()) {
            row[signKey] = sign;
            changed = true;
        }
    };
    const fillTable = (table: any) => {
        if (!table?.rows?.length) return table;
        const headerTxt = (table.headers || []).map((h: any) => h?.name || "").join(" ");
        const rowTxt = (table.rows || []).map((row: any) => Object.values(row || {}).join(" ")).join(" ");
        if (!/人员角色|参评人员签字|批准人员签字/.test(`${headerTxt} ${rowTxt}`)) return table;
        const rows = (table.rows || []).map((r: any) => ({ ...r }));
        rows.forEach((row: any) => {
            const r1 = String(row.role1 || "").trim();
            if (r1.startsWith("评审时间")) {
                if (info.coverDate) {
                    const next = `评审时间：${info.coverDate}`;
                    if (r1 !== next) {
                        row.role1 = next;
                        changed = true;
                    }
                }
                return;
            }
            if (r1.startsWith("批准人员签字")) {
                const approverVal = info.approverSign || info.approverName;
                if (approverVal && !String(row.name1 || "").trim()) {
                    row.name1 = approverVal;
                    changed = true;
                }
                if (info.coverDate && !String(row.sign1 || "").trim()) {
                    row.sign1 = info.coverDate;
                    changed = true;
                }
                return;
            }
            if (!r1 || r1.startsWith("参评人员") || r1 === "人员角色" || r1.startsWith("其他")) return;
            fillPerson(row, "name1", "sign1", r1);
            const r2 = String(row.role2 || "").trim();
            if (r2 && r2 !== "人员角色") {
                fillPerson(row, "name2", "sign2", r2);
            }
        });
        return { ...table, rows };
    };
    const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
        const children = walk((node.children || []) as TreeNode[]);
        let table: any = node.table;
        if (table) {
            table = fillTable({ ...table });
            if (Array.isArray(table.extra_tables)) {
                table = {
                    ...table,
                    extra_tables: table.extra_tables.map((ex: any) => ({
                        ...ex,
                        table: ex?.table ? fillTable({ ...ex.table }) : ex?.table,
                    })),
                };
            }
        }
        return { ...node, table, children };
    });
    return { nodes: walk(nodes), changed };
};

type CoverRevisionAutofillInfo = {
    coverDate: string;
    version: string;
    resolveSigner: (label: string) => string;
    reviser: string;
    approver: string;
    revisionDate?: (version: string) => string;
};

const applyCoverRevisionAutofill = (nodes: TreeNode[], info: CoverRevisionAutofillInfo): { nodes: TreeNode[]; changed: boolean } => {
    let changed = false;
    const setIf = (row: Record<string, string>, key: string, val: string) => {
        if (val && !String(row[key] ?? "").trim()) {
            row[key] = val;
            changed = true;
        }
    };
    const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
        const children = walk((node.children || []) as TreeNode[]);
        let nextNode: TreeNode = { ...node, children };
        if (nextNode.table && isSrsApprovalTableNode(nextNode)) {
            const rows = normalizeSrsApprovalRows(nextNode).map((r: any) => ({ ...r }));
            if (rows.length) {
                if (info.version && String(rows[0].value2 ?? "") !== info.version) {
                    rows[0].value2 = info.version;
                    changed = true;
                }
                setIf(rows[0], "value1", "产品部");
            }
            (["编制人", "审核人", "批准人"] as const).forEach((label, idx) => {
                const row = rows[idx + 1];
                if (!row) return;
                const sig = info.resolveSigner(label);
                // 打开时覆盖签署人：编制人=产品经理，审核人/批准人=产品负责人
                if (sig && String(row.value1 ?? "") !== sig) {
                    row.value1 = sig;
                    changed = true;
                }
                setIf(row, "value2", info.coverDate);
            });
            if (rows[4]) {
                setIf(rows[4], "value1", info.coverDate);
            }
            nextNode = { ...nextNode, table: { ...nextNode.table!, headers: SRS_APPROVAL_HEADERS, rows } };
        } else if (nextNode.table && isSrsChangeLogTableNode(nextNode)) {
            const rows = [...(nextNode.table.rows || [])].map((r: any) => ({ ...r }));
            while (rows.length < 1) rows.push({});
            const revisionRows = ensureRevisionObjectRows(rows, info.version || "");
            if (info.revisionDate) {
                revisionRows.forEach((item: any) => {
                    const ver = srsDocVersionToken(String(item?.version_no || ""));
                    if (!ver) return;
                    const date = info.revisionDate?.(ver) || "";
                    if (String(item.change_date ?? "") !== date) {
                        item.change_date = date;
                        changed = true;
                    }
                });
            }
            const a0 = revisionRows.find((item: any) => srsDocVersionToken(String(item?.version_no || "")) === "A0") || revisionRows[0];
            if (a0) {
                if (!String(a0.change_desc ?? "").trim()) {
                    a0.change_desc = "首次发布";
                    changed = true;
                }
                if (info.reviser && String(a0.changer ?? "") !== info.reviser) {
                    a0.changer = info.reviser;
                    changed = true;
                }
                if (info.approver && String(a0.approver ?? "") !== info.approver) {
                    a0.approver = info.approver;
                    changed = true;
                }
            }
            if (JSON.stringify(revisionRows) !== JSON.stringify(rows)) changed = true;
            nextNode = { ...nextNode, table: { ...nextNode.table, rows: revisionRows } };
        }
        return nextNode;
    });
    return { nodes: walk(nodes), changed };
};

export default () => {
    const { t: ts } = useTranslation();
    const navigate = useNavigate();
    const params = useParams();
    const location = useLocation();
    const isReadOnly = location.pathname.includes("/srs_docs/view/");
    const [editForm] = Form.useForm();
    const treeStructureRef = useRef<TreeNode[]>([]);
    const initialEditTreeRef = useRef<TreeNode[]>([]);
    const srsTableRefreshAtRef = useRef(0);
    const [data, dispatch] = useData({
        loading: false,
        isEdit: false,
        products: [],
        versions: [],
        changeDescription: "",
        showChangeDescModal: false,
        tempChangeDescription: "",
        exporting: false,
        saving: false,
        docNId: 0, // 文档级别的 n_id
        treeStructure: [],
        rcmOptions: [] as Array<{ value: number; label: string; description?: string }>,
        // SRS表相关（改为弹框展示）
        srsTableExpanded: false, // SRS表是否展开（保留，弹框打开时用）
        srsTableData: [], // SRS表数据
        srsOtherReqData: [], // 其他需求列表（type_code=2）
        srsChangeTables: [] as Array<{ id: number | string; title: string; type_code?: string; data: any[] }>, // 变更表(type_code!=1/2)
        srsTableLoading: false, // SRS表加载状态
        showChangeReqEditModal: false,
        changeReqEditInitialData: undefined as TableDataWithHeaders | undefined,
        changeReqEditTarget: undefined as { id: number | string; title: string; type_code?: string; data: any[] } | undefined,
        savingChangeReq: false,
        showAddChangeTableModal: false,
        newChangeTableName: "",
        showSrsTableModal: false, // SRS表弹框
        // 需求列表相关（改为弹框展示）
        reqListExpanded: false,
        reqListData: [], // 需求列表数据
        reqListLoading: false,
        showReqListModal: false, // 需求列表弹框
        docProductId: undefined as number | undefined,
        docVersion: "" as string,
        treeRefreshKey: 0,
    });

    const normalizeReqText = (value: any): string => {
        const txt = String(value ?? "").trim();
        if (!txt) return "";
        const invalid = new Set(["/", "\\", "／", "＼", "-", "--", "_", "无", "N/A", "n/a", "NA", "na", "null", "NULL", "None", "none"]);
        return invalid.has(txt) ? "" : txt;
    };
    const REQ_DETAIL_KEY_FIELD = "__req_detail_key";
    const normalizeCellText = (value: any): string => String(value || "")
        .replace(/[\s↩\r\n\t]+/g, "")
        .replace(/[：:，,。.;；、]/g, "")
        .toLowerCase();
    const isReqCodeHeaderText = (text: string): boolean => (
        text.includes("需求编号") || text.includes("需求列表") || text.includes("srscode") || text === "code"
    );
    const normalizeReqDetailKey = (value: any): string => String(value || "").trim();
    const getRowReqDetailKey = (row: any): string => normalizeReqDetailKey(row?.[REQ_DETAIL_KEY_FIELD] || row?.req_detail_key);
    const parseSrsReqCodeOrder = (code?: string) => {
        const matched = String(code || "").replace(/\s+/g, "").toUpperCase().match(/^SRS-([A-Z]+?)(\d+)-(\d+)$/);
        return matched
            ? { prefix: matched[1], group: parseInt(matched[2], 10), index: parseInt(matched[3], 10) }
            : null;
    };
    const compareSrsReqCodes = (left?: string, right?: string) => {
        const leftOrder = parseSrsReqCodeOrder(left);
        const rightOrder = parseSrsReqCodeOrder(right);
        if (leftOrder && rightOrder) {
            if (leftOrder.group !== rightOrder.group) return leftOrder.group - rightOrder.group;
            return leftOrder.index - rightOrder.index;
        }
        const leftText = String(left || "").replace(/\s+/g, "").toUpperCase();
        const rightText = String(right || "").replace(/\s+/g, "").toUpperCase();
        if (!leftText && !rightText) return 0;
        if (!leftText) return 1;
        if (!rightText) return -1;
        return leftText.localeCompare(rightText);
    };
    const sortSrsReqRowsByCode = (rows: any[] = []) => (
        [...(rows || [])].sort((left, right) =>
            compareSrsReqCodes(left?.srs_code || left?.code, right?.srs_code || right?.code)
        )
    );
    const getTableReqDetailKey = (table?: any): string => {
        const directKey = normalizeReqDetailKey(table?.req_detail_key);
        if (directKey) return directKey;
        for (const row of table?.rows || []) {
            const rowKey = getRowReqDetailKey(row);
            if (rowKey) return rowKey;
        }
        return "";
    };
    const isFunctionalKvTable = (table?: any): boolean => {
        if (!table || !Array.isArray(table.headers) || !Array.isArray(table.rows)) return false;
        if (table.headers.length !== 2 || table.rows.length < 3) return false;
        const fieldLabels = new Set(["需求编号", "需求名称", "需求概述", "需求描述", "主参加者", "前置条件", "触发器", "工作流", "事件流", "后置条件", "异常情况", "约束"]);
        const leftCode = table.headers[0]?.code;
        const getLeftText = (row: any) => {
            if (!row) return "";
            if (leftCode && row[leftCode] != null && String(row[leftCode]).trim() !== "") return String(row[leftCode]);
            if (row.field != null && String(row.field).trim() !== "") return String(row.field);
            if (row.attr != null && String(row.attr).trim() !== "") return String(row.attr);
            return "";
        };
        const fieldHits = (table.rows || [])
            .map((row: any) => normalizeCellText(getLeftText(row)))
            .filter((txt: string) => fieldLabels.has(txt)).length;
        const h1 = normalizeCellText(table.headers[0]?.name);
        const h2 = normalizeCellText(table.headers[1]?.name);
        if (fieldHits >= 3) return true;
        if (fieldLabels.has(h1) && !!h2) return true;
        if (h1.includes("字段") && h2.includes("内容") && fieldHits >= 2) return true;
        return false;
    };
    const extractSrsCodeFromTable = (table?: any): string => {
        const values = [
            ...(table?.headers || []).map((header: any) => header?.name),
            ...(table?.rows || []).flatMap((row: any) => Object.values(row || {})),
        ];
        for (const value of values) {
            const matched = String(value || "").match(/SRS\s*-\s*[A-Z]+\s*\d+\s*-\s*\d+/i);
            if (matched?.[0]) return normalizeSrsCodeForSync(matched[0]);
        }
        return "";
    };
    const extractSrsCodeFromTableRow = (row?: any): string => {
        for (const value of Object.values(row || {})) {
            const matched = String(value || "").match(/SRS\s*-\s*[A-Z]+\s*\d+\s*-\s*\d+/i);
            if (matched?.[0]) return normalizeSrsCodeForSync(matched[0]);
        }
        return "";
    };

    const buildStandardNodesWithIds = (): TreeNode[] => {
        const addIdsToNodes = (nodes: any[]): TreeNode[] => {
            return nodes.map((node) => ({
                ...node,
                id: `node_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                children: node.children ? addIdsToNodes(node.children) : [],
            }));
        };
        return addIdsToNodes(standardNodes as any[]);
    };

    const needsStandardTemplate = (nodes: TreeNode[]): boolean => {
        const list = nodes || [];
        if (list.length === 0) return true;
        const hasMainChapter = (items: TreeNode[]): boolean =>
            (items || []).some((node) => {
                const title = String(node.title || "").trim();
                if (/^1[\s.．、]/.test(title) || /介绍/.test(title) || /^2[\s.．、]/.test(title)) {
                    return true;
                }
                return hasMainChapter((node.children || []) as TreeNode[]);
            });
        return !hasMainChapter(list);
    };

    const generateTempNodeId = () => Date.now() + Math.floor(Math.random() * 100000);
    const isReviewAppendixTitle = (title?: string) => {
        const t = String(title || "").replace(/\s+/g, "");
        return t === "评审记录" || t === "附件一评审结论" || t.startsWith("附件一") || t.includes("评审记录");
    };
    const createReviewAppendixNode = (): TreeNode => {
        const check = "☑通过 □存在问题";
        const contentItems: Array<[string, string]> = [
            ["风险、法规标准引用", "是否明确"],
            ["风险、法规标准引用", "是否合理"],
            ["风险、法规标准引用", "是否完整"],
            ["风险、法规标准引用", "是否符合法规"],
            ["风险、法规标准引用", "是否包含风险控制措施"],
            ["需求撰写", "需求设计前是否具备有效的调研"],
            ["需求撰写", "是否包含完整需求编号"],
            ["需求撰写", "是否包含需求背景及意义"],
            ["需求撰写", "需求撰写是否细化"],
            ["需求撰写", "是否具有一致性"],
            ["需求撰写", "任务是否可被具体拆分"],
            ["需求撰写", "是否考虑异常情况"],
            ["需求撰写", "语义是否清晰明确"],
            ["需求撰写", "是否考虑边界情况"],
            ["需求撰写", "是否满足《需求设计和操作规范》"],
        ];
        let prevCat = "";
        const contentRows = contentItems.map(([cat, item]) => {
            const row = { cat: cat === prevCat ? "" : cat, item, result: check };
            prevCat = cat;
            return row;
        });
        contentRows.push({
            cat: "评审结论：\n通过。风险、法规标准引用明确合理，需求撰写内容完整清晰，满足规范要求.",
            item: "",
            result: "",
        });
        return {
            id: generateTempNodeId(),
            doc_id: 0,
            n_id: 0,
            p_id: 0,
            title: "附件一 评审结论",
            ref_type: "review",
            text: "",
            table: {
                name: "评审内容",
                headers: [
                    { code: "cat", name: "评审内容" },
                    { code: "item", name: "评审项" },
                    { code: "result", name: "评审结论" },
                ],
                rows: contentRows,
                extra_tables: [
                    {
                        title: "参评人员签字",
                        table: {
                            headers: [
                                { code: "role1", name: "人员角色" },
                                { code: "name1", name: "姓名" },
                                { code: "sign1", name: "签字" },
                                { code: "role2", name: "人员角色" },
                                { code: "name2", name: "姓名" },
                                { code: "sign2", name: "签字" },
                            ],
                            rows: [
                                { role1: "参评人员签字", name1: "", sign1: "", role2: "", name2: "", sign2: "" },
                                { role1: "评审时间：", name1: "", sign1: "", role2: "", name2: "", sign2: "" },
                                { role1: "人员角色", name1: "姓名", sign1: "签字", role2: "人员角色", name2: "姓名", sign2: "签字" },
                                { role1: "研发总监", name1: "", sign1: "", role2: "产品部经理", name2: "", sign2: "" },
                                { role1: "开发负责人", name1: "", sign1: "", role2: "测试负责人", name2: "", sign2: "" },
                                { role1: "QA", name1: "", sign1: "", role2: "RA", name2: "", sign2: "" },
                                { role1: "临床人员", name1: "", sign1: "", role2: "产品经理", name2: "", sign2: "" },
                                { role1: "其他参会人员", name1: "/", sign1: "", role2: "", name2: "", sign2: "" },
                                { role1: "批准人员签字/日期", name1: "", sign1: "", role2: "", name2: "", sign2: "" },
                            ],
                        },
                    },
                ],
            } as any,
            children: [],
        };
    };
    const ensureReviewAppendix = (roots: TreeNode[]): { nodes: TreeNode[]; changed: boolean } => {
        let hasReview = false;
        const walk = (nodes: TreeNode[]) => {
            (nodes || []).forEach((node) => {
                if (isReviewAppendixTitle(node?.title) || String((node as any)?.ref_type || "") === "review") {
                    hasReview = true;
                }
                walk((node.children || []) as TreeNode[]);
            });
        };
        walk(roots || []);
        if (hasReview) return { nodes: roots || [], changed: false };
        return { nodes: [...(roots || []), createReviewAppendixNode()], changed: true };
    };

    const DOC_REQ_SECTION_TITLES = [
        "在用户说明书中说明",
        "在用户说明书中增加的警示",
        "在用户说明书中增加的注意事项",
    ];
    const normalizeDocReqTitle = (title?: string) => String(title || "")
        .replace(/^(\d+(?:\.\d+)*)\s*/, "")
        .replace(/\s+/g, "")
        .replace(/[：:。.．]+$/, "")
        .trim();
    const extractRcmCodesFromText = (text?: string): string[] => {
        const hits = String(text || "").match(/RCM[\s\-_]*\d{2,4}/gi) || [];
        const codes: string[] = [];
        hits.forEach((hit) => {
            const code = hit.replace(/[\s\-_]/g, "").toUpperCase();
            if (/^RCM\d{2,4}$/.test(code) && !codes.includes(code)) codes.push(code);
        });
        return codes;
    };
    const splitDocReqSections = (text?: string): { intro: string; sections: Record<string, string> } => {
        const sections: Record<string, string[]> = {};
        DOC_REQ_SECTION_TITLES.forEach((title) => { sections[title] = []; });
        const intro: string[] = [];
        let current: string | null = null;
        String(text || "").replace(/\r/g, "").split("\n").forEach((line) => {
            const compact = normalizeDocReqTitle(line);
            const hit = DOC_REQ_SECTION_TITLES.find((title) => normalizeDocReqTitle(title) === compact);
            if (hit) {
                current = hit;
                return;
            }
            if (current) sections[current].push(line);
            else intro.push(line);
        });
        const joined: Record<string, string> = {};
        DOC_REQ_SECTION_TITLES.forEach((title) => {
            joined[title] = sections[title].join("\n").replace(/^\n+|\n+$/g, "");
        });
        return { intro: intro.join("\n").replace(/^\n+|\n+$/g, ""), sections: joined };
    };
    const redistributeDocReqRcms = (roots: TreeNode[]): { nodes: TreeNode[]; changed: boolean } => {
        let changed = false;
        const walk = (nodes: TreeNode[]): TreeNode[] => (nodes || []).map((node) => {
            const children = walk((node.children || []) as TreeNode[]);
            let nextNode: TreeNode = { ...node, children };
            const titleKey = normalizeDocReqTitle(nextNode.title);
            if (titleKey !== "文档需求" && !titleKey.endsWith("文档需求")) {
                return nextNode;
            }
            const split = splitDocReqSections(nextNode.text);
            if (!DOC_REQ_SECTION_TITLES.some((title) => !!split.sections[title])) {
                return nextNode;
            }
            let moved = false;
            const nextChildren = (children || []).map((child) => {
                const childKey = normalizeDocReqTitle(child.title);
                const sectionTitle = DOC_REQ_SECTION_TITLES.find((title) => normalizeDocReqTitle(title) === childKey);
                if (!sectionTitle) return child;
                const sectionText = split.sections[sectionTitle] || "";
                if (!sectionText) return child;
                moved = true;
                split.sections[sectionTitle] = "";
                if (String(child.text || "").trim()) return child;
                const nextCodes = extractRcmCodesFromText(sectionText);
                return {
                    ...child,
                    text: sectionText,
                    rcm_codes: nextCodes,
                };
            });
            if (!moved) {
                return { ...nextNode, children };
            }
            changed = true;
            const leftoverSections = DOC_REQ_SECTION_TITLES
                .filter((title) => !!split.sections[title])
                .map((title) => `${title}：\n${split.sections[title]}`)
                .join("\n");
            const nextText = [split.intro, leftoverSections].filter(Boolean).join("\n");
            return {
                ...nextNode,
                text: nextText,
                children: nextChildren,
                ...(Array.isArray(nextNode.rcm_codes)
                    ? { rcm_codes: extractRcmCodesFromText(nextText) }
                    : {}),
            };
        });
        const nodes = walk(roots || []);
        return { nodes, changed };
    };

    const resolveProductById = async (productId?: number) => {
        if (!productId) return undefined;
        const cached = (data.products as any[]).find((p: any) => p.id === productId);
        if (cached) return cached;
        const res: any = await ApiProduct.list_product({ page_index: 0, page_size: 1000, for_srs: 1 });
        if (res.code !== ApiProduct.C_OK) return undefined;
        const rows = res.data?.rows || [];
        dispatch({ products: rows });
        return rows.find((p: any) => p.id === productId);
    };

    const buildStandardTreeForDoc = (product?: any): TreeNode[] => {
        const scoped = applyProductScopeToTree(buildStandardNodesWithIds(), product).nodes;
        return ensureReviewAppendix(applyProductOverallDescToTree(scoped, product).nodes).nodes;
    };

    const cloneTree = (nodes: TreeNode[]): TreeNode[] => JSON.parse(JSON.stringify(nodes || []));
    const normalizeTemplateTitle = (title?: string) => String(title || "")
        .replace(/^\d+(?:\.\d+)*/, "")
        .replace(/[：:]+$/, "")
        .replace(/\s+/g, "")
        .trim();
    const cloneTemplateBranch = (tplNode: any): TreeNode => {
        const addIds = (items: any[]): TreeNode[] => items.map((node) => ({
            ...node,
            id: `node_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
            children: node.children ? addIds(node.children) : [],
        }));
        return addIds([JSON.parse(JSON.stringify(tplNode))])[0];
    };
    const headingNoFromTitle = (title?: string) => String(title || "").trim().match(/^(\d+(?:\.\d+)*)/)?.[1] || "";
    const ensureStandardTemplateChildren = (nodes: TreeNode[]): { nodes: TreeNode[]; changed: boolean } => {
        const templateNodes = buildStandardNodesWithIds();
        let changed = false;

        const dedupeChildrenByHeading = (children: TreeNode[]): TreeNode[] => {
            const seen = new Set<string>();
            const next: TreeNode[] = [];
            children.forEach((child) => {
                const headingNo = headingNoFromTitle(child.title);
                if (headingNo) {
                    if (seen.has(headingNo)) {
                        changed = true;
                        return;
                    }
                    seen.add(headingNo);
                }
                next.push(child);
            });
            return next;
        };

        const mergeChildrenOrdered = (currentChildren: TreeNode[], templateChildren: TreeNode[]): TreeNode[] => {
            const current = [...(currentChildren || [])];
            const consumed = new Set<number>();
            const output: TreeNode[] = [];

            (templateChildren || []).forEach((tplChild) => {
                const titleKey = normalizeTemplateTitle(tplChild.title);
                const headingNo = headingNoFromTitle(tplChild.title);
                let matchIdx = -1;
                if (titleKey) {
                    matchIdx = current.findIndex((child, idx) => (
                        !consumed.has(idx) && normalizeTemplateTitle(child.title) === titleKey
                    ));
                }
                if (matchIdx < 0 && headingNo) {
                    matchIdx = current.findIndex((child, idx) => (
                        !consumed.has(idx) && headingNoFromTitle(child.title) === headingNo
                    ));
                }
                if (matchIdx < 0 && tplChild.ref_type) {
                    matchIdx = current.findIndex((child, idx) => (
                        !consumed.has(idx) && child.ref_type === tplChild.ref_type
                    ));
                }
                if (matchIdx >= 0) {
                    consumed.add(matchIdx);
                    output.push(mergeNode(current[matchIdx], tplChild));
                } else if (tplChild.ref_type === "srs_reqs") {
                    // 需求区节点承载「新增变更表格」入口；Word 导入的文档没有它，缺失时补回。
                    changed = true;
                    output.push(cloneTemplateBranch(tplChild));
                }
            });

            current.forEach((child, idx) => {
                if (consumed.has(idx)) return;
                output.push(child);
            });
            return dedupeChildrenByHeading(output);
        };

        const isGlossaryTable = (table: any) => {
            const names = (table?.headers || []).map((header: any) => String(header?.name || "").replace(/\s/g, ""));
            return names.some((name: string) => name.includes("术语") || name.includes("缩写"))
                && names.some((name: string) => name.includes("定义"));
        };

        const isEmptyNodeTable = (table: any) => {
            if (!table || (Array.isArray(table) && table.length === 0)) return true;
            if (Array.isArray(table.cells) && table.cells.length > 0) return false;
            if (!Array.isArray(table.headers) || table.headers.length === 0) return true;
            if (!Array.isArray(table.rows) || table.rows.length === 0) return true;
            return false;
        };

        const mergeNode = (current: TreeNode, template: TreeNode): TreeNode => {
            const merged: TreeNode = {
                ...current,
                children: mergeChildrenOrdered(current.children || [], template.children || []),
            };
            const titleKey = normalizeTemplateTitle(current.title || template.title);
            if (/术语/.test(titleKey) && isEmptyNodeTable(current.table) && !isEmptyNodeTable(template.table)) {
                changed = true;
                merged.table = JSON.parse(JSON.stringify(template.table));
            }
            if (/术语/.test(titleKey) && isGlossaryTable(merged.table)) {
                const nextChildren = (merged.children || []).filter((child) => {
                    const childTitle = String(child.title || "").trim();
                    return !(/^导入表格\d*$/.test(childTitle) && isGlossaryTable(child.table));
                });
                if (nextChildren.length !== (merged.children || []).length) {
                    changed = true;
                    merged.children = nextChildren;
                }
            }
            return merged;
        };

        const mergeRoots = (currentItems: TreeNode[], templateItems: TreeNode[]): TreeNode[] => (
            (currentItems || []).map((current) => {
                const matchedTemplate = (templateItems || []).find((tpl) => (
                    normalizeTemplateTitle(tpl.title) === normalizeTemplateTitle(current.title)
                ));
                if (!matchedTemplate) {
                    return {
                        ...current,
                        children: mergeRoots(current.children || [], []),
                    };
                }
                return mergeNode(current, matchedTemplate);
            })
        );

        return { nodes: mergeRoots(nodes || [], templateNodes), changed };
    };

    // 加载产品列表
    useEffect(() => {
        ApiProduct.list_product({ page_index: 0, page_size: 1000, for_srs: 1 }).then((res: any) => {
            if (res.code === ApiProduct.C_OK) {
                dispatch({ products: res.data.rows });
            }
        });
    }, []);

    const productId = Form.useWatch("product_id", editForm);
    const docVersion = Form.useWatch("version", editForm);
    const displayProductId = isReadOnly ? (data.docProductId ?? productId) : productId;
    const displayDocVersion = isReadOnly ? (data.docVersion ?? docVersion) : docVersion;
    const currentProduct = (data.products as any[]).find((p: any) => p.id === displayProductId);
    const displayProductVersion = currentProduct?.full_version ?? "";
    const normalizeScopeTitle = (title?: string) => String(title || "")
        .replace(/^(\d+(?:\.\d+)*\.?)(?:[\s、.．]+|(?=[\u4e00-\u9fffA-Za-z]))/, "")
        .replace(/[：:\s.．]/g, "")
        .trim();
    const repairScopeListLineBreaks = (text?: string): string => (
        String(text || "")
            // 适用范围段落后常见「。4)」粘连，补回换行（如 1.2 范围第 4 项）
            .replace(/。(\s*)(\d+[)）])/g, "。\n$2")
            .replace(/；(\s*)(\d+[)）])/g, "；\n$2")
    );
    const replaceScopeInText = (text: string, scope: string): string => {
        const raw = String(text || "");
        if (!raw.trim() || !scope) return raw;
        const normalized = raw.replace(/\r/g, "");
        const marker = /(适用范围\s*[：:]\s*)/;
        const markerMatch = marker.exec(normalized);
        if (!markerMatch || markerMatch.index < 0) return raw;

        const markerStart = markerMatch.index;
        const markerText = markerMatch[1] || "";
        const valueStart = markerStart + markerText.length;
        const rest = normalized.slice(valueStart);
        const nextItem = rest.match(
            /(^|[\n\s。；;，,])((?:[0-9０-９]+|[a-zA-Z])[)）.．、](?:\s*|(?=[\u4e00-\u9fff])))/m
        );
        const gapBeforeNext = (nextItem && /[\n\r]/.test(String(nextItem[1] || ""))) ? "\n" : "";
        const valueEnd = (nextItem && typeof nextItem.index === "number")
            ? (valueStart + nextItem.index + String(nextItem[1] || "").length)
            : normalized.length;
        const current = normalized.slice(valueStart, valueEnd).trim();
        if (current === scope) return repairScopeListLineBreaks(raw);
        const nextText = `${normalized.slice(0, valueStart)}${scope}${gapBeforeNext}${normalized.slice(valueEnd)}`;
        return repairScopeListLineBreaks(nextText === normalized ? raw : nextText);
    };
    const applyProductScopeToTree = (nodes: TreeNode[], product?: any): { nodes: TreeNode[]; changed: boolean } => {
        if (!Array.isArray(nodes) || !product) return { nodes, changed: false };
        const scope = String(product.scope ?? "").trim();
        let changed = false;
        const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
            const title = normalizeScopeTitle(node.title);
            const children = walk((node.children || []) as TreeNode[]);
            const nextNode = { ...node, children };
            const replacedText = replaceScopeInText(String(nextNode.text || ""), scope);
            if (replacedText !== String(nextNode.text || "")) {
                nextNode.text = replacedText;
                changed = true;
            } else if (/范围/.test(String(node.title || ""))) {
                const repairedText = repairScopeListLineBreaks(String(nextNode.text || ""));
                if (repairedText !== String(nextNode.text || "")) {
                    nextNode.text = repairedText;
                    changed = true;
                }
            } else if ((title === "范围" || title === "适用范围") && !String(nextNode.text || "").trim() && scope) {
                nextNode.text = scope;
                changed = true;
            }
            return nextNode;
        });
        return { nodes: walk(nodes), changed };
    };
    const applyProductOverallDescToTree = (nodes: TreeNode[], product?: any): { nodes: TreeNode[]; changed: boolean } => {
        if (!Array.isArray(nodes) || !product) return { nodes, changed: false };
        const overallDesc = String(product.overall_desc ?? "").trim();
        if (!overallDesc) return { nodes, changed: false };
        let changed = false;
        const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
            const children = walk((node.children || []) as TreeNode[]);
            const nextNode = { ...node, children };
            const title = normalizeScopeTitle(node.title);
            if (title === "软件总体描述" || title === "总体描述") {
                if (String(nextNode.text || "") !== overallDesc) {
                    nextNode.text = overallDesc;
                    changed = true;
                }
            }
            return nextNode;
        });
        return { nodes: walk(nodes), changed };
    };
    const normalizeSrsCodeForSync = (value?: string) => String(value || "").replace(/\s+/g, "").toUpperCase();
    const srsSourceCodeSet = new Set([
        ...(data.srsTableData || []).map((item: any) => normalizeSrsCodeForSync(item?.srs_code || item?.code)),
        ...(data.srsOtherReqData || []).map((item: any) => normalizeSrsCodeForSync(item?.srs_code || item?.code)),
        ...(data.srsChangeTables || []).flatMap((table: any) => (table.data || []).map((item: any) => normalizeSrsCodeForSync(item?.srs_code || item?.code))),
    ].filter(Boolean));
    // useMemo 让 reqListDataForTree 在底层 reqListData / 需求码集合不变时保持同一引用，
    // 避免传给 <TreeStructure> 后让其 useEffect 反复触发 demand 同步、把 7 章节重建。
    const reqListDataForTree = useMemo(() => (
        srsSourceCodeSet.size > 0
            ? (data.reqListData || []).filter((item: any) => srsSourceCodeSet.has(normalizeSrsCodeForSync(item?.code)))
            : (data.reqListData || [])
    ), [data.reqListData, data.srsTableData, data.srsOtherReqData, data.srsChangeTables]);
    const filteredSrsTableData = useMemo(
        () => applyEffectiveSrsPreviewRows(sortSrsReqRowsByCode(data.srsTableData || [])),
        [data.srsTableData],
    );
    const filteredSrsOtherReqData = useMemo(
        () => sortSrsReqRowsByCode(data.srsOtherReqData || []),
        [data.srsOtherReqData],
    );
    const isBaseChangeTypeCode = (typeCode?: string) => ["1", "2", ""].includes(String(typeCode || ""));
    const getChangeTableSortKey = (table: any) => {
        const createTime = table?.create_time ? new Date(table.create_time).getTime() : 0;
        if (Number.isFinite(createTime) && createTime > 0) return createTime;
        return Number(table?.id || 0);
    };
    const sortSrsChangeTables = (tables: any[] = []) => (
        [...(tables || [])]
            .filter((table) => !isBaseChangeTypeCode(table?.type_code))
            .sort((left, right) => getChangeTableSortKey(left) - getChangeTableSortKey(right))
    );
    const filteredSrsChangeTables = useMemo(() => (
        sortSrsChangeTables(data.srsChangeTables || []).map((table: any) => ({
            ...table,
            data: sortSrsReqRowsByCode(table.data || []),
        }))
    ), [data.srsChangeTables]);
    // 传给 <TreeStructure> 的 srsReqPreview 也需要稳定引用，否则它的 useEffect 会把
    // "未变化"的 demand 数据当成"变化了"，每次保存普通表都重建 7 章节。
    const srsReqPreviewForTree = useMemo(() => ({
        main: filteredSrsTableData as any[],
        other: filteredSrsOtherReqData as any[],
        changes: filteredSrsChangeTables as Array<{ id: number | string; title: string; data: any[] }>,
    }), [filteredSrsTableData, filteredSrsOtherReqData, filteredSrsChangeTables]);
    const normalizeTableTitle = (value?: string) => normalizeReqText(value).replace(/\s+/g, "");
    const stripChangeTableTitleHeading = (value?: string) => (
        normalizeReqText(value).replace(/^\d+(?:\.\d+)*(?:[\s、.．]+|(?=[\u4e00-\u9fffA-Za-z]))/, "").trim()
    );
    const matchesChangeTableTitle = (left?: string, right?: string) => {
        const leftKey = normalizeTableTitle(left);
        const rightKey = normalizeTableTitle(right);
        if (!leftKey || !rightKey) return false;
        if (leftKey === rightKey) return true;
        const leftBody = normalizeTableTitle(stripChangeTableTitleHeading(left));
        const rightBody = normalizeTableTitle(stripChangeTableTitleHeading(right));
        return !!leftBody && !!rightBody && leftBody === rightBody;
    };
    const getNodeChangeTableTitle = (node: any) => String(node?.table?.name || node?.title || node?.label || "").trim();
    const getChangeRowsByTitle = (changeRowsByTitle: Map<string, any[]>, tableName: string) => {
        for (const [key, rows] of changeRowsByTitle.entries()) {
            if (matchesChangeTableTitle(tableName, key)) return rows;
        }
        return [];
    };
    const normalizeHeaderText = (value?: string) => String(value || "").replace(/\s+/g, "").toLowerCase();
    const isReqMainTable = (table?: any): boolean => {
        if (!table) return false;
        const fromHeaders = (table.headers || []).map((header: any) => normalizeHeaderText(header?.name));
        const headerTexts = fromHeaders.some((h: string) => isReqCodeHeaderText(h))
            ? fromHeaders
            : (table.cells?.[0] || []).map((cell: any) => normalizeHeaderText(cell?.value));
        return headerTexts.some((h: string) => isReqCodeHeaderText(h)) && headerTexts.some((h: string) => h.includes("功能"));
    };
    const isReqOtherTable = (table?: any): boolean => {
        if (!table?.headers?.length) return false;
        const hs = table.headers.map((header: any) => normalizeHeaderText(header?.name));
        return hs.some((h: string) => isReqCodeHeaderText(h)) && hs.some((h: string) => h.includes("章节"));
    };
    const isRenderableTable = (table?: any): boolean => !!(table?.headers?.length && Array.isArray(table?.rows) && table.rows.length > 0);
    const pickTableColumnCode = (headers: any[] = [], matcher: (text: string) => boolean) => (
        headers.find((header: any) => matcher(normalizeHeaderText(header?.name || header?.code)))?.code || ""
    );
    const collectReqRowsFromTree = (items: TreeNode[] = []) => {
        const mainRows: any[] = [];
        const otherRows: any[] = [];
        let standardMainReqTableCount = 0;
        const walk = (nodes: TreeNode[]) => {
            (nodes || []).forEach((node: any) => {
                const table = node?.table;
                if (isReqMainTable(table)) {
                    const tableLabel = String(table.name || node.title || "");
                    const isChangeTable = /变更/.test(tableLabel);
                    if (!isChangeTable) {
                        standardMainReqTableCount += 1;
                        // Word/模板可能内嵌多份产品需求列表；校验与保存只认第一份，避免 1 行与 58 行误报重复。
                        if (standardMainReqTableCount > 1) {
                            walk(node.children || []);
                            return;
                        }
                    }
                    const headers = table.headers || [];
                    const codeCol = pickTableColumnCode(headers, (text) => isReqCodeHeaderText(text));
                    const moduleCol = pickTableColumnCode(headers, (text) => text.includes("模块"));
                    const functionCol = pickTableColumnCode(headers, (text) => text.includes("功能") && !text.includes("子功能"));
                    const subFunctionCol = pickTableColumnCode(headers, (text) => text.includes("子功能"));
                    const lastValues: Record<string, string> = {};
                    (table.rows || []).forEach((row: any) => {
                        const code = normalizeSrsCodeForSync(row?.[codeCol] || extractSrsCodeFromTableRow(row));
                        const rawModule = normalizeReqText(row?.[moduleCol]);
                        const rawFunction = normalizeReqText(row?.[functionCol]);
                        const rawSubFunction = normalizeReqText(row?.[subFunctionCol]);
                        if (rawModule) {
                            lastValues.module = rawModule;
                            lastValues.function = "";
                            lastValues.sub_function = "";
                        }
                        if (rawFunction) {
                            lastValues.function = rawFunction;
                            lastValues.sub_function = "";
                        }
                        if (rawSubFunction) {
                            lastValues.sub_function = rawSubFunction;
                        }
                        if (code || rawModule || rawFunction || rawSubFunction) {
                            mainRows.push({
                                srs_code: code,
                                module: rawModule || lastValues.module || "",
                                function: rawFunction || lastValues.function || "",
                                sub_function: rawSubFunction || lastValues.sub_function || "",
                                table_name: table.name || node.title || "",
                            });
                        }
                    });
                }
                if (isReqOtherTable(table)) {
                    const headers = table.headers || [];
                    const codeCol = pickTableColumnCode(headers, (text) => isReqCodeHeaderText(text));
                    const moduleCol = pickTableColumnCode(headers, (text) => text.includes("需求模块") || text.includes("模块"));
                    const locationCol = pickTableColumnCode(headers, (text) => text.includes("章节") || text.includes("位置"));
                    (table.rows || []).forEach((row: any) => {
                        const code = normalizeSrsCodeForSync(row?.[codeCol] || extractSrsCodeFromTableRow(row));
                        const module = normalizeReqText(row?.[moduleCol]);
                        const location = normalizeReqText(row?.[locationCol]);
                        if (code || module || location) {
                            otherRows.push({ srs_code: code, module, location });
                        }
                    });
                }
                walk(node.children || []);
            });
        };
        walk(items || []);
        return { mainRows, otherRows, standardMainReqTableCount };
    };
    const countStandardMainReqTablesInTree = (items: TreeNode[] = []) => {
        let count = 0;
        const walk = (nodes: TreeNode[]) => {
            (nodes || []).forEach((node: any) => {
                const table = node?.table;
                if (isReqMainTable(table) && !/变更/.test(String(table?.name || node?.title || ""))) {
                    count += 1;
                }
                walk(node.children || []);
            });
        };
        walk(items || []);
        return count;
    };
    const hasValidTreeContent = (items: TreeNode[] = []): boolean => (items || []).some((node: any) => (
        !!normalizeReqText(node?.title) ||
        !!normalizeReqText(node?.text) ||
        !!node?.img_url ||
        isRenderableTable(node?.table) ||
        hasValidTreeContent(node?.children || [])
    ));
    const getChapterNo = (title?: string): string => String(title || "").trim().match(/^(\d+(?:\.\d+)*)/)?.[1] || "";
    const getReqDisplayName = (row: any): string => (
        normalizeReqText(row?.sub_function) ||
        normalizeReqText(row?.function) ||
        normalizeReqText(row?.module) ||
        normalizeReqText(row?.name) ||
        normalizeReqText(row?.srs_code || row?.code)
    );
    const isAlgorithmReqRow = (row: any): boolean => {
        const text = [row?.module, row?.name, row?.function, row?.sub_function, row?.location]
            .map((item) => normalizeReqText(item))
            .join("");
        return text.includes("算法和数据要求") || text.includes("算法需求");
    };
    const uniqueRowsByCode = (rows: any[]): any[] => {
        const seen = new Set<string>();
        const result: any[] = [];
        (rows || []).forEach((row) => {
            const code = normalizeSrsCodeForSync(row?.srs_code || row?.code);
            if (!code || seen.has(code)) return;
            seen.add(code);
            result.push(row);
        });
        return result;
    };
    const fillMergedMainReqRows = (rows: any[]): any[] => {
        const lastValues: Record<string, string> = {};
        return (rows || []).map((row: any) => {
            const rawModule = normalizeReqText(row?.module);
            const rawFunction = normalizeReqText(row?.function);
            const rawSubFunction = normalizeReqText(row?.sub_function);
            if (rawModule) {
                lastValues.module = rawModule;
                lastValues.function = "";
                lastValues.sub_function = "";
            }
            if (rawFunction) {
                lastValues.function = rawFunction;
                lastValues.sub_function = "";
            }
            if (rawSubFunction) {
                lastValues.sub_function = rawSubFunction;
            }
            return {
                ...row,
                module: rawModule || lastValues.module || "",
                function: rawFunction || lastValues.function || "",
                sub_function: rawSubFunction || "",
            };
        });
    };
    const isImportedTableCarrierTitle = (title?: string) => /^导入表格\d*$/.test(String(title || "").trim());
    const resolveNodeFunctionalKvTable = (node: any) => {
        if (isFunctionalKvTable(node?.table)) return node.table;
        const embedded = (node?.children || []).find((child: any) => (
            isImportedTableCarrierTitle(child?.title) && isFunctionalKvTable(child?.table)
        ));
        return embedded?.table;
    };
    const isFunctionalDetailNode = (node: any) => (
        node?.label === "__auto_req_detail" ||
        isFunctionalKvTable(node?.table) ||
        (node?.children || []).some((child: any) => (
            isImportedTableCarrierTitle(child?.title) && isFunctionalKvTable(child?.table)
        ))
    );
    const collectChapterMatchState = (items: TreeNode[] = []) => {
        const functionalCodes = new Map<string, string>();
        const functionalKeys = new Map<string, string>();
        const functionalCodeKeys = new Map<string, string>();
        const anyCodes = new Map<string, string>();
        const headingByLocation = new Map<string, { title: string; srs_code: string }>();
        const walk = (nodes: TreeNode[]) => {
            (nodes || []).forEach((node: any) => {
                const title = String(node?.title || "");
                const locationNo = getChapterNo(title);
                const kvTable = resolveNodeFunctionalKvTable(node);
                const nodeCode = normalizeSrsCodeForSync(node?.srs_code || "");
                const tableCode = normalizeSrsCodeForSync(kvTable ? extractSrsCodeFromTable(kvTable) : "");
                const code = nodeCode || tableCode;
                const detailKey = normalizeReqDetailKey(
                    node?.req_detail_key || getTableReqDetailKey(kvTable) || getTableReqDetailKey(node?.table),
                );
                if (locationNo) {
                    headingByLocation.set(locationNo, { title, srs_code: nodeCode });
                }
                if (code) {
                    anyCodes.set(code, title);
                }
                if (isFunctionalDetailNode(node)) {
                    if (code) {
                        functionalCodes.set(code, title);
                        if (detailKey) functionalCodeKeys.set(code, detailKey);
                    }
                    if (detailKey) {
                        functionalKeys.set(detailKey, title);
                    }
                }
                walk(node?.children || []);
            });
        };
        walk(items || []);
        return { functionalCodes, functionalKeys, functionalCodeKeys, anyCodes, headingByLocation };
    };
    const validateReqChapterMatches = (standardRows: any[], changeTables: any[], currentTree: TreeNode[]): string => {
        const chapterState = collectChapterMatchState(currentTree);
        const changeRows = (changeTables || []).flatMap((table: any) => (table.data || []).map((row: any) => ({
            ...row,
            table_title: table?.title || "变更需求表",
        })));
        const expectedFunctionalRows = uniqueRowsByCode([
            ...fillMergedMainReqRows(standardRows).map((row: any) => ({ ...row, __source: "标准需求" })),
            ...changeRows.map((row: any) => ({ ...row, __source: row.table_title || "变更需求" })),
        ].filter((row: any) => normalizeSrsCodeForSync(row?.srs_code || row?.code) && !isAlgorithmReqRow(row)));

        for (const row of expectedFunctionalRows) {
            const code = normalizeSrsCodeForSync(row?.srs_code || row?.code);
            const rowKey = getRowReqDetailKey(row) || (row?.id ? `reqd_${row.id}` : "");
            const hasChapter = chapterState.functionalCodes.has(code)
                || (!!rowKey && chapterState.functionalKeys.has(rowKey));
            if (!hasChapter) {
                return `${row.__source || "需求表"} ${code}（${getReqDisplayName(row)}）缺少对应功能描述章节`;
            }
        }

        const expectedFunctionalCodes = new Set(
            expectedFunctionalRows
                .filter((row: any) => !isAlgorithmReqRow(row))
                .map((row: any) => normalizeSrsCodeForSync(row?.srs_code || row?.code))
                .filter(Boolean)
        );
        const expectedFunctionalKeys = new Set(
            expectedFunctionalRows
                .map((row: any) => getRowReqDetailKey(row) || (row?.id ? `reqd_${row.id}` : ""))
                .filter(Boolean)
        );
        for (const code of chapterState.functionalCodes.keys()) {
            if (expectedFunctionalCodes.has(code)) continue;
            const chapterKey = chapterState.functionalCodeKeys.get(code);
            if (chapterKey && expectedFunctionalKeys.has(chapterKey)) continue;
            return `功能描述章节 ${code} 未在标准需求或变更需求表中找到对应行`;
        }
        return "";
    };
    const validateSrsDocRequired = (values: any, currentTree: TreeNode[] = []): string => {
        if (!values?.product_id) return "请选择产品";
        if (!normalizeReqText(values?.version)) return "请输入版本号";

        const derivedFolderName = normalizeReqText(values?.folder_name) || normalizeReqText(extractCoverTitleFromTree(currentTree));
        const derivedFileNo = normalizeReqText(values?.file_no) || normalizeReqText(extractFileNoFromTree(currentTree));
        if (!hasValidTreeContent(currentTree)) return "请先维护目录结构或正文内容";

        if (derivedFolderName !== values?.folder_name || derivedFileNo !== values?.file_no) {
            editForm.setFieldsValue({ folder_name: derivedFolderName, file_no: derivedFileNo });
        }

        const treeReqRows = collectReqRowsFromTree(currentTree);
        const treeMainRows = treeReqRows.mainRows.filter((row: any) => !/变更/.test(String(row?.table_name || "")));
        const embeddedMainTableCount = treeReqRows.standardMainReqTableCount || countStandardMainReqTablesInTree(currentTree);
        const apiMainRows = (data.srsTableData || []) as any[];
        // 树里有多份内嵌产品需求列表时，以 DB 中已保存的那份为准做唯一性校验，避免 Word 重复导入误报。
        const mainRowsSource = (
            embeddedMainTableCount > 1 && apiMainRows.length
                ? apiMainRows
                : (treeMainRows.length ? treeMainRows : apiMainRows)
        );
        const mainRows = fillMergedMainReqRows(mainRowsSource)
            .filter((row: any) => normalizeReqText(row?.srs_code || row?.code) || normalizeReqText(row?.module) || normalizeReqText(row?.function) || normalizeReqText(row?.sub_function));
        if (!mainRows.length) return "产品需求列表至少需要一条标准需求";

        const standardRows = (mainRowsSource || []).filter((row: any) => (
            normalizeReqText(row?.srs_code || row?.code) ||
            normalizeReqText(row?.module) ||
            normalizeReqText(row?.function) ||
            normalizeReqText(row?.sub_function)
        ));
        const standardValidateMsg = validateStandardSrsDataRows(standardRows);
        if (standardValidateMsg) return standardValidateMsg;

        const noCodeIndex = mainRows.findIndex((row: any) => !normalizeSrsCodeForSync(row?.srs_code || row?.code));
        if (noCodeIndex >= 0) return `产品需求列表第 ${noCodeIndex + 1} 行需填写需求编号`;

        const changeTables = (data.srsChangeTables || []) as any[];
        const invalidChangeTitle = changeTables.find((table: any) => !normalizeReqText(table?.title));
        if (invalidChangeTitle) return "变更需求表名称不能为空";
        for (const table of changeTables) {
            const tableLabel = table.title || "变更需求表";
            const rows = (table.data || []).filter((row: any) => (
                normalizeReqText(row?.srs_code || row?.code) ||
                normalizeReqText(row?.module) ||
                normalizeReqText(row?.function) ||
                normalizeReqText(row?.sub_function)
            ));
            const changeValidateMsg = validateChangeReqDataRows(rows, tableLabel);
            if (changeValidateMsg) return changeValidateMsg;
        }
        // 注意：之前这里还会跑 validateReqChapterMatches，把"功能描述章节缺失"作为致命错误阻止全局保存。
        // 实际场景中，用户在其他普通章节加普通表后做全局保存，并不希望被 7 章节功能描述章节的历史遗留卡死。
        // 现在把"功能描述章节对齐"的校验从这里移出，改为在 doSaveTreeStructure 中以 warning 形式提示，不阻断保存。
        return "";
    };
    const buildExportReqRowState = (state: { srsTableData: any[]; srsOtherReqData: any[]; srsChangeTables: any[] }, sourceTree: TreeNode[] = []) => {
        const stripHeadingNo = (value?: string) => String(value || "").trim().replace(/^\d+(?:\.\d+)*(?:\s+|(?=\D|$))/, "");
        const hierarchyByCode = new Map<string, { module?: string; function?: string; sub_function?: string }>();
        const tableSources = { main: [] as any[], other: [] as any[], changes: [] as Array<{ title: string; data: any[] }> };
        const pickColumn = (headers: any[], matcher: (text: string) => boolean) => (
            (headers || []).find((header: any) => matcher(normalizeHeaderText(header?.name)))?.code || ""
        );
        const rowsFromTable = (table: any) => {
            const headers = table?.headers || [];
            const headerCodes = headers.map((header: any) => header.code);
            if (Array.isArray(table?.cells) && table.cells.length > 1) {
                const rows: any[] = [];
                const activeSpans: Record<number, { value: string; remaining: number }> = {};
                table.cells.slice(1).forEach((cellRow: any[]) => {
                    const row: any = {};
                    headers.forEach((header: any, colIndex: number) => {
                        const active = activeSpans[colIndex];
                        const cell = cellRow?.[colIndex];
                        if (cell?.row_span === 0 || cell?.col_span === 0) {
                            row[header.code] = active?.value || "";
                            if (active) active.remaining -= 1;
                            if (active && active.remaining <= 0) delete activeSpans[colIndex];
                            return;
                        }
                        const value = normalizeReqText(cell?.value);
                        row[header.code] = value;
                        const rowSpan = Number(cell?.row_span || 1);
                        if (rowSpan > 1) activeSpans[colIndex] = { value, remaining: rowSpan - 1 };
                    });
                    rows.push(row);
                });
                return rows;
            }
            return (table?.rows || []).map((row: any) => {
                const normalized: any = {};
                headerCodes.forEach((code: string) => {
                    normalized[code] = normalizeReqText(row?.[code]);
                });
                return normalized;
            });
        };
        const mainRowsFromTable = (table: any) => {
            const headers = table?.headers || [];
            const codeCol = pickColumn(headers, (text) => isReqCodeHeaderText(text));
            const moduleCol = pickColumn(headers, (text) => text.includes("模块"));
            const functionCol = pickColumn(headers, (text) => text.includes("功能") && !text.includes("子功能"));
            const subFunctionCol = pickColumn(headers, (text) => text.includes("子功能"));
            const lastValues: Record<string, string> = {};
            return rowsFromTable(table)
                .map((row: any) => {
                    const code = normalizeSrsCodeForSync(row?.[codeCol] || extractSrsCodeFromTableRow(row));
                    if (!code) return undefined;
                    const rawModule = normalizeReqText(row?.[moduleCol]);
                    const rawFunction = normalizeReqText(row?.[functionCol]);
                    const rawSubFunction = normalizeReqText(row?.[subFunctionCol]);
                    if (rawModule) {
                        lastValues.module = rawModule;
                        lastValues.function = "";
                        lastValues.sub_function = "";
                    }
                    if (rawFunction) {
                        lastValues.function = rawFunction;
                        lastValues.sub_function = "";
                    }
                    if (rawSubFunction) lastValues.sub_function = rawSubFunction;
                    return {
                        srs_code: code,
                        module: rawModule || lastValues.module || "",
                        function: rawFunction || lastValues.function || "",
                        sub_function: rawSubFunction || lastValues.sub_function || "",
                    };
                })
                .filter(Boolean);
        };
        const otherRowsFromTable = (table: any) => {
            const headers = table?.headers || [];
            const codeCol = pickColumn(headers, (text) => isReqCodeHeaderText(text));
            const moduleCol = pickColumn(headers, (text) => text.includes("需求模块") || text.includes("模块"));
            const locationCol = pickColumn(headers, (text) => text.includes("章节") || text.includes("位置"));
            return rowsFromTable(table)
                .map((row: any) => ({
                    srs_code: normalizeSrsCodeForSync(row?.[codeCol] || extractSrsCodeFromTableRow(row)),
                    module: normalizeReqText(row?.[moduleCol]),
                    location: normalizeReqText(row?.[locationCol]),
                }))
                .filter((row: any) => row.srs_code);
        };
        const collectHierarchy = (items: TreeNode[], path: string[] = []) => {
            (items || []).forEach((node: any) => {
                const titleName = normalizeReqText(stripHeadingNo(node.title));
                const nextPath = titleName && !isImportedTableCarrierTitle(titleName) ? [...path, titleName] : path;
                const code = normalizeSrsCodeForSync(node.srs_code || extractSrsCodeFromTable(node.table));
                const isReqDetailNode = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                if (code && isReqDetailNode && nextPath.length) {
                    const reqPath = nextPath[0] && /^\d*(?:图像显示|功能需求|需求|要求)$/.test(normalizeReqText(nextPath[0]))
                        ? nextPath.slice(1)
                        : nextPath;
                    hierarchyByCode.set(code, {
                        module: reqPath[0] || "",
                        function: reqPath[1] || "",
                        sub_function: reqPath[2] || "",
                    });
                }
                if (isReqMainTable(node.table)) {
                    const tableName = String(node.table?.name || node.title || "");
                    if (/变更/.test(tableName)) {
                        tableSources.changes.push({ title: tableName || "变更需求", data: mainRowsFromTable(node.table) as any[] });
                    } else {
                        tableSources.main = mainRowsFromTable(node.table) as any[];
                    }
                } else if (isReqOtherTable(node.table)) {
                    tableSources.other = otherRowsFromTable(node.table);
                }
                collectHierarchy(node.children || [], nextPath);
            });
        };
        collectHierarchy(sourceTree || []);
        const toMainRows = (rows: any[] = []) => rows.map((row) => ({
            srs_code: row?.srs_code || row?.code || "",
            module: isImportedTableCarrierTitle(row?.module) ? "" : (row?.module || ""),
            function: isImportedTableCarrierTitle(row?.function) ? "" : (row?.function || ""),
            sub_function: isImportedTableCarrierTitle(row?.sub_function) ? "" : (row?.sub_function || ""),
        })).map((row) => {
            const hierarchy = hierarchyByCode.get(normalizeSrsCodeForSync(row.srs_code)) || {};
            return {
                ...row,
                module: row.module || hierarchy.module || "",
                function: row.function || hierarchy.function || "",
                sub_function: row.sub_function || hierarchy.sub_function || "",
            };
        });
        const mergeMainRowsByCode = (primaryRows: any[] = [], fallbackRows: any[] = []) => {
            const fallbackByCode = new Map<string, any>(
                (fallbackRows || [])
                    .map((row: any) => [normalizeSrsCodeForSync(row?.srs_code || row?.code), row] as [string, any])
                    .filter(([code]) => !!code),
            );
            return (primaryRows || []).map((row: any) => {
                const code = normalizeSrsCodeForSync(row?.srs_code || row?.code);
                const fallback: any = fallbackByCode.get(code) || {};
                return {
                    srs_code: row?.srs_code || row?.code || fallback?.srs_code || fallback?.code || "",
                    module: row?.module || fallback?.module || "",
                    function: row?.function || fallback?.function || "",
                    sub_function: row?.sub_function || fallback?.sub_function || "",
                };
            });
        };
        const fillMainRowsForExport = (rows: any[] = []) => {
            const lastValues: Record<string, string> = {};
            return (rows || []).map((row: any) => {
                const code = normalizeSrsCodeForSync(row?.srs_code || row?.code);
                const group = code.match(/^(SRS-[A-Z]+\d+)-\d+$/)?.[1] || code;
                const sameGroup = !!group && group === lastValues.group;
                const rawModule = normalizeReqText(row?.module);
                const rawFunction = normalizeReqText(row?.function);
                const rawSubFunction = normalizeReqText(row?.sub_function);
                if (!sameGroup) {
                    lastValues.group = group;
                    lastValues.module = "";
                    lastValues.function = "";
                    lastValues.sub_function = "";
                }
                if (rawModule) {
                    lastValues.module = rawModule;
                    lastValues.function = "";
                    lastValues.sub_function = "";
                }
                if (rawFunction) {
                    lastValues.function = rawFunction;
                    lastValues.sub_function = "";
                }
                if (rawSubFunction) lastValues.sub_function = rawSubFunction;
                return {
                    ...row,
                    srs_code: code || row?.srs_code || "",
                    module: rawModule || (sameGroup ? lastValues.module : ""),
                    function: rawFunction || (sameGroup ? lastValues.function : ""),
                    sub_function: rawSubFunction || (sameGroup ? lastValues.sub_function : ""),
                };
            });
        };
        const mainRows = fillMainRowsForExport(toMainRows(mergeMainRowsByCode(
            toMainRows(state.srsTableData || []),
            toMainRows(tableSources.main || []),
        )));
        const otherRows = (state.srsOtherReqData || []).length
            ? (state.srsOtherReqData || []).map((row) => ({
                srs_code: row?.srs_code || row?.code || "",
                module: row?.module || "",
                location: row?.location || "",
            }))
            : tableSources.other;
        const changeRowsByTitle = new Map<string, any[]>();
        (state.srsChangeTables || []).forEach((table) => {
            const title = normalizeTableTitle(table?.title || "变更需求");
            const changeRows = fillMainRowsForExport(toMainRows(table?.data || []));
            if (changeRows.length) changeRowsByTitle.set(title, changeRows);
        });
        tableSources.changes.forEach((table) => {
            const title = normalizeTableTitle(table?.title || "变更需求");
            if (changeRowsByTitle.has(title)) return;
            const changeRows = fillMainRowsForExport(toMainRows(table?.data || []));
            if (changeRows.length) changeRowsByTitle.set(title, changeRows);
        });
        return { mainRows, otherRows, changeRowsByTitle };
    };
    const isExportReqTable = (table?: any) => {
        if (!table?.headers?.length) return false;
        if (isReqMainTable(table) || isReqOtherTable(table)) return true;
        const hs = (table.headers || []).map((header: any) => normalizeHeaderText(header?.name));
        return hs.some((h: string) => isReqCodeHeaderText(h)) && hs.some((h: string) => h.includes("模块"));
    };
    const flattenExportReqTable = (table: any) => {
        if (!table?.headers?.length) return table;
        const headers = table.headers || [];
        const headerCodes = headers.map((header: any) => header.code);
        const pickColumn = (matcher: (text: string) => boolean) => (
            headers.find((header: any) => matcher(normalizeHeaderText(header?.name)))?.code || ""
        );
        const codeCol = pickColumn((text) => isReqCodeHeaderText(text));
        const moduleCol = pickColumn((text) => text.includes("模块"));
        const functionCol = pickColumn((text) => text.includes("功能") && !text.includes("子功能"));
        const subFunctionCol = pickColumn((text) => text.includes("子功能"));
        const locationCol = pickColumn((text) => text.includes("章节") || text.includes("位置"));
        const readRows = () => {
            if (Array.isArray(table?.cells) && table.cells.length > 1) {
                const rows: any[] = [];
                const activeSpans: Record<number, { value: string; remaining: number }> = {};
                table.cells.slice(1).forEach((cellRow: any[]) => {
                    const row: any = {};
                    headers.forEach((header: any, colIndex: number) => {
                        const active = activeSpans[colIndex];
                        const cell = cellRow?.[colIndex];
                        if (cell?.row_span === 0 || cell?.col_span === 0) {
                            row[header.code] = active?.value || "";
                            if (active) active.remaining -= 1;
                            if (active && active.remaining <= 0) delete activeSpans[colIndex];
                            return;
                        }
                        const value = normalizeReqText(cell?.value);
                        row[header.code] = value;
                        const rowSpan = Number(cell?.row_span || 1);
                        if (rowSpan > 1) activeSpans[colIndex] = { value, remaining: rowSpan - 1 };
                    });
                    rows.push(row);
                });
                return rows;
            }
            return (table?.rows || []).map((row: any) => {
                const normalized: any = {};
                headerCodes.forEach((code: string) => {
                    normalized[code] = normalizeReqText(row?.[code]);
                });
                return normalized;
            });
        };
        const getSrsExportGroup = (code: string) => {
            const normalized = normalizeSrsCodeForSync(code);
            return normalized.match(/^(SRS-[A-Z]+\d+)-\d+$/)?.[1] || normalized;
        };
        let lastValues: Record<string, string> = {};
        const flatRows = readRows().map((row: any) => {
            const code = normalizeSrsCodeForSync(row?.[codeCol] || extractSrsCodeFromTableRow(row));
            const group = getSrsExportGroup(code);
            const sameGroup = !!group && group === lastValues.group;
            if (!sameGroup) {
                lastValues = {
                    group,
                    _seen_function: lastValues.function || lastValues._seen_function || "",
                    _seen_sub: lastValues.sub_function || lastValues._seen_sub || "",
                };
            }
            const rawModule = normalizeReqText(row?.[moduleCol]);
            let rawFunction = normalizeReqText(row?.[functionCol]);
            let rawSubFunction = normalizeReqText(row?.[subFunctionCol]);
            const rawLocation = normalizeReqText(row?.[locationCol]);
            const prevFunction = lastValues.function || lastValues._seen_function || "";
            const prevSub = lastValues.sub_function || lastValues._seen_sub || "";
            const moduleChanged = !!rawModule && rawModule !== (lastValues.module || "");
            const functionChanged = !!rawFunction && rawFunction !== prevFunction;
            if (moduleChanged && rawFunction && rawFunction === prevFunction) rawFunction = "";
            if ((moduleChanged || functionChanged) && rawSubFunction && rawSubFunction === prevSub) rawSubFunction = "";
            if (rawModule) {
                lastValues.module = rawModule;
                lastValues.function = "";
                lastValues.sub_function = "";
            }
            if (rawFunction) {
                lastValues.function = rawFunction;
                lastValues.sub_function = "";
            }
            if (rawSubFunction) lastValues.sub_function = rawSubFunction;
            if (rawLocation) lastValues.location = rawLocation;
            if (lastValues.function) lastValues._seen_function = lastValues.function;
            if (lastValues.sub_function) lastValues._seen_sub = lastValues.sub_function;
            return {
                ...(codeCol ? { [codeCol]: code || row?.[codeCol] || "" } : {}),
                ...(moduleCol ? { [moduleCol]: rawModule || (sameGroup ? lastValues.module || "" : "") } : {}),
                ...(functionCol ? { [functionCol]: rawFunction || (sameGroup ? lastValues.function || "" : "") } : {}),
                ...(subFunctionCol ? { [subFunctionCol]: rawSubFunction || (sameGroup ? lastValues.sub_function || "" : "") } : {}),
                ...(locationCol ? { [locationCol]: rawLocation || (sameGroup ? lastValues.location || "" : "") } : {}),
            };
        }).filter((row: any) => Object.values(row).some((value) => normalizeReqText(value)));
        const isMainReq = isReqMainTable(table) && !/变更/.test(String(table?.name || ""));
        const orderedRows = isMainReq && codeCol
            ? [...flatRows].sort((left, right) => compareSrsReqCodes(
                normalizeSrsCodeForSync(left?.[codeCol] || extractSrsCodeFromTableRow(left)),
                normalizeSrsCodeForSync(right?.[codeCol] || extractSrsCodeFromTableRow(right)),
            ))
            : flatRows;
        return {
            ...table,
            headers,
            rows: orderedRows,
            cells: undefined,
            ...(isMainReq ? { no_cell_merge: 1 } : {}),
        };
    };
    const applyExportRowsToTable = (table: any, exportRows: any[] = []) => {
        if (!table?.headers?.length || !exportRows.length) {
            return flattenExportReqTable(table);
        }
        const headers = table.headers || [];
        const pickColumn = (matcher: (text: string) => boolean) => (
            headers.find((header: any) => matcher(normalizeHeaderText(header?.name)))?.code || ""
        );
        const codeCol = pickColumn((text) => isReqCodeHeaderText(text));
        const moduleCol = pickColumn((text) => text.includes("模块"));
        const functionCol = pickColumn((text) => text.includes("功能") && !text.includes("子功能"));
        const subFunctionCol = pickColumn((text) => text.includes("子功能"));
        const locationCol = pickColumn((text) => text.includes("章节") || text.includes("位置"));
        const rows = exportRows.map((row) => ({
            ...(codeCol ? { [codeCol]: row?.srs_code || row?.code || "" } : {}),
            ...(moduleCol ? { [moduleCol]: row?.module || "" } : {}),
            ...(functionCol ? { [functionCol]: row?.function || "" } : {}),
            ...(subFunctionCol ? { [subFunctionCol]: row?.sub_function || "" } : {}),
            ...(locationCol ? { [locationCol]: row?.location || "" } : {}),
        }));
        return flattenExportReqTable({ ...table, headers, rows, cells: undefined });
    };
    const isImportedTableNode = (node: any) => /^导入表格\d*$/.test(String(node?.title || "").trim());
    const syncExportReqTablesInTree = (
        tree: TreeNode[],
        state: { srsTableData: any[]; srsOtherReqData: any[]; srsChangeTables: any[] },
        sourceTree: TreeNode[] = tree,
    ): TreeNode[] => {
        const { changeRowsByTitle } = buildExportReqRowState(state, sourceTree);
        const mainExportRows = sortSrsReqRowsByCode(state.srsTableData || []);
        const applyMainReqTable = (table: any) => (
            mainExportRows.length
                ? applyExportRowsToTable(table, mainExportRows)
                : flattenExportReqTable(table)
        );
        const walk = (nodes: TreeNode[]): TreeNode[] => (nodes || []).map((node: any) => {
            const text = String(node.text || "");
            const hasOtherMarker = text.includes("其他需求");
            let nextTable = node.table;
            if (isReqOtherTable(node.table)) {
                nextTable = flattenExportReqTable(node.table);
            } else if (isReqMainTable(node.table)) {
                const tableName = getNodeChangeTableTitle(node);
                if (/变更/.test(tableName)) {
                    const changeRows = getChangeRowsByTitle(changeRowsByTitle, tableName);
                    nextTable = changeRows.length ? applyExportRowsToTable(node.table, changeRows) : flattenExportReqTable(node.table);
                } else {
                    nextTable = applyMainReqTable(node.table);
                }
            } else if (isExportReqTable(node.table)) {
                nextTable = flattenExportReqTable(node.table);
            }
            const walkedChildren = walk(node.children || []);
            const importedIndexes = walkedChildren
                .map((child: any, index: number) => (isImportedTableNode(child) && isExportReqTable(child.table) ? index : -1))
                .filter((index: number) => index >= 0);
            const nextChildren = walkedChildren.map((child: any, index: number) => {
                const importOrder = importedIndexes.indexOf(index);
                if (importOrder < 0) {
                    if (isReqOtherTable(child.table)) {
                        return { ...child, table: flattenExportReqTable(child.table) };
                    }
                    if (isReqMainTable(child.table)) {
                        const tableName = getNodeChangeTableTitle(child);
                        if (/变更/.test(tableName)) {
                            const changeRows = getChangeRowsByTitle(changeRowsByTitle, tableName);
                            if (changeRows.length) {
                                return { ...child, table: applyExportRowsToTable(child.table, changeRows) };
                            }
                        } else {
                            return { ...child, table: applyMainReqTable(child.table) };
                        }
                    }
                    return child;
                }
                if (isReqOtherTable(child.table) || (hasOtherMarker && importOrder === 1)) {
                    return { ...child, table: flattenExportReqTable(child.table) };
                }
                if (isReqMainTable(child.table)) {
                    const tableName = getNodeChangeTableTitle(child);
                    if (/变更/.test(tableName)) {
                        const changeRows = getChangeRowsByTitle(changeRowsByTitle, tableName);
                        if (changeRows.length) {
                            return { ...child, table: applyExportRowsToTable(child.table, changeRows) };
                        }
                    } else {
                        return { ...child, table: applyMainReqTable(child.table) };
                    }
                }
                return { ...child, table: flattenExportReqTable(child.table) };
            });
            return { ...node, table: nextTable, children: nextChildren };
        });
        return walk(tree || []);
    };
    const isTreeChangeTableNode = (node: any) => {
        const table = node?.table;
        if (!table || typeof table !== "object") return false;
        const title = getNodeChangeTableTitle(node);
        if (!/变更/.test(title)) return false;
        const headers = Array.isArray(table.headers) ? table.headers : [];
        const rows = Array.isArray(table.rows) ? table.rows : [];
        const cells = Array.isArray(table.cells) ? table.cells : [];
        return headers.length > 0 || rows.length > 0 || cells.length > 0 || !!String(table.name || "").trim();
    };
    const isImportedChangeTableNode = (node: any) => (
        isImportedTableNode(node)
        || /^\d+(?:\.\d+)*\s+\S*变更/.test(getNodeChangeTableTitle(node))
    );
    const pruneDetachedManualChangeTableNodes = (
        items: TreeNode[],
        changeTables: any[] = [],
    ): TreeNode[] => (
        (items || [])
            .map((node: any) => ({
                ...node,
                children: pruneDetachedManualChangeTableNodes(node.children || [], changeTables),
            }))
            .filter((node: any) => {
                if (!isTreeChangeTableNode(node)) return true;
                if (isImportedChangeTableNode(node)) return true;
                const nodeTitle = getNodeChangeTableTitle(node);
                return (changeTables || []).some((table: any) => (
                    matchesChangeTableTitle(nodeTitle, table?.title)
                ));
            })
    );
    const treeHasMatchingChangeTable = (nodes: TreeNode[] = [], candidateTitle = ""): boolean => {
        let found = false;
        const walk = (items: TreeNode[]) => {
            (items || []).forEach((node: any) => {
                if (isTreeChangeTableNode(node) && matchesChangeTableTitle(getNodeChangeTableTitle(node), candidateTitle)) {
                    found = true;
                }
                if (!found) walk(node.children || []);
            });
        };
        walk(nodes);
        return found;
    };
    const collectChangeTableTitlesInTree = (nodes: TreeNode[] = [], titles = new Set<string>()) => {
        (nodes || []).forEach((node: any) => {
            if (isTreeChangeTableNode(node)) {
                titles.add(normalizeTableTitle(getNodeChangeTableTitle(node)));
            }
            collectChangeTableTitlesInTree(node.children || [], titles);
        });
        return titles;
    };
    const mergeChangeTablesForExport = (
        primary: Array<{ id?: number | string; title?: string; type_code?: string; data?: any[] }> = [],
        fallback: Array<{ id?: number | string; title?: string; type_code?: string; data?: any[] }> = [],
    ) => {
        const merged = [...(primary || [])];
        const indexByTitle = new Map<string, number>();
        merged.forEach((table, index) => {
            indexByTitle.set(normalizeTableTitle(table?.title || "变更需求"), index);
        });
        (fallback || []).forEach((table) => {
            const key = normalizeTableTitle(table?.title || "变更需求");
            const rows = Array.isArray(table?.data) ? table.data : [];
            if (!rows.length) return;
            let existingIndex: number | undefined;
            merged.forEach((item, index) => {
                if (existingIndex !== undefined) return;
                if (matchesChangeTableTitle(item?.title, table?.title)) existingIndex = index;
            });
            if (existingIndex === undefined) existingIndex = indexByTitle.get(key);
            if (existingIndex === undefined) {
                indexByTitle.set(key, merged.length);
                merged.push(table);
                return;
            }
            if (!(merged[existingIndex]?.data || []).length) {
                merged[existingIndex] = { ...merged[existingIndex], ...table, data: rows };
            }
        });
        return merged;
    };
    const mergeExportTableState = (
        fetched: { srsTableData: any[]; srsOtherReqData: any[]; srsChangeTables: any[] },
        local: { srsTableData: any[]; srsOtherReqData: any[]; srsChangeTables: any[] },
    ) => ({
        srsTableData: (fetched?.srsTableData?.length ? fetched.srsTableData : local?.srsTableData) || [],
        srsOtherReqData: (fetched?.srsOtherReqData?.length ? fetched.srsOtherReqData : local?.srsOtherReqData) || [],
        srsChangeTables: mergeChangeTablesForExport(fetched?.srsChangeTables, local?.srsChangeTables),
    });
    const scoreReqListExportContainer = (node: any, children: any[] = []) => {
        const textBlob = `${node?.text || ""}\n${node?.label || ""}`;
        let score = 0;
        if (textBlob.includes("产品需求") && textBlob.includes("其他需求")) score += 5;
        if (node?.ref_type === "srs_reqs" || node?.ref_type === "srs_reqs_2") score += 4;
        const importedCount = (children || []).filter((child) => (
            isImportedTableNode(child) && Array.isArray(child?.table?.headers) && child.table.headers.length > 0
        )).length;
        if (importedCount >= 2) score += 3;
        if (importedCount >= 1 && textBlob.includes("其他需求")) score += 2;
        if (textBlob.includes("产品功能") && textBlob.includes("其他需求")) score += 2;
        return score;
    };
    const findReqListContainerPath = (tree: TreeNode[]): number[] | null => {
        let bestPath: number[] | null = null;
        let bestScore = 0;
        const walk = (nodes: TreeNode[], path: number[] = []) => {
            (nodes || []).forEach((node: any, index: number) => {
                const children = node.children || [];
                const score = scoreReqListExportContainer(node, children);
                if (score > bestScore) {
                    bestScore = score;
                    bestPath = [...path, index];
                }
                walk(children, [...path, index]);
            });
        };
        walk(tree || []);
        if (bestPath && bestScore > 0) return bestPath;
        let fallbackPath: number[] | null = null;
        const findImportedPair = (nodes: TreeNode[], path: number[] = []) => {
            (nodes || []).forEach((node: any, index: number) => {
                const importedCount = (node.children || []).filter((child: any) => (
                    isImportedTableNode(child) && Array.isArray(child?.table?.headers) && child.table.headers.length > 0
                )).length;
                if (importedCount >= 2 && !fallbackPath) fallbackPath = [...path, index];
                findImportedPair(node.children || [], [...path, index]);
            });
        };
        findImportedPair(tree || []);
        return fallbackPath;
    };
    const buildChangeExportTableNode = (title: string, rows: any[]): TreeNode => {
        const mainHeaders = [
            { code: "srs_code", name: "需求编号" },
            { code: "module", name: "模块" },
            { code: "function", name: "功能" },
            { code: "sub_function", name: "子功能" },
        ];
        return {
            id: Date.now() + Math.floor(Math.random() * 100000),
            doc_id: params.id ? parseInt(params.id) : 0,
            n_id: 0,
            p_id: 0,
            title: "",
            label: title,
            text: "",
            table: {
                name: title,
                headers: mainHeaders,
                rows: (rows || []).map((row) => ({
                    srs_code: row?.srs_code || row?.code || "",
                    module: row?.module || "",
                    function: row?.function || "",
                    sub_function: row?.sub_function || "",
                })),
                cells: undefined,
            },
            children: [],
        };
    };
    const resolveChangeTableTitleFromTree = (nodes: TreeNode[] = [], candidateTitle = ""): string => {
        let resolved = candidateTitle;
        (nodes || []).forEach((node: any) => {
            const title = getNodeChangeTableTitle(node);
            if (isTreeChangeTableNode(node) && matchesChangeTableTitle(title, candidateTitle)) {
                resolved = title;
            }
            const childResolved = resolveChangeTableTitleFromTree(node.children || [], candidateTitle);
            if (childResolved && childResolved !== candidateTitle) {
                resolved = childResolved;
            }
        });
        return resolved;
    };
    const appendMissingChangeTablesForExport = (
        tree: TreeNode[],
        state: { srsTableData: any[]; srsOtherReqData: any[]; srsChangeTables: any[] },
    ): TreeNode[] => {
        const { changeRowsByTitle } = buildExportReqRowState(state, tree);
        if (!changeRowsByTitle.size) return tree || [];
        const missingEntries: Array<{ title: string; rows: any[] }> = [];
        (state.srsChangeTables || []).forEach((table) => {
            const title = resolveChangeTableTitleFromTree(tree, table?.title || "变更需求");
            const rows = getChangeRowsByTitle(changeRowsByTitle, title);
            if (!rows.length) return;
            missingEntries.push({ title, rows });
        });
        changeRowsByTitle.forEach((rows, normalizedTitle) => {
            if (!rows.length) return;
            if (missingEntries.some((item) => matchesChangeTableTitle(item.title, normalizedTitle))) return;
            const title = resolveChangeTableTitleFromTree(
                tree,
                normalizedTitle === normalizeTableTitle("变更需求") ? "变更需求" : normalizedTitle,
            );
            missingEntries.push({ title, rows });
        });
        if (!missingEntries.length) return tree || [];
        const bestPath = findReqListContainerPath(tree || []);
        if (!bestPath) return tree || [];

        const containerPath: number[] = bestPath;

        const injectIntoContainer = (node: any) => {
            const children = node.children || [];
            const entriesToInject = missingEntries.filter((entry) => (
                !treeHasMatchingChangeTable(tree, entry.title)
            ));
            if (!entriesToInject.length) {
                const rawText = String(node.text || "");
                if (rawText.includes("变更需求")) return node;
                return {
                    ...node,
                    text: `${rawText.replace(/\s+$/, "")}${rawText ? "\n" : ""}变更需求\n`,
                };
            }
            const changeNodes = entriesToInject.map((entry) => buildChangeExportTableNode(entry.title, entry.rows));
            const importedIndexes = children
                .map((child: any, index: number) => (isImportedTableNode(child) ? index : -1))
                .filter((index: number) => index >= 0);
            const insertAt = importedIndexes.length > 0 ? importedIndexes[importedIndexes.length - 1] + 1 : children.length;
            const nextChildren = [...children];
            changeNodes.forEach((changeNode, offset) => {
                nextChildren.splice(insertAt + offset, 0, changeNode);
            });
            const rawText = String(node.text || "");
            const nextText = rawText.includes("变更需求")
                ? rawText
                : `${rawText.replace(/\s+$/, "")}${rawText ? "\n" : ""}变更需求\n`;
            return { ...node, text: nextText, children: nextChildren };
        };

        const applyInjectionAtPath = (nodes: TreeNode[], depth = 0): TreeNode[] => {
            if (depth === containerPath.length - 1) {
                return (nodes || []).map((node, index) => (
                    index === containerPath[depth] ? injectIntoContainer(node) : node
                ));
            }
            return (nodes || []).map((node, index) => {
                if (index !== containerPath[depth]) return node;
                return {
                    ...node,
                    children: applyInjectionAtPath(node.children || [], depth + 1),
                };
            });
        };
        return applyInjectionAtPath(tree || []);
    };
    const syncChangeReqTablesToTree = (tree: TreeNode[], changeTables: any[] = []): TreeNode[] => {
        if (!Array.isArray(tree) || !changeTables.length) return tree || [];
        const findColumn = (headers: any[], matcher: (text: string) => boolean) => (
            (headers || []).find((header: any) => matcher(normalizeHeaderText(header?.name || header?.code)))?.code || ""
        );
        const findMatchedChangeTable = (tableTitle: string) => (
            (changeTables || []).find((item: any) => matchesChangeTableTitle(tableTitle, item?.title))
        );
        const buildSyncedChangeTable = (table: any, tableTitle: string, matched: any) => {
            const headers = (table?.headers || []).length
                ? table.headers
                : [
                    { code: "srs_code", name: "需求编号" },
                    { code: "module", name: "模块" },
                    { code: "function", name: "功能" },
                    { code: "sub_function", name: "子功能" },
                ];
            const codeCol = findColumn(headers, (text) => isReqCodeHeaderText(text)) || "srs_code";
            const moduleCol = findColumn(headers, (text) => text.includes("模块")) || "module";
            const functionCol = findColumn(headers, (text) => text.includes("功能") && !text.includes("子功能")) || "function";
            const subFunctionCol = findColumn(headers, (text) => text.includes("子功能")) || "sub_function";
            return {
                ...table,
                name: table?.name || tableTitle,
                headers,
                rows: (matched.data || []).map((row: any) => ({
                    ...(codeCol ? { [codeCol]: row?.srs_code || row?.code || "" } : {}),
                    ...(moduleCol ? { [moduleCol]: row?.module || "" } : {}),
                    ...(functionCol ? { [functionCol]: row?.function || "" } : {}),
                    ...(subFunctionCol ? { [subFunctionCol]: row?.sub_function || "" } : {}),
                })),
                cells: undefined,
            };
        };
        return (tree || []).map((node: any) => {
            const table = node.table;
            let nextTable = table;
            const tableTitle = getNodeChangeTableTitle(node);
            if (isTreeChangeTableNode(node)) {
                const matched = findMatchedChangeTable(tableTitle);
                if (matched) {
                    nextTable = buildSyncedChangeTable(table, tableTitle, matched);
                }
            }
            return {
                ...node,
                table: nextTable,
                children: syncChangeReqTablesToTree(node.children || [], changeTables),
            };
        });
    };
    const pickPreferredChangeTableNode = (nodes: any[] = []) => {
        return nodes.find((node) => isImportedTableNode(node) && isTreeChangeTableNode(node))
            || nodes.find((node) => String(node?.table?.name || "").trim() && isTreeChangeTableNode(node))
            || nodes[0];
    };
    const dedupeChangeTableNodesInTree = (tree: TreeNode[]): TreeNode[] => {
        const cloned: TreeNode[] = JSON.parse(JSON.stringify(tree || []));
        const grouped = new Map<string, any[]>();
        const collect = (nodes: TreeNode[] = []) => {
            (nodes || []).forEach((node: any) => {
                if (isTreeChangeTableNode(node)) {
                    const title = getNodeChangeTableTitle(node);
                    let groupKey = "";
                    for (const key of grouped.keys()) {
                        if (matchesChangeTableTitle(key, title)) {
                            groupKey = key;
                            break;
                        }
                    }
                    if (!groupKey) groupKey = title;
                    grouped.set(groupKey, [...(grouped.get(groupKey) || []), node]);
                }
                collect(node.children || []);
            });
        };
        collect(cloned);

        const removeSet = new Set<any>();
        grouped.forEach((group) => {
            if (group.length <= 1) return;
            const keep = pickPreferredChangeTableNode(group);
            group.forEach((node) => {
                if (node !== keep) removeSet.add(node);
            });
        });

        const filterRemoved = (nodes: TreeNode[] = []): TreeNode[] => (
            (nodes || [])
                .filter((node: any) => !removeSet.has(node))
                .map((node: any) => ({
                    ...node,
                    children: filterRemoved(node.children || []),
                }))
        );
        return filterRemoved(cloned);
    };
    const looksLikeNumberedChangeTableHeading = (value?: string) => (
        /^\d+(?:\.\d+)*\s+\S*变更/.test(String(value || "").trim())
    );
    const normalizeChangeTableNodeTitles = (tree: TreeNode[]): TreeNode[] => (
        (tree || []).map((node: any) => {
            const tableTitle = getNodeChangeTableTitle(node);
            const nodeTitle = String(node.title || "").trim();
            let nextNode = node;
            if (
                isTreeChangeTableNode(node) &&
                !isImportedTableNode(node) &&
                nodeTitle &&
                (matchesChangeTableTitle(nodeTitle, tableTitle) || looksLikeNumberedChangeTableHeading(nodeTitle))
            ) {
                nextNode = {
                    ...node,
                    title: "",
                    label: node.label || tableTitle,
                    table: {
                        ...(node.table || {}),
                        name: node.table?.name || tableTitle,
                    },
                };
            }
            return {
                ...nextNode,
                children: normalizeChangeTableNodeTitles(nextNode.children || []),
            };
        })
    );
    // 之前这里有 ensureChangeTablesInTree —— 用来"在树里缺失变更需求表时自动补一张到第 7 章"。
    // 它是导致重复表的根因之一：用户手动 + 表格已经把节点放进了树（但保存逻辑读到的是旧 ref），
    // 它又自动补一张，于是出现两份。现在改为只通过手动添加进树，不再隐式补表。
    // 导出流程仍使用 appendMissingChangeTablesForExport 单独处理。
    const pruneEmptyReqChapterShells = (tree: TreeNode[]): TreeNode[] => {
        const cloned: TreeNode[] = JSON.parse(JSON.stringify(tree || []));
        const stripHeadingNo = (value?: string) => String(value || "").trim().replace(/^\d+(?:\.\d+)*\s*/, "");
        const getHeadingDepth = (value?: string) => {
            const matched = String(value || "").trim().match(/^(\d+(?:\.\d+)*)\s+/);
            return matched ? matched[1].split(".").length : 0;
        };
        const hasRenderableTableContent = (table?: any) => !!(
            table &&
            Array.isArray(table.headers) &&
            table.headers.length > 0 &&
            Array.isArray(table.rows) &&
            table.rows.length > 0
        );
        const findReqRoot = (items: TreeNode[]): TreeNode | undefined => {
            for (const node of items || []) {
                const heading = String(node.title || "").trim().match(/^(\d+(?:\.\d+)*)\s+/)?.[1] || "";
                if (heading === "7") return node;
            }
            return (items || []).find((node) => getHeadingDepth(node.title) === 1 && /需求|功能/.test(stripHeadingNo(node.title)));
        };
        const pruneUnder = (items: TreeNode[], rootPrefix: string): TreeNode[] => (
            (items || [])
                .map((node) => ({ ...node, children: pruneUnder(node.children || [], rootPrefix) }))
                .filter((node) => {
                    const hasChildren = (node.children || []).length > 0;
                    const hasText = !!String(node.text || "").trim();
                    const hasFunctionalTable = isFunctionalKvTable(node.table);
                    const hasRenderableTable = hasRenderableTableContent(node.table);
                    if (hasChildren || hasText || hasFunctionalTable || hasRenderableTable) return true;
                    const prefix = String(node.title || "").trim().match(/^(\d+(?:\.\d+)*)\s+/)?.[1] || "";
                    if (prefix.startsWith(`${rootPrefix}.`) && prefix.split(".").length >= 2) return false;
                    if (node.label === "__auto_req_group") return false;
                    return true;
                })
        );
        const reqRoot = findReqRoot(cloned);
        if (reqRoot) {
            const rootPrefix = String(reqRoot.title || "").trim().match(/^(\d+(?:\.\d+)*)/)?.[1] || "7";
            reqRoot.children = pruneUnder(reqRoot.children || [], rootPrefix);
        }
        return cloned;
    };
    const flattenRedundantReqDetailLayers = (tree: TreeNode[]): TreeNode[] => {
        const normalizeTitle = (value?: string) => normalizeReqText(value).replace(/\s+/g, "");
        const stripHeadingNo = (value?: string) => String(value || "").trim().replace(/^\d+(?:\.\d+)*\s*/, "");
        const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
            const children = walk(node.children || []);
            if (children.length !== 1) {
                return { ...node, children };
            }
            const child = children[0] as any;
            const parentName = normalizeTitle(stripHeadingNo(node.title));
            const childName = normalizeTitle(stripHeadingNo(child.title));
            const childIsDetail = child.label === "__auto_req_detail" || isFunctionalKvTable(child.table);
            const parentIsShell = !isFunctionalKvTable(node.table) && node.label !== "__auto_req_detail";
            if (!parentIsShell || !childIsDetail || !parentName || parentName !== childName) {
                return { ...node, children };
            }
            return {
                ...node,
                srs_code: child.srs_code ?? node.srs_code,
                req_detail_key: child.req_detail_key ?? node.req_detail_key,
                label: "__auto_req_detail",
                table: child.table,
                text: node.text || child.text || "",
                children: walk(child.children || []),
            };
        });
        return walk(tree || []);
    };
    const appendChangeReqDetailsToTree = (tree: TreeNode[], details: any[] = [], otherRows: any[] = []): TreeNode[] => {
        if (!Array.isArray(tree)) return tree || [];
        if (!details.length) return pruneEmptyReqChapterShells(tree || []);
        const cloned: TreeNode[] = JSON.parse(JSON.stringify(tree || []));
        const normalizeTitle = (value?: string) => normalizeReqText(value).replace(/\s+/g, "");
        const stripHeadingNo = (value?: string) => {
            let stripped = String(value || "").trim();
            let prev = "";
            while (stripped !== prev) {
                prev = stripped;
                stripped = stripped.replace(/^\d+(?:\.\d+)*(?:\s+|(?=\D|$))/, "").trim();
            }
            return stripped;
        };
        const isAlgorithmReqDetail = (detail: any) => {
            const text = normalizeTitle([
                detail?.module,
                detail?.name,
                detail?.function,
                detail?.sub_function,
                detail?.location,
            ].filter(Boolean).join(""));
            return text.includes("算法和数据要求") || text.includes("算法需求");
        };
        const excludedAlgorithmCodes = new Set(
            (details || [])
                .filter(isAlgorithmReqDetail)
                .map((detail: any) => normalizeSrsCodeForSync(detail?.code))
                .filter(Boolean)
        );
        const effectiveDetails = (details || []).filter((detail: any) => !isAlgorithmReqDetail(detail));
        if (!effectiveDetails.length && !excludedAlgorithmCodes.size) return cloned;
        const getDepth = (value?: string) => {
            const matched = String(value || "").trim().match(/^(\d+(?:\.\d+)*)(?:\s+|(?=\D|$))/);
            return matched ? matched[1].split(".").length : 0;
        };
        const getPrefix = (value?: string) => String(value || "").trim().match(/^(\d+(?:\.\d+)*)(?:\s+|(?=\D|$))/)?.[1] || "";
        const isFixedReqIntroSection = (node: TreeNode) => {
            const name = normalizeReqText(stripHeadingNo(node.title)).replace(/\s+/g, "");
            return name === "要求" || name.endsWith("要求");
        };
        const nextChildNo = (children: TreeNode[], prefix: string) => {
            const escaped = prefix.replace(/\./g, "\\.");
            return (children || []).reduce((max, child) => {
                const matched = String(child.title || "").trim().match(new RegExp(`^${escaped}\\.(\\d+)(?:\\s+|(?=\\D|$))`));
                return matched ? Math.max(max, parseInt(matched[1], 10)) : max;
            }, 0) + 1;
        };
        const codeSet = new Set<string>();
        const detailNodeByKey = new Map<string, TreeNode>();
        const removeDetailNodeByKey = (items: TreeNode[], key: string): TreeNode | undefined => {
            for (let index = 0; index < (items || []).length; index += 1) {
                const node: any = items[index];
                const nodeCode = normalizeSrsCodeForSync(node.srs_code || extractSrsCodeFromTable(node.table));
                const nodeKey = normalizeReqDetailKey(node.req_detail_key || getTableReqDetailKey(node.table) || (nodeCode ? `legacy_reqd_${nodeCode}` : ""));
                const isReqDetailNode = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                if (isReqDetailNode && nodeKey === key) {
                    items.splice(index, 1);
                    return node;
                }
                const found = removeDetailNodeByKey(node.children || [], key);
                if (found) return found;
            }
            return undefined;
        };
        const collectExistingReqDetails = (items: TreeNode[]) => {
            (items || []).forEach((node: any) => {
                const isReqDetailNode = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                if (isReqDetailNode) {
                    const code = normalizeSrsCodeForSync(node.srs_code || extractSrsCodeFromTable(node.table));
                    const key = normalizeReqDetailKey(node.req_detail_key || getTableReqDetailKey(node.table) || (code ? `legacy_reqd_${code}` : ""));
                if (code) codeSet.add(code);
                    if (key && !detailNodeByKey.has(key)) {
                        detailNodeByKey.set(key, node);
                    }
                }
                collectExistingReqDetails(node.children || []);
            });
        };
        collectExistingReqDetails(cloned);
        const incomingCodes = new Set(effectiveDetails.map((detail: any) => normalizeSrsCodeForSync(detail?.code)).filter(Boolean));
        const incomingStableKeys = new Set(
            effectiveDetails
                .map((detail: any) => normalizeReqDetailKey(detail?.req_detail_key))
                .filter((key: string) => key.startsWith("reqd_")),
        );
        const changeDetailKeys = new Set(
            effectiveDetails
                .filter((detail: any) => !!String(detail?.type_code || "") && !["1", "2"].includes(String(detail?.type_code || "")))
                .map((detail: any) => normalizeReqDetailKey(detail?.req_detail_key))
                .filter(Boolean)
        );
        const changeDetailCodes = new Set(
            effectiveDetails
                .filter((detail: any) => !!String(detail?.type_code || "") && !["1", "2"].includes(String(detail?.type_code || "")))
                .map((detail: any) => normalizeSrsCodeForSync(detail?.code))
                .filter(Boolean)
        );
        const prunePreviousChangeDetails = (items: TreeNode[]): TreeNode[] => {
            return (items || [])
                .map((node: any) => ({
                    ...node,
                    children: prunePreviousChangeDetails(node.children || []),
                }))
                .filter((node: any) => {
                    const isReqDetailNode = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                    if (!isReqDetailNode) return true;
                    const code = normalizeSrsCodeForSync(node.srs_code || extractSrsCodeFromTable(node.table));
                    const key = normalizeReqDetailKey(node.req_detail_key || getTableReqDetailKey(node.table));
                    if (code && excludedAlgorithmCodes.has(code)) return false;
                    // 改 SRS 编号后树上仍可能是旧编号；req_detail_key 未变则保留功能描述节点。
                    if (code && !incomingCodes.has(code)) {
                        if (key.startsWith("reqd_") && incomingStableKeys.has(key)) return true;
                        return false;
                    }
                    const isStandardDetail = key.startsWith("reqd_") || (!key.startsWith("change_reqd_") && !!code && !changeDetailCodes.has(code) && incomingCodes.has(code));
                    if (isStandardDetail) return true;
                    const isChangeDetail = key.startsWith("change_reqd_") || changeDetailKeys.has(key);
                    const isLegacyCurrentChangeDetail = !key && !!code && changeDetailCodes.has(code) && node.label === "__auto_req_detail";
                    if (isChangeDetail || isLegacyCurrentChangeDetail) {
                        return !!(code && incomingCodes.has(code));
                    }
                    return true;
                })
                .filter((node: any) => {
                    if (node.label !== "__auto_req_group") return true;
                    return !!node.srs_code || isRenderableTable(node.table) || !!String(node.text || "").trim() || (node.children || []).length > 0;
                });
        };
        const pruneEmptyGeneratedGroups = (items: TreeNode[]): TreeNode[] => (
            (items || [])
                .map((node: any) => ({ ...node, children: pruneEmptyGeneratedGroups(node.children || []) }))
                .filter((node: any) => {
                    const hasContent = !!node.srs_code ||
                        !!node.table ||
                        !!node.text ||
                        !!node.img_url ||
                        (node.children || []).length > 0;
                    if (hasContent) return true;
                    if (node.label === "__auto_req_group") return false;
                    const titleNo = getPrefix(node.title);
                    const titleText = normalizeTitle(stripHeadingNo(node.title));
                    const isReqHeading = !!titleNo && titleNo.split(".").length > 1;
                    // Older generated change-request headings did not carry __auto_req_group.
                    // Remove empty generated leaves, but keep imported prose placeholders such as "7.1 要求".
                    return !(isReqHeading && titleText !== "要求");
                })
        );
        const reqRootForPrune = (() => {
            for (const node of cloned || []) {
                const heading = String(node.title || "").trim().match(/^(\d+(?:\.\d+)*)(?:\s+|(?=\D|$))/)?.[1] || "";
                if (heading === "7") return node;
            }
            return (cloned || []).find((node) => getDepth(node.title) === 1 && /需求|功能/.test(stripHeadingNo(node.title)));
        })();
        if (reqRootForPrune) {
            reqRootForPrune.children = pruneEmptyGeneratedGroups(prunePreviousChangeDetails(reqRootForPrune.children || []));
        }
        const activeCodeSet = new Set<string>();
        const collectActiveCodes = (items: TreeNode[]) => {
            (items || []).forEach((node: any) => {
                const isReqDetailNode = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                if (isReqDetailNode) {
                    const code = normalizeSrsCodeForSync(node.srs_code || extractSrsCodeFromTable(node.table));
                    if (code) activeCodeSet.add(code);
                }
                collectActiveCodes(node.children || []);
            });
        };
        collectActiveCodes(cloned);
        const buildDetailTable = (detail: any) => ({
            show_header: 0,
            ...(detail.req_detail_key ? { req_detail_key: detail.req_detail_key } : {}),
            headers: [
                { code: "field", name: "字段" },
                { code: "value", name: "内容" },
            ],
            rows: [
                { field: "需求编号", value: detail.code || "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
                { field: "需求名称", value: detail.name || detail.sub_function || detail.function || detail.module || "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
                { field: "需求概述", value: "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
                { field: "主参加者", value: "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
                { field: "前置条件", value: "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
                { field: "触发器", value: "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
                { field: "事件流", value: "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
                { field: "后置条件", value: "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
                { field: "异常情况", value: "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
                { field: "约束", value: "", ...(detail.req_detail_key ? { [REQ_DETAIL_KEY_FIELD]: detail.req_detail_key } : {}) },
            ],
        });
        const makeNode = (title: string, parent?: TreeNode): TreeNode => ({
            id: Date.now() + Math.floor(Math.random() * 100000),
            doc_id: params.id ? parseInt(params.id) : 0,
            n_id: 0,
            p_id: parent?.n_id || 0,
            title,
            text: "",
            label: "__auto_req_group",
            table: null,
            children: [],
        });
        const updateDetailTableIdentity = (table: any, detail: any) => {
            if (!isFunctionalKvTable(table)) return buildDetailTable(detail);
            const leftCode = table.headers?.[0]?.code;
            const rightCode = table.headers?.[1]?.code;
            const key = normalizeReqDetailKey(detail?.req_detail_key);
            return {
                ...table,
                ...(key ? { req_detail_key: key } : {}),
                rows: (table.rows || []).map((row: any) => {
                    const label = normalizeCellText(row?.[leftCode]);
                    const keyed = key ? { ...row, [REQ_DETAIL_KEY_FIELD]: key, req_detail_key: key } : { ...row };
                    if (label.includes("需求编号")) return { ...keyed, [rightCode]: detail.code || "" };
                    if (label.includes("需求名称")) return { ...keyed, [rightCode]: detail.name || detail.sub_function || detail.function || detail.module || "" };
                    return keyed;
                }),
            };
        };
        const findReqDetailRoot = (items: TreeNode[]): TreeNode | undefined => {
            const rootName = (node: TreeNode) => normalizeTitle(stripHeadingNo(node.title));
            const functionRow = (otherRows.length ? otherRows : (data.srsOtherReqData || [])).find((row: any) => {
                const moduleName = normalizeTitle(row?.module);
                const role = normalizeTitle(row?.design_role);
                if (moduleName === "图像显示" || role === "NeoViewer") return true;
                return role === "功能设计" || role === "function";
            });
            if (!functionRow) return undefined;
            const functionModule = normalizeTitle(functionRow?.module);
            const functionCode = normalizeSrsCodeForSync(functionRow?.srs_code || functionRow?.code);
            const topLevel = (items || []).filter((node) => getDepth(node.title) === 1);
            if (functionModule) {
                const byName = topLevel.find((node) => rootName(node) === functionModule);
                if (byName) return byName;
            }
            if (!functionCode) return undefined;
            return topLevel.find((node) => {
                const nodeCode = normalizeSrsCodeForSync(
                    (node as any).srs_code
                    || extractSrsCodeFromTable((node as any).table)
                    || String(node.text || "").match(/SRS-[A-Za-z]+\d+-\d+/)?.[0]
                    || "",
                );
                return nodeCode === functionCode;
            });
        };
        const findDirectChildByTitle = (items: TreeNode[], title: string, rootPrefix: string): TreeNode | undefined => {
            const key = normalizeTitle(title);
            return (items || []).find((node) => {
                const prefix = getPrefix(node.title);
                if (prefix.startsWith(`${rootPrefix}.`) && prefix.split(".").length === 2 && normalizeTitle(stripHeadingNo(node.title)) === key) {
                    return true;
                }
                const isReqGeneratedNode = node.label === "__auto_req_group" ||
                    node.label === "__auto_req_detail" ||
                    isFunctionalKvTable(node.table) ||
                    (node.children || []).some((child) => child.label === "__auto_req_detail" || isFunctionalKvTable(child.table));
                return isReqGeneratedNode && getDepth(node.title) > 0 && normalizeTitle(stripHeadingNo(node.title)) === key;
            });
        };
        const minSrsCodeInNode = (node: TreeNode): string => {
            const ownCode = normalizeSrsCodeForSync((node as any).srs_code || extractSrsCodeFromTable((node as any).table));
            const childCodes = (node.children || []).map(minSrsCodeInNode).filter(Boolean);
            return [ownCode, ...childCodes].filter(Boolean).sort((left, right) =>
                left.localeCompare(right, undefined, { numeric: true })
            )[0] || "";
        };
        const isImportedPlaceholderTitle = (value?: string) => /^导入表格\d*$/.test(stripHeadingNo(value));
        const getReqNameFromTable = (table?: any) => {
            if (!isFunctionalKvTable(table)) return "";
            const leftCode = table.headers?.[0]?.code;
            const rightCode = table.headers?.[1]?.code;
            const row = (table.rows || []).find((item: any) => normalizeCellText(item?.[leftCode]).includes("需求名称"));
            return normalizeReqText(row?.[rightCode]);
        };
        const getStandardLeafName = (detail: any) => (
            normalizeReqText(detail?.sub_function || detail?.function)
        );
        const compareStandardReqCodes = (left?: string, right?: string) => {
            const leftText = normalizeSrsCodeForSync(left);
            const rightText = normalizeSrsCodeForSync(right);
            const leftMatched = leftText.match(/^SRS-([A-Z]+?)(\d+)-(\d+)$/);
            const rightMatched = rightText.match(/^SRS-([A-Z]+?)(\d+)-(\d+)$/);
            if (leftMatched && rightMatched) {
                if (leftMatched[1] !== rightMatched[1]) return leftMatched[1].localeCompare(rightMatched[1]);
                const leftGroup = parseInt(leftMatched[2], 10);
                const rightGroup = parseInt(rightMatched[2], 10);
                if (leftGroup !== rightGroup) return leftGroup - rightGroup;
                return parseInt(leftMatched[3], 10) - parseInt(rightMatched[3], 10);
            }
            if (!leftText && !rightText) return 0;
            if (!leftText) return 1;
            if (!rightText) return -1;
            return leftText.localeCompare(rightText);
        };
        const renumberTitle = (title: string, prefix: string) => {
            const name = stripHeadingNo(title);
            return name ? `${prefix} ${name}` : title;
        };
        const sortAndRenumberReqRoot = (root: TreeNode) => {
            const rootPrefixValue = getPrefix(root.title);
            if (!rootPrefixValue) return;
            const fixedChildren: TreeNode[] = [];
            const sortableChildren: TreeNode[] = [];
            (root.children || []).forEach((child) => {
                if (isFixedReqIntroSection(child)) {
                    fixedChildren.push(child);
                    return;
                }
                const code = minSrsCodeInNode(child);
                if (code) sortableChildren.push(child);
                else fixedChildren.push(child);
            });
            sortableChildren.sort((left, right) => minSrsCodeInNode(left).localeCompare(minSrsCodeInNode(right), undefined, { numeric: true }));
            const usedChildNos = new Set<number>();
            const normalizedFixedChildren = fixedChildren.map((child) => {
                if (rootPrefixValue === "7" && isFixedReqIntroSection(child)) {
                    usedChildNos.add(1);
                    const name = stripHeadingNo(child.title) || "要求";
                    return { ...child, title: renumberTitle(name, `${rootPrefixValue}.1`) };
                }
                const prefix = getPrefix(child.title);
                const matched = prefix.match(new RegExp(`^${rootPrefixValue.replace(/\./g, "\\.")}\\.(\\d+)$`));
                if (matched) usedChildNos.add(parseInt(matched[1], 10));
                return child;
            });
            if (rootPrefixValue === "7") {
                usedChildNos.add(1);
            }
            let nextNo = rootPrefixValue === "7" ? 2 : 1;
            const allocate = () => {
                while (usedChildNos.has(nextNo)) nextNo += 1;
                usedChildNos.add(nextNo);
                return nextNo;
            };
            const renumberChildren = (node: TreeNode, parentPrefix: string) => {
                const children = node.children || [];
                children.sort((left, right) => {
                    const leftCode = minSrsCodeInNode(left);
                    const rightCode = minSrsCodeInNode(right);
                    if (!leftCode && !rightCode) return 0;
                    if (!leftCode) return -1;
                    if (!rightCode) return 1;
                    return leftCode.localeCompare(rightCode, undefined, { numeric: true });
                });
                node.children = children.map((child, index) => {
                    const prefix = `${parentPrefix}.${index + 1}`;
                    const fallbackName = getReqNameFromTable((child as any).table);
                    const baseTitle = isImportedPlaceholderTitle(child.title) && fallbackName ? fallbackName : child.title;
                    const nextChild = { ...child, title: renumberTitle(baseTitle, prefix) };
                    renumberChildren(nextChild, prefix);
                    return nextChild;
                });
            };
            const renumberedSortable = sortableChildren.map((child) => {
                const prefix = `${rootPrefixValue}.${allocate()}`;
                const fallbackName = getReqNameFromTable((child as any).table);
                const baseTitle = isImportedPlaceholderTitle(child.title) && fallbackName ? fallbackName : child.title;
                const nextChild = { ...child, title: renumberTitle(baseTitle, prefix) };
                renumberChildren(nextChild, prefix);
                return nextChild;
            });
            root.children = [...normalizedFixedChildren, ...renumberedSortable].sort((left, right) => {
                const leftPrefix = getPrefix(left.title);
                const rightPrefix = getPrefix(right.title);
                const leftNo = parseInt(leftPrefix.split(".").pop() || "0", 10);
                const rightNo = parseInt(rightPrefix.split(".").pop() || "0", 10);
                return (Number.isFinite(leftNo) ? leftNo : 0) - (Number.isFinite(rightNo) ? rightNo : 0);
            });
        };
        const reqRoot = findReqDetailRoot(cloned);
        if (reqRoot) {
            reqRoot.children = prunePreviousChangeDetails(reqRoot.children || []);
        }
        if (!reqRoot) return cloned;
        const rootPrefix = getPrefix(reqRoot.title);
        const standardDetails = [...effectiveDetails]
            .filter((detail: any) => !String(detail?.type_code || "1") || ["1", ""].includes(String(detail?.type_code || "")))
            .sort((left, right) => compareStandardReqCodes(left?.code, right?.code));
        const changeDetails = effectiveDetails.filter((detail: any) => {
            const typeCode = String(detail?.type_code || "");
            return !!typeCode && !["1", "2"].includes(typeCode);
        });
        const detailByStandardName = new Map<string, any>();
        const detailByStandardKey = new Map<string, any>();
        standardDetails.forEach((detail: any) => {
            const leafName = getStandardLeafName(detail);
            const detailKey = normalizeReqDetailKey(detail?.req_detail_key);
            if (leafName && !detailByStandardName.has(normalizeTitle(leafName))) {
                detailByStandardName.set(normalizeTitle(leafName), detail);
            }
            if (detailKey) detailByStandardKey.set(detailKey, detail);
        });
        const hasFilledFunctionalDetail = (table: any) => {
            if (!isFunctionalKvTable(table)) return false;
            const leftCode = table.headers?.[0]?.code;
            const rightCode = table.headers?.[1]?.code;
            return (table.rows || []).some((row: any) => {
                const label = normalizeCellText(row?.[leftCode]);
                const value = normalizeReqText(row?.[rightCode]);
                return !!value && !label.includes("需求编号") && !label.includes("需求名称");
            });
        };
        const rebindStandardLeavesByKey = (items: TreeNode[], ancestors: TreeNode[] = []): TreeNode[] => (
            (items || []).map((node) => {
                const children = rebindStandardLeavesByKey(node.children || [], [...ancestors, node]);
                const isLeaf = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                if (!isLeaf || !isFunctionalKvTable(node.table)) return { ...node, children };
                const nodeKey = normalizeReqDetailKey(node.req_detail_key || getTableReqDetailKey(node.table));
                const keyDetail = nodeKey ? detailByStandardKey.get(nodeKey) : undefined;
                if (!keyDetail) return { ...node, children };
                const nextName = getStandardLeafName(keyDetail);
                const titlePrefix = String(node.title || "").trim().match(/^(\d+(?:\.\d+)*)\s+/)?.[1] || "";
                return {
                    ...node,
                    children,
                    srs_code: normalizeSrsCodeForSync(keyDetail?.code),
                    req_detail_key: nodeKey,
                    ...(nextName && titlePrefix ? { title: renumberTitle(nextName, titlePrefix) } : {}),
                    table: updateDetailTableIdentity(node.table, keyDetail),
                };
            })
        );
        reqRoot.children = rebindStandardLeavesByKey(reqRoot.children || []);
        collectExistingReqDetails(cloned);
        const findStandardLeafByCode = (items: TreeNode[], targetCode: string): TreeNode | undefined => {
            for (const node of items || []) {
                const isLeaf = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                const nodeCode = normalizeSrsCodeForSync(node.srs_code || extractSrsCodeFromTable(node.table));
                if (isLeaf && nodeCode === targetCode) return node;
                const found = findStandardLeafByCode(node.children || [], targetCode);
                if (found) return found;
            }
            return undefined;
        };
        // 打开/导入文档：只修正已有功能描述节点的编号/名称绑定，不在第 7 章追加新层级（避免与 Word 导入结构重复）。
        standardDetails.forEach((detail) => {
            const code = normalizeSrsCodeForSync(detail?.code);
            const detailKey = normalizeReqDetailKey(detail?.req_detail_key);
            if (!code) return;
            let existingNode = detailKey ? detailNodeByKey.get(detailKey) : undefined;
            if (!existingNode) existingNode = findStandardLeafByCode(cloned, code);
            if (!existingNode) return;
            const nextName = getStandardLeafName(detail);
            const titlePrefix = String(existingNode.title || "").trim().match(/^(\d+(?:\.\d+)*)\s+/)?.[1] || "";
            const tableSource = isFunctionalKvTable(existingNode.table) ? existingNode.table : undefined;
            Object.assign(existingNode, {
                ...(nextName && titlePrefix ? { title: renumberTitle(nextName, titlePrefix) } : {}),
                srs_code: code,
                req_detail_key: detailKey || existingNode.req_detail_key || "",
                label: "__auto_req_detail",
                table: tableSource
                    ? updateDetailTableIdentity(tableSource, detail)
                    : buildDetailTable(detail),
            });
            if (detailKey) detailNodeByKey.set(detailKey, existingNode);
            activeCodeSet.add(code);
            codeSet.add(code);
        });
        collectExistingReqDetails(cloned);
        const standardReqCodes = new Set(
            standardDetails.map((detail: any) => normalizeSrsCodeForSync(detail?.code)).filter(Boolean),
        );
        changeDetails.forEach((detail) => {
            const code = normalizeSrsCodeForSync(detail?.code);
            if (!code || standardReqCodes.has(code)) return;
            const detailKey = normalizeReqDetailKey(detail?.req_detail_key);
            const moduleText = normalizeReqText(detail?.module || detail?.name || detail?.function || detail?.code) || code;
            const functionText = normalizeReqText(detail?.function);
            const subFunctionText = normalizeReqText(detail?.sub_function);
            const detailMatchesNodePath = (
                node: TreeNode,
                ancestors: TreeNode[],
                nodeCode: string,
            ) => {
                if (normalizeSrsCodeForSync(nodeCode) !== code) return false;
                const pathNames = new Set(
                    [...ancestors, node]
                        .map((item) => normalizeTitle(stripHeadingNo(item.title)))
                        .filter(Boolean),
                );
                if (!pathNames.has(normalizeTitle(moduleText))) return false;
                if (functionText && !pathNames.has(normalizeTitle(functionText))) return false;
                if (subFunctionText && !pathNames.has(normalizeTitle(subFunctionText))) return false;
                return true;
            };
            const removeExistingReqDetailForReuse = (items: TreeNode[], ancestors: TreeNode[] = []): TreeNode | undefined => {
                for (let index = 0; index < (items || []).length; index += 1) {
                    const node: any = items[index];
                    const nodeCode = normalizeSrsCodeForSync(node.srs_code || extractSrsCodeFromTable(node.table));
                    const nodeKey = normalizeReqDetailKey(node.req_detail_key || getTableReqDetailKey(node.table));
                    const isReqDetailNode = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                    if (isReqDetailNode && (
                        (detailKey && nodeKey === detailKey) ||
                        (nodeCode === code && hasFilledFunctionalDetail(node.table)) ||
                        detailMatchesNodePath(node, ancestors, nodeCode)
                    )) {
                        return items.splice(index, 1)[0];
                    }
                    const found = removeExistingReqDetailForReuse(node.children || [], [...ancestors, node]);
                    if (found) return found;
                }
                return undefined;
            };
            const existingNodeToMove = removeExistingReqDetailForReuse(cloned);
            let moduleNode = findDirectChildByTitle(reqRoot.children || [], moduleText, rootPrefix);
            if (!moduleNode) {
                moduleNode = makeNode(`${rootPrefix}.${nextChildNo(reqRoot.children || [], rootPrefix)} ${moduleText}`, reqRoot);
                reqRoot.children = [...(reqRoot.children || []), moduleNode];
            }
            let target = moduleNode;
            if (functionText) {
                const modulePrefix = getPrefix(moduleNode.title);
                let functionNode = (moduleNode.children || []).find((child) => normalizeTitle(stripHeadingNo(child.title)) === normalizeTitle(functionText));
                if (!functionNode) {
                    functionNode = makeNode(`${modulePrefix}.${nextChildNo(moduleNode.children || [], modulePrefix)} ${functionText}`, moduleNode);
                    moduleNode.children = [...(moduleNode.children || []), functionNode];
                }
                target = functionNode;
            }
            if (subFunctionText) {
                const functionPrefix = getPrefix(target.title);
                let subNode = (target.children || []).find((child) => normalizeTitle(stripHeadingNo(child.title)) === normalizeTitle(subFunctionText));
                if (!subNode) {
                    subNode = makeNode(`${functionPrefix}.${nextChildNo(target.children || [], functionPrefix)} ${subFunctionText}`, target);
                    target.children = [...(target.children || []), subNode];
                }
                target = subNode;
            }
            const attachReqDetailToTarget = (existingNode?: TreeNode) => {
                const targetCode = normalizeSrsCodeForSync(target.srs_code || extractSrsCodeFromTable(target.table));
                const preserveTargetTable = !existingNode &&
                    isFunctionalKvTable(target.table) &&
                    targetCode === code &&
                    hasFilledFunctionalDetail(target.table);
                const tableSource = existingNode?.table || (preserveTargetTable ? target.table : undefined);
                Object.assign(target, {
                    ...(existingNode ? { id: existingNode.id, n_id: existingNode.n_id } : {}),
                    srs_code: code,
                    req_detail_key: detailKey,
                    label: "__auto_req_detail",
                    text: existingNode?.text || (preserveTargetTable ? target.text : "") || "",
                    table: tableSource
                        ? updateDetailTableIdentity(tableSource, detail)
                        : buildDetailTable(detail),
                    children: (target.children || []).filter((child: any) => child.id !== existingNode?.id),
                });
            };
            if (existingNodeToMove) {
                attachReqDetailToTarget(existingNodeToMove);
            } else {
                attachReqDetailToTarget();
            }
            activeCodeSet.add(code);
        });
        if (changeDetails.length > 0) {
            sortAndRenumberReqRoot(reqRoot);
        }
        return pruneEmptyReqChapterShells(cloned);
    };
    const buildActiveReqDetailCodeSets = (srsTableState: { srsTableData?: any[]; srsChangeTables?: any[] }) => {
        const standardKeyByCode = new Map<string, string>();
        (srsTableState.srsTableData || []).forEach((item: any) => {
            const code = normalizeSrsCodeForSync(item?.srs_code || item?.code || "");
            if (code && item?.id) {
                standardKeyByCode.set(code, `reqd_${item.id}`);
            }
        });
        const standardCodes = new Set(
            (srsTableState.srsTableData || [])
                .map((item: any) => normalizeSrsCodeForSync(item?.srs_code || item?.code || ""))
                .filter(Boolean),
        );
        const changeCodes = new Set(
            (srsTableState.srsChangeTables || [])
                .flatMap((table: any) => (table.data || []).map((item: any) => normalizeSrsCodeForSync(item?.srs_code || item?.code || "")))
                .filter(Boolean),
        );
        return {
            standardCodes,
            changeCodes,
            allCodes: new Set([...standardCodes, ...changeCodes]),
            standardKeyByCode,
        };
    };
    const rebindNodeReqDetailKey = (node: any, nextKey: string) => {
        if (!nextKey) return node;
        const table = node.table;
        let nextTable = table;
        if (isFunctionalKvTable(table)) {
            nextTable = {
                ...table,
                req_detail_key: nextKey,
                rows: (table.rows || []).map((row: any) => ({
                    ...row,
                    [REQ_DETAIL_KEY_FIELD]: nextKey,
                    req_detail_key: nextKey,
                })),
            };
        }
        return { ...node, req_detail_key: nextKey, table: nextTable };
    };
    const findFunctionDesignRoot = (items: TreeNode[], otherRows: any[] = []): TreeNode | undefined => {
        const stripName = (value?: string) => normalizeReqText(String(value || "").replace(/^\d+(?:\.\d+)*(?:\s+|(?=\D|$))/, "")).replace(/\s+/g, "");
        const depthOf = (value?: string) => {
            const matched = String(value || "").trim().match(/^(\d+(?:\.\d+)*)(?:\s+|(?=\D|$))/);
            return matched ? matched[1].split(".").length : 0;
        };
        const source = otherRows.length ? otherRows : (data.srsOtherReqData || []);
        const functionRow = source.find((row: any) => {
            const moduleName = stripName(row?.module);
            const role = stripName(row?.design_role);
            if (moduleName === "图像显示" || role === "NeoViewer") return true;
            return role === "功能设计" || role === "function";
        });
        if (!functionRow) return undefined;
        const functionModule = stripName(functionRow?.module);
        const functionCode = normalizeSrsCodeForSync(functionRow?.srs_code || functionRow?.code);
        const topLevel = (items || []).filter((node) => depthOf(node.title) === 1);
        if (functionModule) {
            const byName = topLevel.find((node) => stripName(node.title) === functionModule);
            if (byName) return byName;
        }
        if (!functionCode) return undefined;
        return topLevel.find((node) => normalizeSrsCodeForSync(
            (node as any).srs_code
            || extractSrsCodeFromTable((node as any).table)
            || String(node.text || "").match(/SRS-[A-Za-z]+\d+-\d+/)?.[0]
            || "",
        ) === functionCode);
    };
    const pruneDeletedChangeReqChapters = (
        tree: TreeNode[],
        deletedRows: any[],
        codeSets: {
            standardCodes: Set<string>;
            changeCodes: Set<string>;
            allCodes: Set<string>;
            standardKeyByCode: Map<string, string>;
        },
        otherRows: any[] = [],
    ): TreeNode[] => {
        const deletedCodes = new Set((deletedRows || []).map((row: any) => normalizeSrsCodeForSync(row?.srs_code || row?.code)).filter(Boolean));
        const deletedKeys = new Set((deletedRows || []).map((row: any) => row?.id ? `change_reqd_${row.id}` : "").filter(Boolean));
        const getDepth = (value?: string) => {
            const matched = String(value || "").trim().match(/^(\d+(?:\.\d+)*)\s+/);
            return matched ? matched[1].split(".").length : 0;
        };
        const stripHeadingNo = (value?: string) => String(value || "").trim().replace(/^\d+(?:\.\d+)*\s*/, "");
        const isEmptyGeneratedHeading = (node: any) => (
            getDepth(node?.title) > 1 &&
            normalizeReqText(stripHeadingNo(node?.title)) !== "要求" &&
            !normalizeReqText(node?.text) &&
            !node?.img_url &&
            !isRenderableTable(node?.table) &&
            !(node?.children || []).length
        );
        const functionRoot = findFunctionDesignRoot(tree || [], otherRows);
        const isFunctionRootNode = (node: any) => !!functionRoot && (
            (!!functionRoot.id && node?.id === functionRoot.id)
            || (!!functionRoot.n_id && node?.n_id === functionRoot.n_id)
        );
        const walk = (items: TreeNode[], insideReqRoot = false): TreeNode[] => (items || [])
            .map((node: any) => {
                const nextInsideReqRoot = insideReqRoot || isFunctionRootNode(node);
                let nextNode = {
                    ...node,
                    children: walk(node.children || [], nextInsideReqRoot),
                };
                if (!nextInsideReqRoot) return nextNode;
                const isReqDetailNode = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                const code = normalizeSrsCodeForSync(node.srs_code || (isFunctionalKvTable(node.table) ? extractSrsCodeFromTable(node.table) : ""));
                const key = normalizeReqDetailKey(node.req_detail_key || getTableReqDetailKey(node.table));
                if (isReqDetailNode && code && codeSets.standardCodes.has(code) && key.startsWith("change_reqd_")) {
                    const standardKey = codeSets.standardKeyByCode.get(code);
                    if (standardKey) {
                        nextNode = rebindNodeReqDetailKey(nextNode, standardKey);
                    }
                }
                return nextNode;
            })
            .filter((node: any) => {
                const nextInsideReqRoot = insideReqRoot || isFunctionRootNode(node);
                if (!nextInsideReqRoot) return true;
                const isReqDetailNode = node.label === "__auto_req_detail" || isFunctionalKvTable(node.table);
                const code = normalizeSrsCodeForSync(node.srs_code || (isFunctionalKvTable(node.table) ? extractSrsCodeFromTable(node.table) : ""));
                const key = normalizeReqDetailKey(node.req_detail_key || getTableReqDetailKey(node.table));
                if (isReqDetailNode && key && deletedKeys.has(key) && code && codeSets.standardCodes.has(code)) {
                    return true;
                }
                if (isReqDetailNode && key && deletedKeys.has(key)) return false;
                if (isReqDetailNode && key.startsWith("change_reqd_") && code && !codeSets.changeCodes.has(code)) {
                    return codeSets.standardCodes.has(code);
                }
                if (isReqDetailNode && node.label === "__auto_req_detail" && code && !codeSets.changeCodes.has(code) && !codeSets.standardCodes.has(code)) {
                    return false;
                }
                if (isReqDetailNode && code && deletedCodes.has(code) && !codeSets.allCodes.has(code)) return false;
                if (node.label === "__auto_req_group" && isEmptyGeneratedHeading(node)) return false;
                return true;
            });
        return walk(tree || []);
    };

    // 加载产品相关的 RCM 列表（用于章节 RCM 选择控件）
    const loadProductRcm = (productId?: number) => {
        if (!productId) {
            dispatch({ rcmOptions: [] });
            return;
        }
        ApiProdRcm.list_prod_rcm({
            prod_id: productId,
            page_index: 0,
            page_size: 10000,
        }).then((res: any) => {
            if (res.code === ApiProdRcm.C_OK) {
                const rcmOptions = (res.data?.rows || []).map((item: any) => ({
                    value: item.rcm_id,
                    label: item.code,
                    description: item.description || "",
                }));
                dispatch({ rcmOptions });
            } else {
                dispatch({ rcmOptions: [] });
            }
        }).catch(() => {
            dispatch({ rcmOptions: [] });
        });
    };

    useEffect(() => {
        if (isReadOnly) {
            dispatch({ rcmOptions: [] });
            return;
        }
        loadProductRcm(displayProductId ? Number(displayProductId) : undefined);
    }, [displayProductId, isReadOnly]);

    // 新增：仅自动同步「产品名称 / 产品型号」单行字段，适用范围沿用上方 applyProductScopeToTree，不改动
    const replaceLabeledLineInText = (text: string, label: string, value: string): string => {
        const raw = String(text || "");
        if (!raw.trim() || !value) return raw;
        const normalized = raw.replace(/\r/g, "");
        const marker = new RegExp(`(${label}\\s*[：:]\\s*)`);
        const markerMatch = marker.exec(normalized);
        if (!markerMatch || markerMatch.index < 0) return raw;
        const markerText = markerMatch[1] || "";
        const valueStart = markerMatch.index + markerText.length;
        const rest = normalized.slice(valueStart);
        const nlIdx = rest.search(/[\n\r]/);
        const valueEnd = nlIdx >= 0 ? valueStart + nlIdx : normalized.length;
        const current = normalized.slice(valueStart, valueEnd).trim();
        if (current === value) return raw;
        const nextText = `${normalized.slice(0, valueStart)}${value}${normalized.slice(valueEnd)}`;
        return nextText === normalized ? raw : nextText;
    };
    const applyProductBasicInfoToTree = (nodes: TreeNode[], product?: any): { nodes: TreeNode[]; changed: boolean } => {
        if (!Array.isArray(nodes) || !product) return { nodes, changed: false };
        const name = String(product.name ?? "").trim();
        const model = String(product.type_code ?? "").trim();
        let changed = false;
        const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
            const children = walk((node.children || []) as TreeNode[]);
            const nextNode = { ...node, children };
            let text = String(nextNode.text || "");
            const afterName = replaceLabeledLineInText(text, "产品名称", name);
            if (afterName !== text) { text = afterName; changed = true; }
            const afterModel = model
                ? replaceLabeledLineInText(text, "产品型号", model)
                : text.replace(/\r/g, "").split("\n").filter((line) => !/^\s*产品型号\s*[：:]/.test(line)).join("\n");
            if (afterModel !== text) { text = afterModel; changed = true; }
            nextNode.text = text;
            return nextNode;
        });
        return { nodes: walk(nodes), changed };
    };
    // 新增：全文产品名称同步（程序推断旧名 + 负向先行防重复，幂等、不写库；推断不出旧名则不动）
    const collectTreeText = (nodes: TreeNode[]): string => {
        const chunks: string[] = [];
        const walk = (items: TreeNode[]) => (items || []).forEach((n) => {
            chunks.push(String((n as any).text || ""));
            walk((n.children || []) as TreeNode[]);
        });
        walk(nodes || []);
        return chunks.join("\n");
    };
    const inferPreviousProductName = (nodes: TreeNode[], currentName: string): string => {
        const allText = collectTreeText(nodes);
        const candidates = Array.from(new Set([
            currentName.replace(/[0-9０-９]+$/, ""),
            currentName.replace(/[A-Za-z0-9０-９._\-（）()]+$/, ""),
        ].map((s) => s.trim()).filter((s) => s && s !== currentName && s.length >= 4 && currentName.startsWith(s))));
        return candidates.find((c) => allText.includes(c)) || "";
    };
    const applyProductNameAcrossTree = (nodes: TreeNode[], product?: any): { nodes: TreeNode[]; changed: boolean } => {
        if (!Array.isArray(nodes) || !product) return { nodes, changed: false };
        const currentName = String(product.name ?? "").trim();
        if (!currentName) return { nodes, changed: false };
        const previousName = inferPreviousProductName(nodes, currentName);
        if (!previousName || previousName === currentName || !currentName.startsWith(previousName)) {
            return { nodes, changed: false };
        }
        const suffix = currentName.slice(previousName.length);
        if (!suffix) return { nodes, changed: false };
        const escapeReg = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp(`${escapeReg(previousName)}(?!${escapeReg(suffix)})`, "g");
        let changed = false;
        const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
            const children = walk((node.children || []) as TreeNode[]);
            const nextNode = { ...node, children };
            const text = String(nextNode.text || "");
            if (text) {
                const replaced = text.replace(pattern, currentName);
                if (replaced !== text) { nextNode.text = replaced; changed = true; }
            }
            return nextNode;
        });
        return { nodes: walk(nodes), changed };
    };
    useEffect(() => {
        const scopeResult = applyProductScopeToTree(data.treeStructure as TreeNode[], currentProduct);
        const basicResult = applyProductBasicInfoToTree(scopeResult.nodes as TreeNode[], currentProduct);
        const nameResult = applyProductNameAcrossTree(basicResult.nodes as TreeNode[], currentProduct);
        const overallResult = applyProductOverallDescToTree(nameResult.nodes as TreeNode[], currentProduct);
        if (scopeResult.changed || basicResult.changed || nameResult.changed || overallResult.changed) {
            treeStructureRef.current = overallResult.nodes;
            dispatch({ treeStructure: overallResult.nodes });
        }
        const runtimeProductId = Number(displayProductId || 0);
        if (isReadOnly || !runtimeProductId || !(overallResult.nodes || []).length) return;
        let cancelled = false;
        applyRuntimeEnvToSrsTree(overallResult.nodes as TreeNode[], runtimeProductId).then((next) => {
            if (cancelled) return;
            if (JSON.stringify(next) === JSON.stringify(overallResult.nodes)) return;
            treeStructureRef.current = next;
            dispatch({ treeStructure: next });
        });
        return () => { cancelled = true; };
    }, [displayProductId, currentProduct?.scope, currentProduct?.name, currentProduct?.type_code, currentProduct?.overall_desc]);

    const applyVersionToCoverTable = (nodes: TreeNode[], version?: any): { nodes: TreeNode[]; changed: boolean } => {
        const ver = String(version ?? "");
        let changed = false;
        const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
            const children = walk((node.children || []) as TreeNode[]);
            let nextNode: TreeNode = { ...node, children };
            if (nextNode.table && isApprovalTable(nextNode)) {
                const rows = normalizeApprovalRows(nextNode).map((r: any) => ({ ...r }));
                const cur = String((rows[0] || {}).value2 ?? "");
                if (cur !== ver) {
                    rows[0] = { ...(rows[0] || {}), value2: ver };
                    nextNode = { ...nextNode, table: { ...nextNode.table, headers: approvalHeaders, rows } };
                    changed = true;
                }
            }
            return nextNode;
        });
        return { nodes: walk(nodes), changed };
    };
    const applyDeptToCoverTable = (nodes: TreeNode[], dept: string): { nodes: TreeNode[]; changed: boolean } => {
        const want = String(dept ?? "");
        if (!want) return { nodes, changed: false };
        let changed = false;
        const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
            const children = walk((node.children || []) as TreeNode[]);
            let nextNode: TreeNode = { ...node, children };
            if (nextNode.table && isApprovalTable(nextNode)) {
                const rows = normalizeApprovalRows(nextNode).map((r: any) => ({ ...r }));
                const cur = String((rows[0] || {}).value1 ?? "").trim();
                if (!cur) {
                    rows[0] = { ...(rows[0] || {}), value1: want };
                    nextNode = { ...nextNode, table: { ...nextNode.table, headers: approvalHeaders, rows } };
                    changed = true;
                }
            }
            return nextNode;
        });
        return { nodes: walk(nodes), changed };
    };
    const ensureChangeLogMinRows = (nodes: TreeNode[], minRows = 5): { nodes: TreeNode[]; changed: boolean } => {
        let changed = false;
        const walk = (items: TreeNode[]): TreeNode[] => (items || []).map((node) => {
            const children = walk((node.children || []) as TreeNode[]);
            let nextNode: TreeNode = { ...node, children };
            if (nextNode.table && isSrsChangeLogTableNode(nextNode)) {
                const rows = [...((nextNode.table as any).rows || [])];
                if (rows.length < minRows) {
                    while (rows.length < minRows) {
                        rows.push({ change_date: "", version_no: "", change_desc: "", changer: "", approver: "" });
                    }
                    nextNode = { ...nextNode, table: { ...nextNode.table, rows } as any };
                    changed = true;
                }
            }
            return nextNode;
        });
        return { nodes: walk(nodes), changed };
    };
    useEffect(() => {
        if (!(data.treeStructure as TreeNode[] || []).length) return;
        const verResult = applyVersionToCoverTable(data.treeStructure as TreeNode[], displayDocVersion);
        const deptResult = applyDeptToCoverTable(verResult.nodes, "产品部");
        const logResult = ensureChangeLogMinRows(deptResult.nodes, 5);
        if (verResult.changed || deptResult.changed || logResult.changed) {
            treeStructureRef.current = logResult.nodes;
            dispatch({ treeStructure: logResult.nodes });
        }
    }, [displayDocVersion, data.treeStructure]);

    useEffect(() => {
        if (!displayProductId || !(data.treeStructure as TreeNode[] || []).length) return;
        let cancelled = false;
        const productName = String(currentProduct?.name || "").trim();
        const siblingIds = productName
            ? (data.products as any[])
                .filter((p: any) => p?.id && p.id !== displayProductId && String(p.name || "").trim() === productName)
                .map((p: any) => p.id)
                .sort((a: number, b: number) => b - a)
            : [];
        Promise.all([
            ApiTimeline.list_timeline({ prod_id: displayProductId }).catch(() => null),
            ApiMember.list_project_member({ prod_id: displayProductId, page_index: 0, page_size: 1000 }).catch(() => null),
            ApiPersonSign.list_person_sign({ page_index: 0, page_size: 1000 }).catch(() => null),
            ...siblingIds.map((id: number) => ApiMember.list_project_member({ prod_id: id, page_index: 0, page_size: 1000 }).catch(() => null)),
        ]).then((results: any[]) => {
            if (cancelled) return;
            const [tl, mb, ps, ...siblingRes] = results;
            const rowsOf = (res: any) => (res && res.code === Api.C_OK ? ((res.data && res.data.rows) || []) : []);
            const tlRows = rowsOf(tl);
            const members = rowsOf(mb);
            const siblingMembers = siblingRes.flatMap(rowsOf);
            const signRows = rowsOf(ps);
            const signMap: Record<string, string> = {};
            signRows.forEach((s: any) => {
                if (s.name && s.sign_img) signMap[String(s.name).trim()] = s.sign_img;
            });
            const findIn = (list: any[], pred: (role: string) => boolean) => {
                const hit = list.find((m: any) => pred(String(m.role || "")) && String(m.name || "").trim());
                return hit ? String(hit.name || "").trim() : "";
            };
            const findRole = (pred: (role: string) => boolean) => findIn(members, pred);
            // 当前完整版本没有对应职能时，用同一产品名称下其它版本
            const findCoverRole = (pred: (role: string) => boolean) => findIn(members, pred) || findIn(siblingMembers, pred);
            const productManager = findCoverRole((r) => r.includes("产品经理"));
            const productOwner = findCoverRole((r) => r.includes("产品负责人"));
            const devLead = findRole((r) => r.includes("研发负责人"));
            const resolveSigner = (label: string) => {
                const who = label === "编制人" ? productManager : label === "审核人" || label === "批准人" ? productOwner : "";
                return who ? (signMap[who] || who) : "";
            };
            const versionNow = String(displayDocVersion || "");
            const coverToken = srsDocVersionToken(versionNow);
            const coverDate = coverToken
                ? computeSrsCoverDate(tlRows, versionNow)
                : computeSrsCoverDate(tlRows);
            const pickTestLead = () => {
                const names: string[] = [];
                members.forEach((m: any) => {
                    const role = String(m.role || "");
                    const name = String(m.name || "").trim();
                    if (!name || role.includes("用户") || !role.includes("测试") || names.includes(name)) return;
                    names.push(name);
                });
                if (!names.length) return "";
                if (names.length === 1) return names[0];
                return names.includes("宋月") ? "宋月" : "孙家旭";
            };
            const resolveReviewName = (role: string) => {
                const label = String(role || "").trim();
                if (label.includes("测试") && !label.includes("用户")) {
                    return pickTestLead();
                }
                const kws = SRS_REVIEW_ROLE_KWS[label] || [label];
                for (const kw of kws) {
                    const nm = findRole((r) => r.includes(kw));
                    if (nm) return nm;
                }
                return "";
            };
            const result = applyCoverRevisionAutofill(data.treeStructure as TreeNode[], {
                coverDate,
                version: versionNow,
                resolveSigner,
                reviser: productManager,
                approver: productOwner,
                revisionDate: (ver) => computeSrsCoverDate(tlRows, ver),
            });
            const reviewResult = applySrsReviewPersonAutofill(result.nodes, {
                coverDate,
                resolveName: resolveReviewName,
                resolveSign: (name: string) => (name ? (signMap[name] || "") : ""),
                approverName: devLead,
                approverSign: signMap[devLead] || "",
            });
            if (result.changed || reviewResult.changed) {
                treeStructureRef.current = reviewResult.nodes;
                dispatch({ treeStructure: reviewResult.nodes });
            }
        });
        return () => { cancelled = true; };
    }, [displayProductId, displayDocVersion, data.treeStructure, data.products, currentProduct?.name]);

    useEffect(() => {
        if (params.id || data.loading || !(data.treeStructure as TreeNode[] || []).length) return;
        const { nodes, changed } = ensureStandardTemplateChildren(data.treeStructure as TreeNode[]);
        const reviewed = ensureReviewAppendix(nodes);
        const redistributed = redistributeDocReqRcms(reviewed.nodes);
        if (changed || reviewed.changed || redistributed.changed) {
            treeStructureRef.current = redistributed.nodes;
            dispatch({ treeStructure: redistributed.nodes });
        }
    }, [params.id, data.loading, data.treeStructure]);

    // 将后端数据转换为前端格式
    const parseTreeNode = (node: any): TreeNode => {
        const table = node.table;
        const tableName = String(table?.name || node.title || node.label || "").trim();
        const isChangeTableShell = /变更/.test(tableName);
        const hasHeaders = Array.isArray(table?.headers) && table.headers.length > 0;
        const hasRows = Array.isArray(table?.rows) && table.rows.length > 0;
        const hasCells = Array.isArray(table?.cells) && table.cells.length > 0;
        const hasValidTable = !!(
            table &&
            table.headers !== null &&
            table.rows !== null &&
            hasHeaders &&
            (hasRows || hasCells || isChangeTableShell)
        );
        let normalizedTable: any = hasValidTable ? table : {};
        if (
            hasValidTable &&
            isExportReqTable(table) &&
            isReqMainTable(table) &&
            !/变更/.test(tableName)
        ) {
            normalizedTable = flattenExportReqTable(table);
        }
        return {
            id: node.n_id || node.id || 0, // 使用后端的n_id作为前端的id
            doc_id: node.doc_id || 0,
            n_id: node.n_id || 0,
            p_id: node.p_id || 0,
            title: node.title || "",
            // 保留 srs_code：后端有该字段（含空字符串）则带上，用于“有该字段就显示输入框”
            ...(node.srs_code !== undefined && { srs_code: node.srs_code }),
            ...(node.rcm_codes !== undefined && { rcm_codes: node.rcm_codes }),
            text: /范围/.test(String(node.title || ""))
                ? repairScopeListLineBreaks(node.text || "")
                : (node.text || ""),
            ...(node.ref_type !== undefined && { ref_type: node.ref_type }),
            ...(node.img_url !== undefined && { img_url: node.img_url ?? "" }),
            // label 不展示，但需保留以便上传时传给后端
            ...(node.label !== undefined && { label: node.label ?? "" }),
            ...(node.req_detail_key !== undefined && { req_detail_key: node.req_detail_key ?? "" }),
            table: normalizedTable,
            children: (node.children || []).map((child: any) => parseTreeNode(child))
        };
    };

    const flattenTreeNodes = (nodes: TreeNode[]): TreeNode[] => {
        const result: TreeNode[] = [];
        const walk = (items: TreeNode[]) => {
            items.forEach((item) => {
                result.push(item);
                if (item.children?.length) walk(item.children);
            });
        };
        walk(nodes || []);
        return result;
    };

    const extractCoverTitleFromTree = (nodes: TreeNode[]): string => {
        const all = flattenTreeNodes(nodes);
        const exact = all.find((n) => /需求规格说明/.test((n.title || "").trim()));
        if (exact?.title) return exact.title.trim();
        const firstChinese = all.find((n) => /[\u4e00-\u9fff]/.test((n.title || "").trim()) && (n.title || "").trim().length <= 20);
        return (firstChinese?.title || "").trim();
    };

    const extractFileNoFromTree = (nodes: TreeNode[]): string => {
        const all = flattenTreeNodes(nodes);
        const textPool = all
            .flatMap((n) => [n.title || "", n.text || ""])
            .filter(Boolean)
            .join("\n");
        const matches = textPool.match(/[A-Za-z0-9]{1,12}(?:-[A-Za-z0-9]{1,16}){3,}/g) || [];
        if (!matches.length) return "";
        return matches.sort((a, b) => b.length - a.length)[0] || "";
    };

    const isIncompleteFileNo = (value?: string) => {
        const v = (value || "").trim();
        return !v || v.length < 8 || !v.includes("-");
    };

    const buildSrsTableState = (reqRes: any, typeRes: any) => {
        if (reqRes.code !== Api.C_OK) {
            throw new Error(reqRes.msg || "加载SRS表数据失败");
        }
        const rows = reqRes.data?.rows || [];
        const mainData = rows
            .filter((item: any) => item.type_code === "1" && !String(item.code || "").startsWith("TMP-SRS-"))
            .map((item: any, index: number) => ({
                key: item.id || `main_${index}_${Date.now()}`,
                id: item.id,
                doc_id: item.doc_id,
                srs_code: item.code || "",
                module: normalizeReqText(item.module),
                function: normalizeReqText(item.function),
                sub_function: normalizeReqText(item.sub_function),
                location: item.location || "",
                type_code: item.type_code || "1",
            }));
        const otherData = rows
            .filter((item: any) => item.type_code === "2")
            .map((item: any, index: number) => ({
                key: item.id || `other_${index}_${Date.now()}`,
                id: item.id,
                doc_id: item.doc_id,
                srs_code: item.code || "",
                module: item.module || "",
                location: item.location || "",
                design_role: item.design_role || "",
                type_code: item.type_code || "2",
            }));

        const typeRows = typeRes.code === ApiSrsType.C_OK ? (typeRes.data?.rows || []) : [];
        const isBaseReq = (r: any) => r?.type_code === "1" || r?.type_code === "2";
        const toChangeRow = (reqItem: any, keyPrefix: string, reqIndex: number) => ({
            key: reqItem.id || `${keyPrefix}_${reqIndex}_${Date.now()}`,
            id: reqItem.id,
            doc_id: reqItem.doc_id,
            srs_code: reqItem.code || "",
            module: normalizeReqText(reqItem.module),
            function: normalizeReqText(reqItem.function),
            sub_function: normalizeReqText(reqItem.sub_function),
            location: reqItem.location || "",
            type_code: reqItem.type_code || "",
        });
        const allChangeRows = rows.filter((reqItem: any) => !isBaseReq(reqItem));
        const groupedByType = new Map<string, any[]>();
        allChangeRows.forEach((reqItem: any) => {
            const code = String(reqItem.type_code || "");
            if (!code) return;
            const list = groupedByType.get(code) || [];
            list.push(reqItem);
            groupedByType.set(code, list);
        });
        const getTypeSortKey = (item: any) => {
            const createTime = item?.create_time ? new Date(item.create_time).getTime() : 0;
            if (Number.isFinite(createTime) && createTime > 0) return createTime;
            return Number(item?.id || 0);
        };
        const sortedTypeRows = typeRows
            .filter((item: any) => !isBaseChangeTypeCode(item?.type_code))
            .sort((left: any, right: any) => getTypeSortKey(left) - getTypeSortKey(right));
        const seenTypeCodes = new Set<string>();
        const changeTablesData = sortedTypeRows.reduce((result: any[], item: any, index: number) => {
            const code = String(item.type_code || "");
            if (!code || seenTypeCodes.has(code)) return result;
            seenTypeCodes.add(code);
            const tableRows = sortSrsReqRowsByCode((groupedByType.get(code) || []).map((reqItem: any, reqIndex: number) =>
                toChangeRow(reqItem, `change_${code || index}`, reqIndex)
            ));
            result.push({
                id: item.id || `change_${code || index}`,
                title: item.type_name || `变更表${index + 1}`,
                type_code: code,
                create_time: item.create_time,
                data: tableRows,
            });
            return result;
        }, []);
        const orphanTypeCodes = [...groupedByType.keys()]
            .filter((code) => !seenTypeCodes.has(code))
            .sort((left, right) => {
                const minReqIdForType = (code: string) => {
                    const ids = (groupedByType.get(code) || []).map((item: any) => Number(item?.id || 0)).filter((id) => id > 0);
                    return ids.length ? Math.min(...ids) : Number.MAX_SAFE_INTEGER;
                };
                return minReqIdForType(left) - minReqIdForType(right);
            });
        orphanTypeCodes.forEach((code) => {
            seenTypeCodes.add(code);
            const reqItems = groupedByType.get(code) || [];
            const tableRows = sortSrsReqRowsByCode(reqItems.map((reqItem: any, reqIndex: number) =>
                toChangeRow(reqItem, `change_${code}`, reqIndex)
            ));
            changeTablesData.push({
                id: `change_${code}`,
                title: "变更需求",
                type_code: code,
                data: tableRows,
            });
        });

        return { srsTableData: sortSrsReqRowsByCode(mainData), srsOtherReqData: sortSrsReqRowsByCode(otherData), srsChangeTables: sortSrsChangeTables(changeTablesData) };
    };

    const fetchSrsTableState = async (docId: number) => {
        const [reqRes, typeRes]: any[] = await Promise.all([
            ApiSrsReq.list_srs_req({
                doc_id: docId,
                page_index: 0,
                page_size: 10000,
            }),
            ApiSrsType.list_srs_type({
                doc_id: docId,
                page_index: 0,
                page_size: 10000,
            }),
        ]);
        return buildSrsTableState(reqRes, typeRes);
    };
    // Word 导入后立即进编辑页时，srs_req 可能尚未可读；短重试避免首屏空表/合并态。
    const fetchSrsTableStateWithRetry = async (docId: number, attempts = 4, intervalMs = 250) => {
        let latest = { srsTableData: [] as any[], srsOtherReqData: [] as any[], srsChangeTables: [] as any[] };
        for (let index = 0; index < attempts; index += 1) {
            latest = await fetchSrsTableState(docId);
            if ((latest.srsTableData || []).length > 0 || index === attempts - 1) {
                return latest;
            }
            await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
        return latest;
    };

    const buildReqDetailsForTreeSync = (srsTableState: { srsTableData: any[]; srsChangeTables: any[] }) => {
        const getReqIdentityKey = (item: any) => [
            normalizeSrsCodeForSync(item?.srs_code || item?.code || ""),
            normalizeReqText(item?.module),
            normalizeReqText(item?.function),
            normalizeReqText(item?.sub_function),
        ].join("|");
        const standardReqKeyByIdentity = new Map<string, string>();
        (srsTableState.srsTableData || []).forEach((item: any) => {
            const key = getReqIdentityKey(item);
            if (key.replace(/\|/g, "") && item?.id) {
                standardReqKeyByIdentity.set(key, `reqd_${item.id}`);
            }
        });
        return [
            ...(srsTableState.srsTableData || []).map((item: any) => ({
                code: normalizeSrsCodeForSync(item?.srs_code || item?.code || ""),
                name: normalizeReqText(item?.sub_function || item?.function || item?.module),
                module: normalizeReqText(item?.module),
                function: normalizeReqText(item?.function),
                sub_function: normalizeReqText(item?.sub_function),
                type_code: "1",
                req_detail_key: item?.id ? `reqd_${item.id}` : "",
            })),
            ...(srsTableState.srsChangeTables || []).flatMap((changeTable: any) => (changeTable.data || []).map((item: any) => {
                const identityKey = getReqIdentityKey(item);
                const reqId = item?.id || 0;
                const typeCode = item?.type_code || changeTable?.type_code;
                const isChangeType = !!String(typeCode || "") && !["1", "2"].includes(String(typeCode || ""));
                return {
                    code: normalizeSrsCodeForSync(item?.srs_code || item?.code || ""),
                    name: normalizeReqText(item?.sub_function || item?.function || item?.module),
                    module: normalizeReqText(item?.module),
                    function: normalizeReqText(item?.function),
                    sub_function: normalizeReqText(item?.sub_function),
                    type_code: typeCode,
                    req_detail_key: isChangeType && reqId
                        ? `change_reqd_${reqId}`
                        : (standardReqKeyByIdentity.get(identityKey) || ""),
                };
            })),
        ].filter((item: any) => item.code);
    };

    const FIXED_TEMPLATE_SECTIONS: Record<string, string> = {
        "1.4": "参考法规和标准",
        "2.1": "软件总体描述",
        "2.2": "物理拓扑图",
        "2.3": "系统结构图",
        "2.4": "运行环境",
        "2.5": "数据库要求",
        "2.6": "算法和数据要求",
        "2.7": "性能要求",
    };
    const extractSrsCodeFromNodeText = (text?: string) => {
        const matched = String(text || "").match(/SRS-[A-Z]+\d+-\d+/i);
        return matched?.[0] || "";
    };
    const isFixedSectionCompatibleCode = (code?: string, headingNo?: string) => {
        const normalized = normalizeSrsCodeForSync(code);
        if (!normalized || !headingNo) return false;
        if (headingNo.split(".")[0] === "2") {
            return /^SRS-RCN30[02]-/i.test(normalized);
        }
        return true;
    };
    const resolveFixedSectionSrsCode = (node: TreeNode, headingNo: string, otherReqCode?: string) => {
        const normalizedOther = normalizeSrsCodeForSync(otherReqCode || "");
        if (normalizedOther) return normalizedOther;
        const candidates = [node.srs_code ?? undefined, extractSrsCodeFromNodeText(node.text)]
            .map((value) => normalizeSrsCodeForSync(value))
            .filter(Boolean);
        return candidates.find((code) => isFixedSectionCompatibleCode(code, headingNo)) || "";
    };
    const otherReqSyncOptions = {
        fixedTemplateSections: FIXED_TEMPLATE_SECTIONS,
        resolveSrsCode: (node: TreeNode, headingNo: string, otherReqCode?: string) => (
            resolveFixedSectionSrsCode(node, headingNo, otherReqCode)
        ),
        isCodeCompatible: (code: string, headingNo: string) => isFixedSectionCompatibleCode(code, headingNo),
    };

    // 第 7 章固定层级：模块=二级、功能=三级、子功能=四级。
    // 与 TreeStructure 里保存需求表时的归位保持一致，否则顶栏保存会用这里的结果覆盖掉正确层级。
    const normalizeReqChapterHierarchyByTable = (tree: TreeNode[], mainRows: any[] = [], otherRows: any[] = []): TreeNode[] => {
        const rows = (mainRows || [])
            .map((row: any) => ({
                code: normalizeSrsCodeForSync(row?.srs_code || row?.code),
                module: normalizeReqText(row?.module),
                function: normalizeReqText(row?.function),
                sub_function: normalizeReqText(row?.sub_function),
            }))
            .filter((row: any) => row.code && (row.module || row.function || row.sub_function) && !/算法/.test(row.module));
        if (!rows.length) return tree || [];
        const cloned: TreeNode[] = JSON.parse(JSON.stringify(tree || []));
        const headingOf = (title?: string) => String(title || "").trim().match(/^(\d+(?:\.\d+)*)/)?.[1] || "";
        const nameOf = (title?: string) => String(title || "").trim().replace(/^\d+(?:\.\d+)*\s*/, "").trim();
        const compactName = (value?: string) => nameOf(value).replace(/\s+/g, "");
        const functionRow = (otherRows || []).find((row: any) => {
            const moduleName = compactName(row?.module);
            const role = compactName(row?.design_role);
            if (moduleName === "图像显示") return true;
            return role === "功能设计" || role === "function" || role === "NeoViewer";
        });
        const functionName = compactName(functionRow?.module);
        const reqRoot = functionName
            ? (cloned || []).find((node) => headingOf(node.title) && !headingOf(node.title).includes(".") && compactName(node.title) === functionName)
            : undefined;
        const reqRootName = reqRoot ? compactName(reqRoot.title) : "";
        if (!reqRoot || /^(图像接收|图像存储|图像处理)$/.test(reqRootName)) return cloned;
        const readCode = (node: any) => normalizeSrsCodeForSync(
            node?.srs_code || (isFunctionalKvTable(node?.table) ? extractSrsCodeFromTable(node?.table) : "")
        );
        const isDetail = (node: any) => (
            node?.label === "__auto_req_detail" || isFunctionalKvTable(node?.table) || !!readCode(node)
        );
        const standardCodes = new Set(rows.map((row) => row.code));
        const detailByCode = new Map<string, any>();
        const takeDetails = (list: any[]): any[] => (list || []).filter((node: any) => {
            const code = readCode(node);
            if (code && standardCodes.has(code) && isDetail(node)) {
                if (!detailByCode.has(code)) detailByCode.set(code, node);
                return false;
            }
            node.children = takeDetails(node.children || []);
            return true;
        });
        reqRoot.children = takeDetails(reqRoot.children || []);
        const nextNo = (children: any[], prefix: string) => {
            const escaped = prefix.replace(/\./g, "\\.");
            return (children || []).reduce((max: number, child: any) => {
                const matched = String(child.title || "").trim().match(new RegExp(`^${escaped}\\.(\\d+)`));
                return matched ? Math.max(max, parseInt(matched[1], 10)) : max;
            }, 0) + 1;
        };
        const findOrCreate = (parent: any, name: string) => {
            const prefix = headingOf(parent.title) || "7";
            parent.children = parent.children || [];
            const existing = (parent.children || []).find((child: any) => (
                String(child.title || "").trim().startsWith(`${prefix}.`) && nameOf(child.title) === name
            ));
            if (existing) return existing;
            const node: any = {
                id: Date.now() + Math.floor(Math.random() * 100000),
                doc_id: params.id ? parseInt(params.id) : 0,
                n_id: 0,
                p_id: parent.n_id || 0,
                title: `${prefix}.${nextNo(parent.children, prefix)} ${name}`,
                text: "",
                label: "__auto_req_group",
                table: null,
                children: [],
            };
            parent.children = [...parent.children, node];
            return node;
        };
        const placeDetail = (parent: any, name: string, detailNode: any) => {
            const prefix = headingOf(parent.title) || "7";
            parent.children = parent.children || [];
            detailNode.title = `${prefix}.${nextNo(parent.children, prefix)} ${name}`;
            parent.children = [...parent.children, detailNode];
        };
        const functionalCodes = new Set<string>(detailByCode.keys());
        const walkFunctionalCodes = (list: any[]) => {
            (list || []).forEach((node: any) => {
                const code = readCode(node);
                const isLeaf = node?.label === "__auto_req_detail" || isFunctionalKvTable(node?.table);
                if (code && isLeaf) functionalCodes.add(code);
                walkFunctionalCodes(node.children || []);
            });
        };
        walkFunctionalCodes(cloned);
        const buildMissingDetailNode = (row: any) => ({
            id: Date.now() + Math.floor(Math.random() * 100000),
            doc_id: params.id ? parseInt(params.id) : 0,
            n_id: 0,
            p_id: 0,
            title: "",
            text: "",
            srs_code: row.code,
            label: "__auto_req_detail",
            table: {
                show_header: 0,
                headers: [
                    { code: "field", name: "字段" },
                    { code: "value", name: "内容" },
                ],
                rows: ["需求编号", "需求名称", "需求概述", "主参加者", "前置条件", "触发器", "事件流", "后置条件", "异常情况", "约束"].map((label) => ({
                    field: label,
                    value: label === "需求编号" ? row.code : (label === "需求名称" ? (row.sub_function || row.function || row.module || "") : ""),
                })),
            },
            children: [],
        });
        rows.forEach((row) => {
            const detailNode = detailByCode.get(row.code) || (!functionalCodes.has(row.code) ? buildMissingDetailNode(row) : undefined);
            if (!detailNode) return;
            functionalCodes.add(row.code);
            if (!row.function && !row.sub_function) {
                placeDetail(reqRoot, row.module, detailNode);
                return;
            }
            const moduleNode = row.module ? findOrCreate(reqRoot, row.module) : reqRoot;
            if (!row.sub_function) {
                placeDetail(moduleNode, row.function, detailNode);
                return;
            }
            const functionNode = row.function ? findOrCreate(moduleNode, row.function) : moduleNode;
            placeDetail(functionNode, row.sub_function, detailNode);
        });
        const hasTableContent = (table: any) => !!(
            table && Array.isArray(table.headers) && table.headers.length > 0 &&
            ((Array.isArray(table.rows) && table.rows.length > 0) || (Array.isArray(table.cells) && table.cells.length > 0))
        );
        const pruneEmpty = (list: any[]): any[] => (list || [])
            .map((node: any) => ({ ...node, children: pruneEmpty(node.children || []) }))
            .filter((node: any) => (
                (node.children || []).length > 0 ||
                !!String(node.text || "").trim() ||
                hasTableContent(node.table) ||
                !!node.img_url ||
                !!readCode(node)
            ));
        reqRoot.children = pruneEmpty(reqRoot.children || []);
        const minCode = (node: any): string => [
            readCode(node),
            ...(node.children || []).map((child: any) => minCode(child)),
        ].filter(Boolean).sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))[0] || "";
        const renumber = (node: any) => {
            const prefix = headingOf(node.title);
            const children = [...(node.children || [])];
            if (!prefix || !children.length) {
                children.forEach(renumber);
                return;
            }
            children.sort((left, right) => {
                const leftCode = minCode(left);
                const rightCode = minCode(right);
                if (!leftCode && !rightCode) return 0;
                if (!leftCode) return -1;
                if (!rightCode) return 1;
                return leftCode.localeCompare(rightCode, undefined, { numeric: true });
            });
            node.children = children.map((child: any, index: number) => {
                const name = nameOf(child.title);
                const next = { ...child, title: name ? `${prefix}.${index + 1} ${name}` : child.title };
                renumber(next);
                return next;
            });
        };
        const fillMissingTitles = (list: any[]) => {
            (list || []).forEach((node: any) => {
                fillMissingTitles(node.children || []);
                if (!isDetail(node) || nameOf(node.title)) return;
                const kv = isFunctionalKvTable(node.table) ? node.table : undefined;
                const leftCode = kv?.headers?.[0]?.code;
                const rightCode = kv?.headers?.[1]?.code;
                const nameRow = (kv?.rows || []).find((item: any) => String(item?.[leftCode] || "").includes("需求名称"));
                const reqName = normalizeReqText(nameRow?.[rightCode]);
                if (!reqName) return;
                const prefix = headingOf(node.title);
                node.title = prefix ? `${prefix} ${reqName}` : reqName;
            });
        };
        // 先补名字再重编号，否则补出来的标题没有章节号。
        fillMissingTitles(reqRoot.children || []);
        renumber(reqRoot);
        return cloned;
    };

    const syncTreeWithSrsTableState = (
        tree: TreeNode[],
        srsTableState: { srsTableData: any[]; srsOtherReqData: any[]; srsChangeTables: any[] },
        options?: { appendMissingChangeTables?: boolean },
    ): TreeNode[] => {
        const normalizedTree = normalizeChangeTableNodeTitles(tree || []);
        const treeAfterChangeTableSync = syncChangeReqTablesToTree(normalizedTree, srsTableState.srsChangeTables);
        const detailsForSync = buildReqDetailsForTreeSync(srsTableState);
        const synced = detailsForSync.length
            ? appendChangeReqDetailsToTree(treeAfterChangeTableSync, detailsForSync, srsTableState.srsOtherReqData || [])
            : treeAfterChangeTableSync;
        const pruned = dedupeChangeTableNodesInTree(
            flattenRedundantReqDetailLayers(pruneEmptyReqChapterShells(synced)),
        );
        const treeWithChangeTables = options?.appendMissingChangeTables
            ? appendMissingChangeTablesForExport(pruned, srsTableState)
            : pruned;
        const syncedWithOther = syncTreeWithOtherReqState(
            treeWithChangeTables,
            srsTableState.srsOtherReqData || [],
            otherReqSyncOptions,
        );
        return normalizeReqChapterHierarchyByTable(
            syncedWithOther,
            srsTableState.srsTableData || [],
            srsTableState.srsOtherReqData || [],
        );
    };
    const syncTreeWithSrsTableStateForDisplay = (
        tree: TreeNode[],
        srsTableState: { srsTableData: any[]; srsOtherReqData: any[]; srsChangeTables: any[] },
        options?: { appendMissingChangeTables?: boolean },
    ): TreeNode[] => {
        const synced = syncTreeWithSrsTableState(tree, srsTableState, options);
        return syncExportReqTablesInTree(synced, srsTableState, synced);
    };

    useEffect(() => {
        const id = params.id;
        if (id) {
            // 编辑模式
            dispatch({ loading: true, isEdit: true, treeStructure: [], srsTableLoading: true });
            Promise.all([Api.get_srs_doc({ id }), fetchSrsTableStateWithRetry(parseInt(id))]).then(async ([res, loadedTableState]: any[]) => {
                if (res.code === Api.C_OK) {
                    const targetRow = res.data;
                    
                    const parsedContentRaw = (targetRow.content || []).map((node: any) => parseTreeNode(node));
                    let shouldInitStandard = false;
                    let shouldPatchTemplate = false;
                    let shouldAppendReview = false;
                    let shouldRedistributeDocReq = false;
                    let shouldSeedOtherReqs = false;
                    let srsTableState = loadedTableState;
                    let ensuredContentRaw = parsedContentRaw;
                    if (!isReadOnly) {
                        if (needsStandardTemplate(parsedContentRaw)) {
                            const product = await resolveProductById(targetRow.product_id);
                            ensuredContentRaw = buildStandardTreeForDoc(product);
                            shouldInitStandard = true;
                        } else {
                            const patched = ensureStandardTemplateChildren(parsedContentRaw);
                            if (patched.changed) {
                                ensuredContentRaw = patched.nodes;
                                shouldPatchTemplate = true;
                            }
                        }
                    }
                    const reviewed = ensureReviewAppendix(ensuredContentRaw);
                    ensuredContentRaw = reviewed.nodes;
                    if (reviewed.changed && !isReadOnly) shouldAppendReview = true;
                    const redistributed = redistributeDocReqRcms(ensuredContentRaw);
                    ensuredContentRaw = redistributed.nodes;
                    if (redistributed.changed && !isReadOnly) shouldRedistributeDocReq = true;
                    const loadProduct = (data.products as any[]).find((p: any) => p.id === targetRow.product_id);
                    const remappedContent = await remapProductBoundDocImages(
                        ensuredContentRaw,
                        targetRow.product_id,
                        targetRow.version,
                        loadProduct?.full_version || targetRow.product_version,
                    );
                    if (!isReadOnly && !(srsTableState.srsOtherReqData || []).length) {
                        const treeOtherCount = collectReqRowsFromTree(remappedContent).otherRows
                            .filter((row: any) => row.srs_code).length;
                        if (shouldInitStandard || treeOtherCount === 0) {
                            const docId = targetRow.id || parseInt(String(id), 10);
                            const seedRes: any = await ApiSrsReq.batch_save_srs_req({
                                doc_id: docId,
                                type_code: "2",
                                upserts: DEFAULT_SRS_OTHER_REQS.map((row) => ({
                                    doc_id: docId,
                                    code: row.code,
                                    module: row.module,
                                    function: "",
                                    sub_function: "",
                                    location: row.location,
                                    type_code: "2",
                                })),
                            });
                            if (seedRes.code === ApiSrsReq.C_OK) {
                                srsTableState = await fetchSrsTableState(docId);
                                shouldSeedOtherReqs = true;
                            }
                        }
                    }
                    const otherChapterEnsured = ensureMissingOtherReqChapters(
                        remappedContent,
                        srsTableState.srsOtherReqData || [],
                    );
                    const parsedContent = dedupeChangeTableNodesInTree(
                        syncTreeWithSrsTableStateForDisplay(otherChapterEnsured.nodes, srsTableState),
                    );
                    const topChapterTitles = (nodes: TreeNode[]) => (nodes || [])
                        .map((node) => [
                            String(node.title || "").trim(),
                            ...((node.children || []).map((child) => String(child.title || "").trim())),
                        ].join("/"))
                        .join("\n");
                    const functionChaptersMoved = topChapterTitles(otherChapterEnsured.nodes) !== topChapterTitles(parsedContent);
                    const derivedCoverTitle = extractCoverTitleFromTree(parsedContent);
                    const derivedFileNo = extractFileNoFromTree(parsedContent);

                    // 映射后端字段名到表单字段名
                    editForm.setFieldsValue({
                        id: targetRow.id,
                        product_id: targetRow.product_id,
                        version: targetRow.version, // 后端 version -> 前端 full_version
                        folder_name: targetRow.folder_name || derivedCoverTitle || "",
                        file_no: isIncompleteFileNo(targetRow.file_no) ? (derivedFileNo || targetRow.file_no || "") : targetRow.file_no,
                    });
                    
                    dispatch({ 
                        loading: false,
                        changeDescription: targetRow.change_log || "",
                        docNId: targetRow.n_id || 0, // 保存文档级别的 n_id
                        treeStructure: parsedContent,
                        docProductId: targetRow.product_id,
                        docVersion: targetRow.version ?? "",
                        srsTableData: srsTableState.srsTableData,
                        srsOtherReqData: srsTableState.srsOtherReqData,
                        srsChangeTables: srsTableState.srsChangeTables,
                        srsTableLoading: false,
                        treeRefreshKey: (shouldInitStandard || shouldPatchTemplate || shouldAppendReview || shouldRedistributeDocReq || shouldSeedOtherReqs || otherChapterEnsured.changed || functionChaptersMoved) ? Date.now() : data.treeRefreshKey,
                    });
                    treeStructureRef.current = parsedContent;
                    initialEditTreeRef.current = cloneTree(parsedContent);
                    if (!(srsTableState.srsTableData || []).length && !isReadOnly) {
                        window.setTimeout(() => loadSrsTableData(true), 600);
                    }
                    if ((shouldInitStandard || shouldPatchTemplate || shouldAppendReview || shouldRedistributeDocReq || shouldSeedOtherReqs || otherChapterEnsured.changed || functionChaptersMoved) && !isReadOnly) {
                        const docId = targetRow.id || parseInt(String(id), 10);
                        if (otherChapterEnsured.changed) {
                            otherChapterEnsured.filled.forEach((row: any) => {
                                if (!row?.id) return;
                                ApiSrsReq.update_srs_req({
                                    id: row.id,
                                    doc_id: docId,
                                    code: row.srs_code || row.code,
                                    module: row.module || "",
                                    function: "",
                                    sub_function: "",
                                    location: row.location || "",
                                    type_code: "2",
                                    rcm_ids: row.rcm_ids || [],
                                }).catch((error: any) => {
                                    console.error("回写其他需求章节号失败:", error);
                                });
                            });
                        }
                        const cleanedContent = parsedContent.map((node: any) => cleanTreeNode(node, docId, 0));
                        Api.update_srs_doc({
                            id: docId,
                            product_id: targetRow.product_id,
                            version: targetRow.version,
                            folder_name: targetRow.folder_name || "",
                            file_no: targetRow.file_no || "",
                            change_log: targetRow.change_log || "",
                            content: cleanedContent,
                            n_id: targetRow.n_id || 0,
                        }).catch((error: any) => {
                            console.error("静默保存需求规格说明目录失败:", error);
                        });
                    }
                    loadReqListData();
                } else {
                    message.error(res.msg);
                    dispatch({ loading: false });
                    navigate("/srs_docs");
                }
            }).catch((error: any) => {
                console.error("加载SRS文档失败:", error);
                message.error(error?.message || "加载SRS文档失败");
                dispatch({ loading: false, srsTableLoading: false });
                navigate("/srs_docs");
            });
        } else {
            // 新增模式
            editForm.resetFields();
            const initialTree = redistributeDocReqRcms(ensureReviewAppendix(buildStandardNodesWithIds()).nodes).nodes;
            initialEditTreeRef.current = [];
            dispatch({
                isEdit: false,
                srsTableData: [],
                srsOtherReqData: buildDefaultSrsOtherReqData(),
                srsChangeTables: [],
                treeStructure: initialTree,
            });
            treeStructureRef.current = initialTree;
        }
    }, [params.id]);

    const handleEditChangeDesc = () => {
        dispatch({ 
            showChangeDescModal: true,
            tempChangeDescription: data.changeDescription,
        });
    };

    const handleSaveChangeDesc = () => {
        dispatch({ 
            changeDescription: data.tempChangeDescription,
            showChangeDescModal: false 
        });
        editForm.setFieldValue("change_description", data.tempChangeDescription);
        message.success(ts("save"));
    };

    const handleCancelChangeDesc = () => {
        dispatch({ showChangeDescModal: false });
    };

    const buildDuplicateVersionMessage = (version?: string) => {
        const displayVersion = String(version || "").trim();
        return displayVersion ? `该产品下已经有${displayVersion}版本文档存在` : ts("msg_obj_exist");
    };

    const validateSrsDocVersionUnique = async (productId?: number, version?: string, currentDocId: number = 0) => {
        const normalizedVersion = String(version || "").trim();
        if (!productId || !normalizedVersion) return "";
        try {
            const res: any = await Api.list_srs_doc({
                product_id: productId,
                version: normalizedVersion,
                page_index: 0,
                page_size: 1000,
            });
            if (res.code !== Api.C_OK) return "";
            const duplicated = (res.data?.rows || []).some((row: any) => {
                return Number(row.id) !== Number(currentDocId) && String(row.version || "").trim() === normalizedVersion;
            });
            return duplicated ? buildDuplicateVersionMessage(normalizedVersion) : "";
        } catch (error) {
            console.error("校验SRS文档版本失败:", error);
            return "";
        }
    };

    const doSave = () => {
        editForm.validateFields().then(async (values) => {
            const currentTree = ((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) as TreeNode[];
            // 包含变更说明和所有表单字段（包括 product_id 和 version）
            const submitData = {
                ...values,
                change_description: data.changeDescription,
                tree_structure: currentTree,
            };
            // 确保 version 字段被包含
            if (!submitData.version && editForm.getFieldValue("version")) {
                submitData.version = editForm.getFieldValue("version");
            }
            const duplicateMsg = await validateSrsDocVersionUnique(submitData.product_id, submitData.version, params.id ? Number(params.id) : 0);
            if (duplicateMsg) {
                message.error(duplicateMsg);
                return;
            }
            dispatch({ loading: true });
            const fn_request = data.isEdit ? Api.update_srs_doc : Api.add_srs_doc;
            fn_request(submitData).then((res: any) => {
                if (res.code === Api.C_OK) {
                    dispatch({ loading: false });
                    message.success(res.msg);
                    navigate("/srs_docs");
                } else {
                    dispatch({ loading: false });
                    message.error(res.msg === "数据已存在！" ? buildDuplicateVersionMessage(submitData.version) : res.msg);
                }
            });
        });
    };

    const handleExport = () => {
        if (!data.isEdit || !params.id) {
            message.warning(ts("srs_doc.please_save_document_first"));
            return;
        }
        editForm.validateFields().then(async () => {
            const docId = parseInt(params.id as string);
            let exportTableState = {
                srsTableData: data.srsTableData || [],
                srsOtherReqData: data.srsOtherReqData || [],
                srsChangeTables: data.srsChangeTables || [],
            };
            try {
                exportTableState = mergeExportTableState(
                    await fetchSrsTableState(docId),
                    exportTableState,
                );
            } catch {
                // 保留当前页已加载的数据
            }
            const currentTree = syncChangeReqTablesToTree(
                (((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) || []) as TreeNode[],
                exportTableState.srsChangeTables || []
            );
            const exportTree = appendMissingChangeTablesForExport(
                syncExportReqTablesInTree(currentTree, exportTableState, currentTree),
                exportTableState,
            );
            const cleanedContent = exportTree.map((node: any) => cleanTreeNode(node, docId, 0));
            if (!cleanedContent.length) {
                message.error("保存失败：当前文档结构为空，请刷新后重试");
                return;
            }
            const payload = {
                id: docId,
                product_id: editForm.getFieldValue("product_id"),
                version: editForm.getFieldValue("version"),
                file_no: editForm.getFieldValue("file_no"),
                folder_name: editForm.getFieldValue("folder_name"),
                change_log: data.changeDescription || "",
                content: cleanedContent,
                n_id: data.docNId || 0,
            };

            dispatch({ exporting: true });
            Api.export_srs_doc_snapshot(payload).then((res: any) => {
                    dispatch({ exporting: false });
                    if (res.code !== Api.C_OK) {
                        message.error(res.msg);
                    } else {
                        message.success("导出成功");
                    }
            }).catch(() => {
                dispatch({ exporting: false });
                message.error("导出失败");
            });
        }).catch(() => {
            message.error(ts("save_failed"));
        });
    };

    const handleInitTemplate = () => {
        if (params.id && data.isEdit) {
            const originalTree = cloneTree(initialEditTreeRef.current || []);
            if (!originalTree.length) {
                message.warning("暂无可恢复的初始内容，请刷新页面后重试");
                return;
            }
            treeStructureRef.current = originalTree;
            dispatch({ treeStructure: originalTree });
            message.success("已恢复到进入编辑页时的内容");
            return;
        }
        handleLoadStandardNode();
    };

    const handleAddRootNode = () => {
        const newNode: TreeNode = {
            id: Date.now() + Math.floor(Math.random() * 1000), // 前端临时ID
            doc_id: params.id ? parseInt(params.id) : 0,
            n_id: 0, // 新节点，后端生成
            p_id: 0, // 根节点，无父节点
            title: "",
            text: "",
            table: {},
            children: []
        };

        const nextTree = [...data.treeStructure];
        const reviewAt = nextTree.findIndex((n) => isReviewAppendixTitle(n?.title) || (n as any).ref_type === "review");
        if (reviewAt >= 0) nextTree.splice(reviewAt, 0, newNode);
        else nextTree.push(newNode);
        treeStructureRef.current = nextTree as TreeNode[];
        dispatch({ treeStructure: nextTree });
    };

    // 加载标准结构
    const handleLoadStandardNode = () => {
        if (!editForm.getFieldValue("product_id")) {
            message.warning(ts("srs_doc.please_select_product_and_version"));
            return;
        }

        const nodesWithIds = applyProductOverallDescToTree(
            applyProductScopeToTree(buildStandardNodesWithIds(), currentProduct).nodes,
            currentProduct,
        ).nodes;
        // dispatch({ treeStructure: [...data.treeStructure, ...nodesWithIds] });
        treeStructureRef.current = nodesWithIds;
        dispatch({ treeStructure: nodesWithIds });
        message.success(ts("srs_doc.load_standard_structure_success"));
    };

    // 清理树节点数据，确保符合后端接口要求
    const cleanTreeNode = (node: any, docId: number = 0, parentId: number = 0): any => {
        // 处理 table 数据：
        // - 如果是 null、空对象、或 headers/rows 为 null，设置为空对象 {}
        // - 只有当 headers 和 rows 都有效时才保留
        let tableValue: any = {};
        const changeTableTitle = String(node.table?.name || node.title || node.label || "").trim();
        const isChangeTableNode = /变更/.test(changeTableTitle);
        if (node.table) {
            const hasValidHeaders = node.table.headers && Array.isArray(node.table.headers) && node.table.headers.length > 0;
            const hasValidRows = node.table.rows && Array.isArray(node.table.rows) && node.table.rows.length > 0;
            if (hasValidHeaders && hasValidRows) {
                // 仅「真正含合并单元格」的表格保留 cells（避免导入合并表后保存丢失合并信息）；
                // 普通表格仍剥离 cells，保持原有编辑/保存行为不受影响
                const hasRealMerge = Array.isArray(node.table.cells)
                    && node.table.cells.some((row: any) => Array.isArray(row)
                        && row.some((c: any) => Number(c?.col_span) > 1 || Number(c?.row_span) > 1));
                tableValue = isExportReqTable(node.table)
                    ? flattenExportReqTable(node.table)
                    : (hasRealMerge ? { ...node.table } : { ...node.table, cells: undefined });
            } else if (hasValidHeaders && isChangeTableNode) {
                tableValue = {
                    name: node.table.name || changeTableTitle,
                    headers: node.table.headers,
                    rows: Array.isArray(node.table.rows) ? node.table.rows : [],
                };
            }
        }

        const cleaned: any = {
            doc_id: node.doc_id || docId || 0,
            n_id: (typeof node.id === 'string' || !node.n_id) ? 0 : node.n_id, // 新节点的n_id为0，让后端生成
            p_id: node.p_id || parentId || 0,
            title: node.title || (isChangeTableNode ? changeTableTitle : ""),
            // 有 srs_code 字段则一并提交，便于后端返回后继续显示输入框
            ...(node.srs_code !== undefined && { srs_code: node.srs_code }),
            // 有 rcm_codes 字段则一并提交，便于后端返回后继续显示章节 RCM 选择结果
            ...(node.rcm_codes !== undefined && { rcm_codes: node.rcm_codes }),
            text: node.text || "",
            ...(node.ref_type !== undefined && { ref_type: node.ref_type }),
            ...(node.img_url !== undefined && { img_url: node.img_url ?? "" }),
            // label 不展示，但需一并提交给后端
            ...(node.label !== undefined && { label: node.label ?? "" }),
            ...(node.req_detail_key !== undefined && { req_detail_key: node.req_detail_key ?? "" }),
            table: tableValue,
            children: [] // 初始化为空数组，下面会填充
        };

        // 递归清理子节点，传递当前节点的n_id作为子节点的p_id
        if (node.children && Array.isArray(node.children)) {
            cleaned.children = node.children.map((child: any) => 
                cleanTreeNode(child, docId, cleaned.n_id)
            );
        }

        return cleaned;
    };

    // 删除节点
    const handleNodeDelete = async (docId: number, nodeId: number, nextTree?: TreeNode[]): Promise<boolean> => {
        try {
            if (nextTree !== undefined) {
                const cleanedContent = (nextTree || []).map((node: any) => cleanTreeNode(node, docId, 0));
                if (!cleanedContent.length) {
                    message.error("保存失败：当前文档结构为空，请刷新后重试");
                    return false;
                }
                const saveRes: any = await Api.update_srs_doc({
                    id: docId,
                    product_id: editForm.getFieldValue("product_id"),
                    version: editForm.getFieldValue("version"),
                    folder_name: editForm.getFieldValue("folder_name") || "",
                    file_no: editForm.getFieldValue("file_no") || "",
                    change_log: data.changeDescription || "",
                    content: cleanedContent,
                    n_id: data.docNId || 0,
                });
                if (saveRes.code !== Api.C_OK) {
                    message.error(saveRes.msg || ts("delete") + ts("save_failed"));
                    return false;
                }
            } else if (nodeId) {
                const res = await Api.delete_srs_node({ doc_id: docId, n_id: nodeId });
                if (res.code !== Api.C_OK) {
                    message.error(res.msg || ts("delete") + ts("save_failed"));
                    return false;
                }
            }
            message.success(ts("delete") + ts("save_success"));
            return true;
        } catch (error) {
            message.error(ts("delete") + ts("save_failed"));
            console.error("删除节点失败:", error);
            return false;
        }
    };

    // 加载SRS表数据
    const loadSrsTableData = (silent = false) => {
        const docId = params.id ? parseInt(params.id) : 0;
        if (!docId) {
            return;
        }
        if (!silent) {
            dispatch({ srsTableLoading: true });
        }
        fetchSrsTableState(docId).then((srsTableState) => {
            const baseTree = (treeStructureRef.current?.length ? treeStructureRef.current : data.treeStructure) as TreeNode[];
            const syncedTree = baseTree?.length
                ? dedupeChangeTableNodesInTree(
                    pruneDetachedManualChangeTableNodes(
                        syncTreeWithSrsTableStateForDisplay(
                            normalizeChangeTableNodeTitles(baseTree as TreeNode[]),
                            srsTableState,
                        ),
                        srsTableState.srsChangeTables,
                    ),
                )
                : baseTree;
            if (syncedTree?.length) {
                treeStructureRef.current = syncedTree;
            }
            dispatch({
                srsTableData: srsTableState.srsTableData,
                srsOtherReqData: srsTableState.srsOtherReqData,
                srsChangeTables: sortSrsChangeTables(srsTableState.srsChangeTables),
                ...(syncedTree?.length ? { treeStructure: syncedTree } : {}),
                ...(silent ? {} : { srsTableLoading: false }),
            });
        }).catch((error: any) => {
            console.error("加载SRS表数据失败:", error);
            if (!silent) {
                message.error("加载SRS表数据失败");
                dispatch({ srsTableData: [], srsOtherReqData: [], srsChangeTables: [], srsTableLoading: false });
            }
        });
    };

    useEffect(() => {
        const docId = params.id ? parseInt(params.id) : 0;
        if (!docId || isReadOnly) return;
        const baseTree = (treeStructureRef.current?.length ? treeStructureRef.current : data.treeStructure) as TreeNode[];
        if (!baseTree?.length || !(data.srsOtherReqData || []).length) return;
        const sourceOther = data.srsOtherReqData || [];
        const synced = normalizeReqChapterHierarchyByTable(
            syncTreeWithOtherReqState(baseTree, sourceOther, otherReqSyncOptions),
            data.srsTableData || [],
            sourceOther,
        );
        const nextOther = sourceOther.map((row: any) => {
            const location = displayedOtherReqLocation(synced, row?.module) || row?.location || "";
            return String(location) === String(row?.location || "") ? row : { ...row, location };
        });
        const locationChanged = nextOther.some((row: any, index: number) => row !== sourceOther[index]);
        treeStructureRef.current = synced;
        dispatch({
            treeStructure: synced,
            ...(locationChanged ? { srsOtherReqData: nextOther } : {}),
        });
    }, [data.srsOtherReqData]);

    useEffect(() => {
        const docId = params.id ? parseInt(params.id) : 0;
        if (!docId) return;
        const refreshLatestSrsTables = () => {
            if (document.hidden) return;
            const now = Date.now();
            if (now - srsTableRefreshAtRef.current < 1500) return;
            srsTableRefreshAtRef.current = now;
            loadSrsTableData(true);
        };
        window.addEventListener("focus", refreshLatestSrsTables);
        document.addEventListener("visibilitychange", refreshLatestSrsTables);
        return () => {
            window.removeEventListener("focus", refreshLatestSrsTables);
            document.removeEventListener("visibilitychange", refreshLatestSrsTables);
        };
    }, [params.id]);

    const buildChangeReqTableHeaders = () => ([
        { code: "srs_code", name: ts("srs_doc.srs_code") || "需求编号" },
        { code: "module", name: ts("srs_doc.module") || "模块" },
        { code: "function", name: ts("srs_doc.function") || "功能" },
        { code: "sub_function", name: ts("srs_doc.sub_function") || "子功能" },
    ]);

    const openAddChangeTableModal = () => {
        const headers = buildChangeReqTableHeaders();
        dispatch({
            showAddChangeTableModal: false,
            newChangeTableName: "",
            changeReqEditTarget: undefined,
            changeReqEditInitialData: {
                tableName: `变更需求${(data.srsChangeTables || []).length + 1}`,
                headers,
                data: [["", "", "", ""]],
                rowMeta: [{}],
            },
            showChangeReqEditModal: true,
        });
    };

    const openChangeReqEditModal = (table: { id: number | string; title: string; type_code?: string; data: any[] }) => {
        const headers = buildChangeReqTableHeaders();
        const initialData: TableDataWithHeaders = {
            tableName: table.title || "",
            type_code: table.type_code,
            tableId: table.id,
            headers,
            data: (table.data || []).map((row: any) => [
                row?.srs_code || "",
                row?.module || "",
                row?.function || "",
                row?.sub_function || "",
            ]),
            rowMeta: (table.data || []).map((row: any) => ({
                req_id: row?.id || 0,
                req_detail_key: row?.id ? `change_reqd_${row.id}` : "",
            })),
        };
        dispatch({
            changeReqEditTarget: table,
            changeReqEditInitialData: initialData,
            showChangeReqEditModal: true,
        });
    };

    const handleDeleteChangeReqTableInCurrentPage = async (table: { id: number | string; title: string; type_code?: string; data: any[] }) => {
        const docId = params.id ? parseInt(params.id) : 0;
        const targetTitle = String(table?.title || "").trim();
        // 外部删除按钮传入的 table.data 可能不完整（例如树节点删除路径 data=[]），
        // 以父组件 srsChangeTables 为准，和弹窗保存 deletedOldRows 同一数据来源。
        const matchedChangeTable = (data.srsChangeTables || []).find((item: any) => (
            String(item?.id) === String(table?.id) || matchesChangeTableTitle(item?.title, targetTitle)
        ));
        const deletedRows = [...(matchedChangeTable?.data || table?.data || [])];
        const resolveDeleteTypeId = async (): Promise<number> => {
            let candidate = Number(matchedChangeTable?.id);
            if (Number.isFinite(candidate) && candidate > 0 && candidate < 1_000_000_000) {
                return candidate;
            }
            if (!docId || !targetTitle) return NaN;
            const typeRes: any = await ApiSrsType.list_srs_type({ doc_id: docId, page_index: 0, page_size: 10000 });
            if (typeRes.code !== ApiSrsType.C_OK) return NaN;
            const matched = (typeRes.data?.rows || []).find((item: any) => (
                matchesChangeTableTitle(item?.type_name, targetTitle)
            ));
            return matched?.id ? Number(matched.id) : NaN;
        };
        // 当前被删的变更表，syncChangeReqTablesToTree 只能覆盖 rows、不会删节点。
        // 这里显式地把树里 table.name / title 匹配这张表的变更表节点整个移除，
        // 以及移除"导入表格X"包壳的 Word 导入变更表节点，避免页面 2.1 章节仍展示该表。
        const removeMatchingChangeTableNode = (items: TreeNode[]): TreeNode[] => (
            (items || [])
                .map((node: any) => ({
                    ...node,
                    children: removeMatchingChangeTableNode(node.children || []),
                }))
                .filter((node: any) => {
                    if (!isTreeChangeTableNode(node)) return true;
                    const nodeTitle = getNodeChangeTableTitle(node);
                    return !matchesChangeTableTitle(nodeTitle, targetTitle);
                })
        );
        const removeEmptyMatchingChangeTableShells = (items: TreeNode[]): TreeNode[] => (
            (items || [])
                .map((node: any) => ({
                    ...node,
                    children: removeEmptyMatchingChangeTableShells(node.children || []),
                }))
                .filter((node: any) => {
                    if (!isTreeChangeTableNode(node)) return true;
                    const nodeTitle = getNodeChangeTableTitle(node);
                    if (!matchesChangeTableTitle(nodeTitle, targetTitle)) return true;
                    const rows = node?.table?.rows || [];
                    return Array.isArray(rows) && rows.length > 0;
                })
        );
        const stripDeletedChangeTableArtifacts = (items: TreeNode[]): TreeNode[] => (
            removeEmptyMatchingChangeTableShells(removeMatchingChangeTableNode(items))
        );
        const reloadDocTreeAfterChangeTableDelete = async () => {
            const reloadRes: any = await Api.get_srs_doc({ id: docId });
            if (reloadRes.code !== Api.C_OK) {
                throw new Error(reloadRes.msg || "刷新文档失败");
            }
            const targetRow = reloadRes.data;
            const parsedContentRaw = (targetRow.content || []).map((node: any) => parseTreeNode(node));
            const reloadProduct = (data.products as any[]).find((p: any) => p.id === targetRow.product_id);
            const remappedContent = await remapProductBoundDocImages(
                parsedContentRaw,
                targetRow.product_id,
                targetRow.version,
                reloadProduct?.full_version || targetRow.product_version,
            );
            let syncedTree = dedupeChangeTableNodesInTree(
                stripDeletedChangeTableArtifacts(remappedContent as TreeNode[]),
            );
            const needPersistTree = treeHasMatchingChangeTable(remappedContent as TreeNode[], targetTitle)
                || JSON.stringify(syncedTree) !== JSON.stringify(
                    dedupeChangeTableNodesInTree(remappedContent as TreeNode[]),
                );
            if (needPersistTree) {
                const cleanedContent = syncedTree.map((node: any) => cleanTreeNode(node, docId, 0));
                const saveRes: any = await Api.update_srs_doc({
                    id: docId,
                    product_id: editForm.getFieldValue("product_id"),
                    version: editForm.getFieldValue("version"),
                    file_no: editForm.getFieldValue("file_no"),
                    folder_name: editForm.getFieldValue("folder_name"),
                    change_log: data.changeDescription || "",
                    content: cleanedContent,
                    n_id: targetRow.n_id || 0,
                });
                if (saveRes.code !== Api.C_OK) {
                    throw new Error(saveRes.msg || "删除后文档同步保存失败");
                }
                const reloadRes2: any = await Api.get_srs_doc({ id: docId });
                if (reloadRes2.code === Api.C_OK) {
                    const parsed2 = (reloadRes2.data.content || []).map((node: any) => parseTreeNode(node));
                    const remapped2 = await remapProductBoundDocImages(
                        parsed2,
                        reloadRes2.data.product_id,
                        reloadRes2.data.version,
                        reloadProduct?.full_version || reloadRes2.data.product_version,
                    );
                    syncedTree = dedupeChangeTableNodesInTree(
                        stripDeletedChangeTableArtifacts(remapped2 as TreeNode[]),
                    );
                }
            }
            const srsTableState = docId
                ? await fetchSrsTableState(docId)
                : { srsTableData: [], srsOtherReqData: [], srsChangeTables: [] };
            const stillInDb = (srsTableState.srsChangeTables || []).some((item: any) => (
                matchesChangeTableTitle(item?.title, targetTitle)
            ));
            if (stillInDb) {
                throw new Error(`变更表「${targetTitle}」仍未从数据库删除，请重试`);
            }
            syncedTree = dedupeChangeTableNodesInTree(
                pruneDetachedManualChangeTableNodes(syncedTree, srsTableState.srsChangeTables),
            );
            treeStructureRef.current = syncedTree;
            dispatch({
                srsTableData: srsTableState.srsTableData,
                srsOtherReqData: srsTableState.srsOtherReqData,
                srsChangeTables: srsTableState.srsChangeTables,
                treeStructure: syncedTree,
                docNId: targetRow.n_id || 0,
                srsTableLoading: false,
            });
            return syncedTree;
        };
        const syncTreeAfterDeleteChangeTable = (
            baseTree: TreeNode[],
            srsTableState: { srsTableData: any[]; srsOtherReqData: any[]; srsChangeTables: any[] },
            rowsToPrune: any[] = deletedRows,
        ) => {
            const codeSets = buildActiveReqDetailCodeSets(srsTableState);
            const treeAfterChangeTableSync = syncChangeReqTablesToTree(baseTree, srsTableState.srsChangeTables);
            return dedupeChangeTableNodesInTree(
                pruneEmptyReqChapterShells(
                    pruneDeletedChangeReqChapters(
                        syncTreeWithSrsTableState(treeAfterChangeTableSync, srsTableState),
                        rowsToPrune,
                        codeSets,
                        srsTableState.srsOtherReqData || [],
                    ),
                ),
            );
        };
        const previewTypeId = Number(matchedChangeTable?.id ?? table?.id);
        if (!Number.isFinite(previewTypeId) || previewTypeId <= 0 || previewTypeId >= 1_000_000_000) {
            const nextChangeTables = (data.srsChangeTables || []).filter((item: any) => item.id !== table?.id);
            const currentTree = removeMatchingChangeTableNode(
                ((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) as TreeNode[],
            );
            const syncedTree = syncTreeAfterDeleteChangeTable(
                currentTree,
                {
                    srsTableData: (data.srsTableData || []) as any[],
                    srsOtherReqData: (data.srsOtherReqData || []) as any[],
                    srsChangeTables: nextChangeTables,
                },
                deletedRows,
            );
            treeStructureRef.current = syncedTree;
            dispatch({
                srsChangeTables: nextChangeTables,
                treeStructure: syncedTree,
            });
            return;
        }
        try {
            const optimisticChangeTables = (data.srsChangeTables || []).filter((item: any) => (
                String(item?.id) !== String(matchedChangeTable?.id ?? table?.id)
                && !matchesChangeTableTitle(item?.title, targetTitle)
            ));
            const optimisticTree = stripDeletedChangeTableArtifacts(
                ((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) as TreeNode[],
            );
            treeStructureRef.current = optimisticTree;
            dispatch({
                srsChangeTables: optimisticChangeTables,
                treeStructure: optimisticTree,
                srsTableLoading: true,
            });
            const typeId = await resolveDeleteTypeId();
            if (!Number.isFinite(typeId) || typeId <= 0) {
                throw new Error("未找到可删除的变更需求表，请刷新后重试");
            }
            // delete_srs_type 在后端会删除 srs_type/srs_req，并清理 srs_node 中变更表 + 7 章节功能描述。
            const res: any = await ApiSrsType.delete_srs_type({ id: typeId });
            if (res.code !== ApiSrsType.C_OK) {
                throw new Error(res.msg || "删除变更表格失败");
            }
            await reloadDocTreeAfterChangeTableDelete();
            message.success(res.msg || "删除成功");
        } catch (error: any) {
            dispatch({ srsTableLoading: false });
            message.error(error?.message || "删除变更表格失败");
        }
    };

    const handleSaveChangeReqInCurrentPage = async (tableData: TableDataWithHeaders) => {
        const docId = params.id ? parseInt(params.id) : 0;
        const target = data.changeReqEditTarget as any;
        const targetTableId = target?.id ?? tableData?.tableId;
        if (!docId) {
            message.error("变更需求保存失败：缺少文档信息");
            return;
        }

        const headers = tableData?.headers || [];
        const getHeaderIndex = (matcher: (text: string) => boolean) => headers.findIndex((header: any) => matcher(normalizeHeaderText(header?.name || header?.code)));
        const codeIndex = getHeaderIndex((text) => isReqCodeHeaderText(text));
        const moduleIndex = getHeaderIndex((text) => text.includes("模块"));
        const functionIndex = getHeaderIndex((text) => text.includes("功能") && !text.includes("子功能"));
        const subFunctionIndex = getHeaderIndex((text) => text.includes("子功能"));
        const readCell = (row: any, index: number, fallbackCode: string) => {
            if (Array.isArray(row)) return String(row?.[index] || "").trim();
            const headerCode = headers[index]?.code;
            return String(row?.[headerCode] || row?.[fallbackCode] || "").trim();
        };
        const rows = (tableData?.data || [])
            .map((row: any, index: number) => ({
                code: readCell(row, codeIndex >= 0 ? codeIndex : 0, "srs_code"),
                module: readCell(row, moduleIndex >= 0 ? moduleIndex : 1, "module"),
                function: readCell(row, functionIndex >= 0 ? functionIndex : 2, "function"),
                sub_function: readCell(row, subFunctionIndex >= 0 ? subFunctionIndex : 3, "sub_function"),
                req_id: Number(tableData.rowMeta?.[index]?.req_id || 0),
            }))
            .filter((row) => row.code || row.module || row.function || row.sub_function);
        const nextTableName = String(tableData?.tableName || "").trim();
        const tableLabel = nextTableName || String(target?.title || "").trim() || "变更需求表";
        const changeValidateMsg = validateChangeReqDataRows(
            rows.map((row) => ({
                code: row.code,
                module: row.module,
                function: row.function,
                sub_function: row.sub_function,
            })),
            tableLabel,
        );
        if (changeValidateMsg) {
            throw new Error(changeValidateMsg);
        }

        if (nextTableName) {
            const selfTypeCode = String(tableData?.type_code || target?.type_code || "");
            const isDuplicateChangeTableName = (data.srsChangeTables || []).some((item: any) => {
                const isSelf =
                    (selfTypeCode && String(item?.type_code || "") === selfTypeCode) ||
                    (targetTableId != null && String(item?.id) === String(targetTableId));
                if (isSelf) return false;
                return String(item?.title || "").trim() === nextTableName;
            });
            if (isDuplicateChangeTableName) {
                throw new Error("表名已存在，不允许重复，请修改后重试");
            }
        }

        try {
            dispatch({ savingChangeReq: true });
                const latestState = await fetchSrsTableState(docId);
            let typeCode = String(tableData?.type_code || target?.type_code || "");
            let resolvedTarget = typeCode
                ? (latestState.srsChangeTables || []).find((table: any) => String(table.type_code || "") === typeCode)
                : undefined;
            if (!resolvedTarget && targetTableId) {
                resolvedTarget = (latestState.srsChangeTables || []).find((table: any) => String(table.id) === String(targetTableId));
                typeCode = String(resolvedTarget?.type_code || typeCode || "");
            }
            if (!resolvedTarget && (nextTableName || target?.title)) {
                resolvedTarget = (latestState.srsChangeTables || []).find((table: any) =>
                    matchesChangeTableTitle(table?.title, nextTableName || target?.title)
                );
                typeCode = String(resolvedTarget?.type_code || typeCode || "");
            }
            if (!typeCode) {
                    const typeRes: any = await ApiSrsType.add_srs_type({
                        doc_id: docId,
                        type_name: nextTableName || String(target?.title || "").trim() || "变更需求",
                    });
                    if (typeRes.code !== ApiSrsType.C_OK || !typeRes.data?.type_code) {
                        throw new Error(typeRes.msg || "变更表格创建失败");
                    }
                    resolvedTarget = {
                        id: typeRes.data.id,
                        title: typeRes.data.type_name || nextTableName || target?.title || "变更需求",
                        type_code: typeRes.data.type_code,
                        data: [],
                    };
                    typeCode = String(typeRes.data.type_code || "");
            }
            if (!typeCode) {
                throw new Error("变更需求保存失败：缺少变更表类型");
            }
            if (!resolvedTarget) {
                resolvedTarget = (latestState.srsChangeTables || []).find((table: any) => String(table.type_code || "") === typeCode) || {
                    id: targetTableId || typeCode,
                    title: nextTableName || target?.title || "变更需求",
                    type_code: typeCode,
                    data: [],
                };
            }
            const targetId = Number(resolvedTarget?.id);
            const preferredTableName = nextTableName || String(target?.title || "").trim();
            if (preferredTableName && preferredTableName !== String(resolvedTarget?.title || "").trim() && Number.isFinite(targetId) && targetId > 0) {
                const typeRes: any = await ApiSrsType.update_srs_type({
                    id: targetId,
                    doc_id: docId,
                    type_name: preferredTableName,
                    type_code: typeCode,
                });
                if (typeRes.code !== ApiSrsType.C_OK) {
                    throw new Error(typeRes.msg || "表名保存失败");
                }
            }
            const oldRows = (resolvedTarget?.data || []).filter((r: any) => !!r?.id);
            const oldRowIdSet = new Set(oldRows.map((row: any) => row.id));
            const usedOldIds = new Set<number | string>();
            const getChangeReqIdentity = (item: any) => [
                normalizeSrsCodeForSync(item?.srs_code || item?.code || ""),
                normalizeReqText(item?.module),
                normalizeReqText(item?.function),
                normalizeReqText(item?.sub_function),
            ].join("|");
            const normalizeReqCode = (value?: string) => String(value || "").replace(/\s+/g, "").toUpperCase();
            const assignments: Array<{ row: any; oldRow?: any; code: string; rowIdentity: string }> = [];
            for (const row of rows) {
                const rowIdentity = getChangeReqIdentity(row);
                const matchedOldRow =
                    oldRows.find((item: any) => getChangeReqIdentity(item) === rowIdentity && !usedOldIds.has(item.id)) ||
                    (row.req_id && oldRowIdSet.has(row.req_id)
                        ? oldRows.find((item: any) => item.id === row.req_id && !usedOldIds.has(item.id))
                        : undefined);
                if (matchedOldRow?.id) {
                    usedOldIds.add(matchedOldRow.id);
                }
                assignments.push({
                    row,
                    oldRow: matchedOldRow,
                    code: normalizeReqCode(row.code),
                    rowIdentity,
                });
            }
            const deletedOldRows = oldRows.filter((oldRow: any) => oldRow?.id && !usedOldIds.has(oldRow.id));
            const normalizeSavedValue = (value: any) => normalizeReqText(value);
            const changedAssignments = assignments.filter(({ row, oldRow, code }) => {
                if (!oldRow?.id) return true;
                return normalizeReqCode(oldRow.srs_code || oldRow.code) !== code ||
                    normalizeSavedValue(oldRow.module) !== row.module ||
                    normalizeSavedValue(oldRow.function) !== row.function ||
                    normalizeSavedValue(oldRow.sub_function) !== row.sub_function;
            });
            if (changedAssignments.length === 0 && deletedOldRows.length === 0) {
                // 弹窗里看到的内容和 DB 完全一致 → 不需要再调 batch_save_srs_req。
                // 但树节点 rows 可能跟 DB 不一致（例如导入时漏入库、或上一次保存只改了 srs_req 但没刷新 srs_node），
                // 所以仍要跑一次 syncTreeWithSrsTableState 把树节点 rows / 章节联动 回到 DB 状态，
                // 否则点完保存关闭弹窗后页面仍是旧数据，看上去像"删除/修改没生效"。
                const baseTreeForRefresh = ((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) as TreeNode[];
                const codeSetsForRefresh = buildActiveReqDetailCodeSets(latestState);
                const refreshedTree = dedupeChangeTableNodesInTree(
                    pruneEmptyReqChapterShells(
                        pruneDeletedChangeReqChapters(
                            syncTreeWithSrsTableState(baseTreeForRefresh, latestState),
                            [],
                            codeSetsForRefresh,
                            latestState.srsOtherReqData || [],
                        ),
                    ),
                );
                treeStructureRef.current = refreshedTree;
                dispatch({
                    srsTableData: latestState.srsTableData,
                    srsOtherReqData: latestState.srsOtherReqData,
                    srsChangeTables: sortSrsChangeTables(latestState.srsChangeTables),
                    treeStructure: refreshedTree,
                    savingChangeReq: false,
                    showChangeReqEditModal: false,
                    changeReqEditInitialData: undefined,
                    changeReqEditTarget: undefined,
                });
                message.success("变更需求已保存");
                return refreshedTree;
            }
            const changedOldIds = new Set(
                changedAssignments.map((assignment) => assignment.oldRow?.id).filter((id): id is number | string => !!id)
            );
            const changedReqCodes = new Set(changedAssignments.map((assignment) => assignment.code));
            const buildSaveData = (item: any, code: string, id = 0) => ({
                id,
                doc_id: docId,
                code,
                module: item.module || "",
                function: item.function || "",
                sub_function: item.sub_function || "",
                location: item.location || "",
                type_code: typeCode,
                rcm_ids: item.rcm_ids || [],
            });
            const tempUpdates: any[] = [];
            for (const assignment of changedAssignments) {
                const oldRow = assignment.oldRow;
                if (!oldRow?.id) continue;
                const oldCode = normalizeReqCode(oldRow.srs_code || (oldRow as any).code);
                if (oldCode === assignment.code) continue;
                tempUpdates.push(buildSaveData(oldRow, `TMP-SRS-${docId}-${oldRow.id}-${Date.now()}`, oldRow.id));
            }
            for (const oldRow of oldRows) {
                if (usedOldIds.has(oldRow.id) || changedOldIds.has(oldRow.id)) continue;
                const oldCode = normalizeReqCode(oldRow.srs_code || (oldRow as any).code);
                if (!changedReqCodes.has(oldCode)) continue;
                tempUpdates.push(buildSaveData(oldRow, `TMP-SRS-${docId}-${oldRow.id}-${Date.now()}`, oldRow.id));
            }
            const upserts = changedAssignments.map(({ row, oldRow, code }) => buildSaveData(row, code, oldRow?.id || 0));
            const deleteIds = deletedOldRows.map((oldRow: any) => oldRow.id).filter(Boolean);
            const batchRes: any = await ApiSrsReq.batch_save_srs_req({
                doc_id: docId,
                type_code: typeCode,
                temp_updates: tempUpdates,
                upserts,
                delete_ids: deleteIds,
            });
            if (batchRes.code !== ApiSrsReq.C_OK) {
                throw new Error(batchRes.msg || "保存失败");
            }
            const srsTableState = await fetchSrsTableState(docId);
            const codeSets = buildActiveReqDetailCodeSets(srsTableState);
            const treeAfterChangeTableSync = syncChangeReqTablesToTree(
                ((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) as TreeNode[],
                srsTableState.srsChangeTables
            );
            // 不再自动补缺失变更表节点：
            // - 用户手动 + 表格 添加的变更表已经存在于树中（由 TreeStructure 在调用本函数前 updateNodes 写入）
            // - 通过右上角"+ 新增变更表格"创建、未在树里挂节点的，则由预览渲染（shouldShowChangeReqTables）展示，
            //   保证"一张表只生成一次"
            const syncedTree = dedupeChangeTableNodesInTree(
                pruneEmptyReqChapterShells(
                    pruneDeletedChangeReqChapters(
                        syncTreeWithSrsTableState(treeAfterChangeTableSync, srsTableState),
                        deletedOldRows,
                        codeSets,
                        srsTableState.srsOtherReqData || [],
                    ),
                ),
            );
            treeStructureRef.current = syncedTree;
            dispatch({
                srsTableData: srsTableState.srsTableData,
                srsOtherReqData: srsTableState.srsOtherReqData,
                srsChangeTables: sortSrsChangeTables(srsTableState.srsChangeTables),
                treeStructure: syncedTree,
                srsTableLoading: false,
                savingChangeReq: false,
                showChangeReqEditModal: false,
                changeReqEditInitialData: undefined,
                changeReqEditTarget: undefined,
            });
            loadReqListData();
            message.success("变更需求已保存");
            return syncedTree;
        } catch (error: any) {
            dispatch({ savingChangeReq: false });
            message.error(error?.message || "变更需求保存失败");
        }
        return undefined;
    };

    const handleSaveSrsReqTableInCurrentPage = async (table: any) => {
        const docId = params.id ? parseInt(params.id) : 0;
        if (!docId) {
            message.error("SRS表保存失败：缺少文档信息");
            return;
        }
        const headers = table?.headers || [];
        const normalizeHeader = (value?: string) => String(value || "")
            .replace(/[\s↩\r\n\t]+/g, "")
            .replace(/[：:，,。.;；、]/g, "")
            .toLowerCase();
        const pickColumn = (matcher: (text: string) => boolean) => (
            headers.find((header: any) => matcher(normalizeHeader(header?.name)))?.code || ""
        );
        const codeCol = pickColumn((text) => isReqCodeHeaderText(text));
        const moduleCol = pickColumn((text) => text.includes("模块"));
        const functionCol = pickColumn((text) => text.includes("功能") && !text.includes("子功能"));
        const subFunctionCol = pickColumn((text) => text.includes("子功能"));
        if (!codeCol || !moduleCol || !functionCol) {
            return;
        }
        const normalizeReqCode = (value?: string) => String(value || "").replace(/\s+/g, "").toUpperCase();
        const getSrsExportGroup = (code: string) => {
            const normalized = normalizeReqCode(code);
            return normalized.match(/^(SRS-[A-Z]+\d+)-\d+$/)?.[1] || normalized;
        };
        const lastValues: Record<string, string> = {};
        let seenFunction = "";
        let seenSub = "";
        const rows = (table?.rows || [])
            .map((row: any) => {
                const code = normalizeReqCode(row?.[codeCol]);
                const group = getSrsExportGroup(code);
                const sameGroup = !!group && group === lastValues.group;
                if (!sameGroup) {
                    lastValues.group = group;
                    lastValues.module = "";
                    lastValues.function = "";
                    lastValues.sub_function = "";
                }
                let rawModule = normalizeReqText(row?.[moduleCol]);
                let rawFunction = normalizeReqText(row?.[functionCol]);
                let rawSubFunction = normalizeReqText(row?.[subFunctionCol]);
                const prevModule = lastValues.module || "";
                const prevFunction = lastValues.function || seenFunction;
                const prevSub = lastValues.sub_function || seenSub;
                const moduleChanged = !!rawModule && rawModule !== prevModule;
                const functionChanged = !!rawFunction && rawFunction !== prevFunction;
                if (moduleChanged && rawFunction && rawFunction === prevFunction) {
                    rawFunction = "";
                    if (functionCol) row[functionCol] = "";
                }
                if ((moduleChanged || functionChanged) && rawSubFunction && rawSubFunction === prevSub) {
                    rawSubFunction = "";
                    if (subFunctionCol) row[subFunctionCol] = "";
                }
                if (rawModule) {
                    lastValues.module = rawModule;
                    lastValues.function = "";
                    lastValues.sub_function = "";
                }
                if (rawFunction) {
                    lastValues.function = rawFunction;
                    lastValues.sub_function = "";
                }
                if (rawSubFunction) {
                    lastValues.sub_function = rawSubFunction;
                }
                if (lastValues.function) seenFunction = lastValues.function;
                if (lastValues.sub_function) seenSub = lastValues.sub_function;
                return {
                    code,
                    module: rawModule || (sameGroup ? lastValues.module || "" : ""),
                    function: rawFunction || (sameGroup ? lastValues.function || "" : ""),
                    sub_function: rawSubFunction || (sameGroup ? lastValues.sub_function || "" : ""),
                    req_detail_key: getRowReqDetailKey(row),
                };
            })
            .filter((row: any) => row.code);

        const duplicateStandardCodeMsg = validateStandardSrsCodeUnique(rows.map((row: any) => ({ code: row.code })));
        if (duplicateStandardCodeMsg) {
            throw new Error(duplicateStandardCodeMsg);
        }
        const contentStandardCodeMsg = validateStandardSrsRowContentRaw(headers, table?.rows || []);
        if (contentStandardCodeMsg) {
            throw new Error(contentStandardCodeMsg);
        }
        const hierarchyStandardMsg = validateStandardSrsHierarchyDuplicates(rows);
        if (hierarchyStandardMsg) {
            throw new Error(hierarchyStandardMsg);
        }

        try {
            dispatch({ srsTableLoading: true });
            const localTableState = {
                srsTableData: data.srsTableData || [],
                srsOtherReqData: data.srsOtherReqData || [],
                srsChangeTables: data.srsChangeTables || [],
            };
            const latestBeforeSave = localTableState.srsTableData.length
                ? localTableState
                : await fetchSrsTableState(docId);
            const oldRows = (latestBeforeSave.srsTableData || []).filter((row: any) => !!row?.id);
            const usedOldIds = new Set<number | string>();
            const usedReqCodes = new Set<string>();
            const assignments: Array<{ row: any; oldRow?: any; code: string }> = [];
            const isPersistedReqDetailKey = (key: string) => oldRows.some((item: any) => item?.id && `reqd_${item.id}` === key);
            const pendingRows = rows.filter((row: any) => {
                const rowCode = normalizeReqCode(row.code);
                if (!rowCode || usedReqCodes.has(rowCode)) return false;
                usedReqCodes.add(rowCode);
                return true;
            });
            const claimedByIndex = new Map<number, any>();
            pendingRows.forEach((row: any, index: number) => {
                const rowStableKey = normalizeReqDetailKey((row as any)?.req_detail_key || (row as any)?.__req_detail_key);
                if (!isPersistedReqDetailKey(rowStableKey)) return;
                const matchedByKey = oldRows.find((item: any) => item?.id && `reqd_${item.id}` === rowStableKey && !usedOldIds.has(item.id));
                if (matchedByKey?.id) {
                    usedOldIds.add(matchedByKey.id);
                    claimedByIndex.set(index, matchedByKey);
                }
            });
            pendingRows.forEach((row: any, index: number) => {
                const rowCode = normalizeReqCode(row.code);
                if (claimedByIndex.has(index)) {
                    assignments.push({ row, oldRow: claimedByIndex.get(index), code: rowCode });
                    return;
                }
                const rowStableKey = normalizeReqDetailKey((row as any)?.req_detail_key || (row as any)?.__req_detail_key);
                const canMapByIndex = pendingRows.length === oldRows.length;
                const matchedByCode = !rowStableKey
                    ? oldRows.find((item: any) => normalizeReqCode(item.srs_code || item.code) === rowCode && !usedOldIds.has(item.id))
                    : undefined;
                const matchedOldRow =
                    matchedByCode ||
                    (canMapByIndex && !rowStableKey && oldRows[index] && !usedOldIds.has(oldRows[index].id) ? oldRows[index] : undefined);
                if (matchedOldRow?.id) {
                    usedOldIds.add(matchedOldRow.id);
                }
                assignments.push({ row, oldRow: matchedOldRow, code: rowCode });
            });

            const normalizeSavedValue = (value: any) => normalizeReqText(value);
            const isChangedAssignment = (assignment: { row: any; oldRow?: any; code: string }) => {
                const { row, oldRow, code } = assignment;
                if (!oldRow?.id) return true;
                return normalizeReqCode(oldRow.srs_code || oldRow.code) !== code ||
                    normalizeSavedValue(oldRow.module) !== row.module ||
                    normalizeSavedValue(oldRow.function) !== row.function ||
                    normalizeSavedValue(oldRow.sub_function) !== row.sub_function;
            };
            const changedAssignments = assignments.filter(isChangedAssignment);
            const deletedOldRows = oldRows.filter((oldRow: any) => oldRow?.id && !usedOldIds.has(oldRow.id));
            if (changedAssignments.length === 0 && deletedOldRows.length === 0) {
                const orderedSrsTableData = sortSrsReqRowsByCode(latestBeforeSave.srsTableData || []);
                dispatch({
                    srsTableData: orderedSrsTableData,
                    srsOtherReqData: latestBeforeSave.srsOtherReqData,
                    srsChangeTables: latestBeforeSave.srsChangeTables,
                    srsTableLoading: false,
                });
                return orderedSrsTableData;
            }

            const changedOldIds = new Set(
                changedAssignments
                    .map((assignment) => assignment.oldRow?.id)
                    .filter((id): id is number | string => !!id)
            );
            const changedReqCodes = new Set(changedAssignments.map((assignment) => assignment.code));
            const buildSaveData = (item: any, code: string, id = 0) => ({
                id,
                doc_id: docId,
                code,
                module: item.module,
                function: item.function,
                sub_function: item.sub_function,
                location: item.location || "",
                type_code: "1",
                rcm_ids: item.rcm_ids || [],
            });

            const tempUpdates: any[] = [];
            for (const assignment of changedAssignments) {
                const oldRow = assignment.oldRow;
                if (!oldRow?.id) continue;
                const oldCode = normalizeReqCode(oldRow.srs_code || (oldRow as any).code);
                if (oldCode === assignment.code) continue;
                const tempCode = `TMP-SRS-${docId}-${oldRow.id}-${Date.now()}`;
                tempUpdates.push(buildSaveData({
                    module: oldRow.module || "",
                    function: oldRow.function || "",
                    sub_function: oldRow.sub_function || "",
                    location: oldRow.location || "",
                    rcm_ids: oldRow.rcm_ids || [],
                }, tempCode, oldRow.id));
            }
            for (const oldRow of oldRows) {
                if (usedOldIds.has(oldRow.id) || changedOldIds.has(oldRow.id)) continue;
                const oldCode = normalizeReqCode(oldRow.srs_code || (oldRow as any).code);
                if (!changedReqCodes.has(oldCode)) continue;
                const tempCode = `TMP-SRS-${docId}-${oldRow.id}-${Date.now()}`;
                tempUpdates.push(buildSaveData({
                    module: oldRow.module || "",
                    function: oldRow.function || "",
                    sub_function: oldRow.sub_function || "",
                    location: oldRow.location || "",
                    rcm_ids: oldRow.rcm_ids || [],
                }, tempCode, oldRow.id));
            }

            const upserts = changedAssignments.map(({ row, oldRow, code }) => ({
                    id: oldRow?.id || 0,
                    doc_id: docId,
                    code,
                    module: row.module,
                    function: row.function,
                    sub_function: row.sub_function,
                    location: oldRow?.location || "",
                    type_code: "1",
                    rcm_ids: oldRow?.rcm_ids || [],
            }));
            const deleteIds = deletedOldRows.map((oldRow: any) => oldRow.id).filter(Boolean);

            const batchRes: any = await ApiSrsReq.batch_save_srs_req({
                doc_id: docId,
                type_code: "1",
                temp_updates: tempUpdates,
                upserts,
                delete_ids: deleteIds,
            });
            if (batchRes.code !== ApiSrsReq.C_OK) {
                throw new Error(batchRes.msg || "SRS表保存失败");
            }

            const needsReqListRefresh = deleteIds.length > 0 ||
                changedAssignments.some(({ row, oldRow, code }) => {
                    if (!oldRow?.id) return true;
                    const oldCode = normalizeReqCode(oldRow.srs_code || (oldRow as any).code);
                    return oldCode !== code ||
                        normalizeSavedValue(oldRow.module) !== row.module ||
                        normalizeSavedValue(oldRow.function) !== row.function ||
                        normalizeSavedValue(oldRow.sub_function) !== row.sub_function;
                });

            const srsTableState = await fetchSrsTableState(docId);
            const orderedSrsTableData = sortSrsReqRowsByCode(srsTableState.srsTableData || []);
            dispatch({
                srsTableData: orderedSrsTableData,
                srsOtherReqData: srsTableState.srsOtherReqData,
                srsChangeTables: srsTableState.srsChangeTables,
                srsTableLoading: false,
            });
            if (needsReqListRefresh) {
            loadReqListData();
            }
            return { srsTableData: orderedSrsTableData };
        } catch (error: any) {
            dispatch({ srsTableLoading: false });
            message.error(error?.message || "SRS表保存失败");
            throw error;
        }
    };

    const handleSaveOtherReqTableInCurrentPage = async (table: any) => {
        const docId = params.id ? parseInt(params.id) : 0;
        if (!docId) {
            message.error("其他需求表保存失败：缺少文档信息");
            return;
        }
        const headers = table?.headers || [];
        const normalizeHeader = (value?: string) => String(value || "")
            .replace(/[\s↩\r\n\t]+/g, "")
            .replace(/[：:，,。.;；、]/g, "")
            .toLowerCase();
        const pickColumn = (matcher: (text: string) => boolean) => (
            headers.find((header: any) => matcher(normalizeHeader(header?.name)))?.code || ""
        );
        const codeCol = pickColumn((text) => isReqCodeHeaderText(text));
        const moduleCol = pickColumn((text) => text.includes("需求模块") || text.includes("模块"));
        const locationCol = pickColumn((text) => text.includes("章节") || text.includes("位置"));
        const roleCol = pickColumn((text) => text.includes("设计类型"));
        if (!codeCol || !moduleCol) {
            return;
        }
        const duplicateMsg = validateOtherReqTableRows(headers, table?.rows || []);
        if (duplicateMsg) {
            throw new Error(duplicateMsg);
        }
        const compactReqCode = (value?: string) => String(value || "").replace(/\s+/g, "");
        const normalizeReqCode = (value?: string) => compactReqCode(value).toUpperCase();
        const rows = (table?.rows || [])
            .map((row: any) => ({
                code: compactReqCode(row?.[codeCol]),
                module: normalizeReqText(row?.[moduleCol]),
                location: normalizeReqText(row?.[locationCol]),
                design_role: roleCol ? normalizeReqText(row?.[roleCol]) : "",
            }))
            .filter((row: any) => row.code);
        const currentTree = ((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) as TreeNode[];
        const chapterPlan = ensureMissingOtherReqChapters(currentTree, rows.map((row: any) => ({ ...row, type_code: "2" })));
        const chapterNoByCode = new Map(chapterPlan.filled.map((row: any) => [
            String(row.code || "").replace(/\s+/g, "").toUpperCase(),
            String(row.location || ""),
        ]));
        rows.forEach((row: any) => {
            const chapterNo = chapterNoByCode.get(String(row.code || "").replace(/\s+/g, "").toUpperCase());
            if (chapterNo) row.location = chapterNo;
        });

        try {
            dispatch({ srsTableLoading: true });
            const latestBeforeSave = await fetchSrsTableState(docId);
            const oldRows = (latestBeforeSave.srsOtherReqData || []).filter((row: any) => !!row?.id);
            const usedOldIds = new Set<number | string>();
            const usedReqCodes = new Set<string>();
            const assignments: Array<{ row: any; oldRow?: any; code: string }> = [];
            const otherReqModuleKey = (value?: string) => String(normalizeReqText(value) || "").replace(/\s+/g, "").toLowerCase();
            rows.forEach((row: any) => {
                const rowCode = normalizeReqCode(row.code);
                if (!rowCode || usedReqCodes.has(rowCode)) return;
                usedReqCodes.add(rowCode);
                const moduleKey = otherReqModuleKey(row.module);
                const moduleCandidates = moduleKey
                    ? oldRows.filter((item: any) => !usedOldIds.has(item.id) && otherReqModuleKey(item.module) === moduleKey)
                    : [];
                const matchedByModule = moduleCandidates.length === 1 ? moduleCandidates[0] : undefined;
                if (matchedByModule?.id) {
                    usedOldIds.add(matchedByModule.id);
                }
                assignments.push({ row, oldRow: matchedByModule, code: row.code });
            });
            assignments.forEach((assignment) => {
                if (assignment.oldRow?.id) return;
                const rowCode = normalizeReqCode(assignment.code);
                const matchedOldRow = oldRows.find((item: any) => (
                    normalizeReqCode(item.srs_code || item.code) === rowCode && !usedOldIds.has(item.id)
                ));
                if (!matchedOldRow?.id) return;
                assignment.oldRow = matchedOldRow;
                usedOldIds.add(matchedOldRow.id);
            });

            const isChangedAssignment = (assignment: { row: any; oldRow?: any; code: string }) => {
                const { row, oldRow, code } = assignment;
                if (!oldRow?.id) return true;
                const nextRole = roleCol ? String(row.design_role || "").trim() : String(oldRow.design_role || "").trim();
                return compactReqCode(oldRow.srs_code || oldRow.code) !== compactReqCode(code) ||
                    normalizeReqText(oldRow.module) !== row.module ||
                    normalizeReqText(oldRow.location) !== row.location ||
                    String(oldRow.design_role || "").trim() !== nextRole;
            };
            const changedAssignments = assignments.filter(isChangedAssignment);
            const deletedOldRows = oldRows.filter((oldRow: any) => oldRow?.id && !usedOldIds.has(oldRow.id));
            const persistOtherReqChapters = async (tree: TreeNode[], force = false) => {
                if (!force && !chapterPlan.changed) return;
                const cleanedContent = (tree || []).map((node: any) => cleanTreeNode(node, docId, 0));
                if (!cleanedContent.length) return;
                const saveRes: any = await Api.update_srs_doc({
                    id: docId,
                    product_id: editForm.getFieldValue("product_id"),
                    version: editForm.getFieldValue("version"),
                    folder_name: editForm.getFieldValue("folder_name") || "",
                    file_no: editForm.getFieldValue("file_no") || "",
                    change_log: data.changeDescription || "",
                    content: cleanedContent,
                    n_id: data.docNId || 0,
                });
                if (saveRes.code !== Api.C_OK) {
                    console.error(saveRes.msg || "保存其他需求章节失败");
                }
            };
            if (changedAssignments.length === 0 && deletedOldRows.length === 0) {
                const syncedTree = dedupeChangeTableNodesInTree(
                    syncTreeWithSrsTableState(
                        ((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) as TreeNode[],
                        latestBeforeSave,
                    ),
                );
                await persistOtherReqChapters(syncedTree);
                treeStructureRef.current = syncedTree;
                dispatch({
                    srsTableData: latestBeforeSave.srsTableData,
                    srsOtherReqData: latestBeforeSave.srsOtherReqData,
                    srsChangeTables: latestBeforeSave.srsChangeTables,
                    treeStructure: syncedTree,
                    srsTableLoading: false,
                });
                return syncedTree;
            }

            const changedOldIds = new Set(
                changedAssignments
                    .map((assignment) => assignment.oldRow?.id)
                    .filter((id): id is number | string => !!id)
            );
            const changedReqCodes = new Set(changedAssignments.map((assignment) => normalizeReqCode(assignment.code)));
            const buildSaveData = (item: any, code: string, id = 0) => ({
                id,
                doc_id: docId,
                code,
                module: item.module || "",
                function: "",
                sub_function: "",
                location: item.location || "",
                design_role: item.design_role || "",
                type_code: "2",
                rcm_ids: item.rcm_ids || [],
            });
            const updateReq = async (payload: any) => {
                const saveRes = payload.id
                    ? await ApiSrsReq.update_srs_req(payload)
                    : await ApiSrsReq.add_srs_req(payload);
                if (saveRes.code !== ApiSrsReq.C_OK) {
                    throw new Error(saveRes.msg || "其他需求表保存失败");
                }
            };

            for (const assignment of changedAssignments) {
                const oldRow = assignment.oldRow;
                if (!oldRow?.id) continue;
                const oldCode = normalizeReqCode(oldRow.srs_code || (oldRow as any).code);
                if (oldCode === normalizeReqCode(assignment.code)) continue;
                const tempCode = `TMP-SRS-${docId}-${oldRow.id}-${Date.now()}`;
                await updateReq(buildSaveData({
                    module: oldRow.module || "",
                    location: oldRow.location || "",
                    design_role: oldRow.design_role || "",
                    rcm_ids: oldRow.rcm_ids || [],
                }, tempCode, oldRow.id));
            }
            for (const oldRow of oldRows) {
                if (usedOldIds.has(oldRow.id) || changedOldIds.has(oldRow.id)) continue;
                const oldCode = normalizeReqCode(oldRow.srs_code || (oldRow as any).code);
                if (!changedReqCodes.has(oldCode)) continue;
                const tempCode = `TMP-SRS-${docId}-${oldRow.id}-${Date.now()}`;
                await updateReq(buildSaveData({
                    module: oldRow.module || "",
                    location: oldRow.location || "",
                    design_role: oldRow.design_role || "",
                    rcm_ids: oldRow.rcm_ids || [],
                }, tempCode, oldRow.id));
            }

            for (const assignment of changedAssignments) {
                const { row, oldRow, code } = assignment;
                await updateReq({
                    id: oldRow?.id || 0,
                    doc_id: docId,
                    code,
                    module: row.module,
                    function: "",
                    sub_function: "",
                    location: row.location || oldRow?.location || "",
                    design_role: roleCol ? (row.design_role || "") : (oldRow?.design_role || ""),
                    type_code: "2",
                    rcm_ids: oldRow?.rcm_ids || [],
                });
            }
            for (const oldRow of deletedOldRows) {
                const deleteRes: any = await ApiSrsReq.delete_srs_req({ id: oldRow.id });
                if (deleteRes.code !== ApiSrsReq.C_OK) {
                    throw new Error(deleteRes.msg || "删除其他需求失败");
                }
            }
            const srsTableState = await fetchSrsTableState(docId);
            const fetchedOther = srsTableState.srsOtherReqData || [];
            const fetchedOtherByCode = new Map<string, any>();
            fetchedOther.forEach((item: any) => {
                const code = normalizeReqCode(item?.srs_code || item?.code);
                if (code && !fetchedOtherByCode.has(code)) fetchedOtherByCode.set(code, item);
            });
            const usedOtherIds = new Set<number | string>();
            const orderedOther: any[] = [];
            rows.forEach((row: any) => {
                const item = fetchedOtherByCode.get(normalizeReqCode(row.code));
                if (item?.id && !usedOtherIds.has(item.id)) {
                    orderedOther.push(item);
                    usedOtherIds.add(item.id);
                }
            });
            fetchedOther.forEach((item: any) => {
                if (item?.id && !usedOtherIds.has(item.id)) orderedOther.push(item);
            });
            const syncedTree = dedupeChangeTableNodesInTree(
                syncTreeWithSrsTableState(
                    ((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) as TreeNode[],
                    { ...srsTableState, srsOtherReqData: orderedOther },
                ),
            );
            await persistOtherReqChapters(syncedTree, true);
            treeStructureRef.current = syncedTree;
            dispatch({
                srsTableData: srsTableState.srsTableData,
                srsOtherReqData: orderedOther,
                srsChangeTables: srsTableState.srsChangeTables,
                treeStructure: syncedTree,
                srsTableLoading: false,
            });
            return syncedTree;
        } catch (error: any) {
            dispatch({ srsTableLoading: false });
            message.error(error?.message || "其他需求表保存失败");
            throw error;
        }
    };

    // 加载需求列表数据
    const loadReqListData = () => {
        const docId = params.id ? parseInt(params.id) : 0;
        if (!docId) {
            return;
        }
        dispatch({ reqListLoading: true });
        ApiSrsReqd.list_srs_reqd({
            doc_id: docId,
            page_index: 0,
            page_size: 10000,
        }).then((res: any) => {
            if (res.code === ApiSrsReqd.C_OK) {
                const rows = res.data?.rows || [];
                const tableData = rows.map((item: any, index: number) => ({
                    key: item.req_id || `req_${index}_${Date.now()}`,
                    req_id: item.req_id,
                    doc_id: item.doc_id,
                    doc_version: item.doc_version || "",
                    code: item.code || "",
                    name: item.name || "",
                    module: item.module || "",
                    function: item.function || "",
                    sub_function: item.sub_function || "",
                    overview: item.overview || "",
                    participant: item.participant || "",
                    pre_condition: item.pre_condition || "",
                    trigger: item.trigger || "",
                    work_flow: item.work_flow || "",
                    post_condition: item.post_condition || "",
                    exception: item.exception || "",
                    constraint: item.constraint || "",
                    rcm_codes: item.rcm_codes || [],
                    type_code: item.type_code || "",
                }));
                dispatch({ reqListData: tableData, reqListLoading: false });
            } else {
                message.error(res.msg || "加载需求列表数据失败");
                dispatch({ reqListData: [], reqListLoading: false });
            }
        }).catch((error: any) => {
            console.error("加载需求列表数据失败:", error);
            message.error("加载需求列表数据失败");
            dispatch({ reqListData: [], reqListLoading: false });
        });
    };

    const handleSaveReqDetailTable = async (detail: any) => {
        const code = normalizeSrsCodeForSync(detail?.code);
        if (!code) {
            throw new Error("功能描述保存失败：缺少需求编号");
        }
        const toReqListTableData = (rows: any[]) => rows.map((item: any, index: number) => ({
            key: item.req_id || `req_${index}_${Date.now()}`,
            req_id: item.req_id,
            doc_id: item.doc_id,
            doc_version: item.doc_version || "",
            code: item.code || "",
            name: item.name || "",
            module: item.module || "",
            function: item.function || "",
            sub_function: item.sub_function || "",
            overview: item.overview || "",
            participant: item.participant || "",
            pre_condition: item.pre_condition || "",
            trigger: item.trigger || "",
            work_flow: item.work_flow || "",
            post_condition: item.post_condition || "",
            exception: item.exception || "",
            constraint: item.constraint || "",
            rcm_codes: item.rcm_codes || [],
            type_code: item.type_code || "",
        }));
        let existed = (data.reqListData || []).find((item: any) => normalizeSrsCodeForSync(item?.code) === code);
        if (!existed?.req_id) {
            const changeReq = (data.srsChangeTables || [])
                .flatMap((table: any) => table.data || [])
                .find((item: any) => normalizeSrsCodeForSync(item?.srs_code || item?.code) === code);
            if (changeReq?.id) {
                existed = {
                    ...changeReq,
                    code: changeReq.srs_code || changeReq.code,
                };
            }
        }
        if (!existed?.req_id) {
            const docId = params.id ? parseInt(params.id) : 0;
            const latestRes: any = await ApiSrsReqd.list_srs_reqd({
                doc_id: docId,
                page_index: 0,
                page_size: 10000,
            });
            if (latestRes.code === ApiSrsReqd.C_OK) {
                const latestRows = latestRes.data?.rows || [];
                existed = latestRows.find((item: any) => normalizeSrsCodeForSync(item?.code) === code);
                dispatch({ reqListData: toReqListTableData(latestRows) });
            }
        }
        if (!existed?.req_id) {
            const sourceReq = (data.srsTableData || []).find((item: any) => normalizeSrsCodeForSync(item?.srs_code || item?.code) === code) ||
                (data.srsOtherReqData || []).find((item: any) => normalizeSrsCodeForSync(item?.srs_code || item?.code) === code) ||
                (data.srsChangeTables || [])
                    .flatMap((table: any) => table.data || [])
                    .find((item: any) => normalizeSrsCodeForSync(item?.srs_code || item?.code) === code);
            existed = {
                ...(sourceReq || {}),
                code: sourceReq?.srs_code || sourceReq?.code || detail.code,
                name: detail.name || sourceReq?.sub_function || sourceReq?.function || sourceReq?.module || "",
            };
        }
        const detailFields = {
            overview: detail.overview ?? "",
            participant: detail.participant ?? "",
            pre_condition: detail.pre_condition ?? "",
            trigger: detail.trigger ?? "",
            work_flow: detail.work_flow ?? "",
            post_condition: detail.post_condition ?? "",
            exception: detail.exception ?? "",
            constraint: detail.constraint ?? "",
        };
        const docId = params.id ? parseInt(params.id) : 0;
        if (!existed.req_id) {
            const latestBeforeSave: any = await ApiSrsReqd.list_srs_reqd({
                doc_id: docId,
                page_index: 0,
                page_size: 10000,
            });
            if (latestBeforeSave.code === ApiSrsReqd.C_OK) {
                const latestRows = latestBeforeSave.data?.rows || [];
                const latestExisted = latestRows.find((item: any) => normalizeSrsCodeForSync(item?.code) === code);
                if (latestExisted?.req_id) {
                    existed = latestExisted;
                    dispatch({ reqListData: toReqListTableData(latestRows) });
                }
            }
        }
        const payload = existed.req_id
            ? {
                req_id: existed.req_id,
                ...detailFields,
            }
            : {
                doc_id: docId,
                code: existed.code || detail.code || "",
                name: detail.name || existed.name || existed.sub_function || existed.function || existed.module || "",
                ...detailFields,
            };
        let res: any = existed.req_id
            ? await ApiSrsReqd.update_srs_reqd(payload)
            : await ApiSrsReqd.add_srs_reqd(payload);
        if (res.code !== ApiSrsReqd.C_OK && !existed.req_id && /已存在/.test(String(res.msg || ""))) {
            const latestWhenDuplicated: any = await ApiSrsReqd.list_srs_reqd({
                doc_id: docId,
                page_index: 0,
                page_size: 10000,
            });
            if (latestWhenDuplicated.code === ApiSrsReqd.C_OK) {
                const latestRows = latestWhenDuplicated.data?.rows || [];
                const latestExisted = latestRows.find((item: any) => normalizeSrsCodeForSync(item?.code) === code);
                if (latestExisted?.req_id) {
                    existed = latestExisted;
                    dispatch({ reqListData: toReqListTableData(latestRows) });
                    res = await ApiSrsReqd.update_srs_reqd({
                        req_id: latestExisted.req_id,
                        ...detailFields,
                    });
                }
            }
            if (res.code !== ApiSrsReqd.C_OK) {
                res = { code: ApiSrsReqd.C_OK, msg: "功能描述已存在，已刷新" };
            }
        }
        if (res.code !== ApiSrsReqd.C_OK) {
            throw new Error(res.msg || "功能描述保存失败");
        }
        const latestAfterSave: any = await ApiSrsReqd.list_srs_reqd({
            doc_id: docId,
            page_index: 0,
            page_size: 10000,
        });
        if (latestAfterSave.code === ApiSrsReqd.C_OK) {
            dispatch({ reqListData: toReqListTableData(latestAfterSave.data?.rows || []) });
        } else {
            const hasExistingReqListItem = (data.reqListData || []).some((item: any) => item.req_id === existed.req_id);
            const nextReqListData = hasExistingReqListItem
                ? (data.reqListData || []).map((item: any) => (
                    item.req_id === existed.req_id ? { ...item, ...detailFields } : item
                ))
                : [...(data.reqListData || []), { ...existed, ...detailFields, code: detail.code }];
            dispatch({ reqListData: nextReqListData });
        }
        message.success(res.msg || "功能描述已保存");
    };

    const normalizeText = (value?: string) => (value || "").replace(/\s+/g, "");
    const hasTableContent = (node: TreeNode) => !!(node.table && Array.isArray(node.table.rows) && node.table.rows.length > 0);
    const getTableText = (node: TreeNode) => {
        if (!hasTableContent(node) || !node.table) return "";
        const headerTxt = (node.table.headers || []).map((h) => h.name || "").join(" ");
        const rowTxt = (node.table.rows || []).map((row) => Object.values(row || {}).join(" ")).join(" ");
        return `${headerTxt} ${rowTxt}`;
    };
    const isApprovalTable = (node: TreeNode) => {
        const txt = getTableText(node);
        return ["编制科室", "编制部门", "文件版本", "编制人", "审核人", "批准人", "生效日期"].filter((k) => txt.includes(k)).length >= 5;
    };
    const isChangeLogTable = (node: TreeNode) => {
        const txt = getTableText(node);
        return ["修改日期", "版本号", "修订说明", "修订人", "批准人"].every((k) => txt.includes(k));
    };
    const isCatalogNode = (node: TreeNode) => normalizeText(node.title).includes("目录");
    const isApprovalNode = (node: TreeNode) => normalizeText(node.title).includes("需求规格说明") || isApprovalTable(node);
    const isChangeLogNode = (node: TreeNode) => normalizeText(node.title).includes("文件修订记录") || isChangeLogTable(node);
    const isImportedCatalogNode = (node: TreeNode) => {
        const title = String(node.title || "").trim();
        const text = String(node.text || "");
        if (/^导入正文$/.test(title) && /目录/.test(text) && /\d+(?:\.\d+)*\.?\s+.+\s+\d+/.test(text)) {
            return true;
        }
        // Word 目录项会带页码，如“1 介绍 1”“2.2 物理拓扑图 6”，正文标题不会带最后的页码。
        if (/^\d+(?:\.\d+)*\.?\s+\S.*\s+\d+$/.test(title)) {
            return true;
        }
        return false;
    };

    const subtreeMatches = (node: TreeNode, matchFn: (n: TreeNode) => boolean): boolean => {
        if (matchFn(node)) return true;
        return (node.children || []).some((child) => subtreeMatches(child, matchFn));
    };
    const collectSubtreeIds = (node: TreeNode): number[] => {
        const ids = [node.id];
        (node.children || []).forEach((child) => ids.push(...collectSubtreeIds(child)));
        return ids;
    };
    const collectMatchedSubtreeIds = (nodes: TreeNode[], matchFn: (n: TreeNode) => boolean): number[] => {
        return (nodes || []).flatMap((node) => {
            if (matchFn(node)) {
                return collectSubtreeIds(node);
            }
            return collectMatchedSubtreeIds(node.children || [], matchFn);
        });
    };
    const collectTableNodes = (node: TreeNode): TreeNode[] => {
        const list: TreeNode[] = [];
        const walk = (item: TreeNode) => {
            if (hasTableContent(item)) list.push(item);
            (item.children || []).forEach(walk);
        };
        walk(node);
        return list;
    };

    const treeRoots = data.treeStructure as TreeNode[];
    const approvalRoot = treeRoots.find((node) => normalizeText(node.title).includes("需求规格说明"));
    const changeLogRoot = treeRoots.find((node) => normalizeText(node.title).includes("文件修订记录"));
    const approvalRoots = approvalRoot ? [approvalRoot] : treeRoots.filter((node) => subtreeMatches(node, isApprovalNode));
    const changeLogRoots = changeLogRoot ? [changeLogRoot] : treeRoots.filter((node) => subtreeMatches(node, isChangeLogNode));
    const hiddenNodeIds = Array.from(new Set([
        ...collectMatchedSubtreeIds(treeRoots, (node) => isCatalogNode(node) || isImportedCatalogNode(node)),
        ...treeRoots
            .filter((node) => subtreeMatches(node, isApprovalNode) || subtreeMatches(node, isChangeLogNode))
            .flatMap((node) => collectSubtreeIds(node)),
    ]));
    const updateExtractedTableCell = (targetNodeId: number, rowIndex: number, colCode: string, value: string) => {
        const updateNode = (nodes: TreeNode[]): TreeNode[] => {
            return (nodes || []).map((node) => {
                const isTarget = String(node.id) === String(targetNodeId) || String(node.n_id || "") === String(targetNodeId);
                if (isTarget && node.table?.rows) {
                    const nextRows = [...node.table.rows];
                    while (nextRows.length <= rowIndex) {
                        nextRows.push({});
                    }
                    const currentRow = { ...(nextRows[rowIndex] || {}) };
                    currentRow[colCode] = value;
                    nextRows[rowIndex] = currentRow;
                    return {
                        ...node,
                        table: {
                            ...node.table,
                            rows: nextRows,
                        },
                    };
                }
                return {
                    ...node,
                    children: updateNode(node.children || []),
                };
            });
        };
        dispatch({ treeStructure: updateNode(data.treeStructure as TreeNode[]) });
    };

    const approvalHeaders = [
        { code: "label1", name: "" },
        { code: "value1", name: "" },
        { code: "label2", name: "" },
        { code: "value2", name: "" },
    ];

    const normalizeApprovalRows = (node: TreeNode) => {
        const headers = node.table?.headers || [];
        const rows = node.table?.rows || [];
        const first = rows[0] || {};
        if (headers.some((header: any) => header.code === "label1")) {
            return rows;
        }
        const getVal = (code: string) => (first as any)[code] || "";
        return [
            { label1: "编制部门", value1: getVal("dept"), label2: "文件版本", value2: getVal("version") },
            { label1: "编制人", value1: getVal("author"), label2: "日期", value2: "" },
            { label1: "审核人", value1: getVal("reviewer"), label2: "日期", value2: "" },
            { label1: "批准人", value1: getVal("approver"), label2: "日期", value2: "" },
            { label1: "生效日期", value1: getVal("effective_date"), label2: "", value2: "" },
        ];
    };

    const updateApprovalTableCell = (targetNodeId: number, rowIndex: number, colCode: string, value: string) => {
        const updateNode = (nodes: TreeNode[]): TreeNode[] => (nodes || []).map((node) => {
            const isTarget = String(node.id) === String(targetNodeId) || String(node.n_id || "") === String(targetNodeId);
            if (isTarget && node.table) {
                const rows = normalizeApprovalRows(node).map((row: any) => ({ ...row }));
                rows[rowIndex] = { ...(rows[rowIndex] || {}), [colCode]: value };
                return { ...node, table: { ...node.table, headers: approvalHeaders, rows } };
            }
            return { ...node, children: updateNode(node.children || []) };
        });
        dispatch({ treeStructure: updateNode(data.treeStructure as TreeNode[]) });
    };

    const renderApprovalTable = (node: TreeNode, keyPrefix: string) => {
        const columns = approvalHeaders.map((header, index) => ({
            title: "",
            dataIndex: header.code,
            key: `${keyPrefix}-col-${header.code}`,
            render: (text: string, _record: any, rowIndex: number) => {
                const isLabel = index === 0 || index === 2;
                if (typeof text === "string" && text.startsWith("data:image")) {
                    return <img src={text} alt="签名" style={{ height: 44, width: "auto", maxWidth: "100%", objectFit: "contain", display: "inline-block", verticalAlign: "middle" }} />;
                }
                if (isReadOnly || isLabel) return text || "";
                return (
                    <Input.TextArea
                        value={text || ""}
                        onChange={(e) => updateApprovalTableCell(node.id, rowIndex, header.code, e.target.value)}
                        autoSize={{ minRows: 1, maxRows: 4 }}
                    />
                );
            },
        }));
        const dataSource = normalizeApprovalRows(node).map((row: any, index: number) => ({ key: `${keyPrefix}-row-${index}`, ...row }));
        return (
            <Table
                key={`${keyPrefix}-${node.id}`}
                className={`srs-cover-table srs-approval-table${!isReadOnly ? " srs-extracted-edit-table" : ""}`}
                dataSource={dataSource}
                columns={columns}
                pagination={false}
                size="small"
                bordered
            />
        );
    };

    const renderExtractedTable = (node: TreeNode, keyPrefix: string) => {
        if (!node.table?.headers || !node.table?.rows) return null;
        if (isApprovalTable(node)) {
            return renderApprovalTable(node, keyPrefix);
        }
        const isChangeRecordTable = isChangeLogTable(node);
        const normalizedRows = [...(node.table.rows || [])];
        if (isChangeRecordTable) {
            while (normalizedRows.length < 5) {
                normalizedRows.push({});
            }
        }
        const columns = node.table.headers.map((header, index) => ({
            title: header.name || `列${index + 1}`,
            dataIndex: header.code,
            key: `${keyPrefix}-col-${header.code}`,
            render: (text: string, _record: any, rowIndex: number) => {
                if (isReadOnly) return text || "-";
                return (
                    <Input.TextArea
                        value={text || ""}
                        onChange={(e) => updateExtractedTableCell(node.id, rowIndex, header.code, e.target.value)}
                        autoSize={{ minRows: 1, maxRows: 4 }}
                    />
                );
            },
        }));
        const dataSource = normalizedRows.map((row, index) => ({ key: `${keyPrefix}-row-${index}`, ...row }));
        return (
            <Table
                key={`${keyPrefix}-${node.id}`}
                className={`${isChangeRecordTable ? "srs-change-log-table" : "srs-cover-table"}${!isReadOnly ? " srs-extracted-edit-table" : ""}`}
                dataSource={dataSource}
                columns={columns}
                pagination={false}
                size="small"
                bordered
                scroll={{ x: Math.max(800, columns.length * 180) }}
            />
        );
    };

    // 封面 / 文件修订记录：作为左目录顶部两个入口，右侧渲染其内容（编辑逻辑不变）
    const coverExtraNavSections = [
        {
            key: "cover",
            title: "封面",
            content: (
                <div className="extracted-doc-section">
                    <div className="extracted-item-title">需求规格说明</div>
                    {approvalRoots.length > 0
                        ? approvalRoots
                            .flatMap((root) => collectTableNodes(root))
                            .filter((node) => isApprovalTable(node))
                            .map((node, idx) => renderExtractedTable(node, `approval-${idx}`))
                        : <div className="extracted-empty">暂无</div>}
                </div>
            ),
        },
        {
            key: "changelog",
            title: "文件修订记录",
            content: (
                <div className="extracted-doc-section">
                    <div className="extracted-item-title">文件修订记录</div>
                    {changeLogRoots.length > 0
                        ? changeLogRoots
                            .flatMap((root) => collectTableNodes(root))
                            .filter((node) => isChangeLogTable(node))
                            .map((node, idx) => renderExtractedTable(node, `change-${idx}`))
                        : <div className="extracted-empty">暂无</div>}
                </div>
            ),
        },
        {
            key: "change_desc",
            title: ts("srs_doc.version_change_description"),
            content: (
                <div className="extracted-doc-section">
                    <div className="doc-section-header">
                        <div className="change-desc-title">
                            {ts("srs_doc.version_change_description")}
                        </div>
                        {!isReadOnly && (
                            <Button
                                type="primary"
                                icon={<EditOutlined />}
                                onClick={handleEditChangeDesc}>
                                {ts("srs_doc.edit_change_description")}
                            </Button>
                        )}
                    </div>
                    <div className={`doc-desc-content ${data.changeDescription ? "has-content" : ""}`}>
                        {data.changeDescription || ts("srs_doc.no_change_description")}
                    </div>
                </div>
            ),
        },
    ];

    // 展开/折叠SRS表、需求列表（已改为弹框，此处保留供注释块恢复用）
    // const handleToggleSrsTable = () => { ... };
    // const handleToggleReqList = () => { ... };

    // 保存目录结构
    const handleSaveTreeStructure = () => {
            editForm.validateFields().then(() => {
                doSaveTreeStructure();
            }).catch(() => {
            message.error("请先完善必填项");
            });
    };

    const doSaveTreeStructure = async () => {
        const productId = editForm.getFieldValue("product_id");
        const version = editForm.getFieldValue("version");
        const docId = params.id ? parseInt(params.id) : 0;

        const srsTableState = {
            srsTableData: data.srsTableData || [],
            srsOtherReqData: data.srsOtherReqData || [],
            srsChangeTables: data.srsChangeTables || [],
        };
        const baseTree = ((treeStructureRef.current || []).length > 0 ? treeStructureRef.current : data.treeStructure) || [];
        // 全局保存前把 srs_req 最新行写回内嵌标准需求表，避免「保存表格已改、content 里仍是旧 rows」。
        const currentTree = dedupeChangeTableNodesInTree(
            syncTreeWithSrsTableStateForDisplay(
                syncChangeReqTablesToTree(
                    normalizeChangeTableNodeTitles(baseTree as TreeNode[]),
                    srsTableState.srsChangeTables,
                ),
                srsTableState,
            ),
        );
        treeStructureRef.current = currentTree;
        const values = editForm.getFieldsValue();
        const validationMsg = validateSrsDocRequired({ ...values, product_id: productId, version }, currentTree);
        if (validationMsg) {
            message.error(validationMsg);
            return;
        }
        // 功能描述章节是否齐全只作为提示（warning），不阻断保存；
        // 这样在其他普通章节加普通表后做全局保存时，不会被 7 章节遗留状况卡死。
        const treeReqRowsForWarn = collectReqRowsFromTree(currentTree);
        const treeMainRowsForWarn = treeReqRowsForWarn.mainRows.filter((row: any) => !/变更/.test(String(row?.table_name || "")));
        const embeddedMainTableCountForWarn = treeReqRowsForWarn.standardMainReqTableCount || countStandardMainReqTablesInTree(currentTree);
        const apiMainRowsForWarn = (data.srsTableData || []) as any[];
        const mainRowsSourceForWarn = (
            embeddedMainTableCountForWarn > 1 && apiMainRowsForWarn.length
                ? apiMainRowsForWarn
                : (treeMainRowsForWarn.length ? treeMainRowsForWarn : apiMainRowsForWarn)
        );
        const mainRowsForWarn = fillMergedMainReqRows(mainRowsSourceForWarn)
            .filter((row: any) => normalizeReqText(row?.srs_code || row?.code) || normalizeReqText(row?.module) || normalizeReqText(row?.function) || normalizeReqText(row?.sub_function));
        const reqChapterMatchMsg = validateReqChapterMatches(mainRowsForWarn, (data.srsChangeTables || []) as any[], currentTree);
        if (reqChapterMatchMsg) {
            message.warning(reqChapterMatchMsg);
        }
        const duplicateMsg = await validateSrsDocVersionUnique(productId, version, docId);
        if (duplicateMsg) {
            message.error(duplicateMsg);
            return;
        }
        dispatch({ saving: true });
        const cleanedContent = currentTree.map((node: any) => 
            cleanTreeNode(node, docId, 0)
        );
        if (!cleanedContent.length) {
            dispatch({ saving: false });
            message.error("保存失败：当前文档结构为空，请刷新后重试");
            return;
        }

        const payload = {
            id: docId,
            product_id: productId,
            version: version,
            file_no: editForm.getFieldValue("file_no"),
            folder_name: editForm.getFieldValue("folder_name"),
            change_log: data.changeDescription || "",
            content: cleanedContent,
            n_id: data.docNId || 0, // 文档级别的 n_id，编辑时使用从后端获取的值，新增时为0
        };
        console.log(payload);

        // 根据是否有 id 判断是新增还是更新
        const apiCall = params.id 
            ? Api.update_srs_doc(payload)
            : Api.add_srs_doc(payload);

        apiCall.then((res: any) => {
            dispatch({ saving: false });
            if (res.code === Api.C_OK) {
                message.success("保存成功");
                // 如果是新增，跳转到编辑页面
                if (!params.id && res.data?.id) {
                    navigate(`/srs_docs/edit/${res.data.id}`, { replace: true });
                } else if (params.id) {
                    // 如果是编辑，重新加载数据以获取后端生成的新 n_id
                    Api.get_srs_doc({ id: params.id }).then(async (reloadRes: any) => {
                        if (reloadRes.code === Api.C_OK) {
                            const targetRow = reloadRes.data;
                            const reloadTableState = await fetchSrsTableState(docId);
                            const parsedContentRaw = (targetRow.content || []).map((node: any) => parseTreeNode(node));
                            const reloadProduct = (data.products as any[]).find((p: any) => p.id === targetRow.product_id);
                            const remappedContent = await remapProductBoundDocImages(
                                parsedContentRaw,
                                targetRow.product_id,
                                targetRow.version,
                                reloadProduct?.full_version || targetRow.product_version,
                            );
                            const parsedContent = dedupeChangeTableNodesInTree(
                                syncTreeWithSrsTableStateForDisplay(remappedContent, reloadTableState),
                            );
                            const derivedCoverTitle = extractCoverTitleFromTree(parsedContent);
                            const derivedFileNo = extractFileNoFromTree(parsedContent);

                            // 更新表单数据
                            editForm.setFieldsValue({
                                id: targetRow.id,
                                product_id: targetRow.product_id,
                                version: targetRow.version,
                                folder_name: targetRow.folder_name || derivedCoverTitle || "",
                                file_no: isIncompleteFileNo(targetRow.file_no) ? (derivedFileNo || targetRow.file_no || "") : targetRow.file_no,
                            });

                            dispatch({ 
                                changeDescription: targetRow.change_log || "",
                                docNId: targetRow.n_id || 0,
                                treeStructure: parsedContent,
                                srsTableData: reloadTableState.srsTableData,
                                srsOtherReqData: reloadTableState.srsOtherReqData,
                                srsChangeTables: sortSrsChangeTables(reloadTableState.srsChangeTables),
                            });
                            treeStructureRef.current = parsedContent;
                            
                        }
                    });
                }
            } else {
                message.error(res.msg === "数据已存在！" ? buildDuplicateVersionMessage(version) : (res.msg || ts("save_failed")));
            }
        }).catch((error) => {
            dispatch({ saving: false });
            message.error(ts("save_failed"));
            console.error(ts("save_failed"), error);
        });
    };

    return (
        <div className={`page div-v srs-doc-detail ${isReadOnly ? 'read-only' : ''}`}>
            <Form
                className="srs-toolbar-form"
                form={editForm}
                onFinish={doSave}
                layout="inline">
                <div className="div-h center-v srs-toolbar">
                    <Form.Item hidden name="id">
                        <Input allowClear />
                    </Form.Item>
                    <Form.Item hidden name="folder_name">
                        <Input allowClear />
                    </Form.Item>
                    <Form.Item hidden name="file_no">
                        <Input allowClear />
                    </Form.Item>
                    {!isReadOnly && (
                        <>
                            <Form.Item
                                className="srs-toolbar-item"
                                label={ts("srs_doc.select_product")}
                                name="product_id"
                                rules={[{ required: true, message: "" }]}>
                                <ProductVersionSelect
                                    products={data.products}
                                    allowClear
                                    namePlaceholder={ts("product.name")}
                                    versionPlaceholder={ts("product.full_version")}
                                    onChange={(value) => editForm.setFieldValue("product_id", value)}
                                />
                            </Form.Item>
                            <Form.Item
                                className="srs-toolbar-item"
                                label={data.isEdit ? ts("srs_doc.current_version") : ts("srs_doc.version_label")}
                                name="version"
                                rules={[{ required: true, message: "" }]}>
                                <Input allowClear placeholder={ts("srs_doc.please_input_version")} style={{ width: 130 }} />
                            </Form.Item>
                        </>
                    )}
                    <div className="expand"></div>
                    {!isReadOnly && (
                    <Space>
                        <Button
                            type="primary"
                            icon={<DownloadOutlined />}
                            loading={data.exporting}
                            onClick={handleExport}
                            disabled={!data.isEdit}>
                            {ts("export")}
                        </Button>
                        <Button
                            type="primary"
                            icon={<FileAddOutlined />}
                            onClick={handleInitTemplate}>
                            {ts("srs_doc.init_template")}
                        </Button>
                        <Button
                            type="primary"
                            loading={data.saving}
                            onClick={handleSaveTreeStructure}>
                            {ts("save")}
                        </Button>
                    </Space>
                    )}
                    <Button
                        className="srs-toolbar-back"
                        icon={<ArrowLeftOutlined />}
                        onClick={() => navigate("/srs_docs")}>
                        {ts("back")}
                    </Button>
                </div>
            </Form>
            <div className="div-v detail-content">

                {/* SRS表区域 - 已改为弹框 */}
                {/* <div className="doc-section">
                    <div className="doc-section-header" onClick={handleToggleSrsTable} style={{ cursor: 'pointer' }}>
                        <div className="doc-section-title">
                            {ts("srs_doc.srs_table") || "SRS表"}
                        </div>
                        <Button 
                            type="link" 
                            icon={data.srsTableExpanded ? <CaretDownOutlined /> : <CaretRightOutlined />}
                        />
                    </div>
                    {data.srsTableExpanded && (
                        <Table 
                            dataSource={data.srsTableData} 
                            columns={[...]}
                            rowKey="key"
                            pagination={false}
                            loading={data.srsTableLoading}
                        />
                    )}
                </div> */}

                {/* 需求列表区域 - 已改为弹框 */}
                {/* <div className="doc-section">
                    <div className="doc-section-header" onClick={handleToggleReqList} style={{ cursor: 'pointer' }}>
                        <div className="doc-section-title">
                            {ts("menu.srs_req") || "需求列表"}
                        </div>
                        <Button 
                            type="link" 
                            icon={data.reqListExpanded ? <CaretDownOutlined /> : <CaretRightOutlined />}
                        />
                    </div>
                    {data.reqListExpanded && (
                        <Table ... />
                    )}
                </div> */}

                <div className="doc-section doc-section-flex">
                    {!isReadOnly && (
                        <div className="doc-section-header">
                            <div className="doc-section-title">{ts("srs_doc.directory_structure") || ts("srs_doc.directory") || "目录结构"}</div>
                        </div>
                    )}
                    {params.id && data.loading ? (
                        <div style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: 320, flex: 1 }}>
                            <Spin size="large" />
                        </div>
                    ) : (
                        <TreeStructure
                            key={`srs-tree-${params.id || "new"}-${data.treeRefreshKey || 0}`}
                            value={data.treeStructure}
                            onChange={isReadOnly ? undefined : (value) => {
                                treeStructureRef.current = value as TreeNode[];
                                dispatch({ treeStructure: value });
                            }}
                            docId={params.id ? parseInt(params.id) : undefined}
                            productId={displayProductId}
                            docVersion={displayDocVersion}
                            productVersion={displayProductVersion}
                            hiddenNodeIds={hiddenNodeIds}
                            extraNavSections={coverExtraNavSections}
                            onAddRoot={isReadOnly ? undefined : handleAddRootNode}
                            onNodeDelete={isReadOnly ? undefined : handleNodeDelete}
                            readOnly={isReadOnly}
                            rcmOptions={data.rcmOptions}
                            srsReqPreview={srsReqPreviewForTree}
                            enableStandardReqAutoSync={!params.id}
                            reqDetails={reqListDataForTree as any[]}
                            srsReqLoading={data.srsTableLoading}
                            onNodesSnapshot={(nodes) => {
                                treeStructureRef.current = (nodes || []) as TreeNode[];
                            }}
                            onOpenSrsTable={() => {
                                loadSrsTableData();
                                dispatch({ showSrsTableModal: true });
                            }}
                            onOpenReqList={() => {
                                loadSrsTableData();
                                loadReqListData();
                                dispatch({ showReqListModal: true });
                            }}
                            onEditSrsChangeTable={openChangeReqEditModal}
                            onDeleteSrsChangeTable={handleDeleteChangeReqTableInCurrentPage}
                            onAddSrsChangeTable={() => {
                                loadSrsTableData();
                                openAddChangeTableModal();
                            }}
                            onSaveReqDetailTable={handleSaveReqDetailTable}
                            onSaveSrsReqTable={handleSaveSrsReqTableInCurrentPage}
                            onSaveOtherReqTable={handleSaveOtherReqTableInCurrentPage}
                            onSaveSrsChangeReqTable={handleSaveChangeReqInCurrentPage}
                        />
                    )}
                    </div>
            </div>

            {/* 编辑版本变更说明的Modal */}
            <Modal
                title={ts("srs_doc.version_change_description")}
                open={data.showChangeDescModal}
                onOk={handleSaveChangeDesc}
                onCancel={handleCancelChangeDesc}
                okText={ts("save")}
                cancelText={ts("cancel")}
                width={600}>
                <div className="change-desc-modal">
                    <div className="change-desc-label">{ts("srs_doc.change_description_label")}</div>
                    <Input.TextArea
                        className="change-desc-textarea"
                        rows={6}
                        placeholder={ts("srs_doc.please_input_change_description")}
                        value={data.tempChangeDescription}
                        onChange={(e) => {
                            dispatch({ tempChangeDescription: e.target.value });
                        }}
                    />
                </div>
            </Modal>

            {/* SRS表弹框 */}
            <Modal
                className="srs-table-modal"
                title={ts("srs_doc.srs_table") || "SRS表"}
                open={data.showSrsTableModal}
                onCancel={() => dispatch({ showSrsTableModal: false })}
                footer={null}
                width={1200}>
                <div style={{ marginBottom: 12, fontWeight: 600 }}>{ts("srs_doc.srs_table") || "产品需求列表"}</div>
                <Table
                    dataSource={filteredSrsTableData}
                    columns={[
                        { title: ts("srs_doc.srs_code") || "需求编号", dataIndex: "srs_code", width: 160, render: (t: string) => t || "-" },
                        { title: ts("srs_doc.module") || "模块", dataIndex: "module", width: 180, render: (t: string) => t || "-" },
                        { title: ts("srs_doc.function") || "功能", dataIndex: "function", width: 360, render: (t: string) => t ? <span style={{ whiteSpace: 'pre-line', wordBreak: 'break-word' }}>{t}</span> : "-" },
                        { title: ts("srs_doc.sub_function") || "子功能", dataIndex: "sub_function", width: 360, render: (t: string) => t ? <span style={{ whiteSpace: 'pre-line', wordBreak: 'break-word' }}>{t}</span> : "-" },
                    ]}
                    rowKey="key"
                    pagination={false}
                    loading={data.srsTableLoading}
                    locale={{ emptyText: "暂无数据" }}
                    scroll={{ x: 1060 }}
                />

                <div style={{ marginTop: 20, marginBottom: 12, fontWeight: 600 }}>{ts("srs_doc.other_req_list") || "其他需求列表"}</div>
                <Table
                    dataSource={filteredSrsOtherReqData}
                    columns={[
                        { title: ts("srs_doc.srs_code") || "需求编号", dataIndex: "srs_code", width: 180, render: (t: string) => t || "-" },
                        { title: ts("srs_doc.module") || "需求模块", dataIndex: "module", width: 320, render: (t: string) => t || "-" },
                        { title: "设计类型", dataIndex: "design_role", width: 160, render: (t: string, row: any) => (row?.module === "图像接收" ? "DataProcessing" : row?.module === "图像存储" ? "RePACS" : (row?.module === "图像处理" || row?.module === "图像预测") ? "DLServer" : row?.module === "图像显示" ? "NeoViewer" : t || "-") },
                        { title: ts("srs_doc.chapter_number") || "对应的章节号", dataIndex: "location", width: 320, render: (t: string) => t || "-" },
                    ]}
                    rowKey="key"
                    pagination={false}
                    loading={data.srsTableLoading}
                    locale={{ emptyText: "暂无数据" }}
                    scroll={{ x: 820 }}
                />

                {!isReadOnly && (
                    <div style={{ marginTop: 20, textAlign: "right" }}>
                        <Button
                            type="primary"
                            icon={<PlusOutlined />}
                            loading={data.srsTableLoading}
                            onClick={openAddChangeTableModal}
                        >
                            {ts("srs_doc.add_change_table") || "新增变更表格"}
                        </Button>
                    </div>
                )}

                {(filteredSrsChangeTables || []).map((table: any) => (
                    <div key={`change_tbl_${table.id}`} style={{ marginTop: 20 }}>
                        <div style={{ marginBottom: 12, fontWeight: 600 }}>{table.title || "变更表格"}</div>
                        <Table
                            dataSource={table.data || []}
                            columns={[
                                { title: ts("srs_doc.srs_code") || "需求编号", dataIndex: "srs_code", width: 160, render: (t: string) => t || "-" },
                                { title: ts("srs_doc.module") || "模块", dataIndex: "module", width: 180, render: (t: string) => t || "-" },
                                { title: ts("srs_doc.function") || "功能", dataIndex: "function", width: 360, render: (t: string) => t ? <span style={{ whiteSpace: 'pre-line', wordBreak: 'break-word' }}>{t}</span> : "-" },
                                { title: ts("srs_doc.sub_function") || "子功能", dataIndex: "sub_function", width: 360, render: (t: string) => t ? <span style={{ whiteSpace: 'pre-line', wordBreak: 'break-word' }}>{t}</span> : "-" },
                            ]}
                            rowKey="key"
                            pagination={false}
                            loading={data.srsTableLoading}
                            locale={{ emptyText: "暂无数据" }}
                            scroll={{ x: 1060 }}
                        />
                    </div>
                ))}
            </Modal>

            {/* 需求列表弹框 */}
            <Modal
                className="req-list-modal"
                title={ts("srs_doc.req_list") || "需求列表"}
                open={data.showReqListModal}
                onCancel={() => dispatch({ showReqListModal: false })}
                footer={null}
                width={1600}>
                <Table
                    dataSource={data.reqListData}
                    tableLayout="fixed"
                    columns={[
                        {
                            title: ts("srs_doc.srs_code") || "需求编号",
                            dataIndex: "code",
                            width: 120,
                            render: (t: string) => <span style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{t || "-"}</span>,
                        },
                        {
                            title: ts("srs_reqd.name") || "需求名称",
                            dataIndex: "name",
                            width: 160,
                            render: (t: string) => <span style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{t || "-"}</span>,
                        },
                        { title: ts("srs_reqd.overview") || "需求概述", dataIndex: "overview", width: 220, ellipsis: true, render: (t: string) => renderOneLineWithTooltip(t) },
                        { title: ts("srs_doc.main_participant") || "主参加者", dataIndex: "participant", width: 120, ellipsis: true, render: (t: string) => renderOneLineWithTooltip(t) },
                        { title: ts("test_case.precondition") || "前置条件", dataIndex: "pre_condition", width: 200, ellipsis: true, render: (t: string) => renderOneLineWithTooltip(t) },
                        { title: ts("srs_doc.trigger") || "触发器", dataIndex: "trigger", width: 120, ellipsis: true, render: (t: string) => renderOneLineWithTooltip(t) },
                        { title: ts("srs_doc.workflow") || "工作流", dataIndex: "work_flow", width: 200, ellipsis: true, render: (t: string) => renderOneLineWithTooltip(t) },
                        { title: ts("srs_doc.postcondition") || "后置条件", dataIndex: "post_condition", width: 200, ellipsis: true, render: (t: string) => renderOneLineWithTooltip(t) },
                        { title: ts("srs_doc.exception") || "异常情况", dataIndex: "exception", width: 200, ellipsis: true, render: (t: string) => renderOneLineWithTooltip(t) },
                        { title: ts("srs_doc.constraint") || "约束", dataIndex: "constraint", width: 200, ellipsis: true, render: (t: string) => renderOneLineWithTooltip(t) },
                        {
                            title: ts("rcm.code") || "RCM编号",
                            dataIndex: "rcm_codes",
                            width: 160,
                            ellipsis: true,
                            render: (v: string | string[]) => renderOneLineWithTooltip((Array.isArray(v) ? v.join(", ") : v) || "")
                        },
                    ]}
                    rowKey="key"
                    pagination={false}
                    loading={data.reqListLoading}
                    scroll={{ x: 1800 }}
                />
            </Modal>

            {/* 当前页编辑“变更需求” */}
            <EditableTableGenerator
                open={data.showChangeReqEditModal}
                initialData={data.changeReqEditInitialData}
                rcmOptions={[]}
                onConfirm={async (tableData) => {
                    await handleSaveChangeReqInCurrentPage(tableData);
                }}
                onCancel={() => dispatch({ showChangeReqEditModal: false, changeReqEditInitialData: undefined, changeReqEditTarget: undefined })}
            />
        </div>
    );
};
