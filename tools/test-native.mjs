// DSH_CU_NATIVE_UI=1 adds a private AppKit window. No input is sent to existing apps.
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { before, after, test } from 'node:test'
import { engineClient } from '../plugin/engine-client.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const bin = path.join(root, 'plugin/bin/dsh-cu')
const enabled = process.platform === 'darwin'
let shimDir, deniedBin
before(() => {
  if (enabled) {
    fs.accessSync(bin, fs.constants.X_OK)
    shimDir = fs.mkdtempSync(path.join(root, '.native-shim-'))
    deniedBin = restrictedEngine(shimDir)
  }
})
after(() => { if (shimDir) fs.rmSync(shimDir, { recursive:true, force:true }) })

test('packaged binary supports protocol 2, request errors, status, winlist and EOF', { skip: !enabled }, () => {
  assert.equal(execFileSync(bin, ['version'], { encoding: 'utf8' }).trim(), '2')
  assert.deepEqual(execFileSync(bin, ['features'], { encoding: 'utf8' }).trim().split('\n'), ['window-shot','serve-v3'])
  for (const file of [bin,path.join(path.dirname(bin),'dsh-cursor-overlay')]) {
    assert.deepEqual(execFileSync('lipo',['-archs',file],{encoding:'utf8'}).trim().split(/\s+/).sort(),['arm64','x86_64'])
  }
  const status = JSON.parse(execFileSync(bin,['status']))
  const windows = spawnSync(bin,['winlist'],{encoding:'utf8'})
  if (status.sessionState === 'locked') assert.match(windows.stderr,/SESSION_LOCKED/)
  else assert.equal(windows.status,0,windows.stderr)
  const rows = execFileSync(bin, ['serve'], { timeout: 5000, encoding: 'utf8',
    input: 'broken\n{"id":1,"op":"unknown"}\n{"id":2,"op":"status"}\n' }).trim().split('\n').map(JSON.parse)
  assert.equal(rows[0].code, 'INVALID_REQUEST')
  assert.equal(rows[1].code, 'UNKNOWN_OP')
  assert.equal(rows[2].id, 2)
  assert.equal(rows[2].engineProtocol, '2')
  for (const k of ['accessibility','screenRecording']) assert.equal(typeof rows[2][k], 'boolean')
})

