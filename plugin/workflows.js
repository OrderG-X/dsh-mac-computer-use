// Steps use the single tools' published schemas. Validate the entire plan before engine access.
const modes = ['diff', 'full', 'none']
const target = { pid: { type: 'integer', required: true }, windowId: { type: 'integer' } }
const state = Object.fromEntries(['checked','enabled','focused','expanded','selected'].map(k => [k, {type:'boolean'}]))
state.value = { oneOf: ['string','number','boolean'].map(type => ({ type })) }
export const waitParams = {
  ...target, query: {type:'string'}, text: {type:'string'}, windowTitle: {type:'string'},
  newWindow: {type:'boolean'}, ref: {type:'string'}, snapshotId: {type:'string'},
  state: {type:'object', properties:state, additionalProperties:false, description:'至少提供一项期望状态'},
  timeoutMs: {type:'integer', description:'超时毫秒数（0–60000）'}, gone: {type:'boolean'},
}

const ops = ['click','fill','type','key','menu','scroll','wait','observe']
export function batchParams(tools) {
  const oneOf = ops.map(op => {
    const {properties, required} = tools.find(t => t.name === 'desktop_' + op).parameters
    return {type:'object', properties:{op:{type:'string', enum:[op]}, ...properties}, additionalProperties:false,
      required:['op', ...(required || []).filter(k => k !== 'pid')]}
  })
  return {...target, steps:{type:'array', required:true, items:{oneOf}, description:'1–12 个顺序步骤'}, observe:{enum:modes,type:'string'}}
}

function conforms(v, s) {
  if (s.oneOf) return s.oneOf.some(alt => conforms(v, alt))
  if (s.enum && !s.enum.includes(v)) return false
  switch (s.type) {
    case 'object': return v != null && typeof v === 'object' && !Array.isArray(v) &&
      (s.required || []).every(k => Object.hasOwn(v,k)) &&
      Object.entries(v).every(([k,x]) => Object.hasOwn(s.properties,k) && conforms(x,s.properties[k]))
    case 'array': return Array.isArray(v) && v.every(x => conforms(x,s.items))
    case 'integer': return Number.isSafeInteger(v)
    case 'number': return Number.isFinite(v)
    default: return !s.type || typeof v === s.type
  }
}

function valid(ok, field) {
  if (!ok) throw Object.assign(new Error('INVALID_REQUEST：请检查 ' + field), { code: 'INVALID_REQUEST' })
}
const nonblank = x => typeof x === 'string' && x.trim().length > 0
const count = (s, keys) => keys.filter(k => Object.hasOwn(s,k)).length

// ── 系统级快捷键护栏：默认拦截退出、强制退出、隐藏应用和 Apple 菜单，显式 allowSystemShortcut=true 才放行 ──
const BLOCKED = 'SYSTEM_SHORTCUT_BLOCKED：'
const OPT_IN = '，如需执行请显式传入 allowSystemShortcut=true'
const flagSet = s => new Set(Array.isArray(s.flags) ? s.flags : typeof s.flags === 'string' ? [s.flags] : [])
export const FINDER_TRASH_BLOCKED = BLOCKED + '默认拦截 Finder 清倒废纸篓（⇧⌘⌫）' + OPT_IN
/** 所有 Node 侧护栏统一抛这个：调用方可按 err.code 区分护栏拦截与参数错误 */
export const shortcutBlockedError = message => Object.assign(new Error(message), { code: 'SYSTEM_SHORTCUT_BLOCKED' })
// Apple 菜单在 AX 里标题是 Apple，个别系统为空或苹果标志字符（U+F8FF）。
// 先删掉一切 Unicode 空白与格式字符（含全角空格、不换行空格、U+0085 下一行、零宽字符、BOM、换行），防止绕过
const APPLE_MENU = ['apple', '', '\uf8ff']
export const isAppleMenuTitle = first => typeof first === 'string' &&
  APPLE_MENU.includes(first.replace(/[\s\u0085\p{Cf}]+/gu, '').toLowerCase())

