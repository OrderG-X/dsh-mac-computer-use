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
  if (!ok) throw new Error('INVALID_REQUEST：请检查 ' + field)
}
const nonblank = x => typeof x === 'string' && x.trim().length > 0
const count = (s, keys) => keys.filter(k => Object.hasOwn(s,k)).length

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
    if (name === 'key') valid(s.keycode >= 0 && s.keycode <= 65535 && (s.flags ?? []).every(f => ['cmd','shift','alt','ctrl'].includes(f)), 'key')
    if (name === 'scroll') valid([s.dx ?? 0,s.dy].every(x => x >= -2147483648 && x <= 2147483647), 'scroll')
    if (name === 'menu') {
      const parts = Array.isArray(s.path) ? s.path : s.path.split('>')
      valid(parts.length >= 2 && parts.length <= 12 && parts.every(nonblank), 'menu.path')
    }
    if (name === 'observe' && typeof s.diff === 'string') valid(nonblank(s.diff), 'observe.diff')
  }
  check(args, op)
  for (const step of args.steps ?? []) check(step, step.op)
}

const toolError = e => e instanceof Error ? e.message : String(e)
const windowKey = w => w.pid + '/' + w.windowId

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
  function bind(pid, windowId, result) {
    if (!result.snapshotId) return
    const key = windowKey({pid,windowId})
    for (const ref of result.refs ?? []) snapshots.set(key + '/' + ref, result.snapshotId)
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
      const windowId = step.windowId ?? root.windowId
      const s = {...step, pid, windowId}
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
      lines.push(label + '✓ ' + s.op + (s.ref ? ' ' + s.ref : '') + detail)
      if (r.readError) throw new Error(r.readError + '：动作已执行，回读失败')
      if (['click','key','type','fill','scroll','menu'].includes(s.op)) await new Promise(resolve => setTimeout(resolve, 100))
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
