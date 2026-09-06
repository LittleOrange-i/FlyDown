/** 速度计：字节累计 + 指数平滑采样 */
export class Speedometer {
  private accBytes = 0
  private lastSample = 0
  private _speed = 0
  /** 有效采样次数：用于判断速度数据是否已"预热"，避免刚起步时按瞬时小速度算出离谱的剩余时间 */
  samples = 0

  add(n: number) {
    this.accBytes += n
  }

  /** 返回采样得到的速度 bytes/s（EWMA 平滑），并重置累计窗口 */
  sample(): number {
    const now = Date.now()
    if (!this.lastSample) {
      this.lastSample = now
      return this._speed
    }
    const elapsed = (now - this.lastSample) / 1000
    if (elapsed < 0.2) return this._speed
    const instant = this.accBytes / elapsed
    this.accBytes = 0
    this.lastSample = now
    this._speed = this._speed === 0 ? instant : instant * 0.4 + this._speed * 0.6
    // 低速防抖
    if (instant === 0) this._speed *= 0.5
    this.samples++
    return this._speed
  }

  /** 归零：任务暂停/完成/失败/取消后调用，避免残存速度继续显示在界面上 */
  reset() {
    this.accBytes = 0
    this.lastSample = 0
    this._speed = 0
    this.samples = 0
  }

  get value(): number {
    return this._speed
  }
}

/** 环形缓冲，用于全局速度曲线 */
export class RingBuffer {
  private buf: number[]
  private pos = 0
  private filled = 0

  constructor(readonly size: number) {
    this.buf = new Array(size).fill(0)
  }

  push(v: number) {
    this.buf[this.pos] = v
    this.pos = (this.pos + 1) % this.size
    this.filled = Math.min(this.filled + 1, this.size)
  }

  toArray(): number[] {
    // 按时间顺序输出
    if (this.filled < this.size) return this.buf.slice(0, this.filled)
    return [...this.buf.slice(this.pos), ...this.buf.slice(0, this.pos)]
  }
}
