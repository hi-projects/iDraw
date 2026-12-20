/**
 * Mermaid 图表 → iDraw 画布文档。
 *
 * 只做转换:输入 Mermaid 源码与渲染器输出的 SVG,输出 iDraw 的场景对象。
 * 渲染本身复用 iMark 的 `imark.imark.renderMarkdown`(与编辑器同一份 mermaid 配置),
 * 这里不依赖 mermaid 包。
 *
 * 坐标与文字布局从 Mermaid SVG 读取(节点包围盒、边的 `data-points`、标签文本),
 * flowchart 的节点形状再从源码语法补齐(形状样式比 SVG 形状标签更直观)。
 * state / class 等同一套渲染器的图表也能按通用 SVG 结构转换(节点 + 连线)。
 */
import {
  DARK_EDGE_DEFAULTS,
  DARK_NODE_DEFAULTS,
  defaultEdgeStyle,
  defaultNodeStyle,
  emptyDoc,
  type CanvasDoc,
  type CanvasEdge,
  type CanvasNode,
  type EdgeEnd,
  type ShapeKind
} from '../src/engine/model'

// ---------- Markdown 里的 Mermaid 代码块 ----------

export interface MermaidBlock {
  source: string
  /** 围栏首行行首在文档里的偏移 */
  startOffset: number
  /** 围栏末行行尾(不含换行)在文档里的偏移 */
  endOffset: number
  /** 围栏首行行号(0 基) */
  startLine: number
  /** 围栏末行行号(0 基) */
  endLine: number
}

interface LineInfo {
  start: number
  contentEnd: number
  next: number
  text: string
}

function splitLineInfos(text: string): LineInfo[] {
  const out: LineInfo[] = []
  let offset = 0
  while (offset < text.length) {
    const nl = text.indexOf('\n', offset)
    const lineEnd = nl === -1 ? text.length : nl
    let contentEnd = lineEnd
    if (contentEnd > offset && text[contentEnd - 1] === '\r') contentEnd -= 1
    out.push({
      start: offset,
      contentEnd,
      next: nl === -1 ? text.length : nl + 1,
      text: text.slice(offset, contentEnd)
    })
    if (nl === -1) break
    offset = nl + 1
  }
  return out
}

/** 找出 Markdown 文本里的所有 ````mermaid` 围栏(跳过其它代码块里的同名内容) */
export function extractMermaidBlocks(text: string): MermaidBlock[] {
  const lines = splitLineInfos(text)
  const blocks: MermaidBlock[] = []
  let i = 0
  while (i < lines.length) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]!.text)
    if (!m) {
      i += 1
      continue
    }
    const fence = m[1]!
    const ch = fence[0]!
    const len = fence.length
    const info = (m[2] ?? '').trim()
    const closeRe = new RegExp(`^ {0,3}${ch === '`' ? '`' : '~'}{${len},}\\s*$`)
    let j = i + 1
    while (j < lines.length && !closeRe.test(lines[j]!.text)) j += 1
    if (j >= lines.length) break
    const lang = info.split(/\s+/)[0]?.toLowerCase() ?? ''
    if (lang === 'mermaid') {
      const raw = text
        .slice(lines[i]!.next, lines[j]!.start)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
      blocks.push({
        source: raw.endsWith('\n') ? raw.slice(0, -1) : raw,
        startOffset: lines[i]!.start,
        endOffset: lines[j]!.contentEnd,
        startLine: i,
        endLine: j
      })
    }
    i = j + 1
  }
  return blocks
}

/** 跳过 Mermaid 文档开头的 frontmatter 行,返回剩余行 */
function stripFrontmatter(lines: string[]): string[] {
  let i = 0
  while (i < lines.length && lines[i]!.trim() === '') i += 1
  if (lines[i]?.trim() === '---') {
    i += 1
    while (i < lines.length) {
      const t = lines[i]!.trim()
      if (t === '---' || t === '...') {
        i += 1
        break
      }
      i += 1
    }
  }
  const out = lines.slice(i).filter(line => !line.trim().startsWith('%%{'))
  return out
}

/** 图表类型(flowchart / stateDiagram 等) */
export function mermaidDiagramType(source: string): string {
  for (const raw of stripFrontmatter(source.split(/\r?\n/))) {
    const t = raw.trim()
    if (!t || t.startsWith('%%')) continue
    return (t.split(/\s+/)[0] ?? '').toLowerCase()
  }
  return ''
}

/** 给用户看的图表类型名称,也用作默认画布文件名 */
export function mermaidKindLabel(source: string): string {
  const type = mermaidDiagramType(source)
  if (type === 'flowchart' || type === 'graph' || type === 'flowchart-elk') return '流程图'
  if (type === 'sequencediagram') return '时序图'
  if (type === 'classdiagram') return '类图'
  if (type === 'statediagram' || type === 'statediagram-v2') return '状态图'
  if (type === 'erdiagram') return 'ER图'
  if (type === 'gantt') return '甘特图'
  if (type === 'pie') return '饼图'
  if (type === 'mindmap') return '思维导图'
  if (type === 'journey') return '旅程图'
  if (type === 'gitgraph') return 'Git图'
  if (type === 'timeline') return '时间线'
  if (type === 'quadrantchart') return '象限图'
  if (type === 'requirementdiagram') return '需求图'
  if (type === 'c4context' || type === 'c4container' || type === 'c4component') return '架构图'
  if (type === 'architecture-beta') return '架构图'
  if (type === 'block-beta') return '块图'
  if (type === 'kanban') return '看板'
  if (type === 'radar') return '雷达图'
  if (type === 'sankey-beta') return '桑基图'
  if (type === 'treemap-beta') return '树图'
  return 'Mermaid图'
}

