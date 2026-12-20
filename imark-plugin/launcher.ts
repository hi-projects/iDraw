/**
 * 在独立 iDraw 应用里打开画布。
 *
 * 插件宿主没有 Electron 的 shell 模块,这里用 Node 子进程完成两件事:
 *   - 找到 iDraw 可执行文件/开发仓库目录并带着画布路径启动;
 *   - 找不到时退回系统默认的 .svg 打开方式。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

export interface AppLaunchTarget {
  command: string
  args: string[]
}

function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isExecutable(path: string): boolean {
  if (!isFile(path)) return false
  if (process.platform === 'win32') return true
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function electronBinaryOf(repoDir: string): string | null {
  const candidates = [
    join(repoDir, 'node_modules', 'electron', 'dist', 'electron.exe'),
    join(repoDir, 'node_modules', 'electron', 'dist', 'electron'),
    join(repoDir, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function packagedBinaryOf(dir: string): string | null {
  const names =
    process.platform === 'win32'
      ? ['iDraw.exe', 'idraw.exe']
      : process.platform === 'darwin'
        ? ['iDraw.app/Contents/MacOS/iDraw', 'iDraw']
        : ['iDraw', 'idraw']
  const relativeCandidates = [
    '',
    join('dist', 'win-unpacked'),
    join('dist', 'linux-unpacked'),
    join('dist', 'mac'),
    join('release', 'win-unpacked'),
    join('release', 'linux-unpacked')
  ]
  for (const rel of relativeCandidates) {
    for (const name of names) {
      const candidate = rel ? join(dir, rel, name) : join(dir, name)
      if (process.platform === 'win32' ? isFile(candidate) : isExecutable(candidate)) return candidate
    }
  }
  return null
}

/** 把用户配置的路径(可执行文件或 iDraw 仓库目录)解析成启动目标 */
function targetFromPath(raw: string): AppLaunchTarget | null {
  const path = resolve(expandHome(raw.trim()))
  if (!existsSync(path)) return null

  if (path.toLowerCase().endsWith('.app') && isDirectory(path)) {
    return { command: 'open', args: ['-a', path] }
  }
  if (isFile(path)) return { command: path, args: [] }
  if (!isDirectory(path)) return null

  const exe = packagedBinaryOf(path)
  if (exe) return { command: exe, args: [] }

  // 开发仓库:直接用仓库里的 Electron 运行 out/main/index.js
  const pkgFile = join(path, 'package.json')
  if (isFile(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { name?: unknown; main?: unknown }
      const main = typeof pkg.main === 'string' ? pkg.main : 'out/main/index.js'
      if (pkg.name === 'idraw' && existsSync(join(path, main))) {
        const electron = electronBinaryOf(path)
        if (electron) return { command: electron, args: [path] }
      }
    } catch {
      /* 不是合法的 package.json,继续找可执行文件 */
    }
  }
  return null
}

function whichSync(name: string): string | null {
  const pathEnv = process.env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

function candidatePaths(configured: string): string[] {
  const out: string[] = []
  const add = (value: string | undefined | null): void => {
    if (!value) return
    const trimmed = value.trim()
    if (trimmed) out.push(trimmed)
  }

  add(configured)
  add(process.env.IDRAW_APP_PATH)

  const bases = [process.cwd(), process.env.INIT_CWD].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  )
  for (const base of bases) {
    add(resolve(base, '..', 'iDraw'))
    add(resolve(base, '..', 'iDraw-main'))
    add(resolve(base, '..', 'iDraw', 'dist', 'win-unpacked', 'iDraw.exe'))
    add(resolve(base, 'iDraw'))
  }

  const home = homedir()
  if (process.platform === 'win32') {
    for (const env of ['LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'APPDATA']) {
      const base = process.env[env]
      if (!base) continue
      add(join(base, 'Programs', 'iDraw', 'iDraw.exe'))
      add(join(base, 'iDraw', 'iDraw.exe'))
    }
  } else if (process.platform === 'darwin') {
    add('/Applications/iDraw.app')
    add(join(home, 'Applications', 'iDraw.app'))
  } else {
    add('/opt/iDraw/iDraw')
    add('/usr/bin/iDraw')
    add('/usr/bin/idraw')
    add(join(home, '.local', 'bin', 'iDraw'))
    add(join(home, '.local', 'bin', 'idraw'))
  }
  return out
}

/** 解析 iDraw 独立应用位置;找不到返回 null */
export function resolveIdrawApp(configured: string): AppLaunchTarget | null {
  const seen = new Set<string>()
  for (const candidate of candidatePaths(configured)) {
    const key = candidate.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const target = targetFromPath(candidate)
    if (target) return target
  }
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    for (const name of ['iDraw', 'idraw']) {
      const found = whichSync(name)
      if (found) return { command: found, args: [] }
    }
  }
  return null
}

function spawnDetached(
  command: string,
  args: string[],
  options: { windowsHide?: boolean; windowsVerbatimArguments?: boolean; env?: NodeJS.ProcessEnv } = {}
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    let settled = false
    let child: ChildProcess
    try {
      child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: options.windowsHide ?? false,
        windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
        env: options.env ?? process.env
      })
    } catch (err) {
      reject(err)
      return
    }
    child.once('error', err => {
      if (settled) return
      settled = true
      reject(err)
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      child.unref()
      resolvePromise()
    })
  })
}

/** 用解析出的 iDraw 应用打开画布 */
export function launchCanvasInApp(target: AppLaunchTarget, canvasPath: string): Promise<void> {
  /*
   * 从 iMark 的扩展宿主里启动独立 Electron 时,不能把宿主的环境变量原样带过去:
   * - ELECTRON_RENDERER_URL 是 iMark 开发模式的 renderer 地址,独立 iDraw 的
   *   main 看到它就会去加载 iMark 页面,结果是一扇标题为 iMark 的白屏窗口;
   * - ELECTRON_RUN_AS_NODE 会让 Electron 以 Node 模式运行,根本不出窗口。
   */
  const env = { ...process.env }
  delete env.ELECTRON_RENDERER_URL
  delete env.ELECTRON_RUN_AS_NODE
  delete env.VITE_DEV_SERVER_URL
  return spawnDetached(target.command, [...target.args, canvasPath], { env })
}

/** 用系统默认应用打开画布(Windows 走 cmd start,macOS open,Linux xdg-open) */
export function openCanvasWithDefaultApp(canvasPath: string): Promise<void> {
  if (process.platform === 'win32') {
    const quoted = `"${canvasPath.replace(/"/g, '""')}"`
    const command = `start "" ${quoted}`
    return spawnDetached(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], {
      windowsHide: true,
      windowsVerbatimArguments: true
    })
  }
  if (process.platform === 'darwin') {
    return spawnDetached('open', [canvasPath])
  }
  return spawnDetached('xdg-open', [canvasPath])
}
