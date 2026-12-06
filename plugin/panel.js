/**
 * DSH 插件页里那张设置卡的后端：一条 HTTP 路由，挂在 DSH 自己的 webServer 上。
 *
 *   GET  /dsh-mac-computer-use/panel           → 状态（命令行工具、光标浮层、两项系统权限、看得到几个窗口、光标开关）
 *   POST /dsh-mac-computer-use/panel {action}  → cursor / copyInstall / copyUpdate / openSettings，回新状态
 *
 * 0.2.3+ 使用宿主传入的 owner 身份，0.2.2 调 connection 校验，无鉴权服务的旧版限本机。
 * 所有入口均校验请求来源，POST 只收 JSON。
 */

import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { runCalculatorDemo } from './demo.js'
import {
  findBin, overlayState, stopOverlay, permissions, readConfig, writeConfig, INSTALL_CMD, UPDATE_CMD, ENGINE_FEATURES, SETTINGS_PANES,
} from './setup.js'

export const PANEL_ROUTE = '/dsh-mac-computer-use/panel'

const PKG_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '' }
})()

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

/** 能看到几个窗口：证明命令行工具真的跑得起来。跑不起来回 null。 */
function countWindows(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['winlist'], { timeout: 5000 }, (err, out) => {
      resolve(err ? null : String(out).split('\n').filter(Boolean).length)
    })
  })
}

/** 引擎支持的增强（dsh-cu features，一行一个）。旧引擎没这个命令，回空集合 */
function engineFeatures(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['features'], { timeout: 5000 }, (err, out) => {
      resolve(new Set(err ? [] : String(out).split('\n').map((l) => l.trim()).filter(Boolean)))
    })
  })
}

export async function panelState() {
  const base = { plugin: PKG_VERSION, platform: process.platform, showCursor: readConfig().showCursor !== false, installCmd: INSTALL_CMD, updateCmd: UPDATE_CMD }
  if (process.platform !== 'darwin') return base
  const bin = findBin()
  const [status, windows, features] = await Promise.all([
    permissions(5000, bin?.path), bin ? countWindows(bin.path) : null, bin ? engineFeatures(bin.path) : new Set(),
  ])
  const { engineProtocol, ...perms } = status
  const outdated = engineProtocol !== '2' || ENGINE_FEATURES.some((f) => !features.has(f))
  return { ...base, bin: bin && { source: bin.source, outdated }, overlay: overlayState(), perms, windows }
}

function originAllowed(req, origin) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase()
  if (site === 'cross-site' || site === 'same-site') return false
  const from = req.headers.origin
  if (!from) return true
  if (from === 'null') return false
  if (from === 'dsh-app://app') return LOOPBACK.has(req.socket.remoteAddress)
  const host = req.headers.host
  if (host && (from === `https://${host}` || from === `http://${host}`)) return true
  try {
    const own = origin()
    if (from === own) return true
    const a = new URL(from), b = new URL(own)
    return from === a.origin && LOOPBACK_HOST.test(a.host) && LOOPBACK_HOST.test(b.host) &&
      a.port === b.port && a.protocol === b.protocol
  } catch {
    return false
  }
}

function allowed(req, origin) {
  return LOOPBACK.has(req.socket.remoteAddress) && LOOPBACK_HOST.test(req.headers.host || '') && originAllowed(req, origin)
}

function admissionStatus(req, peer, connection, origin) {
  if (peer !== undefined) return peer?.principal?.kind === 'owner' && originAllowed(req, origin) ? 0 : 403
  try {
    const conn = typeof connection === 'function' ? connection() : connection
    if (conn == null) return allowed(req, origin) ? 'loopback' : 403
    if (typeof conn.requestRejection !== 'function') return 403
    const rejected = conn.requestRejection(req)
    if (rejected) return rejected === 401 ? 401 : 403
    return originAllowed(req, origin) ? 0 : 403
  } catch {
    return 403
  }
}

function readJson(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('请求太大')); req.destroy() } else chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { reject(new Error('不是 JSON')) }
    })
    req.on('error', reject)
  })
}

/**
 * @param deps.origin - DSH 网页端自己的 origin（webServer.getOrigin）
 * @param deps.trace - 日志
 */
let demoRunning = false
export function panelHandler({ origin, connection, trace = () => {}, runDemo = runCalculatorDemo }) {
  return async (req, res, peer) => {
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    const admission = admissionStatus(req, peer, connection, origin)
    if (admission === 401 || admission === 403) {
      trace(`设置页路由拒绝了请求（${admission}）：${req.socket.remoteAddress}`)
      return send(admission, { error: admission === 401 ? 'unauthorized' : 'forbidden' })
    }
    if (req.method === 'GET') return send(200, await panelState())
    if (req.method !== 'POST') return send(405, { error: 'method not allowed' })
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return send(415, { error: 'expect application/json' })

    let body
    try { body = await readJson(req) } catch (e) { return send(400, { error: e.message }) }
    const extra = {}
    try {
      switch (body.action) {
        case 'demo':
          if (admission === 'loopback') return send(403, {error:'forbidden'})
          if (demoRunning) return send(409, {demo:{ok:false,code:'DEMO_BUSY',error:'计算器演示正在运行'}})
          demoRunning = true
          try { return send(200, {demo:await runDemo()}) }
          catch (e) {
            // CLI errors can contain argv/stderr. Only return known, public-facing reasons.
            const reasons = {SESSION_LOCKED:'请先解锁 Mac', AX_DENIED:'请开启辅助功能', ENGINE_OUTDATED:'请更新桌面引擎',
              WINDOW_UNAVAILABLE:'计算器没有可见窗口', AX_UNAVAILABLE:'无法读取计算器控件', STALE_REF:'计算器控件已变化',
              ENGINE_UNAVAILABLE:'未找到桌面引擎', PROCESS_EXITED:'计算器已退出', DEMO_TIMEOUT:'演示已超时',
              LAUNCH_FAILED:'无法后台启动计算器', ACTION_FAILED:'计算器未确认按钮操作', DISABLED:'计算器按钮已禁用'}
            const code = Object.hasOwn(reasons,e?.code) ? e.code : 'DEMO_FAILED'
            return send(200, {demo:{ok:false,code,error:reasons[code] ?? '计算器演示未完成'}})
          } finally { demoRunning = false }
        case 'cursor':
          writeConfig({ showCursor: !!body.on })
          if (!body.on) await stopOverlay()
          trace(`设置页：桌面光标 ${body.on ? '开' : '关'}`)
          break
        case 'copyInstall':
          execFileSync('/usr/bin/pbcopy', [], { input: INSTALL_CMD })
          extra.copied = true
          break
        case 'copyUpdate':
          execFileSync('/usr/bin/pbcopy', [], { input: UPDATE_CMD })
          extra.copied = true
          break
        case 'openSettings': {
          const url = SETTINGS_PANES[body.pane]
          if (!url) return send(400, { error: `不认识的 pane: ${body.pane}` })
          execFileSync('/usr/bin/open', [url], { stdio: 'ignore' })
          extra.opened = body.pane
          break
        }
        default:
          return send(400, { error: `不认识的 action: ${body.action}` })
      }
    } catch (e) {
      return send(200, { ...(await panelState()), actionError: String((e && e.message) || e) })
    }
    return send(200, { ...(await panelState()), ...extra })
  }
}
