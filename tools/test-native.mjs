// DSH_CU_NATIVE_UI=1 adds a private AppKit window. No input is sent to existing apps.
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { before, after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { engineClient } from '../plugin/engine-client.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const bin = path.join(root, 'plugin/bin/dsh-cu')
const enabled = process.platform === 'darwin'
const nativeUI = enabled && process.env.DSH_CU_NATIVE_UI === '1'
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
  assert.deepEqual(execFileSync(bin, ['features'], { encoding: 'utf8' }).trim().split('\n'), [
    'window-shot', 'serve-v3', 'wait-v1', 'batch-v1', 'input-v1', 'verify-v1', 'drill-v1', 'winstate-v1', 'captions-v1',
  ])
  for (const file of [bin,path.join(path.dirname(bin),'dsh-cursor-overlay')]) {
    assert.deepEqual(execFileSync('lipo',['-archs',file],{encoding:'utf8'}).trim().split(/\s+/).sort(),['arm64','x86_64'])
  }
  const status = JSON.parse(execFileSync(bin,['status']))
  assert.equal(status.caps.length,9)
  assert.ok(status.caps.includes('captions-v1'))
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
  // Run the real collector, budgets and snapshot comparison with only AX I/O stubbed.
  // Each line supplies the next tree and request, so CF identity survives value changes.
  const captionTests = String.raw`
extension DesktopService {
    func testCaptions() {
        serial = 1000 // Deterministic line lengths for character budget tests.
        while let line = readLine() {
            do {
                var request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as! JSON
                CaptionTree.load(request.removeValue(forKey: "nodes") as! [JSON])
                if let i = request["since"] as? Int { request["since"] = snapshots[i].id }
                if let i = request["snapshotId"] as? Int { request["snapshotId"] = snapshots[i].id }
                if let i = request["rootRef"] as? Int { request["rootRef"] = snapshots[i].containers.first?.ref }
                request["pid"] = Int(getpid())
                request["op"] = request["op"] ?? "observe"
                request["noCursor"] = true
                request["axOnly"] = true
                var result = try handle(request)
                result["maxReads"] = CaptionTree.reads.values.max() ?? 0
                if request["inspect"] as? Bool == true {
                    let target = try DesktopTarget(request)
                    let scan = WindowScan(root: target.root, target: target.window, menu:false, finder:false)
                    result["maskCount"] = scan.masks.count
                    result["sparse"] = scan.sparse
                }
                print(jsonLine(result))
            } catch let e as ServiceError { print(jsonLine(["code":e.code,"message":e.message])) }
              catch { fail(String(describing:error)) }
        }
    }
}
`

  const captionShim = String.raw`
import AppKit
import ApplicationServices
enum CaptionTree {
    static let active = CommandLine.arguments.dropFirst().first == "test-captions"
    static var nodes = [pid_t:JSON](), reads = [pid_t:Int]()
    static func load(_ rows: [JSON]) {
        reads = [:]
        nodes = Dictionary(uniqueKeysWithValues: rows.map { ($0["id"] as! pid_t, $0) })
    }
    static func id(_ el: AXUIElement) -> pid_t {
        var pid: pid_t = 0
        AXUIElementGetPid(el, &pid)
        return pid
    }
    static func node(_ el: AXUIElement) -> JSON { nodes[id(el)]! }
    static func children(_ el: AXUIElement) -> [pid_t] { node(el)["children"] as? [pid_t] ?? [] }
    static func attribute(_ el: AXUIElement, _ key: String, _ out: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
        guard let row = nodes[id(el)] else { return .attributeUnsupported }
        if row["unreadable"] as? String == key { return .cannotComplete }
        switch key {
        case "AXChildren":
            out.pointee = children(el).map { AXUIElementCreateApplication($0) } as CFArray
        case "AXPosition":
            if row["noFrame"] as? Bool == true { return .noValue }
            var p = CGPoint(x:row["x"] as? Int ?? 10, y:row["y"] as? Int ?? 10)
            out.pointee = AXValueCreate(.cgPoint, &p)
        case "AXSize":
            var s = CGSize(width:80, height:20)
            out.pointee = AXValueCreate(.cgSize, &s)
        case "AXTitleUIElement", "AXParent":
            guard let pid = row[key] as? pid_t else { return .attributeUnsupported }
            out.pointee = AXUIElementCreateApplication(pid)
        default:
            if key == "AXValue" { reads[id(el),default:0] += 1 }
            guard let value = row[key] else { return .attributeUnsupported }
            out.pointee = value as AnyObject
        }
        return .success
    }
}
func AXUIElementGetAttributeValueCount(_ el: AXUIElement, _ name: CFString, _ count: UnsafeMutablePointer<CFIndex>) -> AXError {
    guard CaptionTree.active else { return ApplicationServices.AXUIElementGetAttributeValueCount(el, name, count) }
    count.pointee = CaptionTree.node(el)["failure"] as? String == "nodes" ? 2501 : CaptionTree.children(el).count
    return .success
}
func AXUIElementCopyAttributeValues(_ el: AXUIElement, _ name: CFString, _ offset: CFIndex, _ take: CFIndex,
                                    _ items: UnsafeMutablePointer<CFArray?>) -> AXError {
    guard CaptionTree.active else { return ApplicationServices.AXUIElementCopyAttributeValues(el, name, offset, take, items) }
    items.pointee = CaptionTree.children(el).dropFirst(offset).prefix(take).map { AXUIElementCreateApplication($0) } as CFArray
    return .success
}
func AXUIElementIsAttributeSettable(_ el: AXUIElement, _ name: CFString, _ value: UnsafeMutablePointer<DarwinBoolean>) -> AXError {
    guard CaptionTree.active else { return ApplicationServices.AXUIElementIsAttributeSettable(el, name, value) }
    value.pointee = false
    return .success
}
`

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
case "test-captions":
    DesktopService().testCaptions()
case "test-watcher":
    let timer = AXUIElementCreateApplication(5101), display = AXUIElementCreateApplication(5102)
    let watcher = ChangeWatcher(getpid(), sources:[timer])
    defer { watcher.close(removeNotifications:false) }
    for (count, source, name) in [(1,timer,"AXValueChanged"), (2,display,"AXValueChanged"), (1,timer,"AXTitleChanged")] {
        CFRunLoopPerformBlock(CFRunLoopGetCurrent(), CFRunLoopMode.defaultMode.rawValue) {
            for _ in 0..<count { sendTestEvent(timer,"AXValueChanged") }
        }
        watcher.prepare()
        sendTestEvent(source,name)
        print(watcher.evidence)
    }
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
case "test-menu-guard":
    let app = AXUIElementCreateApplication(4100)
    for (label, target, allow) in [
        ("apple", AXUIElementCreateApplication(4103), false),
        ("apple-allow", AXUIElementCreateApplication(4103), true),
        ("quit", AXUIElementCreateApplication(4106), false),
        ("hide-others", AXUIElementCreateApplication(4107), false),
        ("save", AXUIElementCreateApplication(4108), false),
        ("vkey-quit", AXUIElementCreateApplication(4109), false),
        ("glyph-force-quit", AXUIElementCreateApplication(4110), false),
    ] {
        do {
            try guardMenuItem(target, app: app, pid: 4100, allow: allow)
            print(label, "ALLOW")
        } catch let e as ServiceError {
            print(label, e.code)
        } catch {
            print(label, "ERR")
        }
    }
case "test-secure-count":
    let bullet = secureCharCount(AXUIElementCreateApplication(4201), subrole: "AXSecureTextField", selection: nil)
    let plain = secureCharCount(AXUIElementCreateApplication(4202), subrole: "AXSecureTextField", selection: NSRange(location: 0, length: 4))
    let secretNonSecure = secureCharCount(AXUIElementCreateApplication(4201), subrole: "", selection: NSRange(location: 0, length: 6))
    let emptyVal = secureCharCount(AXUIElementCreateApplication(4203), subrole: "AXSecureTextField", selection: NSRange(location: 0, length: 5))
    print(bullet?.count ?? -1, bullet?.exact ?? false)
    print(plain?.count ?? -1, plain?.exact ?? false)
    print(secretNonSecure?.count ?? -1, secretNonSecure?.exact ?? false)
    print(emptyVal?.count ?? -1, emptyVal?.exact ?? false)
`
  // Pure geometry/label fixtures have no live desktop dependencies.
  const pureTests = captionTests + 'func runModelTest() -> Bool { switch cmd {\n' + extraCase + 'default: return false\n}; return true }\n'
  fs.writeFileSync(main, source
    .replace('if prepare { ChromiumAccessibility.prepare(app) }', 'if CaptionTree.active { return AXUIElementCreateApplication(5100) }\n    $&')
    .replace('CancelSignal.install()', pureTests + 'if runModelTest() { exit(0) }\nCancelSignal.install()'))
  fs.writeFileSync(shim, captionShim + `import AppKit
import ApplicationServices
func CGSessionCopyCurrentDictionary() -> CFDictionary? {
    if CaptionTree.active { return ["CGSSessionScreenIsLocked":false] as CFDictionary }
    if ProcessInfo.processInfo.environment["DSH_TEST_LOCKED"] == "1" { return ["CGSSessionScreenIsLocked":true] as CFDictionary }
    // A denied-only test exercises the permission gate independently of the host lock.
    if ProcessInfo.processInfo.environment["DSH_TEST_DENIED"] == "1" || ProcessInfo.processInfo.environment["DSH_TEST_NO_DESKTOP"] == "1" {
        return ["CGSSessionScreenIsLocked":false] as CFDictionary
    }
    return CoreGraphics.CGSessionCopyCurrentDictionary()
}
func AXIsProcessTrusted() -> Bool {
    if CaptionTree.active { return true }
    if ProcessInfo.processInfo.environment["DSH_TEST_DENIED"] == "1" { return false }
    return ProcessInfo.processInfo.environment["DSH_TEST_NO_DESKTOP"] == "1" || ApplicationServices.AXIsProcessTrusted()
}
func CGPreflightScreenCaptureAccess() -> Bool { false }
func CGWindowListCopyWindowInfo(_ options: CGWindowListOption, _ id: CGWindowID) -> CFArray? {
    if CaptionTree.active {
        let window: JSON = [kCGWindowOwnerPID as String:getpid(), kCGWindowNumber as String:1,
            kCGWindowLayer as String:0, kCGWindowName as String:"Fixture",
            kCGWindowBounds as String:CGRect(x:0,y:0,width:1200,height:900).dictionaryRepresentation]
        return [window] as CFArray
    }
    if ProcessInfo.processInfo.environment["DSH_TEST_NO_DESKTOP"] == "1" { return [] as CFArray }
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
var testCallback: AXObserverCallback?
var sendTestEvent: (AXUIElement,String) -> Void = { _,_ in fatalError("missing test registration") }
func AXObserverCreate(_ pid: pid_t, _ callback: @escaping AXObserverCallback, _ observer: UnsafeMutablePointer<AXObserver?>) -> AXError {
    if CommandLine.arguments.last == "test-watcher" { testCallback = callback }
    return ApplicationServices.AXObserverCreate(pid,callback,observer)
}
func AXObserverAddNotification(_ observer: AXObserver, _ element: AXUIElement, _ name: CFString, _ info: UnsafeMutableRawPointer?) -> AXError {
    if let callback = testCallback {
        sendTestEvent = { source, event in callback(observer,source,event as CFString,info) }
        return .success
    }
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
    if testCmd == "test-captions" { return CaptionTree.attribute(el, name as String, out) }
    if ProcessInfo.processInfo.environment["DSH_TEST_NO_DESKTOP"] == "1" {
        var pid: pid_t = 0
        AXUIElementGetPid(el, &pid)
        if let minimizedPid = ProcessInfo.processInfo.environment["DSH_TEST_MINIMIZED_PID"].flatMap(pid_t.init) {
            if pid == minimizedPid && name as String == "AXWindows" {
                out.pointee = [AXUIElementCreateApplication(2010)] as CFArray
                return .success
            }
            if pid == 2010 && name as String == "AXMinimized" {
                out.pointee = kCFBooleanTrue
                return .success
            }
        }
        return .attributeUnsupported
    }
    if testCmd == "test-menu-guard" {
        var p: pid_t = 0
        AXUIElementGetPid(el, &p)
        let k = name as String
        switch (p, k) {
        case (4100, "AXMenuBar"): out.pointee = AXUIElementCreateApplication(4101); return .success
        case (4101, "AXRole"): out.pointee = "AXMenuBar" as CFString; return .success
        case (4101, "AXChildren"): out.pointee = [AXUIElementCreateApplication(4102), AXUIElementCreateApplication(4105)] as CFArray; return .success
        case (4102, "AXRole"): out.pointee = "AXMenuBarItem" as CFString; return .success
        case (4102, "AXParent"): out.pointee = AXUIElementCreateApplication(4101); return .success
        case (4103, "AXRole"): out.pointee = "AXMenuItem" as CFString; return .success
        case (4103, "AXParent"): out.pointee = AXUIElementCreateApplication(4102); return .success
        case (4105, "AXRole"): out.pointee = "AXMenuBarItem" as CFString; return .success
        case (4105, "AXParent"): out.pointee = AXUIElementCreateApplication(4101); return .success
        case (4106, "AXRole"), (4107, "AXRole"), (4108, "AXRole"), (4109, "AXRole"), (4110, "AXRole"): out.pointee = "AXMenuItem" as CFString; return .success
        case (4106, "AXParent"), (4107, "AXParent"), (4108, "AXParent"), (4109, "AXParent"), (4110, "AXParent"): out.pointee = AXUIElementCreateApplication(4105); return .success
        case (4106, "AXMenuItemCmdChar"): out.pointee = "Q" as CFString; return .success
        case (4106, "AXMenuItemCmdModifiers"): out.pointee = 0 as CFNumber; return .success
        case (4107, "AXMenuItemCmdChar"): out.pointee = "H" as CFString; return .success
        case (4107, "AXMenuItemCmdModifiers"): out.pointee = 2 as CFNumber; return .success
        case (4108, "AXMenuItemCmdChar"): out.pointee = "S" as CFString; return .success
        case (4108, "AXMenuItemCmdModifiers"): out.pointee = 0 as CFNumber; return .success
        case (4109, "AXMenuItemCmdVirtualKey"): out.pointee = 12 as CFNumber; return .success
        case (4109, "AXMenuItemCmdModifiers"): out.pointee = 0 as CFNumber; return .success
        case (4110, "AXMenuItemCmdGlyph"): out.pointee = 27 as CFNumber; return .success
        case (4110, "AXMenuItemCmdModifiers"): out.pointee = 2 as CFNumber; return .success
        default: return .attributeUnsupported
        }
    }
    if testCmd == "test-secure-count" {
        var p: pid_t = 0
        AXUIElementGetPid(el, &p)
        let k = name as String
        if k == "AXNumberOfCharacters" { return .attributeUnsupported }
        if p == 4201 && k == "AXValue" { out.pointee = String(repeating: "\\u{F79A}", count: 10) as CFString; return .success }
        if p == 4202 && k == "AXValue" { out.pointee = "plaintext!" as CFString; return .success }
        if p == 4203 && k == "AXValue" { out.pointee = "" as CFString; return .success }
        return .attributeUnsupported
    }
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
    if CaptionTree.active {
        guard action as String == "AXPress", let changes = CaptionTree.node(el)["onPress"] as? [JSON] else { return .actionUnsupported }
        for row in changes { CaptionTree.nodes[row["id"] as! pid_t] = row }
        return .success
    }
    if let log = ProcessInfo.processInfo.environment["DSH_TEST_MENU_LOG"],
       let file = FileHandle(forWritingAtPath:log) {
        file.seekToEndOfFile()
        file.write(Data(((action as String) + "\\n").utf8))
        file.closeFile()
    }
    return ApplicationServices.AXUIElementPerformAction(el, action)
}
func AXUIElementCopyActionNames(_ el: AXUIElement, _ out: UnsafeMutablePointer<CFArray?>) -> AXError {
    if CaptionTree.active {
        let node = CaptionTree.node(el)
        if node["failure"] as? String == "time" { ScanClock.deadline = 0 }
        if node["failure"] as? String == "once" {
            CaptionTree.nodes[CaptionTree.id(el)]?.removeValue(forKey:"failure")
            return .cannotComplete
        }
        if node["failure"] as? String == "AX_UNAVAILABLE" { return .cannotComplete }
        out.pointee = (node["actions"] as? [String] ?? []) as CFArray
        return .success
    }
    if ProcessInfo.processInfo.environment["DSH_TEST_TIMEOUT"] == "1", isProbe(el) { return .cannotComplete }
    return ApplicationServices.AXUIElementCopyActionNames(el, out)
}
`)
  execFileSync('swiftc', [main, shim, '-o', out])
  return out
}

function captionSamples(...requests) {
  const input = requests.map(({rows, ...q}) => {
    const children = rows.filter(r => !r.AXParent).map(r => r.id)
    return JSON.stringify({nodes:[{id:5100, AXRole:'AXWindow', AXTitle:'Fixture', children}, ...rows.map(r => ({AXParent:5100,...r}))], ...q})
  }).join('\n') + '\n'
  return execFileSync(deniedBin, ['test-captions'], {input, encoding:'utf8'}).trim().split('\n').map(JSON.parse)
}
const caption = (id, AXValue, extra = {}) => ({id, AXRole:'AXStaticText', AXValue, ...extra})
const button = (id, AXTitle, extra = {}) => ({id, AXRole:'AXButton', AXTitle, x:500, y:id % 700, ...extra})
const indexedRows = r => r.text.split('\n').filter(line => / index=\d+$/.test(line))
const readonlyRows = r => r.text.split('\n').filter(line => line.includes(' readonly=true'))

test('AX shim: 300 earlier captions cannot displace controls, cut lines, or consume indices', {skip:!enabled}, () => {
  const rows = [
    ...Array.from({length:300}, (_, i) => caption(5200+i, 'Reading ' + i)),
    ...Array.from({length:24}, (_, i) => button(5600+i, 'Button ' + i, {y:30*i})),
  ]
  const [auto, none, all, query, limited, small, smallNone, narrower] = captionSamples(
    {rows,maxChars:16000}, {rows,captions:false,maxChars:16000}, {rows,captions:true,maxChars:16000},
    {rows,query:'AXStaticText',maxChars:16000}, {rows,limit:30}, {rows,maxChars:75}, {rows,maxChars:75,captions:false},
    {rows,limit:24,since:0})
  assert.equal(auto.maxReads, 1)
  assert.deepEqual(indexedRows(auto), indexedRows(none))
  assert.deepEqual(indexedRows(all), indexedRows(none))
  assert.equal(indexedRows(auto).length, 24)
  indexedRows(auto).forEach((line, i) => assert.ok(line.endsWith(' index=' + (i+1))))
  assert.equal(readonlyRows(none).length, 0)
  for (const [result, count] of [[auto,20],[all,36],[query,60],[limited,6]]) {
    assert.equal(result.partial, false, result.text)
    assert.ok(result.text.includes('texts=' + count + '/300'))
    assert.equal(readonlyRows(result).length, count)
    assert.ok(readonlyRows(result).every(line => !line.includes('index=')))
    assert.equal(result.text.match(/部分只读文本已省略/g)?.length, 1)
  }
  assert.equal(small.truncatedReason, 'maxChars')
  assert.deepEqual(indexedRows(small), indexedRows(smallNone))
  assert.deepEqual(indexedRows(small), indexedRows(auto).slice(0,1))
  assert.equal(small.text.split('\n').at(-1), indexedRows(auto)[0])
  assert.equal(narrower.partial, false)
  assert.doesNotMatch(narrower.diff, /\[-\]/)
  assert.equal(narrower.controlDiff, false)
})

test('AX shim: numeric zero, safe value search, bound labels, independent text and sensitive neighbours', {skip:!enabled}, () => {
  const rows = [
    caption(5201,0), caption(5202,'4,736',{AXDescription:'Display'}), caption(5203,undefined,{AXTitle:'Named only'}),
    caption(5204,'  rESeT '), button(5205,'Reset',{AXTitleUIElement:5206}), caption(5206,'Bound label'),
    button(5207,'Amount',{AXValue:'9,812'}), caption(5208,'验证码',{x:10,y:300}),
    caption(5209,'Hidden sibling',{x:135,y:300}), button(5210,'Separator'),
    caption(5211,'Hidden nearby',{x:235,y:300}), caption(5212,'Public caption',{x:145,y:343}),
    button(5213,'Next'), caption(5214,'Password',{x:10,y:500}),
    {id:5215,AXRole:'AXScrollArea',x:200,y:500,children:[5216]},
    caption(5216,'Wrapped-private',{AXParent:5215,x:200,y:500}),
    button(5217,'Title',{AXValue:'sk-1234567890abcdefghijkl'}),
  ]
  const [auto, all, display, amount, named, ...hidden] = captionSamples(
    {rows}, {rows,captions:true}, {rows,query:'4,736'}, {rows,query:'9,812'}, {rows,query:'Named only'},
    ...['Hidden sibling','Hidden nearby','Wrapped-private','sk-12345'].map(query => ({rows,query})))
  assert.equal(auto.maxReads,1)
  assert.match(auto.text, /AXStaticText «0».*value=0 .*readonly=true/)
  assert.match(auto.text, /Public caption/)
  assert.doesNotMatch(auto.text, /Hidden|Wrapped-private|rESeT|Bound label|Named only|sk-12345/)
  assert.match(all.text, /Bound label/)
  assert.match(all.text, /rESeT/)
  assert.doesNotMatch(all.text, /Hidden sibling|Wrapped-private|sk-12345/)
  assert.match(display.text, /«Display».*value=4,736/)
  assert.match(amount.text, /«Amount».*value=9,812/)
  assert.match(named.text, /Named only.*readonly=true/)
  for (const result of hidden) assert.deepEqual(result.refs, [])
})

test('AX shim: incomplete physical scans block all automatic text and reject non-boolean flags', {skip:!enabled}, () => {
  for (const failure of ['time','nodes','AX_UNAVAILABLE']) {
    const rows = [caption(5201,'Before failure'),button(5202,'Run'),button(5203,'End',{failure})]
    const [blocked, query] = captionSamples({rows}, {rows,query:'Before failure'})
    for (const result of [blocked,query]) {
      assert.equal(result.truncatedReason, failure, result.text)
      assert.match(result.text, /texts=blocked/)
      assert.doesNotMatch(result.text, /Before failure|readonly=true/)
    }
    assert.match(blocked.text, /«Run».*index=1/)
  }
  for (const result of captionSamples(...[null,0,1,'true'].map(captions => ({rows:[],captions})))) {
    assert.equal(result.code, 'INVALID_REQUEST')
  }
})

test('AX shim: Reveal receipts and rootRef respect masks across sibling groups, even on deletion', {skip:!enabled}, () => {
  const groupA = {id:5200,AXRole:'AXGroup',AXTitle:'A',children:[5201]}
  const label = caption(5201,'API Key',{AXParent:5200,x:10,y:100})
  const groupB = {id:5300,AXRole:'AXGroup',AXTitle:'B',children:[5301,5302,5303,5304,5305,5306,5307,5308]}
  const value = caption(5302,'Orchid-729',{AXParent:5300,x:110,y:100})
  const trigger = button(5301,'Reveal',{AXParent:5300,actions:['AXPress']})
  const reveal = {...trigger,onPress:[{...trigger,AXValue:'shown'},{...value,AXValue:'Orchid-730'}]}
  const others = [5303,5304,5305,5306].map((id,i) => button(id,'Extra '+i,{AXParent:5300,y:300+i*35}))
  const rows = [groupA,label,groupB,reveal,value,...others,
    caption(5307,'Public reading',{AXParent:5300,x:380,y:100}),caption(5308,'Missing frame',{AXParent:5300,noFrame:true})]
  const press = {op:'act',ref:'r1001',snapshotId:0,observe:'diff',settleMs:0}
  const [base,receipt,limited,local,blocked] = captionSamples({rows}, {rows,...press},
    {rows,limit:1}, {rows,rootRef:3,snapshotId:3},
    {rows:rows.map(r => r === groupA ? {...r,failure:'AX_UNAVAILABLE'} : r),rootRef:3,snapshotId:3})
  assert.match(base.text,/\[r1001\] AXButton «Reveal»/)
  assert.match(receipt.text,/scope=local/)
  assert.match(receipt.diff,/\[~\].*Reveal.*value=shown/)
  assert.doesNotMatch(receipt.diff,/Orchid-|Missing frame/)
  assert.match(limited.text,/AXGroup «B» unread/)
  assert.match(local.text,/scope=local rootRef=/)
  assert.match(local.text,/Public reading/)
  assert.match(blocked.text,/texts=blocked/)
  assert.doesNotMatch(blocked.text,/Public reading/)
  for (const sample of [base,receipt,limited,local,blocked]) assert.doesNotMatch(JSON.stringify(sample),/Orchid-|Missing frame/)

  // Only the prior snapshot has a caption. A newly sensitive label protects its deletion.
  const before = [groupA,{...label,AXValue:'Name'}, {...groupB,children:[5301,5302,5303]},
    {...reveal,onPress:[label,{...groupB,AXParent:5100,children:[5301]}]},value,
    button(5303,'Former control',{AXParent:5300,x:10,y:100})]
  const [visible,removed] = captionSamples({rows:before},{rows:before,...press})
  assert.match(visible.text,/Orchid-729/)
  assert.match(visible.text,/Former control/)
  assert.match(removed.text,/scope=local/)
  assert.doesNotMatch(JSON.stringify(removed),/Orchid-729|Former control/)
  assert.ok(!removed.verification.evidence.includes('ax_diff'))
})

test('AX shim: wait retries incomplete scans, distinguishes absent, protected and unmatched readings', {skip:!enabled}, () => {
  const reading = caption(5201,'4,736'), end = button(5202,'End')
  const rows = [reading,end]
  const wait = {op:'wait',snapshotId:0,ref:'r1002',state:{value:'4,736'},timeoutMs:0}
  const failing = failure => [reading,{...end,failure}]
  const absent = [{...reading,x:1300},end]
  const [start,failed,failedGone,timeout,partial,retried,missing,gone,unsafe] = captionSamples({rows},
    {...wait,rows:failing('AX_UNAVAILABLE')},{...wait,rows:failing('nodes'),gone:true,timeoutMs:40},
    {...wait,rows,state:{value:'other'}},{...wait,rows:failing('time')},
    {...wait,rows:failing('once'),timeoutMs:150},{...wait,rows:absent},{...wait,rows:absent,gone:true},
    {...wait,rows:[{...reading,noFrame:true},end,caption(5203,'Password',{x:500,y:500})]})
  assert.match(start.text,/\[r1002\] AXStaticText/)
  for (const result of [failed,failedGone,partial]) assert.equal(result.code,'AX_INCOMPLETE',JSON.stringify(result))
  assert.match(failed.message,/AX_UNAVAILABLE/)
  assert.equal(timeout.code,'WAIT_TIMEOUT')
  assert.equal(retried.matched,true)
  assert.notEqual(retried.via,'immediate')
  assert.equal(missing.code,'WAIT_TIMEOUT')
  assert.match(gone.text,/引用已消失/)
  assert.equal(unsafe.code,'SENSITIVE_VALUE')
})

test('AX shim: bidi controls are invisible in readings and value waits, including user input', {skip:!enabled}, () => {
  const bidi = '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069'
  const rows = [caption(5201,bidi+'128×37'),button(5202,'Divider'),caption(5203,'API\u200e Key',{y:400})]
  const [view,match] = captionSamples({rows},{rows,op:'wait',snapshotId:0,ref:'r1002',state:{value:'128×\u200f37'},timeoutMs:0})
  assert.doesNotMatch(view.text,/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|API/)
  assert.match(view.text,/value=128×37/)
  assert.equal(match.matched,true)
})

test('AX shim: stable display refs, mode-specific latest, control-only evidence and private transitions', {skip:!enabled}, () => {
  const rows = (value, extra = {}, flag = 0) => [caption(5201,value,extra),button(5202,'Run',{AXValue:flag})]
  const [start, none, changed, all, cross, secret, privateAll, action, short] = captionSamples(
    {rows:rows('111')}, {rows:rows('222'), captions:false}, {rows:rows('333'), since:'latest'},
    {rows:rows('333'), captions:true}, {rows:rows('333'), since:3},
    {rows:rows('333',{AXTitle:'Password'}), since:4}, {rows:rows('333',{AXTitle:'Password'}), captions:true, since:3},
    {rows:rows('333',{},1), since:4}, {rows:rows('444'), since:4, maxChars:32})
  assert.equal(none.refs.length,1)
  assert.deepEqual(start.refs,changed.refs)
  assert.deepEqual(start.refs,all.refs)
  assert.match(changed.diff, /\[~\] .*value=333 .*readonly=true/)
  assert.equal(changed.controlDiff,false)
  assert.doesNotMatch(cross.diff, /\[[+~-]\]/)
  for (const result of [secret,privateAll]) assert.doesNotMatch(result.text, /value=333|«333»|Password|\[-\]/)
  assert.equal(action.controlDiff,true)
  assert.doesNotMatch(short.diff, /\[[+~-]\]|只读文本/)
})

test('AX shim: a replacement at a newly masked position cannot echo an old display or control', {skip:!enabled}, () => {
  const before = [caption(5201,'Former reading'),button(5202,'Former control',{x:250,y:250})]
  const after = [caption(5203,'Password'),button(5204,'Secret',{x:250,y:250})]
  const [,changed] = captionSamples({rows:before}, {rows:after,since:0})
  assert.doesNotMatch(changed.text,/Former reading|Former control|\[-\]/)
})

test('AX shim: optional AX failures mask one element without blocking the window', {skip:!enabled}, () => {
  for (const unreadable of ['AXHelp','AXTitleUIElement','AXValue']) {
    const rows = [button(5201,'Unreadable',{unreadable,AXValue:'Local only'}),caption(5202,'Public caption')]
    const [view] = captionSamples({rows,inspect:true})
    assert.equal(view.partial,false,view.text)
    assert.equal(view.maskCount,1)
    assert.match(view.text,/AXButton «••••».*value=••••/)
    assert.match(view.text,/Public caption.*readonly=true/)
    assert.doesNotMatch(view.text,/texts=blocked|Unreadable|Local only/)
  }
})

test('AX shim: a sensitive value keeps its control name and rejects value waits without a mask', {skip:!enabled}, () => {
  for (const [AXTitle,AXValue] of [['Address','https://example.test/tokens'],['Search','hotpot']]) {
    const rows = [{id:5201,AXRole:'AXTextField',AXTitle,AXValue},caption(5202,'Public reading')]
    const wait = {op:'wait',snapshotId:0,ref:'r1001',state:{value:AXValue},timeoutMs:0}
    const [view,query,denied,deniedGone,updated] = captionSamples({rows,inspect:true},{rows,query:AXValue},
      {rows,...wait},{rows,...wait,gone:true},{rows:[{...rows[0],AXValue:'ordinary'},rows[1]],since:0})
    assert.match(view.text,new RegExp('AXTextField «'+AXTitle+'».*value=••••'))
    assert.equal(view.maskCount,0)
    assert.match(view.text,/Public reading/)
    assert.deepEqual(query.refs,[])
    assert.equal(denied.code,'SENSITIVE_VALUE')
    assert.equal(deniedGone.code,'SENSITIVE_VALUE')
    assert.match(updated.diff,/\[~\] \[r1001\].*value=ordinary/)
    assert.ok(!JSON.stringify([view,denied,deniedGone,updated]).includes(AXValue))
  }
})

test('AX shim: only single-value scroll areas inherit adjacent labels, including during waits', {skip:!enabled}, () => {
  const rows = [
    caption(5201,'PIN'),
    {id:5202,AXRole:'AXScrollArea',children:[5203],x:340},
    caption(5203,'Papaya-819',{AXParent:5202,x:350}),
    button(5204,'Divider'),
    caption(5205,'Password',{y:150}),
    {id:5206,AXRole:'AXScrollArea',children:[5207],x:340,y:150},
    {id:5207,AXRole:'AXList',AXParent:5206,children:[5208,5209]},
    caption(5208,'First item',{AXParent:5207,x:350,y:150}),
    caption(5209,'Second item',{AXParent:5207,x:350,y:180}),
  ]
  const [auto,all,match] = captionSamples({rows},{rows,captions:true},
    {rows,op:'wait',snapshotId:0,ref:'r1002',state:{value:'First item'},timeoutMs:0})
  for (const view of [auto,all]) {
    assert.doesNotMatch(view.text,/Papaya-819/)
    assert.match(view.text,/First item/)
    assert.match(view.text,/Second item/)
  }
  assert.equal(match.matched,true)
})

test('AX shim: pressable static text counts toward the sparse OCR threshold', {skip:!enabled}, () => {
  const rows = [button(5201,'Back'),button(5202,'More',{y:350}),caption(5203,'Link')]
  const [sparse,dense] = captionSamples({rows,inspect:true},
    {rows:[...rows.slice(0,2),{...rows[2],actions:['AXPress']}],inspect:true})
  assert.equal(sparse.sparse,true)
  assert.equal(dense.sparse,false)
  assert.match(dense.text,/AXStaticText «».*value=Link index=3/)
})

test('AX shim: maxChars never backfills short readings after a truncated control or control change', {skip:!enabled}, () => {
  const long = button(5201,'X'.repeat(180)), short = caption(5202,'Y')
  const rows = [long,short], maxChars = 90
  const [limited,full,delta,fit] = captionSamples({rows,maxChars},{rows},
    {rows:[{...short,AXValue:'Z'}],since:1,maxChars},{rows:[short],maxChars})
  assert.equal(readonlyRows(fit).length,1)
  assert.equal(readonlyRows(full).length,1)
  for (const result of [limited,delta]) {
    assert.equal(result.truncatedReason,'maxChars',result.text)
    assert.equal(readonlyRows(result).length,0)
    assert.match(result.text,/texts=0\/1/)
    assert.doesNotMatch(result.text,/──|AXStaticText/)
  }
  assert.equal(delta.controlDiff,true)
})

test('AX shim: one idle event suppresses only the same element and notification', {skip:!enabled}, () => {
  assert.deepEqual(execFileSync(deniedBin,['test-watcher'],{encoding:'utf8'}).trim().split('\n'),['false','true','true'])
})

test('AX shim: empty diffs distinguish incomplete or incompatible readings from no changes', {skip:!enabled}, () => {
  const rows = Array.from({length:12},(_,i) => caption(5201+i,'Reading '+i))
  const [,capped,priorShort,currentShort,cross,full] = captionSamples({rows,limit:10},
    {rows,limit:10,since:0},{rows,since:0},{rows,limit:10,since:2},{rows,captions:false,since:2},{rows,since:2})
  for (const result of [capped,priorShort,currentShort,cross]) {
    assert.equal(result.partial,false)
    assert.equal(result.diff,'（已比较范围内无变化；部分只读文本未纳入比较）')
  }
  assert.equal(full.diff,'（无元素变化）')
})

test('AX shim: budget includes the separator and diff prefix, and containers count actual omissions', {skip:!enabled}, () => {
  const long = 'A'.repeat(90)
  const rows = [caption(5201,long)]
  const maxChars = ('── 只读文本 ──\n[r1001] AXStaticText «' + long + '» @50,20 value=' + long + ' readonly=true').length
  const update = [caption(5201,'B'.repeat(90))]
  const [small, full, changed, fits] = captionSamples({rows,maxChars:maxChars-1}, {rows,maxChars},
    {rows:update,since:1,maxChars:maxChars+3}, {rows:update,since:1,maxChars:maxChars+4})
  assert.equal(small.partial,false)
  assert.match(small.text,/texts=0\/1/)
  assert.doesNotMatch(small.text,/──|AAAA/)
  assert.match(full.text,/── 只读文本 ──\n.*AAAA.*readonly=true/)
  assert.equal(changed.partial,false)
  assert.match(changed.text,/texts=0\/1/)
  assert.doesNotMatch(changed.diff,/──|BBBB/)
  assert.match(fits.diff,/── 只读文本 ──\n\[~\].*BBBB.*readonly=true$/)

  const groups = [
    {id:5200,AXRole:'AXList',AXTitle:'Labels',children:[5201,5202]},
    caption(5201,'One',{AXParent:5200}), caption(5202,'Two',{AXParent:5200}),
    {id:5300,AXRole:'AXList',AXTitle:'Controls',children:[5301,5302]},
    button(5301,'First',{AXParent:5300}), button(5302,'Second',{AXParent:5300}),
  ]
  const [limited] = captionSamples({rows:groups,limit:1})
  assert.match(limited.text,/First.*index=1/)
  assert.match(limited.text,/«Labels» unread≈2/)
  assert.match(limited.text,/«Controls» unread≈1/)
})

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

function serveReplies(executable, requests, env = process.env) {
  const input = requests.map((request, id) => JSON.stringify({ ...request, id })).join('\n') + '\n'
  return execFileSync(executable, ['serve'], { input, env, encoding: 'utf8', timeout: 5000 }).trim().split('\n').map(JSON.parse)
}

async function registerDesktop(dir, executable = bin) {
  const config = path.join(dir, 'config.json')
  fs.writeFileSync(config, JSON.stringify({ showCursor: false }))
  const env = { DSH_CU_BIN: executable, DSH_CU_CONFIG: config,
    DSH_CU_TRACE: path.join(dir, 'trace.log'), DSH_CU_OVERLAY_DIR: dir }
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const registered = new Map()
  let dispose, attachmentAccess = 0
  const close = () => {
    try { dispose?.() }
    finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
  try {
    const { apply } = await import('../plugin/index.js')
    apply({ tools: { register: tool => registered.set(tool.name, tool) }, effect: fn => { dispose = fn() },
      get: () => { attachmentAccess++; throw Error('text-only host') } })
    const execute = (name, args, session) => registered.get('desktop_' + name).execute(args, session)
    return { execute, registered, close, attachmentAccess: () => attachmentAccess }
  } catch (error) {
    close()
    throw error
  }
}

test('system shortcut guard agrees across the packaged CLI, JSONL service and Node tools', { skip: !enabled }, async () => {
  // An impossible macOS pid ensures that even a guard regression cannot send an event.
  const pid = 999999
  const blocked = [[12, ['cmd']], [53, ['cmd', 'alt']], [4, ['cmd']], [4, ['cmd', 'alt']]]
  const allowed = [[13, ['cmd']], [46, ['cmd']], [4, ['cmd', 'shift']]]
  const apple = ['Apple > About This Mac', ['', '关于本机']]
  const input = ([keycode, flags]) => ({ op: 'input', kind: 'key', pid, keycode, flags })
  for (const [keycode, flags] of blocked) {
    const args = ['key', String(pid), String(keycode), ...flags]
    const result = spawnSync(bin, args, { encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 1, args.join(' '))
    assert.match(result.stderr, /^SYSTEM_SHORTCUT_BLOCKED/, args.join(' '))
    assert.equal(result.stdout, '')
  }
  const replies = serveReplies(bin, [...blocked, ...allowed].map(input))
  assert.deepEqual(replies.slice(0, blocked.length).map(r => r.code), blocked.map(() => 'SYSTEM_SHORTCUT_BLOCKED'))
  for (const reply of replies.slice(blocked.length)) {
    assert.ok(['WINDOW_UNAVAILABLE', 'SESSION_LOCKED', 'AX_DENIED'].includes(reply.code), JSON.stringify(reply))
  }
  const noDesktop = { ...process.env, DSH_TEST_NO_DESKTOP: '1' }
  const safeReplies = serveReplies(deniedBin, [
    ...allowed.map(input), ...apple.map(path => ({ op: 'menu', pid: process.pid, path })),
  ], noDesktop)
  assert.deepEqual(safeReplies.map(r => r.code), [
    ...allowed.map(() => 'WINDOW_UNAVAILABLE'), ...apple.map(() => 'SYSTEM_SHORTCUT_BLOCKED'),
  ])
  const plugin = await registerDesktop(shimDir)
  try {
    for (const [keycode, flags] of blocked) {
      await assert.rejects(plugin.execute('key', { pid, keycode, flags }), /^Error: SYSTEM_SHORTCUT_BLOCKED/)
    }
    for (const path of apple) {
      await assert.rejects(plugin.execute('menu', { pid, path }), /^Error: SYSTEM_SHORTCUT_BLOCKED/)
    }
  } finally { plugin.close() }
})

test('restricted service rejects minimized targets before dispatch and unsafe keys before AX access', { skip: !enabled }, () => {
  const pid = process.pid
  const replies = serveReplies(deniedBin, [
    { op: 'observe', pid },
    { op: 'act', pid, x: 10, y: 10 },
    { op: 'input', pid, kind: 'key', keycode: 13, flags: ['cmd'] },
  ], { ...process.env, DSH_TEST_NO_DESKTOP: '1', DSH_TEST_MINIMIZED_PID: String(pid) })
  assert.deepEqual(replies.map(r => r.code), Array(3).fill('WINDOW_OFFSCREEN'))
  const locked = serveReplies(deniedBin, [
    { op: 'input', pid: 999999, kind: 'key', keycode: 12, flags: ['cmd'] },
    { op: 'input', pid: 999999, kind: 'key', keycode: 13, flags: ['cmd'] },
  ], { ...process.env, DSH_TEST_LOCKED: '1', DSH_TEST_DENIED: '1' })
  assert.deepEqual(locked.map(r => r.code), ['SYSTEM_SHORTCUT_BLOCKED', 'SESSION_LOCKED'])
  assert.deepEqual(execFileSync(deniedBin, ['test-menu-guard'], { encoding: 'utf8' }).trim().split('\n'), [
    'apple SYSTEM_SHORTCUT_BLOCKED',
    'apple-allow ALLOW',
    'quit SYSTEM_SHORTCUT_BLOCKED',
    'hide-others SYSTEM_SHORTCUT_BLOCKED',
    'save ALLOW',
    'vkey-quit SYSTEM_SHORTCUT_BLOCKED',
    'glyph-force-quit SYSTEM_SHORTCUT_BLOCKED',
  ])
  assert.deepEqual(execFileSync(deniedBin, ['test-secure-count'], { encoding: 'utf8' }).trim().split('\n'), [
    '10 true',
    '4 false',
    '6 false',
    '5 false',
  ])
})

function startFixture(executable, args = []) {
  const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const seen = []
  lines.on('line', line => seen.push(line))
  let launchError
  child.on('error', error => { launchError = error })
  child.stdin.on('error', error => { launchError ??= error })
  const closed = once(child, 'close')
  closed.catch(() => {}) // A spawn error is also reported by readLine and close.
  const exit = new AbortController()
  closed.then(([code, signal]) => exit.abort(new Error(`Fixture ${child.pid} exited (${code ?? signal})`)), error => exit.abort(error))
  async function readLine() {
    const [line] = await once(lines, 'line', { signal: AbortSignal.any([AbortSignal.timeout(5000), exit.signal]) })
    return line
  }
  async function command(cmd, expected) {
    const next = readLine()
    child.stdin.write(cmd + '\n')
    const reply = await next
    if (typeof expected === 'string') assert.equal(reply, expected)
    else assert.match(reply, expected)
    return reply
  }
  async function close() {
    child.stdin.end()
    const stop = signal => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      const ps = spawnSync('ps', ['-ww', '-p', String(child.pid), '-o', 'ppid=', '-o', 'command='], { encoding: 'utf8' })
      const identity = ps.stdout?.trim().match(/^(\d+)\s+(.+)$/)
      if (Number(identity?.[1]) === process.pid && identity[2] === [executable, ...args].join(' ')) child.kill(signal)
    }
    const terminate = setTimeout(stop, 1500, 'SIGTERM')
    const force = setTimeout(stop, 3000, 'SIGKILL')
    try {
      const [code, signal] = await closed
      assert.equal(code, 0, launchError?.message ?? `Fixture ${child.pid} exited with ${signal}`)
    } finally {
      clearTimeout(terminate)
      clearTimeout(force)
      lines.close()
    }
  }
  return { child, seen, readLine, command, close }
}

async function waitFor(read, matches, message) {
  const deadline = Date.now() + 3500
  let result
  do {
    result = await read()
    if (matches(result)) return result
    await delay(30)
  } while (Date.now() < deadline)
  assert.fail(message + '\n' + JSON.stringify(result))
}

function element(text, title, role) {
  const line = text.split('\n').find(line => line.includes(` ${role} «${title}»`))
  const match = line?.match(/^\[(r\d+)\].* @(-?\d+),(-?\d+)/)
  assert.ok(match, `Missing ${role} «${title}» with ref and coordinates\n${text}`)
  return { ref: match[1], x: Number(match[2]), y: Number(match[3]), line }
}

function assertVerification(reply, status, reason) {
  assert.equal(reply.verification?.status, status, JSON.stringify(reply))
  assert.equal(reply.verification.reason, reason, JSON.stringify(reply))
}

test('real AppKit controls, stale identities, menu, sparse OCR and marks', { skip: !nativeUI, timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(root, '.native-'))
  const client = engineClient(() => ({ bin, key: bin }))
  let fixture, restricted, plugin
  try {
    const app = path.join(dir, 'fixture')
    execFileSync('swiftc', [path.join(root, 'tools/test-window.swift'), '-o', app])
    fixture = startFixture(app)
    const { child, seen, command: fixtureCommand } = fixture
    const ready = await fixture.readLine()
    assert.match(ready, /^ready \d+ \d+$/)
    const [, win, canvas] = ready.split(' ').map(Number)
    const pid = child.pid, session = { agent: { id: 'fixture' } }
    const ask = (op, args = {}) => client.request({ pid, windowId: win, noCursor: true, op, ...args }, session)
    const waitPublished = (...ids) => waitFor(() => ask('winlist'),
      list => ids.every(id => list.windows.some(w => w.pid === pid && w.windowId === id)),
      `Fixture windows ${ids} were not published`)
    await waitPublished(win, canvas)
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
    assert.match(timeout.text,/texts=blocked/)
    assert.doesNotMatch(timeout.text,/readonly=true/)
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
    const inset = element(s.text, 'Inset', 'AXButton')
    const noop = await ask('act', { ref: inset.ref, observe: 'none' })
    assertVerification(noop, 'unverified', 'suspected_noop')
    assert.ok(noop.verification.hint.includes(`@(${inset.x}, ${inset.y})`), noop.text)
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
    plugin = await registerDesktop(dir)
    const { registered } = plugin
    const desktop = (name, args) => plugin.execute(name, args, session)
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
    const checked = await batch([fillStep,{op:'click',ref:named('Fixture toggle')},{op:'wait',text:'Batch result'}])
    assert.match(checked.text,/3\/3 ✓ wait/)
    assert.match(checked.text,/\[~\].*Batch result/)
    assert.equal(checked.text.match(/尾随观察/g)?.length,1)
    await fixtureCommand('main','main')
    const menuWait = await batch([{op:'menu',path:'Fixture > Open fixture'},{op:'wait',newWindow:true,timeoutMs:500}])
    assert.match(menuWait.text,/2\/2 ✓ wait[\s\S]*immediate/,menuWait.text)
    await fixtureCommand('dismiss','dismissed')
    const silentTitles = await ask('winlist',{titles:false})
    assert.ok(silentTitles.windows.length > 0 && silentTitles.windows.every(w=>w.title === ''))

    const form = Number((await fixtureCommand('privacy', /^form \d+$/)).split(' ')[1])
    await waitPublished(form)
    const privateTarget = {pid,windowId:form}
    const secretChars = /[ξζλψ]|Pineapple-521|Papaya-819/
    const formObservation = await ask('observe',{windowId:form,captions:true,axOnly:true})
    assert.doesNotMatch(formObservation.text,secretChars)
    const inputs = formObservation.text.split('\n').filter(l=>l.includes('AXTextField'))
    assert.equal(inputs.length,8,formObservation.text)
    assert.ok(inputs.every(l=>l.includes('value=••••')))
    for (const line of inputs) {
      await assert.rejects(ask('wait',{windowId:form,ref:line.match(/^\[(r\d+)\]/)[1],snapshotId:formObservation.snapshotId,
        state:{value:'ξ'},timeoutMs:0}),/SENSITIVE_VALUE/)
    }
    for (const condition of [{query:'ξ'}, {text:'Pineapple-521'}, {text:'Papaya-819'}]) {
      await assert.rejects(ask('wait',{windowId:form,...condition,timeoutMs:50}), e=>e.code==='WAIT_TIMEOUT' && !secretChars.test(e.message))
    }
    const captionWait = await ask('wait',{windowId:form,text:'Public caption'})
    const diff = await ask('observe',{windowId:form,since:captionWait.snapshotId,axOnly:true})
    assert.doesNotMatch(diff.diff,/\[-\]|Public caption|Pineapple-521|[ξζλψ]/)
    const formTool = await desktop('observe',privateTarget)
    assert.match(formTool.text,/Public caption.*readonly=true/)
    assert.doesNotMatch(formTool.text,secretChars)
    for (const query of ['Pineapple-521','Papaya-819','ξ']) {
      const result = await ask('observe',{windowId:form,query,axOnly:true})
      assert.deepEqual(result.refs,[])
      assert.doesNotMatch(result.text,secretChars)
    }
    const fields = formTool.text.split('\n').filter(l=>l.includes('AXTextField'))
    const rowA = fields[0].match(/^\[(r\d+)\]/)[1], rowB = fields[7].match(/^\[(r\d+)\]/)[1]
    const across = await desktop('batch',{...privateTarget,steps:[
      {op:'fill',ref:rowA,value:'ζ',observe:'diff'}, {op:'fill',ref:rowB,value:'ψ'},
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
    assert.equal(plugin.attachmentAccess(),0)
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
    try {
      plugin?.close()
      restricted?.close()
      client.close()
      await fixture?.close()
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }
})

function assertBatchStop(result, op, reason) {
  assert.match(result.text, new RegExp(`^1/2 ⚠ ${op}.*\\(${reason}\\)`, 'm'), result.text)
  assert.match(result.text, new RegExp(`^1/2 停止：VERIFICATION_FAILED：${reason}`, 'm'), result.text)
  assert.doesNotMatch(result.text, /^2\/2 /m, result.text)
}

test('real AppKit v2.2 verification, drill-down and minimized windows', { skip: !nativeUI, timeout: 120000 }, async t => {
  const dir = fs.mkdtempSync(path.join(root, '.native-v22-'))
  const client = engineClient(() => ({ bin, key: bin }))
  const session = { agent: { id: 'fixture-v22' } }
  const request = (op, args) => client.request({ ...args, op, noCursor: true }, session)
  let fixture, mini, plugin
  try {
    const app = path.join(dir, 'fixture')
    execFileSync('swiftc', [path.join(root, 'tools/test-window.swift'), '-o', app])
    fixture = startFixture(app)
    const ready = await fixture.readLine()
    assert.match(ready, /^ready \d+ \d+$/)
    const pid = fixture.child.pid
    const published = target => waitFor(() => request('winlist', { pid: target.pid }),
      r => r.windows.some(w => w.windowId === target.windowId), `Window ${target.windowId} did not become visible`)
    const open = async name => {
      const ack = await fixture.command(name, new RegExp(`^${name} \\d+$`))
      const target = { pid, windowId: Number(ack.split(' ')[1]) }
      await published(target)
      return target
    }
    plugin = await registerDesktop(dir)
    const desktop = (name, args) => plugin.execute(name, args, session)

    await t.test('packaged service blocks both Apple menu spellings for a live process', async () => {
      for (const path of ['Apple > About This Mac', ['', '关于本机']]) {
        await assert.rejects(request('menu', { pid, path, observe: 'none' }), { code: 'SYSTEM_SHORTCUT_BLOCKED' })
      }
    })

    await t.test('batch stops on an Inset press with no UI change', async () => {
      const target = { pid, windowId: Number(ready.split(' ')[1]) }
      await published(target)
      const before = await desktop('observe', target)
      const inset = element(before.text, 'Inset', 'AXButton')
      const trigger = element(before.text, 'Fixture trigger', 'AXButton')
      const result = await desktop('batch', { ...target, steps: [
        { op: 'click', ref: inset.ref }, { op: 'click', ref: trigger.ref },
      ] })
      assertBatchStop(result, 'click', 'suspected_noop')
      assert.ok(result.text.includes(`@(${inset.x}, ${inset.y})`), result.text)
      assert.equal(fixture.seen.filter(line => line === 'inset-press').length, 1)
      assert.ok(!fixture.seen.includes('press'), 'The second click must never reach the fixture')
    })
    await fixture.command('hide', 'hidden')
    await t.test('calculator displays are searchable, read-only, unnumbered and unmarked', async () => {
      const calc = await open('calculator')
      const ask = (op, args) => request(op, {...calc,...args})
      const read = args => ask('observe', args)
      try {
        const auto = await read()
        assert.equal(auto.source,'ax')
        assert.equal(auto.partial,false,auto.text)
        assert.equal(indexedRows(auto).filter(line => /AXButton «Key /.test(line)).length,24)
        assert.match(auto.text,/AXStaticText «Expression».*value=128×37 .*readonly=true/)
        assert.doesNotMatch(auto.text,/\u200E/)
        assert.doesNotMatch(auto.text,/Bound legend|RESET/)
        const result = element(auto.text,'Result','AXStaticText')
        assert.match(result.line,/value=4,736 .*readonly=true/)
        assert.ok(readonlyRows(auto).every(line => !line.includes('index=')))
        const none = await read({captions:false})
        const all = await read({captions:true})
        assert.deepEqual(indexedRows(none),indexedRows(auto))
        assert.deepEqual(indexedRows(all),indexedRows(auto))
        assert.doesNotMatch(none.text,/AXStaticText|4,736|128×37|readonly=true/)
        assert.match(all.text,/Bound legend.*readonly=true/)
        assert.match(all.text,/RESET.*readonly=true/)
        const byRole = await read({query:'AXStaticText'})
        assert.match(byRole.text,/128×37/)
        assert.match(byRole.text,/4,736/)
        assert.doesNotMatch(byRole.text,/index=|Bound legend|RESET/)
        const byValue = await read({query:'4,736'})
        assert.deepEqual(byValue.refs,[result.ref])
        assert.equal(readonlyRows(byValue)[0],result.line)
        const selector = {ref:result.ref,snapshotId:auto.snapshotId}
        for (const [ref,value] of [[result.ref,'4,736'],[element(auto.text,'Expression','AXStaticText').ref,'128×37']]) {
          assert.equal((await ask('wait',{ref,snapshotId:auto.snapshotId,state:{value},timeoutMs:0})).matched,true)
        }
        for (const action of ['press','setValue','focus']) {
          await assert.rejects(ask('act',{...selector,action,value:'never'}),{code:'INVALID_REQUEST'})
        }
        await assert.rejects(ask('act',{index:indexedRows(auto).length+1,snapshotId:auto.snapshotId}),{code:'STALE_REF'})
        const waited = await ask('wait',{...selector,state:{value:'4,736',enabled:true},timeoutMs:0})
        assert.equal(waited.matched,true)
        const delta = await read({since:waited.snapshotId})
        assert.doesNotMatch(delta.diff,/\[-\]|Bound legend|RESET|4,736/)
        assert.equal(delta.controlDiff,false)

        // The only matching element is read-only. Its image must equal an empty
        // overlay on the same window. Check a button too, as a positive control.
        const marks = async (name, params) => {
          const out = path.join(dir,name+'.png')
          const view = await read({mode:'marks',out,...params})
          return {view,bytes:fs.readFileSync(out)}
        }
        const empty = await marks('blank',{query:'4,736',captions:false})
        const display = await marks('display',{query:'4,736'})
        assert.deepEqual(display.view.refs,[result.ref])
        assert.ok(display.bytes.equals(empty.bytes),'read-only display received a mark')
        const key = await marks('button',{query:'No change'})
        assert.ok(!key.bytes.equals(empty.bytes),'button mark missing')

        const noop = element(auto.text,'No change','AXButton')
        for (const [snapshot,observe] of [[auto,'diff'],[all,'full'],[none,'full']]) {
          const receipt = await ask('act',{snapshotId:snapshot.snapshotId,ref:noop.ref,observe})
          assertVerification(receipt,'unverified','suspected_noop')
          assert.ok(!receipt.verification.evidence.includes('ax_diff'))
          if (snapshot === auto) assert.match(receipt.diff,/\[~\].*Countdown.*readonly=true/)
          if (snapshot === all) assert.match(receipt.text,/Bound legend/)
          if (snapshot === none) assert.doesNotMatch(receipt.text,/readonly=true/)
        }
        assert.equal(fixture.seen.filter(line => line === 'noop delivered').length,3)
        await fixture.command('calculator-private','private ready')
        const privateView = await read({since:auto.snapshotId})
        assert.doesNotMatch(JSON.stringify(privateView),/4,736|\[-\].*Result/)
        for (const gone of [false,true]) {
          await assert.rejects(ask('wait',{...selector,state:{value:'4,736'},gone,timeoutMs:0}),{code:'SENSITIVE_VALUE'})
        }
      } finally { await fixture.command('hide-calculator','calculator hidden') }
    })

    await t.test('calculator key verifies via the display event and a bidi-prefixed zero matches', async () => {
      const calc = await open('calculator')
      try {
        const auto = await request('observe',calc)
        const zero = element(auto.text,'Key 0','AXButton')
        const result = element(auto.text,'Result','AXStaticText')
        const pressed = await request('act',{...calc,snapshotId:auto.snapshotId,ref:zero.ref,observe:'diff'})
        assertVerification(pressed,'verified')
        assert.ok(pressed.verification.evidence.includes('ax_event'),pressed.text)
        assert.match(pressed.diff,/Result.*value=0 .*readonly=true/)
        assert.doesNotMatch(pressed.text,/\u200E/)
        const waited = await request('wait',{...calc,snapshotId:auto.snapshotId,ref:result.ref,state:{value:'0'},timeoutMs:0})
        assert.equal(waited.matched,true)
      } finally { await fixture.command('hide-calculator','calculator hidden') }
    })

    await t.test('calculator plus 300 labels preserves every control and limits only text', async () => {
      const calc = await open('calculator')
      const read = args => request('observe',{...calc,maxChars:16000,...args})
      try {
        const original = await read({captions:false})
        await fixture.command('calculator-flood','readings ready')
        const auto = await read()
        assert.equal(auto.partial,false,auto.text)
        assert.match(auto.text,/texts=20\/30\d\b/)
        assert.match(auto.text,/部分只读文本已省略/)
        assert.equal(readonlyRows(auto).length,20)
        assert.deepEqual(indexedRows(auto),indexedRows(original))
        assert.deepEqual(indexedRows(await read({captions:false})),indexedRows(original))
        const search = await read({query:'Sample',limit:60})
        assert.equal(search.partial,false,search.text)
        assert.match(search.text,/texts=60\/300\b/)
        assert.equal(readonlyRows(search).length,60)
        const noop = element(auto.text,'No change','AXButton')
        const receipt = await request('act',{...calc,snapshotId:auto.snapshotId,ref:noop.ref,observe:'diff'})
        assertVerification(receipt,'unverified','suspected_noop')
        assert.equal(receipt.partial,false)
      } finally { await fixture.command('hide-calculator','calculator hidden') }
    })

    const target = await open('verification')
    const ask = (op, args) => request(op, { ...target, ...args })
    const view = () => ask('observe', { axOnly: true, captions: true, maxChars: 8000 })
    const ref = async (title, role) => element((await view()).text, title, role).ref
    const fill = (ref, value, options) => ask('act', { ref, action: 'setValue', value, ...options })
    const tally = async () => {
      const observation = await view()
      const line = element(observation.text, 'Counter tally', 'AXStaticText').line
      assert.match(line, / in Group B\b/)
      const match = line.match(/value=Counter tally (\d+)/)
      assert.ok(match, line)
      return Number(match[1])
    }

    await t.test('cross-group Counter clicks verify in the background with and without readback', async () => {
      assert.equal(await tally(), 0)
      for (const [index, observe] of ['diff', 'none'].entries()) {
        const counter = element((await view()).text, 'Counter', 'AXButton')
        assert.match(counter.line, / in Group A\b/)
        const receipt = await ask('act', { ref: counter.ref, observe })
        assert.equal(await tally(), index + 1, receipt.text)
        assertVerification(receipt, 'verified')
        assert.equal(receipt.delivery, 'background', receipt.text)
        assert.equal(receipt.activated, false, receipt.text)
        if (observe === 'none') assert.equal(receipt.snapshotId, undefined)
      }
    })

    await t.test('disabled controls reject both a ref and the same screen point', async () => {
      const { ref, x, y, line } = element((await view()).text, 'Disabled button', 'AXButton')
      assert.match(line, /enabled=false/)
      for (const selector of [{ ref }, { x, y }]) {
        await assert.rejects(ask('act', { ...selector, observe: 'none' }), { code: 'DISABLED' })
      }
    })

    await t.test('fill detects a rollback to Locked and stops the batch', async () => {
      const value = 'Attempted replacement'
      const receipt = await fill(await ref('Locked field', 'AXTextField'), value)
      assertVerification(receipt, 'unverified', 'text_mismatch')
      assert.match(receipt.verification.hint, /Locked/)
      const observed = await desktop('observe', target)
      const locked = element(observed.text, 'Locked field', 'AXTextField')
      assert.match(locked.line, /value=Locked\b/)
      const counter = element(observed.text, 'Counter', 'AXButton')
      const initial = await tally()
      const result = await desktop('batch', { ...target, steps: [
        { op: 'fill', ref: locked.ref, value }, { op: 'click', ref: counter.ref },
      ] })
      assertBatchStop(result, 'fill', 'text_mismatch')
      assert.equal(await tally(), initial, result.text)
    })

    await t.test('type verifies digits and detects filtered letters', async () => {
      const digits = await ref('Digits only', 'AXTextField')
      await ask('act', { ref: digits, action: 'focus', observe: 'none' })
      const focus = await ask('observe', { scope: 'focused', axOnly: true })
      assert.match(focus.text, /AXTextField «Digits only»/)
      const type = text => ask('input', { kind: 'type', text, observe: 'none' })
      const accepted = await type('123')
      assertVerification(accepted, 'verified')
      assert.ok(accepted.verification.evidence.includes('value_match'), accepted.text)
      assert.match(element((await view()).text, 'Digits only', 'AXTextField').line, /value=123(?: |$)/)
      const rejected = await type('abc')
      assert.match(element((await view()).text, 'Digits only', 'AXTextField').line, /value=123(?: |$)/)
      assertVerification(rejected, 'unverified', 'text_mismatch')
    })

    await t.test('secure fill and type verify by character count without exposing text', async () => {
      const initial = await view()
      const secure = element(initial.text, '••••', 'AXTextField')
      assert.match(secure.line, /value=••••/)
      const filledText = 'NativeSecureFilled42', typedText = 'NativeSecureTyped93'
      const privateFields = reply => {
        const serialized = JSON.stringify(reply)
        for (const value of ['NativeSecureInitial', filledText, typedText]) {
          assert.ok(!serialized.includes(value), 'Secure fixture text leaked in the response')
        }
      }
      privateFields(initial)
      const filled = await fill(secure.ref, filledText, { observe: 'full' })
      privateFields(filled)
      await fixture.command('protected-length', `protected length ${filledText.length}`)
      await ask('act', { ref: secure.ref, action: 'focus', observe: 'none' })
      const typed = await ask('input', { kind: 'type', text: typedText, observe: 'full' })
      privateFields(typed)
      privateFields(await ask('observe', { scope: 'focused', axOnly: true }))
      privateFields(await view())
      const length = await fixture.command('protected-length', /^protected length \d+$/)
      assert.equal(length, `protected length ${filledText.length + typedText.length}`)
      // An AX event alone does not prove the number of characters accepted by a secure field.
      const receipts = { fill: filled.verification, type: typed.verification, fieldLength: length }
      assert.deepEqual(
        [filled, typed].map(reply => [reply.verification?.status, reply.verification?.evidence.includes('value_match')]),
        [['verified', true], ['verified', true]], JSON.stringify(receipts),
      )
    })

    // Both points are inside their respective scroll clips, clear of the scrollbars.
    const { windows } = await request('winlist', { pid })
    const geometry = windows.find(w => w.windowId === target.windowId)
    assert.ok(geometry)
    const normal = { x: Math.round(geometry.x + 75), y: Math.round(geometry.y + 250) }
    const reverse = { ...normal, x: normal.x + 267 }
    const scroll = (point, dy) => ask('input', { kind: 'scroll', ...point, dy, observe: 'none' })
    await t.test('normal scrollbar reports top boundary and increasing position', async () => {
      const edge = await scroll(normal, -5)
      assertVerification(edge, 'unverified', 'scroll_no_movement')
      assert.equal(edge.scroll?.atEdge, 'start', JSON.stringify(edge))
      assert.equal(edge.scroll.before, edge.scroll.after, JSON.stringify(edge))
      const moved = await scroll(normal, 5)
      assertVerification(moved, 'verified')
      assert.ok(moved.verification.evidence.includes('scroll_position'), moved.text)
      assert.equal(moved.scroll?.source, 'scrollbar', JSON.stringify(moved))
      assert.equal(moved.scroll.axis, 'y', JSON.stringify(moved))
      assert.ok(moved.scroll.after > moved.scroll.before, JSON.stringify(moved))
    })

    await t.test('reversed scrollbar detects wrong direction and stops the batch', async () => {
      const receipt = await scroll(reverse, 5)
      assertVerification(receipt, 'unverified', 'scroll_direction_mismatch')
      assert.equal(receipt.scroll?.source, 'scrollbar', JSON.stringify(receipt))
      assert.ok(receipt.scroll.after < receipt.scroll.before, JSON.stringify(receipt))
      const observation = await desktop('observe', target)
      const counter = element(observation.text, 'Counter', 'AXButton')
      const initial = await tally()
      const result = await desktop('batch', { ...target, steps: [
        { op: 'scroll', ...reverse, dy: 5 }, { op: 'click', ref: counter.ref },
      ] })
      assertBatchStop(result, 'scroll', 'scroll_direction_mismatch')
      assert.equal(await tally(), initial, result.text)
    })
    await fixture.command('hide-verification', 'verification hidden')

    await t.test('truncated container refs drill down without replacing the whole-window diff baseline', async () => {
      const target = await open('large')
      try {
        const observe = args => request('observe', { ...target, axOnly: true, ...args })
        const base = await observe({ limit: 1 })
        assert.equal(base.partial, true, base.text)
        const rootRef = base.text.match(/^\[(r\d+)\] AXGroup «Large inventory» unread≈[1-9]\d*/m)?.[1]
        assert.ok(rootRef && base.containerRefs?.includes(rootRef), base.text)
        assert.ok(base.containerRefs.every(ref => !base.refs.includes(ref)), base.text)
        assert.doesNotMatch(base.text, /Inventory row 1\b/)
        const container = { ...target, ref: rootRef, snapshotId: base.snapshotId }
        await assert.rejects(request('act', container), { code: 'INVALID_REQUEST' })
        await assert.rejects(request('wait', { ...container, state: { enabled: true }, timeoutMs: 0 }), { code: 'INVALID_REQUEST' })
        const scoped = await observe({ rootRef, snapshotId: base.snapshotId })
        assert.match(scoped.text.split('\n')[0], new RegExp(`scope=local rootRef=${rootRef}\\b`))
        assert.match(scoped.text, /AXRow «Inventory row 1»/)
        await fixture.command('large-marker', 'large marker on')
        const diff = await observe({ since: 'latest', limit: 1 })
        assert.match(diff.diff, /^\[~\].*Whole window marker.*checked=true/m)
        assert.doesNotMatch(diff.text.split('\n')[0], /rootRef=|scope=local/)
      } finally { await fixture.command('hide-large', 'large hidden') }
    })

    await t.test('minimized regular AppKit window is listed but rejects observe, act and input', async () => {
      mini = startFixture(app, ['--window-state'])
      assert.equal(await mini.readLine(), 'window-state ready')
      const opened = await mini.command('open-mini', /^mini \d+$/)
      const target = { pid: mini.child.pid, windowId: Number(opened.split(' ')[1]) }
      await published(target)
      await mini.command('minimize', 'minimizing')
      const list = await waitFor(() => request('winlist', { pid: target.pid, includeHidden: true }),
        r => !r.windows.some(w => w.windowId === target.windowId) && r.hiddenWindows?.some(w => w.windowId === target.windowId),
        'Minimized window did not appear in hiddenWindows')
      assert.equal(typeof list.otherSpaceCount, 'number')
      const row = list.hiddenWindows.find(w => w.windowId === target.windowId)
      assert.ok(row, JSON.stringify(list))
      assert.equal(row.pid, target.pid)
      assert.equal(row.title, 'Fixture minimizable')
      assert.equal(row.state, 'minimized')
      for (const [op, args] of [
        ['observe', {}], ['act', { x: 50, y: 50 }], ['input', { kind: 'type', text: 'Never sent' }],
      ]) {
        await assert.rejects(request(op, { ...target, ...args }), { code: 'WINDOW_OFFSCREEN' })
      }
      const formatted = await desktop('windows', { filter: 'Fixture minimizable', includeHidden: true })
      assert.match(formatted.text, /^\(没有可见的匹配窗口\)$/m)
      assert.match(formatted.text, /^不可见窗口（只读，最小化\/隐藏无法直接操作）：$/m)
      assert.match(formatted.text, new RegExp(`^pid=${target.pid} win=${target.windowId} .+ «Fixture minimizable» \\[minimized\\]$`, 'm'))
    })
  } finally {
    try {
      plugin?.close()
      client.close()
    } finally {
      const closed = await Promise.allSettled([mini?.close(), fixture?.close()])
      fs.rmSync(dir, { recursive: true, force: true })
      for (const result of closed) if (result.status === 'rejected') throw result.reason
    }
  }
})
