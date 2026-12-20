/**
 * iDraw 共享核心服务的 Node 客户端(主进程 / 扩展宿主使用)。
 *
 * 职责:
 *   1. 把随应用附带的 core.js 安装/更新到当前用户的公共目录(两台应用只有这一份);
 *   2. 发现已经在运行的核心服务;没有就用独立的 Electron(Node 模式)进程拉起它;
 *   3. 通过本机命名管道 / Unix socket 做带认证的 JSON 行协议请求,并接收文档变更事件;
 *   4. 最后一个使用者断开后由核心服务自行退出,客户端退出时只需断开发起连接。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const CORE_VERSION = '1.0.0'
export const CORE_PROTOCOL = 1

export interface CoreRuntimeInfo {
  pid: number
  endpoint: string
  token: string
  version: string
  protocol: number
  sharedEntry: string
  startedAt: number
}

export interface CoreHelloInfo {
  clientId: string
  coreVersion: string
  protocol: number
  pid: number
  startedAt: number
  sharedEntry: string
}

export interface CoreClientOptions {
  appName: string
  /** 应用版本,用于核心日志与诊断 */
  appVersion: string
  /** 随附的 core.js 文本(独立版通过 ?raw 嵌入) */
  sourceText?: string
  /** 或者随附的 core.js 文件路径(iMark 插件包里的 core.js) */
  sourcePath?: string
  /** 默认 process.execPath;测试可指定 node */
  executable?: string
}

export interface CoreEvent {
  event: string
  data: unknown
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolveTimer => setTimeout(resolveTimer, ms))
}

export function coreHome(): string {
  if (process.env.IDRAW_CORE_HOME) return resolve(process.env.IDRAW_CORE_HOME)
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    return join(base, 'iDrawCore')
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'iDrawCore')
  }
  const base = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  return join(base, 'idraw-core')
}

export function corePaths(): {
  home: string
  entry: string
  manifest: string
  runtimeDir: string
  runtimeFile: string
  spawnLock: string
  installLock: string
  endpoint: string
} {
  const home = coreHome()
  const runtimeDir = join(home, 'runtime')
  const hash = createHash('sha1')
    .update(`${home}:protocol:${CORE_PROTOCOL}`)
    .digest('hex')
    .slice(0, 10)
  return {
    home,
    entry: join(home, 'core.js'),
    manifest: join(home, 'core-manifest.json'),
    runtimeDir,
    runtimeFile: join(runtimeDir, 'runtime.json'),
    spawnLock: join(runtimeDir, 'spawn.lock'),
    installLock: join(runtimeDir, 'install.lock'),
    endpoint:
      process.platform === 'win32'
        ? `\\\\.\\pipe\\idraw-core-${hash}`
        : join(runtimeDir, `core-p${CORE_PROTOCOL}.sock`)
  }
}

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex')
}

function parseVersion(value: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value || '')
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 0]
}

function compareVersion(a: string, b: string): number {
  const x = parseVersion(a)
  const y = parseVersion(b)
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0)
  }
  return 0
}

interface CoreManifest {
  name: string
  version: string
  protocol: number
  sha256: string
  installedBy?: string
  installedAt?: number
}

function readManifest(file: string): CoreManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CoreManifest>
    if (typeof parsed.version !== 'string' || typeof parsed.sha256 !== 'string') return null
    return {
      name: typeof parsed.name === 'string' ? parsed.name : 'idraw-core',
      version: parsed.version,
      protocol: typeof parsed.protocol === 'number' ? parsed.protocol : 0,
      sha256: parsed.sha256,
      installedBy: parsed.installedBy,
      installedAt: parsed.installedAt
    }
  } catch {
    return null
  }
}

async function acquireInstallLock(lockFile: string, timeoutMs = 4000): Promise<() => void> {
  await mkdir(dirname(lockFile), { recursive: true })
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600)
      writeFileSync(fd, token)
      closeSync(fd)
      return () => {
        try {
          if (readFileSync(lockFile, 'utf8') === token) rmSync(lockFile, { force: true })
        } catch {
          /* ignore */
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      try {
        const info = await stat(lockFile)
        if (Date.now() - info.mtimeMs > 10000) rmSync(lockFile, { force: true })
      } catch {
        /* lock just disappeared */
      }
      await sleep(60)
    }
  }
  // 极端情况下不因为安装锁挡住启动;核心服务本身仍由 spawn.lock 保证单实例
  return () => undefined
}