/** 从 iMark 渲染出的 Markdown HTML 片段里取出 Mermaid SVG */
export function extractRenderedMermaidSvg(html: string): string {
  if (html.includes('mermaid-diagram-error')) {
    const text = html
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^.*?Mermaid 渲染失败[:：]?\s*/i, '')
    throw new Error(text ? `Mermaid 渲染失败：${text}` : 'Mermaid 渲染失败。')
  }
  const start = html.search(/<svg\b/i)
  if (start < 0) throw new Error('Mermaid 渲染失败：渲染器没有返回 SVG。')
  const end = html.indexOf('</svg>', start)
  if (end < 0) throw new Error('Mermaid 渲染失败：SVG 不完整。')
  return html.slice(start, end + '</svg>'.length)
}

// ---------- 轻量 XML 解析 ----------

interface XmlEl {
  tag: string
  attrs: Record<string, string>
  children: Array<XmlEl | string>
  parent: XmlEl | null
}

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr'
])

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (all, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : all
    }
    switch (body.toLowerCase()) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      case 'nbsp':
        return ' '
      default:
        return all
    }
  })
}

function findTagEnd(source: string, from: number): number {
  let quote: string | null = null
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i]!
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    const name = m[1]!.toLowerCase()
    const value = m[2] ?? m[3] ?? m[4] ?? ''
    attrs[name] = decodeEntities(value)
  }
  return attrs
}

function parseXml(source: string): XmlEl {
  const root: XmlEl = { tag: '#root', attrs: {}, children: [], parent: null }
  let current = root
  let i = 0
  const n = source.length

  const appendText = (text: string): void => {
    if (text) current.children.push(decodeEntities(text))
  }

  while (i < n) {
    const lt = source.indexOf('<', i)
    if (lt < 0) {
      appendText(source.slice(i))
      break
    }
    if (lt > i) appendText(source.slice(i, lt))
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      continue
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9)
      const text = source.slice(lt + 9, end < 0 ? n : end)
      if (text) current.children.push(text)
      i = end < 0 ? n : end + 3
      continue
    }
    if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2)
      i = end < 0 ? n : end + 2
      continue
    }
    if (source.startsWith('<!', lt)) {
      let j = lt + 2
      let depth = 0
      while (j < n) {
        const ch = source[j]!
        if (ch === '[') depth += 1
        else if (ch === ']') depth -= 1
        else if (ch === '>' && depth <= 0) break
        j += 1
      }
      i = j + 1
      continue
    }
    const gt = findTagEnd(source, lt + 1)
    if (gt < 0) {
      appendText(source.slice(lt))
      break
    }
    const raw = source.slice(lt + 1, gt)
    i = gt + 1
    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim().toLowerCase()
      let p: XmlEl | null = current
      while (p && p.tag !== name) p = p.parent
      if (p && p.parent) current = p.parent
      continue
    }
    const selfClosing = raw.endsWith('/')
    const inner = selfClosing ? raw.slice(0, -1) : raw
    const nameMatch = /^([^\s/>]+)/.exec(inner)
    if (!nameMatch) continue
    const tag = nameMatch[1]!.toLowerCase()
    const attrs = parseAttrs(inner.slice(nameMatch[0].length))
    const el: XmlEl = { tag, attrs, children: [], parent: current }
    current.children.push(el)
    if (!selfClosing && !VOID_TAGS.has(tag)) current = el
  }
  return root
}

function childElements(el: XmlEl): XmlEl[] {
  return el.children.filter((child): child is XmlEl => typeof child !== 'string')
}

function classTokens(el: XmlEl): string[] {
  return (el.attrs.class ?? '').split(/\s+/).filter(Boolean)
}

function hasClass(el: XmlEl, name: string): boolean {
  return classTokens(el).includes(name)
}

function findAll(root: XmlEl, predicate: (el: XmlEl) => boolean): XmlEl[] {
  const out: XmlEl[] = []
  const stack: XmlEl[] = [...childElements(root)].reverse()
  while (stack.length > 0) {
    const el = stack.pop()!
    if (predicate(el)) out.push(el)
    const children = childElements(el)
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!)
  }
  return out
}

function parseTranslate(value: string | undefined): { x: number; y: number } {
  if (!value) return { x: 0, y: 0 }
  let x = 0
  let y = 0
  const re = /translate\(\s*([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?)(?:[\s,]+([-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?))?\s*\)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(value))) {
    const tx = Number(m[1])
    const ty = m[2] === undefined ? 0 : Number(m[2])
    if (Number.isFinite(tx)) x += tx
    if (Number.isFinite(ty)) y += ty
  }
  return { x, y }
}

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'tspan',
  'ul'
])

/** 抽取一段 SVG/XHTML 里可见的文字;块级元素与 <br> 变成换行 */
function extractText(el: XmlEl): string {
  const lines: string[] = []
  let buf = ''
  const flush = (): void => {
    const text = buf.replace(/\s+/g, ' ').trim()
    if (text) lines.push(text)
    buf = ''
  }
  const visit = (node: XmlEl | string): void => {
    if (typeof node === 'string') {
      buf += node
      return
    }
    if (node.tag === 'style' || node.tag === 'script' || node.tag === 'title' || node.tag === 'desc') return
    if (node.tag === 'br') {
      flush()
      return
    }
    const block = BLOCK_TAGS.has(node.tag)
    if (block) flush()
    for (const child of node.children) visit(child)
    if (block) flush()
  }
  for (const child of el.children) visit(child)
  flush()
  return lines.join('\n').trim()
}

