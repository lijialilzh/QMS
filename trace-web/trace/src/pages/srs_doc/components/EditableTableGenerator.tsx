import './EditableTableGenerator.less';
import { useState, useEffect, useRef } from 'react';
import { Form, InputNumber, Button, Table, Input, Space, message, Modal, Select, Alert } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { useTranslation } from 'react-i18next';
import { v4 as uuidv4 } from 'uuid';
import { DeleteOutlined, PlusOutlined, CopyOutlined } from '@ant-design/icons';

// 表格行数据类型
interface TableRowData {
  key: number;
  [key: string]: any;
}

// 新的表头项类型
export interface TableHeaderItem {
  code: string; // UUID 唯一标识
  name: string; // 表头显示名称
}

// 表格数据结构（包含表头和数据）
export interface TableDataWithHeaders {
  tableName?: string;
  type_code?: string;
  tableId?: number | string;
  headers: TableHeaderItem[];
  data: string[][];
  rowMeta?: Array<Record<string, any>>;
}

// 组件 Props 类型
interface EditableTableGeneratorProps {
  open?: boolean;
  initialData?: TableDataWithHeaders; // 初始数据，用于编辑模式
  rcmOptions?: Array<{ value: number; label: string; description?: string }>;
  lockedRowLabels?: string[];
  showReqTableHint?: boolean;
  onConfirm?: (tableData: TableDataWithHeaders) => void | Promise<void>;
  onCancel?: () => void;
}

const PRESET_ENGLISH_DESIGN_ROLE: Record<string, string> = {
  "图像接收": "DataProcessing",
  "图像存储": "RePACS",
  "图像处理": "DLServer",
  "图像预测": "DLServer",
  "图像显示": "NeoViewer",
};
const AUTO_ENGLISH_DESIGN_ROLES = new Set(Object.values(PRESET_ENGLISH_DESIGN_ROLE));

