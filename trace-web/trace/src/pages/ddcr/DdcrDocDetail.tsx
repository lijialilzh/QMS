import { Button, Checkbox, Input, Space, Spin, message } from "antd";
import { useEffect } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useData } from "@/common";
import * as Api from "@/api/ApiDdcrDoc";
import * as ApiProduct from "@/api/ApiProduct";
import ProductVersionSelect from "@/common/ProductVersionSelect";
import "../pdp/PdpDocDetail.less";
import "./DdcrDocDetail.less";

const emptyContent = () => ({
    author: "",
    submit_date: "",
    intended_use: "",
    plan: "",
    duties: "",
    analysis: "",
    conclusion: "",
    leftover: "",
    review_choice: "",
    review_reason: "",
    approve_choice: "",
    approve_reason: "",
    sign: "",
    sign_date: "",
    images_before: [] as string[],
    images_after: [] as string[],
    project_name: "",
    project_code: "",
});

const imgSrc = (item: string) => (String(item || "").startsWith("data:") ? item : `data:image/png;base64,${item}`);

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
        Api.get_ddcr_doc({ id }).then((res: any) => {
            dispatch({ loading: false });
            if (res.code === Api.C_OK) {
                const doc = res.data || {};
                dispatch({ doc, content: { ...emptyContent(), ...(doc.content || {}) } });
            } else {
                message.error(res.msg);
            }
        });
    };

    useEffect(() => {
        loadProducts();
        load();
    }, [id]);

    const setField = (key: string, value: any) => {
        dispatch({ content: { ...data.content, [key]: value } });
    };

    const rebindProduct = (productId: number) => {
        const product = (data.products || []).find((item: any) => item.id === productId);
        dispatch({
            doc: { ...data.doc, product_id: productId },
            content: {
                ...data.content,
                project_name: product?.name || "",
                project_code: product?.product_code || "",
            },
        });
    };

    const doSave = () => {
        if (!id) return;
        dispatch({ saving: true });
        Api.update_ddcr_doc({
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
            const res: any = await Api.export_ddcr_doc({ id });
            if (res.code !== Api.C_OK) message.error(res.msg || "导出失败");
        } catch (_e) {
            message.error("导出失败");
        } finally {
            dispatch({ exporting: false });
        }
    };

    const addImages = (key: "images_before" | "images_after", files: FileList | null) => {
        if (!files || !files.length) return;
        const readers = Array.from(files).map((file) => new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
        }));
        Promise.all(readers).then((items) => {
            setField(key, [...(data.content[key] || []), ...items]);
        }).catch(() => message.error("图片读取失败"));
    };

    const removeImage = (key: "images_before" | "images_after", index: number) => {
        const next = [...(data.content[key] || [])];
        next.splice(index, 1);
        setField(key, next);
    };

    const textArea = (key: string, rows = 4) => (
        <Input.TextArea
            value={data.content[key] || ""}
            rows={rows}
            disabled={readonly}
            onChange={(e) => setField(key, e.target.value)}
        />
    );

    const choiceRow = (choiceKey: string, reasonKey: string) => (
        <div className="ddcr-choice">
            <Checkbox
                disabled={readonly}
                checked={data.content[choiceKey] === "pass"}
                onChange={(e) => setField(choiceKey, e.target.checked ? "pass" : "")}
            >通过</Checkbox>
            <Checkbox
                disabled={readonly}
                checked={data.content[choiceKey] === "fail"}
                onChange={(e) => setField(choiceKey, e.target.checked ? "fail" : "")}
            >不通过</Checkbox>
            <span>原因为：</span>
            <Input
                value={data.content[reasonKey] || ""}
                disabled={readonly}
                onChange={(e) => setField(reasonKey, e.target.value)}
            />
        </div>
    );

    const imageBlock = (title: string, key: "images_before" | "images_after") => (
        <div className="ddcr-images">
            <div className="ddcr-images-title">{title}</div>
            <div className="ddcr-images-list">
                {(data.content[key] || []).map((item: string, index: number) => (
                    <div key={`${key}-${index}`} className="ddcr-image-item">
                        <img src={imgSrc(item)} alt={title} />
                        {!readonly && <Button size="small" onClick={() => removeImage(key, index)}>删除</Button>}
                    </div>
                ))}
            </div>
            {!readonly && (
                <input
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={(e) => {
                        addImages(key, e.target.files);
                        e.target.value = "";
                    }}
                />
            )}
        </div>
    );

    return (
        <div className="div-v page pdp-detail ddcr-detail">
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
                    <Button onClick={() => navigate("/ddcr_docs")}>{ts("back")}</Button>
                </Space>
            </div>
            <Spin spinning={data.loading} wrapperClassName="ddcr-scroll">
                <div className="ddcr-page">
                    <table className="ddcr-table">
                        <tbody>
                            <tr>
                                <td colSpan={4} className="ddcr-title">设计开发确认报告</td>
                            </tr>
                            <tr>
                                <td className="ddcr-label">项目名称</td>
                                <td>{data.content.project_name || data.doc.product_name || ""}</td>
                                <td className="ddcr-label">项目编号</td>
                                <td>{data.content.project_code || data.doc.product_code || ""}</td>
                            </tr>
                            <tr>
                                <td className="ddcr-label">编制人</td>
                                <td>
                                    <Input disabled={readonly} value={data.content.author || ""} onChange={(e) => setField("author", e.target.value)} />
                                </td>
                                <td className="ddcr-label">提交日期</td>
                                <td>
                                    <Input disabled={readonly} value={data.content.submit_date || ""} onChange={(e) => setField("submit_date", e.target.value)} />
                                </td>
                            </tr>
                            <tr>
                                <td className="ddcr-label">预期用途</td>
                                <td colSpan={3}>{textArea("intended_use", 5)}</td>
                            </tr>
                            <tr><td colSpan={4}>{textArea("plan", 9)}</td></tr>
                            <tr><td colSpan={4}>{textArea("duties", 8)}</td></tr>
                            <tr>
                                <td colSpan={4}>
                                    {textArea("analysis", 10)}
                                    {imageBlock("初始风险分布", "images_before")}
                                    {imageBlock("采取措施后风险分布", "images_after")}
                                </td>
                            </tr>
                            <tr><td colSpan={4}>{textArea("conclusion", 9)}</td></tr>
                            <tr><td colSpan={4}>{textArea("leftover", 3)}</td></tr>
                            <tr>
                                <td colSpan={4}>
                                    <div className="ddcr-section-title">设计开发确认评审意见：</div>
                                    {choiceRow("review_choice", "review_reason")}
                                </td>
                            </tr>
                            <tr>
                                <td colSpan={4}>
                                    <div className="ddcr-section-title">审批意见：</div>
                                    {choiceRow("approve_choice", "approve_reason")}
                                    <div className="ddcr-sign">
                                        <span>签字：</span>
                                        <Input disabled={readonly} value={data.content.sign || ""} onChange={(e) => setField("sign", e.target.value)} />
                                        <span>日期：</span>
                                        <Input disabled={readonly} value={data.content.sign_date || ""} onChange={(e) => setField("sign_date", e.target.value)} />
                                    </div>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </Spin>
        </div>
    );
};
