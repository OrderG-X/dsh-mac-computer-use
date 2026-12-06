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
  assert.deepEqual(execFileSync(bin, ['features'], { encoding: 'utf8' }).trim().split('\n'), ['window-shot','serve-v3','wait-v1','batch-v1'])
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
case "test-window-titles":
    for wantTitles in [false,true] { print(visibleWindows(titles:wantTitles).map(\\.title)) }
case "test-field-metadata":
    let identity = AXIdentity(AXUIElementCreateApplication(123),role:"AXTextField")
    print(identity.secret, identity.name)
case "test-form-rules":
    let roles = ["AXStaticText","AXStaticText","AXButton"] + Array(repeating:"AXTextField",count:6)
    let boxes: [(Int,CGRect?)] = (3...7).reversed().map { i in
        (i, CGRect(x:i*40,y:i == 7 ? 50 : 0,width:36,height:25))
    }
    print(redactedSiblings(roles,labels:[0],boxes:boxes,incomplete:false).sorted())
    print(redactedSiblings(roles,labels:[],boxes:boxes + [(8,nil)],incomplete:false).sorted())
    print(["第 1 位","Digit 2","Code 3","PIN 4","ordinary"].map(digitLabel))
case "test-group-slots":
    let groups = (1001...1004).map { AXUIElementCreateApplication(pid_t($0)) }
    print(sensitiveSiblings(groups, incomplete: false).sorted())
case "test-wait-modal-guard":
    do {
        let mode = args.dropFirst().first ?? "modal"
        var watch: JSON = ["targets":[["pid":41,"windowId":10]], "windows":[["pid":41,"windowId":10,"layer":0,"focused":true]], "modals":[]]
        if mode == "reappear-claimed" || mode == "cross-pid-claimed" { watch["claimedWindows"] = [["pid":41,"windowId":11]] }
        let waitPid: pid_t = mode == "cross-pid-claimed" ? 42 : 41
        let id = try DesktopService().checkWaitingWindows(watch, pid: waitPid, rootPid: 41, allowNew: true)
        print("ALLOWED", id ?? 0)
    } catch let e as ServiceError {
        print(e.code, e.message)
    } catch {
        print("ERR", error)
    }
case "test-keywords":
    for key in args.dropFirst() { print(sensitive(key)) }
`
  // Pure geometry/label fixtures have no live desktop dependencies.
  const pureTests = 'func runModelTest() -> Bool { switch cmd {\n' + extraCase + 'default: return false\n}; return true }\n'
  fs.writeFileSync(main, source.replace('CancelSignal.install()', pureTests + 'if runModelTest() { exit(0) }\nCancelSignal.install()'))
  fs.writeFileSync(shim, `import AppKit
