// ============================================================
// dsh-phone —— DSH 侧栏里的手机（Host 半区）
//
// 自带一套面板：本机 HTTP + WebSocket（默认 127.0.0.1:39571）
//   · http://127.0.0.1:39571/  → 手机页面（web/，被侧栏标签页 iframe 进来）
//   · ws://127.0.0.1:39571/ws  → 画面（裸 H.264 annex-B）+ 触控/按键/命令
//
// 引擎仍是本机雷电（LDPlayer 9）的 Android：
//   · 实例：ldconsole.exe list2 发现；点「开机」时 ldconsole launch + 等 boot_completed
//   · 传输：adb（127.0.0.1:5555 + 2×实例序号），对不上按机型兜底
//   · sidecar：scrcpy-server 4.1 → adb push → app_process
//
// 投屏包解析 / WS 帧 / UHID 键盘等协议层改写自 @nszzj/dsh-android-scrcpy
// （MIT, Copyright (c) 2026 NS-ZZJ），详见 THIRD_PARTY_NOTICES.md。
// ============================================================

import { spawn, execFile, execFileSync, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

// ------------------------------------------------------------
// 常量
// ------------------------------------------------------------
const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const RES = (p) => join(PKG_ROOT, 'resources', p)
const JAR_LOCAL = RES('scrcpy-server-v4.1')
const JAR_REMOTE = '/data/local/tmp/scrcpy-server.jar'
const SERVER_VERSION = '4.1'            // ⚠️ 必须与 resources/scrcpy-server-v4.1 完全一致
const GOP_MAX_BYTES = 16 * 1024 * 1024
const CONFIG_DIR = process.env.DSH_HOME || join(os.homedir(), '.dsh')
const CONFIG_FILE = join(CONFIG_DIR, 'dsh-phone.json')
const PROVIDER_BUILD = '2026-12-07.B3'  // 构建戳：真改了包才 +1
const ADB_PORT_BASE = 5555              // 0 号实例 = 5555，1 号 = 5557，2 号 = 5559 …
const ADB_PORT_STEP = 2
const BOOT_TIMEOUT_MS = 120000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log('[dsh-phone]', ...a)
const warn = (...a) => console.error('[dsh-phone] ⚠️', ...a)

// 画面四件套的默认值（key 由 core 定）：本地模拟器按「有线」读，默认 1/2 · 60fps
const PIC_DEFAULTS = { wiredScale: '1/2', wiredFps: 60, wirelessScale: '1/4', wirelessFps: 30 }

// 面板服务：http://127.0.0.1:39571/ 给侧栏 iframe 用
const APP_PORT = Number(process.env.DSH_PHONE_PORT || 39571)
const WEB_ROOT = join(PKG_ROOT, 'web')
let activeSn = ''
let stageNow = 'idle'
let stageMsg = ''
const appClients = new Set()

function readConfig() {
  const str = (v, d) => (v === undefined || v === null || v === '' ? d : String(v))
  const num = (v, d) => (Number(v) > 0 ? Number(v) : d)
  try {
    const o = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    return {
      ldPath: String(o.ldPath || ''),
      adbPath: String(o.adbPath || ''),
      wiredScale: str(o.wiredScale, PIC_DEFAULTS.wiredScale), wiredFps: num(o.wiredFps, PIC_DEFAULTS.wiredFps),
      wirelessScale: str(o.wirelessScale, PIC_DEFAULTS.wirelessScale), wirelessFps: num(o.wirelessFps, PIC_DEFAULTS.wirelessFps),
    }
  } catch {
    return { ldPath: '', adbPath: '', ...PIC_DEFAULTS }
  }
}
function writeConfig(cfg) {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true })
    writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8')
    return { ok: true }
  } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
}
/** '1/2' → 2（'1' 或无法识别 → 1 = 不缩放） */
function scaleDivisor(s) {
  const m = /^1\/(\d+)$/.exec(String(s || ''))
  return m ? Math.max(1, Number(m[1])) : 1
}

// ------------------------------------------------------------
// 雷电模拟器：安装目录 / 实例发现
// ------------------------------------------------------------
const REG_UNINSTALL_KEYS = [
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\leidian9',
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\leidian9',
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\leidian9',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\leidian5',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\LDPlayer9',
]
const COMMON_LD_DIRS = [
  'C:\\LDPlayer\\LDPlayer9', 'C:\\Program Files\\LDPlayer\\LDPlayer9', 'C:\\Program Files (x86)\\LDPlayer\\LDPlayer9',
  'D:\\LDPlayer\\LDPlayer9', 'E:\\LDPlayer\\LDPlayer9', 'F:\\LDPlayer\\LDPlayer9',
  'D:\\leidian\\LDPlayer9', 'E:\\leidian\\LDPlayer9', 'F:\\leidian\\LDPlayer9',
]

function decodeGbk(buf) {
  try { return new TextDecoder('gbk').decode(buf) } catch (e) { return Buffer.from(buf).toString('utf8') }
}
/** reg query 一个值；拿不到返回 '' */
function regValue(key, name) {
  try {
    const out = execFileSync('reg.exe', ['query', key, '/v', name], { encoding: 'buffer', windowsHide: true, timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'] })
    const text = decodeGbk(out)
    const line = text.split(/\r?\n/).find((l) => l.trim().startsWith(name))
    if (!line) return ''
    const parts = line.trim().split(/\s{2,}/)
    return (parts[2] || '').trim()
  } catch (e) { return '' }
}
/** where.exe 找可执行文件；拿不到返回 '' */
function whereExe(name) {
  try {
    const r = spawnSync('where.exe', [name], { encoding: 'buffer', windowsHide: true, timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'] })
    if (r.status !== 0 || !r.stdout) return ''
    const first = decodeGbk(r.stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0]
    return first || ''
  } catch (e) { return '' }
}

let ldCache = { at: 0, path: '' }
function resolveLd(force) {
  const now = Date.now()
  if (!force && now - ldCache.at < 30000) return ldCache
  const cfg = readConfig()
  const cands = []
  const push = (p) => { const d = String(p || '').replace(/^"+|"+$/g, '').trim(); if (d) cands.push(d) }
  push(cfg.ldPath)
  push(process.env.LDPLAYER_PATH)
  for (const k of REG_UNINSTALL_KEYS) {
    const icon = regValue(k, 'DisplayIcon')
    if (icon) push(dirname(icon.replace(/,?\d+$/, '')))   // DisplayIcon 可能是 "x.exe,0"
  }
  const w = whereExe('ldconsole.exe')
  if (w) push(dirname(w))
  for (const d of COMMON_LD_DIRS) push(d)

  let hit = ''
  for (const d of cands) {
    if (existsSync(join(d, 'ldconsole.exe'))) { hit = d; break }
  }
  ldCache = { at: now, path: hit }
  return ldCache
}

let ldVerCache = { at: 0, path: '', version: '' }
function ldVersion(ldPath) {
  const now = Date.now()
  if (ldVerCache.path === ldPath && now - ldVerCache.at < 60000) return ldVerCache.version
  let version = ''
  try {
    const out = execFileSync(join(ldPath, 'ldconsole.exe'), ['help'], { encoding: 'buffer', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] })
    const m = /dnplayer\s+v([\d.]+)/i.exec(decodeGbk(out))
    if (m) version = m[1]
  } catch (e) {}
  ldVerCache = { at: now, path: ldPath, version: version }
  return version
}

/**
 * `ldconsole list2` 一行 10 个字段：
 *   index,name,topWindowHandle,bindWindowHandle,running,pid,vboxPid,width,height,dpi
 * 输出是 GBK —— 必须按字节读再解码，否则中文实例名会变成 "????"。
 */
function listInstances(ldPath) {
  const bin = join(ldPath, 'ldconsole.exe')
  const buf = execFileSync(bin, ['list2'], { encoding: 'buffer', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] })
  const text = decodeGbk(buf)
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const f = line.split(',')
    if (f.length < 10) continue
    const index = Number(f[0])
    if (!Number.isFinite(index) || index < 0 || index > 9999) continue
    rows.push({
      index: index,
      name: String(f[1] || '').trim() || ('雷电模拟器-' + index),
      running: String(f[4]).trim() === '1',
      pid: Number(f[5]),
      width: Number(f[7]) || 0,
      height: Number(f[8]) || 0,
      dpi: Number(f[9]) || 0,
    })
  }
  return rows
}

/** 每个实例的机型/分辨率放在 vms/config/leidianN.config 里 */
function instanceMeta(ldPath, index) {
  const f = join(ldPath, 'vms', 'config', 'leidian' + index + '.config')
  try {
    const o = JSON.parse(readFileSync(f, 'utf8'))
    const res = o['advancedSettings.resolution'] || {}
    return {
      model: String(o['propertySettings.phoneModel'] || ''),
      width: Number(res.width) || 0,
      height: Number(res.height) || 0,
      dpi: Number(o['advancedSettings.resolutionDpi']) || 0,
      root: o['basicSettings.rootMode'] === true,
    }
  } catch (e) { return { model: '', width: 0, height: 0, dpi: 0, root: false } }
}

const snOf = (index) => 'ld-' + index
const indexOfSn = (sn) => {
  const m = /^ld-(\d+)$/.exec(String(sn || ''))
  return m ? Number(m[1]) : null
}
const serialFor = (index) => '127.0.0.1:' + (ADB_PORT_BASE + ADB_PORT_STEP * index)

// ------------------------------------------------------------
// adb 层
// ------------------------------------------------------------
let ADB = ''
let adbCacheAt = 0
function resolveAdb(ldPath) {
  const cfg = readConfig()
  if (cfg.adbPath && existsSync(cfg.adbPath)) return { path: cfg.adbPath, source: 'config' }
  if (process.env.ADB && existsSync(process.env.ADB)) return { path: process.env.ADB, source: 'env' }
  const sdk = join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe')
  if (existsSync(sdk)) return { path: sdk, source: 'Android SDK' }
  if (ldPath && existsSync(join(ldPath, 'adb.exe'))) return { path: join(ldPath, 'adb.exe'), source: 'LDPlayer' }
  const now = Date.now()
  if (now - adbCacheAt > 15000) {
    adbCacheAt = now
    ADB = whereExe('adb.exe') || ADB
  }
  if (ADB && existsSync(ADB)) return { path: ADB, source: 'PATH' }
  if (ADB) return { path: ADB, source: 'PATH' }
  return { path: '', source: '' }
}

/** 统一 adb 调用：serial 传空 = 全局命令（devices / connect） */
function adbExec(serial, args, opts) {
  const o = opts || {}
  const bin = o.bin || ADB
  const argv = serial ? ['-s', serial].concat(args) : args
  return new Promise((resolve, reject) => {
    execFile(bin, argv, {
      maxBuffer: o.buffer ? 64 * 1024 * 1024 : 16 * 1024 * 1024,
      encoding: o.buffer ? 'buffer' : 'utf8',
      windowsHide: true,
      timeout: o.timeout || 20000,
    }, (err, stdout, stderr) => {
      const out = o.buffer ? (Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '')) : String(stdout || '')
      const errText = String(stderr || (err && err.message) || '')
      if (err && !o.allowFail) {
        return reject(new Error('adb ' + argv.join(' ') + ' 失败: ' + (errText.trim() || String(out).trim() || 'timeout')))
      }
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: out, err: errText })
    })
  })
}
const adbShell = (serial, cmd, opts) => adbExec(serial, ['shell', cmd], opts)

