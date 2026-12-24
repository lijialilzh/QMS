import { Form, Button, Table, message, Row, Col, Modal, Space } from "antd";
import { SearchOutlined } from "@ant-design/icons";
import { useEffect } from "react";
import { sprintf } from "sprintf-js";
import { useTranslation } from "react-i18next";
import { renderOneLineWithTooltip, useData } from "@/common";
import { Root, useSelector } from "@/store";
import { canWriteProduct } from "../productWrite";
import ProductVersionSelect from "@/common/ProductVersionSelect";
import * as Api from "@/api/ApiProdAlgoChapter";
import * as ApiModule from "@/api/ApiProdAlgoModule";
import * as ApiProduct from "@/api/ApiProduct";
import { createDocBatchDelete, getDocTableRowSelection } from "../doc_shared/docBatchDelete";
import ProdAlgoChapterDetail from "./ProdAlgoChapterDetail";
import "../risk_mgmt/RiskMgmtParticipants.less";

const pageSizeOptions = [20, 50, 100];

enum DlgTypes {
    add = "add",
    delete = "delete",
}

const normName = (name: any) => String(name ?? "").trim();

const buildCountMap = (chapters: any[] = [], modules: any[] = []) => {
    const byProd = new Map<number, { ch: any[]; mo: any[] }>();
    const ensure = (pid: number) => {
        if (!byProd.has(pid)) byProd.set(pid, { ch: [], mo: [] });
        return byProd.get(pid)!;
    };
    chapters.forEach((row) => {
        const pid = Number(row.prod_id);
        if (pid) ensure(pid).ch.push(row);
    });
    modules.forEach((row) => {
        const pid = Number(row.prod_id);
        if (pid) ensure(pid).mo.push(row);
    });
    const map = new Map<number, number>();
    byProd.forEach((group, pid) => {
        const used = new Set<number>();
        let n = 0;
        group.ch.forEach((c) => {
            n += 1;
            const key = normName(c.name);
            if (!key) return;
            const mod = group.mo.find((m) => !used.has(m.id) && normName(m.name) === key);
            if (mod) used.add(mod.id);
        });
        group.mo.forEach((m) => {
            if (!used.has(m.id)) n += 1;
        });
        map.set(pid, n);
    });
    return map;
};

