import { Form, Button, Table, message, Row, Col, Modal, Space } from "antd";
import { SearchOutlined } from "@ant-design/icons";
import { useEffect } from "react";
import { sprintf } from "sprintf-js";
import { useTranslation } from "react-i18next";
import { renderOneLineWithTooltip, useData } from "@/common";
import { Root, useSelector } from "@/store";
import { canWriteProduct } from "../productWrite";
import ProductVersionSelect from "@/common/ProductVersionSelect";
import * as Api from "@/api/ApiProjectTimeline";
import * as ApiProduct from "@/api/ApiProduct";
import { createDocBatchDelete, getDocTableRowSelection } from "../doc_shared/docBatchDelete";
import ProjectTimelineDetail from "./ProjectTimelineDetail";
import "./ProjectTimeline.less";
import "../prod_risk/ProdDhfs.less";
import "../risk_mgmt/RiskMgmtParticipants.less";

const pageSizeOptions = [20, 50, 100];

enum DlgTypes {
    add = "add",
    delete = "delete",
}

const buildCountMap = (rows: any[] = []) => {
    const map = new Map<number, number>();
    rows.forEach((row) => {
        const pid = Number(row.prod_id);
        if (!pid) return;
        map.set(pid, (map.get(pid) || 0) + 1);
    });
    return map;
};