async function adbVersion(bin) {
  if (!bin) return { ok: false, version: '', error: '没找到 adb（可在「连接设置」里填路径，或设 ADB 环境变量 / 加进 PATH）' }
  const r = await new Promise((resolve) => {
    execFile(bin, ['version'], { windowsHide: true, timeout: 10000 }, (err, stdout, stderr) => resolve({ err: err, stdout: String(stdout || ''), stderr: String(stderr || '') }))
  })
  if (r.err) return { ok: false, version: '', error: String(r.stderr || r.err.message || '').split(/\r?\n/)[0] || 'adb 运行失败' }
  const first = String(r.stdout || r.stderr || '').split(/\r?\n/).filter(Boolean)[0] || ''
  return { ok: true, version: first.replace(/^Android Debug Bridge version\s*/i, ''), error: '' }
}

async function adbDeviceList(bin) {
  const r = await adbExec('', ['devices'], { allowFail: true, bin: bin })
  const out = []
  for (const line of String(r.out).split(/\r?\n/)) {
    const m = /^(\S+)\s+(device|offline|unauthorized)\s*$/.exec(line)
    if (m) out.push({ sn: m[1], state: m[2], online: m[2] === 'device' })
  }
  return out
}
async function getProp(serial, key) {
  try {
    const r = await adbShell(serial, 'getprop ' + key, { allowFail: true, timeout: 6000 })
    return String(r.out || '').trim()
  } catch (e) { return '' }
}

// 实例 → adb 串号（含"端口对不上时按机型兜底"）
const adbState = new Map()   // index -> { serial, online, model, at }
const modelCache = new Map() // serial -> 机型

async function adoptSerialByModel(model, selfIndex) {
  if (!model) return ''
  const list = await adbDeviceList()
  const claimed = new Set()
  for (const [i, v] of adbState) { if (i !== selfIndex && v && v.serial) claimed.add(v.serial) }
  for (const d of list) {
    if (!d.online || claimed.has(d.sn)) continue
    if (!/^(127\.0\.0\.1:\d+|emulator-\d+)$/.test(d.sn)) continue
    const m = await getProp(d.sn, 'ro.product.model')
    if (m && m === model) return d.sn
  }
  return ''
}

/** 确保某实例的 adb 通路；返回 { serial, online, model } */
async function instanceAdb(inst, force) {
  const cached = adbState.get(inst.index)
  const now = Date.now()
  if (!force && cached && now - cached.at < 2500) return cached

  let serial = (cached && cached.serial) || serialFor(inst.index)
  let online = false
  try {
    const st = await adbExec(serial, ['get-state'], { allowFail: true, timeout: 5000 })
    online = st.code === 0 && String(st.out).trim() === 'device'
  } catch (e) { online = false }
  if (!online) {
    await adbExec('', ['connect', serial], { allowFail: true, timeout: 6000 })
    try {
      const st = await adbExec(serial, ['get-state'], { allowFail: true, timeout: 5000 })
      online = st.code === 0 && String(st.out).trim() === 'device'
    } catch (e) { online = false }
  }

  let model = ''
  if (online) {
    if (modelCache.has(serial)) model = modelCache.get(serial)
    else {
      model = await getProp(serial, 'ro.product.model')
      if (model) modelCache.set(serial, model)
    }
    const meta = instanceMeta(resolveLd().path, inst.index)
    // 端口算错了才会出现型号对不上：扫一遍同型号的本地 adb 设备换过去
    if (meta.model && model && model !== meta.model) {
      const alt = await adoptSerialByModel(meta.model, inst.index)
      if (alt && alt !== serial) {
        log('实例 ' + inst.index + ' 端口推断不对（' + serial + ' → ' + alt + '），按机型 ' + meta.model + ' 修正')
        serial = alt
        model = meta.model
        modelCache.set(serial, model)
      }
    }
  }

  const state = { serial: serial, online: online, model: model, at: now }
  adbState.set(inst.index, state)
  return state
}

// ------------------------------------------------------------
// 极简 WebSocket 服务端（协议见 core/Provider.md §6）
// ------------------------------------------------------------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
function wsAccept(key) { return createHash('sha1').update(key + WS_GUID).digest('base64') }

function encodeFrame(opcode, payload) {
  const len = payload.length
  let header
  if (len < 126) { header = Buffer.alloc(2); header[1] = len }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2) }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2) }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, payload])
}

const LOOPBACK_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/
const DSH_APP_ORIGIN_RE = /^dsh-app:\/\/[A-Za-z0-9._-]+$/i
function wsUpgradeReject(req) {
  const origin = req.headers['origin']
  if (origin && !LOOPBACK_ORIGIN_RE.test(String(origin)) && !DSH_APP_ORIGIN_RE.test(String(origin))) {
    return 'Origin 既不是本机回环也不是 DSH 应用：' + origin
  }
  const host = req.headers['host']
  if (host && !LOOPBACK_HOST_RE.test(String(host))) return 'Host 不是本机回环：' + host
  return ''
}
/** WS 握手失败浏览器只报 1006，真实原因必须落盘才查得到 */
function logWsAttempt(req, verdict) {
  try {
    appendFileSync(join(os.tmpdir(), 'dsh-ldplayer-scrcpy-ws.log'),
      new Date().toISOString() + ' ' + verdict
      + ' origin=' + JSON.stringify(String(req.headers['origin'] || ''))
      + ' host=' + JSON.stringify(String(req.headers['host'] || ''))
      + ' ua=' + JSON.stringify(String(req.headers['user-agent'] || '').slice(0, 70)) + '\n')
  } catch (e) {}
}

