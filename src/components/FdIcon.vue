<script setup lang="ts">
/** 简洁线条图标：'d' 支持用 | 分隔多段 path */
withDefaults(defineProps<{ d: string; size?: number }>(), { size: 17 })
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path v-for="(p, i) in d.split('|')" :key="i" :d="p" />
  </svg>
</template>
