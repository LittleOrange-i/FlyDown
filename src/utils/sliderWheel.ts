/**
 * 数值滑块的鼠标滚轮调节。
 *
 * naive-ui 的 n-slider 默认只支持鼠标拖动与方向键，滚轮事件会直接穿透给页面滚动，
 * 调数值时必须一直按住拖。这里给滑块包一层容器：点击/聚焦（激活）之后接管 wheel，
 * 上滚 +1、下滚 -1，并按 min/max/step 夹紧；未激活时完全不拦截，页面照常滚动。
 */
import { ref } from 'vue'
import type { Ref } from 'vue'

export interface SliderWheelOptions {
  /** 受控数值 */
  value: Ref<number>
  /** 最小值 */
  min: number
  /** 最大值（用函数传入，便于跟随设置动态变化） */
  max: () => number
  /** 步长，默认 1 */
  step?: number
}

export function useSliderWheel(opts: SliderWheelOptions) {
  const step = opts.step ?? 1
  /** 是否处于激活态（滑块被点击/聚焦） */
  const active = ref(false)

  function activate() {
    active.value = true
  }

  /** 焦点离开滑块后取消激活，避免滚轮一直被拦截导致页面无法滚动 */
  function deactivate(e: FocusEvent) {
    const el = e.currentTarget as HTMLElement | null
    if (el?.contains((e.relatedTarget as Node | null) ?? null)) return
    active.value = false
  }

  function onWheel(e: WheelEvent) {
    if (!active.value) return
    const delta = e.deltaY || e.deltaX
    if (!delta) return
    e.preventDefault()
    const min = opts.min
    const max = opts.max()
    // 对齐到 min + n * step，避免边界处出现取不到 max 的情况
    let next = opts.value.value + (delta < 0 ? step : -step)
    next = min + Math.round((next - min) / step) * step
    next = Math.min(max, Math.max(min, next))
    if (next !== opts.value.value) opts.value.value = next
  }

  return { active, activate, deactivate, onWheel }
}