function createWsServer() {
  const clients = new Set()
  let onText = null, onOpen = null, onClose = null

  const server = createServer((req, res) => { res.writeHead(426, { 'content-type': 'text/plain' }); res.end('websocket only') })
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (!key) { logWsAttempt(req, 'NO-KEY'); try { socket.destroy() } catch (e) {} return }
    const bad = wsUpgradeReject(req)
    logWsAttempt(req, bad ? ('REJECT: ' + bad) : 'ACCEPT')
    if (bad) {
      warn('拒绝 WS 连接：' + bad)
      try { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy() } catch (e) {}
      return
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n')

    const client = {
      socket: socket,
      alive: true,
      sendText(s) { if (this.alive) { try { socket.write(encodeFrame(0x1, Buffer.from(String(s), 'utf8'))) } catch (e) {} } },
      sendBinary(buf) { if (this.alive) { try { socket.write(encodeFrame(0x2, buf)) } catch (e) {} } },
      close() { this.alive = false; try { socket.destroy() } catch (e) {} },
    }
    clients.add(client)
    if (onOpen) { try { onOpen(client) } catch (e) { warn('onOpen 出错: ' + String((e && e.message) || e)) } }

    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      for (;;) {
        if (buf.length < 2) return
        const fin = (buf[0] & 0x80) !== 0
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10 }
        let mask = null
        if (masked) { if (buf.length < off + 4) return; mask = buf.subarray(off, off + 4); off += 4 }
        if (buf.length < off + len) return
        const payload = Buffer.from(buf.subarray(off, off + len))
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        buf = buf.subarray(off + len)
        if (!fin) continue
        if (opcode === 0x1) { if (onText) { try { onText(client, payload.toString('utf8')) } catch (e) { warn('onText 出错: ' + String((e && e.message) || e)) } } }
        else if (opcode === 0x8) client.close()
        else if (opcode === 0x9) { try { socket.write(encodeFrame(0xA, payload)) } catch (e) {} }
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => { client.alive = false; clients.delete(client); if (onClose) { try { onClose(client) } catch (e) {} } })
  })

  return {
    server: server,
    clients: clients,
    set onText(fn) { onText = fn },
    set onOpen(fn) { onOpen = fn },
    set onClose(fn) { onClose = fn },
    listen() { return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))) },
    close() { for (const c of clients) c.close(); clients.clear(); try { server.close() } catch (e) {} },
  }
}

// ------------------------------------------------------------
// 会话（一台实例一份）
// ------------------------------------------------------------
const sessions = new Map() // sn -> dev

function newSession(sn, serial, index, tunnelPort) {
  return {
    sn: sn, serial: serial, index: index, tunnelPort: tunnelPort,
    serverProc: null, serverPids: [],
    videoSock: null, controlSock: null,
    ws: null, wsPort: 0,
    ready: false, broadcasting: true,
    st: { codecId: null, width: 0, height: 0, buf: Buffer.alloc(0), frames: 0, idrs: 0, bytes: 0, lastPts: 0 },
    gop: { config: null, frames: [], bytes: 0, overflow: false },
    lastClientSeen: Date.now(),
    pic: null, picKey: '',
    logPending: [],
  }
}

const F_CONFIG = 1, F_KEY = 2

function pushGop(gop, flags, payload) {
  if (flags & F_CONFIG) { gop.config = { flags: flags, payload: Buffer.from(payload) }; gop.frames = []; gop.bytes = 0; gop.overflow = false; return }
  if (flags & F_KEY) { gop.frames = [{ flags: flags, payload: Buffer.from(payload) }]; gop.bytes = payload.length; gop.overflow = false; return }
  if (!gop.config || gop.overflow) return
  gop.frames.push({ flags: flags, payload: Buffer.from(payload) })
  gop.bytes += payload.length
  if (gop.bytes > GOP_MAX_BYTES) { warn('GOP 缓存超上限，整段丢弃、等下一个关键帧'); gop.frames = []; gop.bytes = 0; gop.overflow = true }
}
/** 新观众接入 / 暂停恢复：补发 config(SPS/PPS) + 最近一个 GOP，否则解不出画面 */
function replayGop(dev, client) {
  let n = 0
  if (dev.gop.config) { client.sendBinary(dev.gop.config.payload); n++ }
  for (const f of dev.gop.frames) { client.sendBinary(f.payload); n++ }
  if (n) log(dev.sn + ': 给新观众补发 ' + n + ' 帧')
}

/** scrcpy 视频流：4 字节 codec id → 12 字节包头（session/config/media） */
function onVideoData(dev, chunk) {
  const st = dev.st, gop = dev.gop
  st.buf = st.buf.length ? Buffer.concat([st.buf, chunk]) : chunk
  for (;;) {
    if (st.codecId === null) {
      if (st.buf.length < 4) return
      st.codecId = st.buf.readUInt32BE(0)
      log(dev.sn + ': codec = 0x' + st.codecId.toString(16) + " = '" + st.buf.subarray(0, 4).toString('latin1') + "'")
      st.buf = st.buf.subarray(4)
      continue
    }
    if (st.buf.length < 12) return
    const b0 = st.buf[0]
    if (b0 & 0x80) {                          // session 包：屏幕尺寸
      st.width = st.buf.readUInt32BE(4)
      st.height = st.buf.readUInt32BE(8)
      st.buf = st.buf.subarray(12)
      log(dev.sn + ': 帧尺寸 ' + st.width + 'x' + st.height)
      if (dev.sn === activeSn) appBroadcast({ t: 'size', w: st.width, h: st.height })
      continue
    }
    const size = st.buf.readUInt32BE(8)
    if (st.buf.length < 12 + size) return
    const flags = (b0 & 0x40 ? F_CONFIG : 0) | (b0 & 0x20 ? F_KEY : 0)
    st.lastPts = Number(st.buf.readBigUInt64BE(0) & 0x1fffffffffffffffn)
    const payload = Buffer.from(st.buf.subarray(12, 12 + size))
    st.buf = st.buf.subarray(12 + size)

    st.frames++; st.bytes += size
    if (flags & F_KEY) st.idrs++
    if (st.frames === 1) note2ui(dev, '设备首帧到达 ' + st.width + 'x' + st.height)
    pushGop(gop, flags, payload)
    if (dev.broadcasting && dev.ws) for (const c of dev.ws.clients) c.sendBinary(payload)
    if (dev.broadcasting && dev.sn === activeSn) for (const c of appClients) { try { c.sendBinary(payload) } catch (e) {} }
  }
}

// ------------------------------------------------------------
// 注入原语（control 通道）
// ------------------------------------------------------------
function injectTouch(dev, action, x, y) {
  if (!dev || !dev.controlSock) return { ok: false, error: 'control socket 不在（先投屏连接）' }
  const { width, height } = dev.st
  if (!width || !height) return { ok: false, error: '还没收到帧尺寸，稍后再试' }
  const m = Buffer.alloc(32)
  m[0] = 2; m[1] = action
  m.writeBigUInt64BE(0xfffffffffffffffen, 2)
  m.writeInt32BE(Math.round(x), 10)
  m.writeInt32BE(Math.round(y), 14)
  m.writeUInt16BE(width, 18)
  m.writeUInt16BE(height, 20)
  m.writeUInt16BE(0xffff, 22)
  dev.controlSock.write(m)
  return { ok: true }
}
function injectTextViaControl(dev, text) {
  if (!dev || !dev.controlSock) return { ok: false, error: 'control socket 不在（先投屏连接）' }
  const body = Buffer.from(String(text), 'utf8')
  const m = Buffer.alloc(5 + body.length)
  m[0] = 1
  m.writeUInt32BE(body.length, 1)
  body.copy(m, 5)
  dev.controlSock.write(m)
  return { ok: true }
}

