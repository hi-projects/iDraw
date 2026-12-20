<script setup lang="ts">
/**
 * iMark 插件的应用外壳。
 *
 * 与独立版分离:这里不提供窗口标题、原生菜单和拖放打开,只负责把画布运行时的
 * 文件状态上报给 iMark,并响应 iMark 转来的菜单命令。画布引擎与编辑本体来自
 * `src/engine` / `src/editor`,两边共用同一份实现。
 */
import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import CanvasToolbar from './CanvasToolbar.vue'
import CanvasView from '../editor/CanvasView.vue'
import { createCanvasRuntime, type CanvasRuntime } from '../engine/runtime'
import { emptyDoc } from '../engine/model'
import { serializeCanvas } from '../engine/serialize'
import { api, type MenuCommand } from '../host/windowApi'
import { dismissToast, notifyError, pushNotice, toasts } from '../editor/notice'
import { dirNameOf, fileNameOf } from '@shared/path'
import type { CanvasEditorConfig, CoreDocument } from '@shared/api'
import { imarkHost } from './host'

const BLANK_SVG = serializeCanvas(emptyDoc())

const runtime = shallowRef<CanvasRuntime | null>(null)
const docKey = ref(0)
const dirty = ref(false)

let currentPath: string | null = null
let currentName = '未命名.svg'
let currentLoadId: string | undefined
let busy = false
let reportTimer: ReturnType<typeof setTimeout> | null = null
let unsubscribeMenu: (() => void) | null = null
let unsubscribeOpen: (() => void) | null = null
let unsubscribeNew: (() => void) | null = null
let unsubscribeLoad: (() => void) | null = null
let unsubscribeRenamed: (() => void) | null = null
let unsubscribeCore: (() => void) | null = null
let unsubscribeConfig: (() => void) | null = null

// ---------- 自动保存(配置来自宿主扩展设置「自动保存」分组) ----------

const canvasConfig: CanvasEditorConfig = { autoSave: true, autoSaveDelay: 1 }
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null
let autoSaving = false
let autoSaveErrorNotified = false

function cancelAutoSave(): void {
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer)
    autoSaveTimer = null
  }
}

function scheduleAutoSave(): void {
  cancelAutoSave()
  if (!canvasConfig.autoSave) return
  const rt = runtime.value
  if (!rt || rt.readOnly || !currentPath || !dirty.value) return
  const path = currentPath
  const docId = currentCoreDocId
  const delay = Math.min(60, Math.max(1, canvasConfig.autoSaveDelay)) * 1000
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null
    void performAutoSave(path, docId, rt)
  }, delay)
}

async function performAutoSave(
  path: string,
  docId: string | null,
  rt: CanvasRuntime
): Promise<void> {
  if (autoSaving || !canvasConfig.autoSave) return
  if (runtime.value !== rt || currentPath !== path || rt.readOnly || !dirty.value) return
  if (busy) {
    scheduleAutoSave()
    return
  }
  autoSaving = true
  try {
    rt.flush()
    if (!rt.isDirty()) return
    const text = rt.text()
    await api.writeFile(path, text)
    await markCoreSaved(text, path, currentName, docId)
    if (runtime.value === rt && currentPath === path) {
      rt.markSaved(text)
      dirty.value = rt.isDirty()
      autoSaveErrorNotified = false
      updateTitle()
      if (dirty.value) scheduleAutoSave()
      else cancelAutoSave()
    }
  } catch (err) {
    if (!autoSaveErrorNotified) {
      autoSaveErrorNotified = true
      notifyError('自动保存', err)
    }
  } finally {
    autoSaving = false
  }
}

function applyCanvasConfig(raw: CanvasEditorConfig | null | undefined): void {
  if (!raw) return
  canvasConfig.autoSave = raw.autoSave !== false
  const delay = Number(raw.autoSaveDelay)
  canvasConfig.autoSaveDelay = Number.isFinite(delay)
    ? Math.min(60, Math.max(1, Math.round(delay)))
    : 1
  if (!canvasConfig.autoSave) cancelAutoSave()
  else if (dirty.value && currentPath) scheduleAutoSave()
}

// ---------- 共享核心服务(idraw-core) ----------

let currentCoreDocId: string | null = null
let currentCoreRevision = 0
let coreSyncTimer: ReturnType<typeof setTimeout> | null = null
let pendingCoreText: string | null = null
let coreChain: Promise<void> = Promise.resolve()

function cancelCoreSync(): void {
  if (coreSyncTimer) {
    clearTimeout(coreSyncTimer)
    coreSyncTimer = null
  }
  pendingCoreText = null
}

function detachCoreDocument(): void {
  cancelCoreSync()
  const old = currentCoreDocId
  currentCoreDocId = null
  currentCoreRevision = 0
  if (old && api.core) {
    const core = api.core
    void core.close(old).catch(() => undefined)
  }
}

