/** DSH Mac 桌面工具。窗口内优先使用 AX 快照和后台动作。 */

import { randomUUID } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  batchParams, checkObserve, FINDER_TRASH_BLOCKED, isFinderTrashCandidate, observeRequest, rejectNul, runBatch, shortcutBlockedError, validate, waitParams,
} from './workflows.js'
import { engineClient } from './engine-client.js'
import { findBin, INSTALL_CMD, INSTALL_HINT, OVERLAY, FIFO, fifoOpen, overlayRunning, recordOverlayPid, clearOverlayPid, readConfig } from './setup.js'
import { PANEL_ROUTE, panelHandler } from './panel.js'

export const name = 'dsh-mac-computer-use'
export const inject = ['tools']

const TRACE = process.env.DSH_CU_TRACE || '/tmp/dsh-mac-computer-use.log'
function trace(line) {
  try { fs.appendFileSync(TRACE, `${new Date().toISOString()} ${line}\n`) } catch {}
}

function cuBin() {
  const bin = findBin()
  if (!bin) throw new Error(INSTALL_HINT)
  return bin.path
}

// ── 系统级光标浮层 ─────────────────────────────────────────────────────────
// 用户想看得见操作时，屏幕上得有个光标在动。浮层是独立的 NSPanel 进程：
// 不抢前台、点击穿透、永远置顶。这里按需拉起 —— 第一次要动桌面时才起，
// 不需要开机常驻，用户零操作。DSH 设置页里关掉「显示光标」就不起、也不让命令行去起。
// 浮层闲 60 秒会自己退出，所以每次都探一下：FIFO 能以非阻塞方式打开 = 有读者 = 浮层活着。

// 浮层拉不起来（比如二进制坏了）就歇 5 分钟再试，别让每次桌面操作都白等
let cursorFailedAt = 0
// 正在拉起浮层的那一次：并发的工具调用一起等它，别起两个
let cursorStarting = null

const cursorOn = () => readConfig().showCursor !== false
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 异步等浮层就绪：DSH 宿主是单线程，绝不能同步睡（以前用 Atomics.wait，会把整个 DSH 卡住最多 2 秒） */
function ensureCursor() {
  if (!cursorOn()) return Promise.resolve()
  if (!cursorStarting) cursorStarting = startCursor().finally(() => { cursorStarting = null })
  return cursorStarting
}

async function startCursor() {
  const fd = fifoOpen()
  if (fd >= 0) { fs.closeSync(fd); return }
  // 进程在、FIFO 还没好 = 刚起（刚装好的二进制第一次启动 macOS 要验一下，会慢一点）：等它，别再起第二个
  const running = overlayRunning()
  if (!running) {
    if (Date.now() - cursorFailedAt < 5 * 60_000) return
    try {
      fs.accessSync(OVERLAY, fs.constants.X_OK)
      // FIFO 明着传：旧版浮层默认还是 /tmp 下那个公用路径
      const child = spawn(OVERLAY, ['--fifo', FIFO], { detached: true, stdio: 'ignore' })
      recordOverlayPid(child.pid)
      child.once('exit', () => clearOverlayPid(child.pid))
      child.once('error', (err) => {
        cursorFailedAt = Date.now()
        trace(`光标浮层起不来: ${err.message}`)
      })
      child.unref()
    } catch (e) {
      cursorFailedAt = Date.now()
      trace(`光标浮层起不来: ${e && e.message}（不影响操作，只是看不见光标；5 分钟后再试）`)
      return
    }
  }
  // 等浮层把 FIFO 读端打开（最多 2 秒），否则这一次的光标指令会落空
  for (let i = 0; i < 40; i++) {
    await sleep(50)
    const f = fifoOpen()
    if (f >= 0) {
      fs.closeSync(f)
      cursorFailedAt = 0
      if (!running) trace('已拉起光标浮层')
      return
    }
  }
  if (!overlayRunning()) {
    cursorFailedAt = Date.now()
    trace('光标浮层起不来：拉起后 2 秒内没见到它（不影响操作，只是看不见光标；5 分钟后再试）')
  }
}

/** 给浮层发几行指令（move / label / click …）。浮层没在跑就算了，绝不拖慢操作。 */
function cursorSay(...cmds) {
  if (!cursorOn()) return
  const fd = fifoOpen()
  if (fd < 0) return
  try { fs.writeSync(fd, cmds.map((c) => String(c).replace(/[\r\n]+/g, ' ') + '\n').join('')) } catch {}
  finally { try { fs.closeSync(fd) } catch {} }
}

/**
 * 跟引擎约定的协议版本（tools/dsh-cu.swift 的 ENGINE_PROTOCOL）。插件自带的引擎总是对得上；用 DSH_CU_BIN、开发目录里的引擎时
 * 两边可能对不上：旧引擎会把新参数当成输出路径、按旧单位滚动。所以第一次用引擎先核对，对不上就什么都不跑。
 */
const ENGINE_PROTOCOL = '2'
let engineOk = ''                                         // 核对通过的引擎（路径 + 修改时间 + 大小），重装后自动重新核对

function engineKey(bin) {
  try { const st = fs.statSync(bin); return `${bin}:${st.mtimeMs}:${st.size}` } catch { return bin }
}

async function checkEngine(bin, signal) {
  const key = engineKey(bin)
  if (key === engineOk) return
  const got = await exec(bin, ['version'], 10000, signal).catch(() => { signal?.throwIfAborted(); return '' })
  if (got !== ENGINE_PROTOCOL) {
    throw new Error(
      `命令行引擎版本不对（插件要 ${ENGINE_PROTOCOL}，引擎${got ? `是 ${got.slice(0, 20)}` : '太旧、没有 version 命令'}），这次什么都没做。` +
      `请在 dsh-mac-computer-use 仓库根目录重跑 ./install.sh，再重试（没有仓库就重新装：${INSTALL_CMD}）`)
  }
  engineOk = key
}

/** 协议号不变的引擎增强（dsh-cu features）；旧引擎没这个命令就是空集合。按引擎文件缓存，重装后重新问 */
let featureCache = { key: '', set: new Set() }
async function engineFeatures(signal) {
  const bin = cuBin()
  const key = engineKey(bin)
  if (key !== featureCache.key) {
    const out = await exec(bin, ['features'], 10000, signal).catch(() => { signal?.throwIfAborted(); return '' })
    featureCache = { key, set: new Set(out.split('\n').map((l) => l.trim()).filter(Boolean)) }
  }
  return featureCache.set
}

