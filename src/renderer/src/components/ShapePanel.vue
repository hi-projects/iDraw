<script setup lang="ts">
/**
 * 从画布左侧滑出的「插入」面板。
 *
 * 工具栏上的插入图标负责开合;面板里按「文本 / 基本形状 / 其它」分组展示所有
 * 可用形状。点击某个形状后设置 pendingShape 并收起面板,接下来在画布上拖画。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { X } from 'lucide-vue-next'
import { DEFAULT_SIZE, NODE_DEFAULTS, type CanvasNode, type ShapeKind } from '../../../engine/model'
import type { CanvasRuntime } from '../../../engine/runtime'
import { shapeParts } from '../../../engine/shapes'
import { SHAPE_GROUPS } from '../../../editor/shapeCatalog'
import ShapePreview from '../../../editor/ShapePreview.vue'

const props = defineProps<{ runtime: CanvasRuntime }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const panelEl = ref<HTMLElement | null>(null)
/** 正在从面板把形状拖进画布 */
const dragging = ref(false)
/** 拖动中的指针位置与形状:用顶层浮层画预览,不会被插入面板挡住 */
const dragPos = ref<{ x: number; y: number } | null>(null)
const dragKind = ref<ShapeKind | null>(null)

function insideCanvas(clientX: number, clientY: number): boolean {
  const surface = panelEl.value
    ?.closest('.canvas-pane')
    ?.querySelector('.canvas-surface')
    ?.getBoundingClientRect()
  if (!surface) return false
  return (
    clientX >= surface.left &&
    clientX <= surface.right &&
    clientY >= surface.top &&
    clientY <= surface.bottom
  )
}

function escapeAttr(value: string | number): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
}

const ghost = computed(() => {
  const kind = dragKind.value
  const pos = dragPos.value
  if (!kind || !pos) return null
  const size = DEFAULT_SIZE[kind]
  const scale = props.runtime.ui.scale
  const w = size.w * scale
  const h = size.h * scale
  const node: CanvasNode = {
    id: '__insert_preview__',
    shape: kind,
    x: 0,
    y: 0,
    w: size.w,
    h: size.h,
    text: '',
    style: { ...NODE_DEFAULTS, fill: 'none', stroke: 'currentColor' }
  }
  const parts = shapeParts(node)
  const inner =
    parts.length > 0
      ? parts
          .map(part => {
            const attrs = Object.entries(part.attrs)
              .map(([key, value]) => `${key}="${escapeAttr(value)}"`)
              .join(' ')
            return `<${part.tag} ${attrs} />`
          })
          .join('')
      : `<rect x="0" y="0" width="${size.w}" height="${size.h}" rx="6" />`
  return {
    left: pos.x - w / 2,
    top: pos.y - h / 2,
    width: w,
    height: h,
    svg: `<svg class="canvas-create-preview-shape" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size.w} ${size.h}">${inner}</svg>`
  }
})

function clearGhost(): void {
  dragPos.value = null
  dragKind.value = null
}
let drag: {
  kind: ShapeKind
  pointerId: number
  startX: number
  startY: number
  active: boolean
} | null = null
let suppressClick = false

function choose(kind: ShapeKind): void {
  // 刚拖拽过(松手又落回面板)时不要再当成点击去选形状
  if (suppressClick) {
    suppressClick = false
    return
  }
  props.runtime.setPendingShape(kind)
  props.runtime.focus()
  emit('close')
}

function overPanel(event: PointerEvent): boolean {
  const rect = panelEl.value?.getBoundingClientRect()
  if (!rect) return false
  return (
    event.clientX >= rect.left &&
    event.clientX <= rect.right &&
    event.clientY >= rect.top &&
    event.clientY <= rect.bottom
  )
}

function onPointerDown(event: PointerEvent, kind: ShapeKind): void {
  if (event.button !== 0) return
  drag = {
    kind,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    active: false
  }
  // 合成事件/没有活动指针时捕获会抛错,捕获只是锦上添花
  try {
    ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
  } catch {
    /* 忽略 */
  }
}

function onPointerMove(event: PointerEvent): void {
  const state = drag
  if (!state || event.pointerId !== state.pointerId) return
  if (!state.active) {
    if (Math.hypot(event.clientX - state.startX, event.clientY - state.startY) < 4) return
    state.active = true
    dragging.value = true
    dragKind.value = state.kind
    props.runtime.clearInsertPreview()
  }
  // 预览浮层画在面板之上;离开画布区域(含回到面板上)时隐藏
  if (!overPanel(event) && insideCanvas(event.clientX, event.clientY)) {
    dragPos.value = { x: event.clientX, y: event.clientY }
  } else {
    dragPos.value = null
  }
}

function finishDrag(event: PointerEvent, cancelled: boolean): void {
  const state = drag
  if (!state || event.pointerId !== state.pointerId) return
  drag = null
  dragging.value = false
  clearGhost()
  try {
    ;(event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId)
  } catch {
    /* 忽略 */
  }
  if (!state.active) return
  suppressClick = true
  props.runtime.clearInsertPreview()
  if (cancelled || overPanel(event)) return
  if (props.runtime.insertShapeAt(state.kind, event.clientX, event.clientY)) emit('close')
}

function onPointerUp(event: PointerEvent): void {
  finishDrag(event, false)
}

function onPointerCancel(event: PointerEvent): void {
  finishDrag(event, true)
}

function cancelDrag(): void {
  if (!drag) return
  drag = null
  dragging.value = false
  clearGhost()
  props.runtime.clearInsertPreview()
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') emit('close')
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('blur', cancelDrag)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('blur', cancelDrag)
  cancelDrag()
})
</script>

<template>
  <div class="shape-panel-layer" :class="{ 'is-dragging': dragging }">
    <div class="shape-panel-mask" @click="emit('close')" />

    <aside ref="panelEl" class="shape-panel" aria-label="插入">
      <header class="shape-panel-head">
        <span>插入</span>
        <button
          class="shape-panel-close"
          type="button"
          data-tooltip="关闭"
          aria-label="关闭"
          @click="emit('close')"
        >
          <X :size="14" />
        </button>
      </header>

      <div class="shape-panel-body">
        <section v-for="group in SHAPE_GROUPS" :key="group.title" class="shape-group">
          <div class="shape-group-title">{{ group.title }}</div>
          <div class="shape-grid">
            <button
              v-for="item in group.items"
              :key="item.kind"
              class="shape-item"
              :class="{ active: runtime.ui.pendingShape === item.kind }"
              type="button"
              @click="choose(item.kind)"
              @pointerdown="onPointerDown($event, item.kind)"
              @pointermove="onPointerMove"
              @pointerup="onPointerUp"
              @pointercancel="onPointerCancel"
            >
              <ShapePreview :shape="item.kind" />
              <span>{{ item.label }}</span>
            </button>
          </div>
        </section>
      </div>
    </aside>

    <div
      v-if="ghost"
      class="shape-drag-ghost"
      :style="{
        left: `${ghost.left}px`,
        top: `${ghost.top}px`,
        width: `${ghost.width}px`,
        height: `${ghost.height}px`
      }"
      aria-hidden="true"
      v-html="ghost.svg"
    />
  </div>
</template>