// UHID 虚拟外接键盘：PC 键盘直接变成设备的真 HID 键盘（电脑输入法候选词留在本地）
const UHID_ID_KEYBOARD = 1
const UHID_MAX_KEYS = 6
const UHID_KEYBOARD_DESC = Buffer.from([
  0x05, 0x01, 0x09, 0x06, 0xA1, 0x01, 0x05, 0x07, 0x19, 0xE0, 0x29, 0xE7, 0x15, 0x00, 0x25, 0x01,
  0x75, 0x01, 0x95, 0x08, 0x81, 0x02, 0x75, 0x08, 0x95, 0x01, 0x81, 0x01, 0x05, 0x08, 0x19, 0x01,
  0x29, 0x05, 0x75, 0x01, 0x95, 0x05, 0x91, 0x02, 0x75, 0x03, 0x95, 0x01, 0x91, 0x01, 0x05, 0x07,
  0x19, 0x00, 0x29, 0x65, 0x15, 0x00, 0x25, 0x65, 0x75, 0x08, 0x95, 0x06, 0x81, 0x00, 0xC0,
])
function uhidKeyboardCreate(dev) {
  if (!dev || !dev.controlSock) return { ok: false, error: 'control socket 不在（先投屏连接）' }
  const name = Buffer.from('dsh-ldplayer', 'utf8')
  const head = Buffer.alloc(8)
  head[0] = 12
  head.writeUInt16BE(UHID_ID_KEYBOARD, 1)
  head.writeUInt16BE(0, 3)
  head.writeUInt16BE(0, 5)
  head[7] = name.length
  const tail = Buffer.alloc(2)
  tail.writeUInt16BE(UHID_KEYBOARD_DESC.length, 0)
  dev.controlSock.write(Buffer.concat([head, name, tail, UHID_KEYBOARD_DESC]))
  dev.hidKeys = []
  dev.hidMods = 0
  dev.uhid = true
  log(dev.sn + ': UHID 虚拟键盘已创建')
  return { ok: true }
}
function uhidKeyboardReport(dev) {
  if (!dev || !dev.controlSock) return { ok: false, error: 'control socket 不在' }
  const keys = (dev.hidKeys || []).slice(0, UHID_MAX_KEYS)
  const data = Buffer.alloc(8)
  data[0] = (dev.hidMods || 0) & 0xff
  for (let i = 0; i < keys.length; i++) data[2 + i] = keys[i] & 0xff
  const m = Buffer.alloc(5 + data.length)
  m[0] = 13
  m.writeUInt16BE(UHID_ID_KEYBOARD, 1)
  m.writeUInt16BE(data.length, 3)
  data.copy(m, 5)
  dev.controlSock.write(m)
  return { ok: true }
}
function uhidKeyboardDestroy(dev) {
  if (!dev || !dev.controlSock || !dev.uhid) return
  const m = Buffer.alloc(3)
  m[0] = 14
  m.writeUInt16BE(UHID_ID_KEYBOARD, 1)
  try { dev.controlSock.write(m) } catch (e) {}
  dev.uhid = false
}
const clamp01 = (v) => { v = Number(v); return v < 0 ? 0 : v > 1 ? 1 : v }
const fxToPx = (dev, fx) => Math.max(0, Math.min(dev.st.width - 1, Math.round(Number(fx) * (dev.st.width - 1))))
const fyToPx = (dev, fy) => Math.max(0, Math.min(dev.st.height - 1, Math.round(Number(fy) * (dev.st.height - 1))))

const KEYCODES = { back: 4, home: 3, volumeUp: 24, volumeDown: 25, power: 26, enter: 66, menu: 82 }
const EDIT_KEYCODES = {
  Backspace: 67, Delete: 112, Enter: 66, Tab: 61,
  ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
  Home: 122, End: 123,
}

// ------------------------------------------------------------
// 投屏：起流 / 停流
// ------------------------------------------------------------
/**
 * 找一个真正空闲的本机端口给 adb forward 用。
 * 不能写死 27183：同机还装着别的 provider（安卓/鸿蒙）时，两个 forward 会抢同一个本地端口。
 */
function pickFreePort() {
  return new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
    s.on('error', () => resolve(0))
  })
}

async function deviceLongEdge(serial) {
  try {
    const r = await adbShell(serial, 'wm size', { allowFail: true, timeout: 8000 })
    const m = /(\d+)\s*x\s*(\d+)/.exec(String(r.out || ''))
    return m ? Math.max(Number(m[1]), Number(m[2])) : 0
  } catch (e) { return 0 }
}

async function launchInstance(ldPath, index) {
  log('实例 ' + index + ' 未启动，调用 ldconsole launch')
  await new Promise((resolve) => {
    execFile(join(ldPath, 'ldconsole.exe'), ['launch', '--index', String(index)], { windowsHide: true, timeout: 30000 }, () => resolve())
  })
}

/** 等实例起来：adb 连上 + sys.boot_completed=1 */
async function waitBoot(index, timeoutMs) {
  const t0 = Date.now()
  const serial = serialFor(index)
  let last = ''
  while (Date.now() - t0 < timeoutMs) {
    await adbExec('', ['connect', serial], { allowFail: true, timeout: 5000 })
    const r = await adbShell(serial, 'getprop sys.boot_completed', { allowFail: true, timeout: 5000 })
    last = String(r.out || '').trim()
    if (last === '1') return { ok: true }
    await sleep(1000)
  }
  return { ok: false, error: '启动超时（' + Math.round(timeoutMs / 1000) + ' 秒），最后状态：' + (last || '连不上 adb') }
}

function tunnelPortFor() {
  const used = new Set(Array.from(sessions.values()).map((d) => d.tunnelPort))
  let p = 29183
  while (used.has(p)) p++
  return p
}

function handleWsCommand(dev, client, text) {
  let o = null
  try { o = JSON.parse(text) } catch (e) { return }
  if (!o || !o.type) return
  if (o.type === 'size') {
    if (dev.st.width && dev.st.height) client.sendText(JSON.stringify({ msg: 'size', data: dev.st.width + 'x' + dev.st.height }))
    return
  }
  if (o.type === 'screen') {
    const mode = String(o.mode || '')
    if (mode === 'pause') { dev.broadcasting = false; log(dev.sn + ': 广播暂停'); return }
    if (mode === 'resume' || mode === 'video') {
      dev.broadcasting = true
      replayGop(dev, client)
      log(dev.sn + ': 广播恢复 · 已补发 GOP')
      return
    }
    return
  }
  if (o.type === 'touch') {
    const action = o.event === 'down' ? 0 : o.event === 'up' ? 1 : 2
    const r = injectTouch(dev, action, Number(o.x), Number(o.y))
    if (!r.ok) warn(dev.sn + ': ' + r.error)
    return
  }
  if (o.type === 'key') {
    const code = KEYCODES[String(o.name || '')]
    if (code) adbShell(dev.serial, 'input keyevent ' + code, { allowFail: true, timeout: 8000 })
    else warn(dev.sn + ': 不支持的按键 ' + o.name)
    return
  }
  if (o.type === 'hid') {
    if (!dev.uhid) {
      if (!dev.uhidWarned) {
        dev.uhidWarned = true
        warn(dev.sn + ': UHID 键盘未就绪，忽略按键')
        sendToClients(dev, { ok: false, error: 'UHID 虚拟键盘没建起来（provider 侧），按键被丢弃' })
        sendToClients(dev, { msg: 'hid', ok: false })
      }
      return
    }
    const usage = Number(o.usage) | 0
    const down = o.down === true
    dev.hidMods = Number(o.mods) | 0
    const list = dev.hidKeys || (dev.hidKeys = [])
    const i = list.indexOf(usage)
    if (usage) {
      if (down && i < 0) { if (list.length >= UHID_MAX_KEYS) list.shift(); list.push(usage) }
      else if (!down && i >= 0) list.splice(i, 1)
    }
    const r = uhidKeyboardReport(dev)
    if (!r.ok) warn(dev.sn + ': ' + r.error)
    return
  }
}

function sendToClients(dev, obj) {
  try { if (dev && dev.ws) for (const c of dev.ws.clients) c.sendText(JSON.stringify(obj)) } catch (e) {}
  if (dev && dev.sn === activeSn) appBroadcast(obj)
}
function logPanel(dev, text) {
  const line = String(text)
  try { log((dev && dev.sn ? dev.sn + ': ' : '') + line) } catch (e) {}
  if (!dev) return
  if (dev.ws && dev.ws.clients && dev.ws.clients.size) { sendToClients(dev, { msg: 'log', data: line }); return }
  if (!Array.isArray(dev.logPending)) dev.logPending = []
  dev.logPending.push(line)
  if (dev.logPending.length > 40) dev.logPending.shift()
}
function flushLogPanel(dev) {
  if (!dev || !Array.isArray(dev.logPending) || !dev.logPending.length) return
  const lines = dev.logPending
  dev.logPending = []
  for (const l of lines) sendToClients(dev, { msg: 'log', data: l })
}
function note2ui(dev, text) { sendToClients(dev, { msg: 'log', data: String(text) }) }

