import fs from "node:fs";
import path from "node:path";

/**
 * 基于 JSONL 文件的事件日志：一行一个事件，只追加。
 * 目录不存在时自动创建；文件损坏会抛出明确错误而不是吞掉历史。
 */
export class JsonlJournal {
  #file;

  constructor(filePath) {
    this.#file = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  write(event) {
    fs.appendFileSync(this.#file, `${JSON.stringify(event)}\n`);
  }

  load() {
    if (!fs.existsSync(this.#file)) return [];
    const lines = fs.readFileSync(this.#file, "utf8").split("\n").filter((line) => line.trim());
    return lines.map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(`事件日志第 ${index + 1} 行无法解析：${error.message}`);
      }
    });
  }
}
