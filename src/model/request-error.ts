/** 只向交接记录暴露固定分类和标准请求标识，错误正文可能回显提示词或凭证。 */
export class ModelRequestError extends Error {
  readonly summary: string;
  readonly streamRejected: boolean;
  readonly emptyResponse: boolean;

  constructor(status: number, message: string, detail = "", requestId?: string) {
    const kind = status !== 400 ? "" :
      /data_?inspection_?failed|inappropriate content|content_filter/i.test(detail) ? "内容审核未通过" :
      /context[_ -]length|maximum context|too many tokens|prompt is too long|range of input length|input length .*exceed/i.test(detail) ? "上下文超出限制" :
      /reasoning_content/i.test(detail) ? "推理历史格式不符合要求" :
      /tool_calls?|tool_call_id/i.test(detail) ? "工具调用记录不符合要求" :
      /stream_options|stream(?:ing)? (?:is )?not supported/i.test(detail) ? "流式参数不受支持" :
      /invalid_?parameter|invalid_request_error/i.test(detail) ? "请求参数不符合要求" : "";
    const id = requestId && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(requestId) ? requestId : "";
    const suffix = (kind ? "，" + kind : "") + (id ? "，请求编号 " + id : "");
    super(message + suffix);
    this.summary = "模型请求失败 (HTTP " + status + ")" + suffix;
    this.streamRejected = kind === "流式参数不受支持";
    this.emptyResponse = status === 400 && !detail;
  }
}