async function startStream(sn) {
  const index = indexOfSn(sn)
  if (index === null) return { ok: false, error: '未知设备：' + sn }
  const ld = resolveLd()
  if (!ld.path) return { ok: false, error: '没找到雷电模拟器（请在「连接设置」里填安装目录）' }
  const cfg = readConfig()
  const picKeyNow = 'u|' + cfg.wiredScale + '|' + cfg.wiredFps
  const existing = sessions.get(sn)
  if (existing && existing.ready) {
    if (existing.picKey === picKeyNow) {
      const p = existing.pic || {}
      return { ok: true, sn: sn, port: existing.wsPort, reused: true, wireless: false, scale: p.scale || 1, frameRate: p.fps || 0 }
    }
    log(sn + ': 画面参数变了（' + (existing.picKey || '?') + ' → ' + picKeyNow + '），按新参数重建投屏')
    await stopStream(sn)
  }

  const adbInfo = resolveAdb(ld.path)
  if (!adbInfo.path) return { ok: false, error: '没找到 adb：请在「连接设置」里填路径，或设 ADB 环境变量' }
  ADB = adbInfo.path
  if (!existsSync(JAR_LOCAL)) return { ok: false, error: '包内资源缺失：' + JAR_LOCAL }

  let inst = null
  try { inst = listInstances(ld.path).find((x) => x.index === index) || null } catch (e) {
    return { ok: false, error: '读实例列表失败：' + String((e && e.message) || e) }
  }
  if (!inst) return { ok: false, error: '没有找到 ' + index + ' 号实例（可能在雷电里被删了）' }

  // 未启动的实例：用户点的是「启动」，这里顺手把它开起来
  if (!inst.running) {
    await launchInstance(ld.path, index)
    const boot = await waitBoot(index, BOOT_TIMEOUT_MS)
    if (!boot.ok) return { ok: false, error: boot.error }
    try { inst = listInstances(ld.path).find((x) => x.index === index) || inst } catch (e) {}
  }

  const st = await instanceAdb(inst, true)
  if (!st.online) {
    // 刚启动的实例偶尔 adb 还没就绪，再等一小会儿
    for (let i = 0; i < 10 && !st.online; i++) {
      await sleep(1000)
      const again = await instanceAdb(inst, true)
      if (again.online) { Object.assign(st, again); break }
    }
  }
  if (!st.online) return { ok: false, error: '实例 ' + index + ' 的 adb 连不上（' + serialFor(index) + '）；确认雷电设置里开了 ADB 调试' }

  const serial = st.serial
  const dev = newSession(sn, serial, index, tunnelPortFor())
  sessions.set(sn, dev)

  try {
    const before = String((await adbShell(serial, 'pidof app_process', { allowFail: true, timeout: 8000 })).out || '').trim().split(/\s+/).filter(Boolean)

    log(sn + ': push scrcpy-server → ' + serial)
    await adbExec(serial, ['push', JAR_LOCAL, JAR_REMOTE], { timeout: 60000 })
    await adbExec(serial, ['forward', '--remove', 'tcp:' + dev.tunnelPort], { allowFail: true })
    await adbExec(serial, ['forward', 'tcp:' + dev.tunnelPort, 'localabstract:scrcpy'], { timeout: 15000 })

    const picScale = cfg.wiredScale, picFps = cfg.wiredFps
    const opts = ['tunnel_forward=true', 'audio=false', 'control=true', 'cleanup=false', 'send_device_meta=false', 'send_dummy_byte=false']
    if (picFps > 0) opts.push('max_fps=' + Math.min(120, Number(picFps)))
    const picDivisor = scaleDivisor(picScale)
    let picMaxSize = 0
    if (picDivisor > 1) {
      const lng = await deviceLongEdge(serial)
      if (lng > 0) { picMaxSize = Math.max(2, Math.round(lng / picDivisor)); opts.push('max_size=' + picMaxSize) }
      else logPanel(dev, '读不到设备分辨率（wm size），本次缩放设置未生效（' + picScale + '）')
    }
    dev.pic = { wireless: false, scale: picDivisor, fps: Math.min(120, Number(picFps) || 0), maxSize: picMaxSize }
    dev.picKey = picKeyNow

    const cmd = 'CLASSPATH=' + JAR_REMOTE + ' app_process / com.genymobile.scrcpy.Server ' + SERVER_VERSION + ' ' + opts.join(' ')
    dev.serverProc = spawn(ADB, ['-s', serial, 'shell', cmd], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const onServerOut = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const s = line.trim()
        if (!s) continue
        log(sn + ' [server] ' + s)
        sendToClients(dev, { msg: 'log', data: 'server: ' + s })
        if (/uhid|exception|error|fail|denied|permission/i.test(s)) sendToClients(dev, { ok: false, error: 'server: ' + s })
      }
    }
    dev.serverProc.stdout.on('data', onServerOut)
    dev.serverProc.stderr.on('data', onServerOut)
    dev.serverProc.on('exit', (code) => { log(sn + ': server 进程退出 (' + code + ')'); dev.serverProc = null })

    const t0 = Date.now()
    for (;;) {
      const r = await adbShell(serial, 'cat /proc/net/unix', { allowFail: true, timeout: 8000 })
      if (/@scrcpy/.test(String(r.out))) break
      if (Date.now() - t0 > 30000) throw new Error('等 scrcpy server 就绪超时（30s）')
      await sleep(300)
    }

    const after = String((await adbShell(serial, 'pidof app_process', { allowFail: true, timeout: 8000 })).out || '').trim().split(/\s+/).filter(Boolean)
    dev.serverPids = after.filter((p) => before.indexOf(p) < 0)
    log(sn + ': server pid = ' + (dev.serverPids.join(',') || '（认不出来，停流时就不 kill）'))

    dev.ws = createWsServer()
    dev.ws.onOpen = (client) => {
      replayGop(dev, client)
      if (typeof dev.uhid === 'boolean') client.sendText(JSON.stringify({ msg: 'hid', ok: dev.uhid, confirmed: dev.uhidConfirmed === true }))
      flushLogPanel(dev)
      note2ui(dev, 'WS 已连 · 广播=' + (dev.broadcasting ? '开' : '关')
        + ' · 缓存帧=' + ((dev.gop && dev.gop.frames.length) || 0)
        + ' · 设备帧=' + ((dev.st && dev.st.frames) || 0)
        + ' · video=' + (dev.videoSock ? '通' : '断') + ' control=' + (dev.controlSock ? '通' : '断'))
    }
    dev.ws.onClose = () => { dev.lastClientSeen = Date.now() }
    dev.ws.onText = (client, text) => handleWsCommand(dev, client, text)
    dev.wsPort = await dev.ws.listen()

    dev.videoSock = await new Promise((resolve, reject) => {
      const s = connect({ host: '127.0.0.1', port: dev.tunnelPort }, () => resolve(s))
      s.on('error', reject)
    })
    await sleep(300)
    dev.controlSock = await new Promise((resolve, reject) => {
      const s = connect({ host: '127.0.0.1', port: dev.tunnelPort }, () => resolve(s))
      s.on('error', reject)
    })
    dev.videoSock.on('data', (c) => onVideoData(dev, c))
    dev.videoSock.on('close', () => warn(sn + ': video socket 关了'))
    dev.controlSock.on('error', (e) => warn(sn + ': control socket 出错 ' + e.message))
    dev.controlSock.on('data', (chunk) => {
      try {
        const b = Buffer.from(chunk)
        const type = b.length ? b[0] : -1
        if (type === 2) {
          dev.uhidConfirmed = true
          log(sn + ': 收到 UHID 输出 —— 设备已确认虚拟键盘存在')
          sendToClients(dev, { msg: 'hid', ok: dev.uhid === true, confirmed: true })
        } else {
          log(sn + ': 设备消息 type=' + type + ' · ' + b.toString('hex').slice(0, 40))
        }
      } catch (e) {}
    })

    try {
      const r = uhidKeyboardCreate(dev)
      if (!r.ok) sendToClients(dev, { ok: false, error: 'UHID 键盘不可用：' + r.error })
      else sendToClients(dev, { msg: 'hid', ok: true })
    } catch (e) {
      dev.uhid = false
      sendToClients(dev, { ok: false, error: 'UHID 键盘创建失败：' + String((e && e.message) || e) })
      sendToClients(dev, { msg: 'hid', ok: false })
    }

    dev.ready = true
    log(sn + ': 就绪 · ws://127.0.0.1:' + dev.wsPort + ' · 隧道 tcp:' + dev.tunnelPort + ' → ' + serial)
    const pic = dev.pic || { wireless: false, scale: 1, fps: 0, maxSize: 0 }
    logPanel(dev, '画面参数 · 缩放 ' + (pic.scale === 1 ? '原画' : '1/' + pic.scale) +
      '（max_size=' + (pic.maxSize || '未限制') + '）· 最高帧率 ' + (pic.fps || '不限') + ' · 实例 ' + inst.name)
    return { ok: true, sn: sn, port: dev.wsPort, wireless: false, scale: pic.scale, frameRate: pic.fps }
  } catch (e) {
    try { await stopStream(sn) } catch (e2) {}
    return { ok: false, error: String((e && e.message) || e) }
  }
}

async function stopStream(sn) {
  const dev = sessions.get(sn)
  if (!dev) return { ok: true, sn: sn }
  sessions.delete(sn)
  try { uhidKeyboardDestroy(dev) } catch (e) {}
  try { if (dev.ws) dev.ws.close() } catch (e) {}
  try { if (dev.videoSock) dev.videoSock.destroy() } catch (e) {}
  try { if (dev.controlSock) dev.controlSock.destroy() } catch (e) {}
  try { if (dev.serverProc) dev.serverProc.kill() } catch (e) {}
  if (dev.serverPids && dev.serverPids.length) {
    await adbShell(dev.serial, 'kill -9 ' + dev.serverPids.join(' '), { allowFail: true, timeout: 8000 })
  }
  await adbExec(dev.serial, ['forward', '--remove', 'tcp:' + dev.tunnelPort], { allowFail: true })
  log(sn + ': 已停流')
  return { ok: true, sn: sn }
}