// Compile the production handler against restricted OS responses in a separate test binary.
function restrictedEngine(dir) {
  const main = path.join(dir, 'main.swift'), shim = path.join(dir, 'permissions.swift'), out = path.join(dir, 'restricted')
  // Exercise window ordering with synthetic WindowServer rows and no mouse event.
  const source = fs.readFileSync(path.join(root, 'tools/dsh-cu.swift'), 'utf8')
  const extraCase = `case "test-overlay":
    func row(_ id: Int, _ owner: String) -> JSON {
        [kCGWindowNumber as String:id, kCGWindowOwnerName as String:owner,
         kCGWindowBounds as String:CGRect(x:0,y:0,width:360,height:84).dictionaryRepresentation]
    }
    let target = row(1, "Fixture"), overlay = row(2, "dsh-cursor-overlay"), other = row(3, "Other")
    for rows in [[overlay, target], [overlay, other, target]] {
        print(topWindow(at: CGPoint(x:10, y:10), rows: rows) ?? 0)
    }
case "test-keywords":
    for key in args.dropFirst() { print(sensitive(key)) }
`
  fs.writeFileSync(main, source.replace('case "version":', extraCase + 'case "version":'))
  fs.writeFileSync(shim, `import AppKit
import ApplicationServices
func CGSessionCopyCurrentDictionary() -> CFDictionary? {
    if ProcessInfo.processInfo.environment["DSH_TEST_LOCKED"] == "1" { return ["CGSSessionScreenIsLocked":true] as CFDictionary }
    return CoreGraphics.CGSessionCopyCurrentDictionary()
}
func AXIsProcessTrusted() -> Bool {
    ProcessInfo.processInfo.environment["DSH_TEST_DENIED"] != "1" && ApplicationServices.AXIsProcessTrusted()
}
func CGPreflightScreenCaptureAccess() -> Bool { false }
func CGWindowListCopyWindowInfo(_ options: CGWindowListOption, _ id: CGWindowID) -> CFArray? {
    let rows = CoreGraphics.CGWindowListCopyWindowInfo(options,id) as? [[String:Any]] ?? []
    return rows.map { row in row.filter { $0.key != kCGWindowName as String } } as CFArray
}
func isProbe(_ el: AXUIElement) -> Bool {
    var id: CFTypeRef?
    _ = ApplicationServices.AXUIElementCopyAttributeValue(el, "AXIdentifier" as CFString, &id)
    return id as? String == "scan-probe"
}
func AXUIElementCopyAttributeValue(_ el: AXUIElement, _ name: CFString, _ out: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
    if name as String == "AXRole", isProbe(el), ProcessInfo.processInfo.environment["DSH_TEST_TIMEOUT"] == nil { return .attributeUnsupported }
    return ApplicationServices.AXUIElementCopyAttributeValue(el, name, out)
}
@discardableResult
func AXUIElementPerformAction(_ el: AXUIElement, _ action: CFString) -> AXError {
    if let log = ProcessInfo.processInfo.environment["DSH_TEST_MENU_LOG"],
       let file = FileHandle(forWritingAtPath:log) {
        file.seekToEndOfFile()
        file.write(Data(((action as String) + "\\n").utf8))
        file.closeFile()
    }
    return ApplicationServices.AXUIElementPerformAction(el, action)
}
func AXUIElementCopyActionNames(_ el: AXUIElement, _ out: UnsafeMutablePointer<CFArray?>) -> AXError {
    if ProcessInfo.processInfo.environment["DSH_TEST_TIMEOUT"] == "1", isProbe(el) { return .cannotComplete }
    return ApplicationServices.AXUIElementCopyActionNames(el, out)
}
`)
  execFileSync('swiftc', [main, shim, '-o', out])
  return out
}

test('locked CLI rejects before dispatch, overlay filtering and sensitive keywords', {skip: !enabled}, () => {
  const png = path.join(shimDir, 'locked.png')
  for (const args of [
    ['type','0','value'],['key','0','0'],['scroll-lines','0','0','0','1'],['drag','0','0','0','1','1'],
    ['shot','--out',png],['find','*'],['launch','unused'],['winlist'],
  ]) {
    const r = spawnSync(deniedBin,args,{env:{...process.env,DSH_TEST_LOCKED:'1'},encoding:'utf8'})
    assert.equal(r.status,1)
    assert.match(r.stderr,/^SESSION_LOCKED/)
    assert.equal(r.stdout,'')
  }
  assert.equal(fs.existsSync(png),false)
  const deniedFind = spawnSync(deniedBin,['find','*'],{env:{...process.env,DSH_TEST_DENIED:'1'},encoding:'utf8'})
  assert.equal(deniedFind.status,1)
  assert.match(deniedFind.stderr,/^AX_DENIED/)
  assert.equal(execFileSync(deniedBin,['test-overlay'],{encoding:'utf8'}),'1\n3\n')
  const keys = ['pwd','PIN','passphrase','api_key','access-key','private key','OTP','secret','token','验证码','密码','口令','密钥']
  assert.deepEqual(execFileSync(deniedBin,['test-keywords',...keys,'spindle'],{encoding:'utf8'}).trim().split('\n'),[...keys.map(()=>'true'),'false'])
})

