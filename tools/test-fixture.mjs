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
if (process.env.DSH_TEST_HOLD === args[0]) {
  setTimeout(() => { fs.appendFileSync(process.env.DSH_TEST_ARGS, JSON.stringify(['late-write',args[0]]) + '\\n') }, 750)
} else if (args[1] === 'split-utf8' || args[1] === 'split-error') {
  const stream = args[1] === 'split-error' ? process.stderr : process.stdout
  const bytes = Buffer.from('验证中文')
  stream.write(bytes.subarray(0, 2))
  setTimeout(() => { stream.write(bytes.subarray(2)); process.exitCode = args[1] === 'split-error' ? 1 : 0 }, 25)
} else switch (args[0]) {
  case 'version': console.log(process.env.DSH_TEST_PROTOCOL || '2'); break
  case 'features': console.log(process.env.DSH_TEST_OLD ? 'window-shot' : 'window-shot\\nserve-v3\\nwait-v1\\nbatch-v1'); break
  case 'status': console.log(JSON.stringify({engineProtocol:'2', accessibility:false, screenRecording:true, sessionState:'unlocked'})); break
  case 'serve': {
    const snapshots = new Map()
    let counter = 0, popup = false
    const record = (...args) => fs.appendFileSync(process.env.DSH_TEST_ARGS, JSON.stringify(args) + '\\n')
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const q = JSON.parse(line)
      record('request', q)
      const ok = fields => console.log(JSON.stringify({ id:q.id, ok:true, ...fields }))
      const fail = code => console.log(JSON.stringify({ id:q.id, ok:false, code, error:code }))
      if (q.query === 'null-reply') return console.log('null')
      if (q.op === 'status') return ok({ engineProtocol:'2', caps:['window-shot','serve-v3','wait-v1','batch-v1'], sessionState:'unlocked', accessibility:true, screenRecording:false })
      if (q.pid === 99) return fail('SESSION_LOCKED')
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
        const snapshotId = 's' + ++counter, windowId = q.windowId || 53
        snapshots.set(q.session, {snapshotId,windowId})
        if (q.mode === 'marks') { record('windowCapture'); fs.writeFileSync(q.out, 'mock image') }
        const sparse = q.pid === 55
        if (sparse) record('memoryOCR')
        return ok({ snapshotId, windowId, refs:['r1','r2'], text:'snapshotId=' + snapshotId + (sparse ? ' source=ocr\\n[o1] «Canvas» @14,21' : ' source=ax\\n[r1] AXButton «OK» @14,21\\n[r2] AXTextField value=••••') })
      }
      if (q.op === 'act') {
        if (q.ref === 'r88') return fail('DISABLED')
        if (q.windowId === 98) return fail('WINDOW_MISMATCH')
        const s = snapshots.get(q.session)
        if ((q.ref || q.index) && (!s || (q.snapshotId && q.snapshotId !== s.snapshotId) || (q.windowId && q.windowId !== s.windowId) || q.ref === 'r999')) return fail('STALE_REF')
        record('input', q.action || 'press', q.ref || q.index || [q.x,q.y])
        if (q.value === 'popup-test') popup = true
        if (q.value === 'disconnect-test') process.exit(3)
        return ok({ text:'[+] Added\\n[~] value=••••\\n[-] Removed\\n窗口没变化' })
      }
      if (q.op === 'menu') { record('menuAction',q.path); return ok({text:'已执行菜单'}) }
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
