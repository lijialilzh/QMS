import { Button, Col, Form, Input, Modal, Row, Select, Space, Table, message } from "antd";
import { SearchOutlined } from "@ant-design/icons";
import { useEffect, useMemo } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { sprintf } from "sprintf-js";
import { useTranslation } from "react-i18next";
import { useData } from "@/common";
import { createDocBatchDelete, getDocTableRowSelection } from "../doc_shared/docBatchDelete";
import ProductVersionSelect from "@/common/ProductVersionSelect";
import * as Api from "@/api/ApiDataDoc";
import * as ApiProduct from "@/api/ApiProduct";
import * as ApiAlgo from "@/api/ApiProdAlgoModule";
import * as ApiChapter from "@/api/ApiProdAlgoChapter";
import {
    isDataDocGroup, getDataDocNavTitle, getDataDocGroupTypes, getDataDocGroupQuery,
    isModuleRecordGroup, isModuleRecordType, moduleRecordChapterId, moduleRecordType, ModuleRecordGroup,
    isExamGroup, isExamModuleType, examModuleChapterId, examAliasType, examModuleQuery, ExamGroup,
    isAnnoRuleType, annoRuleChapterId, annoRuleType,
} from "./DataDocTypes";
import { sanitizeListQuery, isAllProductId } from "../doc_shared/sanitizeListQuery";
import "../risk_mgmt/RiskMgmtDocs.less";

const pageSizeOptions = [20, 50, 100];
const LEGACY_MODULE = "legacy";

enum DlgTypes {
    add = "add",
    delete = "delete",
    copy = "copy",
}

const loadProducts = (data: any, dispatch: any) => {
    if (data.products.length > 0) return;
    ApiProduct.list_product({ page_size: 10000 }).then((res: any) => {
        if (res.code === Api.C_OK) {
            dispatch({ products: res.data.rows || [] });
        } else {
            message.error(res.msg);
        }
    });
};

/** dd_005_01 → 第 1 个模块；dd_005_02 → 第 2 个模块（按组内顺序） */
const moduleNameOf = (groupTypes: string[], modules: string[], docType: string): string => {
    const idx = groupTypes.indexOf(docType);
    if (idx < 0) return docType;
    const name = modules[idx] || "";
    return name || `模块${idx + 1}`;
};

/** 导航模块按产品分组，组内按 sort_order。 */
const namesByProduct = (rows: any[]): Record<string, string[]> => {
    const grouped: Record<string, any[]> = {};
    (rows || []).forEach((r) => {
        const id = String(r?.prod_id ?? "");
        if (!id) return;
        (grouped[id] = grouped[id] || []).push(r);
    });
    const out: Record<string, string[]> = {};
    Object.keys(grouped).forEach((id) => {
        out[id] = grouped[id]
            .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0) || (a.id || 0) - (b.id || 0))
            .map((r) => String(r.name || "").trim())
            .filter(Boolean);
    });
    return out;
};