// ---------- 几何 ----------

interface Point {
  x: number
  y: number
}

interface BBox {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

function unionBox(a: BBox | null, b: BBox | null): BBox | null {
  if (!a) return b
  if (!b) return a
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY)
  }
}

function translateBox(box: BBox, tx: number, ty: number): BBox {
  return {
    minX: box.minX + tx,
    minY: box.minY + ty,
    maxX: box.maxX + tx,
    maxY: box.maxY + ty
  }
}

const NUM_RE = /[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g

function parseNumbers(text: string): number[] {
  const out: number[] = []
  let m: RegExpExecArray | null
  NUM_RE.lastIndex = 0
  while ((m = NUM_RE.exec(text))) {
    const n = Number(m[0])
    if (Number.isFinite(n)) out.push(n)
  }
  return out
}

/** SVG path 的近似包围盒:沿命令端点/控制点求范围(曲线够用,不做精确求值) */
function pathBBox(d: string): BBox | null {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? []
  let i = 0
  let cmd = ''
  let cx = 0
  let cy = 0
  let sx = 0
  let sy = 0
  let box: BBox | null = null
  const add = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    const p: BBox = { minX: x, minY: y, maxX: x, maxY: y }
    box = unionBox(box, p)
  }
  const read = (): number => {
    const value = i < tokens.length ? Number(tokens[i]) : Number.NaN
    i += 1
    return value
  }
  while (i < tokens.length) {
    const token = tokens[i]!
    if (/^[a-zA-Z]$/.test(token)) {
      cmd = token
      i += 1
      if (cmd === 'Z' || cmd === 'z') {
        cx = sx
        cy = sy
        continue
      }
    }
    if (!cmd) {
      i += 1
      continue
    }
    const upper = cmd.toUpperCase()
    const rel = cmd !== upper
    const ox = rel ? cx : 0
    const oy = rel ? cy : 0
    const before = i
    switch (upper) {
      case 'M': {
        const x = read() + ox
        const y = read() + oy
        cx = x
        cy = y
        sx = x
        sy = y
        add(x, y)
        cmd = rel ? 'l' : 'L'
        break
      }
      case 'L': {
        const x = read() + ox
        const y = read() + oy
        cx = x
        cy = y
        add(x, y)
        break
      }
      case 'H': {
        const x = read() + (rel ? cx : 0)
        cx = x
        add(x, cy)
        break
      }
      case 'V': {
        const y = read() + (rel ? cy : 0)
        cy = y
        add(cx, y)
        break
      }
      case 'C': {
        const x1 = read() + ox
        const y1 = read() + oy
        const x2 = read() + ox
        const y2 = read() + oy
        const x = read() + ox
        const y = read() + oy
        add(x1, y1)
        add(x2, y2)
        add(x, y)
        cx = x
        cy = y
        break
      }
      case 'S':
      case 'Q': {
        const x1 = read() + ox
        const y1 = read() + oy
        const x = read() + ox
        const y = read() + oy
        add(x1, y1)
        add(x, y)
        cx = x
        cy = y
        break
      }
      case 'T': {
        const x = read() + ox
        const y = read() + oy
        add(x, y)
        cx = x
        cy = y
        break
      }
      case 'A': {
        read() // rx
        read() // ry
        read() // rotation
        read() // large-arc
        read() // sweep
        const x = read() + ox
        const y = read() + oy
        add(x, y)
        cx = x
        cy = y
        break
      }
      default: {
        const x = read() + ox
        const y = read() + oy
        if (Number.isFinite(x) && Number.isFinite(y)) {
          cx = x
          cy = y
          if (upper === 'M') add(x, y)
        }
        break
      }
    }
    if (i === before) i += 1
  }
  return box
}

function primitiveBBox(el: XmlEl): BBox | null {
  const a = el.attrs
  const num = (key: string, fallback = 0): number => {
    const value = Number(a[key])
    return Number.isFinite(value) ? value : fallback
  }
  switch (el.tag) {
    case 'rect': {
      const w = num('width')
      const h = num('height')
      if (w <= 0 || h <= 0) return null
      const x = num('x')
      const y = num('y')
      return { minX: x, minY: y, maxX: x + w, maxY: y + h }
    }
    case 'circle': {
      const r = num('r')
      if (r <= 0) return null
      const cx = num('cx')
      const cy = num('cy')
      return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r }
    }
    case 'ellipse': {
      const rx = num('rx')
      const ry = num('ry')
      if (rx <= 0 || ry <= 0) return null
      const cx = num('cx')
      const cy = num('cy')
      return { minX: cx - rx, minY: cy - ry, maxX: cx + rx, maxY: cy + ry }
    }
    case 'polygon': {
      const nums = parseNumbers(a.points ?? '')
      if (nums.length < 4) return null
      let box: BBox | null = null
      for (let i = 0; i + 1 < nums.length; i += 2) {
        box = unionBox(box, { minX: nums[i]!, minY: nums[i + 1]!, maxX: nums[i]!, maxY: nums[i + 1]! })
      }
      return box
    }
    case 'path':
      return pathBBox(a.d ?? '')
    default:
      return null
  }
}

const SKIP_CLASSES = new Set([
  'label',
  'label-group',
  'annotation-group',
  'members-group',
  'methods-group',
  'divider',
  'edgeTerminals',
  'cluster-label'
])

function isLabelSubtree(el: XmlEl): boolean {
  if (
    el.tag === 'foreignobject' ||
    el.tag === 'text' ||
    el.tag === 'style' ||
    el.tag === 'defs' ||
    el.tag === 'title' ||
    el.tag === 'desc' ||
    el.tag === 'marker'
  ) {
    return true
  }
  return classTokens(el).some(token => SKIP_CLASSES.has(token))
}

