/**
 * 事件存储：只追加、不可变。
 *
 * - 内存事件流 + 可选 JSONL 文件持久化；换一台机器、换一批居民数据后，
 *   从文件重放事件流即可还原全部领域事实（投影本身不持久化）。
 * - 每个事件带单调递增的全局序号 sequence，重放时校验连续性，
 *   能发现日志断裂或被外部改写。
 * - 投影通过 subscribe 订阅：订阅时先重放历史事件，再接收实时事件。
 */
export class EventStore {
  #events = [];
  #subscribers = new Set();
  #persist = null;

  constructor({ persist = null } = {}) {
    this.#persist = persist;
    if (persist) {
      for (const event of persist.load()) {
        if (event.sequence !== this.#events.length + 1) {
          throw new Error(
            `事件日志序号断裂：期望 ${this.#events.length + 1}，实际 ${event.sequence}`,
          );
        }
        this.#events.push(event);
      }
    }
  }

  get count() {
    return this.#events.length;
  }

  /** 追加一个已成型的事件，写入全局序号后返回该事件。 */
  append(event) {
    const stored = { ...event, sequence: this.#events.length + 1 };
    this.#events.push(stored);
    if (this.#persist) this.#persist.write(stored);
    for (const subscriber of this.#subscribers) subscriber(stored);
    return stored;
  }

  /** 订阅事件流：先收到全部历史事件（重放），再接收后续实时事件。 */
  subscribe(handler) {
    for (const event of this.#events) handler(event);
    this.#subscribers.add(handler);
    return () => this.#subscribers.delete(handler);
  }

  events() {
    return this.#events.map((event) => structuredClone(event));
  }
}
