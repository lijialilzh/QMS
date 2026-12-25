import { httpDelete, httpGet, httpPost, C_OK as _C_OK } from "./http";

export const C_OK = _C_OK;

export const add_ddil_doc = async (params: any) => {
    return await httpPost("/trace-api/ddil_doc/add_ddil_doc", params);
};

export const duplicate_ddil_doc = async (params: any) => {
    return await httpGet("/trace-api/ddil_doc/duplicate_ddil_doc", params);
};

export const update_ddil_doc = async (params: any) => {
    return await httpPost("/trace-api/ddil_doc/update_ddil_doc", params);
};

export const delete_ddil_doc = async (params: any) => {
    return await httpDelete("/trace-api/ddil_doc/delete_ddil_doc", params);
};

export const list_ddil_doc = async (params: any) => {
    return await httpGet("/trace-api/ddil_doc/list_ddil_doc", params);
};

export const get_ddil_doc = async (params: any) => {
    return await httpGet("/trace-api/ddil_doc/get_ddil_doc", params);
};

export const export_ddil_doc = async (params: any) => {
    return await httpGet("/trace-api/ddil_doc/export_ddil_doc", params);
};