function collectShapePrimitives(group: XmlEl): XmlEl[] {
  const out: XmlEl[] = []
  const walk = (el: XmlEl, isRoot: boolean): void => {
    if (!isRoot && isLabelSubtree(el)) return
    if (!isRoot && primitiveBBox(el)) out.push(el)
    for (const child of childElements(el)) walk(child, false)
  }
  walk(group, true)
  return out
}

function nodeShapeBBox(group: XmlEl): BBox | null {
  let box: BBox | null = null
  const walk = (el: XmlEl, tx: number, ty: number, isRoot: boolean): void => {
    if (!isRoot && isLabelSubtree(el)) return
    // 根节点自己的 transform 是节点中心的世界坐标,由调用方单独加,
    // 这里只累积内部形状子树的局部平移
    const t = isRoot ? { x: 0, y: 0 } : parseTranslate(el.attrs.transform)
    const nx = tx + t.x
    const ny = ty + t.y
    if (!isRoot) {
      const local = primitiveBBox(el)
      if (local) box = unionBox(box, translateBox(local, nx, ny))
    }
    for (const child of childElements(el)) walk(child, nx, ny, false)
  }
  walk(group, 0, 0, true)
  return box
}

// ---------- flowchart 源码里的形状信息 ----------

interface SourceNodeInfo {
  shape: ShapeKind
  label: string
  pill?: boolean
}

function cleanLabelText(raw: string): string {
  let text = raw.trim()
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")) ||
      (text.startsWith('`') && text.endsWith('`')))
  ) {
    text = text.slice(1, -1)
  }
  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/#quot;/gi, '"')
    .replace(/#amp;/gi, '&')
    .replace(/#lt;/gi, '<')
    .replace(/#gt;/gi, '>')
  text = decodeEntities(text)
  const lines = text
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
  while (lines.length > 0 && !lines[0]) lines.shift()
  while (lines.length > 0 && !lines[lines.length - 1]) lines.pop()
  return lines.join('\n')
}

function maskLineForScan(line: string): string {
  const chars = [...line]
  let quote: string | null = null
  let inPipe = false
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      chars[i] = ' '
      continue
    }
    if (inPipe) {
      chars[i] = ' '
      if (ch === '|') inPipe = false
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      // 用户标签外层的引号保留位置,里面内容屏蔽
      if (i > 0 && /[A-Za-z0-9_\-\u0080-\uFFFF]/.test(chars[i - 1] ?? '')) continue
      quote = ch
      chars[i] = ' '
      continue
    }
    if (ch === '|') {
      inPipe = true
      chars[i] = ' '
    }
  }
  return chars.join('')
}

function stripFlowComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '%' && line[i + 1] === '%') return line.slice(0, i)
  }
  return line
}

function findClosing(
  line: string,
  from: number,
  closers: readonly string[]
): { index: number; closer: string } | null {
  let quote: string | null = null
  for (let i = from; i < line.length; i += 1) {
    const ch = line[i]!
    if (quote) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    for (const closer of closers) {
      if (line.startsWith(closer, i)) return { index: i, closer }
    }
  }
  return null
}

function shapeFromFlowOpener(opener: string): { shape: ShapeKind; pill?: boolean } | null {
  switch (opener) {
    case '(((':
      return { shape: 'ellipse' }
    case '((':
      return { shape: 'ellipse' }
    case '([':
      return { shape: 'roundRect', pill: true }
    case '[[':
      return { shape: 'rect' }
    case '[(':
      return { shape: 'cylinder' }
    case '{{':
      return { shape: 'hexagon' }
    case '[/':
    case '[\\':
      return { shape: 'parallelogram' }
    case '[':
      return { shape: 'rect' }
    case '(':
      return { shape: 'roundRect' }
    case '{':
      return { shape: 'diamond' }
    case '>':
      return { shape: 'document' }
    default:
      return null
  }
}

function closersForOpener(opener: string): string[] {
  switch (opener) {
    case '(((':
      return [')))']
    case '((':
      return ['))']
    case '([':
      return ['])']
    case '[[':
      return [']]']
    case '[(':
      return [')]']
    case '{{':
      return ['}}']
    case '[/':
    case '[\\':
      return ['/]', '\\]']
    case '[':
      return [']']
    case '(':
      return [')']
    case '{':
      return ['}']
    case '>':
      return [']']
    default:
      return []
  }
}

function mapShapeName(raw: string): { shape: ShapeKind; pill?: boolean } {
  const name = raw.trim().toLowerCase().replace(/[_ ]+/g, '-')
  if (['stadium', 'terminal', 'pill'].includes(name)) return { shape: 'roundRect', pill: true }
  if (['rounded', 'event'].includes(name)) return { shape: 'roundRect' }
  if (['circle', 'doublecircle'].includes(name)) return { shape: 'ellipse' }
  if (['diam', 'diamond', 'decision', 'rhombus', 'question'].includes(name)) return { shape: 'diamond' }
  if (['hex', 'hexagon', 'prepare'].includes(name)) return { shape: 'hexagon' }
  if (['cyl', 'cylinder', 'database', 'db'].includes(name)) return { shape: 'cylinder' }
  if (['lean-r', 'lean-right', 'parallelogram', 'lean-l', 'lean-left', 'trapezoid', 'inv-trapezoid', 'trap'].includes(name)) {
    return { shape: 'parallelogram' }
  }
  if (['doc', 'document', 'flag'].includes(name)) return { shape: 'document' }
  if (['rect', 'process', 'proc', 'rectangle', 'square', 'subprocess', 'subproc', 'fr-rect', 'subroutine'].includes(name)) {
    return { shape: 'rect' }
  }
  return { shape: 'roundRect' }
}

