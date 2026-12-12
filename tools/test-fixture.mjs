// 在导入插件前隔离引擎、光标、配置、截图临时目录和日志。
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { after, mock } from 'node:test'

export const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cu-test-'))
export const bin = path.join(tmp, 'dsh-cu')
export const overlay = path.join(tmp, 'dsh-cursor-overlay')
export const fifo = path.join(tmp, 'dsh-cursor.fifo')
export const pidFile = path.join(tmp, 'dsh-cursor-overlay.pid')
export const launcherPidFile = path.join(tmp, 'dsh-cursor-overlay.launcher.pid')
const log = path.join(tmp, 'args.jsonl')

Object.assign(process.env, {
  TMPDIR: tmp, DSH_CU_BIN: bin, DSH_CU_OVERLAY: overlay, DSH_CU_OVERLAY_DIR: tmp,
  DSH_CU_CONFIG: path.join(tmp, 'config.json'), DSH_CU_TRACE: path.join(tmp, 'trace.log'), DSH_TEST_ARGS: log,
})
export const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((row) => JSON.parse(row))
fs.writeFileSync(log, '')
fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(process.env.DSH_TEST_ARGS, JSON.stringify(args) + '\\n')
// DSH_TEST_FEATURES 模拟缺某项特性的旧引擎：'a,b' 只给这些；'-input-v1,-verify-v1' 从全集里去掉这些
function features() {
  const all = ['window-shot','serve-v3','wait-v1','batch-v1','input-v1','verify-v1','drill-v1','winstate-v1','captions-v1']
  if (process.env.DSH_TEST_OLD) return ['window-shot']
  const spec = (process.env.DSH_TEST_FEATURES ?? '').split(',').map(f => f.trim()).filter(Boolean)
  const minus = spec.filter(f => f.startsWith('-')).map(f => f.slice(1)), plus = spec.filter(f => !f.startsWith('-'))
  return (plus.length ? plus : all).filter(f => !minus.includes(f))
}
const VERIFIED = {status:'verified', evidence:['AX 回读一致']}
const unverified = (reason, hint) => ({status:'unverified', reason, evidence:['fixture:' + reason], ...(hint ? {hint} : {})})
// 引擎侧同样拦截（纵深防御）：插件护栏失效时，替身引擎也不会执行。
// 原生护栏随 input-v1 一起出现：缺 input-v1 的旧引擎不拦，Node 静态护栏是唯一防线
function engineBlocked(q) {
  if (q.allowSystemShortcut === true || !features().includes('input-v1')) return false
  if (q.op === 'menu') {
    const first = Array.isArray(q.path) ? q.path[0] : String(q.path).split('>')[0]
    return ['apple','','\\uf8ff'].includes(String(first).replace(/[\\s\\p{Cf}]+/gu,'').toLowerCase())
  }
  const flags = q.flags || []
  return q.op === 'input' && q.kind === 'key' && q.keycode === 12 && flags.includes('cmd')
}
if (process.env.DSH_TEST_HOLD === args[0]) {
  setTimeout(() => { fs.appendFileSync(process.env.DSH_TEST_ARGS, JSON.stringify(['late-write',args[0]]) + '\\n') }, 750)
} else if (args[1] === 'split-utf8' || args[1] === 'split-error') {
  const stream = args[1] === 'split-error' ? process.stderr : process.stdout
  const bytes = Buffer.from('验证中文')
  stream.write(bytes.subarray(0, 2))
  setTimeout(() => { stream.write(bytes.subarray(2)); process.exitCode = args[1] === 'split-error' ? 1 : 0 }, 25)
} else switch (args[0]) {
  case 'version': console.log(process.env.DSH_TEST_PROTOCOL || '2'); break
  case 'features': console.log(features().join('\\n')); break
  case 'status': console.log(JSON.stringify({engineProtocol:'2', caps:features(), accessibility:false, screenRecording:true, sessionState:'unlocked'})); break
  case 'serve': {
    // 按启用的特性分别响应：缺 input-v1 不认 op:'input'；缺 verify-v1 不认 settleMs，回执里也没有 verification 等字段
    const has = new Set(features()), verify = has.has('verify-v1')
    const snapshots = new Map()
    let counter = 0, popup = false
    const record = (...args) => fs.appendFileSync(process.env.DSH_TEST_ARGS, JSON.stringify(args) + '\\n')
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const q = JSON.parse(line)
      record('request', q)
      const ok = fields => console.log(JSON.stringify({ id:q.id, ok:true, ...fields }))
      const fail = code => console.log(JSON.stringify({ id:q.id, ok:false, code, error:code }))
      if (q.query === 'null-reply') return console.log('null')
      if (q.op === 'status') return ok({ engineProtocol:'2', caps:[...has], sessionState:'unlocked', accessibility:true, screenRecording:false })
      if (q.op === 'input' && !has.has('input-v1')) return fail('UNKNOWN_OP')
      if (!verify && ['act','input','menu'].includes(q.op) && 'settleMs' in q) return fail('UNEXPECTED_SETTLE_MS')
      if (q.pid === 99) return fail('SESSION_LOCKED')
      if (q.op === 'winlist' && q.includeHidden) return ok({
        windows:[{pid:41,windowId:53,app:'Finder',title:'Work',layer:0,x:-10,y:20,width:100,height:100},
          {pid:42,windowId:54,app:'Notes',title:'Draft',layer:0,x:10.4,y:10,width:200,height:200}],
        hiddenWindows:[{pid:42,windowId:55,app:'Notes',title:'Memo',state:'minimized'},{pid:43,windowId:56,app:'Mail',title:'Inbox',state:'hidden'}],
        otherSpaceCount:2})
      if (q.op === 'batchGuard' || q.op === 'winlist') return ok({modals:[],windows:[{pid:41,windowId:53,width:100,height:100},...(popup ? [{pid:41,windowId:64,title:'Dialog'}] : [])]})
      if (q.op === 'batchStart') return ok({windowId:q.windowId || 53,snapshotId:'baseline'})
      if (q.op === 'wait') {
        if (q.query === 'hold') return
        if (q.query === 'timeout') return fail('WAIT_TIMEOUT')
        const snapshotId = 'w' + ++counter, windowId = q.windowId || 53
        snapshots.set(q.session,{snapshotId,windowId})
        return ok({matched:true,via:'immediate',elapsedMs:0,windowId,snapshotId,refs:['r1','r2'],text:'matched snapshotId='+snapshotId})
      }
      if (q.op === 'observe') {
        if ('captions' in q && (!has.has('captions-v1') || typeof q.captions !== 'boolean')) return fail('UNEXPECTED_CAPTIONS')
        if (q.rootRef) {
          const prev = snapshots.get(q.session)
          if (!prev || (q.snapshotId && q.snapshotId !== prev.snapshotId)) return fail('STALE_REF')
          record('drill', q.rootRef, q.snapshotId ?? null)
        }
        const snapshotId = 's' + ++counter, windowId = q.windowId || 53
        snapshots.set(q.session, {snapshotId,windowId})
        if (q.rootRef) return ok({ snapshotId, windowId, refs:['r6','r7'], containerRefs:['r8'],
          text:'snapshotId=' + snapshotId + ' source=ax root=' + q.rootRef + '\\n[r6] AXRow «Item 1»\\n[r7] AXRow «Item 2»\\n[r8] AXGroup «More» 已截断' })
        if (q.mode === 'marks') { record('windowCapture'); fs.writeFileSync(q.out, 'mock image') }
        const sparse = q.pid === 55
        if (sparse) record('memoryOCR')
        return ok({ snapshotId, windowId, controlDiff:true, refs:['r1','r2'], containerRefs:['r5'], text:'snapshotId=' + snapshotId + (sparse ? ' source=ocr\\n[o1] «Canvas» @14,21' : ' source=ax\\n[r1] AXButton «OK» @14,21\\n[r2] AXTextField value=••••') })
      }
      if (q.op === 'act') {
        if (q.ref === 'r88') return fail('DISABLED')
        if (q.windowId === 98) return fail('WINDOW_MISMATCH')
        const s = snapshots.get(q.session)
        if ((q.ref || q.index) && (!s || (q.snapshotId && q.snapshotId !== s.snapshotId) || (q.windowId && q.windowId !== s.windowId) || q.ref === 'r999')) return fail('STALE_REF')
        record('input', q.action || 'press', q.ref || q.index || [q.x,q.y])
        if (q.value === 'popup-test') popup = true
        if (q.value === 'disconnect-test') process.exit(3)
        // 有 verify-v1 才回执 verification 等字段，否则保持旧引擎的纯文本回包
        const receipt = verify ? {delivery:'background', activated:false, verification:
          q.x === 404 ? unverified('suspected_noop','点击后界面没有变化，请重新观察') :
          q.value === 'mismatch' ? unverified('text_mismatch','回读值与填写值不一致') :
          q.x === 405 ? unverified('read_partial') : VERIFIED} : {}
        const leak = q.x === 406 ? {refs:['r1'], snapshotId:'leak', windowChanges:['之后：窗口没变化']} : {}
        return ok({ text:'[+] Added\\n[~] value=••••\\n[-] Removed\\n窗口没变化', ...receipt, ...leak })
      }
      if (q.op === 'menu') {
        if (engineBlocked(q)) return fail('SYSTEM_SHORTCUT_BLOCKED')
        record('menuAction',q.path)
        const noop = JSON.stringify(q.path).includes('Noop')
        return ok({text:'已执行菜单', ...(verify ? {verification: noop ? unverified('suspected_noop','菜单执行后界面没有变化') : VERIFIED} : {})})
      }
      if (q.op === 'input') {
        if (engineBlocked(q)) return fail('SYSTEM_SHORTCUT_BLOCKED')
        if (q.windowId === 98) return fail('WINDOW_MISMATCH')
        if (q.text === 'hold') return
        record('inputOp', q.kind, q.kind === 'type' ? q.text : q.kind === 'key' ? [q.keycode, ...(q.flags || [])] : [q.x, q.y, q.dy, q.dx])
        // ⌘W 关掉目标窗：默认 observe=diff 时引擎按键后回读该窗失败，只能回 readError；observe:'none' 不回读
        const closed = q.kind === 'key' && q.keycode === 13 && (q.flags || []).includes('cmd') && (q.observe ?? 'diff') !== 'none'
          ? {readError:'WINDOW_NOT_FOUND'} : {}
        if (!verify) return ok({ text:q.kind + ' 已投递', ...closed })
        let verification = VERIFIED
        if (q.kind === 'type' && q.text === 'mismatch') verification = unverified('text_mismatch', '输入框内容与预期不符')
        if (q.kind === 'type' && q.text === 'synthetic') verification = unverified('synthetic_input')
        if (q.kind === 'key' && q.keycode === 99) verification = unverified('suspected_noop', '按键后界面没有变化')
        if (q.kind === 'scroll' && q.dy === 7) verification = unverified('scroll_direction_mismatch', '滚动方向与预期相反')
        if (q.kind === 'scroll' && q.dy === 8) verification = unverified('scroll_no_movement', '已经滚到底')
        const leak = q.text === 'leak'
        const scroll = q.kind === 'scroll' ? {scroll:{axis:q.dx ? 'x' : 'y', before:0, after:q.dy === 8 ? 0 : q.dy * 10,
          ...(q.dy === 8 ? {atEdge:'end'} : {}), source:'scrollbar', ...(q.dy === 9 ? {internal:'leak'} : {})}} : {}
        return ok({ text:q.kind + ' 已投递', delivery:'background', activated:false, ...scroll, ...closed,
          verification: leak ? {...verification, internal:'leak'} : verification,
          ...(leak ? {refs:['r1'], snapshotId:'leak', windowChanges:['之后：窗口没变化'], debug:'leak'} : {}) })
      }
      fail('UNKNOWN_OP')
    })
    break
  }
  case 'winlist': console.log('41\\t53\\tFinder\\tWork\\t-10,20 100×100\\n42\\t54\\tNotes\\tDraft\\t10,10 200×200'); break
  case 'apps': console.log('41\\tFinder\\tcom.apple.finder'); break
  case 'find':
    if (args[1] === 'missing') process.exit(2)
    if (args[1] === 'error') { console.error('mock OCR error'); process.exit(1) }
    if (args[1] === 'duplicate') console.log('0\\t1,2\\t0.99\\t查询')
    console.log('1\\t14.3,20.8\\t0.98\\t查询'); break
  case 'shot':
  case 'observe': {
    const out = args[args.indexOf('--out') + 1]
    fs.writeFileSync(out, 'mock image')
    console.log(out)
    console.log(args[0] === 'shot' ? 'rect\\t-10,20 100×100' : 'window\\tWork\\n1\\tAXButton\\tOK\\t14,21')
    break
  }
  default: console.log(args[0] + ' ok')
}
`, { mode: 0o700 })

// 测试即使遇到回归，也不能执行系统截屏、打开设置、查杀其它光标或写真实 FIFO。
const exec = childProcess.execFile
mock.method(childProcess, 'execFile', (file, args, options, cb) => {
  if (file === '/usr/bin/osascript') return queueMicrotask(() => cb(null, '{"screen":true,"ax":false}'))
  assert.equal(file, bin)
  return exec(file, args, options, cb)
})
const execSync = childProcess.execFileSync
mock.method(childProcess, 'execFileSync', (file, args, options) => {
  assert.equal(file, '/bin/ps')
  return execSync(file, args, options)
})
const spawn = childProcess.spawn
mock.method(childProcess, 'spawn', (file, ...args) => {
  assert.ok(file === process.execPath || file.startsWith(tmp + path.sep), 'unexpected child: ' + file)
  return spawn(file, ...args)
})
const open = fs.openSync
mock.method(fs, 'openSync', (file, ...args) => {
  if (typeof file === 'string' && ['dsh-cursor.fifo', 'dsh-cursor-overlay.pid', 'dsh-cursor-overlay.launcher.pid'].includes(path.basename(file))) {
    assert.equal(path.dirname(file), tmp)
  }
  return open(file, ...args)
})
export const signalTargets = new Set()
export const signals = []
const kill = process.kill.bind(process)
mock.method(process, 'kill', (pid, signal) => {
  assert.ok(signalTargets.has(pid), 'signal outside test children: ' + pid)
  signals.push([pid, signal])
  return kill(pid, signal)
})
syncBuiltinESMExports()
after(() => {
  mock.restoreAll()
  syncBuiltinESMExports()
  fs.rmSync(tmp, { recursive: true, force: true })
})