function queueCoreUpdate(docId: string, text: string): void {
  const core = api.core
  if (!core) return
  coreChain = coreChain.then(async () => {
    if (currentCoreDocId !== docId) return
    try {
      const result = await core.update(docId, text, currentCoreRevision)
      if (currentCoreDocId !== docId) return
      if (result.conflict && result.snapshot) {
        currentCoreRevision = result.snapshot.revision
        if (pendingCoreText === null) {
          runtime.value?.applyRemote(result.snapshot.text, result.snapshot.dirty)
        } else {
          flushCoreUpdate()
        }
      } else if (typeof result.revision === 'number') {
        currentCoreRevision = result.revision
      }
    } catch (err) {
      console.warn('[iDraw] 同步共享核心失败:', err)
    }
  })
}

function flushCoreUpdate(): void {
  if (coreSyncTimer) {
    clearTimeout(coreSyncTimer)
    coreSyncTimer = null
  }
  const docId = currentCoreDocId
  const text = pendingCoreText
  pendingCoreText = null
  if (!docId || text === null || !api.core) return
  queueCoreUpdate(docId, text)
}

function scheduleCoreUpdate(text: string): void {
  if (!currentCoreDocId || !api.core) return
  pendingCoreText = text
  if (coreSyncTimer) return
  coreSyncTimer = setTimeout(() => {
    coreSyncTimer = null
    flushCoreUpdate()
  }, 60)
}

async function markCoreSaved(
  text: string,
  path: string,
  name?: string,
  targetDocId?: string | null
): Promise<void> {
  const docId = targetDocId !== undefined ? targetDocId : currentCoreDocId
  const core = api.core
  if (!docId || !core) return
  cancelCoreSync()
  const run = coreChain.then(async () => {
    try {
      const doc = await core.markSaved({
        docId,
        text,
        path,
        ...(name ? { name } : {})
      })
      if (currentCoreDocId === docId) currentCoreRevision = doc.revision
    } catch (err) {
      console.warn('[iDraw] 同步共享核心保存状态失败:', err)
    }
  })
  coreChain = run.catch(() => undefined)
  await run
}

function handleCoreChanged(doc: CoreDocument): void {
  if (!doc || !currentCoreDocId || doc.docId !== currentCoreDocId) return
  currentCoreRevision = doc.revision
  if (pendingCoreText !== null) {
    flushCoreUpdate()
    return
  }
  runtime.value?.applyRemote(doc.text, doc.dirty)
  if (doc.path && doc.path !== currentPath) {
    currentPath = doc.path
    currentName = doc.name || fileNameOf(doc.path)
    runtime.value?.setPath(doc.path, currentName)
    updateTitle()
  }
}

function attachCoreDocument(
  text: string,
  path: string | null,
  name: string,
  loadId: string | undefined,
  rt: CanvasRuntime
): void {
  const core = api.core
  if (!core || currentCoreDocId) return
  void core
    .create({
      text,
      name,
      ...(path ? { path } : {}),
      ...(loadId ? { loadId } : {})
    })
    .then(doc => {
      if (runtime.value !== rt || currentCoreDocId) return
      currentCoreDocId = doc.docId
      currentCoreRevision = doc.revision
      if (doc.path && doc.path !== currentPath) {
        currentPath = doc.path
        currentName = doc.name || fileNameOf(doc.path)
        rt.setPath(doc.path, currentName)
      }
      const latest = rt.text()
      if (latest !== doc.text) {
        pendingCoreText = latest
        flushCoreUpdate()
      }
      updateTitle()
    })
    .catch(err => {
      console.warn('[iDraw] 注册共享核心文档失败:', err)
    })
}

async function loadDocumentText(
  path: string
): Promise<{ text: string; coreDoc: CoreDocument | null }> {
  if (api.core) {
    try {
      const doc = await api.core.open(path)
      return { text: doc.text, coreDoc: doc }
    } catch (err) {
      console.warn('[iDraw] 共享核心打开失败,退回直接读取文件:', err)
    }
  }
  return { text: await api.readFile(path), coreDoc: null }
}

function updateTitle(): void {
  scheduleReport()
}

function reportDocument(withText: boolean): void {
  if (!api.reportDocument) return
  const rt = runtime.value
  let text: string | undefined
  if (withText && dirty.value && rt && !rt.readOnly) {
    try {
      rt.flush()
      text = rt.text()
    } catch {
      text = undefined
    }
  }
  api.reportDocument({
    path: currentPath,
    name: currentName,
    dirty: dirty.value,
    text,
    loadId: currentLoadId,
    ...(currentCoreDocId ? { docId: currentCoreDocId } : {})
  })
}

