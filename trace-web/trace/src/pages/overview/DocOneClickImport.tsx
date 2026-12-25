import { Button, Checkbox, Modal, Popconfirm, Space, Table, Tag, Tooltip, Upload, message } from "antd";
import { useEffect, useRef, useState } from "react";
import * as ApiProduct from "@/api/ApiProduct";
import * as ApiImport from "@/api/ApiDocOneClickImport";
import ProductVersionSelect from "@/common/ProductVersionSelect";
import { Root, useSelector } from "@/store";
import "./DocRecords.less";

const STATUS_COLOR: Record<string, string> = {
    待导入: "blue",
    成功: "green",
    跳过: "orange",
    已存在: "orange",
    失败: "red",
    未匹配: "default",
};

const ALLOWED = [".doc", ".docx", ".xls", ".xlsx", ".xlsm", ".csv"];

const parseDetail = (raw: any) => {
    if (Array.isArray(raw)) return raw;
    if (!raw) return [];
    try {
        const data = JSON.parse(raw);
        return Array.isArray(data) ? data : [];
    } catch {
        return [];
    }
};

const reasonText = (raw: any, statuses: string[]) => {
    return parseDetail(raw)
        .filter((r: any) => statuses.includes(r.status))
        .map((r: any) => `${r.filename || ""}：${r.msg || r.status || ""}`)
        .join("\n");
};

const fileNames = (row: any) => {
    const detail = parseDetail(row?.result_detail);
    if (detail.length) return detail.map((r: any) => r.filename || "").filter(Boolean);
    return String(row?.doc_names || "").split("、").filter(Boolean);
};

const fileListText = (row: any) => fileNames(row).join("\n");

const resultSummary = (row: any) => {
    const detail = parseDetail(row?.result_detail);
    const reasons = Array.from(new Set(detail.filter((r: any) => r.status === "失败" || r.status === "未匹配").map((r: any) => r.msg || r.status).filter(Boolean)));
    return reasons.join("、");
};

const statusLabel = (v: string) => (v === "跳过" ? "已存在" : v);

const failedNames = (row: any) => {
    return parseDetail(row?.result_detail)
        .filter((r: any) => r.status === "失败" || r.status === "未匹配")
        .map((r: any) => r.filename || "")
        .filter(Boolean);
};

const asFile = (item: any): File | null => {
    if (!item) return null;
    if (item.originFileObj) return item.originFileObj;
    return item;
};

const relPath = (item: any) => String(
    item?.__qmsRel
    || item?.webkitRelativePath
    || item?.originFileObj?.__qmsRel
    || item?.originFileObj?.webkitRelativePath
    || item?.relativePath
    || "",
).replace(/\\/g, "/");

const rememberRel = (item: any) => {
    const file = asFile(item);
    if (!file) return "";
    const rel = relPath(item) || relPath(file);
    if (rel) {
        try { (file as any).__qmsRel = rel; } catch { /* ignore */ }
        if (item && item !== file) {
            try { item.__qmsRel = rel; } catch { /* ignore */ }
        }
    }
    return rel;
};

const folderOf = (item: any) => {
    const parts = relPath(item).split("/").filter(Boolean);
    return parts.length > 1 ? parts[0] : "";
};

