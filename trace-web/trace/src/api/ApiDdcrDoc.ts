import { httpDelete, httpGet, httpPost, C_OK as _C_OK } from "./http";

export const C_OK = _C_OK;

export const add_ddcr_doc = async (params: any) => {
    return await httpPost("/trace-api/ddcr_doc/add_ddcr_doc", params);
};

export const duplicate_ddcr_doc = async (params: any) => {
    return await httpGet("/trace-api/ddcr_doc/duplicate_ddcr_doc", params);
};

export const update_ddcr_doc = async (params: any) => {
    return await httpPost("/trace-api/ddcr_doc/update_ddcr_doc", params);
};

export const delete_ddcr_doc = async (params: any) => {
    return await httpDelete("/trace-api/ddcr_doc/delete_ddcr_doc", params);
};

export const list_ddcr_doc = async (params: any) => {
    return await httpGet("/trace-api/ddcr_doc/list_ddcr_doc", params);
};

export const get_ddcr_doc = async (params: any) => {
    return await httpGet("/trace-api/ddcr_doc/get_ddcr_doc", params);
};

export const export_ddcr_doc = async (params: any) => {
    return await httpGet("/trace-api/ddcr_doc/export_ddcr_doc", params);
};