// ------------------------------------------------------------
// actions（core 按契约调，一律 fn(sn, args)）
// ------------------------------------------------------------
async function actionListDevices() {
  const ld = resolveLd()
  if (!ld.path) return []
  const adbInfo = resolveAdb(ld.path)
  if (!adbInfo.path) ADB = ''
  else ADB = adbInfo.path
  let insts = []
  try { insts = listInstances(ld.path) } catch (e) { warn('读实例列表失败: ' + String((e && e.message) || e)); return [] }
  const rows = []
  for (const inst of insts) {
    const meta = instanceMeta(ld.path, inst.index)
    const sess = sessions.get(snOf(inst.index))
    let online = false, model = meta.model
    if (inst.running && ADB) {
      const st = await instanceAdb(inst)
      online = !!st.online
      model = st.model || meta.model
    }
    const w = inst.width || meta.width, h = inst.height || meta.height
    rows.push({
      sn: snOf(inst.index),
      name: inst.name,
      model: [inst.name, model, w && h ? (w + '×' + h) : ''].filter(Boolean).join(' · '),
      online: online,
      streaming: !!(sess && sess.ready),
    })
  }
  return rows
}

function serialOf(sn) {
  const index = indexOfSn(sn)
  if (index === null) return ''
  const sess = sessions.get(sn)
  if (sess && sess.serial) return sess.serial
  const c = adbState.get(index)
  return (c && c.serial) || serialFor(index)
}

async function actionSnapshot(sn) {
  const ld = resolveLd()
  const adbInfo = resolveAdb(ld.path)
  if (!adbInfo.path) return { ok: false, error: '没找到 adb' }
  ADB = adbInfo.path
  const serial = serialOf(sn)
  try {
    const bytes = await adbExec(serial, ['exec-out', 'screencap', '-p'], { buffer: true, allowFail: true, timeout: 20000 })
    const buf = bytes.out
    if (!buf || buf.length < 100) return { ok: false, error: '截图返回空（实例可能没启动/锁屏）' }
    return { ok: true, bytes: buf, mediaType: 'image/png' }
  } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
}

function parseAttrs(s) {
  const out = {}
  const re = /([\w-]+)="([^"]*)"/g
  let m
  while ((m = re.exec(s)) !== null) out[m[1]] = m[2]
  return out
}
function parseUiXml(xml, size) {
  const nodes = []
  const re = /<node\b([^>]*?)\/?>/g
  let m
  while ((m = re.exec(String(xml))) !== null) {
    const a = parseAttrs(m[1])
    const mb = String(a.bounds || '').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/)
    if (!mb) continue
    const x1 = +mb[1], y1 = +mb[2], x2 = +mb[3], y2 = +mb[4]
    if (x2 <= x1 || y2 <= y1) continue
    if (a.enabled === 'false') continue
    const text = String(a.text || ''), desc = String(a['content-desc'] || '')
    const id = String(a['resource-id'] || ''), cls = String(a['class'] || '')
    const clickable = a.clickable === 'true'
    if (!text && !desc && !clickable && !id) continue
    const sw = size ? size.w : 0, sh = size ? size.h : 0
    nodes.push({
      type: (cls.split('.').pop() || cls).slice(0, 40),
      text: text.slice(0, 60),
      desc: desc.slice(0, 60),
      id: id,
      clickable: clickable,
      fx: sw ? clamp01(((x1 + x2) / 2) / sw) : 0,
      fy: sh ? clamp01(((y1 + y2) / 2) / sh) : 0,
      w: x2 - x1, h: y2 - y1,
    })
  }
  const seen = {}, dedup = []
  for (const n of nodes) {
    const k = (n.text || n.desc || n.id || '') + '|' + n.type + '|' + Math.round(n.fx * 100) + '|' + Math.round(n.fy * 100)
    if (seen[k]) continue
    seen[k] = true
    dedup.push(n)
  }
  dedup.sort((a, b) => a.fy - b.fy || a.fx - b.fx)
  return dedup.slice(0, 100)
}
function xmlBounds(xml) {
  let maxX = 0, maxY = 0
  const re = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/g
  let m
  while ((m = re.exec(String(xml))) !== null) {
    const x2 = +m[3], y2 = +m[4]
    if (x2 > maxX) maxX = x2
    if (y2 > maxY) maxY = y2
  }
  return { maxX: maxX, maxY: maxY }
}
async function screenSize(serial) {
  const r = await adbShell(serial, 'wm size', { allowFail: true, timeout: 8000 })
  const m = String(r.out).match(/Override size:\s*(\d+)x(\d+)/) || String(r.out).match(/Physical size:\s*(\d+)x(\d+)/)
  return m ? { w: parseInt(m[1], 10), h: parseInt(m[2], 10) } : null
}
async function layoutSpace(serial, maxX, maxY) {
  // ⚠️ 分母必须是**设备屏幕尺寸**，不是投屏帧尺寸：uiautomator 的 bounds 是设备像素，
  //    而帧可能被 max_size 缩过（1/2 时 540 宽）。拿帧宽当分母会让 fx 全部爆到 1。
  const s = await screenSize(serial)
  if (!s) return { w: maxX || 1, h: maxY || 1, source: 'dump' }
  const dumpLandscape = (maxX || 0) > (maxY || 0)
  const wmLandscape = s.w > s.h
  if (dumpLandscape !== wmLandscape) return { w: s.h, h: s.w, source: 'wm-size-rotated' }
  return { w: s.w, h: s.h, source: 'wm-size' }
}

async function actionDumpLayout(sn) {
  const ld = resolveLd()
  const adbInfo = resolveAdb(ld.path)
  if (!adbInfo.path) return { ok: false, error: '没找到 adb' }
  ADB = adbInfo.path
  const serial = serialOf(sn)
  const remote = '/sdcard/dsh-ldplayer-ui.xml'
  try {
    await adbShell(serial, 'uiautomator dump ' + remote, { allowFail: true, timeout: 20000 })
    const raw = await adbExec(serial, ['exec-out', 'cat', remote], { buffer: true, allowFail: true, timeout: 15000 })
    adbShell(serial, 'rm -f ' + remote, { allowFail: true })
    const xml = raw.out.toString('utf8')
    if (!xml || xml.indexOf('<hierarchy') < 0) return { ok: false, error: 'uiautomator dump 没拿到有效 XML（游戏/自绘界面常常拿不到）' }
    const box = xmlBounds(xml)
    const space = await layoutSpace(serial, box.maxX, box.maxY)
    const items = parseUiXml(xml, space)
    if (!items.length) return { ok: false, error: '未解析到可用控件（布局为空或全部不可见）' }
    return { ok: true, items: items, realW: space.w, realH: space.h, spaceSource: space.source }
  } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
}

function needControl(sn) {
  const dev = sessions.get(sn)
  if (!dev || !dev.controlSock) return { ok: false, error: '设备 ' + sn + ' 还没投屏连接：触控/文本要经投屏的 control 通道发（先点「投屏」）' }
  if (!dev.st.width || !dev.st.height) return { ok: false, error: '还没收到帧尺寸，等画面出来再操作' }
  return { ok: true, dev: dev }
}