async function run(args, timeoutMs = 30000, signal) {
  signal?.throwIfAborted()
  const bin = cuBin()
  await checkEngine(bin, signal)
  return exec(bin, args, timeoutMs, signal)
}

function exec(bin, args, timeoutMs, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = '', settled = false, aborted = false, escalating = false
    const escalate = () => {
      if (escalating) return
      escalating = true
      // 先发 SIGTERM 让引擎补发松开事件（如 mouseUp/keyUp），超时再强杀当前子进程
      try { child.kill('SIGTERM') } catch {}
      const ft = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 400)
      ft.unref?.()
      child.once('close', () => clearTimeout(ft))
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn(value)
    }
    const onAbort = () => {
      aborted = true
      escalate()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      escalate()
      finish(reject, new Error(`dsh-cu 超时（${timeoutMs}ms）`))
    }, timeoutMs)
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d })
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d })
    child.on('error', (e) => finish(reject, aborted || signal?.aborted ? signal.reason : new Error(`起不来 dsh-cu: ${e.message}`)))
    child.on('close', (code) => {
      if (aborted || signal?.aborted) return finish(reject, signal.reason)
      if (code === 0) return finish(resolve, out.trim())
      const e = new Error(err.trim() || out.trim() || `dsh-cu 退出码 ${code}`)
      e.exitCode = code                                   // 调用方按退出码区分（find 的 2 = 没找到）
      finish(reject, e)
    })
  })
}

// ── 工具外壳（不 import 任何 @deepseek-ai/*，形状按 dsh-tools 的产出手搓）──────

function specToJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, node] of Object.entries(spec)) {
    const { required: isRequired, ...rest } = node
    properties[key] = rest
    if (isRequired) required.push(key)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

/** strict：与 desktop_batch 步骤共用 validate() 严格校验（类型、范围、枚举、护栏），在任何查询或引擎调用之前执行 */
function defineTool(options) {
  const parameters = specToJsonSchema(options.parameters)
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: { schema: options.output.schema, render: options.output.render },
    ...(options.presentCall ? { presentCall: options.presentCall } : {}),
    async execute(args, context) {
      rejectNul(args)
      if (options.strict) validate(args, parameters, options.strict)
      return options.execute(args, context)
    },
  }
}

const textOutput = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: { text: { type: 'string' } }, required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

const present = (title) => (args) => ({ card: 'generic', title, kind: 'other', rawInput: args })

// ── 动作回执（verify-v1）：只透传白名单字段，id / ok / refs / snapshotId / windowChanges 等内部字段一律不出 ──
const VERIFY_STATUS = ['verified', 'unverified']
const VERIFY_REASONS = ['suspected_noop', 'text_mismatch', 'scroll_direction_mismatch', 'scroll_no_movement', 'synthetic_input', 'read_partial']
const verificationSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: VERIFY_STATUS },
    reason: { type: 'string', enum: VERIFY_REASONS },
    evidence: { type: 'array', items: { type: 'string' } },
    hint: { type: 'string' },
  },
  required: ['status', 'evidence'],
}
const scrollReceiptSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    axis: { type: 'string', enum: ['x', 'y'] },
    before: { type: 'number' },
    after: { type: 'number' },
    atEdge: { type: 'string', enum: ['start', 'end'] },
    source: { type: 'string', enum: ['scrollbar', 'anchor'] },
  },
  required: ['axis', 'before', 'after', 'source'],
}
const actionOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string' },
      verification: verificationSchema,
      delivery: { type: 'string', enum: ['background', 'foreground'] },
      activated: { type: 'boolean' },
      scroll: scrollReceiptSchema,
    },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

function pickVerification(v) {
  if (!v || typeof v !== 'object' || !VERIFY_STATUS.includes(v.status)) return undefined
  return {
    status: v.status,
    ...(VERIFY_REASONS.includes(v.reason) ? { reason: v.reason } : {}),
    evidence: Array.isArray(v.evidence) ? v.evidence.filter((e) => typeof e === 'string') : [],
    ...(typeof v.hint === 'string' ? { hint: v.hint } : {}),
  }
}

function pickScroll(s) {
  if (!s || typeof s !== 'object' || !['x', 'y'].includes(s.axis) || !Number.isFinite(s.before) ||
      !Number.isFinite(s.after) || !['scrollbar', 'anchor'].includes(s.source)) return undefined
  return { axis: s.axis, before: s.before, after: s.after, ...(['start', 'end'].includes(s.atEdge) ? { atEdge: s.atEdge } : {}), source: s.source }
}

/** 引擎回包 → 动作工具输出。旧引擎没有 verification 等字段，自然只剩 { text } */
export function pickActionResult(r) {
  const out = { text: typeof r?.text === 'string' ? r.text : String(r?.text ?? '') }
  const verification = pickVerification(r?.verification)
  if (verification) out.verification = verification
  if (r?.delivery === 'background' || r?.delivery === 'foreground') out.delivery = r.delivery
  if (typeof r?.activated === 'boolean') out.activated = r.activated
  const scroll = pickScroll(r?.scroll)
  if (scroll) out.scroll = scroll
  return out
}

const imageOutput = {
  schema: { type: 'object', properties: { text: { type: 'string' }, attachment: { oneOf: [{ type: 'object' }, { type: 'string' }] } }, required: ['text'], additionalProperties: false },
  render: (_args, result) => result.attachment
    ? [{ type: 'text', text: result.text }, { type: 'image', attachment: result.attachment }]
    : [{ type: 'text', text: result.text }],
}

async function findText(text, pid, windowId, limit = 20, signal) {
  const args = ['find', text, '--all', '--limit', String(limit)]
  if (pid != null) args.push('--pid', String(positiveInt(pid, 'pid')))
  if (windowId != null) args.push('--window', String(positiveInt(windowId, 'windowId')))
  // OCR 输出须经新版引擎的敏感文本脱敏与锁屏守卫，旧引擎拒绝并提示更新
  await requireService(signal)
  let raw
  try { raw = await run(args, 60000, signal) } catch (err) {
    if (err.exitCode === 2) throw new Error('没在屏幕上找到目标文字')
    throw err
  }
  return raw.split('\n').slice(0, limit).map(line => {
    const [, xy, conf, ...words] = line.split('\t')
    const [x, y] = (xy || '').split(',').map(Number)
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('OCR 坐标无效')
    return { x, y, conf, text: words.join('\t') }
  })
}

