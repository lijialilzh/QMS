import { Button, Input, Space, Spin, message } from "antd";
import { useEffect } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useData } from "@/common";
import * as Api from "@/api/ApiDdilDoc";
import * as ApiProduct from "@/api/ApiProduct";
import ProductVersionSelect from "@/common/ProductVersionSelect";
import "../pdp/PdpDocDetail.less";
import "./DdilDocDetail.less";

const emptyCover = () => ([
    ["编制部门", "产品部", "文件版本", ""],
    ["编制人", "", "日期", ""],
    ["审核人", "", "日期", ""],
    ["批准人", "", "日期", ""],
    ["生效日期", "", "", ""],
]);

const emptyRevisions = () => ([
    ["修改日期", "版本号", "修订说明", "修订人", "批准人"],
    ["", "", "", "", ""],
    ["", "", "", "", ""],
    ["", "", "", "", ""],
    ["", "", "", "", ""],
]);

const emptyContent = () => ({
    cover: emptyCover(),
    revisions: emptyRevisions(),
    intended_use: "",
    standards: "",
    risk_controls: "",
    management: "",
    other: "",
    product_name: "",
    product_version: "",
});

const cellText = (value: any) => {
    const text = String(value || "");
    return text.startsWith("data:image") ? "" : text;
};