export default () => {
    const user = useSelector((state: Root) => state.user);
    const canImport = user?.id === 1 || user?.role_code === "root" || user?.role_code === "dqa";
    const [records, setRecords] = useState<any[]>([]);
    const [loading, setLoading] = useState(false);
    const [filterProductId, setFilterProductId] = useState<number | undefined>();
    const [open, setOpen] = useState(false);
    const [products, setProducts] = useState<any[]>([]);
    const [productId, setProductId] = useState<number | undefined>();
    const [missing, setMissing] = useState<string[]>([]);
    const [ready, setReady] = useState(false);
    const [archiveOnly, setArchiveOnly] = useState(false);
    const archiveRef = useRef(false);
    const [files, setFiles] = useState<File[]>([]);
    const [folderName, setFolderName] = useState("");
    const [rows, setRows] = useState<any[]>([]);
    const [checking, setChecking] = useState(false);
    const [importing, setImporting] = useState(false);
    const [imported, setImported] = useState(false);
    const [recordId, setRecordId] = useState(0);
    const [retrying, setRetrying] = useState("");
    const [reuploading, setReuploading] = useState(0);
    const [reuploadKey, setReuploadKey] = useState(0);
    const filesRef = useRef<File[]>([]);
    const folderRef = useRef("");
    const recordRef = useRef(0);
    const pickRef = useRef<any[]>([]);
    const pickTimer = useRef<number>(0);
    const reuploadRowRef = useRef<any>(null);
    const reuploadPickRef = useRef<any[]>([]);
    const reuploadTimer = useRef<number>(0);
    const reuploadBtnRef = useRef<HTMLButtonElement>(null);
    const folderInputRef = useRef<HTMLInputElement>(null);

    const load = (pid: number = filterProductId || 0) => {
        setLoading(true);
        ApiImport.list_import_records({ page_index: 0, page_size: 100, product_id: pid || 0 }).then((res: any) => {
            setLoading(false);
            if (res.code === ApiImport.C_OK) setRecords(res.data?.rows || []);
            else message.error(res.msg);
        }).catch(() => setLoading(false));
    };

    useEffect(() => {
        load(0);
        ApiProduct.list_product({ page_size: 10000 }).then((res: any) => {
            if (res.code === ApiProduct.C_OK) setProducts(res.data?.rows || []);
        });
    }, []);

    const resetDlg = () => {
        setProductId(undefined);
        setMissing([]);
        setReady(false);
        setArchiveOnly(false);
        archiveRef.current = false;
        setFiles([]);
        setFolderName("");
        setRows([]);
        setImported(false);
        setRecordId(0);
        setRetrying("");
        filesRef.current = [];
        folderRef.current = "";
        recordRef.current = 0;
        pickRef.current = [];
    };

    const openDlg = () => {
        resetDlg();
        setOpen(true);
        ApiProduct.list_product({ page_size: 10000 }).then((res: any) => {
            if (res.code === ApiProduct.C_OK) setProducts(res.data?.rows || []);
        });
    };

    const onProduct = (pid?: number) => {
        setProductId(pid);
        setFiles([]);
        setFolderName("");
        setRows([]);
        setImported(false);
        setRecordId(0);
        setRetrying("");
        filesRef.current = [];
        folderRef.current = "";
        recordRef.current = 0;
        pickRef.current = [];
        setReady(false);
        setMissing([]);
        if (!pid) return;
        setChecking(true);
        ApiImport.check_prereq({ product_id: pid }).then((res: any) => {
            setChecking(false);
            if (res.code !== ApiImport.C_OK) {
                message.error(res.msg);
                return;
            }
            const miss = res.data?.missing || [];
            setMissing(miss);
            setReady(!!res.data?.ready || archiveRef.current);
            if (miss.length && !archiveRef.current) message.warning(`请先补齐：${miss.join("、")}`);
        }).catch(() => setChecking(false));
    };

    const takeFiles = (list: any[]) => {
        const kept: File[] = [...filesRef.current];
        const seen = new Set(kept.map((f) => f.name));
        let folder = folderRef.current || "";
        (list || []).forEach((item) => {
            rememberRel(item);
            const file = asFile(item);
            rememberRel(file);
            const name = file?.name || "";
            if (!folder) folder = folderOf(item) || folderOf(file);
            if (!file || !ALLOWED.some((ext) => name.toLowerCase().endsWith(ext)) || seen.has(name)) return;
            seen.add(name);
            kept.push(file);
        });
        if (!folder) folder = kept.map((f) => folderOf(f)).find(Boolean) || "";
        setImported(false);
        folderRef.current = folder;
        setFolderName(folder);
        filesRef.current = kept;
        setFiles(kept);
        setRows(kept.map((f) => ({ filename: f.name, title: "", version: "", status: "待导入", msg: "" })));
        if (!productId || !kept.length) {
            setRows([]);
            return;
        }
        ApiImport.preview({ product_id: productId, filenames: kept.map((f) => f.name), archive_only: archiveRef.current }).then((res: any) => {
            if (res.code === ApiImport.C_OK) {
                const names = new Set(filesRef.current.map((f) => f.name));
                setRows((res.data?.rows || []).filter((r: any) => names.has(r.filename)));
            } else message.error(res.msg);
        });
    };

    const collectFiles = (item: any) => {
        pickRef.current.push(item);
        window.clearTimeout(pickTimer.current);
        pickTimer.current = window.setTimeout(() => {
            takeFiles(pickRef.current);
            pickRef.current = [];
        }, 0);
    };

    const onFolderPicked = (event: any) => {
        const list = Array.from(event?.target?.files || []);
        list.forEach((file) => rememberRel(file));
        const folder = folderRef.current || list.map((file) => folderOf(file)).find(Boolean) || "";
        folderRef.current = folder;
        setFolderName(folder);
        takeFiles(list);
        if (event?.target) event.target.value = "";
    };

    const removeFile = (filename: string) => {
        const next = filesRef.current.filter((f) => f.name !== filename);
        filesRef.current = next;
        setFiles(next);
        setRows(rows.filter((r) => r.filename !== filename));
    };

    const doImport = () => {
        if (!productId) {
            message.warning("请选择产品和完整版本");
            return;
        }
        if (!ready && !archiveOnly) {
            message.warning(missing.length ? `请先补齐：${missing.join("、")}` : "请先补齐前置数据");
            return;
        }
        if (!files.length) {
            message.warning("请选择文件夹");
            return;
        }
        setImporting(true);
        const folder = folderRef.current || folderName || files.map((f) => folderOf(f)).find(Boolean) || "";
        ApiImport.import_files({ product_id: productId, files, folder_name: folder, archive_only: archiveOnly }).then((res: any) => {
            setImporting(false);
            if (res.code === ApiImport.C_OK) {
                message.success("导入完成");
                setRows(res.data?.rows || []);
                setImported(true);
                setRecordId(res.data?.record_id || 0);
                recordRef.current = res.data?.record_id || 0;
                load();
            } else {
                message.error(res.msg);
            }
        }).catch(() => setImporting(false));
    };

    const retryFile = (filename: string) => {
        if (!productId) {
            message.warning("请选择产品和完整版本");
            return;
        }
        const file = filesRef.current.find((f) => f.name === filename);
        if (!file) {
            message.warning("找不到这一份文件，请重新选择文件夹");
            return;
        }
        setRetrying(filename);
        const folder = folderRef.current || folderName || folderOf(file) || "";
        ApiImport.import_files({ product_id: productId, files: [file], folder_name: folder, record_id: recordRef.current || recordId, archive_only: archiveOnly }).then((res: any) => {
            setRetrying("");
            if (res.code === ApiImport.C_OK) {
                const next = (res.data?.rows || [])[0];
                if (next) setRows((prev) => prev.map((r) => (r.filename === filename ? { ...r, ...next } : r)));
                if (res.data?.record_id) {
                    setRecordId(res.data.record_id);
                    recordRef.current = res.data.record_id;
                }
                load();
            } else {
                message.error(res.msg);
            }
        }).catch(() => setRetrying(""));
    };

    const startReupload = (row: any) => {
        if (!row?.product_id) {
            message.warning("请选择产品和完整版本");
            return;
        }
        if (!failedNames(row).length) {
            message.warning("这条记录没有可重新上传的失败文件");
            return;
        }
        if (row.has_saved_files) {
            setReuploading(row.id);
            ApiImport.retry_saved({ record_id: row.id }).then((res: any) => {
                setReuploading(0);
                if (res.code === ApiImport.C_OK) {
                    message.success("重新上传完成");
                    load();
                } else {
                    message.error(res.msg);
                }
            }).catch(() => setReuploading(0));
            return;
        }
        message.warning("请重新选择文件");
        reuploadRowRef.current = row;
        reuploadPickRef.current = [];
        reuploadBtnRef.current?.click();
    };

    const doReupload = (list: any[]) => {
        const row = reuploadRowRef.current;
        if (!row?.id || !row?.product_id) {
            message.warning("请选择产品和完整版本");
            return;
        }
        const allowed = new Set(failedNames(row));
        const kept: File[] = [];
        const seen = new Set<string>();
        let mismatched = false;
        (list || []).forEach((item) => {
            const file = asFile(item);
            const name = file?.name || "";
            if (!file || !ALLOWED.some((ext) => name.toLowerCase().endsWith(ext)) || seen.has(name)) return;
            seen.add(name);
            if (!allowed.has(name)) {
                mismatched = true;
                return;
            }
            kept.push(file);
        });
        if (mismatched) message.warning("文件名与失败文件不一致");
        if (!kept.length) return;
        setReuploading(row.id);
        ApiImport.import_files({
            product_id: row.product_id,
            files: kept,
            folder_name: row.folder_name || "",
            record_id: row.id,
            archive_only: !!row.archive_only,
        }).then((res: any) => {
            setReuploading(0);
            setReuploadKey((n) => n + 1);
            if (res.code === ApiImport.C_OK) {
                message.success("重新上传完成");
                load();
            } else {
                message.error(res.msg);
            }
        }).catch(() => {
            setReuploading(0);
            setReuploadKey((n) => n + 1);
        });
    };

    const collectReupload = (item: any) => {
        reuploadPickRef.current.push(item);
        window.clearTimeout(reuploadTimer.current);
        reuploadTimer.current = window.setTimeout(() => {
            doReupload(reuploadPickRef.current);
            reuploadPickRef.current = [];
        }, 0);
    };

    const columns = [
        { title: "产品名称", dataIndex: "product_name", width: 160 },
        { title: "完整版本", dataIndex: "full_version", width: 120 },
        { title: "文件数量", dataIndex: "doc_count", width: 100 },
        { title: "成功", dataIndex: "success_count", width: 80, render: (v: number) => <Tag color="green">{v}</Tag> },
        {
            title: "已存在", dataIndex: "skip_count", width: 80,
            render: (v: number, row: any) => {
                if (!(v > 0)) return <span style={{ color: "#ccc" }}>0</span>;
                const tip = reasonText(row.result_detail, ["跳过"]);
                return tip ? <Tooltip title={<span style={{ whiteSpace: "pre-wrap" }}>{tip}</span>}><Tag color="orange">{v}</Tag></Tooltip> : <Tag color="orange">{v}</Tag>;
            },
        },
        {
            title: "失败", dataIndex: "fail_count", width: 80,
            render: (v: number, row: any) => {
                if (!(v > 0)) return <span style={{ color: "#ccc" }}>0</span>;
                const tip = reasonText(row.result_detail, ["失败", "未匹配"]);
                return tip ? <Tooltip title={<span style={{ whiteSpace: "pre-wrap" }}>{tip}</span>}><Tag color="red">{v}</Tag></Tooltip> : <Tag color="red">{v}</Tag>;
            },
        },
        {
            title: "结果说明", dataIndex: "result_detail", width: 220, ellipsis: true,
            onCell: () => ({ className: "doc-import-result-cell" }),
            render: (_: any, row: any) => {
                const text = resultSummary(row);
                return text ? (
                    <Tooltip title={<span style={{ whiteSpace: "pre-wrap" }}>{text}</span>}>
                        <span className="doc-import-result">{text}</span>
                    </Tooltip>
                ) : <span className="doc-import-result doc-import-result-empty">-</span>;
            },
        },
        {
            title: "导入文件", dataIndex: "result_detail", width: 280,
            onCell: () => ({ className: "doc-import-files-cell" }),
            render: (_: any, row: any) => {
                const names = fileNames(row);
                if (!names.length) return <span style={{ color: "#ccc" }}>-</span>;
                const shown = names.slice(0, 3);
                return (
                    <Tooltip title={<span style={{ whiteSpace: "pre-wrap" }}>{fileListText(row)}</span>}>
                        <span className="doc-import-folder">
                            {shown.map((name: string, index: number) => (
                                <span key={`${index}-${name}`} className="doc-import-folder-line">{name}</span>
                            ))}
                            {names.length > 3 ? <span className="doc-import-folder-line">...</span> : null}
                        </span>
                    </Tooltip>
                );
            },
        },
        { title: "操作人", dataIndex: "operator", width: 100 },
        { title: "导入时间", dataIndex: "create_time", width: 220 },
        ...(canImport ? [{
            title: "操作",
            width: 160,
            render: (_: any, row: any) => (
                <Space size={0}>
                    {row.fail_count > 0 && (
                        <Button type="link" size="small" loading={reuploading === row.id} disabled={!!reuploading} onClick={() => startReupload(row)}>
                            重新上传
                        </Button>
                    )}
                    <Popconfirm
                        title="确认删除这条导入记录吗？删除后不会删除已导入的文档。"
                        onConfirm={() => {
                            ApiImport.delete_import_record({ id: row.id }).then((res: any) => {
                                if (res.code === ApiImport.C_OK) {
                                    message.success("已删除");
                                    load();
                                } else message.error(res.msg);
                            });
                        }}
                    >
                        <Button type="link" size="small">删除</Button>
                    </Popconfirm>
                </Space>
            ),
        }] : []),
    ];

    return (
        <div className="page div-v doc-records-page doc-import-page">
            <div className="doc-records-body">
                <div className="doc-import-toolbar">
                    <div className="doc-import-filter">
                        <ProductVersionSelect
                            products={products}
                            value={filterProductId}
                            allowClear
                            includeAll
                            deferChangeUntilVersionSelect
                            onChange={(pid) => {
                                setFilterProductId(pid);
                                load(pid || 0);
                            }}
                        />
                    </div>
                    <Space>
                        <Button size="small" onClick={() => load()}>刷新</Button>
                        {canImport && <Button size="small" type="primary" onClick={openDlg}>一键导入</Button>}
                    </Space>
                </div>
                <Table className="doc-import-records-table" rowKey="id" loading={loading} columns={columns} dataSource={records} pagination={false} size="small" scroll={{ x: 1640 }} />
                {canImport && (
                    <Upload
                        key={reuploadKey}
                        multiple
                        showUploadList={false}
                        accept=".doc,.docx,.xls,.xlsx,.xlsm,.csv"
                        beforeUpload={(file) => {
                            collectReupload(file);
                            return false;
                        }}
                    >
                        <button type="button" ref={reuploadBtnRef} style={{ display: "none" }} />
                    </Upload>
                )}
            </div>
            <Modal
                title="一键导入"
                open={open}
                onCancel={() => { if (!importing && !retrying) { setOpen(false); resetDlg(); } }}
                footer={null}
                width={960}
                destroyOnClose
                className="doc-one-click-modal"
                wrapClassName="doc-one-click-modal"
            >
                <Space wrap style={{ marginBottom: 16 }}>
                    <ProductVersionSelect
                        products={products}
                        value={productId}
                        onChange={onProduct}
                        deferChangeUntilVersionSelect
                    />
                    <Checkbox
                        checked={archiveOnly}
                        disabled={!productId || imported}
                        onChange={(e) => {
                            const checked = e.target.checked;
                            setArchiveOnly(checked);
                            archiveRef.current = checked;
                            setReady(checked || missing.length === 0);
                            if (checked && filesRef.current.length && productId) {
                                ApiImport.preview({ product_id: productId, filenames: filesRef.current.map((f) => f.name), archive_only: true }).then((res: any) => {
                                    if (res.code === ApiImport.C_OK) {
                                        const names = new Set(filesRef.current.map((f) => f.name));
                                        setRows((res.data?.rows || []).filter((r: any) => names.has(r.filename)));
                                    } else message.error(res.msg);
                                });
                            }
                        }}
                    >
                        历史留档
                    </Checkbox>
                    <Button
                        disabled={!productId || (!ready && !archiveOnly) || imported}
                        loading={checking}
                        onClick={() => folderInputRef.current?.click()}
                    >
                        选择文件夹
                    </Button>
                    <input
                        ref={folderInputRef}
                        type="file"
                        multiple
                        style={{ display: "none" }}
                        {...({ webkitdirectory: "", directory: "" } as any)}
                        onChange={onFolderPicked}
                    />
                    <Button type="primary" disabled={(!ready && !archiveOnly) || !files.length || imported} loading={importing} onClick={doImport}>
                        开始导入
                    </Button>
                    {imported && (
                        <Button onClick={() => { setOpen(false); resetDlg(); }}>关闭</Button>
                    )}
                </Space>
                {!!missing.length && (
                    <div style={{ marginBottom: 12, color: archiveOnly ? "#6b7280" : "#cf1322" }}>
                        {archiveOnly ? `历史留档可不补齐：${missing.join("、")}` : `请先补齐：${missing.join("、")}`}
                    </div>
                )}
                {!!rows.length && (
                    <div style={{ marginBottom: 8, color: "#6b7280" }}>
                        {imported ? "导入结果" : `已选文件（${rows.length}），可删除后再点开始导入`}
                    </div>
                )}
                <Table
                    rowKey={(r) => r.filename}
                    dataSource={rows}
                    pagination={false}
                    size="small"
                    locale={{ emptyText: "请先选择文件夹" }}
                    columns={[
                        { title: "文件名", dataIndex: "filename" },
                        { title: "匹配列表", dataIndex: "title" },
                        { title: "文档版本", dataIndex: "version", width: 100 },
                        {
                            title: "结果",
                            dataIndex: "status",
                            width: 100,
                            render: (v: string) => <Tag color={STATUS_COLOR[v] || "default"}>{statusLabel(v)}</Tag>,
                        },
                        {
                            title: "说明",
                            dataIndex: "msg",
                            render: (v: string, row: any) => {
                                if (row.status === "跳过" || row.status === "已存在" || row.status === "失败" || row.status === "未匹配") return v || statusLabel(row.status);
                                return v || "";
                            },
                        },
                        {
                            title: "操作",
                            width: 100,
                            render: (_: any, row: any) => {
                                if (!imported) {
                                    return <Button type="link" size="small" onClick={() => removeFile(row.filename)}>删除</Button>;
                                }
                                if (row.status === "失败" || row.status === "未匹配") {
                                    return (
                                        <Button type="link" size="small" loading={retrying === row.filename} disabled={!!retrying} onClick={() => retryFile(row.filename)}>
                                            重新导入
                                        </Button>
                                    );
                                }
                                return "";
                            },
                        },
                    ]}
                />
            </Modal>
        </div>
    );
};
