/**
 * iDraw 的 iMark 插件入口。
 *
 * 插件只做两件事:
 *   1. 把 iMark 专用的插件页面放进一个编辑区标签页（presentation: 'tab'）,
 *      与文件标签并列,标题与未保存圆点都由 iMark 的标签栏绘制;
 *   2. 用 iMark 的扩展 API 实现 webview 需要的文件/对话框能力。
 *
 * 画布引擎、SVG 序列化、撤销栈都在 webview 里,宿主进程不碰场景对象。
 * 插件外壳与独立版分开,但共用 `src/engine` / `src/editor`,画布行为只有一套。
 */
import * as imark from 'imark'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { serializeCanvas } from '../src/engine/serialize'
import {
  HOST_CONFIG,
  HOST_CORE_CHANGED,
  HOST_LOAD,
  HOST_MENU,
  HOST_NEW,
  HOST_OPEN,
  HOST_RENAME,
  HOST_REQUEST,
  HOST_RESPONSE,
  type HostMethod
} from '../src/shared/hostBridge'
import type {
  CanvasEditorConfig,
  CoreDocument,
  CoreStatus,
  DiscardChoice,
  DocumentStateReport,
  MenuCommand,
  SaveFileDialogOptions
} from '../src/shared/api'
import { CoreClient } from '../src/core/client'
import { launchCanvasInApp, openCanvasWithDefaultApp, resolveIdrawApp } from './launcher'
import {
  convertMermaidSvgToCanvas,
  extractMermaidBlocks,
  extractRenderedMermaidSvg,
  mermaidKindLabel,
  type MermaidBlock
} from './mermaidImport'

const VIEW_TYPE = 'idraw.canvas'

const CMD_OPEN = 'idraw.canvas.open'
const CMD_NEW = 'idraw.canvas.new'
const CMD_INSERT = 'idraw.canvas.insert'
const CMD_RENAME = 'idraw.canvas.rename'
const CMD_DELETE = 'idraw.canvas.delete'
const CMD_FROM_MERMAID = 'idraw.canvas.fromMermaid'
const CMD_SAVE = 'idraw.canvas.save'
const CMD_SAVE_AS = 'idraw.canvas.saveAs'
const CMD_EXPORT_PNG = 'idraw.canvas.exportPng'
const CMD_UNDO = 'idraw.canvas.undo'
const CMD_REDO = 'idraw.canvas.redo'

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'out',
  'dist',
  'build',
  '.cache',
  '.idea',
  '.vscode'
])
const MAX_SVG_ITEMS = 800

interface CanvasPickItem extends imark.QuickPickItem {
  path?: string
  manual?: boolean
}

interface MermaidPickItem extends imark.QuickPickItem {
  index?: number
}


interface DocState {
  path: string | null
  name: string
  dirty: boolean
  text?: string
  docId?: string
}

/** 由 Mermaid 转换出来、先以未命名画布打开、首次手动保存时再自动命名的画布 */
interface PendingCanvas {
  loadId: string
  /** webview 已经载入这份未落盘内容(报告带回了匹配的 loadId) */
  accepted: boolean
  baseName: string
  source: string
  blockStart: number
  docUri: string | null
  docPath: string | null
  hasEditor: boolean
  keepSource: boolean
}

interface TextEdit {
  from: number
  to: number
  text: string
}

const INVALID_CANVAS_NAME = /[\\/:*?"<>|]/
const RESERVED_CANVAS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'
const MARKDOWN_EXT = /\.(?:md|markdown|mdown|txt)$/i

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function normalizeRel(value: string): string | null {
  const parts = value
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter(part => part.length > 0 && part !== '.')
  if (parts.length === 0) return null
  if (parts.some(part => part === '..')) return null
  return parts.join('/')
}

function withExtension(value: string, kind: 'svg' | 'png'): string {
  const ext = kind === 'png' ? '.png' : '.svg'
  return value.toLowerCase().endsWith(ext) ? value : value + ext
}

function inside(root: string, target: string): string | null {
  const rel = relative(root, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(/[/\\]/).join('/')
}

/** 校验用户输入的画布文件名(可省略 `.svg`),与独立版仓库侧栏保持同一套规则 */
function checkCanvasName(raw: string): { ok: true; name: string } | { ok: false; error: string } {
  const base = raw.trim().replace(/\.svg$/i, '')
  if (!base) return { ok: false, error: '请输入画布名称' }
  if (base.startsWith('.') || INVALID_CANVAS_NAME.test(base)) {
    return { ok: false, error: '名称不能包含 \\ / : * ? " < > | 等字符' }
  }
  const name = `${base}.svg`
  if (RESERVED_CANVAS_NAME.test(name)) {
    return { ok: false, error: `“${name}”是系统保留名称，请换一个` }
  }
  if (name.length > 120) return { ok: false, error: '画布名称过长' }
  return { ok: true, name }
}

function samePath(a: string, b: string): boolean {
  const ra = resolve(a)
  const rb = resolve(b)
  return CASE_INSENSITIVE_FS ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

/**
 * 找出 Markdown 文本里指向旧画布路径的图片 / 链接语法,并给出改名后的编辑。
 * 只替换确实解析到 fromPath 的目标,并保留 `<>` 包法与 alt 文本(alt 恰好是
 * 旧文件名时一并改成新文件名)。
 */
function canvasReferenceEdits(
  text: string,
  docPath: string,
  fromPath: string,
  toPath: string
): TextEdit[] {
  const dir = dirname(docPath)
  const newRel = relative(dir, toPath).split(/[\\/]/).join('/')
  const oldBase = basename(fromPath).replace(/\.svg$/i, '')
  const newBase = basename(toPath).replace(/\.svg$/i, '')
  const pointsToOld = (dest: string): boolean => {
    let decoded = dest
    try {
      decoded = decodeURIComponent(dest)
    } catch {
      /* 保留原样,下面按原字符串解析 */
    }
    return samePath(resolve(dir, decoded.replace(/\\/g, '/')), fromPath)
  }
  const edits: TextEdit[] = []
  const pattern = /(!?)\[([^\]]*)\]\((\s*)(<[^>\n]+>|[^)\s]+)(\s*)\)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text))) {
    const bang = match[1] ?? ''
    const alt = match[2] ?? ''
    const lead = match[3] ?? ''
    const rawDest = match[4] ?? ''
    const trail = match[5] ?? ''
    const wasWrapped = rawDest.startsWith('<') && rawDest.endsWith('>')
    const dest = wasWrapped ? rawDest.slice(1, -1) : rawDest
    if (!pointsToOld(dest)) continue
    const wrapped = wasWrapped || /[\s()]/.test(newRel)
    const nextDest = wrapped ? `<${newRel}>` : newRel
    const nextAlt = alt === oldBase ? newBase : alt
    edits.push({
      from: match.index,
      to: match.index + match[0].length,
      text: `${bang}[${nextAlt}](${lead}${nextDest}${trail})`
    })
  }
  return edits
}

/**
 * 删除指向某张画布的图片 / 链接语法:文件名本身要没了,引用留着只会显示破图。
 */
function canvasReferenceRemovalEdits(
  text: string,
  docPath: string,
  targetPath: string
): TextEdit[] {
  const dir = dirname(docPath)
  const pointsToTarget = (dest: string): boolean => {
    let decoded = dest
    try {
      decoded = decodeURIComponent(dest)
    } catch {
      /* 保留原样,下面按原字符串解析 */
    }
    return samePath(resolve(dir, decoded.replace(/\\/g, '/')), targetPath)
  }
  const edits: TextEdit[] = []
  const pattern = /(!?)\[([^\]]*)\]\((\s*)(<[^>\n]+>|[^)\s]+)(\s*)\)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text))) {
    const rawDest = match[4] ?? ''
    const dest = rawDest.startsWith('<') && rawDest.endsWith('>') ? rawDest.slice(1, -1) : rawDest
    if (!pointsToTarget(dest)) continue
    edits.push({ from: match.index, to: match.index + match[0].length, text: '' })
  }
  return edits
}

