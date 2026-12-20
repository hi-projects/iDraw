/**
 * 画布指针 / 键盘状态机。
 *
 * 一次拖拽从 pointerdown 开始、pointerup 结束,期间**不重建场景**:只更新被
 * 影响的节点坐标与相关边的路径(runtime.renderFast),松手时提交一次历史。
 * 所有坐标在进入本模块时已经是世界坐标,缩放只出现在屏幕距离的换算上。
 */
import {
  type CanvasDoc,
  type CanvasEdge,
  type CanvasNode,
  type CanvasTool,
  type ShapeKind,
  DEFAULT_SIZE,
  GRID_SIZE,
  cloneNode,
  cloneEdge,
  edgesOf,
  newEdgeStyle,
  newId
} from './model'
import {
  type Point,
  type Rect,
  anchorPoint,
  closestPointOnNode,
  edgeGeometry,
  edgeLabelPoint,
  edgeLabelPos,
  hitEdge,
  hitNode,
  nearestFractionOnEdge,
  pointRatio,
  previewGeometry,
  sideOfPoint,
  sideToward,
  snapToGrid
} from './geometry'
import { type Patch, nodeDiffPatches } from './history'
import type { CanvasRenderer, Guide, Viewport } from './render'

export type Side = 'n' | 'e' | 's' | 'w'

export interface CanvasTextTarget {
  kind: 'node' | 'edge'
  id: string
}

export interface InteractionHost {
  readonly element: HTMLElement
  readonly renderer: CanvasRenderer
  readonly doc: CanvasDoc
  readonly viewport: Viewport
  readonly selected: ReadonlySet<string>
  readonly readOnly: boolean
  readonly tool: CanvasTool
  readonly pendingShape: ShapeKind | null
  snapEnabled(): boolean
  setViewport(viewport: Viewport): void
  setSelection(ids: Iterable<string>, mode?: 'replace' | 'add' | 'toggle'): void
  setTool(tool: CanvasTool): void
  setPendingShape(shape: ShapeKind | null): void
  setCursor(cursor: string): void
  renderAll(): void
  renderFast(nodeIds: ReadonlySet<string>, edgeIds: ReadonlySet<string>): void
  renderOverlay(): void
  setGuides(guides: Guide[]): void
  setCreateRect(rect: Rect | null, shape?: ShapeKind | null): void
  setMarquee(rect: Rect | null): void
  setPreview(path: string | null, anchorNode: CanvasNode | null): void
  /** 记录一次已作用到场景上的修改(不再重复应用 redo) */
  commitApplied(undo: Patch[], redo: Patch[]): void
  /** 把新节点加进场景(不记历史),返回节点 */
  addNode(shape: ShapeKind, rect: Rect, text?: string): CanvasNode
  beginTextEdit(target: CanvasTextTarget): void
  deleteSelection(): void
  copySelection(data: DataTransfer | null): void
  cutSelection(data: DataTransfer | null): void
  pasteText(text: string, at: Point): void
  duplicateSelection(): void
  undo(): void
  redo(): void
  selectAll(): void
  focus(): void
  setHoverEdge(id: string | null): void
}

/** 拖拽中状态;`none` 只是为了让 switch 穷尽 */
type Drag =
  | null
  | {
      kind: 'pan'
      clientX: number
      clientY: number
      viewport: Viewport
    }
  | {
      kind: 'move'
      start: Point
      before: CanvasNode[]
      orig: Map<string, { x: number; y: number }>
      primary: string
      edgeIds: Set<string>
      /** 两端都在选区内的带折点连线:整组移动时折点随组平移 */
      waypointEdges: Map<string, CanvasEdge>
      moved: boolean
    }
  | {
      kind: 'resize'
      handle: string
      start: Point
      before: CanvasNode
      edgeIds: Set<string>
      moved: boolean
    }
  | {
      kind: 'marquee'
      start: Point
      current: Point
      base: string[]
      additive: boolean
    }
  | {
      kind: 'connect'
      from: Point
      fromNode: CanvasNode | null
      fromSide: Side
      /** 起点吸附到的锚点侧;null = 从形状上的任意落点起线 */
      fromAnchor: Side | null
      target: CanvasNode | null
      targetSide: Side
      startWorld: Point
    }
  | {
      kind: 'create'
      start: Point
      current: Point
      moved: boolean
    }
  | {
      /** 拖动已选中连线的一端 */
      kind: 'edge-end'
      edgeId: string
      end: 'from' | 'to'
      before: CanvasEdge
      moved: boolean
    }
  | {
      /** 拖动已选中连线的标签,沿路径滑动 */
      kind: 'edge-label'
      edgeId: string
      before: CanvasEdge
      start: Point
      moved: boolean
    }
  | {
      /** 拖动连线的折点(曲线贝塞尔控制点) */
      kind: 'edge-waypoint'
      edgeId: string
      index: number
      before: CanvasEdge
      moved: boolean
    }
  | {
      /** 直接拖动折线(正交/直线)的某一节线段 */
      kind: 'edge-segment'
      edgeId: string
      index: number
      axis: 'h' | 'v'
      before: CanvasEdge
      points: Point[]
      start: Point
      moved: boolean
    }

const HANDLES: Array<[string, number, number]> = [
  ['nw', 0, 0],
  ['n', 0.5, 0],
  ['ne', 1, 0],
  ['e', 1, 0.5],
  ['se', 1, 1],
  ['s', 0.5, 1],
  ['sw', 0, 1],
  ['w', 0, 0.5]
]

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function normalizeRect(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(b.x - a.x),
    h: Math.abs(b.y - a.y)
  }
}

function edgeEndsInGroup(edge: CanvasEdge, nodeIds: ReadonlySet<string>): boolean {
  return (
    edge.from.node !== null &&
    edge.to.node !== null &&
    nodeIds.has(edge.from.node) &&
    nodeIds.has(edge.to.node)
  )
}

/** 两端都在移动选区内的带折点连线(快照原值,用于整组平移与撤销) */
function groupWaypointEdges(doc: CanvasDoc, nodeIds: ReadonlySet<string>): Map<string, CanvasEdge> {
  const out = new Map<string, CanvasEdge>()
  for (const edge of edgesOf(doc, nodeIds)) {
    if (!edge.waypoints || edge.waypoints.length === 0) continue
    if (edgeEndsInGroup(edge, nodeIds)) out.set(edge.id, cloneEdge(edge))
  }
  return out
}

/**
 * 只有整组平移时才移动折点;单端节点移动保留原折点 —— 盲目清掉会让整条线
 * 按自动路由大幅改道(穿过其它节点)。端点边中点朝向变化的情形交给 edgeGeometry
 * 在几何层自动切换朝向并忽略过期折点。
 */
function offsetWaypoints(edge: CanvasEdge, original: CanvasEdge, dx: number, dy: number): void {
  if (!original.waypoints) return
  edge.waypoints = original.waypoints.map(p => ({
    x: Math.round((p.x + dx) * 100) / 100,
    y: Math.round((p.y + dy) * 100) / 100
  }))
}