/**
 * 立即同步文件身份与脏标记;正文文本延迟上报,避免每一步操作都序列化整张画布。
 * 关闭面板/页面卸载时会再发一次带文本的版本(见 beforeUnload)。
 */
function scheduleReport(): void {
  if (!api.reportDocument) return
  reportDocument(false)
  if (reportTimer) {
    clearTimeout(reportTimer)
    reportTimer = null
  }
  if (!dirty.value) return
  reportTimer = setTimeout(() => {
    reportTimer = null
    reportDocument(true)
  }, 1200)
}

function mountDocument(
  text: string,
  path: string | null,
  name: string,
  loadId?: string,
  coreDoc: CoreDocument | null = null
): void {
  cancelAutoSave()
  detachCoreDocument()
  runtime.value?.dispose()
  autoSaveErrorNotified = false
  currentCoreDocId = coreDoc?.docId ?? null
  currentCoreRevision = coreDoc?.revision ?? 0
  const next = createCanvasRuntime({
    path: coreDoc?.path ?? path,
    fileName: coreDoc?.name || name,
    text,
    host: imarkHost,
    onDirtyChange: value => {
      dirty.value = value
      updateTitle()
    },
    onChange: value => {
      scheduleCoreUpdate(value)
      scheduleAutoSave()
    }
  })
  runtime.value = next
  currentPath = coreDoc?.path ?? path
  currentName = coreDoc?.name || name
  currentLoadId = loadId
  dirty.value = false
  docKey.value += 1
  if (!coreDoc) attachCoreDocument(text, path, name, loadId, next)
  updateTitle()
}

/** 有未保存改动时先问用户;返回 false 表示用户取消了当前操作 */
async function canLeave(): Promise<boolean> {
  cancelAutoSave()
  if (!dirty.value) return true
  const choice = await api.confirmDiscard(currentName)
  if (choice === 'cancel') {
    scheduleAutoSave()
    return false
  }
  if (choice === 'discard') return true
  const saved = await save(false)
  if (!saved) scheduleAutoSave()
  return saved
}

/** 名称已由宿主问过:先写一张空白骨架,文件从创建那一刻就存在(与新建文件一致) */
async function createAt(path: string): Promise<void> {
  busy = true
  try {
    await api.writeFile(path, BLANK_SVG)
    let coreDoc: CoreDocument | null = null
    if (api.core) {
      try {
        coreDoc = await api.core.create({
          text: BLANK_SVG,
          name: fileNameOf(path),
          path
        })
      } catch (err) {
        console.warn('[iDraw] 共享核心新建文档失败:', err)
      }
    }
    mountDocument(BLANK_SVG, path, fileNameOf(path), undefined, coreDoc)
  } catch (err) {
    notifyError('新建画布', err)
  } finally {
    busy = false
  }
}

function newDocument(): void {
  void (async () => {
    if (busy || !(await canLeave())) return
    // 插件里先弹名称输入框,确认后才建画布;独立版仍是未命名画布 + 保存时选路径
    if (api.newCanvasDialog) {
      const path = await api.newCanvasDialog()
      if (path) await createAt(path)
      return
    }
    mountDocument(BLANK_SVG, null, '未命名.svg')
  })()
}

async function save(saveAs: boolean): Promise<boolean> {
  const rt = runtime.value
  if (!rt) return false
  if (rt.readOnly) {
    pushNotice('外部 SVG 为只读预览，不能保存。')
    return false
  }
  if (busy) return false
  cancelAutoSave()
  busy = true
  try {
    rt.flush()
    const text = rt.text()
    let target = currentPath
    if (!target || saveAs) {
      target = await api.saveFileDialog({
        defaultName: currentName,
        defaultDir: currentPath ? dirNameOf(currentPath) : undefined,
        kind: 'svg'
      })
      if (!target) return false
    }
    await api.writeFile(target, text)
    await markCoreSaved(text, target, fileNameOf(target))
    rt.markSaved(text)
    currentPath = target
    currentName = fileNameOf(target)
    rt.setPath(target, currentName)
    dirty.value = rt.isDirty()
    autoSaveErrorNotified = false
    updateTitle()
    return true
  } catch (err) {
    notifyError('保存', err)
    return false
  } finally {
    busy = false
  }
}

async function openPath(path: string): Promise<void> {
  if (busy || !(await canLeave())) return
  try {
    const loaded = await loadDocumentText(path)
    mountDocument(loaded.text, path, fileNameOf(path), undefined, loaded.coreDoc)
  } catch (err) {
    notifyError('打开文件', err)
  }
}

function openDialog(): void {
  void (async () => {
    if (busy) return
    const path = await api.openFileDialog()
    if (path) await openPath(path)
  })()
}

async function exportPng(): Promise<void> {
  const rt = runtime.value
  if (!rt) return
  if (rt.readOnly) {
    pushNotice('外部 SVG 为只读预览，无法导出。')
    return
  }
  await rt.exportPng()
}