export default () => {
    const { t: ts } = useTranslation();
    const navigate = useNavigate();
    const { type } = useParams();
    const isGroup = isDataDocGroup(type);
    const navTitle = getDataDocNavTitle(type);
    const groupTypes = getDataDocGroupTypes(type);
    const groupQuery = getDataDocGroupQuery(type);
    const recordGroup: ModuleRecordGroup | null = isModuleRecordGroup(type) ? type : null;
    const examGroup: ExamGroup | null = isExamGroup(type) ? type : null;
    const perModule = !!recordGroup || !!examGroup;
    const ruleList = type === "md_002_01";
    const [queryForm] = Form.useForm();
    const [addForm] = Form.useForm();
    const [data, dispatch] = useData({
        total: 0,
        pageIndex: 1,
        pageSize: pageSizeOptions[0],
        rows: [],
        targetRow: {},
        products: [],
        modulesByProduct: {} as Record<string, string[]>,
        chaptersByProduct: {} as Record<string, { id: number; name: string }[]>,
        chaptersLoaded: false,
        versionOptions: [] as { value: string; label: string }[],
        exportingId: 0,
        editingFileNoId: 0,
        editingFileNoValue: "",
        savingFileNoId: 0,
        copyProductId: undefined,
        adding: false,
    });

    const productId = Form.useWatch("product_id", queryForm);
    const moduleFilter = Form.useWatch("module", queryForm);
    const addProductId = Form.useWatch("product_id", addForm);
    const modulesByProduct = data.modulesByProduct || {};
    const chaptersByProduct = data.chaptersByProduct || {};
    const chapterNameById = useMemo(() => {
        const out: Record<number, string> = {};
        Object.values(chaptersByProduct).forEach((list: any) => (list || []).forEach((c: any) => { out[c.id] = c.name; }));
        return out;
    }, [chaptersByProduct]);
    /** 人员培训/试标注/标注记录：每个章节模块一份，选项即该产品的全部章节模块。 */
    const extraModuleOptions = (pid: any) => {
        if (!perModule || isAllProductId(pid)) return [] as { value: string; label: string }[];
        const list: { id: number; name: string }[] = chaptersByProduct[String(pid)] || [];
        return list.map((c) => ({ value: `m${c.id}`, label: c.name }));
    };
    const chaptersOf = (pid: any) => {
        if (isAllProductId(pid)) {
            return Object.values(chaptersByProduct).flat() as { id: number; name: string }[];
        }
        return (chaptersByProduct[String(pid)] || []) as { id: number; name: string }[];
    };
    const navChapterOptions = (pid: any) => {
        const names = new Set(modulesByProduct[String(pid)] || []);
        return chaptersOf(pid).filter((c) => names.has(c.name)).map((c) => ({ value: `m${c.id}`, label: c.name }));
    };
    const navModules = (pid: any) => (perModule || isAllProductId(pid)) ? [] : (modulesByProduct[String(pid)] || []);
    const selectedModules = navModules(productId);
    const addModules = navModules(addProductId);
    useEffect(() => {
        if (!isGroup && !ruleList) {
            dispatch({ modulesByProduct: {}, chaptersByProduct: {}, chaptersLoaded: true });
            return;
        }
        ApiAlgo.list_prod_algo_module({ page_index: 0, page_size: 10000 }).then((res: any) => {
            const rows = res && res.code === ApiAlgo.C_OK ? (res.data?.rows || []) : [];
            dispatch({ modulesByProduct: namesByProduct(rows) });
        }).catch(() => dispatch({ modulesByProduct: {} }));
        if (!perModule && !ruleList) {
            dispatch({ chaptersByProduct: {}, chaptersLoaded: true });
            return;
        }
        if (!Object.keys(chaptersByProduct).length) dispatch({ chaptersLoaded: false });
        ApiChapter.list_prod_algo_chapter({ page_index: 0, page_size: 10000 }).then((res: any) => {
            const rows = res && res.code === ApiChapter.C_OK ? (res.data?.rows || []) : [];
            const grouped: Record<string, { id: number; name: string; sort: number }[]> = {};
            rows.forEach((r: any) => {
                const id = String(r?.prod_id ?? "");
                const name = String(r?.name || "").trim();
                if (!id || !name) return;
                (grouped[id] = grouped[id] || []).push({ id: r.id, name, sort: r.sort_order || 0 });
            });
            const out: Record<string, { id: number; name: string }[]> = {};
            Object.keys(grouped).forEach((id) => {
                out[id] = grouped[id].sort((a, b) => a.sort - b.sort || a.id - b.id).map(({ id: cid, name }) => ({ id: cid, name }));
            });
            dispatch({ chaptersByProduct: out, chaptersLoaded: true });
        }).catch(() => dispatch({ chaptersByProduct: {}, chaptersLoaded: true }));
    }, [type]);
    useEffect(() => {
        Api.list_data_doc({
            ...sanitizeListQuery({ product_id: productId }),
            ...(isGroup ? { doc_types: groupQuery } : ruleList ? { doc_types: "md_002_01,md_002_01_m*" } : { doc_type: type }),
            page_index: 0,
            page_size: 10000,
        }).then((res: any) => {
            if (res.code === Api.C_OK && res.data?.rows?.length) {
                const versions = [...new Set((res.data.rows as any[]).map((row: any) => row.version).filter(Boolean))].sort();
                dispatch({ versionOptions: versions.map((version: string) => ({ value: version, label: version })) });
            } else {
                dispatch({ versionOptions: [] });
            }
        }).catch(() => dispatch({ versionOptions: [] }));
    }, [productId, type]);

    const doSearch = (params: any = {}, pageIndex: any = data.pageIndex, pageSize: any = data.pageSize) => {
        dispatch({ loading: true });
        const moduleRaw = params.module;
        const moduleChapter = typeof moduleRaw === "string" && /^m\d+$/.test(moduleRaw) ? Number(moduleRaw.slice(1)) : 0;
        const moduleIdx = !moduleChapter && moduleRaw !== undefined && moduleRaw !== null && moduleRaw !== "" ? Number(moduleRaw) : -1;
        const req: any = {
            ...sanitizeListQuery(params),
            page_index: pageIndex - 1,
            page_size: pageSize,
        };
        delete req.module;
        delete req.doc_type;
        delete req.doc_type_prefix;
        delete req.doc_types;
        if (isGroup && perModule && moduleRaw === LEGACY_MODULE) {
            req.doc_types = groupTypes.join(",");
        } else if (isGroup) {
            req.doc_types = moduleChapter && recordGroup
                ? moduleRecordType(recordGroup, moduleChapter)
                : moduleChapter && examGroup
                    ? examModuleQuery(examGroup, moduleChapter)
                    : moduleIdx >= 0 ? (groupTypes[moduleIdx] || "") : groupQuery;
        } else {
            req.doc_type = type;
        }
        if (ruleList) {
            delete req.doc_type;
            delete req.doc_types;
            if (moduleRaw === LEGACY_MODULE) {
                req.doc_type = "md_002_01";
            } else if (moduleChapter) {
                req.doc_type = annoRuleType(moduleChapter);
            } else {
                req.doc_types = "md_002_01,md_002_01_m*";
            }
        }
        Api.list_data_doc(req).then((res: any) => {
            if (res.code === Api.C_OK) {
                dispatch({ loading: false, total: res.data.total, rows: res.data.rows || [], pageIndex, pageSize });
            } else {
                dispatch({ loading: false, rows: [], total: 0 });
                message.error(res.msg);
            }
        });
    };

    useEffect(() => {
        loadProducts(data, dispatch);
        queryForm.resetFields();
        dispatch({ versionOptions: [] });
    }, [type]);

    useEffect(() => {
        queryForm.setFieldValue("module", undefined);
        doSearch(queryForm.getFieldsValue(), 1, data.pageSize);
    }, [productId, type]);

    useEffect(() => {
        doSearch(queryForm.getFieldsValue(), 1, data.pageSize);
    }, [moduleFilter]);

    const doAdd = () => {
        addForm.validateFields().then((values) => {
            dispatch({ adding: true });
            let docType = type;
            if (ruleList) {
                const raw = values.module;
                if (typeof raw === "string" && /^m\d+$/.test(raw)) {
                    docType = annoRuleType(Number(raw.slice(1)));
                }
            } else if (isGroup) {
                const raw = values.module;
                if (recordGroup && typeof raw === "string" && /^m\d+$/.test(raw)) {
                    docType = moduleRecordType(recordGroup, Number(raw.slice(1)));
                } else if (examGroup && typeof raw === "string" && /^m\d+$/.test(raw)) {
                    docType = examAliasType(examGroup, Number(raw.slice(1)));
                } else {
                    const moduleIdx = Number(raw ?? 0);
                    docType = groupTypes[moduleIdx] || groupTypes[0];
                }
            }
            Api.add_data_doc({ ...values, doc_type: docType }).then((res: any) => {
                dispatch({ adding: false });
                if (res.code === Api.C_OK) {
                    message.success(ts("save_success"));
                    dispatch({ dlgType: null });
                    const newId = res.data?.id;
                    const savedType = res.data?.doc_type || docType;
                    if (newId) {
                        navigate(`/data_docs/${savedType}/edit/${newId}`);
                    } else {
                        doSearch(queryForm.getFieldsValue(), 1, data.pageSize);
                    }
                } else {
                    message.error(res.msg);
                }
            });
        });
    };

    const doDelete = () => {
        dispatch({ loading: true });
        Api.delete_data_doc({ id: data.targetRow.id }).then((res: any) => {
            if (res.code === Api.C_OK) {
                message.success(ts("save_success"));
                dispatch({ dlgType: null, loading: false });
                doSearch(queryForm.getFieldsValue(), data.pageIndex, data.pageSize);
            } else {
                dispatch({ loading: false });
                message.error(res.msg);
            }
        });
    };

    const doBatchDelete = createDocBatchDelete({
        ts,
        dispatch,
        data,
        deleteFn: Api.delete_data_doc,
        cOk: Api.C_OK,
        onRefresh: () => doSearch(queryForm.getFieldsValue(), data.pageIndex, data.pageSize),
    });

    const doDuplicate = (row: any) => {
        loadProducts(data, dispatch);
        dispatch({ dlgType: DlgTypes.copy, targetRow: row, copyProductId: row.product_id });
    };

    const doCopy = () => {
        const row = data.targetRow || {};
        if (!row.id) return;
        dispatch({ loading: true });
        Api.duplicate_data_doc({ id: row.id, product_id: data.copyProductId }).then((res: any) => {
            dispatch({ loading: false });
            if (res.code === Api.C_OK) {
                dispatch({ dlgType: null });
                message.success("复制成功");
                doSearch(queryForm.getFieldsValue(), data.pageIndex, data.pageSize);
            } else {
                message.error(res.msg);
            }
        }).catch(() => {
            dispatch({ loading: false });
            message.error("复制失败");
        });
    };

    const doExport = async (row: any) => {
        if (data.exportingId === row.id) return;
        dispatch({ exportingId: row.id });
        try {
            const res: any = await Api.export_data_doc({ id: row.id });
            if (res.code !== Api.C_OK) {
                message.error(res.msg || "导出失败");
            }
        } catch (_err) {
            message.error("导出失败");
        } finally {
            dispatch({ exportingId: 0 });
        }
    };

    const handleStartEditFileNo = (row: any) => {
        dispatch({ editingFileNoId: row.id, editingFileNoValue: row.file_no || "" });
    };

    const handleSaveFileNo = async (row: any) => {
        if (!data.editingFileNoId || data.editingFileNoId !== row.id) return;
        if (data.savingFileNoId === row.id) return;
        const nextFileNo = String(data.editingFileNoValue || "").trim();
        const currentFileNo = String(row.file_no || "").trim();
        if (nextFileNo === currentFileNo) {
            dispatch({ editingFileNoId: 0, editingFileNoValue: "", savingFileNoId: 0 });
            return;
        }
        dispatch({ savingFileNoId: row.id });
        try {
            const res: any = await Api.update_data_doc({ id: row.id, file_no: nextFileNo });
            if (res.code === Api.C_OK) {
                const rows = (data.rows || []).map((item: any) => (
                    item.id === row.id ? { ...item, file_no: nextFileNo } : item
                ));
                dispatch({ rows, editingFileNoId: 0, editingFileNoValue: "", savingFileNoId: 0 });
                message.success("文件编号已保存");
            } else {
                dispatch({ savingFileNoId: 0 });
                message.error(res.msg || "保存失败");
            }
        } catch (_err) {
            dispatch({ savingFileNoId: 0 });
            message.error("保存失败");
        }
    };

    const columns: any[] = [
        { title: ts("product.name"), dataIndex: "product_name", width: "14%" },
        { title: ts("product.version"), dataIndex: "product_full_version", width: "9%" },
        ...(isGroup || ruleList ? [{
            title: "算法模块",
            dataIndex: "doc_type",
            width: "12%",
            render: (value: string, row: any) => {
                const chapterId = isAnnoRuleType(value)
                    ? annoRuleChapterId(value)
                    : isModuleRecordType(value)
                        ? moduleRecordChapterId(value)
                        : isExamModuleType(value) ? examModuleChapterId(value) : 0;
                const chapterName = chapterId ? chapterNameById[chapterId] : "";
                const navNames = modulesByProduct[String(row.product_id)] || [];
                const gone = data.chaptersLoaded ? "已删除的模块" : "";
                const name = ruleList
                    ? (!chapterId ? "未对应模块" : !chapterName ? gone : navNames.includes(chapterName) ? chapterName : `${chapterName}（非导航）`)
                    : chapterId
                        ? (chapterName || gone)
                        : perModule ? "未对应模块" : moduleNameOf(groupTypes, navNames, value);
                return (
                    <span
                        title={name}
                        style={{ display: "block", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: "#1677ff" }}>
                        {name}
                    </span>
                );
            },
        }] : []),
        { title: "文档版本", dataIndex: "version", width: "8%" },
        {
            title: "文件编号",
            dataIndex: "file_no",
            width: "20%",
            render: (value: string, row: any) => {
                const isEditing = data.editingFileNoId === row.id;
                const isSaving = data.savingFileNoId === row.id;
                if (isEditing) {
                    return (
                        <Input
                            autoFocus
                            size="small"
                            value={data.editingFileNoValue}
                            disabled={isSaving}
                            onChange={(e) => dispatch({ editingFileNoValue: e.target.value })}
                            onBlur={() => handleSaveFileNo(row)}
                            onPressEnter={() => handleSaveFileNo(row)}
                            placeholder="请输入文件编号"
                        />
                    );
                }
                return (
                    <span
                        className="risk-doc-file-no-cell"
                        title={value ? `${value}（单击编辑）` : "单击编辑文件编号"}
                        onClick={() => handleStartEditFileNo(row)}>
                        {value || "-"}
                    </span>
                );
            },
        },
        { title: "变更说明", dataIndex: "change_log", width: "9%" },
        { title: ts("create_time"), dataIndex: "create_time", width: "11%" },
        {
            title: ts("action"),
            width: "17%",
            className: "risk-doc-action-col",
            render: (_: any, row: any) => (
                <Space size={4} className="risk-doc-action-space">
                    <Button type="link" size="small" onClick={() => navigate(`/data_docs/${row.doc_type}/view/${row.id}`)}>
                        {ts("view")}
                    </Button>
                    <Button type="link" size="small" onClick={() => navigate(`/data_docs/${row.doc_type}/edit/${row.id}`)}>
                        {ts("edit")}
                    </Button>
                    <Button type="link" size="small" onClick={() => doDuplicate(row)}>
                        复制
                    </Button>
                    <Button type="link" size="small" loading={data.exportingId === row.id} onClick={() => doExport(row)}>
                        导出
                    </Button>
                    <Button type="link" size="small" danger onClick={() => dispatch({ dlgType: DlgTypes.delete, targetRow: row })}>
                        {ts("delete")}
                    </Button>
                </Space>
            ),
        },
    ].map((col: any) => ({
        ...col,
        onHeaderCell: () => ({ style: { whiteSpace: "nowrap" } }),
    }));

    return (
        <div className="div-v page">
            <div className="div-h searchbar list-searchbar-align">
                <Form
                    form={queryForm}
                    className="expand"
                    onFinish={(values) => doSearch(values, 1, data.pageSize)}>
                    <Row gutter={20}>
                        <Col>
                            <Form.Item label={ts("srs_doc.select_product")} name="product_id">
                                <ProductVersionSelect
                                    products={data.products}
                                    allowClear includeAll
                                    namePlaceholder={ts("product.name")}
                                    versionPlaceholder={ts("product.full_version")}
                                    onChange={(value) => queryForm.setFieldValue("product_id", value)}
                                />
                            </Form.Item>
                        </Col>
                        {(isGroup || ruleList) && (
                            <Col>
                                <Form.Item label="算法模块" name="module">
                                    <Select
                                        placeholder="全部模块"
                                        allowClear
                                        style={{ minWidth: 150 }}
                                        options={ruleList ? [
                                            ...chaptersOf(productId).map((c) => ({ value: `m${c.id}`, label: c.name })),
                                            { value: LEGACY_MODULE, label: "未对应模块" },
                                        ] : [
                                            ...selectedModules.map((name: string, i: number) => ({ value: i as any, label: name })),
                                            ...extraModuleOptions(productId),
                                            ...(perModule ? [{ value: LEGACY_MODULE, label: "未对应模块" }] : []),
                                        ]}
                                    />
                                </Form.Item>
                            </Col>
                        )}
                        <Col>
                            <Form.Item label={ts("srs_doc.doc_version")} name="version">
                                <Select
                                    placeholder={ts("srs_doc.please_select_doc_version")}
                                    allowClear
                                    options={data.versionOptions}
                                />
                            </Form.Item>
                        </Col>
                        <Col>
                            <Button shape="circle" icon={<SearchOutlined />} htmlType="submit" />
                        </Col>
                    </Row>
                </Form>
                <Space>
                    <Button type="primary" onClick={() => {
                        addForm.resetFields();
                        addForm.setFieldValue("version", "A0");
                        addForm.setFieldValue("module", (ruleList || perModule) ? undefined : 0);
                        dispatch({ dlgType: DlgTypes.add });
                        loadProducts(data, dispatch);
                    }}>
                        {ts("add")}
                    </Button>
                    <Button disabled={!(data.selectedRowKeys || []).length} danger onClick={doBatchDelete}>
                        {ts("batch_delete")}
                    </Button>
                </Space>
            </div>
            <Table
                rowSelection={getDocTableRowSelection(data, dispatch)}
                className="expand risk-doc-table"
                rowKey="id"
                loading={data.loading}
                columns={columns}
                dataSource={data.rows}
                tableLayout="fixed"
                pagination={{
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
                    doSearch(queryForm.getFieldsValue(), pager.current, pager.pageSize);
                }}
            />
            <Modal
                width={620}
                centered
                title={`新增${navTitle}`}
                open={data.dlgType === DlgTypes.add}
                confirmLoading={data.adding}
                onOk={doAdd}
                maskClosable={false}
                onCancel={() => {
                    dispatch({ dlgType: null });
                    addForm.resetFields();
                }}>
                <Form form={addForm} layout="vertical">
                    <Form.Item
                        label={ts("srs_doc.select_product")}
                        name="product_id"
                        rules={[{ required: true, message: sprintf(ts("msg_select"), { label: ts("product.product") }) }]}>
                        <ProductVersionSelect
                            products={data.products}
                            namePlaceholder={ts("product.name")}
                            versionPlaceholder={ts("product.full_version")}
                            onChange={(value) => addForm.setFieldValue("product_id", value)}
                        />
                    </Form.Item>
                    {(isGroup || ruleList) && (
                        <Form.Item
                            label="算法模块"
                            name="module"
                            rules={[{ required: true, message: sprintf(ts("msg_select"), { label: "算法模块" }) }]}>
                            <Select
                                placeholder="请选择算法模块"
                                options={ruleList ? navChapterOptions(addProductId) : [
                                    ...addModules.map((name: string, i: number) => ({ value: i as any, label: name })),
                                    ...extraModuleOptions(addProductId),
                                ]}
                            />
                        </Form.Item>
                    )}
                    <Form.Item
                        label="文档版本"
                        name="version"
                        rules={[{ required: true, message: sprintf(ts("msg_input"), { label: "文档版本" }) }]}>
                        <Input allowClear />
                    </Form.Item>
                    <Form.Item label="文件编号" name="file_no">
                        <Input allowClear />
                    </Form.Item>
                    <Form.Item label="变更说明" name="change_log">
                        <Input.TextArea rows={3} allowClear />
                    </Form.Item>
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
                {ts("confirm_delete")}
            </Modal>
            <Modal
                centered
                width={520}
                title="复制"
                open={data.dlgType === DlgTypes.copy}
                maskClosable={false}
                confirmLoading={data.loading}
                onOk={doCopy}
                onCancel={() => dispatch({ dlgType: null })}>
                <div style={{ lineHeight: 1.8 }}>
                    <div style={{ marginBottom: 12 }}>复制到目标产品（默认当前产品，可选其它产品）：</div>
                    <ProductVersionSelect
                        products={data.products}
                        value={data.copyProductId}
                        namePlaceholder={ts("product.name")}
                        versionPlaceholder={ts("product.full_version")}
                        onChange={(value: any) => dispatch({ copyProductId: value })}
                    />
                    <div style={{ color: "#888", marginTop: 12 }}>
                        版本号自动生成：同产品在原版本号上递增；跨产品按目标产品现有最大版本递增。
                    </div>
                </div>
            </Modal>
        </div>
    );
};
