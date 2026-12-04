/**
 * 领域错误：所有业务规则冲突都抛出 DomainError，
 * 入口层据此返回结构化拒绝信息，而不是让流程静默成功。
 */
export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export function requireCondition(condition, code, message, details = {}) {
  if (!condition) throw new DomainError(code, message, details);
}

export function isDomainError(value) {
  return value instanceof DomainError;
}
