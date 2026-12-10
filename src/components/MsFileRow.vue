<script setup lang="ts">
/** 魔搭文件树行组件（自递归渲染目录/文件；SFC 文件名即组件名，可模板内自引用） */
import { computed } from 'vue'
import { NCheckbox } from 'naive-ui'
import FdIcon from './FdIcon.vue'
import { formatBytes } from '../utils/format'
import type { CheckState } from '../types/ui'
import type { MsFileNode } from '../../electron/shared/types'

function formatSize(n: number): string {
  return formatBytes(n)
}

const props = defineProps<{
  node: MsFileNode
  depth: number
  /** 已展开的目录路径集合 */
  expanded: Set<string>
  /** 各节点勾选状态 */
  states: Map<string, CheckState>
}>()

const emit = defineEmits<{
  (e: 'toggle-check', node: MsFileNode, checked: boolean): void
  (e: 'toggle-expand', path: string): void
}>()

const isDir = computed(() => props.node.type === 'dir')
const isOpen = computed(() => props.expanded.has(props.node.path))
const state = computed<CheckState>(() => props.states.get(props.node.path) ?? 'off')

function onCheck(checked: boolean) {
  emit('toggle-check', props.node, checked)
}

/** 点击文件名等同于点击复选框（部分选中时视为全选） */
function onNameClick() {
  emit('toggle-check', props.node, state.value !== 'on')
}
</script>

<template>
  <div class="ms-row" :style="{ paddingLeft: depth * 18 + 6 + 'px' }">
    <!-- 展开/收起箭头 -->
    <span class="arrow" :class="{ open: isOpen, hidden: !isDir }" @click="isDir && emit('toggle-expand', node.path)">
      <FdIcon d="M9 6l6 6-6 6" :size="14" />
    </span>
    <n-checkbox
      size="small"
      :checked="state === 'on'"
      :indeterminate="state === 'part'"
      @update:checked="onCheck"
    />
    <FdIcon :d="isDir ? 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6z' : 'M7 3h7l5 5v13H7V3z|m14 3v5h5'" :size="15" />
    <span class="name" :title="node.path" @click="onNameClick">{{ node.name }}</span>
    <span v-if="!isDir" class="size">{{ node.size > 0 ? formatSize(node.size) : '' }}</span>
  </div>
  <template v-if="isDir && isOpen">
    <MsFileRow
      v-for="child in node.children"
      :key="child.path"
      :node="child"
      :depth="depth + 1"
      :expanded="expanded"
      :states="states"
      @toggle-check="(n, c) => emit('toggle-check', n, c)"
      @toggle-expand="(p) => emit('toggle-expand', p)"
    />
  </template>
</template>

<style scoped>
.ms-row {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 30px;
  border-radius: 6px;
  padding-right: 8px;
  font-size: 13px;
}
.ms-row:hover {
  background: var(--fd-hover);
}
.arrow {
  display: inline-flex;
  cursor: pointer;
  color: var(--fd-text-3);
  transition: transform 0.15s ease;
  flex-shrink: 0;
}
.arrow.open {
  transform: rotate(90deg);
}
.arrow.hidden {
  visibility: hidden;
  cursor: default;
}
.name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--fd-text);
  cursor: pointer;
  user-select: none;
}
.size {
  font-size: 12px;
  color: var(--fd-text-3);
  flex-shrink: 0;
}
</style>