async function actionTap(sn, args) {
  const c = needControl(sn)
  if (!c.ok) return c
  const x = fxToPx(c.dev, args && args.fx), y = fyToPx(c.dev, args && args.fy)
  const d = injectTouch(c.dev, 0, x, y)
  if (!d.ok) return d
  await sleep(40)
  return injectTouch(c.dev, 1, x, y)
}
async function actionLongpress(sn, args) {
  const c = needControl(sn)
  if (!c.ok) return c
  const ms = Math.max(100, Math.min(10000, Number(args && args.holdMs) || 2000))
  const x = fxToPx(c.dev, args && args.fx), y = fyToPx(c.dev, args && args.fy)
  const d = injectTouch(c.dev, 0, x, y)
  if (!d.ok) return d
  await sleep(ms)
  return injectTouch(c.dev, 1, x, y)
}
async function actionKey(sn, args) {
  const name = String((args && args.key) || '')
  const code = EDIT_KEYCODES[name] || KEYCODES[name]
  if (!code) return { ok: false, error: '不支持的按键：' + name }
  const serial = serialOf(sn)
  const r = await adbShell(serial, 'input keyevent ' + code, { allowFail: true, timeout: 8000 })
  if (r.code !== 0 && String(r.err).trim()) return { ok: false, error: String(r.err).trim() }
  return { ok: true, key: name }
}
let clipProbe = null
async function actionReadClipboard(sn) {
  if (clipProbe === false) return { ok: false, unsupported: true }
  const serial = serialOf(sn)
  for (const cmd of ['cmd clipboard get-primary-clip', 'cmd clipboard get']) {
    const r = await adbShell(serial, cmd, { allowFail: true, timeout: 8000 })
    if (r && r.code === 0) {
      const text = String(r.out || '').replace(/\r?\n$/, '')
      if (text && text.indexOf('No shell command implementation') < 0) { clipProbe = true; return { ok: true, text: text } }
    }
  }
  clipProbe = false
  return { ok: false, unsupported: true }
}
async function actionInput(sn, args) {
  const text = String((args && args.text) || '')
  if (!text) return { ok: false, error: '缺少 text' }
  const dev = sessions.get(sn)
  if (dev && dev.controlSock) {
    const r = injectTextViaControl(dev, text)
    if (r.ok) return { ok: true, text: text }
  }
  const serial = serialOf(sn)
  const r = await adbShell(serial, 'input text ' + JSON.stringify(text), { allowFail: true, timeout: 8000 })
  return r.code === 0 ? { ok: true, text: text } : { ok: false, error: String(r.err).trim() || '文本注入失败（中文需要先投屏）' }
}

// ------------------------------------------------------------
// handlers（core 用 provider:call 转发）
// ------------------------------------------------------------
async function handlerEnvDetect() {
  const ld = resolveLd(true)
  const adbInfo = resolveAdb(ld.path)
  const v = await adbVersion(adbInfo.path)
  const ver = ld.path ? ldVersion(ld.path) : ''
  return {
    ok: true,
    items: [
      { key: 'ldplayer', label: '雷电模拟器', ok: !!ld.path, version: ver, path: ld.path, source: '', error: ld.path ? '' : '没找到安装目录（可在「连接设置」里填）' },
      { key: 'adb', label: 'adb', ok: v.ok, version: v.version, path: adbInfo.path, source: adbInfo.source, error: v.error },
    ],
  }
}
async function handlerCfgDescribe() {
  return {
    ok: true,
    build: PROVIDER_BUILD,
    fields: [
      { key: 'ldPath', group: 'env', label: { zh: '雷电安装目录', en: 'LDPlayer install folder' }, type: 'text', placeholder: { zh: '留空 = 自动检测（注册表 / 常见目录 / PATH）；例：E:\\leidian\\LDPlayer9', en: 'empty = auto-detect (registry / common folders / PATH)' } },
      { key: 'adbPath', group: 'env', label: { zh: 'adb 路径（adb.exe）', en: 'adb path (adb.exe)' }, type: 'text', placeholder: { zh: '留空 = 自动检测（ADB 环境变量 / Android SDK / 雷电自带 / PATH）', en: 'empty = auto-detect (ADB env / Android SDK / LDPlayer / PATH)' } },
    ],
  }
}
async function handlerCfgGet() { return { ok: true, config: readConfig() } }
async function handlerCfgSave(args) {
  const prev = readConfig()
  const cfg = {
    ldPath: (args && args.ldPath !== undefined) ? String(args.ldPath || '').trim() : prev.ldPath,
    adbPath: (args && args.adbPath !== undefined) ? String(args.adbPath || '').trim() : prev.adbPath,
    wiredScale: (args && args.wiredScale !== undefined) ? String(args.wiredScale || prev.wiredScale) : prev.wiredScale,
    wiredFps: (args && args.wiredFps !== undefined) ? (Number(args.wiredFps) > 0 ? Number(args.wiredFps) : prev.wiredFps) : prev.wiredFps,
    wirelessScale: (args && args.wirelessScale !== undefined) ? String(args.wirelessScale || prev.wirelessScale) : prev.wirelessScale,
    wirelessFps: (args && args.wirelessFps !== undefined) ? (Number(args.wirelessFps) > 0 ? Number(args.wirelessFps) : prev.wirelessFps) : prev.wirelessFps,
  }
  const r = writeConfig(cfg)
  if (!r.ok) return { ok: false, error: r.error }
  ldCache = { at: 0, path: '' }
  return { ok: true, config: cfg }
}

// ------------------------------------------------------------
// 面板服务：http://127.0.0.1:PORT/  +  ws://127.0.0.1:PORT/ws
// ------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
}

function serveStatic(req, res) {
  const pathname = decodeURIComponent(String(req.url || '/').split('?')[0])
  if (pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
    res.end(JSON.stringify({ ok: true, app: 'dsh-phone', build: PROVIDER_BUILD }))
    return
  }
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  if (rel.indexOf('..') >= 0) { res.writeHead(403); res.end('forbidden'); return }
  const file = join(WEB_ROOT, rel)
  if (!existsSync(file)) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('not found'); return }
  const ext = rel.slice(rel.lastIndexOf('.'))
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' })
  res.end(readFileSync(file))
}

function attachAppWs(server) {
  server.on('upgrade', (req, socket) => {
    if (String(req.url || '').split('?')[0] !== '/ws') { try { socket.destroy() } catch (e) {} return }
    const key = req.headers['sec-websocket-key']
    if (!key) { try { socket.destroy() } catch (e) {} return }
    const bad = wsUpgradeReject(req)
    if (bad) {
      warn('拒绝面板 WS：' + bad)
      try { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy() } catch (e) {}
      return
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n')
    const client = {
      socket: socket,
      alive: true,
      sendText(s) { if (this.alive) { try { socket.write(encodeFrame(0x1, Buffer.from(String(s), 'utf8'))) } catch (e) {} } },
      sendBinary(buf) { if (this.alive) { try { socket.write(encodeFrame(0x2, buf)) } catch (e) {} } },
      close() { this.alive = false; try { socket.destroy() } catch (e) {} },
    }
    appClients.add(client)
    log('面板客户端接入 · 现有 ' + appClients.size + ' 个')
    onAppOpen(client).catch((e) => warn('面板初始化失败：' + String((e && e.message) || e)))

    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
      for (;;) {
        if (buf.length < 2) return
        const fin = (buf[0] & 0x80) !== 0
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let off = 2
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4 }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10 }
        let mask = null
        if (masked) { if (buf.length < off + 4) return; mask = buf.subarray(off, off + 4); off += 4 }
        if (buf.length < off + len) return
        const payload = Buffer.from(buf.subarray(off, off + len))
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        buf = buf.subarray(off + len)
        if (!fin) continue
        if (opcode === 0x1) onAppText(client, payload.toString('utf8')).catch((e) => warn('面板命令出错：' + String((e && e.message) || e)))
        else if (opcode === 0x8) client.close()
        else if (opcode === 0x9) { try { socket.write(encodeFrame(0xA, payload)) } catch (e) {} }
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => { client.alive = false; appClients.delete(client); devTouchClock = 0 })
  })
}

function appSend(client, obj) { try { client.sendText(JSON.stringify(obj)) } catch (e) {} }
function appBroadcast(obj) { for (const c of appClients) appSend(c, obj) }
function setStage(stage, msg, extra) {
  stageNow = stage
  stageMsg = msg || ''
  appBroadcast(Object.assign({ t: 'stage', stage: stage, msg: stageMsg, sn: activeSn }, extra || {}))
  if (stage === 'error') warn('阶段 error：' + msg)
}

async function safeDevices() {
  try { return await actionListDevices() } catch (e) { return [] }
}

async function onAppOpen(client) {
  appSend(client, { t: 'hello', build: PROVIDER_BUILD, stage: stageNow, sn: activeSn, msg: stageMsg })
  appSend(client, { t: 'devices', devices: await safeDevices() })
  const dev = activeSn ? sessions.get(activeSn) : null
  if (dev && dev.ready) {
    appSend(client, { t: 'stage', stage: 'ready', sn: activeSn, msg: '' })
    if (dev.st.width && dev.st.height) appSend(client, { t: 'size', w: dev.st.width, h: dev.st.height })
    replayGop(dev, client)
  }
}

const APP_KEYS = {
  back: 4, home: 3, recents: 187, power: 26, volumeUp: 24, volumeDown: 25, enter: 66, menu: 82,
  backspace: 67, delete: 112, tab: 61, escape: 111,
  arrowUp: 19, arrowDown: 20, arrowLeft: 21, arrowRight: 22,
}

