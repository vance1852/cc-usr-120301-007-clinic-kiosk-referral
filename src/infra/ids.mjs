/**
 * 标识生成：
 * - createIdGenerator：按前缀各自递增的有序标识，测试和演示可复现；
 * - createRandomIdGenerator：随机标识，用于生产。
 * 服务统一以 ids("<前缀>") 形式调用。
 */
export function createIdGenerator() {
  const counters = new Map();
  return (prefix = "id") => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}-${next.toString().padStart(4, "0")}`;
  };
}

export function createRandomIdGenerator() {
  return (prefix = "id") =>
    `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