/** 同步、零 IPC 的静态护栏：命中返回拦截原因，否则返回空串 */
export function staticShortcutBlock(s, op) {
  if (!s || s.allowSystemShortcut === true) return ''
  if (op === 'key') {
    const keycode = Number(s.keycode), flags = flagSet(s)
    if (keycode === 12 && flags.has('cmd')) return '默认拦截退出应用（⌘Q）'
    if (keycode === 53 && flags.has('cmd') && flags.has('alt')) return '默认拦截强制退出（⌥⌘⎋）'
    if (keycode === 4 && flags.has('cmd') && [...flags].every(f => f === 'cmd' || f === 'alt')) return '默认拦截隐藏应用（⌘H / ⌥⌘H）'
  }
  if (op === 'menu') {
    // 旧引擎（缺 input-v1）没有原生 Apple 菜单护栏，这里是唯一防线，与引擎能力无关一律执行
    const first = Array.isArray(s.path) ? s.path[0] : typeof s.path === 'string' ? s.path.split('>')[0] : undefined
    if (isAppleMenuTitle(first)) return '默认拦截 Apple 菜单（关机、重启、注销等）'
  }
  return ''
}

export function checkStaticShortcutGuard(s, op) {
  const reason = staticShortcutBlock(s, op)
  if (reason) throw shortcutBlockedError(BLOCKED + reason + OPT_IN)
}

/** 需要查进程表才能定夺的 ⇧⌘⌫：只有命中时才去问目标 pid 是不是 Finder，平时零开销 */
export function isFinderTrashCandidate(s) {
  if (!s || s.allowSystemShortcut === true || Number(s.keycode) !== 51) return false
  const flags = flagSet(s)
  return flags.has('cmd') && flags.has('shift')
}

/** 单工具和整批步骤在访问引擎前共用的观察参数检查。 */
export function checkObserve(s, name = 'observe') {
  if ('captions' in s) valid(typeof s.captions === 'boolean', name + '.captions')
  if (s.rootRef !== undefined) {
    valid(typeof s.rootRef === 'string' && /^r\d+$/.test(s.rootRef), name + '.rootRef')
    valid(s.diff === undefined, name + '.diff')
    valid(s.scope === undefined || s.scope === 'window', name + '.scope')
    if (s.snapshotId !== undefined) valid(nonblank(s.snapshotId), name + '.snapshotId')
  } else valid(s.snapshotId === undefined, name + '.snapshotId')
}

// 在 batchStart 前处理所有观察步骤。旧引擎默认只列控件，不能保证列出静态文本。
export function observeRequest(request, features) {
  if (request.captions === undefined || features.has('captions-v1')) return request
  if (request.captions) throw Object.assign(new Error('ENGINE_OUTDATED：请更新引擎以启用 captions-v1'), {code:'ENGINE_OUTDATED'})
  const { captions, ...legacy } = request
  return legacy
}

// JSONL and argv tools accept the same strings, including nested batch parameters.
export function rejectNul(value) {
  if (typeof value === 'string') valid(!value.includes('\0'), 'U+0000')
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      valid(!key.includes('\0'), 'U+0000')
      rejectNul(item)
    }
  }
}