export default () => {
    const { t: ts } = useTranslation();
    const navigate = useNavigate();
    const { id } = useParams();
    const location = useLocation();
    const readonly = location.pathname.includes("/view/");
    const [data, dispatch] = useData({
        loading: false,
        saving: false,
        exporting: false,
        products: [],
        doc: {} as any,
        content: emptyContent(),
    });

    const loadProducts = () => {
        ApiProduct.list_product({ page_size: 10000 }).then((res: any) => {
            if (res.code === Api.C_OK) dispatch({ products: res.data.rows || [] });
        });
    };

    const load = () => {
        if (!id) return;
        dispatch({ loading: true });
        Api.get_ddil_doc({ id }).then((res: any) => {
            dispatch({ loading: false });
            if (res.code === Api.C_OK) {
                const doc = res.data || {};
                const content = { ...emptyContent(), ...(doc.content || {}) };
                if (!Array.isArray(content.cover) || !content.cover.length) content.cover = emptyCover();
                if (!Array.isArray(content.revisions) || !content.revisions.length) content.revisions = emptyRevisions();
                dispatch({ doc, content });
            } else {
                message.error(res.msg);
            }
        });
    };

    useEffect(() => {
        loadProducts();
        load();
    }, [id]);

    const setCover = (row: number, col: number, value: string) => {
        const cover = (data.content.cover || emptyCover()).map((item: string[]) => [...item]);
        cover[row][col] = value;
        dispatch({ content: { ...data.content, cover } });
    };

    const setRevision = (row: number, col: number, value: string) => {
        const revisions = (data.content.revisions || emptyRevisions()).map((item: string[]) => [...item]);
        revisions[row][col] = value;
        dispatch({ content: { ...data.content, revisions } });
    };

    const setField = (key: string, value: string) => {
        dispatch({ content: { ...data.content, [key]: value } });
    };

    const rebindProduct = (productId: number) => {
        const product = (data.products || []).find((item: any) => item.id === productId);
        dispatch({
            doc: { ...data.doc, product_id: productId },
            content: {
                ...data.content,
                product_name: product?.name || "",
                product_version: product?.full_version || "",
            },
        });
    };

    const doSave = () => {
        if (!id) return;
        dispatch({ saving: true });
        Api.update_ddil_doc({
            id,
            product_id: data.doc.product_id,
            version: data.doc.version,
            content: data.content,
        }).then((res: any) => {
            dispatch({ saving: false });
            if (res.code === Api.C_OK) {
                message.success(ts("save_success"));
                load();
            } else {
                message.error(res.msg);
            }
        });
    };

    const doExport = async () => {
        if (!id) return;
        dispatch({ exporting: true });
        try {
            const res: any = await Api.export_ddil_doc({ id });
            if (res.code !== Api.C_OK) message.error(res.msg || "导出失败");
        } catch (_e) {
            message.error("导出失败");
        } finally {
            dispatch({ exporting: false });
        }
    };

    const cover = data.content.cover || emptyCover();
    const revisions = data.content.revisions || emptyRevisions();

    return (
        <div className="div-v page pdp-detail ddil-detail">
            <div className="div-h pdp-toolbar">
                {!readonly && (
                    <div className="pdp-toolbar-title">
                        选择产品
                        <span className="pdp-meta" style={{ display: "inline-flex", alignItems: "center", gap: 8, marginLeft: 12 }}>
                            <span style={{ width: 340, display: "inline-block" }}>
                                <ProductVersionSelect
                                    products={data.products}
                                    value={data.doc.product_id}
                                    allowClear={false}
                                    namePlaceholder={ts("product.name")}
                                    versionPlaceholder={ts("product.full_version")}
                                    onChange={(v) => v && rebindProduct(v)}
                                />
                            </span>
                            <span style={{ whiteSpace: "nowrap" }}>文档版本：</span>
                            <Input
                                size="small"
                                style={{ width: 110 }}
                                value={data.doc.version || ""}
                                onChange={(e) => dispatch({ doc: { ...data.doc, version: e.target.value } })}
                            />
                        </span>
                    </div>
                )}
                <Space>
                    {!readonly && (
                        <Button type="primary" loading={data.saving} onClick={doSave}>
                            {ts("save")}
                        </Button>
                    )}
                    <Button loading={data.exporting} onClick={doExport}>导出</Button>
                    <Button onClick={() => navigate("/ddil_docs")}>{ts("back")}</Button>
                </Space>
            </div>
            <Spin spinning={data.loading} wrapperClassName="ddil-scroll">
                <div className="ddil-page">
                    <div className="ddil-title">设计开发输入清单</div>
                    <table className="ddil-table">
                        <tbody>
                            {cover.map((row: string[], r: number) => (
                                <tr key={`cover-${r}`}>
                                    {row.map((cell: string, c: number) => (
                                        <td key={`cover-${r}-${c}`} className={c % 2 === 0 ? "ddil-label" : ""}>
                                            {String(cell || "").startsWith("data:image") ? (
                                                <img src={cell} alt="" style={{ maxHeight: 36 }} />
                                            ) : c % 2 === 0 || readonly ? (
                                                cell
                                            ) : (
                                                <Input value={cell || ""} onChange={(e) => setCover(r, c, e.target.value)} />
                                            )}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    <div className="ddil-section">文件修订记录</div>
                    <table className="ddil-table">
                        <tbody>
                            {revisions.map((row: string[], r: number) => (
                                <tr key={`rev-${r}`}>
                                    {row.map((cell: string, c: number) => (
                                        <td key={`rev-${r}-${c}`} className={r === 0 ? "ddil-label" : ""}>
                                            {r === 0 || readonly ? cell : (
                                                <Input value={cell || ""} onChange={(e) => setRevision(r, c, e.target.value)} />
                                            )}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    <div className="ddil-section">产品信息</div>
                    <div className="ddil-line">产品名称：{data.content.product_name || data.doc.product_name || ""}</div>
                    <div className="ddil-line">产品版本：{data.content.product_version || data.doc.product_full_version || ""}</div>
                    {[
                        ["产品预期用途规定的功能、性能以及实施计划", "intended_use", 6],
                        ["产品法规、标准及技术标准要求", "standards", 12],
                        ["风险管理控制措施", "risk_controls", 5],
                        ["管理要求", "management", 10],
                        ["其他输入", "other", 3],
                    ].map(([title, key, rows]) => (
                        <div key={String(key)}>
                            <div className="ddil-section">{title}</div>
                            <Input.TextArea
                                value={data.content[key as string] || ""}
                                rows={Number(rows)}
                                disabled={readonly}
                                onChange={(e) => setField(String(key), e.target.value)}
                            />
                        </div>
                    ))}
                </div>
            </Spin>
        </div>
    );
};
