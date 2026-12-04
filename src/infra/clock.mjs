/** 可注入的时钟：测试和演示用固定时钟，生产用系统时钟。 */
export class SystemClock {
  now() {
    return new Date().toISOString();
  }
}

export class FixedClock {
  #at;

  constructor(at) {
    this.#at = at;
  }

  now() {
    return this.#at;
  }

  advance(ms) {
    this.#at = new Date(Date.parse(this.#at) + ms).toISOString();
    return this.#at;
  }

  set(at) {
    this.#at = at;
  }
}