export default () => {
    const { t: ts } = useTranslation();
    const user = useSelector((state: Root) => state.user);
    const canWrite = canWriteProduct(user?.role_code, user?.id, "algo");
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
        selectedRowKeys: [] as any[],
    });

    const loadCounts = () => {
        return Promise.all([
            Api.list_prod_algo_chapter({ page_index: 0, page_size: 100000 }),
            ApiModule.list_prod_algo_module({ page_index: 0, page_size: 100000 }),
        ]).then(([chRes, moRes]: any[]) => {
            if (chRes.code === Api.C_OK && moRes.code === ApiModule.C_OK) {
                const map = buildCountMap(chRes.data?.rows || [], moRes.data?.rows || []);
                dispatch({ countMap: map });
                return map;
            }
            return data.countMap || new Map<number, number>();
        }).catch(() => data.countMap || new Map<number, number>());
    };

    const doSearch = (params: any, pageIndex: any, pageSize: any, countMap?: Map<number, number>) => {
        dispatch({ loading: true });
        const mapPromise = countMap ? Promise.resolve(countMap) : loadCounts();
        mapPromise.then((map) => {
            ApiProduct.list_product({ page_index: 0, page_size: 10000 }).then((res: any) => {
                if (res.code === ApiProduct.C_OK) {
                    const productRows = res.data.rows || [];
                    let allRows = productRows.filter((row: any) => map.has(row.id));
                    const productId = params?.product_id;
                    const productName = params?.product_name;
                    if (productId) {
                        allRows = allRows.filter((row: any) => Number(row.id) === Number(productId));
                    } else if (productName) {
                        allRows = allRows.filter((row: any) => row.name === productName);
                    }
                    const total = allRows.length;
                    const start = (pageIndex - 1) * pageSize;
                    dispatch({
                        loading: false,
                        pageIndex,
                        pageSize,
                        total,
                        rows: allRows.slice(start, start + pageSize),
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

    const toggleExpand = (prodId: number) => {
        if (!prodId) return;
        const keys = data.expandedKeys || [];
        dispatch({ expandedKeys: keys.includes(prodId) ? [] : [prodId] });
    };

    const refreshAfterChange = () => {
        loadCounts().then((map) => {
            doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, data.pageIndex, data.pageSize, map);
        });
    };

    const doAddNavigate = () => {
        addForm.validateFields().then((values) => {
            const prodId = values.prod_id;
            if (!prodId) {
                message.warning(sprintf(ts("msg_select"), { label: ts("product.product") }));
                return;
            }
            dispatch({ dlgType: null, expandedKeys: [prodId] });
            loadCounts().then((map) => {
                const next = new Map(map);
                if (!next.has(prodId)) next.set(prodId, 0);
                doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, 1, data.pageSize, next);
            });
        });
    };

    const deleteProductAlgo = async ({ id }: { id: number | string }) => {
        const [chRes, moRes]: any[] = await Promise.all([
            Api.list_prod_algo_chapter({ prod_id: id, page_index: 0, page_size: 10000 }),
            ApiModule.list_prod_algo_module({ prod_id: id, page_index: 0, page_size: 10000 }),
        ]);
        if (chRes.code !== Api.C_OK) return chRes;
        if (moRes.code !== ApiModule.C_OK) return moRes;
        const chIds = ((chRes && chRes.data && chRes.data.rows) || []).map((r: any) => r.id).filter(Boolean);
        const moIds = ((moRes && moRes.data && moRes.data.rows) || []).map((r: any) => r.id).filter(Boolean);
        const jobs: Promise<any>[] = [];
        if (chIds.length) jobs.push(Api.delete_prod_algo_chapters({ id: chIds.join(",") }));
        if (moIds.length) jobs.push(ApiModule.delete_prod_algo_modules({ id: moIds.join(",") }));
        if (!jobs.length) return { code: Api.C_OK };
        const results = await Promise.all(jobs);
        return results.find((del) => del.code !== Api.C_OK) || { code: Api.C_OK };
    };

    const doDelete = () => {
        const row = data.targetRow || {};
        if (!row.id) return;
        dispatch({ loading: true });
        deleteProductAlgo({ id: row.id }).then((del: any) => {
            if (del.code === Api.C_OK) {
                dispatch({ loading: false, dlgType: null, expandedKeys: (data.expandedKeys || []).filter((id: number) => id !== row.id) });
                message.success(ts("save_success"));
                doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, data.pageIndex, data.pageSize);
            } else {
                dispatch({ loading: false });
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
        deleteFn: deleteProductAlgo,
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
            title: "模块数",
            dataIndex: "id",
            width: "10%",
            render: (_: any, row: any) => data.countMap.get(row.id) || 0,
        },
        {
            title: ts("action"),
            width: 140,
            className: "risk-part-list-action-col",
            onCell: () => ({ className: "risk-part-list-action-col" }),
            render: (_: any, row: any) => (
                <Space size={4} className="risk-part-list-row-actions" onClick={(e) => e.stopPropagation()}>
                    <Button type="link" size="small" onClick={() => toggleExpand(row.id)}>
                        {(data.expandedKeys || []).includes(row.id) ? "收起" : (canWrite ? ts("edit") : ts("view"))}
                    </Button>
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
            ),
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
                    <Button type="primary" onClick={() => { addForm.resetFields(); dispatch({ dlgType: DlgTypes.add, addProductId: undefined }); }}>
                        {ts("add")}
                    </Button>
                    <Button disabled={!(data.selectedRowKeys || []).length} danger onClick={doBatchDelete}>
                        {ts("batch_delete")}
                    </Button>
                </Space>
                ) : null}
            </div>
            <Table
                className="expand risk-part-list-table"
                columns={columns}
                rowKey={(item: any) => item.id}
                rowSelection={canWrite ? getDocTableRowSelection(data, dispatch) : undefined}
                dataSource={data.rows}
                loading={data.loading}
                pagination={{
                    total: data.total,
                    current: data.pageIndex,
                    showSizeChanger: true,
                    defaultPageSize: pageSizeOptions[0],
                    pageSizeOptions,
                    hideOnSinglePage: false,
                    onShowSizeChange: (page, pageSize) => dispatch({ pageIndex: page, pageSize }),
                    showTotal: (total: number) => sprintf(ts("total_items"), { total }),
                }}
                onChange={(pager) => {
                    doSearch({ product_id: data.filterProductId, product_name: data.filterProductName }, pager.current, pager.pageSize);
                }}
                expandable={{
                    expandedRowKeys: data.expandedKeys || [],
                    showExpandColumn: false,
                    expandedRowRender: (row) => (
                        <ProdAlgoChapterDetail prodId={row.id} readOnly={!canWrite} onChanged={refreshAfterChange} />
                    ),
                }}
            />
            <Modal
                centered
                width={520}
                title="新增算法模块"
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
                    <div style={{ color: "#888" }}>选择产品后在本页展开该产品算法模块；若该产品还没有模块，将写入默认模块。</div>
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
                    的全部算法模块（共 {data.countMap.get(data.targetRow?.id) || 0} 条）吗？
                </div>
            </Modal>
        </div>
    );
};