/**
 * 把随应用附带的 core.js 同步到公共安装目录。
 *
 * 规则与“同一份硬盘副本”一致:
 *   - 目录里已有同主版本且更新的核心:直接复用它,旧宿主不覆盖新核心;
 *   - 已有同版本且内容哈希一致:复用;
 *   - 否则原子替换 core.js 并更新清单(安装者信息只用于诊断)。
 */
export async function installSharedCore(
  source: string,
  version: string,
  appName: string
): Promise<{ entry: string; version: string; reused: boolean }> {
  const paths = corePaths()
  await mkdir(paths.runtimeDir, { recursive: true })
  const release = await acquireInstallLock(paths.installLock)
  try {
    const hash = sha256(source)
    const manifest = readManifest(paths.manifest)
    const existingHash =
      existsSync(paths.entry) && existsSync(paths.manifest)
        ? sha256(readFileSync(paths.entry))
        : ''
    if (
      manifest &&
      manifest.protocol === CORE_PROTOCOL &&
      existsSync(paths.entry) &&
      existingHash === manifest.sha256
    ) {
      const sameVersion = manifest.version === version && manifest.sha256 === hash
      const newerBuild = compareVersion(manifest.version, version) > 0
      const sameMajor =
        parseVersion(manifest.version)[0] === parseVersion(version)[0] &&
        manifest.protocol === CORE_PROTOCOL
      if (sameVersion || (newerBuild && sameMajor)) {
        return { entry: paths.entry, version: manifest.version, reused: true }
      }
    }

    const entryTmp = `${paths.entry}.${process.pid}.${Date.now()}.tmp`
    const manifestTmp = `${paths.manifest}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(entryTmp, source, 'utf8')
    writeFileSync(
      manifestTmp,
      JSON.stringify(
        {
          name: 'idraw-core',
          version,
          protocol: CORE_PROTOCOL,
          sha256: hash,
          installedBy: appName,
          installedAt: Date.now()
        } satisfies CoreManifest,
        null,
        2
      ) + '\n',
      'utf8'
    )
    try {
      // Windows 上旧核心进程一般已经读完脚本并关闭句柄,可以直接原子替换
      await rename(entryTmp, paths.entry)
      await rename(manifestTmp, paths.manifest)
      return { entry: paths.entry, version, reused: false }
    } catch (err) {
      await rm(entryTmp, { force: true }).catch(() => undefined)
      await rm(manifestTmp, { force: true }).catch(() => undefined)
      // 正在运行的旧核心占用了文件时,只要现有副本仍然完整就先用着
      if (manifest && existsSync(paths.entry) && sha256(readFileSync(paths.entry)) === manifest.sha256) {
        return { entry: paths.entry, version: manifest.version, reused: true }
      }
      throw err
    }
  } finally {
    release()
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readRuntimeFile(file: string): CoreRuntimeInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CoreRuntimeInfo>
    if (
      typeof parsed.pid !== 'number' ||
      typeof parsed.endpoint !== 'string' ||
      typeof parsed.token !== 'string' ||
      typeof parsed.protocol !== 'number'
    ) {
      return null
    }
    return {
      pid: parsed.pid,
      endpoint: parsed.endpoint,
      token: parsed.token,
      version: typeof parsed.version === 'string' ? parsed.version : '',
      protocol: parsed.protocol,
      sharedEntry: typeof parsed.sharedEntry === 'string' ? parsed.sharedEntry : '',
      startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0
    }
  } catch {
    return null
  }
}

function removeStaleRuntime(file: string, token?: string): void {
  try {
    const current = readRuntimeFile(file)
    if (!current) {
      rmSync(file, { force: true })
      return
    }
    if (token && current.token !== token) return
    if (!processAlive(current.pid)) rmSync(file, { force: true })
  } catch {
    /* ignore */
  }
}

function sanitizedSpawnEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'ELECTRON_RENDERER_URL' || key === 'VITE_DEV_SERVER_URL') continue
    if (key === 'ELECTRON_RUN_AS_NODE') continue
    env[key] = value
  }
  env.ELECTRON_RUN_AS_NODE = '1'
  if (process.env.IDRAW_CORE_HOME) env.IDRAW_CORE_HOME = process.env.IDRAW_CORE_HOME
  return env
}

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export class CoreClient {
  private readonly opts: CoreClientOptions
  private entryPath = ''
  private socket: Socket | null = null
  private buffer = ''
  private seq = 0
  private pending = new Map<number, PendingRequest>()
  private ready: Promise<void> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectPromise: Promise<void> | null = null
  private stopped = false
  private listeners = new Set<(event: CoreEvent) => void>()
  private spawnFailures = 0
  helloInfo: CoreHelloInfo | null = null

  constructor(options: CoreClientOptions) {
    this.opts = options
  }

  onEvent(listener: (event: CoreEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: string, data: unknown): void {
    for (const listener of [...this.listeners]) {
      try {
        listener({ event, data })
      } catch {
        /* 监听器异常不能打断协议循环 */
      }
    }
  }

  /** 启动(或发现已运行的)共享核心并完成认证;幂等 */
  start(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('核心客户端已停止'))
    if (!this.ready) {
      this.ready = this.doStart().catch(err => {
        this.ready = null
        throw err
      })
    }
    return this.ready
  }

  private async doStart(): Promise<void> {
    let source = this.opts.sourceText
    if (!source && this.opts.sourcePath) source = readFileSync(this.opts.sourcePath, 'utf8')
    if (!source) throw new Error('缺少共享核心脚本(core.js)')
    const installed = await installSharedCore(source, CORE_VERSION, this.opts.appName)
    this.entryPath = installed.entry
    await this.ensureConnection()
    if (this.opts.appName) {
      // 仅用于确认连接在握手后仍然健康
      try {
        await this.rawRequest('ping', {}, 1500)
      } catch {
        /* 忽略:握手已经成功,ping 失败交给重连机制 */
      }
    }
  }

  stop(): void {
    this.stopped = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.rejectPending(new Error('核心客户端已停止'))
    this.dropSocket()
    this.helloInfo = null
  }

  async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.stopped) throw new Error('核心客户端已停止')
    await this.start()
    if (!this.socket) {
      await this.reconnect()
      if (!this.socket) throw new Error('无法连接共享核心服务')
    }
    return (await this.rawRequest(method, params)) as T
  }

  private rejectPending(error: Error): void {
    for (const [, item] of this.pending) {
      clearTimeout(item.timer)
      item.reject(error)
    }
    this.pending.clear()
  }

  private dropSocket(): void {
    const socket = this.socket
    this.socket = null
    this.buffer = ''
    if (socket) {
      socket.removeAllListeners()
      try {
        socket.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    if (this.buffer.length > 64 * 1024 * 1024) {
      this.dropSocket()
      return
    }
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      if (!line.trim()) continue
      let message: Record<string, unknown>
      try {
        message = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (message.type === 'event') {
        this.emit(String(message.event || ''), message.data)
        continue
      }
      if (message.type !== 'response') continue
      const id = typeof message.id === 'number' ? message.id : -1
      const item = this.pending.get(id)
      if (!item) continue
      this.pending.delete(id)
      clearTimeout(item.timer)
      if (message.ok === true) item.resolve(message.result)
      else item.reject(new Error(typeof message.error === 'string' ? message.error : '核心服务请求失败'))
    }
  }

  private rawRequest(method: string, params: Record<string, unknown>, timeoutMs = 15000): Promise<unknown> {
    const socket = this.socket
    if (!socket || socket.destroyed) return Promise.reject(new Error('核心服务未连接'))
    const id = ++this.seq
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectRequest(new Error(`核心服务请求超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer })
      try {
        socket.write(JSON.stringify({ type: 'request', id, method, params }) + '\n')
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        rejectRequest(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private async connectRuntime(runtime: CoreRuntimeInfo): Promise<void> {
    const socket = await new Promise<Socket>((resolveConnect, rejectConnect) => {
      const candidate = connect(runtime.endpoint)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        candidate.destroy()
        rejectConnect(new Error('连接核心服务超时'))
      }, 1200)
      candidate.once('connect', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveConnect(candidate)
      })
      candidate.once('error', err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        candidate.destroy()
        rejectConnect(err instanceof Error ? err : new Error(String(err)))
      })
    })
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 5000)
    socket.setEncoding('utf8')
    this.socket = socket
    this.buffer = ''
    socket.on('data', chunk => {
      if (this.socket === socket) this.onData(String(chunk))
    })
    socket.on('error', () => {
      /* close 事件统一处理 */
    })
    socket.on('close', () => {
      if (this.socket !== socket) return
      this.socket = null
      this.buffer = ''
      this.rejectPending(new Error('核心服务连接已断开'))
      this.helloInfo = null
      if (!this.stopped) this.scheduleReconnect()
    })
    try {
      const hello = (await this.rawRequest(
        'hello',
        {
          token: runtime.token,
          app: this.opts.appName,
          version: this.opts.appVersion,
          protocol: CORE_PROTOCOL
        },
        2000
      )) as CoreHelloInfo
      this.helloInfo = hello
      const wasReconnect = this.everConnected
      this.everConnected = true
      this.spawnFailures = 0
      this.emit(wasReconnect ? 'coreReconnected' : 'coreConnected', hello)
    } catch (err) {
      this.dropSocket()
      throw err
    }
  }

  private everConnected = false

  private async tryRuntime(): Promise<boolean> {
    const paths = corePaths()
    const runtime = readRuntimeFile(paths.runtimeFile)
    if (!runtime) return false
    if (runtime.protocol !== CORE_PROTOCOL) return false
    if (!processAlive(runtime.pid)) {
      removeStaleRuntime(paths.runtimeFile, runtime.token)
      return false
    }
    try {
      await this.connectRuntime(runtime)
      return true
    } catch {
      return false
    }
  }

  private releaseSpawnLock(lockFile: string, token: string): void {
    try {
      if (readFileSync(lockFile, 'utf8') === token) rmSync(lockFile, { force: true })
    } catch {
      /* ignore */
    }
  }

  private cleanupStaleSpawnLock(lockFile: string): void {
    try {
      const info = statSync(lockFile)
      if (Date.now() - info.mtimeMs > 10000) {
        rmSync(lockFile, { force: true })
        return
      }
      const raw = readFileSync(lockFile, 'utf8')
      const pid = Number(raw.split(':')[0])
      if (pid && !processAlive(pid)) rmSync(lockFile, { force: true })
    } catch {
      /* lock disappeared */
    }
  }

  private spawnCoreProcess(): void {
    const executable = this.opts.executable || process.execPath
    const entry = this.entryPath || corePaths().entry
    let child: ChildProcess
    try {
      child = spawn(executable, [entry], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: sanitizedSpawnEnv()
      })
    } catch (err) {
      this.spawnFailures += 1
      throw err
    }
    child.on('error', () => {
      this.spawnFailures += 1
    })
    child.unref()
  }

  private async ensureConnection(): Promise<void> {
    const paths = corePaths()
    await mkdir(paths.runtimeDir, { recursive: true })
    const deadline = Date.now() + 9000
    let ownsLock = false
    let lockToken = ''
    let spawned = false
    let lastSpawnAt = 0
    try {
      while (Date.now() < deadline) {
        if (await this.tryRuntime()) return
        if (!ownsLock) {
          lockToken = `${process.pid}:${randomBytes(6).toString('hex')}`
          try {
            const fd = openSync(paths.spawnLock, 'wx', 0o600)
            writeFileSync(fd, lockToken)
            closeSync(fd)
            ownsLock = true
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
            this.cleanupStaleSpawnLock(paths.spawnLock)
            await sleep(120)
            continue
          }
        }
        // 拿到拉起锁后先再看一次:可能刚好被另一个宿主拉起
        if (await this.tryRuntime()) return
        if (!spawned || (this.spawnFailures > 0 && Date.now() - lastSpawnAt > 1000)) {
          spawned = true
          lastSpawnAt = Date.now()
          const failuresBefore = this.spawnFailures
          try {
            this.spawnCoreProcess()
            if (this.spawnFailures > failuresBefore) {
              // spawn 同步抛出/立即报错时短暂等待再试
              await sleep(200)
            }
          } catch {
            await sleep(200)
          }
        }
        await sleep(120)
      }
      const runtime = readRuntimeFile(paths.runtimeFile)
      throw new Error(
        `共享核心服务启动超时${runtime ? `（发现运行记录 pid=${runtime.pid} 但无法连接）` : ''}`
      )
    } finally {
      if (ownsLock) this.releaseSpawnLock(paths.spawnLock, lockToken)
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer || this.reconnectPromise) return
    const delay = Math.min(5000, 400 * 2 ** Math.min(this.spawnFailures, 4))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.reconnect().catch(() => {
        this.spawnFailures += 1
        this.scheduleReconnect()
      })
    }, delay)
  }

  private reconnect(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('核心客户端已停止'))
    if (!this.reconnectPromise) {
      this.reconnectPromise = (async () => {
        if (this.socket) return
        await this.ensureConnection()
      })().finally(() => {
        this.reconnectPromise = null
      })
    }
    return this.reconnectPromise
  }
}

/** 供诊断/测试读取公共安装目录的当前清单 */
export function readSharedCoreManifest(): CoreManifest | null {
  return readManifest(corePaths().manifest)
}

/** 供测试/诊断读取核心运行时记录(不包含 token 以外的敏感信息) */
export function readCoreRuntime(): CoreRuntimeInfo | null {
  return readRuntimeFile(corePaths().runtimeFile)
}
