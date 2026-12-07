/**
 * LinCode - 结构化错误类型与错误码 (LinCodeError)
 *
 * 为运行时与插件提供机器可读的错误码与标准 Error.cause 链，
 * 避免调用方通过匹配中文/英文报错文案正则来判断故障类型。
 */

export type LinCodeErrorCode =
  | "TIMEOUT"
  | "ABORTED"
  | "POLICY_DENIED"
  | "VALIDATION_ERROR"
  | "SERVICE_UNAVAILABLE"
  | "SCOPE_CLOSED"
  | "RUNTIME_REENTRANCY"
  | "EVENT_NAMESPACE_RESERVED"
  | "SECURITY_VIOLATION"
  | "PLUGIN_LOAD_ERROR"
  | "UNKNOWN";

export class LinCodeError extends Error {
  readonly code: LinCodeErrorCode;

  constructor(code: LinCodeErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LinCodeError";
    this.code = code;
  }
}

export function isLinCodeError(
  err: unknown,
  code?: LinCodeErrorCode
): err is LinCodeError {
  if (!(err instanceof LinCodeError)) {
    return false;
  }
  return code === undefined || err.code === code;
}
