/*
 * iDraw 共享核心服务(idraw-core)。
 *
 * 同一用户只运行一份:
 *   - 安装副本在公共目录(LOCALAPPDATA/iDrawCore、~/.local/share/idraw-core 等),
 *     第一个启动的宿主(iDraw 或 iMark 插件)把它落盘,后来的宿主直接发现并复用;
 *   - 运行时是独立的后台进程,通过本机命名管道/Unix socket 提供文档会话、
 *     权威场景内容、修订历史与保存状态;谁是第一个使用者就由谁拉起它;
 *   - 所有客户端连接都关闭后延迟退出,下一个使用者会重新拉起。
 *
 * 这个文件刻意只依赖 Node 内置模块,不经过打包器:两份应用从公共目录启动的是
 * 同一份字节完全相同的 core.js。
 */
'use strict'

const net = require('node:net')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const CORE_VERSION = '1.0.0'
const PROTOCOL = 1

function sharedHome() {
  if (process.env.IDRAW_CORE_HOME) return path.resolve(process.env.IDRAW_CORE_HOME)
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'iDrawCore')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'iDrawCore')
  }
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  return path.join(base, 'idraw-core')
}

const HOME_DIR = sharedHome()
const RUNTIME_DIR = path.join(HOME_DIR, 'runtime')
const RUNTIME_FILE = path.join(RUNTIME_DIR, 'runtime.json')
const LOG_FILE = path.join(RUNTIME_DIR, 'core.log')
const TOKEN = crypto.randomBytes(24).toString('hex')
// 端点带上协议版本:协议不兼容的新旧核心可以短暂并存,各自服务自己的客户端
const PIPE_HASH = crypto
  .createHash('sha1')
  .update(`${HOME_DIR}:protocol:${PROTOCOL}`)
  .digest('hex')
  .slice(0, 10)
const ENDPOINT =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\idraw-core-${PIPE_HASH}`
    : path.join(RUNTIME_DIR, `core-p${PROTOCOL}.sock`)

function log(message) {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true })
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${process.pid}] ${message}\n`)
  } catch {
    /* 日志失败不能影响核心服务 */
  }
}

function pathKey(file) {
  const resolved = path.resolve(file)
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
}

let shuttingDown = false
let exitTimer = null
const clients = new Set()
/** @type {Map<string, any>} */
const docs = new Map()
/** @type {Map<string, string>} */
const docsByPath = new Map()
/** @type {Map<string, string>} */
const loadIds = new Map()
let hadClient = false

function snapshot(doc) {
  return {
    docId: doc.id,
    path: doc.path,
    name: doc.name,
    text: doc.text,
    revision: doc.revision,
    dirty: doc.dirty
  }
}

function pushHistory(doc, reason) {
  doc.history.push({
    revision: doc.revision,
    at: Date.now(),
    reason,
    text: doc.text
  })
  while (doc.history.length > 100) doc.history.shift()
}

function createDoc(params, client) {
  const id = 'doc_' + crypto.randomBytes(6).toString('hex')
  const file = typeof params.path === 'string' && params.path ? path.resolve(params.path) : null
  const text = typeof params.text === 'string' ? params.text : ''
  const doc = {
    id,
    path: file,
    name: typeof params.name === 'string' && params.name ? params.name : file ? path.basename(file) : '未命名.svg',
    text,
    savedText: text,
    dirty: false,
    revision: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    history: [],
    attached: new Set()
  }
  pushHistory(doc, 'create')
  docs.set(id, doc)
  if (file) {
    // 同一路径同一时刻只认一份权威文档;新建时如果已有旧文档,以新文档为准
    docsByPath.set(pathKey(file), id)
  }
  if (typeof params.loadId === 'string' && params.loadId) loadIds.set(params.loadId, id)
  attach(client, doc)
  log(`create ${id}${file ? ' path=' + file : ' untitled'} rev=1`)
  return doc
}

function attach(client, doc) {
  doc.attached.add(client)
  client.attached.add(doc.id)
}

function detach(client, docId) {
  const doc = docs.get(docId)
  client.attached.delete(docId)
  if (!doc) return
  doc.attached.delete(client)
  // 干净的未命名文档没有恢复价值,最后一个使用者离开就释放
  if (doc.attached.size === 0 && doc.path === null && !doc.dirty) {
    docs.delete(docId)
    for (const [loadId, id] of loadIds) {
      if (id === docId) loadIds.delete(loadId)
    }
    log(`drop clean untitled ${docId}`)
  }
}

function broadcast(doc, event, data, except) {
  const payload = JSON.stringify({ type: 'event', event, data }) + '\n'
  for (const target of doc.attached) {
    if (target === except) continue
    try {
      target.socket.write(payload)
    } catch {
      /* 断开的连接由 close 事件清理 */
    }
  }
}

function send(socket, message) {
  try {
    socket.write(JSON.stringify(message) + '\n')
  } catch {
    /* ignore */
  }
}