// 可编辑表格组件
const EditableTableGenerator: React.FC<EditableTableGeneratorProps> = ({ open = false, initialData, rcmOptions = [], lockedRowLabels = [], showReqTableHint = false, onConfirm, onCancel }) => {
  const { t: ts } = useTranslation();
  
  // 1. 状态管理：行列数、表格数据、表单实例
  const [rowCount, setRowCount] = useState<number>(0); // 行数
  const [colCount, setColCount] = useState<number>(0); // 列数
  const [tableName, setTableName] = useState<string>(''); // 表名
  const [headerInput, setHeaderInput] = useState<string>(''); // 表头输入（逗号分隔，仅存储name）
  const [tableData, setTableData] = useState<TableRowData[]>([]); // 表格核心数据
  const [customHeaders, setCustomHeaders] = useState<TableHeaderItem[]>([]); // 自定义表头数组（新结构）
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string>("");
  const [form] = Form.useForm(); // 表单实例，用于收集和重置行列数
  const tableDataRef = useRef<TableRowData[]>([]);
  const tableMetaRef = useRef<{ type_code?: string; tableId?: number | string }>({});

  const normalizeRcmCode = (value: string | undefined): string => {
    return String(value || "")
      .trim()
      .toUpperCase()
      .replace(/[，。；;、,.]+$/g, "");
  };

  const extractRcmCodesFromText = (text: string | undefined): string[] => {
    const matches = String(text || "").match(/\bRCM[-_A-Za-z0-9]+\b/gi) || [];
    const seen = new Set<string>();
    const result: string[] = [];
    matches.forEach((item) => {
      const code = normalizeRcmCode(item);
      if (code && !seen.has(code)) {
        seen.add(code);
        result.push(code);
      }
    });
    return result;
  };

  const rcmLinePattern = /^\s*RCM[-_A-Za-z0-9]+\s*[.．:：，,、]?\s*/i;
  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripLeadingCodeInDesc = (code: string, desc: string): string => {
    const pattern = new RegExp(`^\\s*${escapeRegExp(code)}\\s*[.．:：，,、-]*\\s*`, "i");
    return String(desc || "").replace(pattern, "").trim();
  };
  const mergeRcmContent = (originText: string, selectedIds: number[]) => {
    const baseLines = String(originText || "")
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() !== "" && !rcmLinePattern.test(line));
    const selectedLines = (selectedIds || [])
      .map((id) => rcmOptions.find((o) => o.value === id))
      .filter((o): o is { value: number; label: string; description?: string } => !!o)
      .map((o) => {
        const code = normalizeRcmCode(o.label);
        const desc = stripLeadingCodeInDesc(code, String(o.description || ""));
        return desc ? `${code}.${desc}` : code;
      });
    const dedup = new Set<string>();
    const normalizedLines = [...baseLines, ...selectedLines]
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => {
        if (dedup.has(line)) return false;
        dedup.add(line);
        return true;
      });
    return normalizedLines.join("\n");
  };

  const isRcmAssistRow = (record: TableRowData, colIndex: number): boolean => {
    if (colIndex !== 1 || colCount !== 2) return false;
    const leftTxt = String(record["col_0"] || "").replace(/\s+/g, "");
    const rightTxt = String(record["col_1"] || "");
    const targetLabels = new Set(["异常情况", "约束", "工作流", "触发器", "前置条件", "后置条件"]);
    return targetLabels.has(leftTxt) || /\bRCM[-_A-Za-z0-9]+\b/i.test(rightTxt);
  };

  const normalizeLockLabel = (value: string | undefined): string => String(value || "").replace(/[\s:：]/g, "");
  const lockedLabelSet = new Set(
    ["需求编号", "需求名称", ...(lockedRowLabels || [])]
      .map((item) => normalizeLockLabel(item))
      .filter(Boolean)
  );
  const isReqDetailTwoColumnTable = colCount === 2 && ["需求编号", "需求名称"].every((label, index) => (
    normalizeLockLabel(tableData[index]?.col_0) === normalizeLockLabel(label)
  ));
  const isLockedRow = (record: TableRowData) => {
    const rowIndex = tableData.findIndex((item) => item.key === record.key);
    const label = normalizeLockLabel(record?.col_0);
    return lockedLabelSet.has(label) || (isReqDetailTwoColumnTable && (rowIndex === 0 || rowIndex === 1));
  };

  // 复制行仅用于需求规格说明的三类需求表（标准需求/其他需求/变更需求），
  // 它们都以“需求编号”为首列、且是多列列表；评审表、需求明细两列表等不受影响。
  const isReqTableWithCode = colCount >= 3
    && normalizeLockLabel(customHeaders[0]?.name) === normalizeLockLabel("需求编号");

  const CHANGE_REQ_TABLE_HEADERS = "需求编号,模块,功能,子功能";
  const isChangeReqTableName = (value?: string) => /变更/.test(String(value || "").trim());
  const isFixedChangeReqTable = Boolean(
    initialData?.headers?.some((h) => h.code === "srs_code") &&
    initialData?.headers?.some((h) => h.code === "module") &&
    initialData?.headers?.some((h) => h.code === "function") &&
    initialData?.headers?.some((h) => h.code === "sub_function")
  );
  const isCreateChangeReqTable = isFixedChangeReqTable && !initialData?.type_code;
  const isLockedHeaderRow = isFixedChangeReqTable || (colCount === 2 && (
    lockedLabelSet.has(normalizeLockLabel(customHeaders[0]?.name)) ||
    /^SRS-/i.test(String(customHeaders[1]?.name || "").trim())
  ));

  const applyChangeReqTablePreset = () => {
    setHeaderInput(CHANGE_REQ_TABLE_HEADERS);
    setColCount(4);
    form.setFieldsValue({ colCount: 4 });
  };

  const watchedTableName = Form.useWatch("tableName", form);

  useEffect(() => {
    if (!open || initialData || !isChangeReqTableName(watchedTableName)) return;
    applyChangeReqTablePreset();
  }, [watchedTableName, open, initialData]);

  const handleFormValuesChange = (changedValues: Record<string, unknown>) => {
    if ("tableName" in changedValues) {
      setTableName(String(changedValues.tableName || ""));
    }
    if ("rowCount" in changedValues) {
      setRowCount(Number(changedValues.rowCount || 0));
    }
    if ("colCount" in changedValues) {
      setColCount(Number(changedValues.colCount || 0));
    }
  };

  const getSelectedRcmIdsByText = (text: string): number[] => {
    const codes = extractRcmCodesFromText(text);
    const ids = codes
      .map((code) => rcmOptions.find((o) => normalizeRcmCode(o.label) === code)?.value)
      .filter((v): v is number => typeof v === "number");
    return Array.from(new Set(ids));
  };

  // 当 initialData 变化或弹框打开时，初始化数据
  useEffect(() => {
    if (open) {
      setSubmitError("");
    }
    if (open && initialData) {
      // 编辑模式：加载已有数据（适配新的表头结构）
      let headers = initialData.headers.map(header => ({
        code: header.code || uuidv4(), // 确保有UUID，无则自动生成
        name: header.name.trim()
      }));
      let data = initialData.data;
      const firstHeaderName = normalizeLockLabel(headers[0]?.name);
      const secondHeaderName = String(headers[1]?.name || "").trim();
      if (
        headers.length === 2 &&
        firstHeaderName === normalizeLockLabel("需求编号") &&
        /^SRS-/i.test(secondHeaderName)
      ) {
        data = [[headers[0].name, headers[1].name], ...data];
        headers = [
          { ...headers[0], name: "字段" },
          { ...headers[1], name: "内容" },
        ];
      }
      
      setColCount(headers.length);
      setRowCount(data.length);
      setTableName(initialData.tableName || '');
      tableMetaRef.current = {
        type_code: initialData.type_code,
        tableId: initialData.tableId,
      };
      setHeaderInput(headers.map(h => h.name).join(',')); // 输入框只显示name
      setCustomHeaders(headers);
      
      // 初始化表格数据
      const initTableData: TableRowData[] = data.map((row, rowIndex) => {
        const rowData: TableRowData = { key: rowIndex };
        headers.forEach((_header, colIndex) => {
          rowData[`col_${colIndex}`] = row[colIndex] || '';
        });
        rowData.__rowMeta = { ...(initialData.rowMeta?.[rowIndex] || {}) };
        return rowData;
      });
      tableDataRef.current = initTableData;
      setTableData(initTableData);
      
      form.setFieldsValue({
        rowCount: data.length,
        colCount: headers.length,
        tableName: initialData.tableName || '',
        headerInput: headers.map(h => h.name).join(',')
      });
    } else if (open && !initialData) {
      // 新增模式：重置所有数据
      form.resetFields();
      setRowCount(0);
      setColCount(0);
      setTableName('');
      setHeaderInput('');
      tableDataRef.current = [];
      setTableData([]);
      setCustomHeaders([]);
      tableMetaRef.current = {};
    }
  }, [open, initialData, form]);

  // 当 Modal 关闭时重置状态
  const resetAndCancel = () => {
    form.resetFields();
    setRowCount(0);
    setColCount(0);
    setTableName('');
    setHeaderInput('');
    tableDataRef.current = [];
    setTableData([]);
    setCustomHeaders([]);
    onCancel?.();
  };
  const handleCancel = () => {
    if (submitting) return;
    resetAndCancel();
  };

  // 2. 生成表格：点击确认后，根据行列数初始化表格数据和列配置
  const generateTable = () => {
    const formValues = form.getFieldsValue();
    const nextTableName = String(formValues.tableName || tableName || "");
    let nextHeaderInput = String(headerInput || formValues.headerInput || "");
    let nextColCount = Number(formValues.colCount || colCount || 0);
    let nextRowCount = Number(formValues.rowCount || rowCount || 0);

    if (isChangeReqTableName(nextTableName) && !nextHeaderInput.trim()) {
      nextHeaderInput = CHANGE_REQ_TABLE_HEADERS;
      nextColCount = 4;
      setHeaderInput(nextHeaderInput);
      setColCount(nextColCount);
      form.setFieldsValue({
        headerInput: nextHeaderInput,
        colCount: nextColCount,
      });
    }

    // 校验行列数合法性（大于0，避免无效表格）
    if (!nextRowCount || !nextColCount || nextRowCount < 1 || nextColCount < 1) {
      message.warning(ts('srs_doc.please_input_valid_row_col'));
      return;
    }

    // 处理自定义表头（转换为带UUID的对象数组）
    let headers: TableHeaderItem[] = [];
    if (nextHeaderInput.trim()) {
      // 如果输入了表头，使用逗号分隔（支持中文逗号和英文逗号）
      const headerNames = nextHeaderInput.split(/[,，]/).map(h => h.trim()).filter(h => h);
      
      // 生成带UUID的表头对象
      headers = headerNames.map(name => ({
        code: uuidv4(),
        name
      }));
      
      // 如果表头数量不足，用默认名称补齐
      while (headers.length < nextColCount) {
        const defaultName = `${ts('srs_doc.column')} ${headers.length + 1}`;
        headers.push({
          code: uuidv4(),
          name: defaultName
        });
      }
      
      // 如果表头数量过多，截取前 nextColCount 个
      headers = headers.slice(0, nextColCount);
    } else {
      // 如果没有输入表头，使用默认名称生成带UUID的表头
      headers = Array.from({ length: nextColCount }, (_, index) => ({
        code: uuidv4(),
        name: `${ts('srs_doc.column')} ${index + 1}`
      }));
    }
    setCustomHeaders(headers);

    // 初始化表格数据：生成 nextRowCount 条数据，每条数据包含 nextColCount 个可编辑字段（col_0, col_1...）
    const initTableData: TableRowData[] = Array.from({ length: nextRowCount }, (_, rowIndex) => {
      const rowData: TableRowData = { key: rowIndex, __rowMeta: {} }; // key 是 antd Table 必需的唯一标识
      // 为每一列初始化空值，用于编辑
      for (let colIndex = 0; colIndex < nextColCount; colIndex++) {
        rowData[`col_${colIndex}`] = '';
      }
      return rowData;
    });

    // 更新表格数据状态
    tableDataRef.current = initTableData;
    setTableData(initTableData);
    setRowCount(nextRowCount);
    setColCount(nextColCount);
  };

  // 3. 处理表头编辑（仅修改name，保持code不变）
  const handleHeaderEdit = (colIndex: number, value: string) => {
    const newHeaders = [...customHeaders];
    newHeaders[colIndex] = {
      ...newHeaders[colIndex],
      name: value.trim()
    };
    setCustomHeaders(newHeaders);
  };

  // 4. 构建 antd Table 所需的列配置（columns）
  const buildTableColumns = (): ColumnsType<TableRowData> => {
    if (colCount < 1) return []; // 列数为0时，返回空列配置

    const isFullBannerRow = (record: TableRowData) => {
      const first = String(record?.col_0 ?? "").trim();
      if (colCount <= 1 || !["参评人员签字", "评审时间", "评审结论", "批准人员签字"].some((b) => first.startsWith(b))) return false;
      for (let i = 1; i < colCount; i++) {
        if (String(record?.[`col_${i}`] ?? "").trim()) return false;
      }
      return true;
    };
    const editableColumns: ColumnsType<TableRowData> = Array.from({ length: colCount }, (_, colIndex) => ({
      onCell: (record: TableRowData) => {
        if (!isFullBannerRow(record)) return {};
        return { colSpan: colIndex === 0 ? colCount : 0 };
      },
      ...(colCount === 2 && colIndex === 0 ? { width: 150 } : {}),
      ...(colCount === 2 && colIndex === 1 ? { className: "editable-table-content-col" } : {}),
      title: isLockedHeaderRow ? (
        <div className="editable-table-locked-cell">
          {customHeaders[colIndex]?.name || `${ts('srs_doc.column')} ${colIndex + 1}`}
        </div>
      ) : (
          <Input
            value={customHeaders[colIndex]?.name || `${ts('srs_doc.column')} ${colIndex + 1}`}
            onChange={(e) => handleHeaderEdit(colIndex, e.target.value)}
            placeholder={ts('srs_doc.please_input_content')}
            size="small"
            style={{ width: '100%' }}
          />
        ),
      dataIndex: `col_${colIndex}`, // 对应 tableData 中的字段名（与初始化数据一致）
      key: `column_${colIndex}`, // 列唯一标识
      // 5. 渲染可编辑单元格：使用 Input.TextArea 支持换行输入
      render: (text: string, record: TableRowData) => {
        const locked = isLockedRow(record);
        if (locked) {
          return (
            <div className="editable-table-locked-cell">
              {text || "-"}
            </div>
          );
        }
        const headerName = String(customHeaders[colIndex]?.name || "").replace(/\s+/g, "");
        if (headerName.includes("设计类型")) {
          const moduleIndex = customHeaders.findIndex((header) => {
            const name = String(header?.name || "").replace(/\s+/g, "");
            return name.includes("需求模块") || (name.includes("模块") && !name.includes("设计"));
          });
          const moduleName = moduleIndex >= 0 ? String(record[`col_${moduleIndex}`] || "").trim() : "";
          const presetEnglish = PRESET_ENGLISH_DESIGN_ROLE[moduleName];
          if (presetEnglish) {
            return <div className="editable-table-locked-cell">{presetEnglish}</div>;
          }
          const selected = text === "接口设计" || text === "功能设计" ? text : undefined;
          const functionDesignTaken = tableData.some((row) => row.key !== record.key && rowTakesFunctionDesign(row));
          return (
            <Select
              allowClear
              placeholder="请选择"
              style={{ width: "100%" }}
              value={selected}
              disabled={locked}
              options={[
                { value: "接口设计", label: "接口设计" },
                { value: "功能设计", label: "功能设计", disabled: functionDesignTaken },
              ]}
              onChange={(value) => {
                if (!handleCellEdit(record.key, colIndex, value || "")) return;
              }}
            />
          );
        }
        return isRcmAssistRow(record, colIndex) ? (
          <div className="editable-table-rcm-cell">
            <Select
              mode="multiple"
              allowClear
              showSearch
              optionFilterProp="label"
              filterOption={(input, option) => {
                const query = String(input || "").trim().toLowerCase();
                if (!query) return true;
                const code = String(option?.label || "").toLowerCase();
                const desc = String((option as { description?: string })?.description || "").toLowerCase();
                return code.includes(query) || desc.includes(query);
              }}
              placeholder={ts("srs_doc.select_rcm_code") || "选择RCM"}
              options={rcmOptions}
              popupClassName="srs-rcm-select-dropdown srs-rcm-table-dropdown"
              popupMatchSelectWidth={false}
              dropdownStyle={{ minWidth: 520, maxWidth: 720 }}
              optionRender={(opt) => {
                const code = String(opt.data?.label || "");
                const desc = String(opt.data?.description || "").trim();
                return (
                  <div className="srs-rcm-option">
                    <span className="srs-rcm-option-code">{code}</span>
                    {desc ? <span className="srs-rcm-option-desc">{desc}</span> : null}
                  </div>
                );
              }}
              value={getSelectedRcmIdsByText(text ?? "")}
              onChange={(vals) => {
                const nextText = mergeRcmContent(text ?? "", (vals || []) as number[]);
                handleCellEdit(record.key, colIndex, nextText);
              }}
              disabled={locked || !rcmOptions.length}
              style={{ width: "100%" }}
            />
            <Input.TextArea
              value={text ?? ''}
              onChange={(e) => handleCellEdit(record.key, colIndex, e.target.value)}
              placeholder={ts('srs_doc.please_input_content')}
              autoSize={{ minRows: 1, maxRows: 8 }}
              style={{ resize: 'none' }}
              disabled={locked}
            />
          </div>
        ) : (
          <Input.TextArea
            value={text ?? ''}
            onChange={(e) => handleCellEdit(record.key, colIndex, e.target.value)}
            placeholder={ts('srs_doc.please_input_content')}
            autoSize={{ minRows: 1, maxRows: 6 }}
            style={{ resize: 'none' }}
            disabled={locked}
          />
        );
      },
    }));
    return [
      ...editableColumns,
      {
        title: "操作",
        key: "operation",
        width: 128,
        className: "editable-table-op-col",
        render: (_: unknown, record: TableRowData) => (
          <Space size={4} className="editable-table-row-actions">
            <Button
              type="text"
              size="small"
              icon={<PlusOutlined />}
              onClick={() => handleAddRowAfter(record.key)}
            />
            {isReqTableWithCode && (
              <Button
                type="text"
                size="small"
                icon={<CopyOutlined />}
                disabled={isLockedRow(record)}
                onClick={() => handleCopyRowAfter(record.key)}
              />
            )}
            <Button
              type="text"
              size="small"
              danger
              icon={<DeleteOutlined />}
              disabled={tableData.length <= 1 || isLockedRow(record)}
              onClick={() => handleDeleteRow(record.key)}
            />
          </Space>
        ),
      },
    ];
  };

  // 5. 处理单元格编辑：更新对应位置的表格数据
  const columnIndexBy = (match: (name: string) => boolean) => customHeaders.findIndex((header) => {
    const name = String(header?.name || "").replace(/\s+/g, "");
    return match(name);
  });

  const rowTakesFunctionDesign = (row: TableRowData) => {
    const moduleIndex = columnIndexBy((name) => name.includes("需求模块") || (name.includes("模块") && !name.includes("设计")));
    const roleIndex = columnIndexBy((name) => name.includes("设计类型"));
    const moduleName = moduleIndex >= 0 ? String(row[`col_${moduleIndex}`] || "").replace(/\s+/g, "") : "";
    if (moduleName === "图像显示") return true;
    const role = roleIndex >= 0 ? String(row[`col_${roleIndex}`] || "").replace(/\s+/g, "") : "";
    return role === "功能设计";
  };

  const handleCellEdit = (rowKey: number, colIndex: number, value: string) => {
    // 深拷贝原有表格数据，避免直接修改状态（React 状态不可变）
    const newTableData = [...tableData];
    // 找到对应行（通过 rowKey 匹配）
    const targetRow = newTableData.find(item => item.key === rowKey);
    if (targetRow) {
      const headerName = String(customHeaders[colIndex]?.name || "").replace(/\s+/g, "");
      const editingModule = headerName.includes("需求模块") || (headerName.includes("模块") && !headerName.includes("设计"));
      const nextModuleName = String(value || "").replace(/\s+/g, "");
      const otherTakesFunction = newTableData.some((row) => row.key !== rowKey && rowTakesFunctionDesign(row));
      if (headerName.includes("设计类型") && String(value || "").replace(/\s+/g, "") === "功能设计" && otherTakesFunction) {
        const imageDisplayExists = newTableData.some((row) => {
          if (row.key === rowKey) return false;
          const moduleIndex = columnIndexBy((name) => name.includes("需求模块") || (name.includes("模块") && !name.includes("设计")));
          return moduleIndex >= 0 && String(row[`col_${moduleIndex}`] || "").replace(/\s+/g, "") === "图像显示";
        });
        message.warning(imageDisplayExists ? "已有图像显示，不能再选择功能设计" : "已有模块选择了功能设计，不能再次选择");
        return false;
      }
      if (editingModule && nextModuleName === "图像显示" && otherTakesFunction) {
        message.warning("功能设计只能有一个模块");
        return false;
      }
      // 更新对应列的字段值
      targetRow[`col_${colIndex}`] = value;
      if (editingModule) {
        const roleIndex = customHeaders.findIndex((header) => String(header?.name || "").replace(/\s+/g, "").includes("设计类型"));
        const presetEnglish = PRESET_ENGLISH_DESIGN_ROLE[String(value || "").trim()];
        if (roleIndex >= 0 && presetEnglish) {
          targetRow[`col_${roleIndex}`] = presetEnglish;
        } else if (roleIndex >= 0 && AUTO_ENGLISH_DESIGN_ROLES.has(String(targetRow[`col_${roleIndex}`] || "").trim())) {
          targetRow[`col_${roleIndex}`] = "";
        }
      }
      // 重新设置表格数据状态，触发组件重渲染
      tableDataRef.current = newTableData;
      setTableData(newTableData);
      if (submitError) setSubmitError("");
      return true;
    }
    return false;
  };

  const createEmptyRow = (): TableRowData => {
    const rowData: TableRowData = {
      key: Date.now() + Math.floor(Math.random() * 1000),
      __rowMeta: { req_detail_key: `reqd_${uuidv4()}` },
    };
    for (let colIndex = 0; colIndex < colCount; colIndex++) {
      rowData[`col_${colIndex}`] = '';
    }
    return rowData;
  };

  const syncRowCount = (nextData: TableRowData[]) => {
    tableDataRef.current = nextData;
    setTableData(nextData);
    setRowCount(nextData.length);
    form.setFieldsValue({ rowCount: nextData.length });
  };

  const handleAddRowAfter = (rowKey: number) => {
    const currentIndex = tableData.findIndex((item) => item.key === rowKey);
    const insertIndex = currentIndex >= 0 ? currentIndex + 1 : tableData.length;
    const nextData = [...tableData];
    nextData.splice(insertIndex, 0, createEmptyRow());
    syncRowCount(nextData);
  };

  // 复制整行：列内容原样复制（含需求编号），插在源行下方。
  // 行 key、明细 req_detail_key 重新生成，并清掉源行的 req_id，避免副本在保存时被当成源行的更新。
  const handleCopyRowAfter = (rowKey: number) => {
    const currentIndex = tableData.findIndex((item) => item.key === rowKey);
    if (currentIndex < 0) return;
    const source = tableData[currentIndex];
    const copiedRow: TableRowData = {
      key: Date.now() + Math.floor(Math.random() * 1000),
      __rowMeta: { ...(source.__rowMeta || {}) },
    };
    delete copiedRow.__rowMeta.req_id;
    if (copiedRow.__rowMeta.req_detail_key) {
      copiedRow.__rowMeta.req_detail_key = `reqd_${uuidv4()}`;
    }
    for (let colIndex = 0; colIndex < colCount; colIndex++) {
      copiedRow[`col_${colIndex}`] = source[`col_${colIndex}`] ?? '';
    }
    const nextData = [...tableData];
    nextData.splice(currentIndex + 1, 0, copiedRow);
    syncRowCount(nextData);
  };

  const handleDeleteRow = (rowKey: number) => {
    if (tableData.length <= 1) {
      message.warning("至少保留一行");
      return;
    }
    syncRowCount(tableData.filter((item) => item.key !== rowKey));
  };

  // 6. 重置表格：清空所有状态和表单
  // const resetTable = () => {
  //   form.resetFields();
  //   setRowCount(0);
  //   setColCount(0);
  //   setHeaderInput('');
  //   setTableData([]);
  //   setCustomHeaders([]);
  //   message.info(ts('srs_doc.table_reset'));
  // };

  // 7. 确认按钮：将表格数据转换为包含表头的结构返回
  const handleConfirm = () => {
    const latestTableData = tableDataRef.current.length ? tableDataRef.current : tableData;
    if (isFixedChangeReqTable && !String(tableName || "").trim()) {
      message.warning("请输入表名");
      return;
    }
    if (latestTableData.length === 0) {
      message.warning(ts('srs_doc.please_generate_table_first'));
      return;
    }
    const hasDesignRoleColumn = customHeaders.some((header) => String(header?.name || "").replace(/\s+/g, "").includes("设计类型"));
    if (hasDesignRoleColumn && latestTableData.filter((row) => rowTakesFunctionDesign(row)).length > 1) {
      message.warning("功能设计只能有一个模块");
      return;
    }

    // 获取最终的表头（确保每个表头都有UUID和名称）
    const headers: TableHeaderItem[] = Array.from({ length: colCount }, (_, colIndex) => {
      const existingHeader = customHeaders[colIndex];
      return existingHeader || {
        code: uuidv4(),
        name: `${ts('srs_doc.column')} ${colIndex + 1}`
      };
    });

    const moduleIndex = customHeaders.findIndex((header) => {
      const name = String(header?.name || "").replace(/\s+/g, "");
      return name.includes("需求模块") || (name.includes("模块") && !name.includes("设计"));
    });
    const roleIndex = customHeaders.findIndex((header) => String(header?.name || "").replace(/\s+/g, "").includes("设计类型"));
    // 转换为二维数组格式（表格内容）
    const data: string[][] = latestTableData.map(row => {
      return Array.from({ length: colCount }, (_, colIndex) => {
        if (colIndex === roleIndex && moduleIndex >= 0) {
          const presetEnglish = PRESET_ENGLISH_DESIGN_ROLE[String(row[`col_${moduleIndex}`] || "").trim()];
          if (presetEnglish) return presetEnglish;
          const selected = String(row[`col_${colIndex}`] || "").trim();
          return selected === "接口设计" || selected === "功能设计" ? selected : "";
        }
        return row[`col_${colIndex}`] || '';
      });
    });

    const result: TableDataWithHeaders = {
      tableName: tableName.trim(),
      type_code: tableMetaRef.current.type_code,
      tableId: tableMetaRef.current.tableId,
      headers,
      data,
      rowMeta: latestTableData.map((row) => ({ ...(row.__rowMeta || {}) })),
    };

    setSubmitError("");
    setSubmitting(true);
    Promise.resolve(onConfirm?.(result))
      .then(() => {
        // 确认后重置状态并关闭
        resetAndCancel();
      })
      .catch((error: any) => {
        setSubmitError(error?.message || '保存失败');
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  return (
    <Modal
      title={isCreateChangeReqTable
        ? (ts('srs_doc.add_change_table') || "新增变更表格")
        : (initialData ? ts('srs_doc.edit_table') : ts('srs_doc.add_table'))}
      open={open}
      onCancel={handleCancel}
      footer={tableData.length > 0 ? (
        <Space>
          <Button onClick={handleCancel} disabled={submitting}>
            {ts('cancel')}
          </Button>
          <Button type="primary" onClick={handleConfirm} loading={submitting}>
            {ts('srs_doc.save_table')}
          </Button>
        </Space>
      ) : null}
      width={isFixedChangeReqTable ? 1100 : 760}
      destroyOnClose
      className="editable-table-modal"
      styles={{
        body: {
          padding: 0,
          maxHeight: 'calc(100vh - 200px)',
          overflow: 'auto',
        },
      }}
    >
      <div className="editable-table-generator">
      {showReqTableHint && !initialData && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12, padding: '6px 12px' }}
          message={
            <div style={{ fontSize: 12, lineHeight: 1.6, color: '#595959' }}>
              <div><b>需求表格规则：</b>标准需求、其他需求各限一张，变更需求可多张。</div>
              <div>表头含「需求编号」+「功能」为需求表，名称带「变更」即变更需求表；含「需求编号」+「章节」为其他需求表。</div>
            </div>
          }
        />
      )}
      {/* 第一步：表单收集行列数 */}
      <Form
        form={form}
        layout="vertical"
        className="editable-table-config-form"
        onValuesChange={handleFormValuesChange}
      >
        <div className="editable-table-meta-row">
          <Form.Item
            name="tableName"
            label="表名"
            className="editable-table-meta-name"
            required={isFixedChangeReqTable}
            rules={isFixedChangeReqTable ? [{ required: true, message: "请输入表名" }] : undefined}
          >
            <Input placeholder="请输入表名" />
          </Form.Item>

          {!isFixedChangeReqTable && (
            <>
              <Form.Item
                name="rowCount"
                label={ts('srs_doc.row_count')}
                className="editable-table-meta-count"
                rules={[{ required: true, message: ts('srs_doc.please_input_row_count') }]}
              >
                <InputNumber
                  min={1}
                  max={50}
                />
              </Form.Item>

              <Form.Item
                name="colCount"
                label={ts('srs_doc.col_count')}
                className="editable-table-meta-count"
                rules={[{ required: true, message: ts('srs_doc.please_input_col_count') }]}
              >
                <InputNumber
                  min={1}
                  max={20}
                />
              </Form.Item>
            </>
          )}
        </div>

        {!isFixedChangeReqTable && (
          <Form.Item
            className="editable-table-header-item"
            label={ts('srs_doc.table_header')}
            extra={<span style={{ color: '#999', fontSize: '12px' }}>{ts('srs_doc.table_header_hint')}</span>}
          >
            <div className="editable-table-header-input-row">
              <Input
                value={headerInput}
                onChange={(e) => setHeaderInput(e.target.value)}
                placeholder={ts('srs_doc.table_header_placeholder')}
              />
              <Button type="primary" onClick={generateTable} disabled={submitting}>
                {ts('srs_doc.generate_table_preview')}
              </Button>
            </div>
          </Form.Item>
        )}
      </Form>

      {/* 第二步：渲染生成的可编辑表格 */}
      {tableData.length > 0 && (
        <>
        <div className="editable-table-preview">
          {!isFixedChangeReqTable && (
            <div className="editable-table-preview-title">{ts('srs_doc.table_preview')}</div>
          )}
          <div className="editable-table-preview-scroll">
            <Table
              dataSource={tableData}
              columns={buildTableColumns()}
              bordered
              pagination={false}
              tableLayout="auto"
              size="small"
            />
          </div>

          {submitError ? (
            <Alert
              type="error"
              showIcon
              closable
              message={submitError}
              style={{ marginTop: 8 }}
              onClose={() => setSubmitError("")}
            />
          ) : null}
        </div>
        </>
      )}
      </div>
    </Modal>
  );
};

export default EditableTableGenerator;