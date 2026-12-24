import { Form, Button, Table, message, Row, Col, Modal, Space } from "antd";
import { SearchOutlined } from "@ant-design/icons";
import { useEffect } from "react";
import { sprintf } from "sprintf-js";
import { useTranslation } from "react-i18next";
import { renderOneLineWithTooltip, useData } from "@/common";
import { Root, useSelector } from "@/store";
import { canWriteProduct } from "../productWrite";
import ProductVersionSelect from "@/common/ProductVersionSelect";
import * as Api from "@/api/ApiProdDhf";
import * as ApiProduct from "@/api/ApiProduct";
import { createDocBatchDelete, getDocTableRowSelection } from "../doc_shared/docBatchDelete";
import ProdDhfDetail from "./ProdDhfDetail";
import "./ProdDhfs.less";
import "../risk_mgmt/RiskMgmtParticipants.less";
const pageSizeOptions = [20, 50, 100];

enum DlgTypes {
    add = "add",
    delete = "delete",
}

const buildDhfCountMap = (rows: any[] = []) => {
    const map = new Map<number, number>();
    rows.forEach((row) => {
        const pid = Number(row.prod_id);
        if (!pid) return;
        map.set(pid, (map.get(pid) || 0) + 1);
    });
    return map;
};

const loadProducts = (data: any, dispatch: any) => {
    if ((data.products || []).length > 0) return;
    ApiProduct.list_product({ page_size: 10000 }).then((res: any) => {
        if (res.code === ApiProduct.C_OK) {
            dispatch({ products: res.data.rows || [] });
        } else {
            message.error(res.msg);
        }
    }).catch(() => {
        message.error("加载产品列表失败");
    });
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
        dhfCountMap: new Map<number, number>(),
        addProductId: undefined as number | undefined,
        filterProductId: undefined as number | undefined,
        filterProductName: undefined as string | undefined,
        targetRow: {} as any,
        copyProductId: undefined as number | undefined,
        copyModalOpen: false,
        copyLoading: false,
        dlgType: null as string | null,
        expandedKeys: [] as number[],
        expandReadOnly: false,
        selectedRowKeys: [] as any[],
    });

    const loadDhfCounts = () => {
        return Api.list_prod_dhf({ page_index: 0, page_size: 100000 }).then((res: any) => {
            if (res.code === Api.C_OK) {
                const map = buildDhfCountMap(res.data?.rows || []);
                dispatch({ dhfCountMap: map });
                return map;
            }
            return data.dhfCountMap || new Map<number, number>();
        }).catch(() => data.dhfCountMap || new Map<number, number>());
    };

    const doSearch = (params: any, pageIndex: any, pageSize: any, countMap?: Map<number, number>, includeIds?: number[]) => {
        dispatch({ loading: true });
        const mapPromise = countMap ? Promise.resolve(countMap) : loadDhfCounts();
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
                        dhfCountMap: map,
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
        loadDhfCounts().then((map) => {
            const pageIndex = (data.expandedKeys || []).length ? 1 : data.pageIndex;
            doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, pageIndex, data.pageSize, map, data.expandedKeys);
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

    const loadProductsForModal = () => loadProducts(data, dispatch);

    const openAddModal = () => {
        addForm.resetFields();
        loadProductsForModal();
        dispatch({ dlgType: DlgTypes.add, addProductId: undefined, copyModalOpen: false });
    };

    const doAddNavigate = () => {
        addForm.validateFields().then((values) => {
            const prodId = Number(values.prod_id);
            if (!prodId) {
                message.warning(sprintf(ts("msg_select"), { label: ts("product.product") }));
                return;
            }
            if ((data.dhfCountMap.get(prodId) || 0) > 0) {
                message.warning("该产品已有 DHF 清单，不能重复新增");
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
            loadDhfCounts().then((map) => {
                const next = new Map(map);
                if (!next.has(prodId)) next.set(prodId, 0);
                doSearch({}, 1, data.pageSize, next, [prodId]);
            });
        });
    };

    const getCopyExcludeProductIds = () => {
        const ids = new Set<number>();
        if (data.targetRow?.id) ids.add(Number(data.targetRow.id));
        (data.dhfCountMap as Map<number, number>).forEach((count: number, prodId: number) => {
            if (count > 0) ids.add(Number(prodId));
        });
        return Array.from(ids);
    };

    const openCopyModal = (row: any) => {
        loadProductsForModal();
        loadDhfCounts();
        dispatch({
            copyModalOpen: true,
            dlgType: null,
            targetRow: row,
            copyProductId: undefined,
            copyLoading: false,
        });
    };

    const closeCopyModal = () => {
        dispatch({ copyModalOpen: false, copyProductId: undefined, copyLoading: false });
    };

    const doCopy = () => {
        const row = data.targetRow || {};
        if (!row.id) {
            message.warning("未找到源产品");
            return;
        }
        if (!data.copyProductId) {
            message.warning(sprintf(ts("msg_select"), { label: ts("product.product") }));
            return;
        }
        if (Number(data.copyProductId) === Number(row.id)) {
            message.warning("不能复制到相同产品版本，请选择其他完整版本");
            return;
        }
        if ((data.dhfCountMap.get(Number(data.copyProductId)) || 0) > 0) {
            message.warning("目标产品已有 DHF 清单，不能重复复制");
            return;
        }
        dispatch({ copyLoading: true });
        Api.copy_prod_dhfs({
            source_prod_id: row.id,
            target_product_id: data.copyProductId,
        }).then((res: any) => {
            dispatch({ copyLoading: false });
            if (res.code === Api.C_OK) {
                closeCopyModal();
                message.success(res.msg || "复制成功");
                doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, data.pageIndex, data.pageSize);
            } else {
                message.error(res.msg || "复制失败");
            }
        }).catch(() => {
            dispatch({ copyLoading: false });
            message.error("复制失败");
        });
    };

    const doDelete = () => {
        const row = data.targetRow || {};
        if (!row.id) return;
        const count = data.dhfCountMap.get(row.id) || 0;
        if (count <= 0) {
            message.warning("该产品暂无 DHF 条目");
            dispatch({ dlgType: null });
            return;
        }
        dispatch({ loading: true });
        Api.delete_prod_dhfs_by_prod_id({ prod_id: row.id }).then((res: any) => {
            dispatch({ loading: false });
            if (res.code === Api.C_OK) {
                dispatch({ dlgType: null });
                message.success(res.msg || ts("save_success"));
                doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, data.pageIndex, data.pageSize);
            } else {
                message.error(res.msg);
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
        deleteFn: ({ id }) => Api.delete_prod_dhfs_by_prod_id({ prod_id: id }),
        cOk: Api.C_OK,
        getRowLabel: (row) => [row?.name, row?.full_version].filter(Boolean).join(" "),
        onRefresh: () => {
            dispatch({ expandedKeys: [] });
            doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, data.pageIndex, data.pageSize);
        },
    });

    useEffect(() => {
        doSearch({}, data.pageIndex, data.pageSize);
        loadDhfCounts();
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
            title: "DHF条数",
            dataIndex: "id",
            width: "10%",
            render: (_: any, row: any) => data.dhfCountMap.get(row.id) || 0,
        },
        {
            title: ts("action"),
            width: "28%",
            className: "prod-dhfs-list-action-col",
            onCell: () => ({ className: "prod-dhfs-list-action-col" }),
            render: (_: any, row: any) => {
                const dhfCount = data.dhfCountMap.get(row.id) || 0;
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
                        onClick={(e) => {
                            e.stopPropagation();
                            openCopyModal(row);
                        }}>
                        复制
                    </Button>
                    ) : null}
                    {canWrite ? (
                    <Button
                        type="link"
                        size="small"
                        danger
                        disabled={dhfCount <= 0}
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
                        <ProdDhfDetail prodId={row.id} readOnly={data.expandReadOnly} embedded onChanged={refreshAfterChange} />
                    ),
                }}
            />
            <Modal
                centered
                width={520}
                title="新增产品 DHF"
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
                    <div style={{ color: "#888" }}>选择产品后在本页展开该产品的 DHF 维护表，可新增、导入清单条目。</div>
                </Form>
            </Modal>
            <Modal
                centered
                width={520}
                title="复制产品 DHF"
                open={data.copyModalOpen}
                maskClosable={false}
                destroyOnClose
                confirmLoading={data.copyLoading}
                onOk={doCopy}
                onCancel={closeCopyModal}>
                <div style={{ lineHeight: 1.8 }}>
                    <div style={{ marginBottom: 8 }}>
                        源产品：{data.targetRow?.name || "-"}
                        {data.targetRow?.full_version ? `（${data.targetRow.full_version}）` : ""}
                    </div>
                    <div style={{ marginBottom: 12 }}>复制到目标产品：</div>
                    <ProductVersionSelect
                        key={`copy-${data.targetRow?.id || 0}`}
                        products={data.products}
                        value={data.copyProductId}
                        initialName={data.targetRow?.name}
                        excludeProductIds={getCopyExcludeProductIds()}
                        deferChangeUntilVersionSelect
                        namePlaceholder={ts("product.name")}
                        versionPlaceholder={ts("product.full_version")}
                        onChange={(value: any) => dispatch({ copyProductId: value })}
                    />
                    <div style={{ color: "#888", marginTop: 12 }}>
                        仅可复制到尚无 DHF 清单的产品版本（含同产品名称的其他完整版本）；每个产品版本只能有一套 DHF，不能重复复制。
                    </div>
                </div>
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
                    的全部 DHF 条目（共 {data.dhfCountMap.get(data.targetRow?.id) || 0} 条）吗？
                </div>
            </Modal>
        </div>
    );
};
