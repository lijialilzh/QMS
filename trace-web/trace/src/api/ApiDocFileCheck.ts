import { httpGet, C_OK as _C_OK } from "./http";

export const C_OK = _C_OK;

export const check = async (params: any) => {
    return await httpGet("/trace-api/doc_file_check/check", params);
};