function waypointsChanged(
  a: Array<{ x: number; y: number }> | undefined,
  b: Array<{ x: number; y: number }> | undefined
): boolean {
  if (!a && !b) return false
  if (!a || !b || a.length !== b.length) return true
  return a.some((p, i) => p.x !== b[i]!.x || p.y !== b[i]!.y)
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

function nodeRect(n: CanvasNode): Rect {
  return { x: n.x, y: n.y, w: n.w, h: n.h }
}

function shiftedBounds(nodes: CanvasNode[], dx: number, dy: number): Rect | null {
  if (nodes.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const n of nodes) {
    minX = Math.min(minX, n.x + dx)
    minY = Math.min(minY, n.y + dy)
    maxX = Math.max(maxX, n.x + n.w + dx)
    maxY = Math.max(maxY, n.y + n.h + dy)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

/** 世界坐标保留两位小数(自由端点) */
function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** 相对节点宽高的比例保留四位小数,缩放后端点仍落在原来的像素位置附近 */
function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

/**
 * 合并连续重复点并去掉共线的中间点,得到路径上肉眼可见的每一节线段。
 * 拖动线段时以这些线段为单位,避免自动布线里多出来的共线点把一节拆成几节。
 */
function simplifyPolyline(points: Point[]): Point[] {
  const out: Point[] = []
  for (const p of points) {
    const last = out[out.length - 1]
    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue
    while (out.length >= 2) {
      const a = out[out.length - 2]!
      const b = out[out.length - 1]!
      const dx1 = b.x - a.x
      const dy1 = b.y - a.y
      const dx2 = p.x - b.x
      const dy2 = p.y - b.y
      const len1 = Math.hypot(dx1, dy1)
      const len2 = Math.hypot(dx2, dy2)
      if (len1 < 0.01 || len2 < 0.01) {
        out.pop()
        continue
      }
      const sin = Math.abs(dx1 * dy2 - dy1 * dx2) / (len1 * len2)
      const dot = dx1 * dx2 + dy1 * dy2
      if (sin < 0.001 && dot >= 0) out.pop()
      else break
    }
    out.push(p)
  }
  return out
}

/** 对齐吸附:移动中的包围盒与其它节点的边/中心差在阈值内就贴上去 */
function alignSnap(
  moving: CanvasNode[],
  dx: number,
  dy: number,
  doc: CanvasDoc,
  exclude: ReadonlySet<string>,
  threshold: number
): {
  dx: number
  dy: number
  guides: Guide[]
  /** 选中时相对 raw 位移的修正量;null 表示该轴没有命中 */
  bestX: number | null
  bestY: number | null
} {
  const box = shiftedBounds(moving, dx, dy)
  if (!box) return { dx, dy, guides: [], bestX: null, bestY: null }
  let bestX: number | null = null
  let bestY: number | null = null
  const mineX = [box.x, box.x + box.w / 2, box.x + box.w]
  const mineY = [box.y, box.y + box.h / 2, box.y + box.h]
  for (const n of doc.nodes) {
    if (exclude.has(n.id)) continue
    const otherX = [n.x, n.x + n.w / 2, n.x + n.w]
    const otherY = [n.y, n.y + n.h / 2, n.y + n.h]
    for (const ov of otherX) {
      for (const mv of mineX) {
        const diff = ov - mv
        if (Math.abs(diff) <= threshold && (bestX === null || Math.abs(diff) < Math.abs(bestX))) {
          bestX = diff
        }
      }
    }
    for (const ov of otherY) {
      for (const mv of mineY) {
        const diff = ov - mv
        if (Math.abs(diff) <= threshold && (bestY === null || Math.abs(diff) < Math.abs(bestY))) {
          bestY = diff
        }
      }
    }
  }
  const nx = dx + (bestX ?? 0)
  const ny = dy + (bestY ?? 0)
  return { dx: nx, dy: ny, guides: collectGuides(moving, nx, ny, doc, exclude), bestX, bestY }
}

/**
 * 缩放手柄的磁性吸附:只移动被拖的那条边,吸附到其它节点的边/中线。
 * 和拖动一样按 1 个单位起步,不再按 20px 网格跳格。
 */
function snapResizeEdge(
  value: number,
  axis: 'x' | 'y',
  doc: CanvasDoc,
  exclude: ReadonlySet<string>,
  threshold: number
): number | null {
  let best: number | null = null
  for (const n of doc.nodes) {
    if (exclude.has(n.id)) continue
    const candidates =
      axis === 'x' ? [n.x, n.x + n.w / 2, n.x + n.w] : [n.y, n.y + n.h / 2, n.y + n.h]
    for (const candidate of candidates) {
      const diff = Math.abs(candidate - value)
      if (diff <= threshold && (best === null || diff < Math.abs(best - value))) {
        best = candidate
      }
    }
  }
  return best
}

function collectGuides(
  moving: CanvasNode[],
  dx: number,
  dy: number,
  doc: CanvasDoc,
  exclude: ReadonlySet<string>
): Guide[] {
  const box = shiftedBounds(moving, dx, dy)
  if (!box) return []
  const guides: Guide[] = []
  const seen = new Set<string>()
  const mineX = [box.x, box.x + box.w / 2, box.x + box.w]
  const mineY = [box.y, box.y + box.h / 2, box.y + box.h]
  for (const n of doc.nodes) {
    if (exclude.has(n.id)) continue
    for (const ox of [n.x, n.x + n.w / 2, n.x + n.w]) {
      if (mineX.some(mx => Math.abs(mx - ox) < 0.01) && !seen.has(`x${ox}`)) {
        seen.add(`x${ox}`)
        guides.push({ axis: 'x', value: ox })
      }
    }
    for (const oy of [n.y, n.y + n.h / 2, n.y + n.h]) {
      if (mineY.some(my => Math.abs(my - oy) < 0.01) && !seen.has(`y${oy}`)) {
        seen.add(`y${oy}`)
        guides.push({ axis: 'y', value: oy })
      }
    }
  }
  return guides
}

export class Interactions {
  private host: InteractionHost
  private el: HTMLElement
  private drag: Drag = null
  private spaceDown = false
  private hoverNodeId: string | null = null
  private hoverEdgeId: string | null = null
  private lastWorld: Point = { x: 0, y: 0 }
  private destroyed = false

  constructor(host: InteractionHost) {
    this.host = host
    this.el = host.element
    this.el.addEventListener('pointerdown', this.onPointerDown)
    this.el.addEventListener('pointermove', this.onPointerMove)
    this.el.addEventListener('pointerup', this.onPointerUp)
    this.el.addEventListener('pointercancel', this.onPointerUp)
    this.el.addEventListener('pointerleave', this.onPointerLeave)
    this.el.addEventListener('lostpointercapture', this.onLostPointerCapture)
    // 指针捕获只是锦上添花:捕获失效或在窗口外松手时,pointerup 可能到不了画布。
    // 挂到 window 上兜底,并在窗口失焦时收尾,避免框选矩形之类的临时覆盖层卡住。
    window.addEventListener('pointerup', this.onWindowPointerUp)
    window.addEventListener('pointercancel', this.onWindowPointerUp)
    window.addEventListener('blur', this.onWindowBlur)
    this.el.addEventListener('dblclick', this.onDblClick)
    this.el.addEventListener('wheel', this.onWheel, { passive: false })
    this.el.addEventListener('keydown', this.onKeyDown)
    this.el.addEventListener('keyup', this.onKeyUp)
    this.el.addEventListener('copy', this.onCopy)
    this.el.addEventListener('cut', this.onCut)
    this.el.addEventListener('paste', this.onPaste)
    this.el.addEventListener('contextmenu', this.onContextMenu)
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.el.removeEventListener('pointerdown', this.onPointerDown)
    this.el.removeEventListener('pointermove', this.onPointerMove)
    this.el.removeEventListener('pointerup', this.onPointerUp)
    this.el.removeEventListener('pointercancel', this.onPointerUp)
    this.el.removeEventListener('pointerleave', this.onPointerLeave)
    this.el.removeEventListener('lostpointercapture', this.onLostPointerCapture)
    window.removeEventListener('pointerup', this.onWindowPointerUp)
    window.removeEventListener('pointercancel', this.onWindowPointerUp)
    window.removeEventListener('blur', this.onWindowBlur)
    this.el.removeEventListener('dblclick', this.onDblClick)
    this.el.removeEventListener('wheel', this.onWheel)
    this.el.removeEventListener('keydown', this.onKeyDown)
    this.el.removeEventListener('keyup', this.onKeyUp)
    this.el.removeEventListener('copy', this.onCopy)
    this.el.removeEventListener('cut', this.onCut)
    this.el.removeEventListener('paste', this.onPaste)
    this.el.removeEventListener('contextmenu', this.onContextMenu)
    this.host.setGuides([])
    this.host.setPreview(null, null)
    this.host.setCreateRect(null)
  }

  // ---------- 指针 ----------

  private world(e: PointerEvent | MouseEvent): Point {
    return this.host.renderer.toWorld(e.clientX, e.clientY)
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0 && e.button !== 1) return
    const target = e.target as Element | null
    // 文字浮层/工具栏按钮的点击不归画布管
    if (target?.closest('textarea, input, button, .canvas-ui')) return
    this.host.focus()
    e.preventDefault()
    const p = this.world(e)
    this.lastWorld = p
    // 合成 PointerEvent(验收 harness)没有真实指针,捕获会抛 NotFoundError;
    // 捕获只是锦上添花,失败也不该让整个手势作废
    try {
      this.el.setPointerCapture?.(e.pointerId)
    } catch {
      /* 没有活动指针 */
    }

    const wantPan = e.button === 1 || this.spaceDown || this.host.tool === 'pan'
    if (wantPan) {
      this.drag = {
        kind: 'pan',
        clientX: e.clientX,
        clientY: e.clientY,
        viewport: { ...this.host.viewport }
      }
      this.host.setCursor('grabbing')
      return
    }

    if (!this.host.readOnly && this.host.tool === 'shape' && this.host.pendingShape) {
      // 光标在真正拖动后才变十字,单纯按下不算
      this.drag = { kind: 'create', start: p, current: p, moved: false }
      return
    }

    if (!this.host.readOnly && this.host.tool === 'text') {
      this.createTextAt(p)
      return
    }

    // 连线工具:画布上任何位置按下都能起一条线;靠近特殊点/按在形状上就挂到该形状
    if (!this.host.readOnly && this.host.tool === 'edge') {
      const anchor = this.anchorSnapAt(p)
      const edge = anchor ? null : this.edgeSnapAt(p)
      const node = anchor?.node ?? edge?.node ?? hitNode(this.host.doc, p)
      const from = anchor?.point ?? edge?.point ?? p
      this.drag = {
        kind: 'connect',
        from,
        fromNode: node,
        fromSide: anchor?.side ?? (node ? sideOfPoint(node, from) : 'e'),
        fromAnchor: anchor?.side ?? null,
        target: null,
        targetSide: 'n',
        startWorld: p
      }
      return
    }

    if (!this.host.readOnly) {
      const handle = this.handleAt(e)
      if (handle) {
        const id = this.host.selected.values().next().value
        const node = id ? this.host.doc.nodes.find(n => n.id === id) : null
        if (node) {
          // 开始缩放时清掉悬停锚点,别让它们在旧位置留下残影
          this.setHoverNode(null)
          this.host.setPreview(null, null)
          this.drag = {
            kind: 'resize',
            handle: handle.name,
            start: p,
            before: cloneNode(node),
            edgeIds: new Set(edgesOf(this.host.doc, new Set([node.id])).map(x => x.id)),
            moved: false
          }
          this.host.setCursor(`${handle.name}-resize`)
          return
        }
      }
    }

    // 已选中连线的端点手柄:优先于锚点命中,允许拖动重挂
    if (!this.host.readOnly) {
      const endHit = this.edgeEndAt(e)
      if (endHit) {
        this.setHoverNode(null)
        this.host.setPreview(null, null)
        this.drag = {
          kind: 'edge-end',
          edgeId: endHit.edge.id,
          end: endHit.end,
          before: cloneEdge(endHit.edge),
          moved: false
        }
        this.host.setCursor('move')
        return
      }
    }

    // 已选中连线的折点手柄:优先于标签框,两者重合时也能直接抓住折点
    if (!this.host.readOnly) {
      const waypoint = this.edgeWaypointAt(e)
      if (waypoint) {
        this.setHoverNode(null)
        this.host.setPreview(null, null)
        this.drag = {
          kind: 'edge-waypoint',
          edgeId: waypoint.edge.id,
          index: waypoint.index,
          before: cloneEdge(waypoint.edge),
          moved: false
        }
        this.host.setCursor('move')
        return
      }
    }

    // 已选中连线的标签框:拖动它沿路径滑动标签
    if (!this.host.readOnly) {
      const labelEdge = this.edgeLabelAt(e)
      if (labelEdge) {
        this.setHoverNode(null)
        this.host.setPreview(null, null)
        this.drag = {
          kind: 'edge-label',
          edgeId: labelEdge.id,
          before: cloneEdge(labelEdge),
          start: p,
          moved: false
        }
        this.host.setCursor('grabbing')
        return
      }
    }

    // 锚点:只有当前悬浮节点画了锚点,点到的才是它
    if (!this.host.readOnly) {
      const hover = this.hoverNodeId ? this.host.doc.nodes.find(n => n.id === this.hoverNodeId) : null
      if (hover) {
        const side = this.anchorAt(hover, p)
        if (side) {
          this.drag = {
            kind: 'connect',
            from: anchorPoint(hover, side),
            fromNode: hover,
            fromSide: side,
            fromAnchor: side,
            target: null,
            targetSide: 'n',
            startWorld: p
          }
          return
        }
      }
    }

    const node = hitNode(this.host.doc, p)
    if (node) {
      if (e.shiftKey) {
        this.host.setSelection([node.id], 'toggle')
        return
      }
      if (!this.host.selected.has(node.id)) this.host.setSelection([node.id])
      // 只读预览里可以选中查看,但不能拖
      if (this.host.readOnly) return
      const ids = new Set(this.host.selected)
      const before = this.host.doc.nodes.filter(n => ids.has(n.id)).map(cloneNode)
      if (before.length === 0) return
      // 开始移动时清掉悬停锚点,避免它们在原位留下几个点
      this.setHoverNode(null)
      this.host.setPreview(null, null)
      this.drag = {
        kind: 'move',
        start: p,
        before,
        orig: new Map(before.map(n => [n.id, { x: n.x, y: n.y }])),
        primary: node.id,
        edgeIds: new Set(edgesOf(this.host.doc, ids).map(x => x.id)),
        waypointEdges: groupWaypointEdges(this.host.doc, ids),
        moved: false
      }
      this.host.setCursor('move')
      return
    }

    // 折线(正交/直线)的线段:直接按住拖动这一节,不再依赖折点手柄;
    // 未选中的连线也可以直接拖,顺手把它选中
    const segment = e.shiftKey ? null : this.edgeSegmentAt(e)
    if (segment) {
      this.setHoverNode(null)
      this.host.setPreview(null, null)
      const before = cloneEdge(segment.edge)
      if (!this.host.selected.has(segment.edge.id)) {
        this.host.setSelection([segment.edge.id])
      }
      this.drag = {
        kind: 'edge-segment',
        edgeId: segment.edge.id,
        index: segment.index,
        axis: segment.axis,
        before,
        points: segment.points,
        start: p,
        moved: false
      }
      this.host.setCursor('move')
      return
    }

    const edge = hitEdge(this.host.doc, p, 6 / this.host.viewport.scale)
    if (edge) {
      this.host.setSelection([edge.id], e.shiftKey ? 'toggle' : 'replace')
      return
    }

    if (!e.shiftKey) this.host.setSelection([])
    this.drag = {
      kind: 'marquee',
      start: p,
      current: p,
      base: e.shiftKey ? [...this.host.selected] : [],
      additive: e.shiftKey
    }
  }

  private onPointerMove = (e: PointerEvent): void => {
    const p = this.world(e)
    this.lastWorld = p
    const drag = this.drag

    if (!drag) {
      this.updateHover(e, p)
      return
    }
    // 鼠标键已经松开却没收到 pointerup(常见于在窗口外松手):用按键状态兜底收尾
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      this.endDrag(p)
      return
    }
    switch (drag.kind) {
      case 'pan': {
        const dx = e.clientX - drag.clientX
        const dy = e.clientY - drag.clientY
        this.host.setViewport({ ...drag.viewport, tx: drag.viewport.tx + dx, ty: drag.viewport.ty + dy })
        this.host.renderOverlay()
        break
      }
      case 'move': {
        const rawDx = p.x - drag.start.x
        const rawDy = p.y - drag.start.y
        // 拖动和方向键一致,按 1 个单位步进;再叠加节点/边/中心/连接线对齐的磁性吸附,
        // 这样既不会像 20px 网格那样跳格,也能精确对齐到其它形状的中线
        const rawDxRounded = Math.round(rawDx)
        const rawDyRounded = Math.round(rawDy)
        let dx = rawDxRounded
        let dy = rawDyRounded
        if (this.host.snapEnabled()) {
          const threshold = 6 / this.host.viewport.scale
          const snap = alignSnap(
            drag.before,
            rawDxRounded,
            rawDyRounded,
            this.host.doc,
            new Set(drag.before.map(n => n.id)),
            threshold
          )
          // 节点对齐之外,再让被拖动节点上的连线端点/线段与其它连线对齐;
          // 两个候选里取离指针更近的那个,避免节点边框吸附把连线对齐「抢走」
          const edgeSnap = this.alignNodeEdgeSnap(drag, rawDxRounded, rawDyRounded, threshold)
          const nodeGuidesX = snap.guides.filter(g => g.axis === 'x')
          const nodeGuidesY = snap.guides.filter(g => g.axis === 'y')
          let diffX = snap.bestX
          let diffY = snap.bestY
          let guideX: number | null = nodeGuidesX[nodeGuidesX.length - 1]?.value ?? null
          let guideY: number | null = nodeGuidesY[nodeGuidesY.length - 1]?.value ?? null
          let edgeX = false
          let edgeY = false
          if (edgeSnap.dx !== null && (diffX === null || Math.abs(edgeSnap.dx) < Math.abs(diffX))) {
            diffX = edgeSnap.dx
            guideX = edgeSnap.guideX
            edgeX = true
          }
          if (edgeSnap.dy !== null && (diffY === null || Math.abs(edgeSnap.dy) < Math.abs(diffY))) {
            diffY = edgeSnap.dy
            guideY = edgeSnap.guideY
            edgeY = true
          }
          dx = rawDxRounded + (diffX ?? 0)
          dy = rawDyRounded + (diffY ?? 0)
          const guides: Guide[] = []
          if (edgeX) {
            if (guideX !== null) guides.push({ axis: 'x', value: guideX })
          } else {
            guides.push(...nodeGuidesX)
          }
          if (edgeY) {
            if (guideY !== null) guides.push({ axis: 'y', value: guideY })
          } else {
            guides.push(...nodeGuidesY)
          }
          this.host.setGuides(guides)
        } else {
          this.host.setGuides([])
        }
        for (const n of drag.before) {
          const node = this.host.doc.nodes.find(x => x.id === n.id)
          if (!node) continue
          node.x = Math.round((n.x + dx) * 100) / 100
          node.y = Math.round((n.y + dy) * 100) / 100
        }
        // 整组移动:两端都在选区内的连线折点随组平移,保持整体形状
        for (const [id, original] of drag.waypointEdges) {
          const edge = this.host.doc.edges.find(e => e.id === id)
          if (edge) offsetWaypoints(edge, original, dx, dy)
        }
        drag.moved = true
        this.host.renderFast(
          new Set(drag.before.map(n => n.id)),
          drag.edgeIds
        )
        break
      }
      case 'resize': {
        const node = this.host.doc.nodes.find(n => n.id === drag.before.id)
        if (!node) break
        const dx = p.x - drag.start.x
        const dy = p.y - drag.start.y
        const orig = drag.before
        const minSize = 20
        let left = orig.x
        let top = orig.y
        let right = orig.x + orig.w
        let bottom = orig.y + orig.h
        if (drag.handle.includes('w')) left = Math.round(orig.x + dx)
        if (drag.handle.includes('e')) right = Math.round(orig.x + orig.w + dx)
        if (drag.handle.includes('n')) top = Math.round(orig.y + dy)
        if (drag.handle.includes('s')) bottom = Math.round(orig.y + orig.h + dy)
        if (this.host.snapEnabled()) {
          const threshold = 6 / this.host.viewport.scale
          const exclude = new Set([drag.before.id])
          const guides: Guide[] = []
          if (drag.handle.includes('w')) {
            const snapped = snapResizeEdge(left, 'x', this.host.doc, exclude, threshold)
            if (snapped !== null) {
              left = snapped
              guides.push({ axis: 'x', value: snapped })
            }
          }
          if (drag.handle.includes('e')) {
            const snapped = snapResizeEdge(right, 'x', this.host.doc, exclude, threshold)
            if (snapped !== null) {
              right = snapped
              guides.push({ axis: 'x', value: snapped })
            }
          }
          if (drag.handle.includes('n')) {
            const snapped = snapResizeEdge(top, 'y', this.host.doc, exclude, threshold)
            if (snapped !== null) {
              top = snapped
              guides.push({ axis: 'y', value: snapped })
            }
          }
          if (drag.handle.includes('s')) {
            const snapped = snapResizeEdge(bottom, 'y', this.host.doc, exclude, threshold)
            if (snapped !== null) {
              bottom = snapped
              guides.push({ axis: 'y', value: snapped })
            }
          }
          this.host.setGuides(guides)
        } else {
          this.host.setGuides([])
        }
        if (right - left < minSize) {
          if (drag.handle.includes('w')) left = right - minSize
          else right = left + minSize
        }
        if (bottom - top < minSize) {
          if (drag.handle.includes('n')) top = bottom - minSize
          else bottom = top + minSize
        }
        node.x = Math.round(left * 100) / 100
        node.y = Math.round(top * 100) / 100
        node.w = Math.round((right - left) * 100) / 100
        node.h = Math.round((bottom - top) * 100) / 100
        drag.moved = true
        this.host.renderFast(new Set([node.id]), drag.edgeIds)
        this.host.renderOverlay()
        break
      }
      case 'marquee': {
        drag.current = p
        if (Math.hypot(p.x - drag.start.x, p.y - drag.start.y) > 2) {
          this.host.setCursor('crosshair')
        }
        // 框选过程中不重建场景(那样每帧都是全量 DOM),只更新覆盖层;
        // 选中集合在 pointerup 时一次结算
        this.host.setMarquee(normalizeRect(drag.start, p))
        this.host.renderOverlay()
        break
      }
      case 'connect': {
        // 真正开始拖了才换十字光标
        if (Math.hypot(p.x - drag.startWorld.x, p.y - drag.startWorld.y) > 2) {
          this.host.setCursor('crosshair')
        }
        const from = drag.from
        const resolved = this.resolveConnectTarget(p, drag.fromNode?.id ?? null)
        drag.target = resolved.node
        if (drag.target) drag.targetSide = resolved.side ?? sideOfPoint(drag.target, p, drag.from)
        // 靠近特殊点就吸附过去;否则端点停在指针落点
        const to = resolved.point
        // 自由端没有形状可依,取朝向另一端的一侧;预览与落成后的路由保持一致
        const freeSide: Side = sideToward(to, from)
        const fromSide: Side = drag.fromNode ? drag.fromSide : sideToward(from, to)
        const geometry = previewGeometry(
          from,
          to,
          'orthogonal',
          fromSide,
          drag.target ? drag.targetSide : freeSide
        )
        this.host.setPreview(geometry.d, drag.target ?? drag.fromNode)
        break
      }
      case 'edge-end': {
        const edge = this.host.doc.edges.find(x => x.id === drag.edgeId)
        if (!edge) break
        const end = edge[drag.end]
        // 端点跟着指针走:靠近特殊点吸附到锚点,靠近形状边缘吸附到轮廓;
        // 落在形状内部按落点的相对位置挂接(移动形状仍会跟随);
        // 落在空白处就是画布上任意位置的自由端点
        const anchor = this.anchorSnapAt(p)
        const edgeSnap = anchor ? null : this.edgeSnapAt(p)
        const target =
          anchor?.node ??
          edgeSnap?.node ??
          hitNode(this.host.doc, p, Math.max(0, 4 / this.host.viewport.scale))
        if (anchor) {
          end.node = anchor.node.id
          end.anchor = anchor.side
          end.x = 0
          end.y = 0
        } else if (edgeSnap) {
          const ratio = pointRatio(edgeSnap.node, edgeSnap.point)
          end.node = edgeSnap.node.id
          end.anchor = 'free'
          end.x = round4(ratio.x)
          end.y = round4(ratio.y)
        } else if (target) {
          const ratio = pointRatio(target, p)
          end.node = target.id
          end.anchor = 'free'
          end.x = round4(ratio.x)
          end.y = round4(ratio.y)
        } else {
          end.node = null
          end.anchor = 'auto'
          end.x = round2(p.x)
          end.y = round2(p.y)
        }
        drag.moved = true
        this.host.setCursor('move')
        // 显示候选节点的四个锚点,吸附时能看清落在哪个特殊点上
        this.host.setPreview(null, target)
        this.host.renderFast(new Set(), new Set([edge.id]))
        this.host.renderOverlay()
        break
      }
      case 'edge-label': {
        const edge = this.host.doc.edges.find(x => x.id === drag.edgeId)
        if (!edge) break
        // 单击不移动标签(给双击编辑留出空间);超过阈值才认为是拖动
        if (!drag.moved) {
          const threshold = 3 / this.host.viewport.scale
          if (Math.hypot(p.x - drag.start.x, p.y - drag.start.y) < threshold) break
          drag.moved = true
        }
        // 指针投影到路径上,换算成 0–1 的比例
        edge.labelPos = round4(nearestFractionOnEdge(edge, this.host.doc, p))
        this.host.setCursor('grabbing')
        this.host.renderFast(new Set(), new Set([edge.id]))
        this.host.renderOverlay()
        break
      }
      case 'edge-waypoint': {
        const edge = this.host.doc.edges.find(x => x.id === drag.edgeId)
        if (!edge) break
        // 第一次拖动时把当前自动布线的拐角固化成手动折点
        if (!edge.waypoints || edge.waypoints.length === 0) {
          const g = edgeGeometry(edge, this.host.doc)
          edge.waypoints = g.points.slice(1, -1).map(point => ({ x: point.x, y: point.y }))
        }
        const waypoint = edge.waypoints[drag.index]
        if (!waypoint) break
        const snapped = this.snapWaypoint(edge, p, drag.index)
        waypoint.x = round2(snapped.point.x)
        waypoint.y = round2(snapped.point.y)
        this.host.setGuides(snapped.guides)
        drag.moved = true
        this.host.setCursor('move')
        this.host.renderFast(new Set(), new Set([edge.id]))
        this.host.renderOverlay()
        break
      }
      case 'edge-segment': {
        const edge = this.host.doc.edges.find(x => x.id === drag.edgeId)
        if (!edge) break
        if (!drag.moved) {
          const threshold = 2 / this.host.viewport.scale
          if (Math.hypot(p.x - drag.start.x, p.y - drag.start.y) < threshold) break
          drag.moved = true
        }
        const guides = this.moveEdgeSegment(edge, drag, p)
        this.host.setGuides(guides)
        this.host.setCursor('move')
        this.host.renderFast(new Set(), new Set([edge.id]))
        this.host.renderOverlay()
        break
      }
      case 'create': {
        drag.current = p
        drag.moved = Math.hypot(p.x - drag.start.x, p.y - drag.start.y) > 4
        if (drag.moved) {
          this.host.setCursor('crosshair')
          let rect = normalizeRect(drag.start, p)
          if (this.host.snapEnabled()) {
            rect = {
              x: snapToGrid(rect.x, GRID_SIZE),
              y: snapToGrid(rect.y, GRID_SIZE),
              w: Math.max(GRID_SIZE, snapToGrid(rect.w, GRID_SIZE)),
              h: Math.max(GRID_SIZE, snapToGrid(rect.h, GRID_SIZE))
            }
          }
          this.host.setCreateRect(rect, this.host.pendingShape)
        }
        this.host.renderOverlay()
        break
      }
    }
  }

  private onPointerUp = (e: PointerEvent): void => {
    const p = this.world(e)
    this.lastWorld = p
    const drag = this.drag
    // 先清 drag 再释放捕获:releasePointerCapture 会同步触发 lostpointercapture,
    // 那里不该再按“意外丢失”处理一遍
    this.drag = null
    try {
      this.el.releasePointerCapture?.(e.pointerId)
    } catch {
      /* 没捕获过(合成事件) */
    }
    if (!drag) return
    this.host.setGuides([])
    this.host.setCreateRect(null)
    this.finishDrag(drag, p)
  }

  /** 任何来源的「手势结束」都走这里:拖拽状态与临时覆盖层一起清掉 */
  private endDrag(p: Point): void {
    const drag = this.drag
    if (!drag) return
    this.drag = null
    this.host.setGuides([])
    this.host.setCreateRect(null)
    this.finishDrag(drag, p)
  }

  /** 画布外的 pointerup(或捕获失效):元素监听收不到时由 window 兜底 */
  private onWindowPointerUp = (e: PointerEvent): void => {
    if (!this.drag) return
    this.endDrag(this.world(e))
  }

  private onLostPointerCapture = (): void => {
    // 正常 pointerup 会先置空 drag 再释放捕获;走到这里说明捕获是意外丢失的
    if (!this.drag) return
    this.endDrag(this.lastWorld)
  }

  private onWindowBlur = (): void => {
    this.spaceDown = false
    this.endDrag(this.lastWorld)
  }

  /**
   * 结束当前手势(保存/切标签时由 runtime.flush 调用):没有 pointerup 事件
   * 也要把拖动中的位置收进历史,否则保存写下的坐标无法撤销。
   */
  finishGesture(): void {
    const drag = this.drag
    if (!drag) return
    this.drag = null
    this.host.setGuides([])
    this.host.setCreateRect(null)
    this.host.setMarquee(null)
    this.finishDrag(drag, this.lastWorld)
  }

  private finishDrag(drag: NonNullable<Drag>, p: Point): void {
    // 先无条件清掉拖拽期间的临时覆盖层再处理手势结果:后面无论走哪条分支、
    // 甚至某条分支抛错,框选矩形都不会留在屏幕上
    this.host.setMarquee(null)
    this.host.setPreview(null, null)
    this.host.renderOverlay()
    switch (drag.kind) {
      case 'pan':
        this.host.setCursor(this.host.tool === 'pan' ? 'grab' : 'default')
        break
      case 'move': {
        const after = drag.before
          .map(n => this.host.doc.nodes.find(x => x.id === n.id))
          .filter((n): n is CanvasNode => !!n)
          .map(cloneNode)
        if (drag.moved) {
          const diff = nodeDiffPatches(drag.before, after)
          for (const [id, original] of drag.waypointEdges) {
            const edge = this.host.doc.edges.find(e => e.id === id)
            if (!edge || !waypointsChanged(original.waypoints, edge.waypoints)) continue
            diff.undo.push({ op: 'replaceEdge', id, edge: original })
            diff.redo.push({ op: 'replaceEdge', id, edge: cloneEdge(edge) })
          }
          this.host.commitApplied(diff.undo, diff.redo)
          this.host.renderAll()
        }
        this.host.setCursor('default')
        break
      }
      case 'resize': {
        const node = this.host.doc.nodes.find(n => n.id === drag.before.id)
        if (node && drag.moved) {
          const diff = nodeDiffPatches([drag.before], [cloneNode(node)])
          this.host.commitApplied(diff.undo, diff.redo)
          this.host.renderAll()
        }
        this.host.setCursor('default')
        break
      }
      case 'edge-end': {
        const edge = this.host.doc.edges.find(x => x.id === drag.edgeId)
        if (edge) {
          const before = drag.before[drag.end]
          const after = edge[drag.end]
          // free 端点的 x/y 是相对比例,精度比世界坐标更高;所有挂接方式都比一遍
          const changed =
            before.node !== after.node ||
            before.anchor !== after.anchor ||
            Math.abs(before.x - after.x) > 0.0001 ||
            Math.abs(before.y - after.y) > 0.0001
          if (drag.moved && changed) {
            this.host.commitApplied(
              [{ op: 'replaceEdge', id: edge.id, edge: drag.before }],
              [{ op: 'replaceEdge', id: edge.id, edge: cloneEdge(edge) }]
            )
          }
          this.host.renderAll()
        }
        this.host.setCursor('default')
        break
      }
      case 'edge-label': {
        const edge = this.host.doc.edges.find(x => x.id === drag.edgeId)
        if (edge) {
          if (drag.moved && Math.abs(edgeLabelPos(drag.before) - edgeLabelPos(edge)) > 0.0001) {
            this.host.commitApplied(
              [{ op: 'replaceEdge', id: edge.id, edge: drag.before }],
              [{ op: 'replaceEdge', id: edge.id, edge: cloneEdge(edge) }]
            )
          }
          // 没有拖动就不要整场景重绘,否则会打断双击判定(标签永远进不了编辑)
          if (drag.moved) this.host.renderAll()
        }
        this.host.setCursor('default')
        break
      }
      case 'edge-waypoint': {
        const edge = this.host.doc.edges.find(x => x.id === drag.edgeId)
        if (edge && drag.moved) {
          this.host.commitApplied(
            [{ op: 'replaceEdge', id: edge.id, edge: drag.before }],
            [{ op: 'replaceEdge', id: edge.id, edge: cloneEdge(edge) }]
          )
          this.host.renderAll()
        }
        this.host.setCursor('default')
        break
      }
      case 'edge-segment': {
        const edge = this.host.doc.edges.find(x => x.id === drag.edgeId)
        if (edge && drag.moved) {
          this.host.commitApplied(
            [{ op: 'replaceEdge', id: edge.id, edge: drag.before }],
            [{ op: 'replaceEdge', id: edge.id, edge: cloneEdge(edge) }]
          )
          this.host.renderAll()
        }
        this.host.setCursor('default')
        break
      }
      case 'marquee':
        this.host.setSelection(this.marqueeSelection({ ...drag, current: p }), drag.additive ? 'add' : 'replace')
        this.host.setCursor('default')
        break
      case 'connect': {
        this.host.setPreview(null, null)
        // 松手时按最终位置再解析一次,避免最后一次 pointermove 与 pointerup 之间有偏差
        const resolved = this.resolveConnectTarget(p, drag.fromNode?.id ?? null)
        if (resolved.node) {
          this.createEdge(drag, resolved.node, resolved.point, resolved.side)
        } else if (Math.hypot(p.x - drag.startWorld.x, p.y - drag.startWorld.y) > 8) {
          this.createEdge(drag, null, p, null)
        }
        this.host.setCursor('default')
        break
      }
      case 'create':
        this.finishCreate(drag, p)
        this.host.setCursor('default')
        break
    }
  }

  private onPointerLeave = (): void => {
    if (this.drag) return
    this.setHoverNode(null)
    this.setHoverEdge(null)
    this.host.setCursor(this.host.tool === 'pan' ? 'grab' : 'default')
  }

  private updateHover(e: PointerEvent, p: Point): void {
    if (this.host.tool === 'shape' || this.host.tool === 'text') {
      this.setHoverNode(null)
      this.setHoverEdge(null)
      // 十字光标只在真正按住拖动时出现,空闲悬浮保持普通箭头
      this.host.setCursor('default')
      return
    }
    // 已选中连线的端点:与折点一样显示移动光标,提示可以拖动重挂
    if (!this.host.readOnly && this.edgeEndAt(e)) {
      this.setHoverNode(null)
      this.setHoverEdge(null)
      this.host.setCursor('move')
      return
    }
    // 已选中连线的折点:提示可以拖动改路由
    if (!this.host.readOnly && this.edgeWaypointAt(e)) {
      this.setHoverNode(null)
      this.setHoverEdge(null)
      this.host.setCursor('move')
      return
    }
    // 已选中连线的标签框:提示可以沿线拖动
    if (!this.host.readOnly && this.edgeLabelAt(e)) {
      this.setHoverNode(null)
      this.setHoverEdge(null)
      this.host.setCursor('grab')
      return
    }
    // 折线的线段(选中或未选中都可以直接拖来改路由)
    if (!this.host.readOnly && !hitNode(this.host.doc, p)) {
      const segment = this.edgeSegmentAt(e)
      if (segment) {
        this.setHoverNode(null)
        this.setHoverEdge(segment.edge.id)
        this.host.setCursor('move')
        return
      }
    }
    const node = hitNode(this.host.doc, p)
    const changed = (node?.id ?? null) !== this.hoverNodeId
    this.setHoverNode(node)
    if (changed) {
      // 悬浮节点变了才重画锚点,避免每次 mousemove 都重建一组 circle
      this.host.setPreview(null, node && this.host.tool !== 'pan' ? node : null)
    }
    if (!node) {
      const edge = hitEdge(this.host.doc, p, 6 / this.host.viewport.scale)
      this.setHoverEdge(edge?.id ?? null)
      this.host.setCursor(this.host.tool === 'pan' ? 'grab' : 'default')
    } else {
      this.setHoverEdge(null)
      if (this.host.readOnly || this.host.tool === 'edge') {
        this.host.setCursor('default')
      } else if (this.anchorAt(node, p) || this.nearNodeOutline(node, p)) {
        // 节点边框/锚点是起连线的位置:显示十字,和拖线一致
        this.host.setCursor('crosshair')
      } else {
        this.host.setCursor('move')
      }
    }
  }

  private setHoverNode(node: CanvasNode | null): void {
    const id = node?.id ?? null
    if (id === this.hoverNodeId) return
    this.hoverNodeId = id
    if (!node) this.host.setPreview(null, null)
  }

  private setHoverEdge(id: string | null): void {
    if (id === this.hoverEdgeId) return
    this.hoverEdgeId = id
    this.host.setHoverEdge(id)
  }

  // ---------- 新建 / 连线 ----------

  private createTextAt(p: Point): void {
    const size = DEFAULT_SIZE.text
    const node = this.host.addNode('text', {
      x: Math.round(p.x - size.w / 2),
      y: Math.round(p.y - size.h / 2),
      w: size.w,
      h: size.h
    }, '文字')
    this.host.commitApplied([{ op: 'delNode', id: node.id }], [
      { op: 'addNode', index: this.host.doc.nodes.length - 1, node: cloneNode(node) }
    ])
    this.host.setSelection([node.id])
    this.host.setTool('select')
    this.host.renderAll()
    this.host.beginTextEdit({ kind: 'node', id: node.id })
  }

  private createEdge(
    drag: Extract<Drag, { kind: 'connect' }>,
    target: CanvasNode | null,
    end: Point,
    targetAnchor: Side | null
  ): void {
    const doc = this.host.doc
    const fromRatio = drag.fromNode ? pointRatio(drag.fromNode, drag.from) : null
    const toRatio = target && !targetAnchor ? pointRatio(target, end) : null
    // 吸附到特殊点:存下锚点侧,缩放形状后仍落在该侧中点;
    // 否则落在形状上的任意位置:记下落点的相对比例,端点停在指针处、移动形状时跟随
    const edge: CanvasEdge = {
      id: newId(doc, 'e'),
      from: drag.fromNode
        ? drag.fromAnchor
          ? { node: drag.fromNode.id, anchor: drag.fromAnchor, x: 0, y: 0 }
          : {
              node: drag.fromNode.id,
              anchor: 'free',
              x: round4(fromRatio?.x ?? 0),
              y: round4(fromRatio?.y ?? 0)
            }
        : { node: null, anchor: 'auto', x: round2(drag.from.x), y: round2(drag.from.y) },
      to: target
        ? targetAnchor
          ? { node: target.id, anchor: targetAnchor, x: 0, y: 0 }
          : {
              node: target.id,
              anchor: 'free',
              x: round4(toRatio?.x ?? 0),
              y: round4(toRatio?.y ?? 0)
            }
        : { node: null, anchor: 'auto', x: round2(end.x), y: round2(end.y) },
      routing: 'orthogonal',
      arrow: 'end',
      arrowStyle: 'solid',
      arrowSize: 9,
      label: '',
      style: newEdgeStyle()
    }
    doc.edges.push(edge)
    this.host.setSelection([edge.id])
    this.host.commitApplied([{ op: 'delEdge', id: edge.id }], [
      { op: 'addEdge', index: doc.edges.length - 1, edge: cloneEdge(edge) }
    ])
    this.host.renderAll()
  }

  private finishCreate(drag: Extract<Drag, { kind: 'create' }>, p: Point): void {
    const shape = this.host.pendingShape
    if (!shape) return
    let rect: Rect
    if (drag.moved) {
      rect = normalizeRect(drag.start, p)
      rect.w = Math.max(20, rect.w)
      rect.h = Math.max(20, rect.h)
    } else {
      const size = DEFAULT_SIZE[shape]
      rect = {
        x: Math.round(drag.start.x - size.w / 2),
        y: Math.round(drag.start.y - size.h / 2),
        w: size.w,
        h: size.h
      }
    }
    if (this.host.snapEnabled() && !drag.moved) {
      rect.x = snapToGrid(rect.x, GRID_SIZE)
      rect.y = snapToGrid(rect.y, GRID_SIZE)
    }
    const node = this.host.addNode(shape, rect)
    this.host.commitApplied([{ op: 'delNode', id: node.id }], [
      { op: 'addNode', index: this.host.doc.nodes.length - 1, node: cloneNode(node) }
    ])
    this.host.setSelection([node.id])
    this.host.setPendingShape(null)
    this.host.setTool('select')
    this.host.renderAll()
  }

  // ---------- 命中 ----------

  private handleAt(e: PointerEvent): { name: string } | null {
    if (this.host.selected.size !== 1) return null
    const id = this.host.selected.values().next().value
    const node = id ? this.host.doc.nodes.find(n => n.id === id) : null
    if (!node) return null
    const rect = this.el.getBoundingClientRect()
    const cx = e.clientX - rect.left
    const cy = e.clientY - rect.top
    for (const [name, fx, fy] of HANDLES) {
      const p = this.host.renderer.screenOf(node.x + node.w * fx, node.y + node.h * fy)
      if (Math.abs(cx - p.x) <= 6 && Math.abs(cy - p.y) <= 6) return { name }
    }
    return null
  }

  /** 命中选择边框内的端点手柄(屏幕距离 8px 内) */
  private edgeEndAt(e: PointerEvent): { edge: CanvasEdge; end: 'from' | 'to' } | null {
    if (this.host.selected.size !== 1) return null
    const id = this.host.selected.values().next().value
    const edge = id ? this.host.doc.edges.find(x => x.id === id) ?? null : null
    if (!edge) return null
    const rect = this.el.getBoundingClientRect()
    const cx = e.clientX - rect.left
    const cy = e.clientY - rect.top
    const g = edgeGeometry(edge, this.host.doc)
    for (const end of ['from', 'to'] as const) {
      const point = end === 'from' ? g.from : g.to
      const p = this.host.renderer.screenOf(point.x, point.y)
      if (Math.hypot(cx - p.x, cy - p.y) <= 8) return { edge, end }
    }
    return null
  }

  /**
   * 按拖拽位移构造临时文档:移动中的节点换到新位置,组内连线折点同步平移。
   * 不修改真实文档,用于拖节点时预览/计算连线几何。
   */
  private shiftedDoc(drag: Extract<Drag, { kind: 'move' }>, dx: number, dy: number): CanvasDoc {
    const moves = new Map(drag.before.map(n => [n.id, n]))
    const nodes = this.host.doc.nodes.map(n => {
      const b = moves.get(n.id)
      return b ? { ...n, x: b.x + dx, y: b.y + dy } : n
    })
    const edges = this.host.doc.edges.map(e => {
      const original = drag.waypointEdges.get(e.id)
      if (!original?.waypoints) return e
      return {
        ...e,
        waypoints: original.waypoints.map(p => ({ x: p.x + dx, y: p.y + dy }))
      }
    })
    return { ...this.host.doc, nodes, edges }
  }

  /**
   * 拖动节点时的连线对齐吸附:
   * - 单端挂在移动节点上的连线,让两端端点对齐(竖直线共 x / 水平线共 y),
   *   把两节点间本该笔直的线拉直;
   * - 移动连线中被带动的水平/垂直线段,吸附到其它静止连线的线段直线。
   * 返回相对当前位移的修正量;由调用方与节点对齐结果合并并显示参考线。
   */
  private alignNodeEdgeSnap(
    drag: Extract<Drag, { kind: 'move' }>,
    dx: number,
    dy: number,
    threshold: number
  ): { dx: number | null; dy: number | null; guideX: number | null; guideY: number | null } {
    const movingIds = new Set(drag.before.map(n => n.id))
    const originalDoc = this.shiftedDoc(drag, 0, 0)
    const tempDoc = this.shiftedDoc(drag, dx, dy)
    const xs: number[] = []
    const ys: number[] = []
    for (const other of this.host.doc.edges) {
      if (drag.edgeIds.has(other.id)) continue
      const g = edgeGeometry(other, this.host.doc)
      for (const q of simplifyPolyline(g.points)) {
        xs.push(q.x)
        ys.push(q.y)
      }
    }
    let bestDx: number | null = null
    let bestDy: number | null = null
    let guideX: number | null = null
    let guideY: number | null = null
    const considerX = (target: number, current: number): void => {
      const diff = target - current
      if (Math.abs(diff) > threshold) return
      if (bestDx === null || Math.abs(diff) < Math.abs(bestDx)) {
        bestDx = diff
        guideX = target
      }
    }
    const considerY = (target: number, current: number): void => {
      const diff = target - current
      if (Math.abs(diff) > threshold) return
      if (bestDy === null || Math.abs(diff) < Math.abs(bestDy)) {
        bestDy = diff
        guideY = target
      }
    }
    const hasVerticalAt = (pts: Point[], x: number): boolean =>
      pts.some(
        (p, i) =>
          i + 1 < pts.length &&
          Math.abs(p.x - pts[i + 1]!.x) < 0.5 &&
          Math.abs(p.x - x) < 0.5 &&
          Math.abs(p.y - pts[i + 1]!.y) >= 0.5
      )
    const hasHorizontalAt = (pts: Point[], y: number): boolean =>
      pts.some(
        (p, i) =>
          i + 1 < pts.length &&
          Math.abs(p.y - pts[i + 1]!.y) < 0.5 &&
          Math.abs(p.y - y) < 0.5 &&
          Math.abs(p.x - pts[i + 1]!.x) >= 0.5
      )
    for (const edge of this.host.doc.edges) {
      if (!drag.edgeIds.has(edge.id)) continue
      const original = simplifyPolyline(edgeGeometry(edge, originalDoc).points)
      const g = edgeGeometry(edge, tempDoc)
      const fromMoving = edge.from.node !== null && movingIds.has(edge.from.node)
      const toMoving = edge.to.node !== null && movingIds.has(edge.to.node)
      // 一端在移动节点、一端在静止节点:两端朝向同轴时把端点坐标对齐成直线
      if (fromMoving !== toMoving) {
        const movingEnd = fromMoving ? g.from : g.to
        const stationaryEnd = fromMoving ? g.to : g.from
        const verticalSides =
          (g.fromSide === 'n' || g.fromSide === 's') && (g.toSide === 'n' || g.toSide === 's')
        const horizontalSides =
          (g.fromSide === 'e' || g.fromSide === 'w') && (g.toSide === 'e' || g.toSide === 'w')
        if (verticalSides) considerX(stationaryEnd.x, movingEnd.x)
        if (horizontalSides) considerY(stationaryEnd.y, movingEnd.y)
      }
      // 被当前位移带动的线段对齐到其它静止连线的线段
      const pts = simplifyPolyline(g.points)
      for (let i = 0; i + 1 < pts.length; i++) {
        const a = pts[i]!
        const b = pts[i + 1]!
        if (Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) >= 0.5) {
          if (hasVerticalAt(original, a.x)) continue
          for (const target of xs) considerX(target, a.x)
        } else if (Math.abs(a.y - b.y) < 0.5 && Math.abs(a.x - b.x) >= 0.5) {
          if (hasHorizontalAt(original, a.y)) continue
          for (const target of ys) considerY(target, a.y)
        }
      }
    }
    return { dx: bestDx, dy: bestDy, guideX, guideY }
  }

  /**
   * 折点拖动时的对齐吸附:吸附到节点的左/中/右、上/中/下三线,本边两端与
   * 其它折点,以及**其它连线**的水平/垂直段(让拖动的线段能和别的线段对齐)。
   * 与节点拖动共用「网格吸附」开关,并显示参考线。
   */
  private snapWaypoint(
    edge: CanvasEdge,
    p: Point,
    index: number
  ): { point: Point; guides: Guide[] } {
    if (!this.host.snapEnabled()) return { point: p, guides: [] }
    const threshold = 6 / this.host.viewport.scale
    const xs: number[] = []
    const ys: number[] = []
    for (const n of this.host.doc.nodes) {
      xs.push(n.x, n.x + n.w / 2, n.x + n.w)
      ys.push(n.y, n.y + n.h / 2, n.y + n.h)
    }
    const g = edgeGeometry(edge, this.host.doc)
    xs.push(g.from.x, g.to.x)
    ys.push(g.from.y, g.to.y)
    edge.waypoints?.forEach((wp, i) => {
      if (i === index) return
      xs.push(wp.x)
      ys.push(wp.y)
    })
    // 其它连线的每个顶点横/纵坐标恰好是它水平/垂直段所在的直线;
    // 把这些值加入候选,拖动中的折点就能吸附到与另一条线段共线。
    for (const other of this.host.doc.edges) {
      if (other.id === edge.id) continue
      const points = edgeGeometry(other, this.host.doc).points
      for (const q of points) {
        xs.push(q.x)
        ys.push(q.y)
      }
    }
    const pick = (values: number[], value: number): number | null => {
      let best: number | null = null
      for (const candidate of values) {
        const diff = Math.abs(candidate - value)
        if (diff <= threshold && (best === null || diff < Math.abs(best - value))) {
          best = candidate
        }
      }
      return best
    }
    const snappedX = pick(xs, p.x)
    const snappedY = pick(ys, p.y)
    const guides: Guide[] = []
    if (snappedX !== null) guides.push({ axis: 'x', value: snappedX })
    if (snappedY !== null) guides.push({ axis: 'y', value: snappedY })
    return { point: { x: snappedX ?? p.x, y: snappedY ?? p.y }, guides }
  }

  /**
   * 命中折线(正交/直线)的某节线段:返回线段序号、方向与简化后的顶点。
   * 按图层从上到下找,曲线路由不参与直接拖线段,仍通过贝塞尔控制点手柄编辑。
   */
  private edgeSegmentAt(e: PointerEvent | MouseEvent): {
    edge: CanvasEdge
    index: number
    axis: 'h' | 'v'
    points: Point[]
  } | null {
    const p = this.host.renderer.toWorld(e.clientX, e.clientY)
    const tol = 6 / this.host.viewport.scale
    for (let ei = this.host.doc.edges.length - 1; ei >= 0; ei--) {
      const edge = this.host.doc.edges[ei]!
      if (edge.routing === 'curve') continue
      const points = simplifyPolyline(edgeGeometry(edge, this.host.doc).points)
      if (points.length < 2) continue
      let best: { index: number; axis: 'h' | 'v'; dist: number } | null = null
      for (let i = 0; i < points.length - 1; i++) {
        const a = points[i]!
        const b = points[i + 1]!
        const dx = b.x - a.x
        const dy = b.y - a.y
        const lenSq = dx * dx + dy * dy
        if (lenSq < 0.01) continue
        // 只接受水平/垂直线段;斜线段(如直线路由)不做整节平移
        let axis: 'h' | 'v'
        if (Math.abs(dy) < 0.5 && Math.abs(dx) >= 0.5) axis = 'h'
        else if (Math.abs(dx) < 0.5 && Math.abs(dy) >= 0.5) axis = 'v'
        else continue
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq))
        const dist = Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t))
        if (dist <= tol && (!best || dist < best.dist)) best = { index: i, axis, dist }
      }
      if (best) return { edge, index: best.index, axis: best.axis, points }
    }
    return null
  }

  /** 拖动线段时的对齐吸附:节点三线、其它连线各节线段,以及本边其它线段 */
  private snapSegmentCoord(
    edge: CanvasEdge,
    axis: 'h' | 'v',
    value: number,
    points: Point[],
    index: number
  ): { coord: number; guide: Guide | null } {
    if (!this.host.snapEnabled()) return { coord: value, guide: null }
    const threshold = 6 / this.host.viewport.scale
    const horizontal = axis === 'h'
    const candidates: number[] = []
    for (const n of this.host.doc.nodes) {
      if (horizontal) candidates.push(n.y, n.y + n.h / 2, n.y + n.h)
      else candidates.push(n.x, n.x + n.w / 2, n.x + n.w)
    }
    for (const other of this.host.doc.edges) {
      if (other.id === edge.id) continue
      for (const q of edgeGeometry(other, this.host.doc).points) {
        candidates.push(horizontal ? q.y : q.x)
      }
    }
    points.forEach((q, i) => {
      if (i === index || i === index + 1) return
      candidates.push(horizontal ? q.y : q.x)
    })
    let best: number | null = null
    for (const candidate of candidates) {
      const diff = Math.abs(candidate - value)
      if (diff <= threshold && (best === null || diff < Math.abs(best - value))) {
        best = candidate
      }
    }
    if (best === null) return { coord: value, guide: null }
    return {
      coord: best,
      guide: horizontal ? { axis: 'y', value: best } : { axis: 'x', value: best }
    }
  }

  /**
   * 把拖动中的那一节线段沿垂直方向平移,并保持折线正交:
   * - 中间线段:同时移动两端拐点;
   * - 首/尾线段:一端固定在节点端点上,在另一端补一个拐点形成绕行;
   * - 单节折线:两端都固定时补两个拐点。
   * 结果写入 edge.waypoints,交给现有的手动折线路由继续计算。
   */
  private moveEdgeSegment(
    edge: CanvasEdge,
    drag: Extract<Drag, { kind: 'edge-segment' }>,
    p: Point
  ): Guide[] {
    const pts = drag.points
    const n = pts.length
    const horizontal = drag.axis === 'h'
    const origin = horizontal ? pts[drag.index]!.y : pts[drag.index]!.x
    const raw = origin + (horizontal ? p.y - drag.start.y : p.x - drag.start.x)
    const snapped = this.snapSegmentCoord(edge, drag.axis, raw, pts, drag.index)
    const coord = round2(snapped.coord)
    const shift = (pt: Point): Point => (horizontal ? { x: pt.x, y: coord } : { x: coord, y: pt.y })
    const first = drag.index === 0
    const last = drag.index === n - 2
    let next: Point[]
    if (first && last) {
      const a = pts[0]!
      const b = pts[n - 1]!
      const q1 = horizontal ? { x: a.x, y: coord } : { x: coord, y: a.y }
      const q2 = horizontal ? { x: b.x, y: coord } : { x: coord, y: b.y }
      next = [a, q1, q2, b]
    } else if (first) {
      const a = pts[0]!
      const q = horizontal ? { x: a.x, y: coord } : { x: coord, y: a.y }
      next = [a, q, shift(pts[1]!), ...pts.slice(2)]
    } else if (last) {
      const b = pts[n - 1]!
      const q = horizontal ? { x: b.x, y: coord } : { x: coord, y: b.y }
      next = [...pts.slice(0, n - 2), shift(pts[n - 2]!), q, b]
    } else {
      next = pts.map((pt, i) => (i === drag.index || i === drag.index + 1 ? shift(pt) : pt))
    }
    const cleaned = simplifyPolyline(next)
    const waypoints = cleaned
      .slice(1, -1)
      .map(pt => ({ x: round2(pt.x), y: round2(pt.y) }))
    if (waypoints.length > 0) edge.waypoints = waypoints
    else delete edge.waypoints
    return snapped.guide ? [snapped.guide] : []
  }

  /** 命中曲线控制点手柄(屏幕距离 8px 内) */
  private edgeWaypointAt(e: PointerEvent | MouseEvent): { edge: CanvasEdge; index: number } | null {
    if (this.host.selected.size !== 1) return null
    const id = this.host.selected.values().next().value
    const edge = id ? this.host.doc.edges.find(x => x.id === id) ?? null : null
    if (!edge || edge.routing !== 'curve') return null
    const rect = this.el.getBoundingClientRect()
    const cx = e.clientX - rect.left
    const cy = e.clientY - rect.top
    const g = edgeGeometry(edge, this.host.doc)
    const source =
      edge.waypoints && edge.waypoints.length > 0 ? edge.waypoints : g.points.slice(1, -1)
    const points = source.slice(0, 2)
    for (let i = 0; i < points.length; i++) {
      const p = this.host.renderer.screenOf(points[i]!.x, points[i]!.y)
      if (Math.hypot(cx - p.x, cy - p.y) <= 8) return { edge, index: i }
    }
    return null
  }

  /** 命中选择框内的标签锚点(选中框 36×24 屏幕像素,命中范围略放宽) */
  private edgeLabelAt(e: PointerEvent): CanvasEdge | null {
    if (this.host.selected.size !== 1) return null
    const id = this.host.selected.values().next().value
    const edge = id ? this.host.doc.edges.find(x => x.id === id) ?? null : null
    // 空标签不显示位置框,也不该抢走点击/拖动
    if (!edge || edge.label.trim() === '') return null
    const rect = this.el.getBoundingClientRect()
    const cx = e.clientX - rect.left
    const cy = e.clientY - rect.top
    const at = edgeLabelPoint(edge, this.host.doc)
    const p = this.host.renderer.screenOf(at.x, at.y)
    return Math.abs(cx - p.x) <= 20 && Math.abs(cy - p.y) <= 14 ? edge : null
  }

  /** 指针是否贴在节点轮廓边框上(屏幕 6px 内) */
  private nearNodeOutline(node: CanvasNode, p: Point): boolean {
    const closest = closestPointOnNode(node, p)
    return !!closest && closest.distance <= 6 / this.host.viewport.scale
  }

  private anchorAt(node: CanvasNode, p: Point): Side | null {
    const tol = 9 / this.host.viewport.scale
    for (const side of ['n', 'e', 's', 'w'] as Side[]) {
      const a = anchorPoint(node, side)
      if (Math.hypot(a.x - p.x, a.y - p.y) <= tol) return side
    }
    return null
  }

  /**
   * 端点磁性吸附:指针靠近任意节点的四侧锚点(屏幕 10px 内)时,返回最近的锚点。
   * 不排除节点时,拖动端点可以吸附回当前形状;拉新连线时排除起点节点。
   */
  private anchorSnapAt(
    p: Point,
    excludeNodeId: string | null = null
  ): { node: CanvasNode; side: Side; point: Point } | null {
    const tol = 10 / this.host.viewport.scale
    let best: { node: CanvasNode; side: Side; point: Point; dist: number } | null = null
    for (const node of this.host.doc.nodes) {
      if (node.id === excludeNodeId) continue
      for (const side of ['n', 'e', 's', 'w'] as Side[]) {
        const point = anchorPoint(node, side)
        const dist = Math.hypot(point.x - p.x, point.y - p.y)
        if (dist <= tol && (!best || dist < best.dist)) best = { node, side, point, dist }
      }
    }
    return best
  }

  /**
   * 吸附到形状边缘:指针靠近节点轮廓(屏幕 8px 内)时,返回轮廓上最近的点。
   * 指针压在节点上时只考虑该节点,避免吸附到被盖住的其它形状的边。
   */
  private edgeSnapAt(
    p: Point,
    excludeNodeId: string | null = null
  ): { node: CanvasNode; point: Point } | null {
    const tol = 8 / this.host.viewport.scale
    const hit = hitNode(this.host.doc, p)
    // 指针压着节点时只考虑它;正压在起点节点上时不把终点吸附到别的形状
    const candidates = hit
      ? hit.id === excludeNodeId
        ? []
        : [hit]
      : this.host.doc.nodes.filter(n => n.id !== excludeNodeId)
    let best: { node: CanvasNode; point: Point; dist: number } | null = null
    for (const node of candidates) {
      // 外接框都离指针超过阈值时不用算轮廓
      if (
        p.x < node.x - tol ||
        p.x > node.x + node.w + tol ||
        p.y < node.y - tol ||
        p.y > node.y + node.h + tol
      ) {
        continue
      }
      const closest = closestPointOnNode(node, p)
      if (!closest || closest.distance > tol) continue
      if (!best || closest.distance < best.dist) {
        best = { node, point: closest.point, dist: closest.distance }
      }
    }
    return best ? { node: best.node, point: best.point } : null
  }

  /**
   * 连线的落点:优先吸附四侧锚点,其次吸附形状边缘,
   * 再次落在形状上的任意位置,最后是画布上的自由端点。
   */
  private resolveConnectTarget(
    p: Point,
    excludeNodeId: string | null
  ): { node: CanvasNode | null; side: Side | null; point: Point } {
    const anchor = this.anchorSnapAt(p, excludeNodeId)
    if (anchor) return { node: anchor.node, side: anchor.side, point: anchor.point }
    const edge = this.edgeSnapAt(p, excludeNodeId)
    if (edge) return { node: edge.node, side: null, point: edge.point }
    const target = hitNode(
      this.host.doc,
      p,
      Math.max(0, 4 / this.host.viewport.scale)
    )
    if (target && target.id !== excludeNodeId) return { node: target, side: null, point: p }
    return { node: null, side: null, point: p }
  }

  private marqueeSelection(drag: Extract<Drag, { kind: 'marquee' }>): string[] {
    const rect = normalizeRect(drag.start, drag.current)
    const picked = this.host.doc.nodes.filter(n => rectsIntersect(rect, nodeRect(n))).map(n => n.id)
    return drag.additive ? [...new Set([...drag.base, ...picked])] : picked
  }

  // ---------- 双击 / 滚轮 ----------

  private onDblClick = (e: MouseEvent): void => {
    if (this.host.readOnly) return
    // 双击手动折点:删掉这个折点;全部删完就回到自动路由
    const waypoint = this.edgeWaypointAt(e)
    const waypointEdge = waypoint?.edge
    if (waypoint && waypointEdge?.waypoints) {
      const waypoints = waypointEdge.waypoints
      const before = cloneEdge(waypointEdge)
      waypoints.splice(waypoint.index, 1)
      if (waypoints.length === 0) delete waypointEdge.waypoints
      this.host.commitApplied(
        [{ op: 'replaceEdge', id: waypointEdge.id, edge: before }],
        [{ op: 'replaceEdge', id: waypointEdge.id, edge: cloneEdge(waypointEdge) }]
      )
      this.host.renderAll()
      return
    }
    const p = this.world(e)
    const node = hitNode(this.host.doc, p)
    if (node) {
      this.host.setSelection([node.id])
      this.host.beginTextEdit({ kind: 'node', id: node.id })
      return
    }
    const edge = hitEdge(this.host.doc, p, 6 / this.host.viewport.scale)
    if (edge) {
      this.host.setSelection([edge.id])
      this.host.beginTextEdit({ kind: 'edge', id: edge.id })
      return
    }
    // 空白处双击 = 新建一个文本节点并立即输入
    const size = DEFAULT_SIZE.text
    const created = this.host.addNode('text', {
      x: Math.round(p.x - size.w / 2),
      y: Math.round(p.y - size.h / 2),
      w: size.w,
      h: size.h
    }, '')
    this.host.commitApplied([{ op: 'delNode', id: created.id }], [
      { op: 'addNode', index: this.host.doc.nodes.length - 1, node: cloneNode(created) }
    ])
    this.host.setSelection([created.id])
    this.host.renderAll()
    this.host.beginTextEdit({ kind: 'node', id: created.id })
  }

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault()
    const vp = this.host.viewport
    if (e.ctrlKey || e.metaKey) {
      const rect = this.el.getBoundingClientRect()
      const cx = e.clientX - rect.left
      const cy = e.clientY - rect.top
      const worldX = (cx - vp.tx) / vp.scale
      const worldY = (cy - vp.ty) / vp.scale
      const next = clamp(vp.scale * Math.exp(-e.deltaY * 0.0015), 0.1, 4)
      this.host.setViewport({
        scale: next,
        tx: cx - worldX * next,
        ty: cy - worldY * next
      })
    } else {
      this.host.setViewport({
        ...vp,
        tx: vp.tx - e.deltaX,
        ty: vp.ty - e.deltaY
      })
    }
    this.host.renderOverlay()
    this.updateHoverForLastWorld()
  }

  private updateHoverForLastWorld(): void {
    // 缩放/平移后锚点提示可能落在别处;用最近一次指针位置重算一次
    const p = this.lastWorld
    this.setHoverNode(hitNode(this.host.doc, p))
  }

  // ---------- 键盘 / 剪贴板 ----------

  private onKeyDown = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return
    const mod = e.ctrlKey || e.metaKey

    if (e.code === 'Space' && !e.repeat) {
      this.spaceDown = true
      e.preventDefault()
      return
    }

    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      if (e.shiftKey) this.host.redo()
      else this.host.undo()
      return
    }
    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault()
      this.host.redo()
      return
    }
    if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      this.host.selectAll()
      return
    }
    if (mod && e.key.toLowerCase() === 'd') {
      e.preventDefault()
      this.host.duplicateSelection()
      return
    }
    // 复制/剪切/粘贴交给原生 copy/cut/paste 事件:菜单里的 role 与键盘
    // 走的是同一条路,不需要两套实现

    if (this.host.readOnly) return

    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (this.host.selected.size) {
        e.preventDefault()
        this.host.deleteSelection()
      }
      return
    }
    if (e.key === 'Escape') {
      if (this.drag?.kind === 'connect') {
        this.drag = null
        this.host.setPreview(null, null)
      } else if (this.drag?.kind === 'create') {
        this.drag = null
        this.host.setCreateRect(null)
        this.host.renderOverlay()
      } else if (this.host.selected.size) {
        this.host.setSelection([])
      } else if (this.host.tool !== 'select') {
        this.host.setTool('select')
        this.host.setPendingShape(null)
      }
      return
    }
    if (e.key === 'Enter' || e.key === 'F2') {
      const id = this.host.selected.values().next().value
      if (!id) return
      const node = this.host.doc.nodes.find(n => n.id === id)
      if (node) {
        e.preventDefault()
        this.host.beginTextEdit({ kind: 'node', id: node.id })
        return
      }
      const edge = this.host.doc.edges.find(x => x.id === id)
      if (edge) {
        e.preventDefault()
        this.host.beginTextEdit({ kind: 'edge', id: edge.id })
      }
      return
    }
    const step = e.shiftKey ? 10 : 1
    const deltas: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step]
    }
    const delta = deltas[e.key]
    if (delta && this.host.selected.size) {
      e.preventDefault()
      this.nudge(delta[0], delta[1])
    }
  }

  private onKeyUp = (e: KeyboardEvent): void => {
    if (e.code === 'Space') {
      this.spaceDown = false
      if (!this.drag) this.host.setCursor(this.host.tool === 'pan' ? 'grab' : 'default')
    }
  }

  private nudge(dx: number, dy: number): void {
    const ids = new Set(this.host.selected)
    const before = this.host.doc.nodes.filter(n => ids.has(n.id)).map(cloneNode)
    if (before.length === 0) return
    const waypointEdges = groupWaypointEdges(this.host.doc, ids)
    for (const n of before) {
      const node = this.host.doc.nodes.find(x => x.id === n.id)
      if (!node) continue
      node.x += dx
      node.y += dy
    }
    for (const [id, original] of waypointEdges) {
      const edge = this.host.doc.edges.find(e => e.id === id)
      if (edge) offsetWaypoints(edge, original, dx, dy)
    }
    const after = before
      .map(n => this.host.doc.nodes.find(x => x.id === n.id))
      .filter((n): n is CanvasNode => !!n)
      .map(cloneNode)
    const diff = nodeDiffPatches(before, after)
    for (const [id, original] of waypointEdges) {
      const edge = this.host.doc.edges.find(e => e.id === id)
      if (!edge || !waypointsChanged(original.waypoints, edge.waypoints)) continue
      diff.undo.push({ op: 'replaceEdge', id, edge: original })
      diff.redo.push({ op: 'replaceEdge', id, edge: cloneEdge(edge) })
    }
    this.host.commitApplied(diff.undo, diff.redo)
    const edgeIds = new Set(edgesOf(this.host.doc, ids).map(e => e.id))
    this.host.renderFast(ids, edgeIds)
    this.host.renderOverlay()
  }

  private onCopy = (e: ClipboardEvent): void => {
    if (this.host.selected.size === 0) return
    // 由 runtime 写 text/plain(内部 JSON),这里阻止浏览器再按 DOM 选区复制一份
    this.host.copySelection(e.clipboardData)
    e.preventDefault()
  }

  private onCut = (e: ClipboardEvent): void => {
    if (this.host.readOnly || this.host.selected.size === 0) return
    this.host.cutSelection(e.clipboardData)
    e.preventDefault()
  }

  private onPaste = (e: ClipboardEvent): void => {
    if (this.host.readOnly) return
    const text = e.clipboardData?.getData('text/plain') ?? ''
    if (!text) return
    this.host.pasteText(text, this.lastWorld)
    e.preventDefault()
  }

  private onContextMenu = (e: MouseEvent): void => {
    // 画布没有原生右键菜单;右键拖动与 Electron 默认菜单都关掉
    e.preventDefault()
  }
}