function requireDoc(params) {
  const id = typeof params.docId === 'string' ? params.docId : ''
  const doc = docs.get(id)
  if (!doc) throw new Error('画布文档不存在或已关闭')
  return doc
}

function touch(doc) {
  doc.updatedAt = Date.now()
}

async function handleRequest(client, method, params, socket) {
  switch (method) {
    case 'hello': {
      if (!client.authenticated) {
        if (params.token !== TOKEN) throw new Error('核心服务认证失败')
        if (params.protocol !== PROTOCOL) {
          throw new Error(`核心协议版本不兼容:期望 ${PROTOCOL},收到 ${String(params.protocol)}`)
        }
        client.authenticated = true
        client.id = 'client_' + crypto.randomBytes(4).toString('hex')
        client.app = typeof params.app === 'string' ? params.app : ''
        client.version = typeof params.version === 'string' ? params.version : ''
        hadClient = true
        if (exitTimer) {
          clearTimeout(exitTimer)
          exitTimer = null
        }
        log(`hello ${client.id} app=${client.app} v=${client.version} clients=${clients.size}`)
      }
      return {
        clientId: client.id,
        coreVersion: CORE_VERSION,
        protocol: PROTOCOL,
        pid: process.pid,
        startedAt: STARTED_AT,
        sharedEntry: path.join(HOME_DIR, 'core.js')
      }
    }
    case 'ping':
      return { pong: true, now: Date.now(), pid: process.pid, clients: clients.size }
    case 'stats':
      return {
        pid: process.pid,
        coreVersion: CORE_VERSION,
        protocol: PROTOCOL,
        clients: clients.size,
        documents: docs.size,
        sharedEntry: path.join(HOME_DIR, 'core.js')
      }
    case 'openDocument': {
      const file = typeof params.path === 'string' ? path.resolve(params.path) : ''
      if (!file) throw new Error('缺少画布路径')
      const key = pathKey(file)
      let doc = docs.get(docsByPath.get(key) || '')
      if (!doc) {
        const text = await fsp.readFile(file, 'utf8')
        doc = createDoc({ path: file, name: path.basename(file), text }, client)
        return { ...snapshot(doc), created: true }
      }
      attach(client, doc)
      return { ...snapshot(doc), created: false }
    }
    case 'createDocument': {
      if (typeof params.loadId === 'string' && params.loadId) {
        const existing = docs.get(loadIds.get(params.loadId) || '')
        if (existing) {
          attach(client, existing)
          return snapshot(existing)
        }
      }
      const doc = createDoc(params, client)
      return snapshot(doc)
    }
    case 'updateDocument': {
      const doc = requireDoc(params)
      attach(client, doc)
      const text = typeof params.text === 'string' ? params.text : ''
      if (typeof params.baseRevision === 'number' && params.baseRevision !== doc.revision) {
        return { conflict: true, snapshot: snapshot(doc) }
      }
      if (text === doc.text) {
        return { ok: true, unchanged: true, revision: doc.revision, dirty: doc.dirty }
      }
      doc.text = text
      doc.revision += 1
      doc.dirty = doc.text !== doc.savedText
      touch(doc)
      pushHistory(doc, 'update')
      broadcast(doc, 'documentUpdated', snapshot(doc), client)
      return { ok: true, revision: doc.revision, dirty: doc.dirty }
    }
    case 'markSaved': {
      const doc = requireDoc(params)
      attach(client, doc)
      const text = typeof params.text === 'string' ? params.text : doc.text
      if (text !== doc.text) {
        doc.text = text
        doc.revision += 1
        pushHistory(doc, 'save')
      }
      doc.savedText = text
      doc.dirty = false
      if (typeof params.path === 'string' && params.path) {
        const resolved = path.resolve(params.path)
        if (doc.path) {
          const oldKey = pathKey(doc.path)
          if (docsByPath.get(oldKey) === doc.id) docsByPath.delete(oldKey)
        }
        doc.path = resolved
        docsByPath.set(pathKey(resolved), doc.id)
        if (typeof params.name === 'string' && params.name) doc.name = params.name
        else doc.name = path.basename(resolved)
      } else if (typeof params.name === 'string' && params.name) {
        doc.name = params.name
      }
      touch(doc)
      broadcast(doc, 'documentUpdated', snapshot(doc), client)
      return snapshot(doc)
    }
    case 'renameDocument': {
      const doc = requireDoc(params)
      attach(client, doc)
      if (typeof params.path === 'string' && params.path) {
        const resolved = path.resolve(params.path)
        if (doc.path) {
          const oldKey = pathKey(doc.path)
          if (docsByPath.get(oldKey) === doc.id) docsByPath.delete(oldKey)
        }
        doc.path = resolved
        docsByPath.set(pathKey(resolved), doc.id)
        doc.name = typeof params.name === 'string' && params.name ? params.name : path.basename(resolved)
        touch(doc)
        broadcast(doc, 'documentUpdated', snapshot(doc), client)
      }
      return snapshot(doc)
    }
    case 'closeDocument': {
      const id = typeof params.docId === 'string' ? params.docId : ''
      if (id) detach(client, id)
      return null
    }
    case 'history': {
      const doc = requireDoc(params)
      return doc.history.map(item => ({
        revision: item.revision,
        at: item.at,
        reason: item.reason,
        bytes: Buffer.byteLength(item.text, 'utf8')
      }))
    }
    default:
      throw new Error(`核心服务不支持的方法：${String(method)}`)
  }
}