test('real AppKit controls, stale identities, menu, sparse OCR and marks', { skip: !enabled || process.env.DSH_CU_NATIVE_UI !== '1', timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(root, '.native-'))
  const client = engineClient(() => ({ bin, key: bin }))
  let child, exited, restricted, closePlugin
  const saved = new Map()
  try {
    const app = path.join(dir, 'fixture')
    execFileSync('swiftc', [path.join(root, 'tools/test-window.swift'), '-o', app])
    child = spawn(app, [], { stdio: ['pipe','pipe','inherit'] })
    exited = once(child, 'exit')
    const lines = createInterface({ input: child.stdout })
    const seen = []
    lines.on('line', line => seen.push(line))
    const [ready] = await once(lines, 'line')
    const [, win, canvas] = ready.split(' ').map(Number)
    const pid = child.pid, session = { agent: { id: 'fixture' } }
    const ask = (op, args = {}) => client.request({ pid, windowId: win, noCursor: true, op, ...args }, session)
    const fixtureCommand = async (cmd, ack) => {
      const response = once(lines, 'line')
      child.stdin.write(cmd+'\n')
      assert.equal((await response)[0], ack)
    }
    for (const [flags, code] of [[{DSH_TEST_LOCKED:'1',DSH_TEST_DENIED:'1'},'SESSION_LOCKED'],[{DSH_TEST_DENIED:'1'},'AX_DENIED']]) {
      const ops = ['observe','act','menu'].map((op,id) => JSON.stringify({op,id,pid,windowId:win,ref:'invalid'}))
      const replies = execFileSync(deniedBin, ['serve'], {env:{...process.env,...flags},encoding:'utf8',input:ops.join('\n')+'\n'}).trim().split('\n').map(JSON.parse)
      assert.deepEqual(replies.map(r=>r.code),[code,code,code])
    }
    restricted = engineClient(() => ({bin:deniedBin,key:deniedBin}))
    const sparseAX = await restricted.request({op:'observe',pid,windowId:canvas}, session)
    assert.equal(sparseAX.source,'ax')
    assert.match(sparseAX.text,/屏幕录制权限并重启 DSH/)
    const normalAX = await restricted.request({op:'observe',pid,windowId:win},session)
    assert.match(normalAX.text,/Fixture trigger/)
    assert.equal(normalAX.partial,false, normalAX.text)
    assert.doesNotMatch(normalAX.text,/Fixture probe/)
    const fallback = await restricted.request({op:'winlist'},session)
    assert.equal(fallback.windows.find(w => w.windowId === win).title,'DSH AX fixture')
    assert.match(normalAX.text,/title=«DSH AX fixture»/)
    const timeout = JSON.parse(execFileSync(deniedBin,['serve'],{encoding:'utf8',env:{...process.env,DSH_TEST_TIMEOUT:'1'},
      input:JSON.stringify({id:1,op:'observe',pid,windowId:win})+'\n'}))
    assert.equal(timeout.partial,true)
    assert.equal(timeout.truncatedReason,'AX_UNAVAILABLE')
    const s = await ask('observe')
    assert.match(s.text,/Fixture probe/)
    assert.equal(s.text.match(/«Inset»/g)?.length,1)
    const insetRef = s.text.match(/\[(r\d+)\] AXButton «Inset»/)[1]
    await ask('act',{ref:insetRef,observe:'none'})
    assert.ok(seen.includes('inset-press'))
    const cli = execFileSync(bin, ['observe', String(pid), '--text', '--window', String(win)], {encoding:'utf8'})
    assert.match(cli,/Fixture trigger/)
    assert.equal(s.text.match(/«Coincident»/g)?.length,1)
    assert.equal(s.source, 'ax')
    assert.doesNotMatch(JSON.stringify(s), /must-never-appear|plaintext-token-fixture|Blueberry479/)
    assert.match(s.text, /••••/)
    const pinLine = s.text.split('\n').find(l => l.includes('AXTextField') && l.includes('value=••••') && !l.includes('apiToken') && !l.includes('Password'))
    assert.ok(pinLine, s.text)
    const pinRef = pinLine.match(/^\[(r\d+)\]/)[1]
    await ask('act', { ref: pinRef, action: 'focus', observe: 'none' })
    const focusedPin = await ask('observe', { scope: 'focused' })
    assert.doesNotMatch(JSON.stringify(focusedPin), /Blueberry479/)
    assert.match(focusedPin.text, /••••/)
    const ref = name => s.text.split('\n').find(l => l.includes(name))?.match(/^\[(r\d+)\]/)?.[1]
    const field = ref('Fixture field'), trigger = ref('Fixture trigger')
    assert.ok(field && trigger, s.text)
    const limited = await ask('observe', {since:s.snapshotId, limit:1})
    assert.equal(limited.partial,true)
    assert.equal(limited.truncatedReason,'limit')
    assert.doesNotMatch(limited.diff,/\[-\]|index=/)
    assert.match(limited.diff,/结果被截断/)
    const specific = await ask('observe',{query:'Fixture field'})
    const oldIndex = Number(s.text.split('\n').find(line => line.includes('Fixture field')).match(/index=(\d+)/)[1])
    assert.notEqual(oldIndex,1)
    const fromOld = await ask('act',{snapshotId:s.snapshotId,index:oldIndex,action:'setValue',value:'Old snapshot',observe:'full'})
    assert.doesNotMatch(fromOld.text,/index=/)
    await assert.rejects(ask('act',{snapshotId:fromOld.snapshotId,index:1}),/STALE_REF/)
    await assert.rejects(ask('act',{snapshotId:limited.snapshotId,index:1}),/STALE_REF/)
    const fromLatest = await ask('act',{index:1,action:'setValue',value:'Latest snapshot',observe:'diff'})
    assert.doesNotMatch(fromLatest.text,/index=/)
    assert.match(fromLatest.text,/Latest snapshot/)
    assert.notEqual(specific.snapshotId,fromOld.snapshotId)
    const again = await ask('observe')
    assert.deepEqual(again.refs,s.refs)
    const wins = await ask('winlist')
    assert.ok(wins.windows.some(w => w.pid === pid && w.windowId === win))
    // Exercise the production registration/execute/render path against the same isolated window.
    const cfg = path.join(dir, 'config.json')
    fs.writeFileSync(cfg, JSON.stringify({showCursor:false}))
    for (const [key,value] of Object.entries({DSH_CU_BIN:bin,DSH_CU_CONFIG:cfg,DSH_CU_TRACE:path.join(dir,'trace.log'),DSH_CU_OVERLAY_DIR:dir})) {
      saved.set(key,process.env[key]); process.env[key] = value
    }
    const registered = new Map()
    const { apply } = await import('../plugin/index.js')
    let attachmentAccess = 0
    apply({tools:{register: t => registered.set(t.name,t)},effect: fn => { closePlugin = fn() },
      get: () => { attachmentAccess++; throw Error('text-only host') }})
    const desktop = (name, args) => registered.get('desktop_'+name).execute(args,session)
    const target = {pid,windowId:win}
    const observation = await desktop('observe',target)
    assert.deepEqual(registered.get('desktop_observe').output.render(target,observation),[{type:'text',text:observation.text}])
    const inputRef = observation.text.split('\n').find(l => l.includes('Fixture field')).match(/^\[(r\d+)\]/)[1]
    const result = await desktop('fill',{...target,ref:inputRef,value:'DSH plugin'})
    assert.match(result.text,/\[~\].*value=DSH plugin/)
    assert.equal(attachmentAccess,0)
    const filled = await ask('act', { ref: field, action: 'setValue', value: 'Orchid-42' })
    assert.match(filled.text, /scope=local/)
    assert.match(filled.diff, /\[~\].*value=Orchid-42/)
    await assert.rejects(ask('act', { ref: trigger, windowId: canvas, snapshotId: s.snapshotId }), /STALE_REF/)
    assert.equal(seen.includes('press'), false)
    const pressed = await ask('act', { ref: trigger })
    assert.match(pressed.diff, /\[\+\].*Replacement/)
    assert.match(pressed.diff, /\[-\].*Fixture trigger/)
    await assert.rejects(ask('act', { ref: trigger, snapshotId: s.snapshotId }), /STALE_REF/)
    assert.equal(seen.filter(l => l === 'press').length, 1)
    await ask('menu', { windowId: undefined, path: 'Fixture > Mark...' })
    assert.ok(seen.includes('menu'))
    const ocr = await ask('observe', { windowId: canvas })
    assert.match(ocr.source, /ocr/)
    assert.match(ocr.text, /\[o\d+\].*Orchid Fixture/i)
    const ocrRef = ocr.text.match(/\[(o\d+)\].*Orchid Fixture/i)[1]
    await ask('act',{windowId:canvas,ref:ocrRef,snapshotId:ocr.snapshotId})
    assert.equal(seen.filter(l => l === 'ocr-click').length,1)
    assert.doesNotMatch(ocr.text,/Skyberry|API[_ ]?KEY/i)
    const hits = execFileSync(bin,['find','Orchid','--pid',String(pid),'--window',String(canvas),'--all'],{encoding:'utf8'})
    assert.match(hits,/Orchid Fixture/i)
    const findAll = id => execFileSync(bin,['find','*','--pid',String(pid),'--window',String(id),'--all'],{encoding:'utf8'})
    assert.doesNotMatch(findAll(win),/Blueberry479|plaintext-token-fixture/i)
    assert.doesNotMatch(findAll(canvas),/Skyberry|API[_ ]?KEY/i)
    await fixtureCommand('rename','renamed')
    await assert.rejects(ask('act',{windowId:canvas,ref:ocrRef,snapshotId:ocr.snapshotId}),/STALE_REF/)
    assert.equal(seen.filter(l => l === 'ocr-click').length,1)
    const canvasWindow = wins.windows.find(w => w.windowId === canvas)
    await ask('act',{windowId:undefined,x:canvasWindow.x+24,y:canvasWindow.y+40,observe:'none'})
    assert.equal(seen.filter(l => l === 'ocr-click').length,2)
    assert.equal(fs.readdirSync(dir).filter(f => f.endsWith('.png')).length, 0)
    const out = path.join(dir, 'marked.png')
    await ask('observe', { mode: 'marks', out })
    assert.equal(fs.readFileSync(out).subarray(1,4).toString(), 'PNG')
    const menuLog = path.join(dir,'menu.log')
    fs.writeFileSync(menuLog,'')
    const missingMenu = JSON.parse(execFileSync(deniedBin,['serve'],{encoding:'utf8',env:{...process.env,DSH_TEST_MENU_LOG:menuLog},
      input:JSON.stringify({op:'menu',pid,path:'Fixture > Missing'})+'\n'}))
    assert.equal(missingMenu.code,'MENU_UNAVAILABLE')
    const attempted = fs.readFileSync(menuLog,'utf8').trim().split('\n')
    assert.equal(attempted[0],'AXPress')
    assert.ok(attempted.slice(1).includes('AXCancel'))
    await fixtureCommand('hide','hidden')
    // WindowServer publishes ordering changes asynchronously after AppKit returns.
    const hiddenDeadline = Date.now()+3000
    let visible
    do {
      visible = (await ask('winlist')).windows.filter(w => w.pid === pid)
      if (!visible.length) break
      await new Promise(resolve => setTimeout(resolve,30))
    } while (Date.now() < hiddenDeadline)
    assert.deepEqual(visible,[])
    const reopened = await ask('menu',{path:'Fixture > Mark...',windowId:undefined})
    assert.match(reopened.text,/已执行/)
    assert.ok((await ask('winlist')).windows.some(w => w.windowId === win))
    assert.equal(seen.filter(l => l === 'menu').length,2)
  } finally {
    closePlugin?.()
    for (const [key,value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restricted?.close()
    client.close()
    if (child) { child.stdin.end(); await exited }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