export default () => {
    const { t: ts } = useTranslation();
    const user = useSelector((state: Root) => state.user);
    const canWrite = canWriteProduct(user?.role_code, user?.id, "baseInfo");
    const [queryForm] = Form.useForm();
    const [addForm] = Form.useForm();
    const [data, dispatch] = useData({
        total: 0,
        pageIndex: 1,
        pageSize: pageSizeOptions[0],
        rows: [],
        loading: false,
        products: [],
        countMap: new Map<number, number>(),
        addProductId: undefined as number | undefined,
        filterProductId: undefined as number | undefined,
        filterProductName: undefined as string | undefined,
        targetRow: {} as any,
        dlgType: null as string | null,
        expandedKeys: [] as number[],
        expandReadOnly: false,
        selectedRowKeys: [] as any[],
    });

    const loadCounts = () => {
        return Api.list_timeline({}).then((res: any) => {
            if (res.code === Api.C_OK) {
                const map = buildCountMap(res.data?.rows || []);
                dispatch({ countMap: map });
                return map;
            }
            return data.countMap || new Map<number, number>();
        }).catch(() => data.countMap || new Map<number, number>());
    };

    const doSearch = (params: any, pageIndex: any, pageSize: any, countMap?: Map<number, number>, includeIds?: number[]) => {
        dispatch({ loading: true });
        const mapPromise = countMap ? Promise.resolve(countMap) : loadCounts();
        mapPromise.then((map) => {
            ApiProduct.list_product({ page_index: 0, page_size: 10000 }).then((res: any) => {
                if (res.code === ApiProduct.C_OK) {
                    const productRows = res.data.rows || [];
                    const includeSet = new Set((includeIds || []).map((id) => Number(id)));
                    let allRows = productRows.filter((row: any) => (map.get(row.id) || 0) > 0 || includeSet.has(Number(row.id)));
                    const productId = params?.product_id;
                    const productName = params?.product_name;
                    if (productId) {
                        allRows = allRows.filter((row: any) => Number(row.id) === Number(productId));
                    } else if (productName) {
                        allRows = allRows.filter((row: any) => row.name === productName);
                    }
                    const pinned = allRows.filter((row: any) => includeSet.has(Number(row.id)));
                    const rest = allRows.filter((row: any) => !includeSet.has(Number(row.id)));
                    allRows = [...pinned, ...rest];
                    const total = allRows.length;
                    const start = (pageIndex - 1) * pageSize;
                    const rows = allRows.slice(start, start + pageSize);
                    dispatch({
                        loading: false,
                        pageIndex,
                        pageSize,
                        total,
                        rows,
                        products: productRows,
                        countMap: map,
                    });
                } else {
                    dispatch({ loading: false, pageIndex, pageSize, total: 0, rows: [] });
                    message.error(res.msg);
                }
            }).catch(() => {
                dispatch({ loading: false });
                message.error("加载产品列表失败");
            });
        });
    };

    const refreshAfterChange = () => {
        loadCounts().then((map) => {
            doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, data.pageIndex, data.pageSize, map, data.expandedKeys);
        });
    };

    const switchExpandedProduct = (prodId: number) => {
        const id = Number(prodId);
        if (!id) return;
        const exists = (data.rows || []).some((row: any) => Number(row.id) === id);
        const hit = (data.products || []).find((row: any) => Number(row.id) === id);
        dispatch({
            expandedKeys: [id],
            rows: exists || !hit ? data.rows : [hit, ...(data.rows || [])],
        });
    };

    const toggleExpand = (prodId: number, readOnly: boolean) => {
        if (!prodId) return;
        const keys = data.expandedKeys || [];
        const same = keys.includes(prodId) && data.expandReadOnly === readOnly;
        dispatch({
            expandedKeys: same ? [] : [prodId],
            expandReadOnly: same ? false : readOnly,
        });
    };

    const openAddModal = () => {
        addForm.resetFields();
        dispatch({ dlgType: DlgTypes.add, addProductId: undefined });
    };

    const doAddNavigate = () => {
        addForm.validateFields().then((values) => {
            const prodId = Number(values.prod_id);
            if (!prodId) {
                message.warning(sprintf(ts("msg_select"), { label: ts("product.product") }));
                return;
            }
            if ((data.countMap.get(prodId) || 0) > 0) {
                message.warning("该产品已有时间逻辑线，不能重复新增");
                return;
            }
            dispatch({
                dlgType: null,
                expandedKeys: [prodId],
                expandReadOnly: false,
                filterProductId: undefined,
                filterProductName: undefined,
            });
            queryForm.resetFields();
            loadCounts().then((map) => {
                const next = new Map(map);
                if (!next.has(prodId)) next.set(prodId, 0);
                doSearch({}, 1, data.pageSize, next, [prodId]);
            });
        });
    };

    const deleteProductTimeline = async ({ id }: { id: number | string }) => {
        const res: any = await Api.list_timeline({ prod_id: id });
        if (res.code !== Api.C_OK) return res;
        const ids = ((res && res.data && res.data.rows) || []).map((r: any) => r.id).filter(Boolean);
        if (!ids.length) return { code: Api.C_OK };
        return Api.delete_timeline_row({ id: ids.join(",") });
    };

    const doDelete = () => {
        const row = data.targetRow || {};
        if (!row.id) return;
        dispatch({ loading: true });
        deleteProductTimeline({ id: row.id }).then((del: any) => {
            dispatch({ loading: false });
            if (del.code === Api.C_OK) {
                dispatch({ dlgType: null });
                message.success(del.msg || ts("save_success"));
                doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, data.pageIndex, data.pageSize);
            } else {
                message.error(del.msg);
            }
        }).catch(() => {
            dispatch({ loading: false });
            message.error("删除失败");
        });
    };

    const doBatchDelete = createDocBatchDelete({
        ts,
        dispatch,
        data,
        deleteFn: deleteProductTimeline,
        cOk: Api.C_OK,
        getRowLabel: (row) => [row?.name, row?.full_version].filter(Boolean).join(" "),
        onRefresh: () => {
            dispatch({ expandedKeys: [] });
            doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, data.pageIndex, data.pageSize);
        },
    });

    useEffect(() => {
        doSearch({}, data.pageIndex, data.pageSize);
        loadCounts();
    }, []);

    const columns = [
        {
            title: ts("product.name"),
            dataIndex: "name",
            width: "22%",
            ellipsis: true,
            render: (value: any) => renderOneLineWithTooltip(value),
        },
        {
            title: ts("product.full_version"),
            dataIndex: "full_version",
            width: "14%",
            ellipsis: true,
            render: (value: any) => renderOneLineWithTooltip(value),
        },
        {
            title: ts("product.release_version"),
            dataIndex: "release_version",
            width: "12%",
            ellipsis: true,
            render: (value: any) => renderOneLineWithTooltip(value),
        },
        {
            title: ts("product.type_code"),
            dataIndex: "type_code",
            width: "14%",
            ellipsis: true,
            render: (value: any) => renderOneLineWithTooltip(value),
        },
        {
            title: "行数",
            dataIndex: "id",
            width: "10%",
            render: (_: any, row: any) => data.countMap.get(row.id) || 0,
        },
        {
            title: ts("action"),
            width: "28%",
            className: "prod-dhfs-list-action-col",
            onCell: () => ({ className: "prod-dhfs-list-action-col" }),
            render: (_: any, row: any) => {
                const expanded = (data.expandedKeys || []).includes(row.id);
                return (
                <Space size={4}>
                    <Button type="link" size="small" onClick={() => toggleExpand(row.id, true)}>
                        {expanded && data.expandReadOnly ? "收起" : ts("view")}
                    </Button>
                    {canWrite ? (
                    <Button type="link" size="small" onClick={() => toggleExpand(row.id, false)}>
                        {expanded && !data.expandReadOnly ? "收起" : ts("edit")}
                    </Button>
                    ) : null}
                    {canWrite ? (
                    <Button
                        type="link"
                        size="small"
                        danger
                        onClick={() => dispatch({ dlgType: DlgTypes.delete, targetRow: row })}>
                        {ts("delete")}
                    </Button>
                    ) : null}
                </Space>
                );
            },
        },
    ];

    return (
        <div className="page div-v">
            <div className="div-h searchbar list-searchbar-align">
                <Form
                    form={queryForm}
                    className="expand"
                    onFinish={() => doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, 1, data.pageSize)}>
                    <Row gutter={20}>
                        <Col>
                            <Form.Item label={ts("srs_doc.select_product")}>
                                <ProductVersionSelect
                                    products={data.products}
                                    value={data.filterProductId}
                                    initialName={data.filterProductName}
                                    allowClear
                                    includeAll
                                    deferChangeUntilVersionSelect
                                    namePlaceholder={ts("product.name")}
                                    versionPlaceholder={ts("product.full_version")}
                                    onNameChange={(name) => {
                                        dispatch({ filterProductName: name, filterProductId: undefined });
                                        doSearch({ product_id: undefined, product_name: name }, 1, data.pageSize);
                                    }}
                                    onChange={(value) => {
                                        dispatch({ filterProductId: value });
                                        doSearch({ product_id: value, product_name: data.filterProductName }, 1, data.pageSize);
                                    }}
                                />
                            </Form.Item>
                        </Col>
                        <Col>
                            <Button shape="circle" icon={<SearchOutlined />} htmlType="submit" />
                        </Col>
                    </Row>
                </Form>
                {canWrite ? (
                <Space>
                    <Button type="primary" onClick={openAddModal}>
                        {ts("add")}
                    </Button>
                    <Button disabled={!(data.selectedRowKeys || []).length} danger onClick={doBatchDelete}>
                        {ts("batch_delete")}
                    </Button>
                </Space>
                ) : null}
            </div>
            <Table
                className="expand prod-dhfs-list-table risk-part-list-table"
                columns={columns}
                rowKey={(item: any) => item.id}
                rowSelection={canWrite ? getDocTableRowSelection(data, dispatch) : undefined}
                dataSource={(data.expandedKeys || []).length
                    ? data.rows.filter((row: any) => (data.expandedKeys || []).includes(row.id))
                    : data.rows}
                loading={data.loading}
                pagination={(data.expandedKeys || []).length ? false : {
                    total: data.total,
                    current: data.pageIndex,
                    showSizeChanger: true,
                    defaultPageSize: pageSizeOptions[0],
                    pageSizeOptions,
                    hideOnSinglePage: false,
                    onShowSizeChange: (page, pageSize) => {
                        dispatch({ pageIndex: page, pageSize });
                    },
                    showTotal: (total: number) => sprintf(ts("total_items"), { total }),
                }}
                onChange={(pager) => {
                    doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, pager.current, pager.pageSize);
                }}
                expandable={{
                    expandedRowKeys: data.expandedKeys || [],
                    showExpandColumn: false,
                    expandedRowRender: (row) => (
                        <ProjectTimelineDetail prodId={row.id} readOnly={data.expandReadOnly} embedded products={data.products} onChanged={refreshAfterChange} onProductChange={switchExpandedProduct} />
                    ),
                }}
            />
            <Modal
                centered
                width={520}
                title="新增项目时间逻辑线"
                open={data.dlgType === DlgTypes.add}
                maskClosable={false}
                onOk={doAddNavigate}
                onCancel={() => dispatch({ dlgType: null })}>
                <Form form={addForm} layout="vertical">
                    <Form.Item
                        label={ts("product.product")}
                        name="prod_id"
                        rules={[{ required: true, message: sprintf(ts("msg_select"), { label: ts("product.product") }) }]}>
                        <ProductVersionSelect
                            products={data.products}
                            value={data.addProductId}
                            namePlaceholder={ts("product.name")}
                            versionPlaceholder={ts("product.full_version")}
                            onChange={(value: any) => {
                                addForm.setFieldValue("prod_id", value);
                                dispatch({ addProductId: value });
                            }}
                        />
                    </Form.Item>
                    <div style={{ color: "#888" }}>选择产品后在本页展开该产品的时间逻辑线。</div>
                </Form>
            </Modal>
            <Modal
                centered
                title={ts("action")}
                open={data.dlgType === DlgTypes.delete}
                maskClosable={false}
                confirmLoading={data.loading}
                onOk={doDelete}
                onCancel={() => dispatch({ dlgType: null })}>
                <div>
                    确定删除产品「{data.targetRow?.name || "-"}」
                    {data.targetRow?.full_version ? `（${data.targetRow.full_version}）` : ""}
                    的全部时间逻辑线（共 {data.countMap.get(data.targetRow?.id) || 0} 行）吗？
                </div>
            </Modal>
        </div>
    );
};
