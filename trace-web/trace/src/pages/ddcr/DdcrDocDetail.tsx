import { Button, Input, Space, Spin, message } from "antd";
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
const NUM_RE = /^\s*\d+[、.．]\s*/;
const BULLET_RE = /^\s*[■]\s*/;
const ANALYSIS_HEADS = ["用户测试", "DHF", "软件测试", "现场测试", "同品种对比", "试生产", "风险管理"];

const stripNum = (line: string) => String(line || "").replace(NUM_RE, "");
const stripBullet = (line: string) => String(line || "").replace(BULLET_RE, "");
const isSubItem = (line: string) => /^\s*\d+[）)]/.test(line);
const isAnalysisHead = (line: string) => ANALYSIS_HEADS.some((head) => stripBullet(line).trim().startsWith(head));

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

    const readFiles = (files: FileList | null) => {
        if (!files || !files.length) return Promise.resolve([] as string[]);
        return Promise.all(Array.from(files).map((file) => new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
        })));
    };

    const setImageAt = (key: "images_before" | "images_after", index: number, files: FileList | null) => {
        readFiles(files).then((items) => {
            if (!items.length) return;
            const next = [...(data.content[key] || [])];
            while (next.length < index) next.push("");
            next[index] = items[0];
            setField(key, next.filter((item, current) => item || current < 2));
        }).catch(() => message.error("图片读取失败"));
    };

    const removeImageAt = (key: "images_before" | "images_after", index: number) => {
        const next = [...(data.content[key] || [])];
        if (index < next.length) next[index] = "";
        setField(key, next);
    };

    const linesOf = (key: string) => String(data.content[key] || "").split("\n");

    const setLine = (key: string, index: number, value: string) => {
        const lines = linesOf(key);
        while (lines.length <= index) lines.push("");
        lines[index] = value;
        setField(key, lines.join("\n"));
    };

    const lineInput = (key: string, index: number, value: string) => (
        <Input.TextArea
            variant="borderless"
            autoSize={{ minRows: 1, maxRows: 8 }}
            value={value}
            disabled={readonly}
            onChange={(e) => setLine(key, index, e.target.value)}
        />
    );

    const numberedBlock = (key: string, mark: string) => {
        const lines = linesOf(key);
        const title = lines[0] || "";
        let seq = 0;
        return (
            <div>
                <div className="ddcr-section-title">{lineInput(key, 0, title)}</div>
                {lines.slice(1).map((line, offset) => {
                    const index = offset + 1;
                    const text = stripNum(line);
                    if (text.trim()) seq += 1;
                    return (
                        <div className="ddcr-line" key={`${key}-${index}`}>
                            {text.trim() ? <span className="ddcr-mark">{seq}{mark}</span> : null}
                            {lineInput(key, index, text)}
                        </div>
                    );
                })}
            </div>
        );
    };

    const imageSlot = (title: string, key: "images_before" | "images_after", index: number, showTitle = false) => {
        const item = (data.content[key] || [])[index] || "";
        return (
            <div className="ddcr-images">
                {showTitle ? <div className="ddcr-images-title">{title}</div> : null}
                {item ? (
                    <div className="ddcr-image-item">
                        <img src={imgSrc(item)} alt={title} />
                    </div>
                ) : null}
                {!readonly && (
                    <div className="ddcr-image-ops">
                        <input
                            type="file"
                            accept="image/*"
                            onChange={(e) => {
                                setImageAt(key, index, e.target.files);
                                e.target.value = "";
                            }}
                        />
                        {item ? <Button size="small" onClick={() => removeImageAt(key, index)}>删除</Button> : null}
                    </div>
                )}
            </div>
        );
    };

    const analysisBlock = () => {
        const lines = linesOf("analysis");
        return (
            <div>
                <div className="ddcr-section-title">{lineInput("analysis", 0, lines[0] || "")}</div>
                {lines.slice(1).map((line, offset) => {
                    const index = offset + 1;
                    const plain = stripBullet(line);
                    const head = isAnalysisHead(plain);
                    const text = head ? plain : line;
                    return (
                        <div key={`analysis-${index}`}>
                            {plain.trim() ? (
                                <div className="ddcr-line">
                                    {head ? <span className="ddcr-mark">■ </span> : null}
                                    {isSubItem(plain) ? <span className="ddcr-mark" style={{ width: 18 }} /> : null}
                                    {lineInput("analysis", index, text)}
                                </div>
                            ) : null}
                            {plain.trim().startsWith("用户测试") ? imageSlot("用户测试分析图", "images_before", 0) : null}
                            {plain.trim().startsWith("现场测试") ? imageSlot("现场测试分析图", "images_before", 1) : null}
                        </div>
                    );
                })}
                {imageSlot("初始风险分布", "images_after", 0, true)}
                {imageSlot("采取措施后风险分布", "images_after", 1, true)}
            </div>
        );
    };

    const leftoverBlock = () => {
        const lines = linesOf("leftover");
        return (
            <div>
                <div>{lineInput("leftover", 0, lines[0] || "")}</div>
                {lines.slice(1).map((line, offset) => (
                    <div key={`leftover-${offset + 1}`}>{lineInput("leftover", offset + 1, line)}</div>
                ))}
            </div>
        );
    };

    const choiceRow = (choiceKey: string, reasonKey: string) => (
        <div className="ddcr-choice">
            <span
                className={`ddcr-check${readonly ? " disabled" : ""}`}
                onClick={() => !readonly && setField(choiceKey, data.content[choiceKey] === "pass" ? "" : "pass")}
            >{data.content[choiceKey] === "pass" ? "☑" : "□"}通过</span>
            <span
                className={`ddcr-check${readonly ? " disabled" : ""}`}
                onClick={() => !readonly && setField(choiceKey, data.content[choiceKey] === "fail" ? "" : "fail")}
            >{data.content[choiceKey] === "fail" ? "☑" : "□"}不通过</span>
            <span>，原因为：</span>
            <Input
                className="ddcr-reason"
                variant="borderless"
                value={data.content[reasonKey] || ""}
                disabled={readonly}
                onChange={(e) => setField(reasonKey, e.target.value)}
            />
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
                    <div className="ddcr-file-no">{data.doc.file_no || ""}</div>
                    <table className="ddcr-table">
                        <tbody>
                            <tr>
                                <td colSpan={4} className="ddcr-title">设计开发确认报告</td>
                            </tr>
                            <tr>
                                <td className="ddcr-label">项目名称</td>
                                <td className="ddcr-value">{data.content.project_name || data.doc.product_name || ""}</td>
                                <td className="ddcr-label">项目编号</td>
                                <td className="ddcr-value">{data.content.project_code || data.doc.product_code || ""}</td>
                            </tr>
                            <tr>
                                <td className="ddcr-label">编制人</td>
                                <td className="ddcr-value">
                                    <Input variant="borderless" disabled={readonly} value={data.content.author || ""} onChange={(e) => setField("author", e.target.value)} />
                                </td>
                                <td className="ddcr-label">提交日期</td>
                                <td className="ddcr-value">
                                    <Input variant="borderless" disabled={readonly} value={data.content.submit_date || ""} onChange={(e) => setField("submit_date", e.target.value)} />
                                </td>
                            </tr>
                            <tr>
                                <td className="ddcr-label">预期用途</td>
                                <td className="ddcr-body" colSpan={3}>
                                    <Input.TextArea
                                        variant="borderless"
                                        autoSize={{ minRows: 3, maxRows: 10 }}
                                        disabled={readonly}
                                        value={data.content.intended_use || ""}
                                        onChange={(e) => setField("intended_use", e.target.value)}
                                    />
                                </td>
                            </tr>
                            <tr><td className="ddcr-body" colSpan={4}>{numberedBlock("plan", "、")}</td></tr>
                            <tr><td className="ddcr-body" colSpan={4}>{numberedBlock("duties", "、")}</td></tr>
                            <tr><td className="ddcr-body" colSpan={4}>{analysisBlock()}</td></tr>
                            <tr><td className="ddcr-body" colSpan={4}>{numberedBlock("conclusion", ". ")}</td></tr>
                            <tr><td className="ddcr-body" colSpan={4}>{leftoverBlock()}</td></tr>
                            <tr>
                                <td className="ddcr-body" colSpan={4}>
                                    <div>设计开发确认评审意见：</div>
                                    {choiceRow("review_choice", "review_reason")}
                                </td>
                            </tr>
                            <tr>
                                <td className="ddcr-body" colSpan={4}>
                                    <div>审批意见：</div>
                                    {choiceRow("approve_choice", "approve_reason")}
                                    <div className="ddcr-sign">
                                        <span>签字：</span>
                                        <Input variant="borderless" disabled={readonly} value={data.content.sign || ""} onChange={(e) => setField("sign", e.target.value)} />
                                        <span>日期：</span>
                                        <Input variant="borderless" disabled={readonly} value={data.content.sign_date || ""} onChange={(e) => setField("sign_date", e.target.value)} />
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