export class CanvasPlugin {
  private panel: imark.WebviewPanel | null = null
  private readonly docs = new WeakMap<imark.WebviewPanel, DocState>()
  private readonly pendingCanvas = new WeakMap<imark.WebviewPanel, PendingCanvas>()
  private lastDoc: DocState | null = null
  private loadSeq = 0
  private disposed = false
  private readonly core: CoreClient

  constructor(private readonly context: imark.ExtensionContext) {
    this.core = new CoreClient({
      appName: 'iMark',
      appVersion: '1.1.0',
      sourcePath: context.asAbsolutePath('core.js'),
      executable: process.execPath
    })
  }

  start(): void {
    this.core.onEvent(({ event, data }) => {
      if (event === 'documentUpdated') this.broadcastCoreChanged(data as CoreDocument)
    })
    // 插件随 onStartupFinished 激活:如果 iMark 是第一个启动的应用,由这里拉起共享核心;
    // 如果 iDraw 已经在运行,则直接连接它提供的同一份核心服务。
    void this.core.start().catch(err => {
      console.error('[iDraw] 共享核心服务连接失败:', err)
    })
    this.context.subscriptions.push(
      imark.commands.registerCommand(CMD_OPEN, (args?: unknown) => this.openCommand(args)),
      imark.commands.registerCommand(CMD_NEW, () => this.newCommand()),
      imark.commands.registerCommand(CMD_INSERT, (args?: unknown) => this.insertCommand(args)),
      imark.commands.registerCommand(CMD_RENAME, (args?: unknown) => this.renameCommand(args)),
      imark.commands.registerCommand(CMD_DELETE, (args?: unknown) => this.deleteCommand(args)),
      imark.commands.registerCommand(CMD_FROM_MERMAID, (args?: unknown) =>
        this.fromMermaidCommand(args)
      ),
      imark.commands.registerCommand(CMD_SAVE, () => this.sendMenu('file:save')),
      imark.commands.registerCommand(CMD_SAVE_AS, () => this.sendMenu('file:save-as')),
      imark.commands.registerCommand(CMD_EXPORT_PNG, () => this.sendMenu('file:export-png')),
      imark.commands.registerCommand(CMD_UNDO, () => this.sendMenu('edit:undo')),
      imark.commands.registerCommand(CMD_REDO, () => this.sendMenu('edit:redo')),
      imark.window.registerWebviewPanelSerializer(VIEW_TYPE, {
        deserializeWebviewPanel: async (panel, state) => this.restorePanel(panel, state)
      }),
      imark.workspace.onDidChangeConfiguration(event => {
        if (!event.affectsConfiguration('idraw.canvas')) return
        this.pushConfig()
      })
    )
  }

  private pushConfig(): void {
    const panel = this.panel
    if (!panel) return
    void panel.webview.postMessage({ type: HOST_CONFIG, config: this.editorConfig() })
  }

  /** 扩展设置里的画布编辑器配置(自动保存开关与间隔) */
  private editorConfig(): CanvasEditorConfig {
    let autoSave = true
    let autoSaveDelay = 1
    try {
      const conf = imark.workspace.getConfiguration('idraw.canvas')
      autoSave = conf.get<boolean>('autoSave', true) !== false
      const raw = Number(conf.get<number>('autoSaveDelay', 1))
      if (Number.isFinite(raw)) {
        autoSaveDelay = Math.min(60, Math.max(1, Math.round(raw)))
      }
    } catch {
      /* 读配置失败按默认值:启用自动保存、1 秒 */
    }
    return { autoSave, autoSaveDelay }
  }

  async deactivate(): Promise<void> {
    this.disposed = true
    // 应用退出时面板可能没机会走关闭确认;把最后一份草稿写盘,下次可手动恢复
    if (this.lastDoc?.dirty && this.lastDoc.text) {
      await this.writeRecovery(this.lastDoc).catch(() => undefined)
    }
    this.core.stop()
  }

  private broadcastCoreChanged(document: CoreDocument): void {
    const panel = this.panel
    if (!panel) return
    void panel.webview.postMessage({ type: HOST_CORE_CHANGED, document })
  }

