/**
 * 令牌桶限速器。
 * rate 字节数/秒；0 或 Infinity 表示不限速。
 * worker 在每次写盘前 acquire(n)，超过速率会等待。
 */
export class TokenBucket {
  private rate: number
  private tokens: number
  private lastRefill: number

  constructor(rateBytesPerSec: number = 0) {
    this.rate = rateBytesPerSec > 0 ? rateBytesPerSec : Infinity
    this.tokens = this.rate === Infinity ? Infinity : this.rate
    this.lastRefill = Date.now()
  }

  setRate(bytesPerSec: number) {
    this.rate = bytesPerSec > 0 ? bytesPerSec : Infinity
    this.tokens = this.rate === Infinity ? Infinity : Math.min(this.tokens, this.rate)
  }

  getRate(): number {
    return this.rate
  }

  private refill() {
    if (this.rate === Infinity) return
    const now = Date.now()
    const elapsed = (now - this.lastRefill) / 1000
    if (elapsed <= 0) return
    this.tokens = Math.min(this.rate, this.tokens + elapsed * this.rate)
    this.lastRefill = now
  }

  async acquire(n: number): Promise<void> {
    if (this.rate === Infinity) return
    if (n <= 0) return
    // 单个 chunk 超过整桶容量时令牌永远攒不够，会死循环卡住整个连接
    // （表现为"任务一直在跑但速度是 0/十几 K"）。这种情况直接放行。
    if (n > this.rate) {
      this.tokens = 0
      return
    }
    for (;;) {
      this.refill()
      if (this.tokens >= n) {
        this.tokens -= n
        return
      }
      const deficit = n - this.tokens
      const waitMs = Math.min(200, Math.max(5, (deficit / this.rate) * 1000))
      await new Promise((r) => setTimeout(r, waitMs))
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