import ApplicationServices
func CGSessionCopyCurrentDictionary() -> CFDictionary? {
    if ProcessInfo.processInfo.environment["DSH_TEST_LOCKED"] == "1" { return ["CGSSessionScreenIsLocked":true] as CFDictionary }
    // A denied-only test exercises the permission gate independently of the host lock.
    if ProcessInfo.processInfo.environment["DSH_TEST_DENIED"] == "1" { return ["CGSSessionScreenIsLocked":false] as CFDictionary }
    return CoreGraphics.CGSessionCopyCurrentDictionary()
}
func AXIsProcessTrusted() -> Bool {
    ProcessInfo.processInfo.environment["DSH_TEST_DENIED"] != "1" && ApplicationServices.AXIsProcessTrusted()
}
func CGPreflightScreenCaptureAccess() -> Bool { false }
func CGWindowListCopyWindowInfo(_ options: CGWindowListOption, _ id: CGWindowID) -> CFArray? {
    if CommandLine.arguments.dropFirst().first == "test-window-titles" {
        let row: [String:Any] = [kCGWindowOwnerPID as String:pid_t(123),kCGWindowNumber as String:1234,
            kCGWindowLayer as String:0,kCGWindowOwnerName as String:"Fixture",kCGWindowName as String:"Private title",
            kCGWindowBounds as String:CGRect(x:5,y:5,width:140,height:50).dictionaryRepresentation]
        return [row] as CFArray
    }
    if CommandLine.arguments.dropFirst().first == "test-wait-modal-guard" {
        let mode = CommandLine.arguments.last
        let w10: [String:Any] = [kCGWindowOwnerPID as String:pid_t(41),kCGWindowNumber as String:10,
            kCGWindowLayer as String:0,kCGWindowOwnerName as String:"Fixture",
            kCGWindowBounds as String:CGRect(x:10,y:10,width:400,height:300).dictionaryRepresentation]
        let w11: [String:Any] = [kCGWindowOwnerPID as String:pid_t(41),kCGWindowNumber as String:11,
            kCGWindowLayer as String:0,kCGWindowOwnerName as String:"Fixture",
            kCGWindowBounds as String:CGRect(x:60,y:60,width:240,height:140).dictionaryRepresentation]
        if mode == "reappear-claimed" || mode == "cross-pid-claimed" {
            let w12: [String:Any] = [kCGWindowOwnerPID as String:pid_t(mode == "cross-pid-claimed" ? 42 : 41),kCGWindowNumber as String:12,
                kCGWindowLayer as String:0,kCGWindowOwnerName as String:"Fixture",
                kCGWindowBounds as String:CGRect(x:120,y:90,width:240,height:140).dictionaryRepresentation]
            return [w10, w11, w12] as CFArray
        }
        return [w10, w11] as CFArray
    }
    let rows = CoreGraphics.CGWindowListCopyWindowInfo(options,id) as? [[String:Any]] ?? []
    return rows.map { row in row.filter { $0.key != kCGWindowName as String } } as CFArray
}
func AXObserverAddNotification(_ observer: AXObserver, _ element: AXUIElement, _ name: CFString, _ info: UnsafeMutableRawPointer?) -> AXError {
    if let log = ProcessInfo.processInfo.environment["DSH_TEST_OBSERVER_LOG"] {
        observerEvent(log, "add", element)
        if !registeredForTest { Thread.sleep(forTimeInterval:0.55); registeredForTest = true }
        return .success
    }
    return .notificationUnsupported
}
var registeredForTest = false
var deadlines: [(AXUIElement, Float)] = []
@discardableResult
func AXUIElementSetMessagingTimeout(_ el: AXUIElement, _ timeout: Float) -> AXError {
    if ProcessInfo.processInfo.environment["DSH_TEST_OBSERVER_LOG"] != nil {
        deadlines.removeAll { CFEqual($0.0,el) }
        deadlines.append((el,timeout))
    }
    return ApplicationServices.AXUIElementSetMessagingTimeout(el,timeout)
}
func observerEvent(_ log: String, _ action: String, _ el: AXUIElement) {
    if let f = FileHandle(forWritingAtPath:log) {
        f.seekToEndOfFile()
        let timeout = deadlines.last { CFEqual($0.0,el) }?.1 ?? 0
        f.write(Data((action+" "+String(timeout)+"\\n").utf8))
        f.closeFile()
    }
}
@discardableResult
func AXObserverRemoveNotification(_ observer: AXObserver, _ el: AXUIElement, _ name: CFString) -> AXError {
    if let log = ProcessInfo.processInfo.environment["DSH_TEST_OBSERVER_LOG"] {
        observerEvent(log,"remove",el)
        return .cannotComplete
    }
    return ApplicationServices.AXObserverRemoveNotification(observer,el,name)
}
func isProbe(_ el: AXUIElement) -> Bool {
    var id: CFTypeRef?
    _ = ApplicationServices.AXUIElementCopyAttributeValue(el, "AXIdentifier" as CFString, &id)
    return id as? String == "scan-probe"
}
func AXUIElementCopyAttributeValue(_ el: AXUIElement, _ name: CFString, _ out: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
    let testCmd = CommandLine.arguments.dropFirst().first
    if testCmd == "test-field-metadata" {
        if name as String == "AXTitle" { out.pointee = "Profile name" as CFString; return .success }
        if name as String == "AXHelp" && CommandLine.arguments.last == "unreadable" { return .cannotComplete }
        return .attributeUnsupported
    }
    if testCmd == "test-group-slots" {
        var p: pid_t = 0
        AXUIElementGetPid(el, &p)
        let k = name as String
        if (1001...1004).contains(p) {
            if k == "AXRole" { out.pointee = "AXGroup" as CFString; return .success }
            if k == "AXChildren" {
                let mode = CommandLine.arguments.last
                if mode == "unreadable" && p == 1002 { return .cannotComplete }
                if mode == "deep" && p == 1002 {
                    out.pointee = [AXUIElementCreateApplication(1301)] as CFArray
                    return .success
                }
                out.pointee = [AXUIElementCreateApplication(p + 100), AXUIElementCreateApplication(p + 200)] as CFArray
                return .success
            }
            return .attributeUnsupported
        }
        if (1301...1307).contains(p) {
            if k == "AXRole" { out.pointee = "AXGroup" as CFString; return .success }
            if k == "AXChildren" {
                out.pointee = [AXUIElementCreateApplication(p < 1307 ? p + 1 : 1102)] as CFArray
                return .success
            }
            return .attributeUnsupported
        }
        if (1101...1104).contains(p) {
            if k == "AXRole" { out.pointee = "AXTextField" as CFString; return .success }
            if k == "AXValue" { out.pointee = "7" as CFString; return .success }
            if k == "AXPosition" {
                var pt = CGPoint(x: Double((p - 1101) * 44), y: 20)
                out.pointee = AXValueCreate(.cgPoint, &pt)
                return .success
            }
            if k == "AXSize" {
                var sz = CGSize(width: 36, height: 28)
                out.pointee = AXValueCreate(.cgSize, &sz)
                return .success
            }
            return .attributeUnsupported
        }
        if (1201...1204).contains(p) {
            if k == "AXRole" { out.pointee = "AXStaticText" as CFString; return .success }
            if k == "AXValue" { out.pointee = "helper" as CFString; return .success }
            return .attributeUnsupported
        }
        return .attributeUnsupported
    }
    if testCmd == "test-wait-modal-guard" {
        var p: pid_t = 0
        AXUIElementGetPid(el, &p)
        let k = name as String
        let mode = CommandLine.arguments.last
        if p == 41 {
            if k == "AXWindows" {
                let wins: [AXUIElement]
                if mode == "unverified" { wins = [AXUIElementCreateApplication(2010)] }
                else if mode == "reappear-claimed" {
                    wins = [AXUIElementCreateApplication(2010), AXUIElementCreateApplication(2011), AXUIElementCreateApplication(2012)]
                } else {
                    wins = [AXUIElementCreateApplication(2010), AXUIElementCreateApplication(2011)]
                }
                out.pointee = wins as CFArray
                return .success
            }
            return .attributeUnsupported
        }
        if p == 42 && mode == "cross-pid-claimed" {
            if k == "AXWindows" { out.pointee = [AXUIElementCreateApplication(2012)] as CFArray; return .success }
            return .attributeUnsupported
        }
        if p == 2010 || p == 2011 || p == 2012 {
            if k == "AXRole" { out.pointee = "AXWindow" as CFString; return .success }
            if k == "AXModal" {
                if mode == "modal-error" && p == 2011 { return .cannotComplete }
                out.pointee = (mode == "modal" && p == 2011) as CFBoolean
                return .success
            }
            if k == "AXPosition" {
                var pt = p == 2010 ? CGPoint(x: 10, y: 10) : (p == 2011 ? CGPoint(x: 60, y: 60) : CGPoint(x: 120, y: 90))
                out.pointee = AXValueCreate(.cgPoint, &pt)
                return .success
            }
            if k == "AXSize" {
                var sz = p == 2010 ? CGSize(width: 400, height: 300) : CGSize(width: 240, height: 140)
                out.pointee = AXValueCreate(.cgSize, &sz)
                return .success
            }
            if k == "AXChildren" || k == "AXSheets" { out.pointee = [] as CFArray; return .success }
            return .attributeUnsupported
        }
        return .attributeUnsupported
    }
    if registeredForTest && name as String == "AXTitle" && isProbe(el) {
        out.pointee = "Last sample match" as CFString
        return .success
    }
    if name as String == "AXRole", isProbe(el), ProcessInfo.processInfo.environment["DSH_TEST_MISSING_ROLE"] == "1" { return .attributeUnsupported }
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

test('关闭标题后即使 WindowServer 提供私有标题也只返回空串', {skip:!enabled}, () => {
  assert.deepEqual(execFileSync(deniedBin,['test-window-titles'],{encoding:'utf8'}).trim().split('\n'),['[""]','["Private title"]'])
})

test('可读普通输入保留名称，安全分类所需属性读取失败时遮蔽', {skip:!enabled}, () => {
  for (const [mode, expected] of [['readable','false Profile name'],['unreadable','true ••••']]) {
    assert.equal(execFileSync(deniedBin,['test-field-metadata',mode],{encoding:'utf8'}).trim(),expected)
  }
})

test('原生分类器遮住相邻静态值和整排短格，几何读取不全时保守处理', {skip: !enabled}, () => {
  assert.deepEqual(execFileSync(deniedBin,['test-form-rules'],{encoding:'utf8'}).trim().split('\n'),[
    '[1, 3, 4, 5, 6]', '[3, 4, 5, 6, 7, 8]', '[true, true, true, true, false]',
  ])
  for (const mode of ['wrapped', 'unreadable', 'deep']) {
    assert.equal(execFileSync(deniedBin,['test-group-slots',mode],{encoding:'utf8'}).trim(), '[0, 1, 2, 3]', mode)
  }
  for (const mode of ['modal', 'unverified', 'modal-error']) {
    assert.match(execFileSync(deniedBin,['test-wait-modal-guard',mode],{encoding:'utf8'}).trim(), /^UNEXPECTED_WINDOW pid=41 windowId=11$/, mode)
  }
  for (const mode of ['reappear-claimed', 'cross-pid-claimed']) {
    assert.equal(execFileSync(deniedBin,['test-wait-modal-guard',mode],{encoding:'utf8'}).trim(), 'ALLOWED 12', mode)
  }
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
    const waitPublished = async (...ids) => {
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const list = (await ask('winlist')).windows.filter(w => w.pid === pid).map(w => w.windowId)
        if (ids.every(id => list.includes(id))) return
        await new Promise(resolve => setTimeout(resolve, 30))
      }
    }
    await waitPublished(win, canvas)
    const fixtureCommand = async (cmd, ack) => {
      const response = once(lines, 'line')
      child.stdin.write(cmd+'\n')
      assert.equal((await response)[0], ack)
    }
    for (const [flags, code] of [[{DSH_TEST_LOCKED:'1',DSH_TEST_DENIED:'1'},'SESSION_LOCKED'],[{DSH_TEST_DENIED:'1'},'AX_DENIED']]) {
      const ops = ['observe','act','menu','wait','batchStart'].map((op,id) => JSON.stringify({op,id,pid,windowId:win,ref:'invalid'}))
      const replies = execFileSync(deniedBin, ['serve'], {env:{...process.env,...flags},encoding:'utf8',input:ops.join('\n')+'\n'}).trim().split('\n').map(JSON.parse)
      assert.deepEqual(replies.map(r=>r.code),ops.map(()=>code))
    }
    restricted = engineClient(() => ({bin:deniedBin,key:deniedBin}))
    const sparseAX = await restricted.request({op:'observe',pid,windowId:canvas}, session)
    assert.equal(sparseAX.source,'ax')
    assert.match(sparseAX.text,/屏幕录制权限并重启 DSH/)
    const normalAX = JSON.parse(execFileSync(deniedBin,['serve'],{encoding:'utf8',env:{...process.env,DSH_TEST_MISSING_ROLE:'1'},
      input:JSON.stringify({id:1,op:'observe',pid,windowId:win})+'\n'}))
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
    const observerLog = path.join(dir,'observer.log')
    fs.writeFileSync(observerLog,'')
    const bounded = execFileSync(deniedBin,['serve'],{encoding:'utf8',timeout:5000,
      env:{...process.env,DSH_TEST_OBSERVER_LOG:observerLog},input:[
        {op:'wait',pid,windowId:win,text:'Last sample match',timeoutMs:400},{op:'status'},
      ].map(q=>JSON.stringify(q)).join('\n')+'\n'}).trim().split('\n').map(JSON.parse)
    assert.equal(bounded[0].matched,true,JSON.stringify(bounded))
    assert.equal(bounded[1].engineProtocol,'2')
    const events = fs.readFileSync(observerLog,'utf8').trim().split('\n')
    assert.ok(events.some(e=>e.startsWith('add ')) && events.some(e=>e.startsWith('remove ')))
    assert.ok(events.every(e=>Number(e.split(' ')[1])===0.15),String(events))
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
    const named = name => observation.text.split('\n').find(l=>l.includes(name)).match(/^\[(r\d+)\]/)[1]
    const wait = args => desktop('wait',{...target,timeoutMs:4000,...args})
    const initial = await ask('wait',{windowTitle:'DSH AX fixture'})
    assert.equal(initial.via,'immediate')
    assert.equal(initial.elapsedMs,0)
    assert.ok(initial.snapshotId)
    await fixtureCommand('later-title','scheduled')
    assert.match((await wait({windowTitle:'Renamed fixture'})).text,/axObserver/)
    await fixtureCommand('later-show','scheduled')
    assert.match((await wait({text:'Late caption'})).text,/已找到/)
    await fixtureCommand('later-hide','scheduled')
    assert.match((await wait({text:'Late caption',gone:true})).text,/已消失/)
    await fixtureCommand('later-show','scheduled')
    const polled = await restricted.request({...target,op:'wait',text:'Late caption',timeoutMs:4000},session)
    assert.equal(polled.via,'poll')
    await fixtureCommand('later-toggle','scheduled')
    assert.match((await wait({ref:named('Fixture toggle'),state:{checked:true,enabled:true}})).text,/状态条件已满足/)
    for (const secret of ['must-never-appear','Blueberry479','plaintext-token-fixture']) {
      await assert.rejects(wait({query:secret,timeoutMs:220}), e=>e.code === 'WAIT_TIMEOUT' && !e.message.includes(secret))
    }
    for (const value of ['Blueberry479','incorrect']) {
      await assert.rejects(ask('wait',{ref:pinRef,snapshotId:s.snapshotId,state:{value},gone:true}),/SENSITIVE_VALUE/)
    }
    await fixtureCommand('later-popup','scheduled')
    const appeared = await ask('wait',{newWindow:true,timeoutMs:4000})
    assert.equal(appeared.title,'Fixture dialog')
    assert.notEqual(appeared.windowId,win)
    await fixtureCommand('dismiss','dismissed')
    const batch = steps => desktop('batch',{...target,steps})
    const fillStep = {op:'fill',ref:named('Fixture field'),value:'Batch result'}
    const checked = await batch([fillStep,{op:'click',ref:named('Inset')},{op:'wait',text:'Batch result'}])
    assert.match(checked.text,/3\/3 ✓ wait/)
    assert.match(checked.text,/\[~\].*Batch result/)
    assert.equal(checked.text.match(/尾随观察/g)?.length,1)
    await fixtureCommand('main','main')
    const menuWait = await batch([{op:'menu',path:'Fixture > Open fixture'},{op:'wait',newWindow:true,timeoutMs:500}])
    assert.match(menuWait.text,/2\/2 ✓ wait[\s\S]*immediate/,menuWait.text)
    await fixtureCommand('dismiss','dismissed')
    const silentTitles = await ask('winlist',{titles:false})
    assert.ok(silentTitles.windows.length > 0 && silentTitles.windows.every(w=>w.title === ''))

    const formAck = once(lines,'line')
    child.stdin.write('privacy\n')
    const form = Number((await formAck)[0].match(/^form (\d+)$/)[1])
    await waitPublished(form)
    const privateTarget = {pid,windowId:form}
    const secretChars = /[ξζλψ]|Pineapple-521/
    const formObservation = await ask('observe',{windowId:form,captions:true,axOnly:true})
    assert.doesNotMatch(formObservation.text,secretChars)
    const inputs = formObservation.text.split('\n').filter(l=>l.includes('AXTextField'))
    assert.equal(inputs.length,8,formObservation.text)
    assert.ok(inputs.every(l=>l.includes('value=••••')))
    for (const line of inputs) {
      await assert.rejects(ask('wait',{windowId:form,ref:line.match(/^\[(r\d+)\]/)[1],snapshotId:formObservation.snapshotId,
        state:{value:'ξ'},timeoutMs:0}),/SENSITIVE_VALUE/)
    }
    for (const condition of [{query:'ξ'}, {text:'Pineapple-521'}]) {
      await assert.rejects(ask('wait',{windowId:form,...condition,timeoutMs:50}), e=>e.code==='WAIT_TIMEOUT' && !secretChars.test(e.message))
    }
    const captionWait = await ask('wait',{windowId:form,text:'Public caption'})
    const diff = await ask('observe',{windowId:form,since:captionWait.snapshotId,axOnly:true})
    assert.doesNotMatch(diff.diff,/\[-\]|Public caption|Pineapple-521|[ξζλψ]/)
    const formTool = await desktop('observe',privateTarget)
    const fields = formTool.text.split('\n').filter(l=>l.includes('AXTextField'))
    const rowA = fields[0].match(/^\[(r\d+)\]/)[1], rowB = fields[7].match(/^\[(r\d+)\]/)[1]
    const across = await desktop('batch',{...privateTarget,steps:[
      {op:'click',ref:rowA,action:'focus',observe:'diff'}, {op:'fill',ref:rowB,value:'ψ'},
    ]})
    assert.match(across.text,/2\/2 ✓ fill/,across.text)
    assert.doesNotMatch(across.text,secretChars)
    const dialog = formTool.text.match(/\[(r\d+)\] AXButton «Attach dialog»/)[1]
    for (const role of ['dialog','sheet']) {
      if (role === 'sheet') await fixtureCommand('use-sheet','sheet ready')
      const inWindow = await desktop('batch',{...privateTarget,steps:[
        {op:'click',ref:dialog}, {op:'fill',ref:rowB,value:'Never sent'},
      ]})
      assert.match(inWindow.text,new RegExp('UNEXPECTED_WINDOW：pid='+pid+' windowId='+form),inWindow.text)
      assert.doesNotMatch(inWindow.text,/✓ fill/)
    }
    await fixtureCommand('hide-form','form hidden')
    await fixtureCommand('replace-probe','replaced')
    const stopped = await batch([fillStep,{op:'click',ref:named('Fixture probe')},{...fillStep,value:'Never sent'}])
    assert.match(stopped.text,/1\/3 ✓ fill/)
    assert.match(stopped.text,/2\/3 ✗ click：STALE_REF/)
    const popup = await batch([{op:'click',ref:named('Open fixture dialog')},{...fillStep,value:'Never sent'}])
    assert.match(popup.text,/UNEXPECTED_WINDOW/)
    assert.match(popup.text,/windowId=/)
    await fixtureCommand('dismiss','dismissed')
    const live = await desktop('observe',target)
    assert.match(live.text,/Batch result/)
    assert.doesNotMatch(live.text,/Never sent/)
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
    const gone = await ask('wait',{ref:trigger,snapshotId:s.snapshotId,state:{enabled:true},gone:true})
    assert.equal(gone.matched,true)
    await assert.rejects(ask('wait',{ref:trigger,snapshotId:s.snapshotId,state:{enabled:true}}),/STALE_REF/)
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
    const stoppedProcess = ask('wait',{query:'Unseen fixture',timeoutMs:10000})
    setTimeout(()=>child.stdin.end(),350)
    await assert.rejects(stoppedProcess,{code:'PROCESS_EXITED'})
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
