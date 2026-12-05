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
switch (args[0]) {
  case 'version': console.log(process.env.DSH_TEST_PROTOCOL || '2'); break
  case 'features': console.log('window-shot'); break
  case 'winlist': console.log('41\\t53\\tFinder\\tWork\\t-10,20 100×100\\n42\\t54\\tNotes\\tDraft\\t10,10 200×200'); break
  case 'apps': console.log('41\\tFinder\\tcom.apple.finder'); break
  case 'find':
    if (args[1] === 'missing') process.exit(2)
    if (args[1] === 'error') { console.error('mock OCR error'); process.exit(1) }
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
