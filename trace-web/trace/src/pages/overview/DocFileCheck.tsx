import { Alert, Button, Space, Table, Tag, message } from "antd";
import { useEffect, useMemo, useState } from "react";
import * as ApiProduct from "@/api/ApiProduct";
import * as ApiCheck from "@/api/ApiDocFileCheck";
import ProductVersionSelect from "@/common/ProductVersionSelect";
import "./DocRecords.less";

const STATUS_COLOR: Record<string, string> = {
    已匹配: "green",
    缺失: "red",
    "未列入 DHF": "orange",
};

export default () => {
    const [products, setProducts] = useState<any[]>([]);
    const [productId, setProductId] = useState<number | undefined>();
    const [loading, setLoading] = useState(false);
    const [result, setResult] = useState<any>(null);
    const [filter, setFilter] = useState("全部");

    useEffect(() => {
        ApiProduct.list_product({ page_size: 10000 }).then((res: any) => {
            if (res.code === ApiProduct.C_OK) setProducts(res.data?.rows || []);
        });
    }, []);

    const rows = useMemo(() => {
        const list = result?.rows || [];
        if (filter === "全部") return list;
        return list.filter((r: any) => r.status === filter);
    }, [result, filter]);

    const doCheck = () => {
        if (!productId) {
            message.warning("请选择产品和完整版本");
            return;
        }
        setLoading(true);
        ApiCheck.check({ product_id: productId }).then((res: any) => {
            setLoading(false);
            if (res.code !== ApiCheck.C_OK) {
                setResult(null);
                message.error(res.msg);
                return;
            }
            setFilter("全部");
            setResult(res.data || null);
        }).catch(() => setLoading(false));
    };

    const columns = [
        { title: "分组", dataIndex: "group", width: 100 },
        { title: "DHF编号", dataIndex: "dhf_code", width: 260, render: (v: string) => v || "-" },
        { title: "DHF名称", dataIndex: "dhf_name", render: (v: string) => v || "-" },
        {
            title: "对应文件",
            dataIndex: "doc_name",
            render: (v: string, row: any) => {
                if (!v) return "-";
                return row.version ? `${v} ${row.version}` : v;
            },
        },
        { title: "文件编号", dataIndex: "file_no", width: 240, render: (v: string) => v || "-" },
        {
            title: "结果",
            dataIndex: "status",
            width: 120,
            render: (v: string) => <Tag color={STATUS_COLOR[v] || "default"}>{v}</Tag>,
        },
    ];

    return (
        <div className="page div-v doc-records-page">
            <div className="doc-records-body">
                <div className="doc-file-check-toolbar">
                    <Space wrap>
                        <span style={{ width: 420, display: "inline-block" }}>
                            <ProductVersionSelect
                                products={products}
                                value={productId}
                                deferChangeUntilVersionSelect
                                onChange={(pid) => {
                                    setProductId(pid);
                                    setResult(null);
                                }}
                            />
                        </span>
                        <Button type="primary" disabled={!productId} loading={loading} onClick={doCheck}>开始校验</Button>
                    </Space>
                </div>
                {result && (
                    <Alert
                        style={{ marginBottom: 12 }}
                        type={result.missing_count || result.extra_count ? "warning" : "success"}
                        showIcon
                        message={`${result.product_name || ""} ${result.full_version || ""}：DHF ${result.dhf_count} 条，已匹配 ${result.matched_count}，缺失 ${result.missing_count}，未列入 DHF ${result.extra_count}`}
                    />
                )}
                {result && (
                    <div className="doc-records-actions">
                        <Space>
                            {["全部", "缺失", "未列入 DHF", "已匹配"].map((item) => (
                                <Button key={item} size="small" type={filter === item ? "primary" : "default"} onClick={() => setFilter(item)}>{item}</Button>
                            ))}
                        </Space>
                    </div>
                )}
                <Table
                    rowKey={(_, idx) => String(idx)}
                    loading={loading}
                    columns={columns}
                    dataSource={rows}
                    pagination={false}
                    size="small"
                    locale={{ emptyText: result ? "没有符合条件的结果" : "请选择产品和完整版本后开始校验" }}
                />
            </div>
        </div>
    );
};
