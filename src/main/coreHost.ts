/**
 * 独立版主进程里的共享核心客户端。
 *
 * 应用一启动就尝试连接/拉起 idraw-core:如果 iDraw 先启动,它负责提供核心;
 * iMark(或其插件宿主)之后连到的是同一份进程与公共安装目录。渲染层的
 * `window.idraw.core` 通过这里的 IPC 访问核心服务。
 */
import { app, ipcMain, type BrowserWindow } from 'electron'
import coreSource from '../core/service.js?raw'
import { CoreClient, CORE_VERSION } from '../core/client'
import { IPC } from '@shared/ipc'
import type { CoreDocument, CoreStatus, CoreUpdateResult } from '@shared/api'

let client: CoreClient | null = null

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function startCoreHost(getWindow: () => BrowserWindow | null): void {
  if (client) return
  const core = new CoreClient({
    appName: 'iDraw',
    appVersion: app.getVersion(),
    sourceText: coreSource.replace(/\r\n/g, '\n'),
    executable: process.execPath
  })
  client = core
  core.onEvent(({ event, data }) => {
    if (event !== 'documentUpdated') return
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send(IPC.CoreChanged, data)
  })
  ipcMain.handle(IPC.CoreOpen, (_event, payload: { path: string }): Promise<CoreDocument> =>
    core.request<CoreDocument>('openDocument', { path: payload?.path })
  )
  ipcMain.handle(
    IPC.CoreCreate,
    (_event, payload: { text: string; name: string; path?: string | null; loadId?: string }) =>
      core.request<CoreDocument>('createDocument', {
        text: payload?.text ?? '',
        name: payload?.name ?? '未命名.svg',
        ...(payload?.path ? { path: payload.path } : {}),
        ...(payload?.loadId ? { loadId: payload.loadId } : {})
      })
  )
  ipcMain.handle(
    IPC.CoreUpdate,
    (_event, payload: { docId: string; text: string; baseRevision?: number }) =>
      core.request<CoreUpdateResult>('updateDocument', {
        docId: payload?.docId,
        text: payload?.text ?? '',
        ...(typeof payload?.baseRevision === 'number' ? { baseRevision: payload.baseRevision } : {})
      })
  )
  ipcMain.handle(
    IPC.CoreMarkSaved,
    (_event, payload: { docId: string; text: string; path?: string | null; name?: string }) =>
      core.request<CoreDocument>('markSaved', {
        docId: payload?.docId,
        text: payload?.text ?? '',
        ...(payload?.path ? { path: payload.path } : {}),
        ...(payload?.name ? { name: payload.name } : {})
      })
  )
  ipcMain.handle(
    IPC.CoreRename,
    (_event, payload: { docId: string; path: string; name?: string }) =>
      core.request<CoreDocument>('renameDocument', {
        docId: payload?.docId,
        path: payload?.path,
        ...(payload?.name ? { name: payload.name } : {})
      })
  )
  ipcMain.handle(IPC.CoreClose, (_event, payload: { docId: string }) =>
    core.request('closeDocument', { docId: payload?.docId })
  )
  ipcMain.handle(IPC.CoreStatus, async (): Promise<CoreStatus> => {
    try {
      const stats = await core.request<{
        pid: number
        coreVersion: string
        clients: number
        documents: number
      }>('stats')
      return { connected: true, ...stats }
    } catch (err) {
      return { connected: false, error: errorText(err) }
    }
  })

  // 第一个启动的宿主负责拉起核心服务(异步,不阻塞窗口创建)
  void core.start().catch(err => {
    console.error(`[iDraw] 共享核心服务启动失败(${CORE_VERSION}):`, err)
  })
}

export function stopCoreHost(): void {
  client?.stop()
  client = null
}