async function requireWindowShot(signal) {
  if (!(await engineFeatures(signal)).has('window-shot')) throw new Error('ENGINE_OUTDATED：窗口截图需要 window-shot')
}

/** settleMs 只发给认识它的引擎（verify-v1）；旧引擎不认这个字段 */
const settleFor = (features, ms) => (features.has('verify-v1') ? { settleMs: ms } : {})

async function requireService(signal) {
  const bin = cuBin()
  await checkEngine(bin, signal)
  if (!(await engineFeatures(signal)).has('serve-v3')) throw new Error('ENGINE_OUTDATED：请更新插件或重新运行 ./install.sh 以启用 serve-v3')
  return { bin, key: engineKey(bin) }
}

// 「x,y w×h」：副屏在主屏左边 / 上边时 x、y 是负数
const RECT_RE = /(-?\d+),(-?\d+) (\d+)×(\d+)/

/** dsh-cu shot 输出的第二行「rect\tx,y w×h」：截图覆盖的屏幕范围（点） */
function parseRect(raw) {
  const m = RECT_RE.exec(raw.split('\n').find((l) => l.startsWith('rect\t')) || '')
  return m ? { x: Number(m[1]), y: Number(m[2]), width: Number(m[3]), height: Number(m[4]) } : null
}

/** 告诉模型图上坐标怎么换成点击坐标。图按「点」出，k = 被 maxWidth 缩小的倍数 */
function mapping(rect, k = 1) {
  if (k === 1 && rect.x === 0 && rect.y === 0) return '图上坐标就是屏幕坐标，可以直接给 desktop_click。'
  const f = (o, v) => (k === 1 ? `${o} + ${v}` : `${o} + ${v}×${Number(k.toFixed(3))}`)
  return `图上 (u, v) 对应屏幕坐标 (${f(rect.x, 'u')}, ${f(rect.y, 'v')})，换算好再给 desktop_click。`
}

/** 截图临时文件放这里：用户自己的临时目录下新建的 0700 子目录（别的账号读不到），用完整个删掉 */
const privateDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cu-'))
const removeDir = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }

// A private, bounded disk cache keeps fallback paths usable across host restarts.
const imageTTL = 15 * 60_000
const imageCacheSize = 12
const cacheName = /^[a-f0-9-]{36}-(\d+)\.png$/
const imageCacheDir = () => path.join(os.tmpdir(), 'dsh-cu-images-' + process.getuid())
let imageExpiry
function pruneImages(dir, newest) {
  const now = Date.now()
  const files = fs.readdirSync(dir).flatMap(name => {
    const match = cacheName.exec(name)
    if (!match) return []
    const file = path.join(dir, name)
    const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
    if (!st?.isFile() || String(st.ino) !== match[1]) return []
    return [{ file, used: Number(st.atimeMs > st.mtimeMs ? st.atimeMs : st.mtimeMs) }]
  }).sort((a, b) => Number(b.file === newest) - Number(a.file === newest) || b.used - a.used)
  for (const [i, item] of files.entries()) {
    if (i >= imageCacheSize || now - item.used >= imageTTL) fs.rmSync(item.file, { force: true })
  }
  clearTimeout(imageExpiry)
  const kept = files.slice(0, imageCacheSize).filter(item => now - item.used < imageTTL)
  if (kept.length) {
    const next = Math.min(...kept.map(item => item.used + imageTTL))
    imageExpiry = setTimeout(() => { try { pruneImages(dir) } catch {} }, Math.max(1, next - now)).unref()
  }
}

function retainImage(file) {
  const dir = imageCacheDir()
  fs.mkdirSync(dir, { mode: 0o700, recursive: true })
  const st = fs.lstatSync(dir)
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) throw new Error('图片缓存目录权限异常')
  const dest = path.join(dir, randomUUID() + '-' + fs.statSync(file, { bigint: true }).ino + '.png')
  fs.utimesSync(file, new Date(), new Date())
  fs.renameSync(file, dest)
  pruneImages(dir, dest)
  return dest
}