export function validate(args, schema, op) {
  valid(conforms(args, schema), op)
  const check = (s, name) => {
    for (const [k, max] of [['pid',2147483647],['windowId',4294967295],['index',Number.MAX_SAFE_INTEGER],['limit',200],['maxChars',16000]]) {
      if (k in s) valid(s[k] > 0 && s[k] <= max, name + '.' + k)
    }
    if ('ref' in s) valid(/^[ro]\d+$/.test(s.ref), name + '.ref')
    if ('snapshotId' in s) valid(nonblank(s.snapshotId), name + '.snapshotId')
    if (name === 'batch') valid(s.steps.length >= 1 && s.steps.length <= 12, 'batch.steps')
    if (name === 'wait') {
      valid(count(s,['query','text','windowTitle','newWindow','ref']) === 1 && ('state' in s) === ('ref' in s), name)
      if ('state' in s) valid(Object.keys(s.state).length >= 1, 'wait.state')
      if ('timeoutMs' in s) valid(s.timeoutMs >= 0 && s.timeoutMs <= 60000, 'wait.timeoutMs')
      if ('ref' in s) valid(s.ref.startsWith('r'), 'wait.ref')
      else valid(!('snapshotId' in s), 'wait.snapshotId')
      if ('newWindow' in s) valid(s.newWindow && !s.gone, 'wait.newWindow')
      for (const key of ['query','text','windowTitle']) if (key in s) valid(nonblank(s[key]), 'wait.' + key)
    }
    if (name === 'click' || name === 'fill') {
      const refs = count(s,['ref','index'])
      valid(refs <= 1 && (!('snapshotId' in s) || refs === 1), name)
      if (name === 'fill') valid(refs === 1 && ('value' in s || s.clear === true), 'fill')
      else {
        const xy = 'x' in s || 'y' in s
        valid(refs + Number(xy) + Number('text' in s) === 1 && (!xy || ('x' in s && 'y' in s)) &&
          (!('text' in s) || nonblank(s.text)) && (refs || !s.action || s.action === 'press') && (!s.global || xy), 'click')
      }
    }
    // 护栏先于普通校验：命中系统快捷键 / Apple 菜单一律报 SYSTEM_SHORTCUT_BLOCKED，而不是 INVALID_REQUEST
    if (name === 'key' || name === 'menu') checkStaticShortcutGuard(s, name)
    if (name === 'key') valid(s.keycode >= 0 && s.keycode <= 65535 && (s.flags ?? []).every(f => ['cmd','shift','alt','ctrl'].includes(f)), 'key')
    if (name === 'scroll') valid([s.dx ?? 0,s.dy].every(x => x >= -2147483648 && x <= 2147483647), 'scroll')
    if (name === 'menu') {
      const parts = Array.isArray(s.path) ? s.path : s.path.split('>')
      valid(parts.length >= 2 && parts.length <= 12 && parts.every(nonblank), 'menu.path')
    }
    if (name === 'observe' && typeof s.diff === 'string') valid(nonblank(s.diff), 'observe.diff')
    if (name === 'observe') checkObserve(s)
  }
  check(args, op)
  for (const step of args.steps ?? []) check(step, step.op)
}

const toolError = e => e instanceof Error ? e.message : String(e)
const windowKey = w => w.pid + '/' + w.windowId
const ACTION_OPS = ['click','key','type','fill','scroll','menu']
// 强失效：动作几乎肯定没生效，继续跑后续步骤只会把错误放大，立刻停步
const STRONG_FAILURES = {click:['suspected_noop'], type:['text_mismatch'], fill:['text_mismatch'], scroll:['scroll_direction_mismatch']}
// 动作后至少观察这么久再放行下一步：引擎 settle 提前返回时，延迟弹出的模态框也必须在下一步动作前被 guard 抓到
export const MODAL_WINDOW_MS = 100
const CONFLICT = null