  private async coreStatus(): Promise<CoreStatus> {
    try {
      const stats = await this.core.request<{
        pid: number
        coreVersion: string
        clients: number
        documents: number
      }>('stats')
      return { connected: true, ...stats }
    } catch (err) {
      return { connected: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ---------- 命令 ----------

  private async openCommand(rawArgs?: unknown): Promise<void> {
    // 笔记图片右上角的「在画布中打开」带着文件路径直接进来;命令面板没有参数,
    // 仍然弹出选择器。
    const direct = str(asRecord(rawArgs).path)
    if (direct) {
      if (!isAbsolute(direct) || !/\.svg$/i.test(direct)) {
        await imark.window.showWarningMessage('只能打开 SVG 画布。')
        return
      }
      if (!(await this.exists(direct))) {
        await imark.window.showWarningMessage(`找不到文件：${direct}`)
        return
      }
      // 打开已有画布与「Mermaid 转为画布」共用「打开画布 → 打开方式」:
      // 选择「在 iDraw 打开」时交给独立应用,否则内嵌面板。
      await this.openCanvasByMode(direct)
      return
    }
    const path = await this.pickCanvas()
    if (!path) return
    await this.openCanvasByMode(path)
  }

  /**
   * Mermaid 转为画布。
   *
   * 当前文档里光标所在的 Mermaid 代码块(没有就只有一个代码块,或让用户选)
   * 交给 iMark 渲染器出 SVG,再转换成带 data-idraw-* 的标准画布文件写进仓库
   * `.assets/`,把原代码块替换成图片引用,最后按用户选择内嵌打开或用 iDraw
   * 独立应用打开。渲染留在编辑器里,插件只读它渲染好的 SVG。
   */
  private async fromMermaidCommand(rawArgs?: unknown): Promise<void> {
    const args = asRecord(rawArgs)
    const argSource = str(args.source)
    const argName = str(args.name).trim()
    const argMode = str(args.mode)
    const argPos =
      typeof args.pos === 'number' && Number.isFinite(args.pos) ? args.pos : null
    const keepSource = args.replace === false
    const editor = imark.window.activeTextEditor

    let block: MermaidBlock | null = null
    let source = argSource
    if (source) {
      // 从 Mermaid 卡片右上角按钮进来时带着源码和位置:按位置找到原代码块,
      // 后面写盘成功后才能把它替换成图片引用;位置不可用时退回源码匹配。
      if (editor) {
        const blocks = extractMermaidBlocks(editor.document.getText())
        const byPos =
          argPos !== null
            ? blocks.find(item => argPos >= item.startOffset && argPos <= item.endOffset)
            : undefined
        const bySource = blocks.find(item => item.source === source)
        block = byPos ?? bySource ?? null
        if (block) source = block.source
      }
    } else {
      if (!editor) {
        await imark.window.showWarningMessage(
          '请先把光标放到包含 Mermaid 代码块的 Markdown 文档里，再运行这个命令。'
        )
        return
      }
      const doc = editor.document
      const blocks = extractMermaidBlocks(doc.getText())
      if (blocks.length === 0) {
        await imark.window.showWarningMessage('当前文档里没有 Mermaid 代码块。')
        return
      }
      const cursor = doc.offsetAt(editor.selection.active)
      const hit = blocks.find(item => cursor >= item.startOffset && cursor <= item.endOffset)
      if (hit) {
        block = hit
      } else if (blocks.length === 1) {
        block = blocks[0]!
      } else {
        const choices: MermaidPickItem[] = blocks.map((item, index) => ({
          label: `第 ${item.startLine + 1} 行 · ${mermaidKindLabel(item.source)}`,
          description: this.mermaidPreview(item.source),
          index
        }))
        const picked = await imark.window.showQuickPick<MermaidPickItem>(choices, {
          title: '选择 Mermaid 图表',
          placeHolder: '文档里有多个 Mermaid 代码块，选择要转换的一个'
        })
        if (typeof picked?.index !== 'number') return
        block = blocks[picked.index] ?? null
      }
      if (!block) return
      source = block.source
    }

    let svg: string
    try {
      const fence = '`````mermaid\n' + source.replace(/\n+$/, '') + '\n`````'
      const html = await imark.imark.renderMarkdown(fence)
      svg = extractRenderedMermaidSvg(html)
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      await imark.window.showErrorMessage(
        text.startsWith('Mermaid 渲染失败') ? text : `Mermaid 渲染失败：${text}`
      )
      return
    }

    let outline: string
    try {
      const theme = imark.window.activeColorTheme.kind
      const dark = theme === imark.ColorThemeKind.Dark || theme === imark.ColorThemeKind.HighContrast
      const canvasDoc = convertMermaidSvgToCanvas(source, svg, dark)
      outline = serializeCanvas(canvasDoc)
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      await imark.window.showErrorMessage(`转换 Mermaid 为画布失败：${text}`)
      return
    }

    // 直接按扩展设置里选好的「打开方式」进入画布,不再弹窗询问
    const mode: 'embedded' | 'app' =
      argMode === 'app' ? 'app' : argMode === 'embedded' ? 'embedded' : this.openModeSetting()

    const root = this.workspaceRoot()
    if (!root) {
      await imark.window.showWarningMessage(
        '请先打开一个仓库，转换后的画布会保存在仓库的 .assets 目录。'
      )
      return
    }

    const baseName = mermaidKindLabel(source)

    if (mode === 'embedded') {
      // 内嵌画布先不落盘、不命名:直接把转换结果放进编辑页,用户第一次手动
      // 保存时再按图表类型自动命名写进 .assets/ 并替换原 Mermaid 代码块。
      const loadId = `mermaid-${Date.now()}-${++this.loadSeq}`
      const panel = this.ensurePanel()
      const docPath = editor?.document.fileName ?? ''
      this.pendingCanvas.set(panel, {
        loadId,
        accepted: false,
        baseName,
        source,
        blockStart: block?.startOffset ?? 0,
        docUri: editor?.document.uri.toString() ?? null,
        docPath: docPath && isAbsolute(docPath) ? docPath : null,
        hasEditor: !!editor,
        keepSource
      })
      panel.title = '未命名.svg'
      await panel.webview.postMessage({
        type: HOST_LOAD,
        text: outline,
        name: '未命名.svg',
        loadId
      })
      return
    }

    // 独立应用只能从磁盘文件启动:不询问名称,直接按图表类型自动命名写入
    let targetPath = ''
    if (argName) {
      const checked = checkCanvasName(argName)
      if (!checked.ok) {
        await imark.window.showWarningMessage(checked.error)
        return
      }
      const target = this.uriFromRel(root, `.assets/${checked.name}`)
      if (await this.exists(target.fsPath)) {
        await imark.window.showWarningMessage(`“${checked.name}”已存在，换一个名称。`)
        return
      }
      targetPath = target.fsPath
    } else {
      const name = await this.freeCanvasName(root, baseName)
      targetPath = this.uriFromRel(root, `.assets/${withExtension(name, 'svg')}`).fsPath
    }

    try {
      await this.prepare(targetPath)
      await imark.workspace.fs.writeFile(
        imark.Uri.file(targetPath),
        Buffer.from(outline, 'utf8')
      )
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      await imark.window.showErrorMessage(`写入画布失败：${text}`)
      return
    }

    // 原代码块替换成画布图片引用;文档未保存时没有相对路径基准,保留源码不动
    if (block && editor && !keepSource) {
      await this.replaceMermaidBlockInEditor(editor, block, targetPath)
    }

    await this.openCanvasInApp(targetPath)
  }

  /** 把编辑器里选中的 Mermaid 代码块替换成指向画布的图片引用 */
  private async replaceMermaidBlockInEditor(
    editor: imark.TextEditor,
    block: MermaidBlock,
    targetPath: string,
    reveal = true
  ): Promise<void> {
    const docPath = editor.document.fileName
    if (!docPath || !isAbsolute(docPath)) {
      void imark.window.showWarningMessage('画布已生成，但文档尚未保存，未替换 Mermaid 代码块。')
      return
    }
    const image = this.imageMarkdown(docPath, targetPath)
    const current = editor.document
    const ok = await editor.edit(edit => {
      edit.replace(
        new imark.Range(current.positionAt(block.startOffset), current.positionAt(block.endOffset)),
        image
      )
    })
    if (ok) {
      // 光标留在图片语法内部时编辑器会显示源码;移到图片后的空格上,图片立刻渲染出来
      const end = editor.document.positionAt(block.startOffset + image.length)
      editor.setSelection(end)
      // 隐藏的笔记标签上不要 reveal:reveal 会激活笔记标签,把用户从画布编辑页踢走
      if (reveal) {
        editor.revealRange(
          new imark.Range(end, end),
          imark.TextEditorRevealType.InCenterIfOutsideViewport
        )
      }
    } else {
      void imark.window.showWarningMessage('画布已生成，但替换 Mermaid 代码块失败（文档已修改）。')
    }
  }

  /** 未命名画布首次保存时自动生成仓库 .assets 下的目标路径 */
  private async autoMermaidSavePath(pending: PendingCanvas): Promise<string | null> {
    const root = this.workspaceRoot()
    if (!root) {
      return this.askSavePath({
        defaultName: withExtension(pending.baseName, 'svg'),
        kind: 'svg'
      })
    }
    const name = await this.freeCanvasName(root, pending.baseName)
    return this.uriFromRel(root, `.assets/${withExtension(name, 'svg')}`).fsPath
  }

  /** 未命名转换画布保存完成后,回原文档把 Mermaid 代码块替换成画布引用 */
  private async finishMermaidConversion(
    pending: PendingCanvas,
    savedPath: string
  ): Promise<void> {
    if (pending.keepSource || !pending.hasEditor || !pending.docUri) return
    if (!pending.docPath) {
      void imark.window.showWarningMessage(
        '画布已保存，但原文档尚未保存，未替换 Mermaid 代码块。'
      )
      return
    }
    try {
      const doc = await imark.workspace.openTextDocument(imark.Uri.parse(pending.docUri))
      const blocks = extractMermaidBlocks(doc.getText()).filter(
        item => item.source === pending.source
      )
      if (blocks.length === 0) {
        void imark.window.showWarningMessage(
          `画布已保存为“${basename(savedPath)}”，但原 Mermaid 代码块已变化，未自动替换。`
        )
        return
      }
      blocks.sort(
        (a, b) =>
          Math.abs(a.startOffset - pending.blockStart) -
          Math.abs(b.startOffset - pending.blockStart)
      )
      const editor = await imark.window.showTextDocument(doc, undefined, true)
      await this.replaceMermaidBlockInEditor(editor, blocks[0]!, savedPath, false)
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      void imark.window.showWarningMessage(`画布已保存，但同步笔记引用失败：${text}`)
    }
  }

  /** 设置里的「打开画布 → 打开方式」:内嵌打开(默认) / 应用打开 */
  private openModeSetting(): 'embedded' | 'app' {
    let value = 'embedded'
    try {
      value =
        imark.workspace
          .getConfiguration('idraw.canvas')
          .get<string>('openMode', 'embedded') ?? 'embedded'
    } catch {
      /* 读配置失败按内嵌打开处理 */
    }
    return value === 'app' ? 'app' : 'embedded'
  }

  private mermaidPreview(source: string): string {
    const lines = source
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('%%') && line !== '---')
    const first = lines[0] ?? ''
    return first.length > 60 ? `${first.slice(0, 60)}…` : first
  }

  private async freeCanvasName(root: imark.Uri, rawBase: string): Promise<string> {
    const base = rawBase.trim() || '画布'
    for (let i = 1; i < 1000; i += 1) {
      const name = i === 1 ? base : `${base}-${i}`
      const target = this.uriFromRel(root, `.assets/${withExtension(name, 'svg')}`)
      if (!(await this.exists(target.fsPath))) return name
    }
    return base
  }

  private async openCanvasByMode(path: string): Promise<void> {
    if (this.openModeSetting() === 'app') await this.openCanvasInApp(path)
    else await this.openCanvasInPanel(path)
  }

  private async openCanvasInPanel(path: string): Promise<void> {
    const panel = this.ensurePanel()
    panel.title = basename(path)
    await panel.webview.postMessage({ type: HOST_OPEN, path })
  }

  private async openCanvasInApp(path: string): Promise<void> {
    const target = resolveIdrawApp('')
    let launchError = ''
    if (target) {
      try {
        await launchCanvasInApp(target, path)
        return
      } catch (err) {
        launchError = err instanceof Error ? err.message : String(err)
      }
    }

    const detail = launchError
      ? `启动失败：${launchError}`
      : '插件会自动查找本机的 iDraw 独立应用与同级的 iDraw 仓库。'
    const choice = await imark.window.showWarningMessage(
      '没有找到可用的 iDraw 独立应用',
      { detail },
      '改为内嵌打开',
      '用系统默认应用打开',
      '取消'
    )
    if (choice === '改为内嵌打开') {
      await this.openCanvasInPanel(path)
    } else if (choice === '用系统默认应用打开') {
      try {
        await openCanvasWithDefaultApp(path)
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err)
        void imark.window.showErrorMessage(`用系统默认应用打开失败：${text}`)
      }
    }
  }

  /**
   * 新建画布:先问名称,确认后才建面板。
   *
   * 与 iMark 新建文件一致 —— 名字先定下来,文件从创建那一刻就存在;画布打开时
   * 已经绑定这个路径,保存不再弹路径框。
   */
  private async newCommand(): Promise<void> {
    const path = await this.askNewPath()
    if (!path) return
    const panel = this.ensurePanel()
    panel.title = basename(path)
    await panel.webview.postMessage({ type: HOST_NEW, path })
  }

  /**
   * 行首「+」→「画布」:先让用户选择「插入画布」或「新建画布」,再把画布图像插到
   * 点「+」的那一行。
   *
   * 插入已有画布时直接弹出系统文件选择框挑 SVG;如果选的是资产目录
   * 以外的画布,会先复制一份到 `.assets` 再插入(链接始终指向资产目录)。
   *
   * 插入完成前不能打开面板 —— 画布标签一激活,活动编辑器就换成面板了。
   * 空白骨架仍由 webview 写(与「新建画布」同一条路径),插件宿主不碰画布格式。
   */
  private async insertCommand(rawArgs: unknown): Promise<void> {
    const args = asRecord(rawArgs)
    const editor = imark.window.activeTextEditor
    if (!editor) {
      await imark.window.showWarningMessage('请先把光标放到 Markdown 文档里，再插入画布。')
      return
    }
    // 图片链接按文档位置写相对路径;文档还没落盘就没有可用的基准目录
    const docPath = str(args.filePath) || editor.document.fileName
    if (!isAbsolute(docPath)) {
      await imark.window.showWarningMessage('请先保存文档，再把画布插图进来。')
      return
    }

    const action = await imark.window.showQuickPick<CanvasPickItem>(
      [
        {
          label: '插入画布',
          description: '从系统文件选择框选择已有画布插入到当前行',
          icon: 'file-image'
        },
        {
          label: '新建画布',
          description: '输入名称新建画布并插入到当前行',
          icon: 'sparkles'
        }
      ],
      { title: '画布', presentation: 'choice' }
    )
    if (!action) return

    if (action.label === '插入画布') {
      const path = await this.pickCanvasForInsert()
      if (!path) return
      if (!(await this.insertCanvasAtLine(editor, docPath, path, args))) return
      const panel = this.ensurePanel()
      panel.title = basename(path)
      await panel.webview.postMessage({ type: HOST_OPEN, path })
      return
    }

    if (action.label === '新建画布') {
      const path = await this.askNewPath()
      if (!path) return
      if (!(await this.insertCanvasAtLine(editor, docPath, path, args))) return
      const panel = this.ensurePanel()
      panel.title = basename(path)
      await panel.webview.postMessage({ type: HOST_NEW, path })
    }
  }

  /** 在指定行插入画布图片链接并把光标放到图片后;失败时已给出错误提示 */
  private async insertCanvasAtLine(
    editor: imark.TextEditor,
    docPath: string,
    path: string,
    args: Record<string, unknown>
  ): Promise<boolean> {
    const doc = editor.document
    const requested = typeof args.line === 'number' ? args.line : editor.selection.active.line + 1
    const lineIndex = Math.min(Math.max(Math.trunc(requested) - 1, 0), doc.lineCount - 1)
    const line = doc.lineAt(lineIndex)
    const image = this.imageMarkdown(docPath, path)

    // 空行直接占用这一行;有内容时另起一段 —— 图片是行内元素,紧贴上一行
    // 会并进同一段。上一行已经是空行(或段内硬换行)时不再多补一条。
    const prev = line.lineNumber > 0 ? doc.lineAt(line.lineNumber - 1) : null
    const prevBlank = prev === null || prev.text.trim().length === 0
    const prevHardBreak = prev !== null && /(?: {2,}|\\)$/.test(prev.text)
    const lead =
      line.text.trim().length === 0 ? (prevBlank || prevHardBreak ? '' : '\n') : '\n\n'
    const next = line.lineNumber + 1 < doc.lineCount ? doc.lineAt(line.lineNumber + 1) : null
    const tail = next && next.text === '' ? '' : '\n'
    const insert = `${lead}${image}${tail}`

    const atOffset = doc.offsetAt(line.range.end)
    const ok = await editor.edit(edit => {
      edit.insert(doc.positionAt(atOffset), insert)
    })
    if (!ok) {
      await imark.window.showErrorMessage('插入画布失败：文档拒绝修改')
      return false
    }
    // 光标落在图片后的空格上:贴着 Image 节点末尾时光标会把源码显形
    const cursor = doc.positionAt(atOffset + lead.length + image.length)
    editor.setSelection(cursor)
    editor.revealRange(
      new imark.Range(cursor, cursor),
      imark.TextEditorRevealType.InCenterIfOutsideViewport
    )
    return true
  }

  /**
   * 选择要插入的已有画布:弹出图库窗口,展示资产目录(`.assets/`)里的画布及预览图。
   *
   * 窗口也附带列出仓库里其它位置的 SVG 画布:选中资产目录以外的画布时会先复制到
   * `.assets/` 再按新路径插入。目标是已存在的同名文件时自动另起序号,不覆盖旧文件。
   */
  private async pickCanvasForInsert(): Promise<string | null> {
    const root = this.workspaceRoot()
    if (!root) {
      await imark.window.showWarningMessage('请先打开一个仓库，插入的画布会放在仓库的 .assets 目录。')
      return null
    }
    const assetsDir = resolve(root.fsPath, '.assets')
    const items = await this.listCanvasGallery(root, assetsDir)
    if (items.length === 0) {
      await imark.window.showWarningMessage('资产目录里还没有画布，请先新建画布。')
      return null
    }
    const picked = await imark.window.showQuickPick(items, {
      title: '插入画布',
      placeHolder: '紫色：已关联文档的资产；橙色：未关联文档的资产；右侧预览可滚轮缩放',
      presentation: 'gallery'
    })
    if (!picked?.path) return null
    if (inside(assetsDir, picked.path)) return picked.path
    return this.ensureCanvasInAssets(picked.path, assetsDir)
  }

  /** 读取仓库里所有笔记正文,用来判断资产是否已有关联文档 */
  private async listNoteTexts(root: imark.Uri): Promise<string[]> {
    const out: string[] = []
    const walk = async (dir: imark.Uri, depth: number): Promise<void> => {
      if (depth > 8 || out.length >= 2000) return
      let entries: readonly [string, imark.FileType][]
      try {
        entries = await imark.workspace.fs.readDirectory(dir)
      } catch {
        return
      }
      for (const [name, type] of entries) {
        if (out.length >= 2000) return
        if (name.startsWith('.')) continue
        const child = imark.Uri.joinPath(dir, name)
        if (type & imark.FileType.Directory) {
          if (!SKIP_DIRS.has(name)) await walk(child, depth + 1)
        } else if (
          type & imark.FileType.File &&
          /\.(?:md|markdown|mdown|txt)$/i.test(name)
        ) {
          try {
            const bytes = await imark.workspace.fs.readFile(child)
            out.push(Buffer.from(bytes).toString('utf8'))
          } catch {
            /* 单个笔记读不了不影响其它笔记 */
          }
        }
      }
    }
    await walk(root, 0)
    return out
  }

  /** 图库窗口的候选画布:资产目录里的排前面,其它位置的排后面(都带预览路径) */
  private async listCanvasGallery(
    root: imark.Uri,
    assetsDir: string
  ): Promise<CanvasPickItem[]> {
    const all = await this.listSvg(root)
    const notes = await this.listNoteTexts(root)
    const inAssets: CanvasPickItem[] = []
    const outside: CanvasPickItem[] = []
    for (const item of all) {
      if (!item.path) continue
      const name = basename(item.path)
      const linked = notes.some(text => text.includes(name))
      const status = linked
        ? ({ description: '已关联', tone: 'accent' } as const)
        : ({ description: '未关联', tone: 'warn' } as const)
      const rel = inside(assetsDir, item.path)
      if (rel) {
        inAssets.push({ label: rel, preview: item.path, path: item.path, ...status })
      } else {
        outside.push({ label: item.label, preview: item.path, path: item.path, ...status })
      }
    }
    const used = new Set(inAssets.map(item => item.label))
    for (const item of outside) {
      if (used.has(item.label)) item.label = `./${item.label}`
      used.add(item.label)
    }
    return [...inAssets, ...outside]
  }

  /** 保证画布位于资产目录:已在其中直接返回,否则复制过去并返回新路径 */
  private async ensureCanvasInAssets(sourcePath: string, assetsDir: string): Promise<string | null> {
    const source = resolve(sourcePath)
    if (!/\.svg$/i.test(source)) {
      await imark.window.showWarningMessage('只能插入 SVG 画布。')
      return null
    }
    if (!(await this.exists(source))) {
      await imark.window.showWarningMessage(`找不到文件：${source}`)
      return null
    }
    if (inside(assetsDir, source)) return source
    try {
      await imark.workspace.fs.createDirectory(imark.Uri.file(assetsDir))
      const baseName = basename(source)
      const stem = baseName.replace(/\.svg$/i, '')
      let target = resolve(assetsDir, baseName)
      if (await this.existsAny(target)) {
        let found = false
        for (let i = 2; i < 1000; i++) {
          const candidate = resolve(assetsDir, `${stem}-${i}.svg`)
          if (!(await this.existsAny(candidate))) {
            target = candidate
            found = true
            break
          }
        }
        if (!found) throw new Error('无法生成不冲突的文件名')
      }
      const bytes = await imark.workspace.fs.readFile(imark.Uri.file(source))
      await imark.workspace.fs.writeFile(imark.Uri.file(target), bytes)
      return target
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      await imark.window.showErrorMessage(`复制画布到资产目录失败：${text}`)
      return null
    }
  }

  /** 图片链接按文档位置写相对路径;alt 用画布文件名,图片加载失败时也能看出是哪张画布 */
  private imageMarkdown(docPath: string, canvasPath: string): string {
    const rel = relative(dirname(docPath), canvasPath).split(/[\\/]/).join('/')
    const dest = /[\s()]/.test(rel) ? `<${rel}>` : rel
    const name = basename(canvasPath).replace(/\.svg$/i, '')
    return `![${name}](${dest}) `
  }

  /**
   * 修改画布名称:只改 SVG 文件名(保持所在目录不变),并同步当前笔记里的引用。
   *
   * 笔记图片右上角的「修改画布名称」带着路径直接进来;命令面板没有参数时,
   * 对当前打开的画布生效。
   */
  private async renameCommand(rawArgs?: unknown): Promise<string | null> {
    let source = str(asRecord(rawArgs).path)
    if (!source) {
      const doc = this.panel ? this.docs.get(this.panel) : null
      source = doc?.path ?? ''
    }
    if (!source) {
      await imark.window.showWarningMessage('没有可重命名的画布。')
      return null
    }
    if (!isAbsolute(source) || !/\.svg$/i.test(source)) {
      await imark.window.showWarningMessage('只能重命名 SVG 画布。')
      return null
    }
    if (!(await this.exists(source))) {
      await imark.window.showWarningMessage(`找不到文件：${source}`)
      return null
    }
    const dir = dirname(source)
    const currentBase = basename(source).replace(/\.svg$/i, '')
    const value = await imark.window.showInputBox({
      title: '修改画布名称',
      prompt: '只修改画布文件名，保持所在目录不变',
      promptAsHelp: true,
      value: currentBase,
      placeHolder: '输入画布名称',
      validateInput: async text => {
        const checked = checkCanvasName(text)
        if (!checked.ok) return checked.error
        const target = resolve(dir, checked.name)
        if (resolve(target) === resolve(source)) return undefined
        if (await this.existsAny(target)) {
          if (!samePath(target, source)) return `“${checked.name}”已存在，换一个名称。`
        }
        return undefined
      }
    })
    if (value === undefined) return null
    const checked = checkCanvasName(value)
    if (!checked.ok) {
      await imark.window.showWarningMessage(checked.error)
      return null
    }
    const target = resolve(dir, checked.name)
    if (target === resolve(source)) return null
    if ((await this.existsAny(target)) && !samePath(target, source)) {
      await imark.window.showWarningMessage(`“${checked.name}”已存在，换一个名称。`)
      return null
    }
    try {
      // 大小写重命名时目标在大小写不敏感文件系统上就是同一个文件,
      // 这里已自行做过存在性校验,交给底层 rename 时不再拦截。
      await imark.workspace.fs.rename(imark.Uri.file(source), imark.Uri.file(target), {
        overwrite: true
      })
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      await imark.window.showErrorMessage(`重命名画布失败：${text}`)
      return null
    }
    await this.updateCanvasReferences(source, target)
    this.notifyRenamedPanel(source, target)
    return target
  }

  /**
   * 删除画布:确认后把 SVG 移到系统回收站,并移除笔记里指向它的引用。
   * 笔记图片右上角的「删除画布」带着路径直接进来;命令面板没有参数时删除当前打开的画布。
   */
  private async deleteCommand(rawArgs?: unknown): Promise<boolean> {
    let source = str(asRecord(rawArgs).path)
    if (!source) {
      const doc = this.panel ? this.docs.get(this.panel) : null
      source = doc?.path ?? ''
    }
    if (!source) {
      await imark.window.showWarningMessage('没有可删除的画布。')
      return false
    }
    if (!isAbsolute(source) || !/\.svg$/i.test(source)) {
      await imark.window.showWarningMessage('只能删除 SVG 画布。')
      return false
    }
    if (!(await this.exists(source))) {
      await imark.window.showWarningMessage(`找不到文件：${source}`)
      return false
    }
    const name = basename(source)
    const choice = await imark.window.showWarningMessage(
      `确定删除画布“${name}”吗？`,
      { modal: true, detail: '画布文件会移到系统回收站，笔记里指向它的引用也会一并移除。' },
      '移到回收站',
      '取消'
    )
    if (choice !== '移到回收站') return false
    try {
      await imark.workspace.fs.delete(imark.Uri.file(source), { useTrash: true })
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      await imark.window.showErrorMessage(`删除画布失败：${text}`)
      return false
    }
    await this.removeCanvasReferences(source)
    const panel = this.panel
    const doc = panel ? this.docs.get(panel) : null
    if (panel && doc?.path && samePath(doc.path, source)) {
      this.docs.delete(panel)
      if (this.panel === panel) this.panel = null
      panel.dispose()
      if (this.lastDoc === doc) this.lastDoc = null
    }
    return true
  }

  /** 把当前可见 Markdown 编辑器里指向已删除画布的引用移除 */
  private async removeCanvasReferences(targetPath: string): Promise<void> {
    const editors: imark.TextEditor[] = []
    const seen = new Set<string>()
    const push = (editor: imark.TextEditor | undefined): void => {
      if (!editor) return
      const key = editor.document.uri.toString()
      if (seen.has(key)) return
      seen.add(key)
      editors.push(editor)
    }
    for (const editor of imark.window.visibleTextEditors) push(editor)
    push(imark.window.activeTextEditor)
    for (const editor of editors) {
      const doc = editor.document
      if (!MARKDOWN_EXT.test(doc.fileName)) continue
      const edits = canvasReferenceRemovalEdits(doc.getText(), doc.fileName, targetPath)
      if (edits.length === 0) continue
      await editor.edit(edit => {
        for (const item of edits) {
          edit.replace(
            new imark.Range(doc.positionAt(item.from), doc.positionAt(item.to)),
            item.text
          )
        }
      })
    }
  }

  private async existsAny(path: string): Promise<boolean> {
    try {
      await imark.workspace.fs.stat(imark.Uri.file(path))
      return true
    } catch {
      return false
    }
  }

  /** 同步当前可见 Markdown 编辑器里指向旧画布的图片 / 链接 */
  private async updateCanvasReferences(from: string, to: string): Promise<void> {
    const editors: imark.TextEditor[] = []
    const seen = new Set<string>()
    const push = (editor: imark.TextEditor | undefined): void => {
      if (!editor) return
      const key = editor.document.uri.toString()
      if (seen.has(key)) return
      seen.add(key)
      editors.push(editor)
    }
    for (const editor of imark.window.visibleTextEditors) push(editor)
    push(imark.window.activeTextEditor)
    for (const editor of editors) {
      const doc = editor.document
      if (!MARKDOWN_EXT.test(doc.fileName)) continue
      const edits = canvasReferenceEdits(doc.getText(), doc.fileName, from, to)
      if (edits.length === 0) continue
      await editor.edit(edit => {
        for (const item of edits) {
          edit.replace(
            new imark.Range(doc.positionAt(item.from), doc.positionAt(item.to)),
            item.text
          )
        }
      })
    }
  }

  /** 如果这张画布正开在插件标签里,同步更新它的路径、标题与后续保存目标 */
  private notifyRenamedPanel(from: string, to: string): void {
    const panel = this.panel
    if (!panel) return
    const doc = this.docs.get(panel)
    if (!doc || doc.path !== from) return
    doc.path = to
    doc.name = basename(to)
    panel.title = doc.name
    void panel.webview.setState({ path: to, name: doc.name })
    void panel.webview.postMessage({ type: HOST_RENAME, from, to })
  }

  private sendMenu(command: MenuCommand): void {
    if (!this.panel) {
      void imark.window.showInformationMessage('先打开一张画布，再使用这个命令。')
      return
    }
    this.panel.reveal()
    void this.panel.webview.postMessage({ type: HOST_MENU, command })
  }

  // ---------- 面板 ----------

  private ensurePanel(): imark.WebviewPanel {
    if (this.panel) {
      this.panel.reveal()
      return this.panel
    }
    const panel = imark.window.createWebviewPanel(
      VIEW_TYPE,
      // 标签标题由下面的 report() 立刻换成文件名;这个初值只在第一帧可见
      '未命名.svg',
      { viewColumn: imark.ViewColumn.One },
      {
        enableScripts: true,
        // 切到别的文件标签时只隐藏 iframe:场景、撤销栈、缩放位置都保留
        retainContextWhenHidden: true,
        localResourceRoots: [this.context.extensionUri],
        // 与文件标签并列在标签栏里,而不是盖住整个编辑区的 overlay
        imark: { presentation: 'tab' }
      }
    )
    this.adoptPanel(panel)
    panel.webview.html = this.panelHtml(panel)
    return panel
  }

  private async restorePanel(panel: imark.WebviewPanel, state: unknown): Promise<void> {
    const saved = asRecord(state)
    const path = str(saved.path)
    /*
     * 未落盘的未命名画布(例如 Mermaid 转换出来还没保存就退出)没有文件可恢复。
     * 以前会把 HTML 挂起来当空白「未命名.svg」,于是每次打开仓库都多出一张
     * 未命名画布标签;文件已被删掉的旧记录同理。这里直接丢弃这个面板。
     */
    if (!path || !(await this.exists(path))) {
      panel.dispose()
      return
    }
    this.adoptPanel(panel)
    panel.webview.html = this.panelHtml(panel)
    await panel.webview.postMessage({ type: HOST_OPEN, path })
  }

  private adoptPanel(panel: imark.WebviewPanel): void {
    if (this.disposed) {
      panel.dispose()
      return
    }
    if (this.panel && this.panel !== panel) this.panel.dispose()
    this.panel = panel
    this.context.subscriptions.push(
      panel.webview.onDidReceiveMessage(message => {
        void this.onMessage(panel, message).catch(err => {
          const text = err instanceof Error ? err.message : String(err)
          void imark.window.showErrorMessage(`iDraw: ${text}`)
        })
      }),
      panel.onDidDispose(() => this.onPanelDisposed(panel))
    )
  }

  private onPanelDisposed(panel: imark.WebviewPanel): void {
    const doc = this.docs.get(panel)
    this.docs.delete(panel)
    this.pendingCanvas.delete(panel)
    if (this.panel === panel) this.panel = null
    if (doc?.docId) {
      void this.core.request('closeDocument', { docId: doc.docId }).catch(() => undefined)
    }
    if (!doc || !doc.dirty || !doc.text || this.disposed) return
    void this.offerRecovery(doc)
  }

  private panelHtml(panel: imark.WebviewPanel): string {
    const csp = panel.webview.cspSource
    const script = panel.webview.asWebviewUri(
      imark.Uri.joinPath(this.context.extensionUri, 'webview', 'canvas.js')
    )
    const style = panel.webview.asWebviewUri(
      imark.Uri.joinPath(this.context.extensionUri, 'webview', 'canvas.css')
    )
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${csp} data:; font-src ${csp} data:; style-src ${csp} 'unsafe-inline'; script-src ${csp}; connect-src 'none'; frame-src 'none'; worker-src 'none';" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  html, body, #app { height: 100%; margin: 0; }
  body { overflow: hidden; background: var(--bg-app, #f8f9fb); }
</style>
<link rel="stylesheet" href="${style.toString()}" />
<title>iDraw</title>
</head>
<body>
<div id="app"></div>
<script src="${script.toString()}"></script>
</body>
</html>`
  }

  // ---------- webview 消息 ----------

  private async onMessage(panel: imark.WebviewPanel, raw: unknown): Promise<void> {
    const message = asRecord(raw)
    // iMark 的菜单命令（Ctrl+S / Ctrl+Shift+S / 全选）在标签页模式下会先到扩展宿主，
    // 由这里转发给画布页面；页面里的 window keydown 收不到被原生菜单吃掉的按键。
    if (message.type === 'imark:command') {
      const command = str(message.command) as MenuCommand
      if (command) await panel.webview.postMessage({ type: HOST_MENU, command })
      return
    }
    if (message.type !== HOST_REQUEST) return
    const id = typeof message.id === 'number' ? message.id : -1
    const method = str(message.method) as HostMethod
    if (!id || !method) return
    try {
      const value = await this.handleRequest(panel, method, message.args)
      await panel.webview.postMessage({ type: HOST_RESPONSE, id, ok: true, value })
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      await panel.webview.postMessage({ type: HOST_RESPONSE, id, ok: false, error: text })
    }
  }

  private handleRequest(panel: imark.WebviewPanel, method: HostMethod, rawArgs: unknown): unknown {
    const args = asRecord(rawArgs)
    switch (method) {
      case 'open-dialog':
        return this.pickCanvas()
      case 'save-dialog': {
        const options = asRecord(args.options) as unknown as SaveFileDialogOptions
        const pending = this.pendingCanvas.get(panel)
        // 从 Mermaid 转换出来的未命名画布:第一次保存由宿主自动命名到 .assets/
        if (pending?.accepted) return this.autoMermaidSavePath(pending)
        return this.askSavePath(options)
      }
      case 'new-dialog':
        return this.askNewPath()
      case 'read':
        return this.readText(str(args.path))
      case 'write':
        return this.writeText(str(args.path), str(args.content))
      case 'write-bytes':
        return this.writeBytes(str(args.path), str(args.base64))
      case 'confirm':
        return this.confirmDiscard(str(args.fileName))
      case 'take-pending':
        return null
      case 'report':
        this.report(panel, asRecord(args.state) as unknown as DocumentStateReport)
        return null
      case 'core-open':
        return this.core.request('openDocument', { path: str(args.path) })
      case 'core-create':
        return this.core.request('createDocument', {
          text: str(args.text),
          name: str(args.name) || '未命名.svg',
          ...(str(args.path) ? { path: str(args.path) } : {}),
          ...(str(args.loadId) ? { loadId: str(args.loadId) } : {})
        })
      case 'core-update':
        return this.core.request('updateDocument', {
          docId: str(args.docId),
          text: str(args.text),
          ...(typeof args.baseRevision === 'number' ? { baseRevision: args.baseRevision } : {})
        })
      case 'core-saved':
        return this.core.request('markSaved', {
          docId: str(args.docId),
          text: str(args.text),
          ...(str(args.path) ? { path: str(args.path) } : {}),
          ...(str(args.name) ? { name: str(args.name) } : {})
        })
      case 'core-rename':
        return this.core.request('renameDocument', {
          docId: str(args.docId),
          path: str(args.path),
          ...(str(args.name) ? { name: str(args.name) } : {})
        })
      case 'core-close':
        return this.core.request('closeDocument', { docId: str(args.docId) }).then(() => null)
      case 'core-status':
        return this.coreStatus()
      case 'config':
        return this.editorConfig()
      default:
        throw new Error(`不支持的操作：${String(method)}`)
    }
  }

  private report(panel: imark.WebviewPanel, state: DocumentStateReport): void {
    const previous = this.docs.get(panel)
    const sameFile = previous && previous.path === state.path && previous.name === state.name
    const next: DocState = {
      path: state.path ?? null,
      name: state.name || '未命名.svg',
      dirty: state.dirty === true,
      // 换文件时丢掉旧文本,避免恢复草稿把上一张画布写回来
      text: typeof state.text === 'string' ? state.text : sameFile ? previous?.text : undefined,
      docId: typeof state.docId === 'string' ? state.docId : undefined
    }
    this.docs.set(panel, next)
    this.lastDoc = next

    const pending = this.pendingCanvas.get(panel)
    if (pending) {
      if (state.loadId === pending.loadId) {
        pending.accepted = true
        if (next.path) {
          this.pendingCanvas.delete(panel)
          void this.finishMermaidConversion(pending, next.path).catch(err => {
            const text = err instanceof Error ? err.message : String(err)
            void imark.window.showWarningMessage(`画布已保存，但同步笔记引用失败：${text}`)
          })
        }
      } else if (next.path) {
        // 当前文档已经不归这次转换所有(例如未保存就新建/打开了别的画布)
        this.pendingCanvas.delete(panel)
      }
    }

    // 标签栏负责画未保存圆点:标题只放文件名,脏标记走 setDirty
    if (panel.title !== next.name) panel.title = next.name
    panel.imark.setDirty?.(next.dirty)

    if (!previous || previous.path !== next.path || previous.name !== next.name) {
      void panel.webview.setState({ path: next.path, name: next.name })
    }
  }

  // ---------- 文件 ----------

  private workspaceRoot(): imark.Uri | null {
    return imark.workspace.workspaceFolders?.[0]?.uri ?? null
  }

  private async listSvg(root: imark.Uri): Promise<CanvasPickItem[]> {
    const out: CanvasPickItem[] = []
    const walk = async (dir: imark.Uri, prefix: string, depth: number): Promise<void> => {
      if (depth > 8 || out.length >= MAX_SVG_ITEMS) return
      let entries: readonly [string, imark.FileType][]
      try {
        entries = await imark.workspace.fs.readDirectory(dir)
      } catch {
        return
      }
      for (const [name, type] of entries) {
        if (out.length >= MAX_SVG_ITEMS) return
        // 画布现在统一放仓库根的 .assets;它要出现在「打开画布」里,其它隐藏目录仍跳过
        if (name.startsWith('.') && name !== '.assets') continue
        const child = imark.Uri.joinPath(dir, name)
        const rel = prefix ? `${prefix}/${name}` : name
        if (type & imark.FileType.Directory) {
          if (!SKIP_DIRS.has(name)) await walk(child, rel, depth + 1)
        } else if (type & imark.FileType.File && /\.svg$/i.test(name)) {
          out.push({ label: rel, description: 'SVG 画布', path: child.fsPath })
        }
      }
    }
    await walk(root, '', 0)
    out.sort((a, b) => a.label.localeCompare(b.label, 'zh-CN'))
    return out
  }

  private async pickCanvas(): Promise<string | null> {
    const root = this.workspaceRoot()
    if (root) {
      const items = await this.listSvg(root)
      const choices: CanvasPickItem[] = [
        { label: '输入路径…', description: '工作区内的相对路径', manual: true },
        ...items
      ]
      const picked = await imark.window.showQuickPick(choices, {
        title: '打开画布',
        placeHolder: items.length ? '选择仓库里的 .svg 画布' : '仓库里还没有 .svg 文件',
        matchOnDescription: true
      })
      if (!picked) return null
      if (picked.manual) return this.askOpenPath(root)
      return picked.path ?? null
    }
    return this.askOpenPath(null)
  }

  private async askOpenPath(root: imark.Uri | null): Promise<string | null> {
    const value = await imark.window.showInputBox({
      title: '打开画布',
      prompt: root ? '输入工作区内的相对路径' : '输入 SVG 文件的绝对路径',
      placeHolder: root ? '流程图.svg' : '/home/me/流程图.svg',
      validateInput: text => (text.trim() ? undefined : '路径不能为空')
    })
    if (!value) return null
    let path: string | null = null
    if (root) {
      const rel = normalizeRel(value)
      if (!rel) {
        await imark.window.showWarningMessage('路径必须位于当前工作区内，且不能包含 ..')
        return null
      }
      path = this.uriFromRel(root, rel).fsPath
    } else {
      if (!isAbsolute(value.trim())) {
        await imark.window.showWarningMessage('工作区未打开，请输入绝对路径。')
        return null
      }
      path = value.trim()
    }
    if (!(await this.exists(path))) {
      const withExt = withExtension(path, 'svg')
      if (await this.exists(withExt)) path = withExt
      else {
        await imark.window.showWarningMessage(`找不到文件：${path}`)
        return null
      }
    }
    return path
  }

  /**
   * 新建画布的名称输入。
   *
   * 名字按仓库内的相对路径处理(可以带子目录),扩展名固定 `.svg`;同名文件
   * 已存在时换名而不是覆盖 —— 这是「新建」,不该毁掉已有画布。
   */
  private async askNewPath(): Promise<string | null> {
    const root = this.workspaceRoot()
    if (!root) {
      await imark.window.showWarningMessage('请先打开一个仓库，新建的画布会保存在仓库里。')
      return null
    }
    const value = await imark.window.showInputBox({
      title: '新建画布',
      prompt: '画布会保存到仓库的 .assets 目录',
      // 只是说明,收进标题旁的小问号;正文留给输入框
      promptAsHelp: true,
      placeHolder: '输入画布名称',
      // 名字非法或同名文件已存在都直接标在输入框下,不关掉对话框再弹通知
      validateInput: async text => {
        const rel = normalizeRel(withExtension(text.trim(), 'svg'))
        if (!rel) return '名称不能为空，且不能包含 ..'
        const name = rel.replace(/^\.assets\//, '')
        const target = this.uriFromRel(root, `.assets/${name}`)
        if (await this.exists(target.fsPath)) {
          return `“${basename(target.fsPath)}”已存在，换一个名称。`
        }
        return undefined
      }
    })
    if (!value) return null
    const rel = normalizeRel(withExtension(value.trim(), 'svg'))
    if (!rel) return null
    // 画布统一收进仓库根的 .assets(与粘贴图片同一个目录),文件树不显示但同步会带上。
    // 用户把 `.assets/` 也敲进来时不重复嵌套。
    const name = rel.replace(/^\.assets\//, '')
    const target = this.uriFromRel(root, `.assets/${name}`)
    // 正常路径已被 validateInput 拦下;这里只兜底校验通道失效(超时)的情况
    if (await this.exists(target.fsPath)) {
      await imark.window.showWarningMessage(`“${basename(target.fsPath)}”已存在，换一个名称。`)
      return null
    }
    return target.fsPath
  }

  private async askSavePath(options: SaveFileDialogOptions): Promise<string | null> {
    const kind = options?.kind === 'png' ? 'png' : 'svg'
    const base = withExtension(
      basename(options?.defaultName || (kind === 'png' ? '画布.png' : '未命名.svg')),
      kind
    )
    const root = this.workspaceRoot()

    if (!root) {
      const value = await imark.window.showInputBox({
        title: kind === 'png' ? '导出 PNG' : '保存画布',
        prompt: '工作区未打开，请输入绝对路径',
        value: options?.defaultDir ? resolve(options.defaultDir, base) : base,
        validateInput: text => (isAbsolute(text.trim()) ? undefined : '请输入绝对路径')
      })
      if (!value) return null
      return this.confirmTarget(withExtension(value.trim(), kind), kind)
    }

    const dirRel = options?.defaultDir ? inside(root.fsPath, options.defaultDir) : null
    const initial = dirRel ? `${dirRel}/${base}` : base
    const value = await imark.window.showInputBox({
      title: kind === 'png' ? '导出 PNG' : '保存画布',
      prompt: '输入工作区内的相对路径，可以包含子目录',
      value: initial,
      validateInput: text => (normalizeRel(text) ? undefined : '路径必须位于工作区内，且不能包含 ..')
    })
    if (!value) return null
    const rel = normalizeRel(value)
    if (!rel) return null
    const target = this.uriFromRel(root, withExtension(rel, kind))
    return this.confirmTarget(target.fsPath, kind)
  }

  private async confirmTarget(path: string, kind: 'svg' | 'png'): Promise<string | null> {
    if (!(await this.exists(path))) return path
    const choice = await imark.window.showWarningMessage(
      `“${basename(path)}”已存在`,
      { modal: true, detail: '继续会覆盖这个文件。' },
      kind === 'png' ? '覆盖图片' : '覆盖画布',
      '取消'
    )
    return choice === (kind === 'png' ? '覆盖图片' : '覆盖画布') ? path : null
  }

  private uriFromRel(root: imark.Uri, rel: string): imark.Uri {
    const parts = rel.split('/').filter(Boolean)
    return imark.Uri.joinPath(root, ...parts)
  }

  private async exists(path: string): Promise<boolean> {
    try {
      const info = await imark.workspace.fs.stat(imark.Uri.file(path))
      return (info.type & imark.FileType.File) !== 0
    } catch {
      return false
    }
  }

  private async readText(path: string): Promise<string> {
    if (!path) throw new Error('文件路径为空')
    const bytes = await imark.workspace.fs.readFile(imark.Uri.file(path))
    return Buffer.from(bytes).toString('utf8')
  }

  private async writeText(path: string, content: string): Promise<null> {
    if (!path) throw new Error('文件路径为空')
    await this.prepare(path)
    await imark.workspace.fs.writeFile(imark.Uri.file(path), Buffer.from(content, 'utf8'))
    return null
  }

  private async writeBytes(path: string, base64: string): Promise<null> {
    if (!path) throw new Error('文件路径为空')
    await this.prepare(path)
    await imark.workspace.fs.writeFile(imark.Uri.file(path), Buffer.from(base64, 'base64'))
    return null
  }

  private async prepare(path: string): Promise<void> {
    await imark.workspace.fs.createDirectory(imark.Uri.file(dirname(path)))
  }

  private async confirmDiscard(fileName: string): Promise<DiscardChoice> {
    const choice = await imark.window.showWarningMessage(
      `是否保存对“${fileName}”的修改？`,
      { modal: true, detail: '如果不保存，这些修改会丢失。' },
      '保存',
      '不保存',
      '取消'
    )
    if (choice === '保存') return 'save'
    if (choice === '不保存') return 'discard'
    return 'cancel'
  }

  // ---------- 未保存草稿 ----------

  private async writeRecovery(doc: DocState): Promise<string | null> {
    if (!doc.text) return null
    const dir = imark.Uri.joinPath(this.context.globalStorageUri, 'recovery')
    await imark.workspace.fs.createDirectory(dir)
    const safe =
      doc.name
        .replace(/[^\w一-鿿.-]+/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '')
        .slice(0, 80) || 'canvas.svg'
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = imark.Uri.joinPath(dir, `${stamp}-${withExtension(safe, 'svg')}`)
    await imark.workspace.fs.writeFile(target, Buffer.from(doc.text, 'utf8'))
    return target.fsPath
  }

  private async offerRecovery(doc: DocState): Promise<void> {
    try {
      const path = await this.writeRecovery(doc)
      if (!path) return
      const choice = await imark.window.showWarningMessage(
        `画布“${doc.name}”有未保存的修改`,
        { detail: `已保留恢复文件：${path}` },
        '打开恢复文件',
        '稍后处理'
      )
      if (choice === '打开恢复文件') {
        this.ensurePanel()
        await this.panel?.webview.postMessage({ type: HOST_OPEN, path })
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      void imark.window.showErrorMessage(`保留画布草稿失败：${text}`)
    }
  }
}

let instance: CanvasPlugin | null = null

export function activate(context: imark.ExtensionContext): void {
  instance = new CanvasPlugin(context)
  instance.start()
}

export async function deactivate(): Promise<void> {
  await instance?.deactivate()
  instance = null
}