const server = net.createServer(socket => {
  socket.setNoDelay(true)
  socket.setKeepAlive(true, 5000)
  socket.setEncoding('utf8')
  const client = {
    id: '',
    app: '',
    version: '',
    authenticated: false,
    attached: new Set(),
    socket,
    buffer: ''
  }
  clients.add(client)
  let closed = false

  const cleanup = () => {
    if (closed) return
    closed = true
    clients.delete(client)
    for (const docId of [...client.attached]) detach(client, docId)
    if (hadClient && clients.size === 0) scheduleShutdown(1200)
  }
  socket.on('close', cleanup)
  socket.on('error', () => {
    try {
      socket.destroy()
    } catch {
      /* ignore */
    }
    cleanup()
  })
  socket.on('data', chunk => {
    client.buffer += chunk
    if (client.buffer.length > 64 * 1024 * 1024) {
      socket.destroy()
      return
    }
    let index
    while ((index = client.buffer.indexOf('\n')) >= 0) {
      const line = client.buffer.slice(0, index)
      client.buffer = client.buffer.slice(index + 1)
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (!message || typeof message !== 'object') continue
      const id = message.id
      if (message.type === 'request' || typeof message.method === 'string') {
        const method = String(message.method || '')
        const params = message.params && typeof message.params === 'object' ? message.params : {}
        if (!client.authenticated && method !== 'hello') {
          send(socket, { type: 'response', id, ok: false, error: '尚未认证' })
          continue
        }
        Promise.resolve()
          .then(() => handleRequest(client, method, params, socket))
          .then(result => send(socket, { type: 'response', id, ok: true, result }))
          .catch(err =>
            send(socket, {
              type: 'response',
              id,
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
          )
      }
    }
  })
})

const STARTED_AT = Date.now()

function scheduleShutdown(delay) {
  if (shuttingDown) return
  if (exitTimer) clearTimeout(exitTimer)
  exitTimer = setTimeout(() => {
    exitTimer = null
    if (clients.size > 0) return
    log('last client disconnected, exiting')
    shutdown()
  }, delay)
}

function removeRuntimeFile() {
  try {
    const current = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'))
    if (current && current.pid === process.pid && current.token === TOKEN) {
      fs.rmSync(RUNTIME_FILE, { force: true })
    }
  } catch {
    /* ignore */
  }
}

function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  for (const client of clients) {
    try {
      client.socket.end()
    } catch {
      /* ignore */
    }
  }
  try {
    server.close()
  } catch {
    /* ignore */
  }
  removeRuntimeFile()
  if (process.platform !== 'win32') {
    try {
      fs.rmSync(ENDPOINT, { force: true })
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(0), 30)
}

function start() {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true })
  if (process.platform !== 'win32' && fs.existsSync(ENDPOINT)) {
    // 同名 socket 还在但无法监听时,先移除残留文件(single-instance 由 spawn.lock 保证)
    try {
      fs.rmSync(ENDPOINT, { force: true })
    } catch {
      /* ignore */
    }
  }
  server.once('error', err => {
    log(`listen failed: ${err && err.code ? err.code : err}`)
    // 已有核心在监听(命名管道被占用)时安静退出
    process.exit(0)
  })
  server.listen(ENDPOINT, () => {
    try {
      if (process.platform !== 'win32') fs.chmodSync(ENDPOINT, 0o600)
    } catch {
      /* ignore */
    }
    writeJsonAtomic(RUNTIME_FILE, {
      pid: process.pid,
      endpoint: ENDPOINT,
      token: TOKEN,
      version: CORE_VERSION,
      protocol: PROTOCOL,
      sharedEntry: path.join(HOME_DIR, 'core.js'),
      startedAt: STARTED_AT
    })
    log(`listening ${ENDPOINT} version=${CORE_VERSION} protocol=${PROTOCOL}`)
    // 如果一直没有客户端连上来(例如启动后宿主立刻退出),不要永久驻留
    scheduleShutdown(15000)
  })
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.on('disconnect', shutdown)
process.on('uncaughtException', err => {
  log(`uncaughtException: ${err && err.stack ? err.stack : err}`)
  removeRuntimeFile()
  process.exit(1)
})
process.on('unhandledRejection', err => {
  log(`unhandledRejection: ${err && err.stack ? err.stack : err}`)
})

if (require.main === module) start()