function scanFlowNodeLine(line: string, target: Map<string, SourceNodeInfo>): void {
  const masked = maskLineForScan(line)
  const re = /([A-Za-z0-9_\u0080-\uFFFF][A-Za-z0-9_.\-\u0080-\uFFFF]*)\s*(\(\(\(|\(\(|\(\[|\[\[|\[\(|\[\/|\[\\|\{\{|\[|\{|\(|>)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(masked))) {
    const prev = m.index > 0 ? line[m.index - 1]! : ''
    if (prev && /[A-Za-z0-9_.\-\u0080-\uFFFF]/.test(prev)) continue
    const id = m[1]!
    const opener = m[2]!
    const contentStart = m.index + m[0].length
    const closers = closersForOpener(opener)
    const closing = findClosing(line, contentStart, closers)
    if (!closing) {
      re.lastIndex = contentStart
      continue
    }
    const style = shapeFromFlowOpener(opener)
    if (!style) {
      re.lastIndex = closing.index + closing.closer.length
      continue
    }
    const label = cleanLabelText(line.slice(contentStart, closing.index)) || id
    target.set(id, { shape: style.shape, label, pill: style.pill })
    re.lastIndex = closing.index + closing.closer.length
  }

  // 新语法 A@{ shape: rounded, label: "文本" }
  const dataRe = /([A-Za-z0-9_\u0080-\uFFFF][A-Za-z0-9_.\-\u0080-\uFFFF]*)\s*@\{([^}]*)\}/g
  while ((m = dataRe.exec(masked))) {
    const id = m[1]!
    const body = line.slice(m.index + id.length, m.index + m[0].length)
    const shapeMatch = /shape\s*:\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))/i.exec(body)
    if (!shapeMatch) continue
    const shapeName = shapeMatch[1] ?? shapeMatch[2] ?? shapeMatch[3] ?? 'rect'
    const labelMatch = /label\s*:\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/i.exec(body)
    const label = cleanLabelText(labelMatch?.[1] ?? labelMatch?.[2] ?? labelMatch?.[3] ?? '') || id
    const mapped = mapShapeName(shapeName)
    target.set(id, { shape: mapped.shape, label, pill: mapped.pill })
  }
}

function parseFlowchartSourceNodes(source: string): Map<string, SourceNodeInfo> {
  const result = new Map<string, SourceNodeInfo>()
  let headerSeen = false
  for (const rawLine of stripFrontmatter(source.split(/\r?\n/))) {
    const line = stripFlowComment(rawLine)
    const t = line.trim()
    if (!t || t.startsWith('%%')) continue
    if (!headerSeen) {
      if (!/^(flowchart|graph|flowchart-elk)\b/i.test(t)) return result
      headerSeen = true
      continue
    }
    if (/^(subgraph|end\b|classDef\b|class\b|style\b|linkStyle\b|click\b|direction\b|accTitle\b|accDescr\b|title\b)/i.test(t)) {
      continue
    }
    scanFlowNodeLine(line, result)
  }
  return result
}

// ---------- SVG 节点与连线 ----------

interface RawNode {
  key: string
  x: number
  y: number
  w: number
  h: number
  label: string
  shape: ShapeKind
  pill?: boolean
}

interface RawEdge {
  rawId: string
  points: Point[]
  arrowStart: boolean
  arrowEnd: boolean
  dash: boolean
  thick: boolean
  label: string
}

function deriveNodeKey(rawId: string, svgId: string, sourceIds: string[]): string {
  let id = rawId
  if (svgId && id.startsWith(`${svgId}-`)) id = id.slice(svgId.length + 1)
  else if (svgId && id.startsWith(svgId)) id = id.slice(svgId.length)

  if (sourceIds.length > 0) {
    const stripped = id.replace(/^flowchart-/, '')
    let best = ''
    for (const sourceId of sourceIds) {
      if (
        stripped === sourceId ||
        (stripped.startsWith(`${sourceId}-`) && /^\d+$/.test(stripped.slice(sourceId.length + 1)))
      ) {
        if (sourceId.length > best.length) best = sourceId
      }
    }
    if (best) return best
  }

  id = id
    .replace(/^flowchart-/, '')
    .replace(/^state-/, '')
    .replace(/^classId-/, '')
    .replace(/^class-/, '')
  id = id.replace(/-\d+$/, '')
  return id || rawId || 'node'
}

function inferNodeShape(group: XmlEl, width: number, height: number): ShapeKind {
  const primitives = collectShapePrimitives(group)
  const tags = new Set(primitives.map(el => el.tag))
  if (tags.has('polygon')) {
    const polygon = primitives.find(el => el.tag === 'polygon')!
    const count = parseNumbers(polygon.attrs.points ?? '').length / 2
    if (count === 4) return 'diamond'
    if (count === 6) return 'hexagon'
    if (count === 3) return 'triangle'
    return 'roundRect'
  }
  if (tags.has('circle') || tags.has('ellipse')) return 'ellipse'
  if (tags.has('rect')) {
    const rects = primitives.filter(el => el.tag === 'rect')
    const rounded = rects.some(el => {
      const rx = Number(el.attrs.rx)
      const ry = Number(el.attrs.ry)
      return (Number.isFinite(rx) && rx > 0.5) || (Number.isFinite(ry) && ry > 0.5)
    })
    return rounded ? 'roundRect' : 'rect'
  }
  if (tags.has('path')) {
    const paths = primitives.filter(el => el.tag === 'path')
    const linearRect = paths.some(el => /^[Mm][\s\S]*[LlHhVvZz]/.test(el.attrs.d ?? '') && !/[CcQqSsTtAa]/.test(el.attrs.d ?? ''))
    if (linearRect) return 'rect'
    const curved = paths.some(el => /[CcQqSsTt]/.test(el.attrs.d ?? ''))
    if (curved && Math.abs(width - height) <= Math.max(4, Math.min(width, height) * 0.35)) {
      return 'ellipse'
    }
    return 'roundRect'
  }
  return 'roundRect'
}

function decodeBase64(text: string): string | null {
  try {
    const cleaned = text.trim()
    if (!cleaned) return null
    if (typeof Buffer !== 'undefined') return Buffer.from(cleaned, 'base64').toString('utf8')
    const binary = atob(cleaned)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
}

function decodePoints(raw: string | undefined): Point[] {
  if (!raw) return []
  const text = decodeBase64(raw)
  if (!text) return []
  try {
    const parsed = JSON.parse(text) as unknown
    if (!Array.isArray(parsed)) return []
    const out: Point[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const x = Number((item as { x?: unknown }).x)
      const y = Number((item as { y?: unknown }).y)
      if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x, y })
    }
    return out
  } catch {
    return []
  }
}

function pathEndpoints(d: string): Point[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? []
  const points: Point[] = []
  let i = 0
  let cmd = ''
  let cx = 0
  let cy = 0
  while (i < tokens.length) {
    const token = tokens[i]!
    if (/^[a-zA-Z]$/.test(token)) {
      cmd = token
      i += 1
      if (cmd === 'Z' || cmd === 'z') continue
    }
    if (!cmd) {
      i += 1
      continue
    }
    const upper = cmd.toUpperCase()
    const rel = cmd !== upper
    const ox = rel ? cx : 0
    const oy = rel ? cy : 0
    const need = upper === 'M' || upper === 'L' || upper === 'T' ? 2 : upper === 'C' ? 6 : upper === 'S' || upper === 'Q' ? 4 : upper === 'H' || upper === 'V' ? 1 : 2
    if (i + need > tokens.length) break
    let x = cx
    let y = cy
    if (upper === 'H') {
      x = Number(tokens[i]) + (rel ? cx : 0)
      i += 1
    } else if (upper === 'V') {
      y = Number(tokens[i]) + (rel ? cy : 0)
      i += 1
    } else {
      x = Number(tokens[i + need - 2]) + ox
      y = Number(tokens[i + need - 1]) + oy
      i += need
    }
    if (Number.isFinite(x) && Number.isFinite(y)) {
      cx = x
      cy = y
      if (upper === 'M' || upper === 'L' || upper === 'C' || upper === 'S' || upper === 'Q' || upper === 'T') {
        points.push({ x, y })
      }
    }
  }
  if (points.length >= 2) return [points[0]!, points[points.length - 1]!]
  return points
}

function simplifyPolyline(points: Point[]): Point[] {
  let pts: Point[] = []
  for (const p of points) {
    const last = pts[pts.length - 1]
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 0.75) pts.push(p)
  }
  let changed = true
  while (changed && pts.length > 2) {
    changed = false
    for (let i = 1; i < pts.length - 1; i += 1) {
      const a = pts[i - 1]!
      const b = pts[i]!
      const c = pts[i + 1]!
      const dx = c.x - a.x
      const dy = c.y - a.y
      const len = Math.hypot(dx, dy)
      const dist = len === 0 ? Math.hypot(b.x - a.x, b.y - a.y) : Math.abs(dy * b.x - dx * b.y + c.x * a.y - c.y * a.x) / len
      if (dist <= 0.75) {
        pts.splice(i, 1)
        changed = true
        break
      }
    }
  }
  return pts
}

function pointRectDistance(p: Point, rect: { x: number; y: number; w: number; h: number }): number {
  const dx = p.x < rect.x ? rect.x - p.x : p.x > rect.x + rect.w ? p.x - rect.x - rect.w : 0
  const dy = p.y < rect.y ? rect.y - p.y : p.y > rect.y + rect.h ? p.y - rect.y - rect.h : 0
  return Math.hypot(dx, dy)
}

function fuzzy(v: number): number {
  return Math.round(v * 100) / 100
}

function positive(v: number, fallback: number): number {
  return Number.isFinite(v) && v > 0 ? v : fallback
}

/** 把 Mermaid SVG + 源码转换成交互式 iDraw 画布文档 */
export function convertMermaidSvgToCanvas(source: string, svg: string, dark = false): CanvasDoc {
  const parsed = parseXml(svg)
  const svgEl = findAll(parsed, el => el.tag === 'svg')[0]
  if (!svgEl) throw new Error('Mermaid 输出里没有 SVG 根节点。')
  const svgId = svgEl.attrs.id ?? ''

  const sourceNodes = parseFlowchartSourceNodes(source)
  const sourceByLabel = new Map<string, SourceNodeInfo>()
  const labelCounts = new Map<string, number>()
  for (const info of sourceNodes.values()) {
    const label = cleanLabelText(info.label)
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
  }
  for (const info of sourceNodes.values()) {
    const label = cleanLabelText(info.label)
    if (label && labelCounts.get(label) === 1) sourceByLabel.set(label, info)
  }
  const sourceIds = [...sourceNodes.keys()]

  const nodeGroups = findAll(
    svgEl,
    el => el.tag === 'g' && (hasClass(el, 'node') || hasClass(el, 'rough-node')) && !hasClass(el, 'cluster')
  )

  const nodes: RawNode[] = []
  const nodeByKey = new Map<string, RawNode>()
  for (const group of nodeGroups) {
    const t = parseTranslate(group.attrs.transform)
    const svgLabel = extractText(group)
    const rawId = group.attrs.id ?? ''
    const keyBase = deriveNodeKey(rawId, svgId, sourceIds)
    const sourceInfo = sourceNodes.get(keyBase) ?? sourceByLabel.get(svgLabel)
    const label = svgLabel || sourceInfo?.label || ''

    let box = nodeShapeBBox(group)
    if (!box) {
      const fo = findAll(group, el => el.tag === 'foreignobject')[0]
      const w = positive(Number(fo?.attrs.width), 120)
      const h = positive(Number(fo?.attrs.height), 48)
      box = { minX: -w / 2, minY: -h / 2, maxX: w / 2, maxY: h / 2 }
    }
    let w = box.maxX - box.minX
    let h = box.maxY - box.minY
    if (!Number.isFinite(w) || w < 4) {
      w = 120
      box = { ...box, minX: (box.minX + box.maxX) / 2 - w / 2, maxX: (box.minX + box.maxX) / 2 + w / 2 }
    }
    if (!Number.isFinite(h) || h < 4) {
      h = 48
      box = { ...box, minY: (box.minY + box.maxY) / 2 - h / 2, maxY: (box.minY + box.maxY) / 2 + h / 2 }
    }
    const shape = sourceInfo?.shape ?? inferNodeShape(group, w, h)
    const x = t.x + box.minX
    const y = t.y + box.minY
    let key = keyBase
    let dup = 2
    while (nodeByKey.has(key)) {
      key = `${keyBase}_${dup}`
      dup += 1
    }
    const node: RawNode = {
      key,
      x,
      y,
      w,
      h,
      label,
      shape,
      pill: sourceInfo?.pill
    }
    nodes.push(node)
    nodeByKey.set(key, node)
  }

  if (nodes.length === 0) {
    throw new Error('没有在 Mermaid 图表里找到可转换的节点。')
  }

  const labelMap = new Map<string, string>()
  for (const el of findAll(svgEl, item => hasClass(item, 'label') && typeof item.attrs['data-id'] === 'string')) {
    const id = el.attrs['data-id']!
    const text = extractText(el)
    if (text) labelMap.set(id, text)
  }

  const rawEdges: RawEdge[] = []
  for (const path of findAll(svgEl, el => el.tag === 'path' && (el.attrs['data-et'] === 'edge' || el.attrs['data-edge'] === 'true'))) {
    const tokens = classTokens(path)
    const style = path.attrs.style ?? ''
    if (
      tokens.includes('edge-thickness-invisible') ||
      tokens.includes('invisible') ||
      /(?:^|;)\s*stroke\s*:\s*(?:none|transparent)\b/i.test(style) ||
      /^(?:none|transparent)$/i.test(path.attrs.stroke ?? '')
    ) {
      continue
    }
    const rawId = path.attrs['data-id'] || path.attrs.id || ''
    let points = decodePoints(path.attrs['data-points'])
    if (points.length < 2) points = pathEndpoints(path.attrs.d ?? '')
    if (points.length < 2) continue
    const markerStart = path.attrs['marker-start'] ?? ''
    const markerEnd = path.attrs['marker-end'] ?? ''
    rawEdges.push({
      rawId,
      points,
      arrowStart: !!markerStart && !/^none$/i.test(markerStart.trim()),
      arrowEnd: !!markerEnd && !/^none$/i.test(markerEnd.trim()),
      dash: tokens.includes('edge-pattern-dashed') || tokens.includes('edge-pattern-dotted') || tokens.includes('note-edge'),
      thick: tokens.includes('edge-thickness-thick'),
      label: labelMap.get(rawId) ?? ''
    })
  }

  // 内容整体平移到页面左上角附近
  let bounds: BBox | null = null
  for (const node of nodes) {
    bounds = unionBox(bounds, { minX: node.x, minY: node.y, maxX: node.x + node.w, maxY: node.y + node.h })
  }
  for (const edge of rawEdges) {
    for (const p of edge.points) {
      bounds = unionBox(bounds, { minX: p.x, minY: p.y, maxX: p.x, maxY: p.y })
    }
  }
  const offsetX = 60 - (bounds?.minX ?? 0)
  const offsetY = 60 - (bounds?.minY ?? 0)

  const doc = emptyDoc()
  const outputId = new Map<string, string>()
  nodes.forEach((node, index) => {
    const id = `n${index + 1}`
    outputId.set(node.key, id)
    const style = defaultNodeStyle()
    // 与 iDraw 新建节点一致:默认不填充,靠描边识别;深色主题下跟随主题用浅色
    // 描边/文字,避免白底黑字在暗色无限画布上格格不入。fill=none 还会让画布
    // 渲染层自动把默认文字色适配当前主题(见 render.ts 的 canvas-node-autotext)。
    style.fill = 'none'
    if (dark) {
      style.stroke = DARK_NODE_DEFAULTS.stroke
      style.color = DARK_NODE_DEFAULTS.color
    }
    if (node.pill) style.radius = 999
    if (!node.label && Math.max(node.w, node.h) <= 24) {
      // stateDiagram 的起始 / 结束点:实心小圆点
      const marker = dark ? '#ececf1' : '#1f2328'
      style.fill = marker
      style.stroke = marker
    }
    const canvasNode: CanvasNode = {
      id,
      shape: node.shape,
      x: fuzzy(node.x + offsetX),
      y: fuzzy(node.y + offsetY),
      w: fuzzy(node.w),
      h: fuzzy(node.h),
      text: node.label,
      style
    }
    doc.nodes.push(canvasNode)
  })

  const nodeRects = nodes.map(node => ({
    key: node.key,
    id: outputId.get(node.key)!,
    x: node.x,
    y: node.y,
    w: node.w,
    h: node.h
  }))

  const nodeKeys = new Set(nodes.map(node => node.key))

  /**
   * 解析 Mermaid 边 id 里的起止节点。
   *
   * 不能按「前缀 startsWith 某个节点组合」匹配:`A1 -.- A1_desc` 的边 id 是
   * `L_A1_A1_desc_0`,节点 A1 与 A1_desc 都合法时,先匹配到 `L_A1_A1_` 会把
   * 它误判成 A1 的自环。这里先剥掉计数后缀 L_/id_ 前缀,再在所有下划线的
   * 切分点里找**两边都精确等于节点 id** 的那个切分。
   */
  const parseEndsById = (rawId: string): { from: string; to: string } | null => {
    if (!rawId) return null
    const splitPair = (text: string): { from: string; to: string } | null => {
      let best: { from: string; to: string } | null = null
      for (let i = 1; i < text.length - 1; i += 1) {
        if (text[i] !== '_') continue
        const from = text.slice(0, i)
        const to = text.slice(i + 1)
        if (!nodeKeys.has(from) || !nodeKeys.has(to)) continue
        if (!best || from.length > best.from.length) best = { from, to }
      }
      return best
    }
    const withCounter = /^([\s\S]+)_(\d+)$/.exec(rawId)
    if (withCounter) {
      const base = withCounter[1]!
      const prefixed = base.startsWith('L_')
        ? base.slice(2)
        : base.startsWith('id_')
          ? base.slice(3)
          : base
      const hit = splitPair(prefixed) ?? splitPair(base)
      if (hit) return hit
    }
    if (rawId.startsWith('L_')) {
      const hit = splitPair(rawId.slice(2))
      if (hit) return hit
    }
    if (rawId.startsWith('id_')) {
      const hit = splitPair(rawId.slice(3))
      if (hit) return hit
    }
    const plain = splitPair(rawId)
    if (plain) return plain
    for (const sep of ['->', '-']) {
      let index = -1
      while ((index = rawId.indexOf(sep, index + 1)) >= 0) {
        const from = rawId.slice(0, index)
        const to = rawId.slice(index + sep.length)
        if (nodeKeys.has(from) && nodeKeys.has(to)) return { from, to }
      }
    }
    return null
  }

  const nearestKey = (p: Point): string | null => {
    let best: string | null = null
    let bestScore = Number.POSITIVE_INFINITY
    for (const rect of nodeRects) {
      const dist = pointRectDistance(p, rect)
      if (dist > 32) continue
      const centerDist = Math.hypot(p.x - (rect.x + rect.w / 2), p.y - (rect.y + rect.h / 2))
      const score = dist + centerDist * 0.001
      if (score < bestScore) {
        bestScore = score
        best = rect.key
      }
    }
    return best
  }

  const makeEnd = (p: Point, key: string | null): EdgeEnd => {
    if (!key) {
      return { node: null, anchor: 'free', x: fuzzy(p.x + offsetX), y: fuzzy(p.y + offsetY) }
    }
    const rect = nodeRects.find(item => item.key === key)!
    const rx = (p.x - rect.x) / rect.w
    const ry = (p.y - rect.y) / rect.h
    if (rx > -0.35 && rx < 1.35 && ry > -0.35 && ry < 1.35) {
      return {
        node: rect.id,
        anchor: 'free',
        x: Math.min(1, Math.max(0, rx)),
        y: Math.min(1, Math.max(0, ry))
      }
    }
    return { node: rect.id, anchor: 'auto', x: 0, y: 0 }
  }

  rawEdges.forEach((raw, index) => {
    const first = raw.points[0]!
    const last = raw.points[raw.points.length - 1]!
    const byId = parseEndsById(raw.rawId)
    let fromKey: string | null = byId?.from ?? null
    let toKey: string | null = byId?.to ?? null
    if (!fromKey) fromKey = nearestKey(first)
    if (!toKey) toKey = nearestKey(last)
    if (!fromKey && !toKey && raw.points.length < 2) return

    const simplified = simplifyPolyline(raw.points)
    const interior = simplified.slice(1, -1).map(p => ({ x: p.x + offsetX, y: p.y + offsetY }))

    const style = defaultEdgeStyle()
    if (dark) {
      style.stroke = DARK_EDGE_DEFAULTS.stroke
      style.color = DARK_EDGE_DEFAULTS.color
    }
    if (raw.thick) style.strokeWidth = 2.5
    if (raw.dash) style.dash = true

    const arrow: CanvasEdge['arrow'] =
      raw.arrowStart && raw.arrowEnd
        ? 'both'
        : raw.arrowStart
          ? 'start'
          : raw.arrowEnd
            ? 'end'
            : 'none'

    const edge: CanvasEdge = {
      id: `e${index + 1}`,
      from: makeEnd(first, fromKey),
      to: makeEnd(last, toKey),
      routing: 'orthogonal',
      arrow,
      arrowStyle: 'solid',
      arrowSize: 9,
      label: raw.label,
      style
    }
    if (interior.length > 0) {
      edge.waypoints = interior.map(p => ({ x: fuzzy(p.x), y: fuzzy(p.y) }))
    }
    doc.edges.push(edge)
  })

  return doc
}
