/**
 * iDraw 被宿主(目前是 iMark 插件)嵌入时的消息协议。
 *
 * 独立运行时这层完全不存在:`preload` 暴露的 `window.idraw` 直接是 Electron IPC。
 * 插件 webview 里由 `src/webview/bridge.ts` 用 postMessage 实现同一套 `WindowApi`,
 * 宿主侧 `imark-plugin/main.ts` 再翻译成插件 API(工作区文件、输入框、确认框)。
 *
 * 这里只放两边共享的**类型与字符串常量**,不 import 任何运行时模块。
 */

import type {
  CanvasEditorConfig,
  CoreDocument,
  CoreUpdateResult,
  DiscardChoice,
  DocumentStateReport,
  MenuCommand,
  SaveFileDialogOptions
} from './api'

export const HOST_REQUEST = 'idraw:request'
export const HOST_RESPONSE = 'idraw:response'
export const HOST_MENU = 'idraw:menu'
export const HOST_OPEN = 'idraw:open'
export const HOST_NEW = 'idraw:new'
/** 宿主把一份未落盘的画布内容交给 webview 直接进入编辑(首次保存时再命名) */
export const HOST_LOAD = 'idraw:load'
/** 画布文件在外部被重命名:webview 据此更新当前路径与标题 */
export const HOST_RENAME = 'idraw:rename'
/** 共享核心服务推来其他使用者的文档更新 */
export const HOST_CORE_CHANGED = 'idraw:core-changed'
/** 扩展设置变化后把最新编辑器配置(自动保存)推给 webview */
export const HOST_CONFIG = 'idraw:config'

export interface HostRequestMap {
  'open-dialog': { args: undefined; result: string | null }
  'save-dialog': { args: { options: SaveFileDialogOptions }; result: string | null }
  /** 宿主询问画布名称并返回要新建的绝对路径;用户取消时返回 null */
  'new-dialog': { args: undefined; result: string | null }
  read: { args: { path: string }; result: string }
  write: { args: { path: string; content: string }; result: null }
  'write-bytes': { args: { path: string; base64: string }; result: null }
  confirm: { args: { fileName: string }; result: DiscardChoice }
  'take-pending': { args: undefined; result: string | null }
  report: { args: { state: DocumentStateReport }; result: null }
  'core-open': { args: { path: string }; result: CoreDocument }
  'core-create': {
    args: { text: string; name: string; path?: string | null; loadId?: string }
    result: CoreDocument
  }
  'core-update': {
    args: { docId: string; text: string; baseRevision?: number }
    result: CoreUpdateResult
  }
  'core-saved': {
    args: { docId: string; text: string; path?: string | null; name?: string }
    result: CoreDocument
  }
  'core-rename': {
    args: { docId: string; path: string; name?: string }
    result: CoreDocument
  }
  'core-close': { args: { docId: string }; result: null }
  'core-status': {
    args: undefined
    result: { connected: boolean; coreVersion?: string; pid?: number; clients?: number; documents?: number; error?: string }
  }
  config: { args: undefined; result: CanvasEditorConfig }
}

export type HostMethod = keyof HostRequestMap

export interface HostRequestMessage {
  type: typeof HOST_REQUEST
  id: number
  method: HostMethod
  args?: unknown
}

export interface HostResponseMessage {
  type: typeof HOST_RESPONSE
  id: number
  ok: boolean
  value?: unknown
  error?: string
}

export interface HostMenuMessage {
  type: typeof HOST_MENU
  command: MenuCommand
}

export interface HostOpenMessage {
  type: typeof HOST_OPEN
  path: string
}

/** 宿主已问过名称:按这个路径新建空白画布并打开 */
export interface HostNewMessage {
  type: typeof HOST_NEW
  path: string
}

/** 直接加载未落盘画布内容;loadId 用于宿主把它与待保存来源关联起来 */
export interface HostLoadMessage {
  type: typeof HOST_LOAD
  text: string
  name?: string
  loadId?: string
}

/** 当前打开的这张画布在磁盘上被改名了(from → to),不重建内容 */
export interface HostRenameMessage {
  type: typeof HOST_RENAME
  from: string
  to: string
}

/** 共享核心服务里的同一张画布被其他使用者修改/保存后的最新快照 */
export interface HostCoreChangedMessage {
  type: typeof HOST_CORE_CHANGED
  document: CoreDocument
}

/** 编辑器配置更新(自动保存开关 / 间隔) */
export interface HostConfigMessage {
  type: typeof HOST_CONFIG
  config: CanvasEditorConfig
}

/** 宿主 → webview。浏览器 postMessage 的外层包装见 bridge.ts。 */
export type HostToWebviewMessage =
  | HostResponseMessage
  | HostMenuMessage
  | HostOpenMessage
  | HostNewMessage
  | HostLoadMessage
  | HostRenameMessage
  | HostCoreChangedMessage
  | HostConfigMessage
