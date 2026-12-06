/** 总线唯一时间源：Unix 秒。测试注入假钟，语义判断不依赖真实定时器（DDD 04 §6.1）。 */
export interface Clock {
  now(): number;
}

export function systemClock(): Clock {
  return { now: () => Math.floor(Date.now() / 1000) };
}

export class FakeClock implements Clock {
  #seconds: number;

  constructor(start = 1_000_000) {
    this.#seconds = start;
  }

  now(): number {
    return this.#seconds;
  }

  advance(seconds: number): void {
    this.#seconds += seconds;
  }
}