async function appOpen(sn) {
  if (!sn) return
  if (activeSn && activeSn !== sn) await appClose()
  const ready = sessions.get(sn)
  if (ready && ready.ready) {
    activeSn = sn
    setStage('ready', '', {})
    if (ready.st.width) appBroadcast({ t: 'size', w: ready.st.width, h: ready.st.height })
    for (const c of appClients) replayGop(ready, c)
    return
  }
  activeSn = sn
  stageNow = 'starting'
  let booting = false
  try {
    const ld = resolveLd()
    const inst = ld.path ? listInstances(ld.path).find((x) => x.index === indexOfSn(sn)) : null
    booting = !!(inst && !inst.running)
  } catch (e) {}
  setStage(booting ? 'booting' : 'connecting', booting ? '正在开机（首次约 30–60 秒）' : '正在连接画面…', {})
  const r = await startStream(sn)
  if (!r.ok) { setStage('error', r.error, {}); return }
  const dev = sessions.get(sn)
  if (!dev) { setStage('error', '会话没有建立起来', {}); return }
  setStage('ready', '', {})
  if (dev.st.width && dev.st.height) appBroadcast({ t: 'size', w: dev.st.width, h: dev.st.height })
  for (const c of appClients) replayGop(dev, c)
  appBroadcast({ t: 'devices', devices: await safeDevices() })
}

async function appClose() {
  const sn = activeSn
  activeSn = ''
  stageNow = 'idle'
  stageMsg = ''
  if (sn) { try { await stopStream(sn) } catch (e) {} }
  appBroadcast({ t: 'stage', stage: 'idle', msg: '' })
  appBroadcast({ t: 'devices', devices: await safeDevices() })
}

async function onAppText(client, text) {
  let m = null
  try { m = JSON.parse(text) } catch (e) { return }
  if (!m || !m.t) return
  const dev = activeSn ? sessions.get(activeSn) : null

  if (m.t === 'state') {
    appSend(client, { t: 'hello', build: PROVIDER_BUILD, stage: stageNow, sn: activeSn, msg: stageMsg })
    appSend(client, { t: 'devices', devices: await safeDevices() })
    if (dev && dev.ready) {
      appSend(client, { t: 'stage', stage: 'ready', sn: activeSn, msg: '' })
      if (dev.st.width) appSend(client, { t: 'size', w: dev.st.width, h: dev.st.height })
      replayGop(dev, client)
    }
    return
  }
  if (m.t === 'open') { await appOpen(String(m.sn || '')); return }
  if (m.t === 'close') { await appClose(); return }
  if (m.t === 'touch') {
    if (!dev) return
    const a = m.e === 'down' ? 0 : m.e === 'up' ? 1 : 2
    injectTouch(dev, a, Number(m.x), Number(m.y))
    return
  }
  if (m.t === 'text') {
    if (!dev) return
    if (dev.controlSock) {
      const r = injectTextViaControl(dev, String(m.text || ''))
      if (r.ok) return
    }
    const serial = serialOf(activeSn)
    const esc = String(m.text || '').replace(/(["'\\$` ])/g, '\\$1')
    await adbShell(serial, 'input text "' + esc + '"', { allowFail: true, timeout: 8000 })
    return
  }
  if (m.t === 'key') {
    if (!activeSn) return
    const code = APP_KEYS[String(m.name || '')]
    if (!code) return
    await adbShell(serialOf(activeSn), 'input keyevent ' + code, { allowFail: true, timeout: 8000 })
    return
  }
  if (m.t === 'rotate') {
    if (!activeSn) return
    const serial = serialOf(activeSn)
    await adbShell(serial, 'settings put system accelerometer_rotation 0', { allowFail: true })
    const cur = parseInt(String((await adbShell(serial, 'settings get system user_rotation', { allowFail: true })).out || '0').trim(), 10) || 0
    const next = (cur + 1) % 4
    await adbShell(serial, 'settings put system user_rotation ' + next, { allowFail: true })
    appSend(client, { t: 'toast', msg: '已转到 ' + (next * 90) + '°' })
    return
  }
  if (m.t === 'shot') {
    if (!activeSn) return
    const r = await actionSnapshot(activeSn)
    if (!r.ok) { appSend(client, { t: 'toast', msg: r.error }); return }
    try {
      const dir = join(os.homedir(), 'Pictures', 'dsh-phone')
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const file = join(dir, 'shot-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png')
      writeFileSync(file, r.bytes)
      appSend(client, { t: 'shot', path: file })
    } catch (e) {
      appSend(client, { t: 'toast', msg: '截图存盘失败：' + String((e && e.message) || e) })
    }
    return
  }
  if (m.t === 'reconnect') {
    if (!activeSn) return
    const sn = activeSn
    setStage('connecting', '正在重连画面…')
    try { await stopStream(sn) } catch (e) {}
    const r = await startStream(sn)
    if (!r.ok) { setStage('error', r.error); return }
    const dev2 = sessions.get(sn)
    setStage('ready', '')
    if (dev2) {
      if (dev2.st.width) appBroadcast({ t: 'size', w: dev2.st.width, h: dev2.st.height })
      for (const c of appClients) replayGop(dev2, c)
    }
    return
  }
  if (m.t === 'install') {
    if (!activeSn) return
    const serial = serialOf(activeSn)
    const buf = Buffer.from(String(m.data || ''), 'base64')
    if (buf.length < 100) { appSend(client, { t: 'toast', msg: '文件是空的' }); return }
    const file = join(os.tmpdir(), 'dsh-phone-' + Date.now() + '-' + String(m.name || 'app.apk').replace(/[^\w.\-]/g, '_'))
    try {
      writeFileSync(file, buf)
      appSend(client, { t: 'toast', msg: '正在安装 ' + (m.name || 'APK') + '…' })
      const r = await adbExec(serial, ['install', '-r', file], { allowFail: true, timeout: 180000 })
      const out = String((r && r.out) || '') + String((r && r.err) || '')
      const ok = /Success/i.test(out)
      appSend(client, { t: 'toast', msg: ok ? '安装完成：' + (m.name || '') : '安装失败：' + out.trim().slice(0, 160), ok: ok })
    } finally { try { execFileSync('cmd', ['/c', 'del', '/f', '/q', file], { stdio: 'ignore' }) } catch (e) {} }
    return
  }
  if (m.t === 'cfg:get') { appSend(client, { t: 'cfg', config: readConfig(), build: PROVIDER_BUILD }); return }
  if (m.t === 'cfg:save') {
    const prev = readConfig()
    const cfg = {
      ldPath: m.ldPath !== undefined ? String(m.ldPath || '').trim() : prev.ldPath,
      adbPath: m.adbPath !== undefined ? String(m.adbPath || '').trim() : prev.adbPath,
      wiredScale: prev.wiredScale, wiredFps: prev.wiredFps,
      wirelessScale: prev.wirelessScale, wirelessFps: prev.wirelessFps,
    }
    const r = writeConfig(cfg)
    ldCache = { at: 0, path: '' }
    appSend(client, { t: 'cfg', config: r.ok ? cfg : prev, error: r.ok ? '' : r.error })
    return
  }
}

// app 级联：画面与消息同时喂给面板客户端
let devTouchClock = 0

// ------------------------------------------------------------
// 插件出口
// ------------------------------------------------------------
let appServer = null
let idleTimer = null

export default {
  name: 'dsh-phone',
  apply(ctx) {
    const ld = resolveLd()
    const adbInfo = resolveAdb(ld.path)
    if (adbInfo.path) ADB = adbInfo.path
    if (appServer) { log('面板服务已经在跑了，跳过重复启动'); return }

    const server = createServer(serveStatic)
    attachAppWs(server)

    let port = APP_PORT
    let tries = 0
    const listen = () => {
      server.once('error', (e) => {
        if (e && e.code === 'EADDRINUSE' && tries < 8) {
          tries += 1
          port = APP_PORT + tries
          log('端口 ' + (port - 1) + ' 被占用，换 ' + port)
          setTimeout(listen, 50)
        } else {
          warn('面板服务启动失败：' + String((e && e.message) || e))
        }
      })
      server.listen(port, '127.0.0.1', () => log('面板就绪 · http://127.0.0.1:' + port))
    }
    listen()
    appServer = server

    idleTimer = setInterval(() => {
      if (!appClients.size && activeSn) {
        devTouchClock += 0
        const dev = sessions.get(activeSn)
        if (dev && dev.ready && Date.now() - (dev.lastClientSeen || 0) > 10 * 60 * 1000) {
          log('十分钟没人看，停掉 ' + activeSn + ' 的画面（模拟器不动）')
          stopStream(activeSn).catch(() => {})
        }
      }
    }, 20000)

    ctx.on('dispose', async () => {
      if (idleTimer) { clearInterval(idleTimer); idleTimer = null }
      try { await appClose() } catch (e) {}
      for (const sn of Array.from(sessions.keys())) { try { await stopStream(sn) } catch (e) {} }
      try { server.close() } catch (e) {}
      appServer = null
    })
  },
}
