import { httpGet, httpPost, C_OK as _C_OK } from "./http";

export const C_OK = _C_OK;

export const check_prereq = async (params: any) => {
    return await httpGet("/trace-api/doc_one_click_import/check_prereq", params);
};

export const preview = async (params: any) => {
    const formData = new FormData();
    formData.append("product_id", String(params.product_id || ""));
    formData.append("filenames", JSON.stringify(params.filenames || []));
    formData.append("archive_only", params.archive_only ? "1" : "0");
    return await httpPost("/trace-api/doc_one_click_import/preview", formData);
};

export const import_files = async (params: any) => {
    const formData = new FormData();
    formData.append("product_id", String(params.product_id || ""));
    formData.append("folder_name", String(params.folder_name || ""));
    formData.append("archive_only", params.archive_only ? "1" : "0");
    if (params.record_id) formData.append("record_id", String(params.record_id));
    (params.files || []).forEach((file: any) => {
        const rel = String(file?.__qmsRel || file?.webkitRelativePath || file?.name || "").replace(/\\/g, "/");
        formData.append("files", file, rel || file.name);
    });
    return await httpPost("/trace-api/doc_one_click_import/import_files", formData);
};

export const retry_saved = async (params: any) => {
    const formData = new FormData();
    formData.append("record_id", String(params.record_id || ""));
    return await httpPost("/trace-api/doc_one_click_import/retry_saved", formData);
};

export const list_import_records = async (params: any) => {
    return await httpGet("/trace-api/doc_one_click_import/list_import_records", params);
};

export const delete_import_record = async (params: any) => {
    const formData = new FormData();
    formData.append("id", String(params.id || ""));
    return await httpPost("/trace-api/doc_one_click_import/delete_import_record", formData);
};