export async function runBatch(args, send, execute, signal) {
  let identity = {}
  const request = payload => send({...payload,...identity})
  const mode = args.observe ?? 'diff'
  const root = {pid:args.pid, windowId:args.windowId}
  const targets = () => [...new Map([args, ...args.steps].map(s => {
    const t = {pid:s.pid ?? args.pid, windowId:s.windowId ?? root.windowId}
    return [windowKey(t), t]
  })).values()]
  const guard = previous => request({op:'batchGuard', targets:targets(),
    knownWindows:previous?.windows.map(({pid,windowId}) => ({pid,windowId}))})
  let view = await guard()
  const original = await request({op:'batchStart',pid:args.pid,windowId:args.windowId,observe:mode})
  if (original.birth) identity = {expectedPid:args.pid,expectedBirth:original.birth}
  root.windowId = original.windowId ?? root.windowId
  const snapshots = new Map(), indices = new Map(), claimed = new Map(), lines = [], attachments = []
  // pid/containerRef → 它所在的窗口与快照；同一 pid 下两扇窗出现同名容器 ref 即记为冲突，下钻时不猜窗口
  const containers = new Map()
  function bind(pid, windowId, result) {
    if (!result.snapshotId) return
    const key = windowKey({pid,windowId})
    for (const ref of [...(result.refs ?? []), ...(result.containerRefs ?? [])]) snapshots.set(key + '/' + ref, result.snapshotId)
    if (windowId == null) return
    for (const ref of result.containerRefs ?? []) {
      const k = pid + '/' + ref, prev = containers.get(k)
      containers.set(k, prev === CONFLICT || (prev && prev.windowId !== windowId) ? CONFLICT : {windowId, snapshotId:result.snapshotId})
    }
  }
  bind(root.pid, root.windowId, original)
  function stop(w) {
    throw new Error('UNEXPECTED_WINDOW：pid=' + w.pid + ' windowId=' + w.windowId)
  }
  // One allowance spans the opener, the gap between steps, and the wait receipt.
  function inspect(after, allowance, targetPid) {
    const known = new Set(view.windows.map(windowKey))
    const oldModals = new Set(view.modals.map(m => windowKey(m) + '/' + m.modalId))
    for (const m of after.modals) {
      if (!oldModals.has(windowKey(m) + '/' + m.modalId)) stop(m)
    }
    for (const w of after.windows) {
      const target = w.pid === root.pid || w.pid === targetPid
      if (w.focused && !target && !view.windows.some(v => v.focused && windowKey(v) === windowKey(w))) stop(w)
      if (known.has(windowKey(w))) continue
      if (!target && !w.layer && !w.modal && !w.focused) continue
      if (w.modal !== false || w.layer) stop(w)
      if (claimed.get(w.pid)?.has(w.windowId) && allowance?.windowId !== w.windowId) continue
      if (!allowance || w.pid !== allowance.pid ||
          (allowance.windowId != null && allowance.windowId !== w.windowId)) stop(w)
      allowance.windowId = w.windowId
    }
    view = after
  }
  let previousBefore, previousAllowance, previousPid = root.pid
  for (const [i, step] of args.steps.entries()) {
    const label = (i+1) + '/' + args.steps.length + ' '
    let completed = false
    try {
      signal?.throwIfAborted()
      const pid = step.pid ?? root.pid
      const incoming = view
      const waitingAllowance = step.newWindow ? (previousAllowance?.pid === pid ? previousAllowance : {pid}) : undefined
      inspect(await guard(view), waitingAllowance ?? previousAllowance, step.newWindow ? pid : previousPid)
      const before = view
      let windowId = step.windowId ?? root.windowId, owner
      // 跨窗下钻：省略 windowId 时，按容器 ref 唯一归属的窗口补全；同名冲突直接报错不猜；显式 windowId 永远优先
      if (step.op === 'observe' && step.rootRef !== undefined && step.windowId === undefined) {
        const key = pid + '/' + step.rootRef
        if (containers.has(key)) {
          owner = containers.get(key)
          if (!owner) throw new Error('INVALID_REQUEST：容器 ref 命中多扇窗口，请显式指定 windowId')
          windowId = owner.windowId
        } else if (args.windowId === undefined) {
          // 批前来自另一扇窗的有效容器 ref：交由引擎按快照归属窗口解析，不强填为批次根窗
          windowId = undefined
        }
      }
      const s = {...step, pid, windowId}
      if (owner && !s.snapshotId) s.snapshotId = owner.snapshotId
      let allowance
      if (s.op === 'wait' && s.newWindow) {
        const baseline = previousAllowance?.pid === pid && previousBefore ? previousBefore : incoming
        const seenIds = new Set(baseline.windows.filter(w => w.pid === pid && !w.layer).map(w => w.windowId))
        for (const id of claimed.get(pid) ?? []) seenIds.add(id)
        s.baselineWindowIds = [...seenIds]
        allowance = waitingAllowance
      } else if (s.op === 'menu' || (['click','key','type','fill','scroll'].includes(s.op) &&
          args.steps[i+1]?.newWindow && (args.steps[i+1].pid ?? root.pid) === pid)) {
        allowance = {pid}
      }
      if (s.op === 'wait') {
        s.batchWatch = {
          targets: targets(), windows: before.windows, modals: before.modals,
          allowedWindowId: allowance?.windowId,
          claimedWindows: [...claimed.entries()].flatMap(([p, ids]) => [...ids].map(windowId => ({pid: p, windowId}))),
        }
      }
      if (!s.snapshotId && (s.ref || s.index)) {
        const key = windowKey(s)
        s.snapshotId = s.index ? indices.get(key) : snapshots.get(key + '/' + s.ref)
      }
      // 下钻接力：容器 ref 来自批内哪次观察，就带上那次的快照
      if (s.op === 'observe' && !s.snapshotId && s.rootRef) {
        const relayed = snapshots.get(windowKey(s) + '/' + s.rootRef)
        if (relayed) s.snapshotId = relayed
      }
      const stepStartedAt = Date.now()
      const r = await execute(s, request)
      completed = true
      if (s.newWindow) {
        if (claimed.get(pid)?.has(r.windowId)) stop({pid,windowId:r.windowId})
        if (allowance.windowId != null && allowance.windowId !== r.windowId) stop({pid,windowId:r.windowId})
        allowance.windowId = r.windowId
        if (!claimed.has(pid)) claimed.set(pid, new Set())
        claimed.get(pid).add(r.windowId)
      }
      if (!root.windowId && r.windowId && pid === root.pid) root.windowId = r.windowId
      bind(pid, r.windowId ?? windowId, r)
      if (s.op === 'observe' && !s.diff && r.snapshotId) indices.set(windowKey({pid,windowId:r.windowId ?? windowId}), r.snapshotId)
      if (r.attachment) attachments.push(r.attachment)
      const detail = ['wait','observe'].includes(s.op) ? '\n' + r.text : ''
      const unverified = r.verification?.status === 'unverified' ? r.verification : undefined
      const strong = !!unverified && (STRONG_FAILURES[s.op] ?? []).includes(unverified.reason)
      const hint = typeof unverified?.hint === 'string' && unverified.hint ? unverified.hint : ''
      const note = unverified ? ' (' + (unverified.reason || 'unverified') + ')' + (hint && !strong ? '：' + hint : '') : ''
      lines.push(label + (unverified ? '⚠ ' : '✓ ') + s.op + (s.ref ? ' ' + s.ref : '') + note + detail)
      if (strong) throw new Error('VERIFICATION_FAILED：' + unverified.reason + (hint ? '：' + hint : ''))
      if (r.readError) throw new Error(r.readError + '：动作已执行，回读失败')
      // 模态观察窗：旧引擎固定等 100ms；新引擎（带 verification）从真实投递后起算（不计前置 OCR 准备耗时），
      // 仅补足到 100ms，settle 本身超过 100ms 则零额外延迟
      if (ACTION_OPS.includes(s.op)) {
        const postElapsed = typeof r.settledMs === 'number' ? r.settledMs
          : (typeof r._postMs === 'number' ? r._postMs : Date.now() - stepStartedAt)
        const pause = r.verification ? MODAL_WINDOW_MS - postElapsed : MODAL_WINDOW_MS
        if (pause > 0) await new Promise(resolve => setTimeout(resolve, pause))
      }
      inspect(await guard(view), allowance, pid)
      const opened = s.op !== 'wait' && !!allowance
      previousBefore = opened ? before : undefined
      previousAllowance = opened ? allowance : undefined
      previousPid = pid
    } catch (e) {
      const stopped = toolError(e)
      lines.push(label + (completed ? '停止：' : '✗ ' + step.op + '：') + stopped)
      break
    }
  }
  if (mode !== 'none') {
    try {
      const since = mode === 'diff' ? original.snapshotId : undefined
      const tail = await request({...root, op:'observe', axOnly:true, since})
      const label = mode === 'diff' && !since ? 'full，批前无窗口' : mode
      lines.push('尾随观察 (' + label + ')\n' + tail.text)
    } catch (e) { lines.push('尾随观察不可用：' + toolError(e)) }
  }
  return {text:lines.join('\n'), ...(attachments.length ? {attachments} : {})}
}
