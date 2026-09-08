/** 速度计：字节累计 + 指数平滑采样 */
export class Speedometer {
  private accBytes = 0
  private lastSample = 0
  private _speed = 0
  /** 有效采样次数：用于判断速度数据是否已"预热"，避免刚起步时按瞬时小速度算出离谱的剩余时间 */
  samples = 0
  /** 第一次真正采到非零流量的时间 / 次数：估算剩余时间的最低门槛 */
  private firstDataAt = 0
  private dataSamples = 0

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
    if (instant === 0) {
      // 低速防抖
      this._speed *= 0.5
    } else {
      if (!this.firstDataAt) this.firstDataAt = now
      this.dataSamples++
      this._speed = this._speed === 0 ? instant : instant * 0.4 + this._speed * 0.6
    }
    this.samples++
    return this._speed
  }

  /**
   * 速度是否已"真实"到可以用它估算剩余时间：
   * 必须连续采到若干次非零流量且已跑了一阵。启动预热期（只有零星几字节/瞬时抖动）
   * 不满足该条件，此时按 (剩余/速度) 估算会得出几万小时的离谱值。
   */
  usable(): boolean {
    return this.dataSamples >= 3 && this.firstDataAt > 0 && Date.now() - this.firstDataAt >= 2000
  }

  /** 归零：任务暂停/完成/失败/取消后调用，避免残存速度继续显示在界面上 */
  reset() {
    this.accBytes = 0
    this.lastSample = 0
    this._speed = 0
    this.samples = 0
    this.firstDataAt = 0
    this.dataSamples = 0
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
