<script setup lang="ts">
/** 全局速度迷你曲线图（纯 SVG，无依赖） */
import { computed } from 'vue'

const props = withDefaults(defineProps<{ samples: number[]; width?: number; height?: number }>(), {
  width: 120,
  height: 26
})

const maxVal = 4 * 1024 * 1024 // 自适应上限

const path = computed(() => {
  const s = props.samples
  const w = props.width
  const h = props.height
  if (!s.length) return { line: '', area: '' }
  const max = Math.max(...s, maxVal / 16)
  const n = s.length
  const step = n > 1 ? w / (n - 1) : w
  const pts = s.map((v, i) => {
    const x = i * step
    const y = h - 2 - (Math.min(v, max) / max) * (h - 4)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const line = `M${pts.join('L')}`
  const area = `${line}L${w},${h}L0,${h}Z`
  return { line, area }
})

const gid = `sg-${Math.random().toString(36).slice(2, 8)}`
</script>

<template>
  <svg :width="width" :height="height" class="sparkline">
    <defs>
      <linearGradient :id="gid" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#4f7cff" stop-opacity="0.35" />
        <stop offset="1" stop-color="#4f7cff" stop-opacity="0" />
      </linearGradient>
      <linearGradient :id="gid + '-l'" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#4f7cff" />
        <stop offset="1" stop-color="#22d3ee" />
      </linearGradient>
    </defs>
    <path :d="path.area" :fill="`url(#${gid})`" />
    <path :d="path.line" fill="none" :stroke="`url(#${gid}-l)`" stroke-width="1.6" stroke-linejoin="round" />
  </svg>
</template>

<style scoped>
.sparkline {
  display: block;
}
</style>
