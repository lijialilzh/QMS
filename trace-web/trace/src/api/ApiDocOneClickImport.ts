import { httpGet, httpPost, C_OK as _C_OK } from "./http";

export const C_OK = _C_OK;

export const check_prereq = async (params: any) => {
    return await httpGet("/trace-api/doc_one_click_import/check_prereq", params);
};

export const preview = async (params: any) => {
    const formData = new FormData();
    formData.append("product_id", String(params.product_id || ""));
    formData.append("filenames", JSON.stringify(params.filenames || []));
    return await httpPost("/trace-api/doc_one_click_import/preview", formData);
};

export const import_files = async (params: any) => {
    const formData = new FormData();
    formData.append("product_id", String(params.product_id || ""));
    formData.append("folder_name", String(params.folder_name || ""));
    (params.files || []).forEach((file: any) => {
        formData.append("files", file);
    });
    return await httpPost("/trace-api/doc_one_click_import/import_files", formData);
};

export const list_import_records = async (params: any) => {
    return await httpGet("/trace-api/doc_one_click_import/list_import_records", params);
};

export const delete_import_record = async (params: any) => {
    const formData = new FormData();
    formData.append("id", String(params.id || ""));
    return await httpPost("/trace-api/doc_one_click_import/delete_import_record", formData);
};