/** 正整数参数（插件手搓的 defineTool 不做入参校验，这里自己把关）；没给回 undefined */
function positiveInt(value, name) {
  if (value === undefined || value === null) return undefined
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} 要是正整数，收到的是 ${JSON.stringify(value)}`)
  return n
}

function parseWindows(raw) {
  return raw.split('\n').filter(Boolean).map((line) => {
    const [pid, wid, app, title, bounds] = line.split('\t')
    const m = RECT_RE.exec(bounds || '')
    return {
      pid: Number(pid), windowId: Number(wid), app, title,
      x: m ? Number(m[1]) : 0, y: m ? Number(m[2]) : 0,
      width: m ? Number(m[3]) : 0, height: m ? Number(m[4]) : 0,
    }
  })
}

const q = (t) => `「${String(t || '').slice(0, 40)}」`

/**
 * 动作前后两份窗口清单 → 一句话说这一下让窗口变了什么（新开、不见、标题变了、别的应用弹出窗口）。
 * 只看窗口，不看窗口里的内容；内容要看就用 desktop_observe。
 */
export function windowChanges(before, after, pid) {
  const old = new Map(before.map((w) => [w.windowId, w]))
  const now = new Map(after.map((w) => [w.windowId, w]))
  const name = (w) => (w.title ? q(w.title) : `（${w.app}）`)
  // 没标题的小条（Chrome 左下角的网址条、提示气泡）一闪就没，不算窗口变化
  const blip = (w) => !w.title && w.height > 0 && w.height < 60
  const out = []
  for (const w of after) {
    const o = old.get(w.windowId)
    if (!o && blip(w)) continue
    if (!o) out.push(w.pid === pid ? `新开了窗口${name(w)}` : `${w.app} 弹出了窗口${name(w)}`)
    else if (o.title !== w.title && w.pid === pid) out.push(`标题${q(o.title)}→${q(w.title)}`)
  }
  for (const w of before) if (w.pid === pid && !now.has(w.windowId) && !blip(w)) out.push(`窗口${name(w)}不见了（关了或最小化）`)
  if (!out.length) return '之后：窗口没变化'
  return `之后：${out.slice(0, 5).join('；')}${out.length > 5 ? ` 等 ${out.length} 处` : ''}`
}

export function apply(ctx, config) {
  trace('apply 被调用')
  if (process.platform === 'darwin' && fs.existsSync(imageCacheDir())) {
    try { pruneImages(imageCacheDir()) } catch {}
  }

  const client = engineClient(requireService)
  ctx.effect?.(() => () => client.close(), 'dsh-mac-computer-use: engine')
  const snapWindows = signal => run(['winlist'], 5000, signal).then(parseWindows, () => { signal?.throwIfAborted(); return null })
  /** 做一个动作，顺带回报窗口变化：模型不用每次再截图确认「点上没有、弹没弹窗」 */
  async function report(pid, signal, act) {
    const before = await snapWindows(signal)
    const text = await act()
    if (!before) return text
    await sleep(100) // 等界面反应过来
    const after = await snapWindows(signal)
    return after ? `${text}\n${windowChanges(before, after, Number(pid))}` : text
  }

  const pidParam = { type: 'integer', required: true }
  const windowParam = { type: 'integer', description: 'desktop_windows 返回的窗口号' }
  const refParams = {
    pid: pidParam, windowId: windowParam, ref: { type: 'string', description: '观察结果中的 rN 或 oN' },
    index: { type: 'integer', description: '显式完整观察的行号，从 1 开始。可用 snapshotId 指定快照，省略时使用最近一次完整观察' },
    snapshotId: { type: 'string' }, observe: { type: 'string', enum: ['diff','full','none'] },
  }
  async function routed(args, argv, signal) {
    if (args.windowId != null || ['type', 'key', 'drag'].includes(argv[0])) {
      await requireService(signal)
    }
    if (args.windowId != null) {
      argv.push('--window', String(positiveInt(args.windowId, 'windowId')))
    }
    return run(argv, 30000, signal)
  }
  async function targetWindow(args, signal) {
    const pid = positiveInt(args.pid, 'pid'), id = positiveInt(args.windowId, 'windowId')
    const wins = parseWindows(await run(['winlist'], 30000, signal))
    const w = wins.find(w => (!pid || w.pid === pid) && (!id || w.windowId === id))
    if (!w) throw new Error('目标没有可见窗口或 windowId 不属于该进程')
    return w
  }
  // Limit attachment bytes and bursts even if individual images are small.
  const recentImages = []
  async function attachment(file, text, temporary = true) {
    const bytes = fs.statSync(file).size, now = Date.now()
    while (recentImages.length && now - recentImages[0].time > 60000) recentImages.shift()
    if (bytes <= 4 * 1024 * 1024 && recentImages.length < 6 && recentImages.reduce((n, i) => n + i.bytes, bytes) <= 8 * 1024 * 1024) {
      const ticket = { time: now, bytes }
      recentImages.push(ticket)
      try {
        const [ref] = await ctx.get?.('attachments')?.saveImages([{ data: fs.readFileSync(file), mediaType: 'image/png', name: path.basename(file) }]) || []
        if (ref) return { text, attachment: ref }
      } catch { /* Private file fallback. */ }
      const idx = recentImages.indexOf(ticket)
      if (idx >= 0) recentImages.splice(idx, 1)
    }
    return { text: text + '\n图片已保存到 ' + (temporary ? retainImage(file) : file) }
  }
  async function act(args, exec) {
    if (args.ref != null && args.index != null) throw new Error('请选择 ref 或 index')
    exec?.signal?.throwIfAborted()
    if (cursorOn()) ensureCursor().catch(() => {})
    if (args.index != null) positiveInt(args.index, 'index')
    const verify = (await engineFeatures(exec?.signal)).has('verify-v1')
    const r = await client.request({ ...args, op: 'act', noCursor: !cursorOn(), ...(verify ? { settleMs: 300 } : {}) }, exec)
    return pickActionResult(r)
  }
  /** ⇧⌘⌫ 只在发给 Finder 时拦（清倒废纸篓）；仅命中候选时才查一次进程表，平时零开销 */
  async function guardFinderTrash(steps, signal) {
    const hits = steps.filter(isFinderTrashCandidate)
    if (!hits.length) return
    const finder = new Set((await run(['apps'], 5000, signal)).split('\n').map((line) => line.split('\t'))
      .filter(([, , bundleId]) => (bundleId || '').trim() === 'com.apple.finder')
      .map(([pid]) => Number(String(pid).replace(/^\*/, '').trim())))
    if (hits.some((s) => finder.has(Number(s.pid)))) throw shortcutBlockedError(FINDER_TRASH_BLOCKED)
  }
  const optionalWindow = (args) => (args.windowId != null ? { windowId: args.windowId } : {})
  function inputTarget(args) {
    if (positiveInt(args.pid, 'pid') === undefined) throw new Error('pid 要是正整数，收到的是 undefined')
    positiveInt(args.windowId, 'windowId')
  }
  const tools = [
    defineTool({
      name: 'desktop_windows',
      description:
        '列出当前屏幕上所有可见窗口，含 pid、窗口 id、应用名、标题和**屏幕坐标**（左上角 x,y 和宽高）。' +
        '桌面操作前先用它拿到目标和坐标。仅开启辅助功能时也可读取应用提供的窗口标题。',
      parameters: {
        filter: { type: 'string', description: '可选：按应用名或标题过滤（不区分大小写）' },
        includeHidden: { type: 'boolean', description: '设为 true 同时列出最小化或隐藏的窗口，并统计其他桌面空间的窗口数' },
      },
      output: textOutput,
      presentCall: present('Desktop windows'),
      async execute(args, exec) {
        const f = (args.filter || '').toLowerCase()
        const matches = (w) => !f || String(w.app ?? '').toLowerCase().includes(f) || String(w.title ?? '').toLowerCase().includes(f)
        const label = (w) => `pid=${w.pid} win=${w.windowId} ${w.app ?? ''}${w.title ? ` «${String(w.title).slice(0, 40)}»` : ''}`
        const line = (w) => `${label(w)} @(${w.x},${w.y}) ${w.width}×${w.height}`
        if (args.includeHidden !== true) {
          const list = parseWindows(await run(['winlist'], 30000, exec?.signal)).filter(matches)
          if (!list.length) return { text: '(没有匹配的窗口)' }
          return { text: list.map(line).join('\n') }
        }
        await requireFeature('winstate-v1', exec?.signal)
        const r = await client.request({ op: 'winlist', includeHidden: true }, exec)
        const round = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n)) : 0)
        const visible = (Array.isArray(r.windows) ? r.windows : []).filter(matches)
          .map((w) => ({ ...w, x: round(w.x), y: round(w.y), width: round(w.width), height: round(w.height) }))
        const hidden = (Array.isArray(r.hiddenWindows) ? r.hiddenWindows : []).filter(matches)
        const otherSpaces = Number.isInteger(r.otherSpaceCount) && r.otherSpaceCount > 0 ? r.otherSpaceCount : 0
        if (!visible.length && !hidden.length && !otherSpaces) return { text: '(没有匹配的窗口)' }
        const lines = visible.length ? visible.map(line) : ['(没有可见的匹配窗口)']
        if (hidden.length) {
          const state = (w) => (typeof w.state === 'string' && w.state ? w.state : w.minimized ? 'minimized' : 'hidden')
          lines.push('不可见窗口（只读，最小化/隐藏无法直接操作）：', ...hidden.map((w) => `${label(w)} [${state(w)}]`))
        }
        if (otherSpaces) lines.push(`另有 ${otherSpaces} 个窗口在其他桌面空间（不可直接操作）`)
        return { text: lines.join('\n') }
      },
    }),

    defineTool({
      name: 'desktop_status',
      description: '查询锁屏、辅助功能及可选的屏幕录制权限。只查询，不弹授权框。',
      parameters: {}, output: textOutput, presentCall: present('Desktop status'),
      async execute(_args, exec) {
        const s = await client.request({ op: 'status' }, exec)
        const next = s.sessionState === 'locked' ? '请先解锁 Mac。' : s.accessibility !== true
          ? '请在系统设置中允许 DeepSeek Harness 使用辅助功能。' : '可用 desktop_windows 和 desktop_observe。'
        return { text: JSON.stringify({ engineProtocol: s.engineProtocol, caps: s.caps, sessionState: s.sessionState,
          accessibility: s.accessibility, screenRecording: s.screenRecording }) + '\n' + next + ' 屏幕录制可选，仅截图和 OCR 需要；授权后请重启 DSH。' }
      },
    }),
    defineTool({
      name: 'desktop_observe',
      description: '默认先列控件，再列独立只读文本。readonly=true 的 ref 可等待，不能点击或填写。仅 marks 附带蓝框标注图。可指定窗口、焦点或菜单。窗口中可交互控件少于三个且已授权录屏时，自动用 OCR 补充文字。',
      parameters: {
        pid: pidParam, windowId: windowParam, scope: { type: 'string', enum: ['window','focused','menu'] },
        mode: { type: 'string', enum: ['ax','marks'] }, query: { type: 'string' },
        captions: { type: 'boolean', description: '省略=控件优先+预算内独立只读文本；true=全部静态文本；false=仅控件' },
        diff: { description: 'true 与上次比较，或提供 snapshotId', oneOf: [{ type: 'boolean' }, { type: 'string' }] },
        limit: { type: 'integer', description: '默认 60，最多 200' }, maxChars: { type: 'integer', description: '默认 4000，最多 16000' },
        rootRef: { type: 'string', description: '截断观察列出的容器 ref（如 r12），从该容器内部局部下钻' },
        snapshotId: { type: 'string', description: '与 rootRef 配合使用的快照 ID' },
      },
      output: { ...imageOutput, render: (args, r) => args.mode === 'marks' ? imageOutput.render(args, r) : textOutput.render(args, r) },
      presentCall: present('Desktop observe'),
      async execute(args, exec) {
        const { pid, windowId, scope, query, diff, mode = 'ax', rootRef, snapshotId } = args
        checkObserve(args)
        const request = { op: 'observe', pid, windowId, scope, query, mode, since: diff === true ? 'latest' : diff || undefined,
          limit: positiveInt(args.limit, 'limit'), maxChars: positiveInt(args.maxChars, 'maxChars'), noCursor: !cursorOn(),
          ...(rootRef !== undefined ? { rootRef, ...(snapshotId !== undefined ? { snapshotId } : {}) } : {}) }
        // 旧引擎不认 rootRef，会整窗观察冒充下钻结果：缺 drill-v1 直接拒绝，零请求下发
        if (rootRef !== undefined) await requireFeature('drill-v1', exec?.signal)
        const q = args.captions === undefined ? request :
          observeRequest({ ...request, captions: args.captions }, await engineFeatures(exec?.signal))
        if (mode !== 'marks') return { text: (await client.request(q, exec)).text }
        const dir = privateDir(), out = path.join(dir, 'marks.png')
        try {
          const { text } = await client.request({ ...q, out }, exec)
          return await attachment(out, text)
        } finally { removeDir(dir) }
      },
    }),
    defineTool({
      name: 'desktop_click',
      description: '用 ref 复核并操作控件，默认 press 并回读差异。也支持 OCR 文字或屏幕坐标。',
      parameters: { ...refParams, action: { type: 'string', enum: ['press','focus','showMenu','increment','decrement'] },
        text: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' },
        global: { type: 'boolean', description: '仅坐标点击可显式移动真实鼠标' } },
      output: actionOutput, presentCall: present('Desktop click'),
      async execute(args, exec) {
        if (args.ref != null || args.index != null) return act(args, exec)
        if (args.text) {
          const w = await targetWindow(args, exec?.signal)
          const hits = await findText(args.text, w.pid, w.windowId, 2, exec?.signal)
          if (hits.length !== 1) throw new Error('文字匹配多个位置，请用 desktop_find_text 确定坐标')
          return act({ ...args, windowId: w.windowId, x: hits[0].x, y: hits[0].y }, exec)
        }
        if (!Number.isFinite(args.x) || !Number.isFinite(args.y)) throw new Error('要么给 text，要么给 x 和 y，或使用 ref')
        return act(args, exec)
      },
    }),
    defineTool({
      name: 'desktop_fill',
      description: '用 ref 填写输入框并回读结果。value 替换原值，clear=true 单独使用时清空。',
      parameters: { ...refParams, value: { type: 'string' }, clear: { type: 'boolean' } },
      output: actionOutput, presentCall: () => ({ card: 'generic', title: 'Desktop fill', kind: 'other' }),
      async execute(args, exec) {
        if (!args.ref && args.index == null) throw new Error('需要 ref 或 index')
        const value = args.value ?? (args.clear === true ? '' : undefined)
        if (typeof value !== 'string') throw new Error('需要 value 或 clear=true')
        return act({ ...args, action: 'setValue', value }, exec)
      },
    }),
    defineTool({
      name: 'desktop_menu',
      description: '在后台执行应用菜单。提供完整路径，如 文件>存储为… 或 ["File","Save As..."]。',
      parameters: { pid: pidParam, windowId: windowParam, path: { required: true, oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        allowSystemShortcut: { type: 'boolean', description: '设为 true 才允许触发系统级快捷键或 Apple 菜单' } },
      output: actionOutput, presentCall: present('Desktop menu'),
      // pid / windowId / path / allowSystemShortcut 与批内 menu 步骤同一套校验；Apple 菜单护栏在其中（Unicode 空白规范化）
      strict: 'menu',
      async execute(args, exec) {
        const { pid, windowId, path } = args
        exec?.signal?.throwIfAborted()
        const features = await engineFeatures(exec?.signal)
        return pickActionResult(await client.request({ op: 'menu', pid, windowId, path,
          ...(args.allowSystemShortcut === true ? { allowSystemShortcut: true } : {}), ...settleFor(features, 300) }, exec))
      },
    }),
    defineTool({
      name: 'desktop_find_text',
      description: '用本机 OCR 查找文字，返回匹配位置和置信度。可指定窗口及候选数量。',
      parameters: { text: { type: 'string', required: true }, pid: { type: 'integer' }, windowId: windowParam, limit: { type: 'integer' } },
      output: textOutput, presentCall: present('Desktop find text'),
      async execute(args, exec) {
        const hits = await findText(args.text, args.pid, args.windowId, Math.min(200, positiveInt(args.limit, 'limit') || 20), exec?.signal)
        return { text: hits.map(h => '「' + h.text + '」@ (' + Math.round(h.x) + ', ' + Math.round(h.y) + ')  置信度 ' + h.conf).join('\n') }
      },
    }),
    defineTool({
      name: 'desktop_screenshot',
      description: '需要查看图像时截取指定窗口或主显示器。可指定 PNG 保存路径。',
      parameters: { pid: { type: 'integer' }, windowId: windowParam, maxWidth: { type: 'integer' }, output: { type: 'string' } },
      output: imageOutput, presentCall: present('Desktop screenshot'),
      async execute(args, exec) {
        const signal = exec?.signal
        const maxWidth = positiveInt(args.maxWidth, 'maxWidth')
        signal?.throwIfAborted()
        const dir = privateDir(), file = path.join(dir, 'shot.png')
        try {
          const a = ['shot']
          let target = '主显示器'
          if (args.pid != null || args.windowId != null) {
            if (args.windowId != null) await requireService(signal)
            else await requireWindowShot(signal)
            const w = await targetWindow(args, signal)
            target = w.app + ' «' + w.title + '»'
            if (args.windowId != null) a.push('--window', String(w.windowId))
            else a.push('--pid', String(w.pid))
          }
          const rect = parseRect(await run([...a, '--out', file], 60000, signal))
          if (!rect) throw new Error('引擎未返回截图范围')
          let scale = 1
          if (maxWidth && maxWidth < rect.width) {
            execFileSync('/usr/bin/sips', ['--resampleWidth', String(maxWidth), file, '--out', file], { stdio: 'ignore' })
            scale = rect.width / maxWidth
          }
          let dest = file
          if (args.output) {
            dest = path.resolve(args.output)
            // Replacing a managed file gives it a new inode and transfers ownership to the caller.
            if (path.dirname(dest) === imageCacheDir() && cacheName.test(path.basename(dest))) fs.renameSync(file, dest)
            else fs.copyFileSync(file, dest)
          }
          const note = '截图（' + target + ' @(' + rect.x + ',' + rect.y + ') ' + rect.width + '×' + rect.height + '）\n' +
            mapping(rect, scale) + (args.output ? '\n' + dest : '')
          return await attachment(dest, note, !args.output)
        } finally { removeDir(dir) }
      },
    }),

    defineTool({
      name: 'desktop_type',
      description: '往目标进程输入文字（支持中文）。输入前通常要先用 desktop_click 点一下输入框。指定的 windowId 须为该应用当前主窗。',
      parameters: {
        windowId: windowParam,
        pid: { type: 'integer', required: true, description: '目标进程 pid' },
        text: { type: 'string', required: true, description: '要输入的文字' },
      },
      output: actionOutput,
      presentCall: present('Desktop type'),
      async execute(args, exec) {
        const signal = exec?.signal
        signal?.throwIfAborted()
        inputTarget(args)
        cursorSay('label 输入文字')
        const features = await engineFeatures(signal)
        if (features.has('input-v1')) {
          return pickActionResult(await client.request({ op: 'input', kind: 'type', pid: args.pid, ...optionalWindow(args),
            text: args.text, ...settleFor(features, 300), noCursor: !cursorOn() }, exec))
        }
        return { text: await report(args.pid, signal, () => routed(args, ['type', String(args.pid), args.text], signal)) }
      },
    }),

    defineTool({
      name: 'desktop_apps',
      description: '列出正在运行的应用（pid + 名字 + bundleId，* = 当前前台）。想操作某个应用先用它拿 pid。',
      parameters: {},
      output: textOutput,
      presentCall: present('Desktop apps'),
      async execute(_args, exec) {
        const out = await run(['apps'], 30000, exec?.signal)
        const list = out.split('\n').filter(Boolean)
        return { text: list.length ? list.join('\n') : '(没有运行中的应用)' }
      },
    }),

    defineTool({
      name: 'desktop_launch',
      description: '在**后台**启动一个应用（不会抢前台、不打断用户）。参数可以是应用名（如 "TextEdit"、"计算器"）或 bundleId（如 "com.apple.TextEdit"）。',
      parameters: {
        target: { type: 'string', required: true, description: '应用名或 bundleId' },
      },
      output: textOutput,
      presentCall: present('Desktop launch'),
      async execute(args, exec) {
        const signal = exec?.signal
        signal?.throwIfAborted()
        return { text: await run(['launch', args.target], 30000, signal) }
      },
    }),

    defineTool({
      name: 'desktop_scroll',
      description: '在目标窗口的 (x, y) 处滚动，单位是「行」（一般 3~10）。dy 为正向下滚、为负向上滚；dx 为正向右、为负向左（默认 0）。',
      parameters: {
        windowId: windowParam,
        pid: { type: 'integer', required: true, description: '目标进程 pid' },
        x: { type: 'integer', required: true, description: '滚轮所在屏幕坐标 X' },
        y: { type: 'integer', required: true, description: '滚轮所在屏幕坐标 Y' },
        dy: { type: 'integer', required: true, description: '纵向滚几行（正=向下，负=向上）' },
        dx: { type: 'integer', description: '横向滚几行（正=向右，负=向左），默认 0' },
      },
      output: actionOutput,
      presentCall: present('Desktop scroll'),
      async execute(args, exec) {
        const signal = exec?.signal
        signal?.throwIfAborted()
        inputTarget(args)
        await ensureCursor()
        signal?.throwIfAborted()
        cursorSay(`label ${args.dy < 0 ? '向上滚动' : '向下滚动'}`)
        const features = await engineFeatures(signal)
        if (features.has('input-v1')) {
          return pickActionResult(await client.request({ op: 'input', kind: 'scroll', pid: args.pid, ...optionalWindow(args),
            x: args.x, y: args.y, dy: args.dy, dx: args.dx ?? 0, ...settleFor(features, 300), noCursor: !cursorOn() }, exec))
        }
        // scroll-lines：单位是行、正=向下。旧引擎不认这个名字会直接报错，不会按像素反着滚
        const a = ['scroll-lines', String(args.pid), String(args.x), String(args.y), String(args.dy)]
        if (args.dx) a.push(String(args.dx))
        if (!cursorOn()) a.push('--no-cursor')
        return { text: await routed(args, a, signal) }
      },
    }),

    defineTool({
      name: 'desktop_drag',
      description: '从 (x1,y1) 拖到 (x2,y2)。用于拖文件、拖滑块、选中文本。',
      parameters: {
        windowId: windowParam,
        pid: { type: 'integer', required: true, description: '目标进程 pid' },
        x1: { type: 'integer', required: true, description: '起点 X' },
        y1: { type: 'integer', required: true, description: '起点 Y' },
        x2: { type: 'integer', required: true, description: '终点 X' },
        y2: { type: 'integer', required: true, description: '终点 Y' },
      },
      output: textOutput,
      presentCall: present('Desktop drag'),
      async execute(args, exec) {
        const signal = exec?.signal
        signal?.throwIfAborted()
        await ensureCursor()
        signal?.throwIfAborted()
        cursorSay('label 拖拽')
        const a = ['drag', String(args.pid), String(args.x1), String(args.y1), String(args.x2), String(args.y2)]
        if (!cursorOn()) a.push('--no-cursor')
        return { text: await report(args.pid, signal, () => routed(args, a, signal)) }
      },
    }),

    defineTool({
      name: 'desktop_key',
      description:
        '给目标进程发按键。指定的 windowId 须为该应用当前主窗。keycode 用 macOS 虚拟键码（回车 36、Tab 48、Esc 53、空格 49、' +
        '方向键 123-126、删除 51）。可加修饰键：cmd / shift / alt / ctrl，例如 cmd+shift 就是 ["cmd","shift"]。' +
        '目标在后台时，带 cmd 的全选 / 复制 / 粘贴这类系统快捷键多半不生效。',
      parameters: {
        windowId: windowParam,
        pid: { type: 'integer', required: true, description: '目标进程 pid' },
        keycode: { type: 'integer', required: true, description: 'macOS 虚拟键码，例如回车 36' },
        flags: { type: 'array', items: { type: 'string' }, description: '修饰键：cmd / shift / alt / ctrl' },
        allowSystemShortcut: { type: 'boolean', description: '设为 true 才允许触发系统级快捷键或 Apple 菜单' },
      },
      output: actionOutput,
      presentCall: present('Desktop key'),
      // 与批内 key 步骤同一套严格校验：pid/windowId/keycode 范围、修饰键白名单、allowSystemShortcut 必须是布尔，
      // 以及静态护栏；全部先于查 Finder、查特性和引擎调用。混入非法修饰键（如 ['cmd','BAD']）不再能绕过 ⌘H 等护栏
      strict: 'key',
      async execute(args, exec) {
        const signal = exec?.signal
        signal?.throwIfAborted()
        await guardFinderTrash([args], signal)
        const features = await engineFeatures(signal)
        if (features.has('input-v1')) {
          return pickActionResult(await client.request({ op: 'input', kind: 'key', pid: args.pid, ...optionalWindow(args),
            keycode: args.keycode, ...(args.flags ? { flags: args.flags } : {}),
            ...(args.allowSystemShortcut === true ? { allowSystemShortcut: true } : {}), ...settleFor(features, 300), noCursor: !cursorOn() }, exec))
        }
        // 旧引擎不认 --allow-system-shortcut，降级路径只传原参数；护栏已在上面跑过
        const a = ['key', String(args.pid), String(args.keycode), ...(args.flags || [])]
        return { text: await report(args.pid, signal, () => routed(args, a, signal)) }
      },
    }),
  ]

  async function requireFeature(name, signal) {
    signal?.throwIfAborted()
    if (!(await engineFeatures(signal)).has(name)) throw new Error('ENGINE_OUTDATED：请更新引擎以启用 ' + name)
  }

  const waitTool = defineTool({
    name:'desktop_wait', description:'等待窗口内 AX 文字、窗口标题、新窗口或引用状态。选一项条件。gone 可等待文字、标题或状态消失。',
    parameters:waitParams, output:{
      ...textOutput, schema:{...textOutput.schema, properties:{...textOutput.schema.properties,
        matched:{type:'boolean'}, elapsedMs:{type:'integer'}, via:{type:'string', enum:['immediate','axObserver','poll']},
        windowId:{type:'integer'}, title:{type:'string'}, snapshotId:{type:'string'}}, required:['matched','elapsedMs','via','text']},
    }, presentCall:() => ({card:'generic',title:'Desktop wait',kind:'other'}),
    async execute(args, exec) {
      validate(args, waitTool.parameters, 'wait')
      await requireFeature('wait-v1', exec?.signal)
      const {ok, id, refs, ...result} = await client.request({...args, op:'wait'}, exec)
      return result
    },
  })
  tools.push(waitTool)
  const batchTool = defineTool({
    name:'desktop_batch', description:'依次执行 1–12 个桌面步骤。全部参数先校验，遇错误或意外新窗即停止。默认返回一次批前到批后的差异。',
    parameters:batchParams(tools), presentCall:() => ({card:'generic',title:'Desktop batch',kind:'other'}),
    output:{
      schema:{...textOutput.schema,properties:{...textOutput.schema.properties, attachments:{type:'array',items:imageOutput.schema.properties.attachment}}},
      render:(_args,r) => [{type:'text',text:r.text}, ...(r.attachments ?? []).map(attachment => ({type:'image',attachment}))],
    },
    async execute(args, exec) {
      // 整批预校验：静态护栏（validate 内）、Finder ⇧⌘⌫、下钻特性，任何一项不过都零动作发出
      validate(args, batchTool.parameters, 'batch')
      const signal = exec?.signal
      await guardFinderTrash(args.steps.filter(s => s.op === 'key').map(s => ({...s, pid:s.pid ?? args.pid})), signal)
      if (args.steps.some(s => s.op === 'observe' && s.rootRef !== undefined)) await requireFeature('drill-v1', signal)
      await requireFeature('batch-v1', signal)
      const features = await engineFeatures(signal)
      const steps = args.steps.map(s => s.op === 'observe' ? observeRequest(s, features) : s)
      const input = features.has('input-v1'), verify = features.has('verify-v1')
      const settle = verify ? {settleMs:150} : {}
      return client.exclusive(exec, (request, live, connectionSignal) => {
        const actionSignal = signal ? AbortSignal.any([signal, connectionSignal]) : connectionSignal
        return runBatch({...args, steps}, request, async (s, send) => {
          live()
          const {op, pid, windowId} = s
          if (op === 'wait') return send(s)
          if (op === 'observe') {
            const q = {...s,since:s.diff === true ? 'latest' : s.diff || undefined}
            if (s.mode !== 'marks') return send(q)
            const dir = privateDir(), out = path.join(dir, 'marks.png')
            try {
              const r = await send({...q,out})
              return {...r,...await attachment(out,r.text)}
            } finally { removeDir(dir) }
          }
          const observe = s.observe ?? 'none'
          const sendAction = async payload => {
            const postAt = Date.now()
            const r = await send(payload)
            return typeof r?.settledMs === 'number' ? r : { ...r, _postMs: Date.now() - postAt }
          }
          if (op === 'menu') return sendAction({...s,observe,...settle})
          if (op === 'click' || op === 'fill') {
            if (op === 'click' && s.text) {
              const hits = await findText(s.text, pid, windowId, 2, actionSignal)
              if (hits.length !== 1) throw new Error('文字位置不唯一')
              s = {...s,x:hits[0].x,y:hits[0].y}
            }
            live()
            if (cursorOn()) ensureCursor().catch(() => {})
            return sendAction({...s,op:'act',observe,noCursor:!cursorOn(),...settle,
              ...(op === 'fill' ? {action:'setValue',value:s.value ?? ''} : {})})
          }
          if (!windowId) throw new Error('WINDOW_MISMATCH：目标没有可见窗口')
          if (input) {
            if (op === 'scroll') { await ensureCursor().catch(() => {}); live() }
            // observe:'none'：批内不做逐步回读（尾随观察统一做），否则 ⌘W 关掉当前窗后回读失败会误停跨窗后续步骤
            return sendAction({...s,op:'input',kind:op,observe:'none',...(op === 'scroll' ? {dx:s.dx ?? 0} : {}),...settle,noCursor:!cursorOn()})
          }
          const argv = op === 'type' ? ['type',String(pid),s.text] :
            op === 'key' ? ['key',String(pid),String(s.keycode),...(s.flags ?? [])] :
            ['scroll-lines',String(pid),String(s.x),String(s.y),String(s.dy),String(s.dx ?? 0),...(!cursorOn() ? ['--no-cursor'] : [])]
          return {text:await routed(s, argv, actionSignal)}
        }, actionSignal)
      })
    },
  })
  tools.push(batchTool)

  // 不是 macOS 就不给模型这些工具（用不了）；设置页照样挂，卡片会写「只支持 macOS」
  if (process.platform !== 'darwin') {
    trace(`不是 macOS（${process.platform}），不注册桌面工具`)
  } else {
    for (const tool of tools) {
      try { ctx.tools.register(tool) } catch (e) { trace(`注册 ${tool.name} 失败: ${e && e.message}`); throw e }
    }
    trace(`已注册 ${tools.length} 个工具: ${tools.map((t) => t.name).join(', ')}`)
  }

  // DSH 设置页的数据路由。挂不上也只是设置页没数据，绝不能连累工具注册
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (sub) => {
        if (!sub || typeof sub.effect !== 'function' || !sub.webServer) return
        const getConnection = () => {
          for (const target of [ctx, sub]) {
            if (typeof target?.get !== 'function') continue
            try {
              const conn = target.get('connection')
              if (conn != null) return conn
            } catch {}
          }
          return null
        }
        sub.effect(() => sub.webServer.register({
          kind: 'exact', path: PANEL_ROUTE, auth: 'required',
          handler: panelHandler({ origin: () => sub.webServer.getOrigin(), connection: getConnection, trace }),
        }), 'dsh-mac-computer-use: settings panel route')
        trace(`设置页路由已挂上 ${PANEL_ROUTE}`)
      })
    }
  } catch (e) { trace(`设置页路由没挂上（忽略）: ${e && e.message}`) }
}

trace('模块已加载')