/** 插件 webview 没有 Electron 菜单,把 iMark 菜单的快捷键补在页面内 */
function onKeydown(e: KeyboardEvent): void {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return
  const key = e.key.toLowerCase()
  if (key === 's') {
    e.preventDefault()
    void save(e.shiftKey)
  } else if (key === 'o') {
    e.preventDefault()
    openDialog()
  } else if (key === 'n' && !e.shiftKey) {
    e.preventDefault()
    newDocument()
  } else if (key === 'e' && e.shiftKey) {
    e.preventDefault()
    void exportPng()
  }
}

function handleMenuCommand(command: MenuCommand): void {
  const rt = runtime.value
  switch (command) {
    case 'file:new':
      newDocument()
      break
    case 'file:open':
      openDialog()
      break
    case 'file:save':
      void save(false)
      break
    case 'file:save-as':
      void save(true)
      break
    case 'file:export-png':
      void exportPng()
      break
    case 'edit:undo':
      rt?.undo()
      break
    case 'edit:redo':
      rt?.redo()
      break
    case 'edit:select-all':
      rt?.selectAll()
      break
    case 'edit:delete':
      rt?.deleteSelection()
      break
  }
}

function beforeUnload(e: BeforeUnloadEvent): void {
  cancelAutoSave()
  // 宿主关闭面板/应用时,iframe 可能不会得到第二次机会;先同步交出最新文本
  reportDocument(true)
  if (!dirty.value) return
  e.preventDefault()
  e.returnValue = ''
}

function handleRenamed(from: string, to: string): void {
  if (currentPath !== from) return
  currentPath = to
  currentName = fileNameOf(to)
  runtime.value?.setPath(to, currentName)
  const docId = currentCoreDocId
  if (docId && api.core) {
    void api.core
      .rename(docId, to, currentName)
      .then(doc => {
        if (currentCoreDocId === docId) currentCoreRevision = doc.revision
      })
      .catch(err => console.warn('[iDraw] 同步共享核心重命名失败:', err))
  }
  cancelAutoSave()
  if (dirty.value) scheduleAutoSave()
  updateTitle()
}

onMounted(() => {
  mountDocument(BLANK_SVG, null, '未命名.svg')
  unsubscribeMenu = api.onMenuCommand(handleMenuCommand)
  unsubscribeOpen = api.onOpenFile(path => void openPath(path))
  unsubscribeNew =
    api.onNewFile?.(path => {
      void (async () => {
        if (busy || !(await canLeave())) return
        await createAt(path)
      })()
    }) ?? null
  unsubscribeLoad =
    api.onLoadCanvas?.(payload => {
      void (async () => {
        if (busy || !(await canLeave())) return
        mountDocument(payload.text, null, payload.name || '未命名.svg', payload.loadId)
      })()
    }) ?? null
  unsubscribeRenamed = api.onRenamed?.(handleRenamed) ?? null
  unsubscribeCore = api.core?.onChanged(handleCoreChanged) ?? null
  unsubscribeConfig = api.onCanvasConfigChanged?.(applyCanvasConfig) ?? null
  void api
    .getCanvasConfig?.()
    .then(applyCanvasConfig)
    .catch(err => console.warn('[iDraw] 读取自动保存配置失败:', err))
  window.addEventListener('beforeunload', beforeUnload)
  window.addEventListener('keydown', onKeydown)
  void api.takePendingOpenFile().then(path => {
    if (path) void openPath(path)
  })
})

onBeforeUnmount(() => {
  cancelAutoSave()
  if (reportTimer) clearTimeout(reportTimer)
  reportDocument(true)
  unsubscribeMenu?.()
  unsubscribeOpen?.()
  unsubscribeNew?.()
  unsubscribeLoad?.()
  unsubscribeRenamed?.()
  unsubscribeCore?.()
  unsubscribeConfig?.()
  window.removeEventListener('beforeunload', beforeUnload)
  window.removeEventListener('keydown', onKeydown)
  detachCoreDocument()
  runtime.value?.dispose()
  runtime.value = null
})
</script>

<template>
  <div class="imark-app">
    <div v-if="runtime" :key="docKey" class="canvas-pane" data-idraw-canvas-pane>
      <CanvasToolbar v-if="!runtime.readOnly" :runtime="runtime" />
      <CanvasView :runtime="runtime" />
    </div>
    <div v-else class="idraw-loading">正在准备画布…</div>

    <div class="idraw-toasts" aria-live="polite">
      <button
        v-for="toast in toasts.list"
        :key="toast.id"
        class="idraw-toast"
        :class="toast.level"
        type="button"
        @click="dismissToast(toast.id)"
      >
        {{ toast.message }}
      </button>
    </div>
  </div>
</template>
