// dsh-cu — macOS AX desktop engine. serve uses private JSONL over stdio.
//   dsh-cu observe <pid> --text       Read the window as text
// 用法：
//   dsh-cu windows                     列出有窗口的应用
//   dsh-cu tree <pid> [--limit N]      打印 AX 树（带 [i] 索引）
//   dsh-cu click <pid> <i>             点第 i 个元素（AXPress，最稳）
//   dsh-cu clickat <pid> <x> <y> [--global] [--no-cursor]  按屏幕坐标点（默认不动真实鼠标；会联动浮层光标）
//   dsh-cu type <pid> <文字>           往目标进程打字（支持中文）
//   dsh-cu key <pid> <keycode> [flags] 按键（flags: cmd/shift/alt/ctrl，可组合）
//   dsh-cu find <文字> [--pid N]       OCR 找屏幕上的文字 → 输出可点的坐标（没给 pid 就找所有显示器）
//   dsh-cu observe <pid> [--out 路径] [--limit N]  **set-of-mark**：截图上给可点元素编号
//   dsh-cu click-index <pid> <编号> [--no-cursor]  点编号对应的元素（会联动浮层光标）
//   dsh-cu scroll-lines <pid> <x> <y> <dy> [dx] [--no-cursor]   滚轮，单位「行」，dy 正=向下、dx 正=向右（会联动浮层光标；
//                                      旧名 scroll 仍可用。插件用新名字，旧引擎不认就直接失败，不会按像素反着滚）
//   dsh-cu drag <pid> <x1> <y1> <x2> <y2> [--no-cursor]   拖拽（会联动浮层光标）
//   dsh-cu apps                             列出运行中的应用（* = 前台）
//   dsh-cu launch <bundleId|应用名>          后台启动应用（不抢前台；应用名可以是本地化名，如「计算器」）
//   dsh-cu shot [--out 路径] [--rect x,y,w,h | --pid N | --window 窗口号]  截屏（默认主屏）。按「点」出图：
//                                      图上 (u,v) = 屏幕 (rect.x+u, rect.y+v)，第二行输出 rect。
//                                      --pid / --window 按窗口号截窗口本身（被别的窗口挡住也行），截不到时报 WINDOW_CAPTURE_UNAVAILABLE
//   dsh-cu version                     协议版本号（插件先核对它，对不上就要重跑 install.sh）
//   dsh-cu features                    协议号不变的增强（一行一个）。插件据此提示「引擎可以更新」，不拦着用
//
// 点击 / 输入 / 按键 / 滚动 / 拖拽 / observe 要辅助功能权限（没有它系统会静默丢掉合成事件），没有就直接报错。

import ApplicationServices
import AppKit
import Foundation
import ImageIO
import Vision
import ScreenCaptureKit
import CryptoKit

// ── 工具函数 ────────────────────────────────────────────────────────────────

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(1)
}

enum ScanClock {
    static var deadline: TimeInterval?
    static var interrupted = false
    static func checked(_ result: AXError) -> AXError {
        if deadline != nil, [.cannotComplete, .invalidUIElement, .failure].contains(result) { interrupted = true }
        return result
    }
    static var expired: Bool { deadline.map { ProcessInfo.processInfo.systemUptime >= $0 } ?? false }
}

func attr(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    guard !ScanClock.expired else { return nil }
    var out: CFTypeRef?
    guard ScanClock.checked(AXUIElementCopyAttributeValue(el, name as CFString, &out)) == .success else { return nil }
    return out
}

func str(_ el: AXUIElement, _ name: String) -> String? {
    attr(el, name) as? String
}

func children(_ el: AXUIElement) -> [AXUIElement] {
    (attr(el, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}

func frame(_ el: AXUIElement) -> CGRect? {
    guard let pv = attr(el, kAXPositionAttribute as String),
          let sv = attr(el, kAXSizeAttribute as String) else { return nil }
    var p = CGPoint.zero
    var s = CGSize.zero
    guard CFGetTypeID(pv) == AXValueGetTypeID(), CFGetTypeID(sv) == AXValueGetTypeID(),
          AXValueGetValue(pv as! AXValue, .cgPoint, &p), AXValueGetValue(sv as! AXValue, .cgSize, &s),
          p.x.isFinite, p.y.isFinite, s.width.isFinite, s.height.isFinite else { return nil }
    return CGRect(origin: p, size: s)
}

/// 旧 CLI 也使用与常驻服务一致的名称和脱敏规则。
func label(_ el: AXUIElement) -> String {
    let identity = AXIdentity(el)
    return identity.name
}

func appsWithWindows() -> [(pid_t, String, Int)] {
    NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular }
        .compactMap { app in
            let pid = app.processIdentifier
            let ax = AXUIElementCreateApplication(pid)
            let wins = (attr(ax, kAXWindowsAttribute as String) as? [AXUIElement]) ?? []
            guard !wins.isEmpty else { return nil }
            return (pid, app.localizedName ?? "?", wins.count)
        }
}

/// 目标进程还在不在（kill 0 只探测、不发信号；EPERM = 在，只是不归我们管）。
/// 进程没了还往它投事件，系统不报错，工具就会谎报成功
func requireAlive(_ pid: pid_t) {
    guard pid > 0, kill(pid, 0) == 0 || errno == EPERM else {
        fail("进程 \(pid) 已经不在了（应用退出了？）。用 desktop_apps / desktop_windows 重新拿 pid")
    }
}

/// 没有辅助功能权限时，系统会把投递的点击 / 键盘 / 滚轮事件静默丢掉，AX 也读不到元素 —— 直接报错，别谎报成功
func requireAX() {
    guard AXIsProcessTrusted() else {
        fail("没有辅助功能权限：点击、输入、按键、滚动会被系统直接丢掉。去「系统设置 → 隐私与安全性 → 辅助功能」打开 DeepSeek Harness 的开关，再重试")
    }
}

/// 跟插件约定的协议版本（plugin/index.js 的 ENGINE_PROTOCOL）。参数或输出格式变了就两边一起加 1：
/// 插件跟着 DSH 自动更新，引擎得手动重跑 install.sh，对不上时插件靠它拦住、不往下跑
let ENGINE_PROTOCOL = 2

/// 光标浮层的 FIFO：本用户私有临时目录（DARWIN_USER_TEMP_DIR，0700）下，别的账号占不了也读不到。
/// 插件（getconf DARWIN_USER_TEMP_DIR）和浮层用同一个算法
func cursorFifoPath() -> String {
    var buf = [CChar](repeating: 0, count: Int(PATH_MAX))
    let dir = ProcessInfo.processInfo.environment["DSH_CU_OVERLAY_DIR"] ??
        (confstr(_CS_DARWIN_USER_TEMP_DIR, &buf, buf.count) > 0 ? String(cString: buf) : NSTemporaryDirectory())
    return (dir as NSString).appendingPathComponent("dsh-cursor.fifo")
}
let cursorFifo = cursorFifoPath()

/// 截图中间文件放这里：用户自己的临时目录（NSTemporaryDirectory）下的 0700 子目录，进程退出时整个删掉
var scratchDir: String?

func privateTemp(_ name: String) -> String {
    if scratchDir == nil {
        let d = (NSTemporaryDirectory() as NSString).appendingPathComponent("dsh-cu-\(getpid())-\(UUID().uuidString.prefix(8))")
        do {
            try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        } catch { fail("建不了临时目录 \(d)：\(error.localizedDescription)") }
        scratchDir = d
        atexit { if let d = scratchDir { try? FileManager.default.removeItem(atPath: d) } }
    }
    return (scratchDir! as NSString).appendingPathComponent(name)
}

/// observe 编号和 click-index 点击共用的可点元素枚举：同一套规则、同一个顺序，编号才对得上
let INTERACTIVE: Set<String> = ["AXButton", "AXTextField", "AXTextArea", "AXLink", "AXCheckBox",
                                "AXRadioButton", "AXPopUpButton", "AXMenuItem", "AXTab", "AXSlider",
                                "AXSearchField", "AXComboBox", "AXDisclosureTriangle", "AXIncrementor"]

func interactiveElements(in win: AXUIElement, limit: Int) -> [(role: String, label: String, rect: CGRect, el: AXUIElement)] {
    let wf = frame(win) ?? .zero
    var marks: [(role: String, label: String, rect: CGRect, el: AXUIElement)] = []
    var seen = Set<CFHashCode>()
    func collect(_ el: AXUIElement, _ depth: Int) {
        guard depth <= 20, marks.count < limit else { return }
        let h = CFHash(el); if seen.contains(h) { return }; seen.insert(h)
        let role = str(el, kAXRoleAttribute as String) ?? "?"
        if INTERACTIVE.contains(role), let f = frame(el), f.width >= 4, f.height >= 4,
           f.midX >= wf.minX - 2, f.midX <= wf.maxX + 2, f.midY >= wf.minY - 2, f.midY <= wf.maxY + 2 {
            marks.append((role, label(el), f, el))
        }
        for c in children(el) { collect(c, depth + 1) }
    }
    collect(win, 0)
    return marks
}

// ── 子命令 ──────────────────────────────────────────────────────────────────

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else { fail("用法见文件头注释") }

/// 按参数名取值（--out 路径、--limit N …）。不能拿「最后一个参数」当值：后面再追加 --no-cursor 之类就全乱了
func argValue(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}

/// --limit 只收正整数；没给用默认值
func limitArg(_ def: Int) -> Int {
    guard let v = argValue("--limit") else { return def }
    guard let n = Int(v), n > 0 else { fail("--limit 要是正整数，收到的是「\(v)」") }
    return n
}

// Diagnostics stay available so the host can explain why desktop work is blocked.
CancelSignal.install()
if !["serve", "status", "version", "features"].contains(cmd) {
    do { try requireUnlockedSession() } catch { fail(String(describing: error)) }
}
switch cmd {

case "version":
    print(ENGINE_PROTOCOL)

case "features":
    // window-shot：observe / find --pid / shot --pid 按窗口号截窗口本身
    print("window-shot\nserve-v3\nwait-v1\nbatch-v1")

case "serve":
    DesktopService().serve()

case "status":
    print(jsonLine(engineStatus()))

case "winlist":
    for w in visibleWindows() {
        print("\(w.pid)\t\(w.target.id)\t\(w.app)\t\(w.title)\t\(Int(w.target.rect.minX)),\(Int(w.target.rect.minY)) \(Int(w.target.rect.width))×\(Int(w.target.rect.height))")
    }

case "windows":
    for (pid, name, _) in appsWithWindows() {
        let ax = AXUIElementCreateApplication(pid)
        let wins = (attr(ax, kAXWindowsAttribute as String) as? [AXUIElement]) ?? []
        for w in wins {
            let f = frame(w)
            let t = str(w, kAXTitleAttribute as String) ?? ""
            let box = f.map { "(\(Int($0.origin.x)),\(Int($0.origin.y)) \(Int($0.width))×\(Int($0.height)))" } ?? ""
            print("\(pid)\t\(name)\t\(t)\t\(box)")
        }
    }

case "tree":
    guard args.count >= 2, let pid = pid_t(args[1]) else { fail("用法: dsh-cu tree <pid>") }
    let limit = limitArg(200)
    var index = 0
    var seen = Set<CFHashCode>()
    let ax = AXUIElementCreateApplication(pid)
    func walk(_ el: AXUIElement, _ depth: Int) {
        guard index < limit, depth <= 20 else { return }
        let h = CFHash(el)
        if seen.contains(h) { return }          // 环检测：AX 树里有自引用
        seen.insert(h)
        let role = str(el, kAXRoleAttribute as String) ?? "?"
        let lab = label(el)
        let f = frame(el)
        let pos = f.map { "@\(Int($0.midX)),\(Int($0.midY))" } ?? ""
        let pad = String(repeating: "  ", count: depth)
        print("[\(index)]\(pad) \(role) \(lab.isEmpty ? "" : "«\(lab.prefix(60))»") \(pos)")
        index += 1
        for c in children(el) { walk(c, depth + 1) }
    }
    // 从窗口开始 —— 从 application 走会先撞上菜单栏和自引用
    for w in (attr(ax, kAXWindowsAttribute as String) as? [AXUIElement]) ?? [] { walk(w, 0) }

case "click":
    guard args.count >= 3, let pid = pid_t(args[1]), let want = Int(args[2]) else { fail("用法: dsh-cu click <pid> <索引>") }
    requireAlive(pid)
    requireAX()
    let ax = AXUIElementCreateApplication(pid)
    var index = 0
    var target: AXUIElement?
    var seen2 = Set<CFHashCode>()
    func find(_ el: AXUIElement, _ depth: Int) {
        guard target == nil, depth <= 20 else { return }
        let h = CFHash(el)
        if seen2.contains(h) { return }
        seen2.insert(h)
        if index == want { target = el; return }
        index += 1
        for c in children(el) { find(c, depth + 1) }
    }
    for w in (attr(ax, kAXWindowsAttribute as String) as? [AXUIElement]) ?? [] { find(w, 0) }
    guard let el = target else { fail("没有第 \(want) 个元素") }
    var err = AXUIElementPerformAction(el, kAXPressAction as CFString)
    if err != .success {
        // 没有 AXPress 就退回坐标点击
        guard let f = frame(el) else { fail("元素既不能按也没有坐标") }
        err = postClick(pid: pid, at: CGPoint(x: f.midX, y: f.midY)) ? .success : .failure
    }
    guard err == .success else { fail("点击失败 (\(err.rawValue))") }
    print("已点击 [\(want)] \(label(el).prefix(40))")

case "clickat":
    guard args.count >= 4, let pid = pid_t(args[1]), let x = Double(args[2]), let y = Double(args[3]) else {
        fail("用法: dsh-cu clickat <pid> <x> <y> [--global]")
    }
    requireAlive(pid)
    requireAX()
    let global = args.contains("--global")
    let selected = cliWindow(pid, point: CGPoint(x: x, y: y))
    cursorOverlayOff = args.contains("--no-cursor")
    if !cursorOverlayOff { ensureOverlay() }
    // 光标自己滑过去（弹簧 + 沿运动方向拉伸 + 点击回弹），这就是 Codex 光标的全部特效。
    // 压暗/旋转球是 Codex 别处的东西，不是光标，所以默认不出；要就设 DSH_CU_FX=full
    let fx = ProcessInfo.processInfo.environment["DSH_CU_FX"] ?? ""
    overlayPing("move \(Int(x)) \(Int(y))")
    if fx == "full" {
        overlayPing("fog on")
        overlayPing("lens \(Int(x)) \(Int(y))")
    }
    // 光标动画与事件投递并行。
    overlayPing("click")
    guard postClick(pid: pid, at: CGPoint(x: x, y: y), global: global, window: selected) else { fail("点击失败（造不出鼠标事件，或目标进程中途退出了）") }
    print("已点击 (\(Int(x)), \(Int(y)))\(global ? " [真实鼠标]" : " [投递给 pid，不动鼠标]")")

case "type":
    guard args.count >= 3, let pid = pid_t(args[1]) else { fail("用法: dsh-cu type <pid> <文字>") }
    requireAlive(pid)
    requireAX()
    let text = args.dropFirst(2).prefix(args.count >= 5 && args[args.count-2] == "--window" ? args.count-4 : args.count-2).joined(separator: " ")
    checkKeyboardWindow(pid)
    guard postText(pid: pid, text) else {
        if CancelSignal.requested != 0 { exit(143) }
        fail("输入失败（造不出键盘事件，或目标进程中途退出了）")
    }
    print("已输入 \(text.count) 个字符")

case "key":
    guard args.count >= 3, let pid = pid_t(args[1]), let code = UInt16(args[2]) else { fail("用法: dsh-cu key <pid> <keycode> [cmd|shift|alt|ctrl]") }
    requireAlive(pid)
    requireAX()
    var flags: CGEventFlags = []
    for f in args.dropFirst(3) {
        switch f {
        case "cmd": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt": flags.insert(.maskAlternate)
        case "ctrl": flags.insert(.maskControl)
        default: break
        }
    }
    checkKeyboardWindow(pid)
    if CancelSignal.requested != 0 { exit(143) }
    let src = quietSource()
    for down in [true, false] {
        guard let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down) else { fail("按键失败（造不出键盘事件）") }
        e.flags = flags
        e.postToPid(pid)
        usleep(20_000)                                 // 投递是异步的：发完立刻退出，松键偶尔会被丢掉
    }
    if CancelSignal.requested != 0 { exit(143) }
    if flags.contains(.maskCommand), NSRunningApplication(processIdentifier: pid)?.isActive == false {
        // 后台应用收得到这一下（网页自己的快捷键能用），但全选 / 复制 / 粘贴这类走菜单的不执行。照实说，别谎报成功
        print("已按键 \(code)（带 ⌘，目标在后台：全选、复制、粘贴这类系统快捷键多半没生效，请截图确认）")
    } else {
        print("已按键 \(code)")
    }

case "find":
    // OCR 找文字 → 返回屏幕坐标。这是视觉路线真正好用的关键：
    // agent 说「点『登录』」，而不是猜坐标。
    guard args.count >= 2 else { fail("用法: dsh-cu find <文字> [--pid N] [--all]") }
    let needle = args[1]
    let showAll = args.contains("--all")
    // 每张图配上它覆盖的矩形：截屏模式是全局屏幕点（各屏自己的原点和缩放比已在 capture 里换算好），
    // --file 模式是图片像素
    var shots: [(image: CGImage, covered: CGRect)] = []
    var maskWindows: [(pid: pid_t, target: WindowTarget)] = []
    if let file = argValue("--file") {
        // 直接对图片文件 OCR（不截屏）
        guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: file) as CFURL, nil),
              let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { fail("图片读不出来：\(file)") }
        shots = [(cg, CGRect(x: 0, y: 0, width: cg.width, height: cg.height))]
    } else if let id = argValue("--window") {
        guard let n = CGWindowID(id), let rec = onscreenWindowRecord(n),
              argValue("--pid").map({ pid_t($0) == rec.pid }) ?? true
        else { fail("WINDOW_CAPTURE_UNAVAILABLE") }
        maskWindows = [rec]
        shots = [captureWindow(rec.target)]
    } else if let p = argValue("--pid") {
        guard let pid = pid_t(p) else { fail("--pid 要是数字") }
        guard let w = windowInfosOf(pid).first else { fail(noWindow(pid)) }
        maskWindows = [(pid, w)]
        shots = [captureWindow(w)]              // 只截这个窗口（被挡住也是它自己）、只认窗口里的字
    } else {
        maskWindows = onscreenCompositedWindows()
        shots = displays().map { capture($0) }          // 每块屏都找
        if shots.isEmpty { fail("找不到显示器") }
    }

    let want = needle.lowercased()
    var hits: [(String, CGPoint, Float)] = []
    var seenText = 0
    var masks: [CGRect] = []
    if argValue("--file") == nil {
        guard AXIsProcessTrusted() else { fail("AX_DENIED: OCR 脱敏需要辅助功能权限") }
        let deadline = ProcessInfo.processInfo.systemUptime + 5
        for w in maskWindows {
            if ProcessInfo.processInfo.systemUptime >= deadline { masks.append(w.target.rect); continue }
            guard let root = matchingWindow(AXUIElementCreateApplication(w.pid), w.target) else {
                masks.append(w.target.rect); continue
            }
            let scan = WindowScan(root: root, target: w.target, menu: false, finder: false, until: deadline)
            masks += scan.partial == nil ? scan.masks : [w.target.rect]
        }
    }
    for (cg, covered) in shots {
        do {
            let rows = try readOCR(cg, covered, masks: masks)
            seenText += rows.count
            for row in rows {
                guard let box = row.rect, want.isEmpty || want == "*" || row.name.lowercased().contains(want) else { continue }
                hits.append((row.name, CGPoint(x: box.midX, y: box.midY), row.confidence ?? 0))
            }
        } catch { fail("OCR 失败：\(error.localizedDescription)") }
    }
    if hits.isEmpty {
        print("没找到目标文字（OCR 共识别 \(seenText) 段文字）")
        exit(2)
    }
    hits.sort { $0.2 > $1.2 }
    for (i, h) in (showAll ? Array(hits.prefix(limitArg(hits.count))) : [hits[0]]).enumerated() {
        print("\(i)\t\(Int(h.1.x)),\(Int(h.1.y))\t\(String(format: "%.2f", h.2))\t\(h.0)")
    }

case "observe":
    // set-of-mark：把可点元素在截图上编号，模型就能说「点第 7 个」而不是猜坐标
    guard args.count >= 2, let pid = pid_t(args[1]) else { fail("用法: dsh-cu observe <pid> [--out 路径] [--limit N]") }
    if args.contains("--text") {
        var q: JSON = ["op": "observe", "pid": Int(pid), "limit": limitArg(60)]
        for key in ["scope", "query"] { q[key] = argValue("--" + key) }
        if let id = argValue("--window") { guard let n = UInt32(id) else { fail("invalid windowId") }; q["windowId"] = Int(n) }
        do { print(try DesktopService().handle(q)["text"] as? String ?? "") } catch { fail(String(describing: error)) }
        break
    }
    let outPath = argValue("--out") ?? (NSTemporaryDirectory() as NSString).appendingPathComponent("dsh-cu-mark-\(pid).png")
    let maxMark = limitArg(60)
    requireAlive(pid)
    requireAX()

    guard let selected = cliWindow(pid) ?? windowInfosOf(pid).first,
          let win = matchingWindow(AXUIElementCreateApplication(pid), selected) else { fail("WINDOW_CAPTURE_UNAVAILABLE: 窗口未匹配") }
    let winFrame = frame(win) ?? .zero
    guard winFrame.width > 1, winFrame.height > 1 else { fail("拿不到窗口尺寸") }

    let marks = interactiveElements(in: win, limit: maxMark)
    if marks.isEmpty { fail("这个窗口里没找到可交互元素") }

    // 截取已经与 AX 窗口核对的窗口号。
    // （按窗口所在那块屏的原点和缩放比裁，Retina / 副屏 / 负坐标都对）。出图按「点」尺寸
    let (shot, covered) = captureWindow(selected)
    let W = max(1, Int(covered.width.rounded())), H = max(1, Int(covered.height.rounded()))
    let scale = CGFloat(W) / covered.width
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: W, pixelsHigh: H, bitsPerSample: 8, samplesPerPixel: 4,
                                     hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
          let gc = NSGraphicsContext(bitmapImageRep: rep) else { fail("标注图画不出来") }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = gc
    let ctx = gc.cgContext
    ctx.interpolationQuality = .high
    ctx.draw(shot, in: CGRect(x: 0, y: 0, width: W, height: H))
    ctx.setLineWidth(2)
    for (i, m) in marks.enumerated() {
        // 屏幕坐标 → 图片坐标（原点在左下，要翻转 y）
        let x = (m.rect.minX - covered.minX) * scale
        let y = CGFloat(H) - (m.rect.maxY - covered.minY) * scale
        let w = m.rect.width * scale, hh = m.rect.height * scale
        ctx.setStrokeColor(NSColor.systemBlue.withAlphaComponent(0.9).cgColor)
        ctx.stroke(CGRect(x: x, y: y, width: w, height: hh))
        let tag = "\(i + 1)"
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.boldSystemFont(ofSize: 13),
            .foregroundColor: NSColor.white,
        ]
        let ts = NSAttributedString(string: tag, attributes: attrs)
        let sz = ts.size()
        let bx = x, by = y + hh - sz.height - 2
        ctx.setFillColor(NSColor.systemBlue.cgColor)
        ctx.fill(CGRect(x: bx, y: by, width: sz.width + 6, height: sz.height + 2))
        ts.draw(at: NSPoint(x: bx + 3, y: by + 1))
    }
    NSGraphicsContext.restoreGraphicsState()
    guard let png = rep.representation(using: .png, properties: [:]) else { fail("标注图写不出来") }
    do { try png.write(to: URL(fileURLWithPath: outPath)) } catch { fail("标注图写不进 \(outPath)：\(error.localizedDescription)") }

    // 观察时把光标滑到窗口中心，表示"我在看这个"
    if !args.contains("--no-cursor") {
        ensureOverlay()
        overlayPing("move \(Int(winFrame.midX)) \(Int(winFrame.midY))")
        if ProcessInfo.processInfo.environment["DSH_CU_FX"] == "full" {
            overlayPing("fog on")
            overlayPing("lens \(Int(winFrame.midX)) \(Int(winFrame.midY))")
        }
    }
    print(outPath)
    print("window\t\(Int(winFrame.minX)),\(Int(winFrame.minY)) \(Int(winFrame.width))×\(Int(winFrame.height))")
    for (i, m) in marks.enumerated() {
        print("\(i + 1)\t\(m.role)\t\(m.label.prefix(50))\t\(Int(m.rect.midX)),\(Int(m.rect.midY))")
    }

case "click-index":
    guard args.count >= 3, let pid = pid_t(args[1]), let want = Int(args[2]) else { fail("用法: dsh-cu click-index <pid> <编号> [--no-cursor]") }
    requireAlive(pid)
    requireAX()
    guard let selected = cliWindow(pid) ?? windowInfosOf(pid).first,
          let win = matchingWindow(AXUIElementCreateApplication(pid), selected) else { fail("没有匹配的 AX 窗口") }
    guard want >= 1 else { fail("编号从 1 开始") }
    // 跟 observe 同一套枚举、同一个顺序；数到第 want 个就停 —— observe 标多少个都对得上
    let marks = interactiveElements(in: win, limit: want)
    guard want <= marks.count else { fail("编号越界（1...\(marks.count)）") }
    let el = marks[want - 1].el
    // 光标先滑到元素中心、名牌写上要点什么，再按（跟 clickat 一个节奏）
    cursorOverlayOff = args.contains("--no-cursor")
    if !cursorOverlayOff, let f = frame(el) {
        ensureOverlay()
        let name = label(el).replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
        overlayPing(name.isEmpty ? "label 点击" : "label 点击 \(name.count > 14 ? String(name.prefix(13)) + "…" : name)")
        overlayPing("move \(Int(f.midX)) \(Int(f.midY))")
        usleep(300_000)
        overlayPing("click")
    }
    var err = AXUIElementPerformAction(el, kAXPressAction as CFString)
    if err == .actionUnsupported, let f = frame(el), selected.rect.contains(CGPoint(x: f.midX, y: f.midY)) {
        err = postClick(pid: pid, at: CGPoint(x: f.midX, y: f.midY), window: selected) ? .success : .failure
    }
    guard err == .success else { fail("点击失败 (\(err.rawValue))") }
    print("已点击 [\(want)] \(label(el).prefix(40))")

case "scroll", "scroll-lines":
    guard args.count >= 5, let pid = pid_t(args[1]), let x = Double(args[2]), let y = Double(args[3]), let rawDy = Int32(args[4]) else {
        fail("用法: dsh-cu scroll <pid> <x> <y> <dy> [dx] [--no-cursor]")
    }
    requireAlive(pid)
    requireAX()
    // 单位是「行」；约定 dy 正 = 向下滚、dx 正 = 向右。夹到 ±1000，后面取反不会溢出
    let dy = max(-1000, min(1000, rawDy))
    let dx = max(-1000, min(1000, args.count >= 6 ? Int32(args[5]) ?? 0 : 0))
    // 光标先滑到滚动的位置，右上角亮一下滚动方向
    cursorOverlayOff = args.contains("--no-cursor")
    if !cursorOverlayOff {
        ensureOverlay()
        overlayPing("move \(Int(x)) \(Int(y))")
        usleep(300_000)
        overlayPing("scroll \(dy < 0 ? -1 : 1)")
    }
    // CGEvent 的滚轮值方向跟约定相反（wheel1 正 = 向上、wheel2 正 = 向左），所以取反
    guard let e = CGEvent(scrollWheelEvent2Source: quietSource(),
                          units: .line, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0) else { fail("造不出滚动事件") }
    e.location = CGPoint(x: x, y: y)
    let selected = cliWindow(pid, point: e.location).map { (number: Int64($0.id), origin: $0.rect.origin) }
    tagWindow(e, window: selected ?? targetWindow(pid: pid, at: e.location), at: e.location)
    e.postToPid(pid)
    usleep(50_000)                                     // 投递是异步的：发完立刻退出，事件偶尔会被丢掉
    print("已滚动 dy=\(dy) dx=\(dx) 行 @(\(Int(x)),\(Int(y)))")

case "drag":
    guard args.count >= 6, let pid = pid_t(args[1]),
          let x1 = Double(args[2]), let y1 = Double(args[3]),
          let x2 = Double(args[4]), let y2 = Double(args[5]) else {
        fail("用法: dsh-cu drag <pid> <x1> <y1> <x2> <y2> [--no-cursor]")
    }
    requireAlive(pid)
    requireAX()
    // 光标：先滑到起点、按住（尖端一圈光晕），跟着每一步走到终点，再松开 —— 跟浏览器拖拽一个样
    cursorOverlayOff = args.contains("--no-cursor")
    if !cursorOverlayOff {
        ensureOverlay()
        overlayPing("move \(Int(x1)) \(Int(y1))")
        usleep(300_000)
        overlayPing("down")
    }
    let src = quietSource()
    let from = CGPoint(x: x1, y: y1), to = CGPoint(x: x2, y: y2)
    // 整个拖拽都记在按下时的那个窗口上（AppKit 也是把拖动和松开交给按下的窗口）
    let win = cliWindow(pid, point: from).map { (number: Int64($0.id), origin: $0.rect.origin) } ?? targetWindow(pid: pid, at: from)
    let commandPress = needsCommandPress(pid: pid)       // 同 postClick：后台 Chromium 窗口按下要带 ⌘
    func post(_ type: CGEventType, _ pt: CGPoint) {
        guard let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pt, mouseButton: .left) else { return }
        e.setIntegerValueField(.mouseEventClickState, value: 1)
        tagWindow(e, window: win, at: pt)
        e.flags = commandPress && type == .leftMouseDown ? .maskCommand : []
        e.postToPid(pid)
    }
    if CancelSignal.requested != 0 { exit(143) }
    post(.leftMouseDown, from)
    var lastPt = from
    let steps = 12
    for i in 1...steps {
        if CancelSignal.requested != 0 { break }
        let t = Double(i) / Double(steps)
        let pt = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
        post(.leftMouseDragged, pt)
        lastPt = pt
        overlayPing("show \(Int(pt.x)) \(Int(pt.y))")
        usleep(15_000)
    }
    post(.leftMouseUp, lastPt)
    usleep(50_000)                                     // 等松开送到再退出，不然偶尔丢，目标会以为还按着
    overlayPing("up")
    if CancelSignal.requested != 0 { exit(143) }
    print("已拖拽 (\(Int(x1)),\(Int(y1))) → (\(Int(x2)),\(Int(y2)))")

case "apps":
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
        let front = app.isActive ? "*" : " "
        print("\(front)\(app.processIdentifier)\t\(app.localizedName ?? "?")\t\(app.bundleIdentifier ?? "")")
    }

case "launch":
    guard args.count >= 2 else { fail("用法: dsh-cu launch <bundleId 或 应用名>") }
    let target = args[1]
    let demo = args.contains("--demo") && target == "com.apple.calculator"
    if demo, let existing = NSRunningApplication.runningApplications(withBundleIdentifier: target).first {
        print("readonly pid=\(existing.processIdentifier)")
        break
    }
    let cfg = NSWorkspace.OpenConfiguration()
    // Isolate a concurrent user launch. Never treat a reused process as demo-owned.
    if demo { cfg.createsNewApplicationInstance = true }
    let launchStart = Date()
    cfg.activates = false                       // 不抢前台
    let sem = DispatchSemaphore(value: 0)
    var launched: NSRunningApplication?
    // bundleId 优先；查不到（或名字里本来就带点，如 Node.js）再按名字找，名字认各语言的本地化名
    var found = target.contains(".") ? NSWorkspace.shared.urlForApplication(withBundleIdentifier: target) : nil
    if found == nil { found = findApp(named: target) }
    if let url = found {
        NSWorkspace.shared.openApplication(at: url, configuration: cfg) { app, _ in launched = app; sem.signal() }
        _ = sem.wait(timeout: .now() + 10)
        if demo, let a = launched {
            let own = a.bundleIdentifier == target && a.launchDate.map { $0 >= launchStart } == true
            print("\(own ? "interactive" : "readonly") pid=\(a.processIdentifier)")
        }
        else if let a = launched { print("已后台启动 \(a.localizedName ?? target) pid=\(a.processIdentifier)") }
        else { fail("启动超时") }
    } else {
        // 兜底：交给 LaunchServices 按名字找（-g = 不抢前台）
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        p.arguments = ["-g", "-a", target]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { fail("找不到应用 \(target)") }
        p.waitUntilExit()
        guard p.terminationStatus == 0 else {
            fail("找不到应用 \(target)（应用目录里的文件名、各语言名字都对不上，open -a 也找不到；可以改用 bundleId）")
        }
        // open 不回 pid：在运行中的应用里按名字找一下（要转 RunLoop，列表才会刷新）
        let want = target.lowercased()
        var app: NSRunningApplication?
        for _ in 0..<20 where app == nil {
            app = NSWorkspace.shared.runningApplications.first {
                ($0.localizedName ?? "").lowercased() == want
                    || ($0.bundleURL?.deletingPathExtension().lastPathComponent ?? "").lowercased() == want
            }
            if app == nil { RunLoop.current.run(until: Date().addingTimeInterval(0.25)) }
        }
        if let a = app { print("已后台启动 \(a.localizedName ?? target) pid=\(a.processIdentifier)") }
        else { print("已后台启动 \(target)（pid 用 desktop_apps 查）") }
    }

case "shot":
    let out = argValue("--out") ?? (NSTemporaryDirectory() as NSString).appendingPathComponent("dsh-cu-shot.png")
    var rect: CGRect? = nil                     // nil = 整个主屏
    var win: (id: CGWindowID, rect: CGRect)? = nil   // 给了 --pid / --window 就截这个窗口本身
    if let r = argValue("--rect") {
        let n = r.split(separator: ",").compactMap { Double($0) }
        guard n.count == 4, n[2] > 0, n[3] > 0 else { fail("--rect 要写成 x,y,宽,高（屏幕点），收到的是「\(r)」") }
        rect = CGRect(x: n[0], y: n[1], width: n[2], height: n[3])
    } else if let p = argValue("--pid") {
        guard let pid = pid_t(p) else { fail("--pid 要是数字") }
        guard let w = windowInfosOf(pid).first else { fail(noWindow(pid)) }
        win = w
    } else if let v = argValue("--window") {
        guard let id = CGWindowID(v), let w = windowInfo(id) else { fail("WINDOW_CAPTURE_UNAVAILABLE: 窗口 \(v) 不在屏幕上（关掉了、最小化了，或在别的桌面空间）") }
        win = w
    }
    let (img, covered) = win.map { captureWindow($0) } ?? capture(rect)
    // 缩回「点」尺寸：图上 1 像素 = 屏幕 1 点，图上坐标加上 rect 原点就是点击坐标
    writePNG(img, to: out, size: covered.size)
    print(out)
    print("rect\t\(Int(covered.minX.rounded())),\(Int(covered.minY.rounded())) \(Int(covered.width.rounded()))×\(Int(covered.height.rounded()))")

default:
    fail("不认识的命令: \(cmd)")
}

func cliWindow(_ pid: pid_t, point: CGPoint? = nil) -> WindowTarget? {
    let value = cmd == "type" ? (args.count >= 5 && args[args.count-2] == "--window" ? args.last : nil) : argValue("--window")
    guard let value = value else { return nil }
    guard let id = CGWindowID(value), let target = windowInfosOf(pid).first(where: { $0.id == id }),
          point.map({ target.rect.contains($0) }) ?? true else { fail("WINDOW_MISMATCH") }
    return target
}

func checkKeyboardWindow(_ pid: pid_t) {
    guard let w = cliWindow(pid) else { makeMainWindow(pid: pid); return }
    let app = AXUIElementCreateApplication(pid)
    guard let target = matchingWindow(app, w), let main = axElement(attr(app, "AXFocusedWindow") ?? attr(app, "AXMainWindow")),
          CFEqual(target, main) else { fail("WINDOW_MISMATCH: 键盘输入需要目标是应用的当前窗口") }
}

struct VisibleWindow {
    let pid: pid_t, target: WindowTarget, app: String, title: String, layer: Int
    var json: JSON {
        ["pid": Int(pid), "windowId": target.id, "app": app, "title": title, "layer": layer,
         "x": target.rect.minX, "y": target.rect.minY, "width": target.rect.width, "height": target.rect.height]
    }
}

private func isInputMethodOverlay(_ pid: pid_t) -> Bool {
    guard let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy != .regular,
          let path = (app.bundleURL ?? app.executableURL)?.resolvingSymlinksInPath().path else { return false }
    if path.hasPrefix("/System/Library/Input Methods/") || path.hasPrefix("/Library/Input Methods/") ||
        path.hasPrefix(NSHomeDirectory() + "/Library/Input Methods/") { return true }
    return app.bundleIdentifier == "com.apple.TextInputUI.xpc.CursorUIViewService" &&
        path.hasPrefix("/System/Library/PrivateFrameworks/TextInputUIMacHelper.framework/")
}

func visibleWindows(titles: Bool = true, pid onlyPID: pid_t? = nil, includePanels: Bool = false) -> [VisibleWindow] {
    let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [JSON] ?? []
    var axTitles = [pid_t: [CGWindowID: String]](), imeOverlay = [pid_t: Bool]()
    return info.compactMap { row in
        guard let layer = row[kCGWindowLayer as String] as? Int,
              let pid = row[kCGWindowOwnerPID as String] as? pid_t,
              onlyPID == nil || onlyPID == pid,
              layer == 0 || (includePanels && layer > 0 && row[kCGWindowAlpha as String] as? Double != 0 &&
                row[kCGWindowOwnerName as String] as? String != "dsh-cursor-overlay" &&
                !(imeOverlay[pid] ?? { let v = isInputMethodOverlay(pid); imeOverlay[pid] = v; return v }())),
              let target = cgWindow(row) else { return nil }
        var title = titles ? (row[kCGWindowName as String] as? String ?? "") : ""
        if titles && title.isEmpty && AXIsProcessTrusted() {
            if axTitles[pid] == nil {
                let app = AXUIElementCreateApplication(pid)
                AXUIElementSetMessagingTimeout(app, 0.15)
                var map = [CGWindowID: String]()
                for w in attr(app, "AXWindows") as? [AXUIElement] ?? [] {
                    AXUIElementSetMessagingTimeout(w, 0.15)
                    if let id = axWindowNumber(w) { map[id] = str(w, "AXTitle") }
                }
                axTitles[pid] = map
            }
            title = axTitles[pid]?[target.id] ?? ""
        }
        return VisibleWindow(pid: pid, target: target, app: cleanText(row[kCGWindowOwnerName as String] as? String ?? "?"),
                             title: sensitive(title) ? "••••" : cleanText(title), layer: layer)
    }
}

/// 某个 pid 的普通窗口，前面的在前：窗口号 + 屏幕矩形（CGWindowList，不需要 AX）。
/// 只有当前屏幕上看得到的：最小化的、在别的桌面空间的不在里面
func windowInfosOf(_ pid: pid_t) -> [(id: CGWindowID, rect: CGRect)] {
    visibleWindows(titles: false, pid: pid).map(\.target)
}

/// 按窗口号找一个在屏幕上的窗口（返回同一条 CG 记录里的 pid 与矩形，供截图和 OCR 遮罩共用）
func onscreenWindowRecord(_ id: CGWindowID) -> (pid: pid_t, target: WindowTarget)? {
    let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]] ?? []
    guard let w = info.first, (w[kCGWindowIsOnscreen as String] as? Bool) == true,
          let pid = w[kCGWindowOwnerPID as String] as? pid_t, let target = cgWindow(w) else { return nil }
    return (pid, target)
}

/// 参与屏幕合成的全部在屏窗口（含普通层与浮动层，跳过透明窗口和自家光标浮层）
func onscreenCompositedWindows() -> [(pid: pid_t, target: WindowTarget)] {
    let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [JSON] ?? []
    return info.compactMap { row in
        guard let layer = row[kCGWindowLayer as String] as? Int, layer >= 0,
              row[kCGWindowAlpha as String] as? Double != 0,
              row[kCGWindowOwnerName as String] as? String != "dsh-cursor-overlay",
              let pid = row[kCGWindowOwnerPID as String] as? pid_t,
              let target = cgWindow(row) else { return nil }
        return (pid, target)
    }
}

/// 按窗口号找一个在屏幕上的普通窗口
func windowInfo(_ id: CGWindowID) -> (id: CGWindowID, rect: CGRect)? {
    onscreenWindowRecord(id)?.target
}

func cgWindow(_ w: [String: Any]) -> (id: CGWindowID, rect: CGRect)? {
    guard let n = w[kCGWindowNumber as String] as? Int,
          let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { return nil }
    return (CGWindowID(n), CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0))
}

func topWindow(at point: CGPoint, rows: [JSON]) -> CGWindowID? {
    for row in rows {
        guard let w = cgWindow(row), w.rect.contains(point), row[kCGWindowAlpha as String] as? Double != 0 else { continue }
        if row[kCGWindowOwnerName as String] as? String == "dsh-cursor-overlay" { continue }
        if let pid = row[kCGWindowOwnerPID as String] as? pid_t {
            var path = [CChar](repeating: 0, count: Int(MAXPATHLEN)*4)
            if proc_pidpath(pid, &path, UInt32(path.count)) > 0,
               URL(fileURLWithPath: String(cString: path)).lastPathComponent == "dsh-cursor-overlay" { continue }
        }
        return w.id
    }
    return nil
}

func noWindow(_ pid: pid_t) -> String {
    "pid \(pid) 没有可见窗口（应用没开窗口、窗口最小化了，或在别的桌面空间）"
}

/// 按名字找应用：先认文件名，再认各语言的本地化名（「计算器」→ Calculator.app）
func findApp(named target: String) -> URL? {
    let fm = FileManager.default
    let dirs = ["/System/Applications", "/Applications", "/System/Applications/Utilities", "/Applications/Utilities",
                (NSHomeDirectory() as NSString).appendingPathComponent("Applications")]
    for d in dirs {
        let u = URL(fileURLWithPath: d).appendingPathComponent("\(target).app")
        if fm.fileExists(atPath: u.path) { return u }
    }
    let want = target.lowercased()
    for d in dirs {
        for name in (try? fm.contentsOfDirectory(atPath: d)) ?? [] where name.hasSuffix(".app") {
            let u = URL(fileURLWithPath: d).appendingPathComponent(name)
            if appNames(u).contains(want) { return u }
        }
    }
    return nil
}

/// 一个应用的所有名字（小写）：文件名、当前语言的显示名、各语言的 CFBundleDisplayName / CFBundleName
func appNames(_ url: URL) -> Set<String> {
    let keys = ["CFBundleDisplayName", "CFBundleName"]
    let res = url.appendingPathComponent("Contents/Resources")
    var names = [url.deletingPathExtension().lastPathComponent, FileManager.default.displayName(atPath: url.path)]
    // 系统应用：所有语言的名字在一个 InfoPlist.loctable 里
    if let table = NSDictionary(contentsOf: res.appendingPathComponent("InfoPlist.loctable")) as? [String: Any] {
        for case let d as [String: Any] in table.values { names += keys.compactMap { d[$0] as? String } }
    }
    // 第三方应用：每种语言一个 xx.lproj/InfoPlist.strings
    for lproj in (try? FileManager.default.contentsOfDirectory(atPath: res.path)) ?? [] where lproj.hasSuffix(".lproj") {
        let f = res.appendingPathComponent(lproj).appendingPathComponent("InfoPlist.strings")
        if let d = NSDictionary(contentsOf: f) as? [String: Any] { names += keys.compactMap { d[$0] as? String } }
    }
    return Set(names.map { $0.lowercased() })
}

// ── 截图：按显示器算原点和缩放比 ─────────────────────────────────────────────
// CGWindowList / AX / CGEvent 用的都是全局「点」坐标（主屏左上为原点，副屏可以是负数）；
// screencapture 出的是「像素」图（Retina 是 2 倍）。缩放比按实际出图算，不靠猜。
// 截法：screencapture -R x,y,w,h 直接吃全局点坐标（它内部走 ScreenCaptureKit 的按矩形截图），
// 不用猜 -D 的屏幕序号跟 CGGetActiveDisplayList 是不是一个顺序。矩形先裁到一块屏以内，缩放比才统一。

/// 在用的显示器（全局点坐标）
func displays() -> [CGRect] {
    var n: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &n) == .success, n > 0 else { return [] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(n))
    guard CGGetActiveDisplayList(n, &ids, &n) == .success else { return [] }
    return ids.prefix(Int(n)).map { CGDisplayBounds($0) }
}

/// 要截的范围：rect 落在哪块屏（交集最大）就裁到那块屏以内、取整；rect 为 nil = 整个主屏。
/// 返回（要截的全局矩形，它所在的那块屏）；不在任何屏上回 nil
func captureTarget(_ rect: CGRect?, displays all: [CGRect], main: CGRect) -> (want: CGRect, screen: CGRect)? {
    guard let r = rect else { return (main, main) }
    let area = { (x: CGRect) -> CGFloat in x.isNull ? 0 : x.width * x.height }
    guard let b = all.filter({ area($0.intersection(r)) > 0 })
                     .max(by: { area($0.intersection(r)) < area($1.intersection(r)) }) else { return nil }
    let want = r.intersection(b).integral.intersection(b)
    guard !want.isNull, want.width >= 1, want.height >= 1 else { return nil }
    return (want, b)
}

/// screencapture 的 -R 参数（全局点，整数）。贴着 -R 写，负坐标才不会被当成另一个选项
func rectArg(_ r: CGRect) -> String {
    "-R\(Int(r.minX)),\(Int(r.minY)),\(Int(r.width)),\(Int(r.height))"
}

/// 出图跟要截的范围同比例才算截对了（缩放比 = 像素 / 点）
func fits(_ img: CGImage, _ r: CGRect) -> Bool {
    let sx = CGFloat(img.width) / r.width, sy = CGFloat(img.height) / r.height
    return sx >= 0.5 && abs(sx - sy) < 0.05
}

/// 跑一次 screencapture（-x 不出声），把图读进内存；失败回 nil 和原因
func screencapture(_ opts: String...) -> (image: CGImage?, error: String) {
    let tmp = privateTemp("shot-\(UUID().uuidString.prefix(8)).png")
    defer { try? FileManager.default.removeItem(atPath: tmp) }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    p.arguments = ["-x"] + opts + [tmp]
    p.standardOutput = FileHandle.nullDevice
    let errPipe = Pipe()
    p.standardError = errPipe
    do { try p.run() } catch { return (nil, "起不来 screencapture：\(error.localizedDescription)") }
    let errText = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    p.waitUntilExit()
    // 先整个读进内存再删文件：CGImageSource 可能按需回头读文件
    guard p.terminationStatus == 0, let data = FileManager.default.contents(atPath: tmp),
          let src = CGImageSourceCreateWithData(data as CFData, nil),
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        return (nil, "screencapture \(opts.joined(separator: " ")) 退出码 \(p.terminationStatus)\(errText.isEmpty ? "" : "：\(errText)")")
    }
    return (img, "")
}

/// 截 rect（全局点）；rect 为 nil 就是整个主屏。返回像素图，和它实际覆盖的全局矩形（伸出屏幕的部分会被裁掉）
func capture(_ rect: CGRect?) -> (image: CGImage, covered: CGRect) {
    let main = CGDisplayBounds(CGMainDisplayID())
    guard let t = captureTarget(rect, displays: displays(), main: main) else {
        fail(rect == nil ? "找不到显示器" : "窗口不在任何一块屏幕的可见范围里")
    }
    let shot = screencapture(rectArg(t.want))
    if let img = shot.image {
        guard fits(img, t.want) else {
            fail("截到的图（\(img.width)×\(img.height) 像素）跟要截的范围（\(Int(t.want.width))×\(Int(t.want.height)) 点）对不上，坐标没法换算")
        }
        return (img, t.want)
    }
    // -R 不行时：目标在主屏就退回整屏截再裁（-D1 文档写明是主屏，序号不会错）；副屏没有可靠的退路，直接报错
    if t.screen == main, let full = screencapture("-D1").image, fits(full, main),
       let cropped = full.cropping(to: pixelRect(t.want, screen: main, imageWidth: full.width, imageHeight: full.height)) {
        return (cropped, t.want)
    }
    fail("截图失败（\(shot.error)）。多半是 DSH 没有屏幕录制权限，或屏幕锁着")
}

/// 截窗口本身（-l 窗口号，-o 不带阴影）：被别的窗口挡住、在后台都截得到它自己，出图覆盖的就是窗口矩形。
/// 截不到或尺寸不符时直接报错，避免读取覆盖它的窗口。
func captureWindow(_ w: (id: CGWindowID, rect: CGRect)) -> (image: CGImage, covered: CGRect) {
    if w.rect.width >= 1, w.rect.height >= 1, let img = screencapture("-o", "-l\(w.id)").image, fits(img, w.rect) {
        return (img, w.rect)
    }
    fail("WINDOW_CAPTURE_UNAVAILABLE: 不能单独截取窗口 \(w.id)")
}

/// 全局点矩形 → 那块屏截图里的像素矩形：先减屏幕原点，再乘这块屏的缩放比
func pixelRect(_ r: CGRect, screen b: CGRect, imageWidth: Int, imageHeight: Int) -> CGRect {
    let sx = CGFloat(imageWidth) / b.width, sy = CGFloat(imageHeight) / b.height
    return CGRect(x: (r.minX - b.minX) * sx, y: (r.minY - b.minY) * sy, width: r.width * sx, height: r.height * sy).integral
}

/// 写 PNG；给了 size 就先缩放到那个像素尺寸（传「点」尺寸 = 图上 1 像素对应屏幕 1 点）
func writePNG(_ img: CGImage, to path: String, size: CGSize? = nil) {
    var out = img
    if let s = size {
        let w = max(1, Int(s.width.rounded())), h = max(1, Int(s.height.rounded()))
        if w != img.width || h != img.height {
            guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                  let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { fail("缩放截图失败") }
            ctx.interpolationQuality = .high
            ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
            guard let scaled = ctx.makeImage() else { fail("缩放截图失败") }
            out = scaled
        }
    }
    guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, "public.png" as CFString, 1, nil) else {
        fail("写不了 \(path)")
    }
    CGImageDestinationAddImage(dest, out, nil)
    guard CGImageDestinationFinalize(dest) else { fail("写不了 \(path)") }
}

// ── 系统级光标浮层联动 ──────────────────────────────────────────────────────
// 用 ~/.dsh/bin/dsh-cursor 那个常驻 NSPanel 浮层：操作时把光标飘过去，
// 用户想看就看得见；它不抢前台、点击穿透，所以不影响任何东西。
// 浮层没在跑就静默跳过。

var cursorOverlayOff = false

/// FIFO 能以非阻塞方式打开 = 有读者 = 浮层活着、收得到指令
func openOverlayFIFO() -> Int32 {
    let fd = open(cursorFifo, O_WRONLY | O_NONBLOCK | O_NOFOLLOW)
    guard fd >= 0 else { return -1 }
    var st = stat()
    guard fstat(fd, &st) == 0, st.st_mode & S_IFMT == S_IFIFO, st.st_uid == getuid() else {
        close(fd)
        return -1
    }
    return fd
}

func overlayReady() -> Bool {
    let fd = openOverlayFIFO()
    guard fd >= 0 else { return false }
    close(fd)
    return true
}

func overlayRunning() -> Bool {
    let file = URL(fileURLWithPath: cursorFifo).deletingLastPathComponent().appendingPathComponent("dsh-cursor-overlay.pid")
    let fd = open(file.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
    guard fd >= 0 else { return false }
    defer { close(fd) }
    var st = stat()
    var data = [UInt8](repeating: 0, count: 16)
    guard fstat(fd, &st) == 0, st.st_mode & S_IFMT == S_IFREG, st.st_uid == getuid(),
          st.st_size > 0, st.st_size <= data.count else { return false }
    let count = read(fd, &data, data.count)
    guard count > 0, let pid = Int32(String(decoding: data.prefix(count), as: UTF8.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)), pid > 1 else { return false }
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout.size(ofValue: info))
    var executable = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size && info.pbi_uid == getuid() &&
        proc_pidpath(pid, &executable, UInt32(executable.count)) > 0 &&
        URL(fileURLWithPath: String(cString: executable)).lastPathComponent == "dsh-cursor-overlay"
}

/// 浮层没在跑就拉起来（跟插件里的 ensureCursor 一个意思，让命令行单独用也有特效）
func ensureOverlay() {
    if overlayReady() { return }
    // 进程在、FIFO 还没好 = 刚起（刚装好的二进制第一次启动 macOS 要验一下，会慢一点）：等它，别再起第二个
    if !overlayRunning() {
        let bin = NSString(string: "~/.dsh/bin/dsh-cursor-overlay").expandingTildeInPath
        guard FileManager.default.isExecutableFile(atPath: bin) else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: bin)
        p.arguments = ["--fifo", cursorFifo]                      // 明着传：旧版浮层默认还是 /tmp 下那个公用路径
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try? p.run()
    }
    for _ in 0..<40 {                                     // 最多等 2 秒
        if overlayReady() { return }
        usleep(50_000)
    }
}

func overlayPing(_ cmd: String) {
    guard !cursorOverlayOff else { return }
    // 关键：O_NONBLOCK。FIFO 没读者时普通 open 会**永久阻塞**，
    // 之前就是这样把整个点击卡超时的。没读者就直接跳过，绝不能拖慢操作。
    let fd = openOverlayFIFO()
    guard fd >= 0 else { return }
    var bytes = Array((cmd + "\n").utf8)
    _ = write(fd, &bytes, bytes.count)
    close(fd)
}

// ── CGEvent 投递（不移动真实鼠标）────────────────────────────────────────────

/// 目标进程在这个点上最靠前的窗口：窗口号 + 窗口左上角（屏幕坐标，左上原点）。没有就 nil
func targetWindow(pid: pid_t, at p: CGPoint) -> (number: Int64, origin: CGPoint)? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
    for w in list {                                      // 列表是从前往后排的
        guard (w[kCGWindowOwnerPID as String] as? Int).map({ pid_t($0) }) == pid,
              let b = w[kCGWindowBounds as String] as? NSDictionary,
              let r = CGRect(dictionaryRepresentation: b as CFDictionary), r.contains(p),
              let n = w[kCGWindowNumber as String] as? Int else { continue }
        if let a = w[kCGWindowAlpha as String] as? Double, a == 0 { continue }
        return (Int64(n), r.origin)
    }
    return nil
}

/// 事件里没公开的两样东西。放在 enum 的静态成员里（用到时才初始化）：这个文件是脚本式顶层代码，
/// 写在 switch 后面的全局 let 在 switch 跑的时候还没赋值，读到的是 0 / nil
enum WindowEventFields {
    typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
    /// 系统私有的 CGEventSetWindowLocation（窗口内坐标）。按名字现找，找不到就只填窗口号
    static let setWindowLocation: SetWindowLocation? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation")
        .map { unsafeBitCast($0, to: SetWindowLocation.self) }
    /// 窗口号字段：没写进公开头文件，AppKit 的 NSEvent.windowNumber 读的就是它
    static let windowNumber = CGEventField(rawValue: 51)!
}

/// 目标是不是 Chromium 内核（Electron 应用、Chrome 系浏览器）：看应用包里有没有这类框架
func isChromium(pid: pid_t) -> Bool {
    guard let url = NSRunningApplication(processIdentifier: pid)?.bundleURL else { return false }
    let fw = url.appendingPathComponent("Contents/Frameworks")
    let names = (try? FileManager.default.contentsOfDirectory(atPath: fw.path)) ?? []
    return names.contains { name in
        name == "Electron Framework.framework" || name.hasSuffix("Helper (Renderer).app")
            || (name.hasSuffix(" Framework.framework")
                && FileManager.default.fileExists(atPath: fw.appendingPathComponent(name).appendingPathComponent("Versions/Current/Helpers").path))
    }
}

/// 后台的 Chromium / Electron 窗口不收「激活窗口的那一下」点击（DSH 自己就是），按下也就被丢了。
/// 按下那一下带上 ⌘：AppKit 会把它直接交给页面、不激活窗口。松开和 click 不带 ⌘，页面看到的就是普通点击
func needsCommandPress(pid: pid_t) -> Bool {
    guard let app = NSRunningApplication(processIdentifier: pid), !app.isActive else { return false }
    return isChromium(pid: pid)
}

/// postToPid 造出来的鼠标事件不带窗口号（0）、也没有窗口内坐标。AppKit / Electron 找不到窗口，
/// 就把点击、拖拽、滚轮丢了（DSH 自己的窗口、普通 AppKit 窗口都这样）。
/// 填上窗口号和窗口内坐标，事件才会送进那个窗口，而且照样不抢前台、不动真实鼠标
func tagWindow(_ e: CGEvent, window: (number: Int64, origin: CGPoint)?, at p: CGPoint) {
    guard let w = window else { return }
    e.setIntegerValueField(WindowEventFields.windowNumber, value: w.number)
    WindowEventFields.setWindowLocation?(e, CGPoint(x: p.x - w.origin.x, y: p.y - w.origin.y))
}

/// 投递给目标进程的事件用这个源。系统默认每发一个合成事件，就把本机真实的键盘鼠标冻住 0.25 秒
/// （localEventsSuppressionInterval）：点一下卡一下，给 Chromium 逐字打字时整段都动不了，
/// 用户觉得插件在跟他抢鼠标（issue #2，实测发事件期间真实鼠标一像素都动不了）。投递给 pid 的事件不碰真实鼠标，不用冻
func quietSource() -> CGEventSource? {
    guard let s = CGEventSource(stateID: .hidSystemState) else { return nil }
    s.localEventsSuppressionInterval = 0
    let all: CGEventFilterMask = [.permitLocalMouseEvents, .permitLocalKeyboardEvents, .permitSystemDefinedEvents]
    s.setLocalEventsFilterDuringSuppressionState(all, state: .eventSuppressionStateSuppressionInterval)
    s.setLocalEventsFilterDuringSuppressionState(all, state: .eventSuppressionStateRemoteMouseDrag)
    return s
}

/// global=false：投递给目标进程（不移动真实鼠标）；true：走系统事件（会移动真实鼠标，兼容性最好）
func postClick(pid: pid_t, at point: CGPoint, global: Bool = false, window: WindowTarget? = nil) -> Bool {
    let src = global ? CGEventSource(stateID: .hidSystemState) : quietSource()
    let win = global ? nil : (window.map { (number: Int64($0.id), origin: $0.rect.origin) } ?? targetWindow(pid: pid, at: point))
    let commandPress = !global && needsCommandPress(pid: pid)
    for (type, button) in [(CGEventType.leftMouseDown, CGMouseButton.left), (CGEventType.leftMouseUp, CGMouseButton.left)] {
        guard let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return false }
        e.setIntegerValueField(.mouseEventClickState, value: 1)
        if global {
            if type == .leftMouseDown { CGWarpMouseCursorPosition(point) }   // 让光标也过去
            e.post(tap: .cghidEventTap)
        } else {
            tagWindow(e, window: win, at: point)
            e.flags = commandPress && type == .leftMouseDown ? .maskCommand : []
            e.postToPid(pid)
        }
        usleep(30_000)
    }
    if !global && window == nil { makeMainWindow(pid: pid, at: point) }   // 跟真点一样：点了哪个窗口，接下来的输入就进哪个
    return true
}

/// 后台应用没有「当前窗口」时，发给它的按键没人接，打的字全丢（Chromium / Electron 必然这样，DSH 自己就是）。
/// 用辅助功能把窗口设成它自己的主窗口：应用不会被激活、不抢前台，按键就有了去处。
/// 给了坐标就设那个点上的窗口（点哪个窗口，之后的输入就进哪个），没给就设它现在的主窗口
func makeMainWindow(pid: pid_t, at p: CGPoint? = nil) {
    guard let app = NSRunningApplication(processIdentifier: pid), !app.isActive else { return }
    let ax = AXUIElementCreateApplication(pid)
    let wins = (attr(ax, kAXWindowsAttribute as String) as? [AXUIElement]) ?? []
    var target: AXUIElement?
    if let p = p {
        target = wins.first { frame($0)?.contains(p) == true }
    } else if let m = attr(ax, kAXMainWindowAttribute as String), CFGetTypeID(m) == AXUIElementGetTypeID() {
        target = (m as! AXUIElement)
    } else {
        target = wins.first
    }
    guard let w = target else { return }
    AXUIElementSetAttributeValue(w, kAXMainAttribute as CFString, kCFBooleanTrue)
}

enum CancelSignal {
    static var requested: sig_atomic_t = 0
    static func install() {
        signal(SIGTERM) { _ in CancelSignal.requested = 1 }
        signal(SIGINT) { _ in CancelSignal.requested = 1 }
    }
}

func postText(pid: pid_t, _ text: String) -> Bool {
    let src = quietSource()
    let units = Array(text.utf16)
    // AppKit 应用一个按键事件就能收下整段字。Chromium / Electron 在后台只认一个字符的按键，
    // 一次塞多个字（中文、表情、"ab"）整段丢，所以拆成一个 UTF-16 单元一发（表情的两半它自己会拼上）
    let chunks = isChromium(pid: pid) ? units.map { [$0] } : [units]
    for chunk in chunks {
        if CancelSignal.requested != 0 { usleep(20_000); return false }
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) else { return false }
        down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        down.postToPid(pid)
        usleep(chunks.count > 1 ? 5_000 : 20_000)
        up.postToPid(pid)
        if chunks.count > 1 { usleep(5_000) }
    }
    usleep(20_000)                                     // 同上：等松键送到再退出
    return true
}

// MARK: - Private JSONL protocol

typealias JSON = [String: Any]
typealias WindowTarget = (id: CGWindowID, rect: CGRect)

struct ServiceError: Error, CustomStringConvertible {
    let code: String
    let message: String
    init(_ code: String, _ message: String) { self.code = code; self.message = message }
    var description: String { "\(code): \(message)" }
}

func jsonLine(_ object: JSON) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          let line = String(data: data, encoding: .utf8) else { return #"{"ok":false,"code":"INVALID_RESPONSE","error":"JSON"}"# }
    return line
}

func sessionState() -> String {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return "unknown" }
    if let locked = session["CGSSessionScreenIsLocked"] as? Bool { return locked ? "locked" : "unlocked" }
    // WindowServer normally omits the locked key on the active unlocked console.
    return session[kCGSessionOnConsoleKey as String] as? Bool == true ? "unlocked" : "unknown"
}

func engineStatus() -> JSON {
    ["sessionState": sessionState(), "accessibility": AXIsProcessTrusted(),
     "screenRecording": CGPreflightScreenCaptureAccess(), "engineProtocol": String(ENGINE_PROTOCOL),
     "caps": ["window-shot", "serve-v3", "wait-v1", "batch-v1"]]
}

func startTime(_ pid: pid_t) -> String? {
    var info = proc_bsdinfo()
    let count = Int32(MemoryLayout.size(ofValue: info))
    guard pid > 0, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, count) == count else { return nil }
    return "\(info.pbi_start_tvsec).\(info.pbi_start_tvusec)"
}

func axElement(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

func axWindowNumber(_ window: AXUIElement) -> CGWindowID? {
    typealias Function = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    struct Symbol {
        static let get = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
            .map { unsafeBitCast($0, to: Function.self) }
    }
    var id: CGWindowID = 0
    guard Symbol.get?(window, &id) == .success, id != 0 else { return nil }
    return id
}

func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX-b.minX) < 2 && abs(a.minY-b.minY) < 2 && abs(a.width-b.width) < 2 && abs(a.height-b.height) < 2
}

enum ChromiumAccessibility {
    private static var checked = [pid_t: String]()
    static func prepare(_ app: AXUIElement) {
        var pid: pid_t = 0
        guard AXUIElementGetPid(app, &pid) == .success, let birth = startTime(pid), checked[pid] != birth else { return }
        checked = checked.filter { startTime($0.key) == $0.value }
        checked[pid] = birth
        if isChromium(pid: pid) {
            AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
            usleep(80_000)
        }
    }
}

func matchingWindow(_ app: AXUIElement, _ target: WindowTarget, prepare: Bool = true) -> AXUIElement? {
    if prepare { ChromiumAccessibility.prepare(app) }
    let wins = attr(app, "AXWindows") as? [AXUIElement] ?? []
    let pairs = wins.map { window in
        AXUIElementSetMessagingTimeout(window, 0.15)
        return (window, axWindowNumber(window))
    }
    if let exact = pairs.first(where: { $0.1 == target.id }) { return exact.0 }
    var pid: pid_t = 0
    guard AXUIElementGetPid(app, &pid) == .success else { return nil }
    let normal = windowInfosOf(pid)
    guard normal.contains(where: { $0.id == target.id }),
          normal.filter({ sameFrame($0.rect, target.rect) }).count == 1 else { return nil }
    let candidates = pairs.filter { $0.1 == nil && frame($0.0).map { sameFrame($0, target.rect) } == true }
    return candidates.count == 1 ? candidates[0].0 : nil
}

func cleanText(_ s: String) -> String {
    String(s.prefix(512)).components(separatedBy: .newlines).joined(separator: " ").replacingOccurrences(of: "\t", with: " ")
}

func sensitive(_ string: String) -> Bool {
    string.range(of: #"pass(word|code|wd|phrase)|\bpwd\b|\bpin\b|(api|access|private)[_\s-]?key|secret|token|one.?time|verification.?code|otp|密码|密碼|口令|密钥|密鑰|验证码|驗證碼"#,
                 options: [.regularExpression, .caseInsensitive]) != nil
}

private var textInputRoles: Set<String> { ["AXTextField","AXTextArea","AXComboBox","AXSearchField"] }
private func digitLabel(_ s: String) -> Bool {
    s.range(of: #"(第\s*[0-9一二三四五六七八九十]+\s*位|\b(digit|code|pin)[\s_#-]*[0-9]+\b)"#,
            options: [.regularExpression, .caseInsensitive]) != nil
}

struct AXIdentity {
    let role: String, subrole: String, name: String
    let secret: Bool
    let signature: String
    init(_ el: AXUIElement, role knownRole: String? = nil, inherited: Bool = false) {
        var readFailed = false
        func readOptional(_ target: AXUIElement, _ key: String) -> CFTypeRef? {
            var out: CFTypeRef?
            let err = AXUIElementCopyAttributeValue(target, key as CFString, &out)
            if err == .success { return out }
            if err != .attributeUnsupported && err != .noValue { readFailed = true }
            return nil
        }
        func readStrOpt(_ target: AXUIElement, _ key: String) -> String? {
            guard let raw = readOptional(target,key) else { return nil }
            if let string = raw as? String { return string }
            if key == "AXValue", let number = raw as? NSNumber { return number.stringValue }
            readFailed = true
            return nil
        }
        role = knownRole ?? readStrOpt(el, "AXRole") ?? ""
        subrole = readStrOpt(el, "AXSubrole") ?? ""
        let id = readStrOpt(el, "AXIdentifier") ?? ""
        let title = readStrOpt(el, "AXTitle") ?? ""
        let description = readStrOpt(el, "AXDescription") ?? ""
        let titleElement = axElement(readOptional(el, "AXTitleUIElement"))
        if let label = titleElement { AXUIElementSetMessagingTimeout(label, 0.15) }
        let titled = titleElement.flatMap { readStrOpt($0, "AXTitle") ?? (readStrOpt($0, "AXRole") == "AXStaticText" ? readStrOpt($0, "AXValue") : nil) }
        let labels = [title, titled, description, readStrOpt(el, "AXPlaceholderValue"), readStrOpt(el, "AXHelp")].compactMap { $0 }
        let name = labels.first { !$0.isEmpty } ?? ""
        let caption = role == "AXStaticText" ? readStrOpt(el, "AXValue") ?? "" : ""
        let sensitiveLabel = role == "AXStaticText" && (sensitive(caption) || digitLabel(caption))
        let isTextField = textInputRoles.contains(role)
        let metadata = (labels + [id]).joined(separator: " ")
        secret = inherited || readFailed || sensitiveLabel || subrole == "AXSecureTextField" || sensitive(metadata) || (role == "AXStaticText" && digitLabel(metadata)) ||
            (isTextField && (digitLabel(metadata) || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
        // Only an opaque fingerprint of the original identity persists for sensitive fields.
        let key = [role, subrole, id, name].joined(separator: "\u{1f}")
        signature = Data(SHA256.hash(data: Data(key.utf8))).base64EncodedString()
        self.name = secret ? "••••" : cleanText(name)
    }
}

func writable(_ el: AXUIElement, _ key: String) -> Bool {
    guard !ScanClock.expired else { return false }
    var yes: DarwinBoolean = false
    return ScanClock.checked(AXUIElementIsAttributeSettable(el, key as CFString, &yes)) == .success && yes.boolValue
}

// Shared parent links allow a receipt to compare just the affected subtree,
// including children that were removed by the action and no longer answer AX calls.
final class AXBranch {
    let el: AXUIElement
    let parent: AXBranch?
    let path: String
    let inheritedSecret: Bool
    init(_ el: AXUIElement, parent: AXBranch?, path: String, inheritedSecret: Bool) {
        self.el = el; self.parent = parent; self.path = path; self.inheritedSecret = inheritedSecret
    }
}

struct Entry {
    var ref = ""
    var parent: AXBranch? = nil
    var countsAsControl = false
    var captionOnly = false
    var confidence: Float? = nil
    let el: AXUIElement?
    let role: String
    var name: String
    let signature: String, parentPath: String
    let rect: CGRect?
    let press: Bool, secret: Bool
    let state: [String]
    func inside(_ root: AXUIElement) -> Bool {
        if let el = el, CFEqual(el, root) { return true }
        var branch = parent
        while let node = branch {
            if CFEqual(node.el, root) { return true }
            branch = node.parent
        }
        return false
    }
    var line: String {
        let point = rect.map { " @\(Int($0.midX)),\(Int($0.midY))" } ?? ""
        let path = parentPath.isEmpty ? "" : " in \(parentPath)"
        let detail = state.isEmpty ? "" : " " + state.joined(separator: " ")
        return "[\(ref)] \(role) «\(name)»\(point)\(detail)\(path)"
    }
}

struct AXSeen {
    private var buckets = [CFHashCode: [AXUIElement]]()
    mutating func insert(_ el: AXUIElement) -> Bool {
        let h = CFHash(el)
        if buckets[h]?.contains(where: { CFEqual($0, el) }) == true { return false }
        buckets[h, default: []].append(el)
        return true
    }
}

struct WindowScan {
    var entries: [Entry] = [], masks: [CGRect] = []
    var partial: String?
    var sparse: Bool { entries.lazy.filter { $0.countsAsControl }.prefix(3).count < 3 }
    init(root: AXUIElement?, target: WindowTarget, menu: Bool, finder: Bool, branch: AXBranch? = nil, includeCaptions: Bool = false, until: TimeInterval = .infinity) {
        guard let root = root else { partial = "AX_UNAVAILABLE"; return }
        let deadline = min(until, ProcessInfo.processInfo.systemUptime + 2.5)
        ScanClock.deadline = deadline
        ScanClock.interrupted = false
        defer {
            if ScanClock.expired { partial = partial ?? "time" }
            if ScanClock.interrupted { partial = partial ?? "AX_UNAVAILABLE" }
            ScanClock.deadline = nil
        }
        var seen = AXSeen(), visited = 0
        let rootSecret = (branch?.inheritedSecret ?? false) || hasSensitiveContext(root)
        var stack = [(root, branch?.path ?? "", rootSecret, branch?.parent)]
        let actions: Set<String> = ["AXPress", "AXConfirm", "AXShowMenu", "AXIncrement", "AXDecrement"]
        let roles = INTERACTIVE.union(["AXRow", "AXCell", "AXOutlineRow", "AXMenuButton", "AXMenuBarItem"])
        var positions: [String: [Int]] = [:]
        while let (el, path, inherited, parent) = stack.popLast() {
            guard visited < 2500, ProcessInfo.processInfo.systemUptime < deadline else {
                partial = visited >= 2500 ? "nodes" : "time"; break
            }
            guard seen.insert(el) else { continue }
            visited += 1
            AXUIElementSetMessagingTimeout(el, Float(min(0.15, max(0.001, deadline - ProcessInfo.processInfo.systemUptime))))
            let identity = str(el, "AXRole").flatMap { role in
                role.isEmpty ? nil : AXIdentity(el, role: role, inherited: inherited)
            }
            if let id = identity {
                let box = frame(el)
                if id.secret {
                    if let r = box, !r.isEmpty { masks.append(r) }
                    else { partial = partial ?? "AX_UNAVAILABLE" }
                }
                if ScanClock.expired { partial = "time"; break }
                var names: CFArray?
                _ = ScanClock.checked(AXUIElementCopyActionNames(el, &names))
                let supported = Set(names as? [String] ?? [])
                let interactive = !actions.isDisjoint(with: supported) || roles.contains(id.role) ||
                    (id.role == "AXImage" && finder) ||
                    writable(el, "AXValue") || writable(el, "AXFocused")
                // Keep static captions temporarily so inset button twins can inherit their label.
                let caption = id.role == "AXStaticText" && !interactive
                if interactive || caption, menu || box.map({ target.rect.intersects($0) }) != false {
                    var states: [String] = []
                    for (key, label) in [("AXEnabled","enabled"), ("AXFocused","focused"), ("AXExpanded","expanded"), ("AXSelected","selected")] {
                        if let flag = attr(el, key) as? Bool { states.append("\(label)=\(flag)") }
                    }
                    if id.secret { states.append("value=••••") }
                    else if !caption || includeCaptions, let v = attr(el, "AXValue") {
                        if let n = v as? NSNumber {
                            if ["AXCheckBox","AXRadioButton","AXSwitch"].contains(id.role) { states.append("checked=\(n.boolValue)") }
                            states.append("value=\(n)")
                        } else if let t = v as? String { states.append("value=\(cleanText(t))") }
                    }
                    let chrome = id.role == "AXWindow" || ["AXCloseButton","AXMinimizeButton","AXZoomButton","AXFullScreenButton"].contains(id.subrole)
                    let structural = ["AXStaticText","AXRow","AXCell","AXOutlineRow"].contains(id.role)
                    let actionable = !actions.isDisjoint(with: supported)
                    let control = id.role == "AXGroup" ? supported.contains("AXPress") : (interactive && (!structural || actionable))
                    let e = Entry(parent: parent, countsAsControl: !chrome && control, captionOnly: caption, el: el, role: id.role,
                                  name: caption && id.name.isEmpty ? cleanText(str(el, "AXValue") ?? "") : id.name, signature: id.signature, parentPath: path,
                                  rect: box, press: supported.contains("AXPress"), secret: id.secret, state: states)
                    // Search neighbouring 8pt buckets as coincident centres can straddle a boundary.
                    if let r = box, !r.isEmpty {
                        let x = Int(floor(r.midX/8)), y = Int(floor(r.midY/8))
                        var duplicate: Int?
                        search: for dx in -1...1 { for dy in -1...1 {
                            for i in positions["\(x+dx),\(y+dy)"] ?? [] {
                                let other = entries[i]
                                let related = other.parent === parent ||
                                    (other.parent.map { CFEqual($0.el, el) } ?? false) ||
                                    (parent.map { CFEqual($0.el, other.el) } ?? false)
                                guard related, let f = other.rect, other.secret == e.secret,
                                      hypot(f.midX-r.midX, f.midY-r.midY) <= 6,
                                      other.name.contains(e.name) || e.name.contains(other.name) || other.name.isEmpty || e.name.isEmpty else { continue }
                                let twins = f.contains(r) || r.contains(f)
                                let buttonPair = [e.role, other.role].contains("AXButton") || e.press || other.press
                                guard buttonPair, twins || (abs(f.width-r.width) <= 6 && abs(f.height-r.height) <= 6) else { continue }
                                duplicate = i
                                break search
                            }
                        } }
                        if let i = duplicate {
                            let old = entries[i]
                            let rank = { (row: Entry) in (row.press ? 4 : 0) + (row.role == "AXStaticText" ? 0 : 2) + (row.name.isEmpty ? 0 : 1) }
                            var winner = rank(e) > rank(old) ? e : old
                            winner.name = old.name.count >= e.name.count ? old.name : e.name
                            entries[i] = winner
                        } else {
                            positions["\(x),\(y)", default: []].append(entries.count); entries.append(e)
                        }
                    } else { entries.append(e) }
                }
            }
            if ScanClock.expired { partial = "time"; break }
            var count: CFIndex = 0
            let result = AXUIElementGetAttributeValueCount(el, "AXChildren" as CFString, &count)
            guard result == .success, count > 0 else {
                if [.cannotComplete,.invalidUIElement,.failure].contains(result) { partial = "AX_UNAVAILABLE" }
                continue
            }
            let take = min(count, max(0, 2500 - visited - stack.count))
            if take < count { partial = "nodes" }
            guard take > 0 else { continue }
            var raw: CFArray?
            guard AXUIElementCopyAttributeValues(el, "AXChildren" as CFString, 0, take, &raw) == .success else {
                partial = "AX_UNAVAILABLE"; continue
            }
            var context = path
            if let id = identity, ["AXGroup","AXRow","AXToolbar","AXTabGroup","AXMenuBarItem","AXSplitGroup"].contains(id.role), !id.name.isEmpty {
                context = String((path.isEmpty ? id.name : path + "/" + id.name).suffix(100))
            }
            let childSecret = identity?.secret ?? true
            let branch = AXBranch(el, parent: parent, path: path, inheritedSecret: inherited)
            let siblings = raw as? [AXUIElement] ?? []
            if siblings.count < take { partial = partial ?? "AX_UNAVAILABLE" }
            let labelled = sensitiveSiblings(siblings, incomplete: siblings.count < count)
            for i in siblings.indices.reversed() { stack.append((siblings[i], context, childSecret || labelled.contains(i), branch)) }
        }
        if !includeCaptions { entries.removeAll(where: \.captionOnly) }
    }
}

private enum SlotProbe { case field(AXUIElement), none, unverified }

private func strictChildren(_ el: AXUIElement) -> (ok: Bool, items: [AXUIElement]) {
    guard !ScanClock.expired else { return (false, []) }
    var out: CFTypeRef?
    let status = ScanClock.checked(AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &out))
    if status == .success { return (true, (out as? [AXUIElement]) ?? []) }
    if status == .attributeUnsupported || status == .noValue { return (true, []) }
    return (false, [])
}

private func strictRole(_ el: AXUIElement) -> (ok: Bool, role: String) {
    guard !ScanClock.expired else { return (false, "") }
    var out: CFTypeRef?
    let status = ScanClock.checked(AXUIElementCopyAttributeValue(el, "AXRole" as CFString, &out))
    if status == .success, let role = out as? String { return (true, role) }
    return (false, "")
}

private func singleInputSlot(_ root: AXUIElement, role: String) -> SlotProbe {
    if role == "AXTextField" { return .field(root) }
    var stack: [(AXUIElement, Int)] = [(root, 0)]
    var seen = AXSeen(), visits = 0
    var fields: [AXUIElement] = []
    while let (node, depth) = stack.popLast() {
        if ScanClock.expired { return .unverified }
        guard seen.insert(node) else { continue }
        visits += 1
        if visits > 32 { return .unverified }
        AXUIElementSetMessagingTimeout(node, 0.15)
        let (ok, items) = strictChildren(node)
        guard ok else { return .unverified }
        if items.count > 32 { return .unverified }
        for child in items {
            AXUIElementSetMessagingTimeout(child, 0.15)
            let (rok, childRole) = strictRole(child)
            guard rok else { return .unverified }
            if childRole == "AXTextField" {
                fields.append(child)
                if fields.count > 1 { return .none }
            } else if textInputRoles.contains(childRole) {
                return .none
            } else if ["AXGroup","AXCell","AXUnknown","AXLayoutArea"].contains(childRole) {
                if depth >= 5 { return .unverified }
                stack.append((child, depth + 1))
            }
        }
    }
    return fields.count == 1 ? .field(fields[0]) : .none
}

// AX often exposes labels and one-character code boxes as independent siblings.
private func sensitiveSiblings(_ siblings: [AXUIElement], incomplete: Bool) -> Set<Int> {
    var roles = [String](), labels = Set<Int>(), unverified = false
    for (i, el) in siblings.enumerated() {
        if ScanClock.expired { return Set(siblings.indices) }
        AXUIElementSetMessagingTimeout(el, 0.15)
        let (ok, role) = strictRole(el)
        roles.append(ok ? role : "")
        if !ok || role.isEmpty {
            unverified = true
            labels.insert(i)
        } else if role == "AXStaticText" {
            if AXIdentity(el, role: role).secret { labels.insert(i) }
        }
    }
    let slots = roles.indices.filter { ["AXTextField","AXGroup","AXCell","AXUnknown"].contains(roles[$0]) }
    var boxes: [(Int, CGRect?)] = []
    if slots.count >= 4 {
        for i in slots {
            if ScanClock.expired { return Set(siblings.indices) }
            // Web forms may wrap each digit in an accessible group alongside helper text.
            switch singleInputSlot(siblings[i], role: roles[i]) {
            case .none: continue
            case .unverified:
                unverified = true
                boxes.append((i, nil))
            case .field(let field):
                var out: CFTypeRef?
                let status = ScanClock.checked(AXUIElementCopyAttributeValue(field, "AXValue" as CFString, &out))
                if status != .success && status != .noValue && status != .attributeUnsupported {
                    unverified = true
                    boxes.append((i, nil))
                    continue
                }
                let text = (out as? String) ?? (out as? NSNumber)?.stringValue ?? ""
                if text.count <= 1 { boxes.append((i, frame(field))) }
            }
        }
    }
    return redactedSiblings(roles, labels: labels, boxes: boxes, incomplete: incomplete || unverified)
}

private func redactedSiblings(_ roles: [String], labels: Set<Int>, boxes: [(Int, CGRect?)], incomplete: Bool) -> Set<Int> {
    var hidden = Set<Int>()
    for i in labels {
        for n in [i-1, i+1] where roles.indices.contains(n) {
            if textInputRoles.contains(roles[n]) || ["AXStaticText","AXGroup","AXCell","AXUnknown"].contains(roles[n]) { hidden.insert(n) }
        }
    }
    // A truncated or unverified sibling list cannot rule out a label or segmented code.
    if incomplete {
        hidden.formUnion(roles.indices.filter { textInputRoles.contains(roles[$0]) || ["AXStaticText","AXGroup","AXCell","AXUnknown"].contains(roles[$0]) })
    }
    guard boxes.count >= 4 else { return hidden }
    if boxes.contains(where: { $0.1 == nil }) {
        hidden.formUnion(boxes.map { $0.0 })
        return hidden
    }
    // Use geometry as well as AX order: some frameworks enumerate the boxes backwards.
    let ordered = boxes.compactMap { i, rect in rect.map { (i, $0) } }.sorted { $0.1.minX < $1.1.minX }
    var rows = [[(Int, CGRect)]]()
    for box in ordered {
        if let row = rows.firstIndex(where: { row in
            guard let last = row.last?.1 else { return false }
            return abs(box.1.midY-last.midY) <= max(4, min(box.1.height,last.height)/2) &&
                box.1.minX-last.maxX <= max(24, min(box.1.width,last.width))
        }) { rows[row].append(box) } else { rows.append([box]) }
    }
    for row in rows where row.count >= 4 { hidden.formUnion(row.map { $0.0 }) }
    return hidden
}

// Focused/local scans start below the window. Reconstruct the same classification
// as a full scan, including labels adjacent to any enclosing group.
func hasSensitiveContext(_ root: AXUIElement) -> Bool {
    var cur = root, seen = AXSeen()
    for _ in 0..<64 {
        AXUIElementSetMessagingTimeout(cur, 0.15)
        guard seen.insert(cur), let role = str(cur, "AXRole") else { return true }
        if AXIdentity(cur, role: role).secret { return true }
        if role == "AXWindow" || role == "AXApplication" { return false }
        guard let parent = axElement(attr(cur, "AXParent")) else { return true }
        AXUIElementSetMessagingTimeout(parent, 0.15)
        if textInputRoles.contains(role) || ["AXStaticText","AXGroup","AXCell","AXUnknown"].contains(role) {
            var count: CFIndex = 0, raw: CFArray?
            guard AXUIElementGetAttributeValueCount(parent, "AXChildren" as CFString, &count) == .success,
                  count > 0, count <= 2500,
                  AXUIElementCopyAttributeValues(parent, "AXChildren" as CFString, 0, count, &raw) == .success,
                  let siblings = raw as? [AXUIElement], siblings.count == count,
                  let idx = siblings.firstIndex(where: { CFEqual($0,cur) }) else { return true }
            if sensitiveSiblings(siblings, incomplete: false).contains(idx) { return true }
        }
        cur = parent
    }
    return true
}

func containsDirectChild(_ parent: AXUIElement, _ el: AXUIElement) -> Bool {
    var raw: CFArray?
    guard AXUIElementCopyAttributeValues(parent, "AXChildren" as CFString, 0, 2500, &raw) == .success else { return false }
    return (raw as? [AXUIElement] ?? []).contains { CFEqual($0, el) }
}

// Verify every edge in both directions. A detached container can retain child
// handles and their AXParent links after its window has stopped listing it.
func verifiedMember(_ el: AXUIElement, of root: AXUIElement) -> Bool {
    let deadline = ProcessInfo.processInfo.systemUptime + 2.5
    var child = el, seen = AXSeen()
    for _ in 0..<64 {
        if CFEqual(child, root) { return true }
        guard seen.insert(child), ProcessInfo.processInfo.systemUptime < deadline,
              let parent = axElement(attr(child, "AXParent")), containsDirectChild(parent, child) else { return false }
        child = parent
    }
    return false
}

func hasAncestor(_ element: AXUIElement, _ root: AXUIElement) -> Bool {
    var next: AXUIElement? = element, seen = AXSeen()
    for _ in 0..<64 {
        guard let el = next, seen.insert(el) else { break }
        if CFEqual(el, root) { return true }
        next = axElement(attr(el, "AXParent"))
    }
    return false
}

// Sparse OCR stays in memory. ScreenCaptureKit filters by window owner and number.
func windowPixels(pid: pid_t, target: WindowTarget) throws -> CGImage {
    let unavailable = ServiceError("WINDOW_CAPTURE_UNAVAILABLE", "无法单独读取窗口 \(target.id)")
    try checkDesktopAccess()
    guard CGPreflightScreenCaptureAccess() else { throw ServiceError("SCREEN_DENIED", "开启屏幕录制权限并重启 DSH") }
    if #available(macOS 14.0, *) {
        let done = DispatchSemaphore(value: 0)
        var result: CGImage?
        SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, _ in
            guard let win = content?.windows.first(where: { $0.windowID == target.id && $0.owningApplication?.processID == pid }) else {
                done.signal(); return
            }
            let filter = SCContentFilter(desktopIndependentWindow: win)
            let config = SCStreamConfiguration()
            config.width = max(1, Int(target.rect.width * 2))
            config.height = max(1, Int(target.rect.height * 2))
            config.showsCursor = false
            config.ignoreShadowsSingleWindow = true
            SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, _ in
                result = image; done.signal()
            }
        }
        let deadline = DispatchTime.now() + 4
        while done.wait(timeout: .now()) != .success {
            guard DispatchTime.now() < deadline else { throw unavailable }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.01))
        }
        guard let img = result, fits(img, target.rect) else { throw unavailable }
        return img
    }
    typealias Legacy = @convention(c) (CGRect, CGWindowListOption, CGWindowID, CGWindowImageOption) -> Unmanaged<CGImage>?
    guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGWindowListCreateImage"),
          let img = unsafeBitCast(symbol, to: Legacy.self)(.null, .optionIncludingWindow, target.id, .boundsIgnoreFraming)?.takeRetainedValue(),
          fits(img, target.rect) else { throw unavailable }
    return img
}

func sensitiveOCR(_ text: String) -> Bool {
    // Vision can render the capital I in API as a lowercase L, a bar or the digit 1.
    sensitive(text) || text.range(of: #"ap[l1|][_\s-]?key"#, options: [.regularExpression,.caseInsensitive]) != nil
}

func readOCR(_ image: CGImage, _ bounds: CGRect, masks: [CGRect]) throws -> [Entry] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    let lines = (request.results ?? []).prefix(2500).compactMap { item -> (String, CGRect, Float, Bool)? in
        let alternatives = item.topCandidates(3)
        guard let candidate = alternatives.first else { return nil }
        let b = item.boundingBox
        let r = CGRect(x: bounds.minX + b.minX*bounds.width, y: bounds.minY + (1-b.maxY)*bounds.height,
                       width: b.width*bounds.width, height: b.height*bounds.height)
        return (candidate.string, r, candidate.confidence, alternatives.contains { sensitiveOCR($0.string) })
    }
    let labels = lines.filter { $0.3 }.map { $0.1 }
    return lines.map { text, r, confidence, _ in
        // Vision can split a sensitive label and its value into distinct boxes.
        let hidden = masks.contains { $0.intersects(r) } || labels.contains { label in
            label.intersects(r) ||
            (abs(label.midY-r.midY) <= max(label.height, r.height)*0.6 && r.minX >= label.minX && r.minX-label.maxX < 180) ||
            (r.minY >= label.midY && r.minY-label.maxY < max(label.height, r.height)*1.5 && abs(label.minX-r.minX) < 48)
        }
        let name = hidden ? "••••" : cleanText(text)
        let signature = hidden ? name : Data(SHA256.hash(data: Data(text.utf8))).base64EncodedString()
        return Entry(confidence: confidence, el: nil, role: "OCR", name: name, signature: signature, parentPath: "", rect: r, press: false,
                     secret: hidden, state: ["confidence=" + String(format: "%.2f", confidence)])
    }
}

func writeMarks(_ image: CGImage, target: WindowTarget, entries: [Entry], masks: [CGRect], out: String) throws {
    let b = target.rect, width = Int(b.width.rounded()), height = Int(b.height.rounded())
    guard width > 0, height > 0, width <= 16384, height <= 16384, width*height <= 32_000_000,
          let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height, bitsPerSample: 8,
                                    samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
          let graphics = NSGraphicsContext(bitmapImageRep: rep) else { throw ServiceError("IMAGE_ERROR", "标注图过大或无法创建") }
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    NSGraphicsContext.current = graphics
    let g = graphics.cgContext
    g.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    func local(_ r: CGRect) -> CGRect { CGRect(x: r.minX-b.minX, y: b.maxY-r.maxY, width: r.width, height: r.height) }
    g.setFillColor(NSColor.black.cgColor)
    for mask in masks { g.fill(local(mask)) }
    g.setLineWidth(2)
    for e in entries {
        guard let r = e.rect else { continue }
        let box = local(r)
        g.setStrokeColor(NSColor.systemBlue.cgColor); g.stroke(box)
        let tag = NSAttributedString(string: e.ref, attributes: [.font: NSFont.boldSystemFont(ofSize: 13),
            .foregroundColor: NSColor.white, .backgroundColor: NSColor.systemBlue])
        tag.draw(at: CGPoint(x: box.minX, y: box.maxY-tag.size().height))
    }
    guard let data = rep.representation(using: .png, properties: [:]) else { throw ServiceError("IMAGE_ERROR", "PNG 编码失败") }
    try data.write(to: URL(fileURLWithPath: out), options: .atomic)
}

struct Snapshot {
    let id = UUID().uuidString
    let session: String, pid: pid_t, birth: String, target: WindowTarget
    let scope: String, query: String, limit: Int, maxChars: Int
    let entries: [Entry], reason: String?, source: String, observed: Bool, indexed: Bool
    let localRoot: AXUIElement?
}

struct DesktopTarget {
    let pid: pid_t, birth: String, app: AXUIElement, window: WindowTarget, others: [CGWindowID]
    let root: AXUIElement?
    var title: String {
        if let name = root.flatMap({ str($0,"AXTitle") }), !name.isEmpty { return name }
        let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, window.id) as? [JSON]
        return rows?.first?[kCGWindowName as String] as? String ?? ""
    }
    init(_ request: JSON, stale: Bool = false) throws {
        guard let number = request["pid"] as? Int, let pid = pid_t(exactly: number), pid > 0 else {
            throw ServiceError("INVALID_REQUEST", "pid 要是正整数")
        }
        let invalid = ServiceError(stale ? "STALE_REF" : "WINDOW_UNAVAILABLE", "进程或目标窗口已变，请重新观察")
        guard let birth = startTime(pid) else { throw invalid }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 1.5)
        let rows = visibleWindows(titles: false, pid: pid)
        let wins = rows.map(\.target)
        let selected: WindowTarget?
        if let value = request["windowId"] {
            guard let n = value as? Int, let id = CGWindowID(exactly: n), id > 0 else { throw invalid }
            selected = wins.first { $0.id == id }
        } else if request["op"] as? String == "act", request["ref"] == nil, request["index"] == nil,
                  let x = request["x"] as? Double, let y = request["y"] as? Double {
            selected = wins.first { $0.rect.contains(CGPoint(x: x, y: y)) }
        } else { selected = wins.first }
        guard let w = selected, !w.rect.isEmpty else { throw invalid }
        self.pid = pid; self.birth = birth; self.app = app; window = w
        root = matchingWindow(app, w)
        others = wins.map(\.id).filter { $0 != w.id }
    }

    func scopeRoot(_ scope: String) throws -> AXUIElement? {
        switch scope {
        case "window": return root
        case "menu": return axElement(attr(app, "AXMenuBar"))
        case "focused":
            guard let win = root, let el = axElement(attr(app, "AXFocusedUIElement")), hasAncestor(el, win) else {
                throw ServiceError("NO_FOCUS", "目标窗口内没有焦点元素")
            }
            return el
        default: throw ServiceError("INVALID_REQUEST", "scope 只支持 window、focused、menu")
        }
    }
}

func requireUnlockedSession() throws {
    if sessionState() == "locked" { throw ServiceError("SESSION_LOCKED", "请先解锁 Mac") }
}

func checkDesktopAccess() throws {
    try requireUnlockedSession()
    if !AXIsProcessTrusted() { throw ServiceError("AX_DENIED", "请在系统设置的辅助功能中允许 DeepSeek Harness") }
}

func windowTitles(_ pid: pid_t) -> [CGWindowID: String] {
    Dictionary(visibleWindows(pid: pid).map { ($0.target.id, $0.title) }, uniquingKeysWith: { first, _ in first })
}

private func isModal(_ el: AXUIElement) -> Bool {
    let role = str(el, "AXRole") ?? ""
    return role == "AXSheet" || role == "AXDialog" || attr(el, "AXModal") as? Bool == true ||
        ["AXDialog","AXSystemDialog","AXApplicationDialog","AXApplicationAlertDialog"].contains(str(el,"AXSubrole") ?? "")
}

private func windowModalState(_ el: AXUIElement) -> Bool? {
    let (rok, role) = strictRole(el)
    if rok && (role == "AXSheet" || role == "AXDialog") { return true }
    var modalOut: CFTypeRef?
    let mStatus = ScanClock.checked(AXUIElementCopyAttributeValue(el, "AXModal" as CFString, &modalOut))
    let modalBool = mStatus == .success ? jsonBool(modalOut) : nil
    if modalBool == true { return true }
    var subOut: CFTypeRef?
    let sStatus = ScanClock.checked(AXUIElementCopyAttributeValue(el, "AXSubrole" as CFString, &subOut))
    if sStatus == .success, let sr = subOut as? String,
       ["AXDialog","AXSystemDialog","AXApplicationDialog","AXApplicationAlertDialog"].contains(sr) {
        return true
    }
    guard rok, modalBool == false,
          sStatus == .success || sStatus == .attributeUnsupported || sStatus == .noValue else { return nil }
    return false
}

// Native sheets, the focused control's ancestors, and embedded accessibility dialogs.
// Read structure only. A failed or truncated target check cannot authorize a batch write.
private func embeddedModals(_ app: AXUIElement, _ root: AXUIElement) throws -> [AXUIElement] {
    let unavailable = ServiceError("AX_UNAVAILABLE", "无法核验目标窗口的模态状态")
    ScanClock.deadline = ProcessInfo.processInfo.systemUptime + 0.6
    ScanClock.interrupted = false
    defer { ScanClock.deadline = nil }
    var result = attr(root, "AXSheets") as? [AXUIElement] ?? []
    var seen = AXSeen(), focus = axElement(attr(app, "AXFocusedUIElement"))
    var path: [AXUIElement] = []
    while let el = focus, seen.insert(el), path.count < 64, !ScanClock.expired {
        if CFEqual(el,root) { result += path.filter(isModal); break }
        AXUIElementSetMessagingTimeout(el, 0.15)
        path.append(el)
        focus = axElement(attr(el,"AXParent"))
    }
    seen = AXSeen()
    var stack = [root], visits = 0
    while let el = stack.popLast() {
        guard !ScanClock.expired, visits < 2500 else { throw unavailable }
        guard seen.insert(el) else { continue }
        visits += 1
        AXUIElementSetMessagingTimeout(el, 0.15)
        if isModal(el) { result.append(el); if !CFEqual(el,root) { continue } }
        stack += children(el)
    }
    guard !ScanClock.interrupted && !ScanClock.expired else { throw unavailable }
    var unique = AXSeen()
    return result.filter { unique.insert($0) }
}

private func windowID(_ value: Any?) -> CGWindowID? {
    (value as? CGWindowID) ?? jsonInt(value).flatMap(CGWindowID.init(exactly:))
}

private func pidValue(_ value: Any?) -> pid_t? {
    (value as? pid_t) ?? jsonInt(value).flatMap(pid_t.init(exactly:))
}

final class DesktopService {
    private var snapshots: [Snapshot] = []
    // Distinct epochs keep an unqualified reference from binding to a new element after a restart.
    private var serial = Int.random(in: 1...9_000_000) * 1000, ocrSerial = Int.random(in: 1...9_000_000) * 1000

    // IDs stay stable across consecutive guard reads even when two AX objects share one CGWindowID.
    private var modalHandles: [(AXUIElement, String)] = []

    private func batchGuard(_ q: JSON) throws -> JSON {
        let rows = visibleWindows(titles: false, includePanels: true)
        let targets = q["targets"] as? [JSON] ?? []
        let old = q["knownWindows"] as? [JSON]
        let known = Set(old?.compactMap { windowID($0["windowId"]) } ?? [])
        let allowedCheck = windowID(q["allowedWindowId"])
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let frontID = rows.first { $0.pid == front && $0.layer == 0 }?.target.id
        var handles: [(AXUIElement, String)] = [], modals: [JSON] = [], windows: [JSON] = []
        var selected = Set<CGWindowID>()
        for t in targets {
            let w = rows.first { $0.layer == 0 && $0.pid == pidValue(t["pid"]) &&
                (t["windowId"] == nil || $0.target.id == windowID(t["windowId"])) }
            if let w = w { selected.insert(w.target.id) }
        }
        for w in rows {
            var record: JSON = ["pid":Int(w.pid), "windowId":w.target.id, "layer":w.layer, "focused":w.target.id == frontID]
            let target = selected.contains(w.target.id)
            if w.layer == 0 && (target || w.target.id == allowedCheck || (old != nil && !known.contains(w.target.id))) {
                let app = AXUIElementCreateApplication(w.pid)
                AXUIElementSetMessagingTimeout(app, 0.15)
                if let root = matchingWindow(app, w.target, prepare: false) {
                    AXUIElementSetMessagingTimeout(root, 0.15)
                    if let modal = windowModalState(root) { record["modal"] = modal }
                    if target {
                        for el in try embeddedModals(app, root) {
                            let id = modalHandles.first { CFEqual($0.0, el) }?.1 ?? UUID().uuidString
                            handles.append((el,id))
                            modals.append(["pid":Int(w.pid), "windowId":w.target.id, "modalId":id, "isWindow":CFEqual(el,root)])
                        }
                    }
                } else if target {
                    throw ServiceError("AX_UNAVAILABLE", "无法核验目标窗口的模态状态")
                }
            }
            windows.append(record)
        }
        modalHandles = handles
        return ["windows":windows, "modals":modals]
    }

    // A long batch wait must also notice a popup while its condition is still pending.
    // Only this private batch request carries a title-free guard baseline.
    @discardableResult
    fileprivate func checkWaitingWindows(_ watch: JSON, pid: pid_t, rootPid: pid_t, allowNew: Bool) throws -> CGWindowID? {
        let old = watch["windows"] as? [JSON] ?? []
        let known = Set(old.compactMap { windowID($0["windowId"]) })
        let oldModals = Set((watch["modals"] as? [JSON] ?? []).compactMap { $0["modalId"] as? String })
        let claimed = Set(((watch["claimedWindows"] as? [JSON]) ?? []).compactMap { entry -> String? in
            guard let p = pidValue(entry["pid"]), let id = windowID(entry["windowId"]) else { return nil }
            return "\(p)/\(id)"
        })
        var allowedID = windowID(watch["allowedWindowId"])
        var guardReq: JSON = ["targets":watch["targets"] ?? [], "knownWindows":old]
        if let id = allowedID { guardReq["allowedWindowId"] = Int(id) }
        let now = try batchGuard(guardReq)
        func unexpected(_ w: JSON) -> ServiceError {
            ServiceError("UNEXPECTED_WINDOW","pid=\(w["pid"] ?? 0) windowId=\(w["windowId"] ?? 0)")
        }
        for m in now["modals"] as? [JSON] ?? [] where !oldModals.contains(m["modalId"] as? String ?? "") {
            throw unexpected(m)
        }
        var verifiedNewID: CGWindowID?
        let oldFocus = old.first { $0["focused"] as? Bool == true }.flatMap { windowID($0["windowId"]) }
        for w in now["windows"] as? [JSON] ?? [] {
            guard let id = windowID(w["windowId"]), let owner = pidValue(w["pid"]) else { continue }
            let target = owner == pid || owner == rootPid
            let focused = w["focused"] as? Bool == true
            if !target && focused && oldFocus != id { throw unexpected(w) }
            let panel = w["layer"] as? Int != 0
            let modal = w["modal"] as? Bool == true
            let verifiedNonModal = w["modal"] as? Bool == false
            if known.contains(id) {
                if allowNew && owner == pid && !panel && verifiedNonModal && allowedID == id { verifiedNewID = id }
                continue
            }
            guard target || panel || focused || modal else { continue }
            guard verifiedNonModal, !panel else { throw unexpected(w) }
            if target && claimed.contains("\(owner)/\(id)") && !(owner == pid && allowedID == id) { continue }
            guard allowNew && owner == pid && (allowedID == nil || id == allowedID) else { throw unexpected(w) }
            allowedID = id
            verifiedNewID = id
        }
        return verifiedNewID
    }

    func serve() {
        signal(SIGPIPE, SIG_IGN)
        while CancelSignal.requested == 0, let line = readLine() {
            autoreleasepool {
                var id: Any = NSNull()
                let response: JSON
                do {
                    guard let q = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? JSON else {
                        throw ServiceError("INVALID_REQUEST", "需要 JSON 对象")
                    }
                    id = q["id"] ?? NSNull()
                    response = try handle(q).merging(["id": id, "ok": true]) { _, new in new }
                } catch {
                    let e = error as? ServiceError
                    response = ["id": id, "ok": false, "code": e?.code ?? "REQUEST_FAILED", "error": e?.message ?? error.localizedDescription]
                }
                try? FileHandle.standardOutput.write(contentsOf: Data((jsonLine(response) + "\n").utf8))
            }
        }
    }

    func handle(_ q: JSON) throws -> JSON {
        let op = q["op"] as? String ?? "", session = q["session"] as? String ?? "cli"
        if op == "status" || op == "hello" { return engineStatus() }
        if let birth = q["expectedBirth"] as? String, let pid = q["expectedPid"] as? pid_t {
            try checkDesktopAccess()
            guard startTime(pid) == birth else { throw ServiceError("PROCESS_EXITED", "批处理目标进程已退出") }
        }
        if op == "winlist" {
            try requireUnlockedSession()
            return ["windows": visibleWindows(titles: q["titles"] as? Bool != false, pid: q["pid"] as? pid_t, includePanels: q["includePanels"] as? Bool == true).map(\.json)]
        }
        guard ["observe","act","menu","wait","batchStart","batchGuard"].contains(op) else { throw ServiceError("UNKNOWN_OP", "未知操作") }
        try checkDesktopAccess()
        if op == "batchGuard" { return try batchGuard(q) }
        if op == "wait" { return try wait(q, session) }
        if op == "batchStart" {
            guard let pid = q["pid"] as? pid_t, let birth = startTime(pid) else {
                throw ServiceError("PROCESS_EXITED", "目标进程已退出")
            }
            if q["windowId"] == nil && windowInfosOf(pid).isEmpty { return ["birth": birth] }
            let target = try DesktopTarget(q)
            var result: JSON = ["windowId": target.window.id, "birth": birth]
            if q["observe"] as? String == "diff" {
                // Keep an internal baseline without changing the latest user-visible index table.
                let baseline = try observe([:], target, session, explicit: false)
                result["snapshotId"] = baseline["snapshotId"]
                result["refs"] = baseline["refs"]
            }
            return result
        }
        if op == "menu" {
            guard let number = q["pid"] as? Int, let pid = pid_t(exactly: number), pid > 0, let birth = startTime(pid) else {
                throw ServiceError("INVALID_REQUEST", "需要有效的应用 pid")
            }
            let target = q["windowId"] == nil && windowInfosOf(pid).isEmpty ? nil : try DesktopTarget(q)
            let before = q["observe"] as? String == "none" ? [:] : windowTitles(pid)
            let previous = target.flatMap { baseline(q, $0, session) }
            let app = target?.app ?? AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 1.5)
            try menu(q, app, window: target?.root)
            if let t = target { return receipt(q, t, session, before: before, previous: previous) }
            usleep(100_000)
            if startTime(pid) == birth, let t = try? DesktopTarget(q) {
                return receipt(q, t, session, before: before, previous: nil)
            }
            return ["text": "已执行", "windowChanges": []]
        }
        if op == "observe" { return try observe(q, DesktopTarget(q), session, explicit: true) }
        let byReference = q["ref"] != nil || q["index"] != nil
        let snapshot = actionSnapshot(q, session)
        var request = q
        if byReference, request["windowId"] == nil, let s = snapshot { request["windowId"] = Int(s.target.id) }
        return try act(q, DesktopTarget(request, stale: byReference), session, snapshot: snapshot)
    }

    private func assign(_ list: [Entry], from old: [Entry]) -> [Entry] {
        let groups = Dictionary(grouping: old, by: \.signature)
        var used = Set<String>()
        return list.map { entry in
            var e = entry
            let candidates = (groups[e.signature] ?? []).filter { !used.contains($0.ref) && ($0.el == nil) == (e.el == nil) }
            let exact = candidates.first { other in
                guard let a = other.el, let b = e.el else { return false }
                return CFEqual(a,b)
            }
            let similar = candidates.filter { o in
                guard o.parentPath == e.parentPath, let a = e.rect, let b = o.rect else { return false }
                return sameFrame(a,b)
            }
            if let match = exact ?? (e.el == nil && similar.count == 1 ? similar[0] : nil) { e.ref = match.ref }
            else if e.el != nil { serial += 1; e.ref = "r\(serial)" }
            else { ocrSerial += 1; e.ref = "o\(ocrSerial)" }
            used.insert(e.ref)
            return e
        }
    }

    private func observe(_ q: JSON, _ t: DesktopTarget, _ session: String, explicit: Bool, branch: AXBranch? = nil) throws -> JSON {
        let mode = q["mode"] as? String ?? "ax", scope = q["scope"] as? String ?? "window"
        guard ["ax","marks"].contains(mode) else { throw ServiceError("INVALID_REQUEST", "mode 只支持 ax、marks") }
        let limit = min(200, max(1, q["limit"] as? Int ?? 60)), maxChars = min(16000, max(1, q["maxChars"] as? Int ?? 4000))
        let query = q["query"] as? String ?? ""
        let same: (Snapshot) -> Bool = {
            $0.session == session && $0.pid == t.pid && $0.birth == t.birth && $0.target.id == t.window.id && $0.scope == scope
        }
        var distinct = Set<String>()
        let history = snapshots.reversed().filter(same).flatMap(\.entries).filter { distinct.insert($0.ref).inserted }
        let since = q["since"] as? String
        let base = snapshots.last { same($0) && $0.query == query && ($0.id == since || (since == "latest" && $0.observed)) }
        if since != nil && base == nil && since != "latest" { throw ServiceError("STALE_REF", "差异快照已失效或观察范围不同") }
        let finder = NSRunningApplication(processIdentifier: t.pid)?.bundleIdentifier == "com.apple.finder"
        let scopeRoot = try t.scopeRoot(scope)
        let local = branch.flatMap { b in scopeRoot.map { hasAncestor(b.el, $0) } == true ? b : nil }
        var scan = WindowScan(root: local?.el ?? scopeRoot, target: t.window, menu: scope == "menu", finder: finder, branch: local, includeCaptions: q["captions"] as? Bool == true)
        let masksComplete = scopeRoot != nil && scan.partial == nil
        var hint = "", source = "ax"
        if mode == "ax", scope == "window", explicit, q["axOnly"] as? Bool != true, scan.sparse {
            if !masksComplete {
                hint = "无障碍扫描未完整完成，已跳过自动 OCR 以保护敏感字段。"
            } else if CGPreflightScreenCaptureAccess() {
                do {
                    let img = try windowPixels(pid: t.pid, target: t.window)
                    let ocr = try readOCR(img, t.window.rect, masks: scan.masks)
                    if !ocr.isEmpty { source = scan.entries.isEmpty ? "ocr" : "ax+ocr"; scan.entries += ocr }
                } catch { hint = String(describing: error) }
            } else { hint = "此窗口无障碍元素极少。开启屏幕录制权限并重启 DSH 后可自动 OCR 补盲。" }
        }
        if let base = base, base.source != source { scan.partial = scan.partial ?? "sourceChanged" }
        var entries: [Entry] = [], size = 0
        let filtered = scan.entries.filter { query.isEmpty || ($0.name + " " + $0.role + " " + $0.parentPath).localizedCaseInsensitiveContains(query) }
        let indexed = explicit && since == nil
        let numbered = assign(Array(filtered.prefix(limit)), from: history)
        if filtered.count > limit { scan.partial = "limit" }
        for (i, e) in numbered.enumerated() {
            let length = e.line.count + (indexed ? " index=\(i+1)".count : 0) + 1
            if size + length > maxChars { scan.partial = "maxChars"; break }
            entries.append(e); size += length
        }
        var diff: [String] = []
        var suppressed = false
        if let base = base {
            let compared = base.entries.filter { e in
                (!e.captionOnly || q["captions"] as? Bool == true) && (local.map { e.inside($0.el) } ?? true)
            }
            let old = Dictionary(uniqueKeysWithValues: compared.map { ($0.ref, $0.line) })
            let refs = Set(entries.map(\.ref))
            for e in entries where old[e.ref] != e.line {
                // No prior information about entries outside a local or truncated baseline.
                if old[e.ref] == nil && (base.reason != nil || base.localRoot.map { !e.inside($0) } == true) { suppressed = true; continue }
                diff.append((old[e.ref] == nil ? "[+] " : "[~] ") + e.line)
            }
            for e in compared where !refs.contains(e.ref) {
                // A relabelled secret can receive a new ref; its old value must not reappear as a deletion.
                if !e.secret, let previous = e.el, scan.entries.contains(where: { entry in
                    entry.secret && entry.el.map { CFEqual($0,previous) } == true
                }) { continue }
                if scan.partial != nil { suppressed = true }
                else { diff.append("[-] " + e.line) }
            }
        }
        if diff.count > limit { diff = Array(diff.prefix(limit)); scan.partial = scan.partial ?? "limit" }
        if diff.joined(separator: "\n").count > maxChars { scan.partial = scan.partial ?? "maxChars" }
        let snapshot = Snapshot(session: session, pid: t.pid, birth: t.birth, target: t.window, scope: scope, query: query,
                                limit: limit, maxChars: maxChars, entries: entries, reason: scan.partial, source: source, observed: explicit, indexed: indexed, localRoot: local?.el)
        if mode == "marks" {
            guard let out = q["out"] as? String else { throw ServiceError("INVALID_REQUEST", "marks 需要 PNG 输出路径") }
            let markMasks: [CGRect]
            if scope == "window" && local == nil {
                guard masksComplete else { throw ServiceError("AX_INCOMPLETE", "无障碍扫描未完整完成，已拒绝生成标注图以保护敏感字段") }
                markMasks = scan.masks
            } else {
                guard let fullRoot = t.root else { throw ServiceError("AX_INCOMPLETE", "无法匹配整窗无障碍树，已拒绝生成标注图以保护敏感字段") }
                let fullScan = WindowScan(root: fullRoot, target: t.window, menu: false, finder: false)
                guard fullScan.partial == nil else { throw ServiceError("AX_INCOMPLETE", "整窗无障碍扫描未完整完成，已拒绝生成标注图以保护敏感字段") }
                markMasks = fullScan.masks
            }
            try writeMarks(windowPixels(pid: t.pid, target: t.window), target: t.window, entries: entries, masks: markMasks, out: out)
        }
        snapshots.append(snapshot)
        if snapshots.count > 32 { snapshots.removeFirst() }
        let emptyDiff = suppressed || base?.reason != nil || scan.partial != nil
            ? "（已比较范围内无变化；结果被截断，新增/消失元素未完整列出）" : "（无元素变化）"
        let body = base == nil ? entries.enumerated().map { $0.element.line + (indexed ? " index=\($0.offset+1)" : "") }
                               : (diff.isEmpty ? [emptyDiff] : diff)
        var header = "pid=\(t.pid) windowId=\(t.window.id) snapshotId=\(snapshot.id) source=\(source)"
        let title = t.title
        if !title.isEmpty {
            header += " title=«\(sensitive(title) ? "••••" : cleanText(title))»"
        }
        if local != nil { header += " scope=local" }
        if !t.others.isEmpty { header += " otherWindowIds=\(t.others)" }
        if let reason = scan.partial { header += " partial=\(reason)" }
        if !hint.isEmpty { header += "\n" + hint }
        var result: JSON = ["snapshotId": snapshot.id, "windowId": t.window.id, "otherWindowIds": t.others,
                            "source": source, "partial": scan.partial != nil, "refs": entries.map(\.ref),
                            "text": header + "\n" + body.joined(separator: "\n").prefix(maxChars)]
        if q["demoMetrics"] as? Bool == true {
            let scale = NSScreen.screens.first { screen in
                guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID else { return false }
                return CGDisplayBounds(id).contains(CGPoint(x: t.window.rect.midX, y: t.window.rect.midY))
            }?.backingScaleFactor ?? 1
            result["windowSize"] = ["width": t.window.rect.width, "height": t.window.rect.height]
            result["pixelScale"] = scale
            result["elements"] = scan.entries.count
            result["textChars"] = (result["text"] as? String ?? "").unicodeScalars.count
            // The panel consumes metrics, never the observation transcript.
            result.removeValue(forKey: "text")
            if q["demoButtons"] as? Bool == true {
                result["buttons"] = entries.filter { !$0.secret && $0.role == "AXButton" && $0.press && !$0.state.contains("enabled=false") }
                    .map { ["ref": $0.ref, "name": $0.name] }
            }
            if q["demoResult"] as? Bool == true {
                // Bind both readings to one numeric display. History rows and unrelated
                // captions ending in 15 cannot independently confirm a calculation.
                let prior = (q["demoDisplayRef"] as? String).flatMap { ref in history.first { $0.ref == ref }?.el }
                var candidates: [(Entry, String, Bool)] = []
                for e in entries where scan.partial == nil && !e.secret && ["AXStaticText","AXTextField","AXTextArea"].contains(e.role) {
                    guard let el = e.el, q["demoDisplayRef"] == nil || prior.map({ CFEqual($0,el) }) == true else { continue }
                    let meta = [e.name, e.parentPath, str(el,"AXIdentifier") ?? ""].joined(separator:" ")
                    guard meta.range(of: "history|历史|歷史|기록", options:[.regularExpression,.caseInsensitive]) == nil else { continue }
                    let raw = e.state.first { $0.hasPrefix("value=") }.map { String($0.dropFirst(6)) } ?? e.name
                    let value = raw.trimmingCharacters(in:.whitespacesAndNewlines)
                    guard value.range(of: #"^([−+-]?[\d][\d.,\s]*|7\s*\+\s*8\s*=\s*15)$"#, options:.regularExpression) != nil else { continue }
                    let display = meta.range(of:"display|result|显示|顯示|结果|結果|결과", options:[.regularExpression,.caseInsensitive]) != nil
                    candidates.append((e,value,display))
                }
                let named = candidates.filter { $0.2 }
                let choices = named.isEmpty ? candidates : named
                if choices.count == 1, let (entry,value,_) = choices.first {
                    result["displayRef"] = entry.ref
                    result["showsFifteen"] = value == "15" || value.range(of: #"^7\s*\+\s*8\s*=\s*15$"#, options:.regularExpression) != nil
                }
            }
        }
        if let reason = scan.partial { result["truncatedReason"] = reason }
        if base != nil { result["diff"] = String(body.joined(separator: "\n").prefix(maxChars)) }
        return result
    }

    private func baseline(_ q: JSON, _ t: DesktopTarget, _ session: String) -> Snapshot? {
        guard q["observe"] as? String != "none" else { return nil }
        if let id = try? observe(["scope": "window"], t, session, explicit: false)["snapshotId"] as? String {
            return snapshots.last { $0.id == id }
        }
        return nil
    }

    private func actionSnapshot(_ q: JSON, _ session: String) -> Snapshot? {
        if let id = q["snapshotId"] as? String { return snapshots.last { $0.session == session && $0.id == id } }
        if q["index"] != nil { return snapshots.last { $0.session == session && $0.indexed } }
        guard let ref = q["ref"] as? String else { return nil }
        return snapshots.last { s in
            s.session == session && Int(s.pid) == q["pid"] as? Int &&
                (q["windowId"] == nil || Int(s.target.id) == q["windowId"] as? Int) && s.entries.contains { $0.ref == ref }
        }
    }

    private func act(_ q: JSON, _ t: DesktopTarget, _ session: String, snapshot: Snapshot?) throws -> JSON {
        let action = q["action"] as? String ?? "press"
        let stale = ServiceError("STALE_REF", "目标已变化，请重新 desktop_observe")
        guard ["diff", "full", "none"].contains(q["observe"] as? String ?? "diff"),
              !(q["index"] != nil && q["ref"] != nil) else { throw ServiceError("INVALID_REQUEST", "检查 observe 和引用参数") }
        let before = q["observe"] as? String == "none" ? [:] : windowTitles(t.pid)
        let snapshotId = q["snapshotId"] as? String
        var base = snapshot
        var local: AXBranch?
        if q["ref"] != nil || q["index"] != nil || snapshotId != nil {
            guard let s = base, snapshotId == nil || snapshotId == s.id, s.birth == t.birth, s.pid == t.pid,
                  s.target.id == t.window.id else { throw stale }
            let e: Entry?
            if let raw = q["index"] {
                guard s.indexed, let index = raw as? Int, index > 0, index <= s.entries.count else { throw stale }
                e = s.entries[index-1]
            }
            else { e = s.entries.first { $0.ref == q["ref"] as? String } }
            guard let e = e else { throw stale }
            guard q["global"] as? Bool != true else { throw ServiceError("INVALID_REQUEST", "global 仅适用于坐标点击") }
            if let el = e.el {
                AXUIElementSetMessagingTimeout(el, 1.5)
                guard let root = try? t.scopeRoot(s.scope), verifiedMember(el, of: root),
                      AXIdentity(el).signature == e.signature else { throw stale }
                guard attr(el, "AXEnabled") as? Bool != false else { throw ServiceError("DISABLED", "元素已禁用") }
                local = e.parent
                try checkDesktopAccess()
                guard startTime(t.pid) == t.birth else { throw stale }
                try perform(action, el, t, q, root: root, signature: e.signature, secret: e.secret)
            } else {
                guard action == "press", !e.secret, let old = e.rect, sameFrame(s.target.rect, t.window.rect),
                      let root = t.root else { throw stale }
                let scan = WindowScan(root: root, target: t.window, menu: false, finder: false)
                guard scan.partial == nil,
                      let image = try? windowPixels(pid: t.pid, target: t.window),
                      let rows = try? readOCR(image, t.window.rect, masks: scan.masks) else { throw stale }
                let matches = rows.filter { !$0.secret && $0.signature == e.signature && $0.rect.map { sameFrame($0, old) } == true }
                guard matches.count == 1, let r = matches[0].rect else { throw stale }
                try click(CGPoint(x: r.midX, y: r.midY), t, q)
            }
        } else {
            guard action == "press", let x = q["x"] as? Double, let y = q["y"] as? Double else {
                throw ServiceError("INVALID_REQUEST", "选择 ref、index 或 x/y")
            }
            base = baseline(q, t, session)
            try click(CGPoint(x: x, y: y), t, q)
        }
        return receipt(q, t, session, before: before, previous: base, branch: local)
    }

    private func click(_ point: CGPoint, _ t: DesktopTarget, _ q: JSON) throws {
        try checkDesktopAccess()
        let global = q["global"] as? Bool == true
        guard let current = windowInfosOf(t.pid).first(where: { $0.id == t.window.id }), sameFrame(current.rect, t.window.rect),
              current.rect.contains(point), startTime(t.pid) == t.birth else { throw ServiceError("STALE_REF", "坐标已超出原窗口") }
        if global {
            let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID) as? [JSON] ?? []
            guard topWindow(at: point, rows: rows) == current.id else {
                throw ServiceError("STALE_REF", "真实鼠标位置被其他窗口遮挡")
            }
        }
        if q["noCursor"] as? Bool != true { overlayPing("move \(Int(point.x)) \(Int(point.y))"); overlayPing("click") }
        guard postClick(pid: t.pid, at: point, global: global, window: current) else { throw ServiceError("ACTION_FAILED", "点击投递失败") }
    }

    private func perform(_ action: String, _ el: AXUIElement, _ t: DesktopTarget, _ q: JSON, root: AXUIElement, signature: String, secret: Bool) throws {
        let verbs = ["press":"AXPress", "showMenu":"AXShowMenu", "increment":"AXIncrement", "decrement":"AXDecrement"]
        guard verbs[action] != nil || action == "focus" || action == "setValue" else { throw ServiceError("INVALID_REQUEST", "未知元素动作") }
        if action == "setValue", !(q["value"] is String) { throw ServiceError("INVALID_REQUEST", "填值需要 value") }
        var cap: CFArray?
        _ = AXUIElementCopyActionNames(el, &cap)
        if (cap as? [String])?.contains("AXScrollToVisible") == true { AXUIElementPerformAction(el, "AXScrollToVisible" as CFString) }
        if action == "setValue" { try fill(el, t, q["value"] as! String, secret: secret); return }
        let result: AXError
        if action == "focus" { result = AXUIElementSetAttributeValue(el, "AXFocused" as CFString, kCFBooleanTrue) }
        else { result = AXUIElementPerformAction(el, verbs[action]! as CFString) }
        if result == .actionUnsupported, action == "press", q["axOnly"] as? Bool != true, let r = frame(el) {
            guard verifiedMember(el, of: root), AXIdentity(el).signature == signature else { throw ServiceError("STALE_REF","控件已变化") }
            try click(CGPoint(x: r.midX, y: r.midY), t, q); return
        }
        guard result == .success else { throw ServiceError("ACTION_FAILED", "\(action) AXError \(result.rawValue)") }
        if q["noCursor"] as? Bool != true, let r = frame(el) { overlayPing("move \(Int(r.midX)) \(Int(r.midY))"); overlayPing("click") }
    }

    private func fill(_ el: AXUIElement, _ t: DesktopTarget, _ value: String, secret: Bool) throws {
        AXUIElementSetAttributeValue(el, "AXFocused" as CFString, kCFBooleanTrue)
        if writable(el, "AXValue"), AXUIElementSetAttributeValue(el, "AXValue" as CFString, value as CFString) == .success {
            if str(el, "AXValue") == value { return }
            usleep(80_000)
            if str(el, "AXValue") == value { return }
        }
        // Replace only after proving the exact field is focused and its full value selected.
        guard !secret, !AXIdentity(el).secret, let current = str(el, "AXValue"), let win = t.root, hasAncestor(el, win),
              let focused = axElement(attr(t.app,"AXFocusedUIElement")), CFEqual(el,focused) else {
            throw ServiceError("VALUE_UNCONFIRMED", "无法确认填值或焦点，请重新观察")
        }
        var range = CFRange(location: 0, length: current.utf16.count)
        if !current.isEmpty {
            guard let selection = AXValueCreate(.cfRange, &range),
                  AXUIElementSetAttributeValue(el, "AXSelectedTextRange" as CFString, selection) == .success,
                  let actual = attr(el, "AXSelectedTextRange"), CFEqual(selection, actual) else {
                throw ServiceError("VALUE_UNCONFIRMED", "无法安全选中原值")
            }
        }
        guard let stillFocused = axElement(attr(t.app,"AXFocusedUIElement")), CFEqual(el,stillFocused) else {
            throw ServiceError("VALUE_UNCONFIRMED", "输入焦点已变化")
        }
        if value.isEmpty {
            if !current.isEmpty {
                for down in [true,false] {
                    guard let event = CGEvent(keyboardEventSource: quietSource(), virtualKey: 51, keyDown: down) else {
                        throw ServiceError("VALUE_UNCONFIRMED","无法投递删除键")
                    }
                    event.postToPid(t.pid)
                }
            }
        } else { guard postText(pid: t.pid, value) else { throw ServiceError("VALUE_UNCONFIRMED","无法投递输入") } }
        usleep(80_000)
        guard str(el,"AXValue") == value else { throw ServiceError("VALUE_UNCONFIRMED","应用未确认新值，请重新观察") }
    }

    private func receipt(_ q: JSON, _ t: DesktopTarget, _ session: String, before: [CGWindowID: String], previous: Snapshot?, branch: AXBranch? = nil) -> JSON {
        let mode = q["observe"] as? String ?? "diff"
        if mode == "none" { return ["text": "已执行", "windowId": t.window.id] }
        usleep(100_000)
        let after = windowTitles(t.pid)
        var changes = after.keys.sorted().compactMap { id -> String? in
            guard before[id] != after[id] else { return nil }
            return before[id] == nil ? "[+] windowId=\(id) \(after[id] ?? "")" : "[~] windowId=\(id) \(after[id] ?? "")"
        }
        changes += before.keys.filter { after[$0] == nil }.sorted().map { "[-] windowId=\($0)" }
        var result: JSON = [:]
        do {
            try checkDesktopAccess()
            let refreshed = try DesktopTarget(["pid": Int(t.pid), "windowId": Int(t.window.id)])
            guard refreshed.birth == t.birth else { throw ServiceError("STALE_REF","进程已退出") }
            var read: JSON = ["scope": "window"]
            if let s = previous, s.pid == t.pid, s.target.id == t.window.id {
                read["scope"] = s.scope; read["query"] = s.query; read["limit"] = s.limit; read["maxChars"] = s.maxChars
                if mode == "diff" { read["since"] = s.id }
            }
            result = try observe(read, refreshed, session, explicit: false, branch: mode == "diff" ? branch : nil)
        } catch {
            result["readError"] = (error as? ServiceError)?.code ?? "READ_FAILED"
            result["text"] = "回读不可用：\(error)"
        }
        result["windowChanges"] = changes
        result["text"] = "已执行\n" + (result["text"] as? String ?? "") + "\n" + (changes.isEmpty ? "窗口没变化" : changes.joined(separator: "\n"))
        return result
    }

    private func menu(_ q: JSON, _ app: AXUIElement, window: AXUIElement?) throws {
        let parts = (q["path"] as? [String]) ?? (q["path"] as? String)?.components(separatedBy: ">") ?? []
        func normalized(_ s: String) -> String { s.replacingOccurrences(of: "…", with: "...").components(separatedBy: .whitespacesAndNewlines).joined().lowercased() }
        guard parts.count >= 2, parts.count <= 12, parts.allSatisfy({ !normalized($0).isEmpty }),
              var current = axElement(attr(app,"AXMenuBar")) else { throw ServiceError("MENU_UNAVAILABLE","需要应用菜单栏及完整菜单路径") }
        if q["windowId"] != nil {
            guard let main = axElement(attr(app, "AXMainWindow")), let win = window, CFEqual(main,win) else {
                throw ServiceError("WINDOW_MISMATCH","应用菜单作用于主窗口，请选择该应用的主窗口")
            }
        }
        var opened: [AXUIElement] = []
        defer {
            for parent in opened.reversed() {
                for menu in children(parent) where str(menu, "AXRole") == "AXMenu" {
                    AXUIElementPerformAction(menu, "AXCancel" as CFString)
                }
                AXUIElementPerformAction(parent, "AXCancel" as CFString)
            }
        }
        for (index, part) in parts.enumerated() {
            func matches() -> [AXUIElement] {
                children(current).flatMap { child -> [AXUIElement] in
                    str(child,"AXRole") == "AXMenu" ? children(child) : [child]
                }.filter { normalized(str($0,"AXTitle") ?? "") == normalized(part) }
            }
            var found = matches()
            if found.isEmpty, index > 0,
               str(current,"AXRole") == "AXMenuBarItem" || children(current).contains(where: { str($0,"AXRole") == "AXMenu" }) {
                opened.append(current)
                if AXUIElementPerformAction(current,"AXPress" as CFString) == .success {
                    usleep(80_000); found = matches()
                }
            }
            guard found.count == 1, attr(found[0], "AXEnabled") as? Bool != false else { throw ServiceError("MENU_UNAVAILABLE","菜单项不存在、重名或不可用：\(part)") }
            current = found[0]
        }
        guard AXUIElementPerformAction(current,"AXPress" as CFString) == .success else { throw ServiceError("ACTION_FAILED","菜单项未执行") }
        opened.removeAll()
    }
}

// Owned by one wait on the service thread. AX invokes the callback on this same run loop.
private final class WaitNotifications {
    var received = false
}

private func jsonBool(_ value: Any?) -> Bool? {
    guard let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
}

private func jsonInt(_ value: Any?) -> Int? {
    guard jsonBool(value) == nil else { return nil }
    return value as? Int
}

private enum WaitCondition {
    case text(String), title(String), newWindow, state(String, JSON)

    init(_ q: JSON) throws {
        let invalid = ServiceError("INVALID_REQUEST", "请选择一项有效的等待条件")
        let keys = ["query","text","windowTitle","newWindow","ref"].filter { q[$0] != nil }
        guard keys.count == 1, let key = keys.first,
              (key == "ref") == (q["state"] != nil), key == "ref" || q["snapshotId"] == nil else { throw invalid }
        if key == "newWindow" {
            guard jsonBool(q[key]) == true, jsonBool(q["gone"]) != true else { throw invalid }
            self = .newWindow
            return
        }
        guard let value = q[key] as? String, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw invalid }
        switch key {
        case "ref":
            guard value.range(of: #"^r[0-9]+$"#, options: .regularExpression) != nil,
                  let state = q["state"] as? JSON, !state.isEmpty,
                  state.allSatisfy({ key, v in
                      key == "value" ? (v is String || v is NSNumber) :
                          ["checked","enabled","focused","expanded","selected"].contains(key) && jsonBool(v) != nil
                  }) else { throw invalid }
            self = .state(value, state)
        case "windowTitle": self = .title(value)
        default: self = .text(value)
        }
    }
}

extension DesktopService {
    fileprivate func wait(_ q: JSON, _ session: String) throws -> JSON {
        try checkDesktopAccess()
        guard let n = jsonInt(q["pid"]), let pid = pid_t(exactly: n), pid > 0,
              q["windowId"] == nil || (jsonInt(q["windowId"]).flatMap(CGWindowID.init(exactly:)) ?? 0) > 0,
              q["gone"] == nil || jsonBool(q["gone"]) != nil,
              q["snapshotId"] == nil || (q["snapshotId"] as? String)?.isEmpty == false,
              q["timeoutMs"] == nil || (jsonInt(q["timeoutMs"]).map { (0...60000).contains($0) } == true)
        else { throw ServiceError("INVALID_REQUEST", "请检查 pid、windowId、gone 和 timeoutMs (0–60000)") }
        let condition = try WaitCondition(q)
        let clock = { ProcessInfo.processInfo.systemUptime }
        let start = clock(), deadline = start + Double(jsonInt(q["timeoutMs"]) ?? 10000) / 1000
        let exited = ServiceError("PROCESS_EXITED", "目标进程已退出")
        guard let birth = startTime(pid) else { throw exited }
        let gone = jsonBool(q["gone"]) ?? false
        let snapshot = actionSnapshot(q, session)
        let requestedID = jsonInt(q["windowId"]).flatMap(CGWindowID.init(exactly:))
        if let id = requestedID, let owner = onscreenWindowRecord(id)?.pid, owner != pid {
            throw ServiceError("WINDOW_MISMATCH", "窗口不属于目标进程")
        }
        let initialWindows = windowInfosOf(pid)
        let initialIDs = Set(q["baselineWindowIds"] as? [CGWindowID] ?? initialWindows.map(\.id))
        var boundID = requestedID
        switch condition {
        case .state: boundID = boundID ?? snapshot?.target.id
        case .text: boundID = boundID ?? initialWindows.first?.id
        default: break
        }
        var brief = "尚无匹配窗口"
        var watched: AXUIElement?
        func check() throws {
            try checkDesktopAccess()
            if CancelSignal.requested != 0 { throw ServiceError("ENGINE_ABORTED","等待已取消") }
            guard startTime(pid) == birth else { throw exited }
        }
        func evaluate(_ scanDeadline: TimeInterval) throws -> JSON? {
            try check()
            var guardedWindowID: CGWindowID?
            if let watch = q["batchWatch"] as? JSON {
                guardedWindowID = try checkWaitingWindows(watch, pid: pid, rootPid: q["expectedPid"] as? pid_t ?? pid, allowNew: q["newWindow"] as? Bool == true)
            }
            let wins = visibleWindows(pid: pid)
            let scoped = wins.filter { boundID == nil || $0.target.id == boundID }
            brief = "可见窗口 \(scoped.count)" + (boundID.map { "，windowId=\($0)" } ?? "")
            var matched: VisibleWindow?
            var note: String
            switch condition {
            case .newWindow:
                let fresh: [VisibleWindow]
                if q["batchWatch"] != nil {
                    guard let verifiedID = guardedWindowID, !initialIDs.contains(verifiedID) else { return nil }
                    fresh = wins.filter { $0.target.id == verifiedID }
                } else {
                    fresh = wins.filter { !initialIDs.contains($0.target.id) }
                }
                guard let w = fresh.first else { return nil }
                matched = w; note = "新窗口"
            case .title(let needle):
                let hit = scoped.first { $0.title != "••••" && $0.title.localizedCaseInsensitiveContains(needle) }
                guard (hit != nil) != gone else { return nil }
                matched = hit ?? scoped.first; note = gone ? "标题已不再匹配" : "窗口标题已匹配"
            case .text(let needle):
                guard let w = scoped.first else {
                    if gone, boundID != nil { return ["text": "目标窗口已消失", "windowId": boundID!] }
                    return nil
                }
                boundID = w.target.id
                let target = try DesktopTarget(["pid": n, "windowId": Int(w.target.id)])
                let scan = WindowScan(root: target.root, target: target.window, menu: false, finder: false, includeCaptions: true,
                                      until: scanDeadline)
                let hit = scan.entries.first { e in
                    guard !e.secret else { return false }
                    if scan.partial != nil && (textInputRoles.contains(e.role) || e.role == "AXStaticText") { return false }
                    let fields = [e.name, e.role] + e.state.filter { $0.hasPrefix("value=") }.map { String($0.dropFirst(6)) }
                    guard fields.contains(where: { $0.localizedCaseInsensitiveContains(needle) }), let el = e.el else { return false }
                    return !hasSensitiveContext(el)
                }
                brief += "，已扫描 \(scan.entries.count) 个 AX 条目"
                guard (hit != nil) != gone, !gone || scan.partial == nil else { return nil }
                matched = w; note = gone ? "文字已消失" : "已找到 \(hit!.role) «\(hit!.name)»"
            case .state(let ref, let state):
                if state["value"] != nil, snapshot?.entries.contains(where: { $0.ref == ref && $0.secret }) == true {
                    throw ServiceError("SENSITIVE_VALUE", "敏感元素不支持等待 value")
                }
                guard let s = snapshot, s.birth == birth, s.pid == pid, let w = scoped.first, s.target.id == w.target.id,
                      let e = s.entries.first(where: { $0.ref == ref }), let el = e.el,
                      let target = try? DesktopTarget(["pid": n, "windowId": Int(w.target.id)]),
                      let root = try? target.scopeRoot(s.scope), verifiedMember(el, of: root),
                      AXIdentity(el).signature == e.signature else {
                    guard gone else { throw ServiceError("STALE_REF","目标已变化，请重新观察") }
                    matched = scoped.first
                    note = "引用已消失"
                    break
                }
                watched = el
                if state["value"] != nil && (e.secret || AXIdentity(el).secret || hasSensitiveContext(el)) {
                    throw ServiceError("SENSITIVE_VALUE", "敏感元素不支持等待 value")
                }
                let keys = ["checked":"AXValue","enabled":"AXEnabled","focused":"AXFocused","expanded":"AXExpanded",
                            "selected":"AXSelected","value":"AXValue"]
                var equal = true
                for (key, expected) in state {
                    guard let actual = attr(el, keys[key]!) else { return nil }
                    if key == "checked", !["AXCheckBox","AXRadioButton","AXSwitch"].contains(e.role) { return nil }
                    if key != "value", let flag = actual as? NSNumber { equal = equal && flag.boolValue == jsonBool(expected) }
                    else if let a = actual as? String, let b = expected as? String { equal = equal && a == b }
                    else if let a = actual as? NSNumber, let b = expected as? NSNumber { equal = equal && a == b }
                    else { equal = false }
                }
                brief += "，\(ref) 状态\(equal ? "匹配" : "未匹配")"
                guard equal != gone else { return nil }
                matched = w; note = "\(ref) 状态条件已满足"
            }
            var result: JSON = ["text": note]
            if let w = matched {
                result["windowId"] = w.target.id
                result["title"] = w.title
                if let t = try? DesktopTarget(["pid": n, "windowId": Int(w.target.id)]) {
                    let observed = try observe(["captions": true], t, session, explicit: false)
                    result["snapshotId"] = observed["snapshotId"]
                    result["refs"] = observed["refs"]
                }
            } else if let id = boundID { result["windowId"] = id }
            return result
        }
        func receipt(_ match: JSON, _ via: String) throws -> JSON {
            try check()
            var r = match
            let elapsed = via == "immediate" ? 0 : Int((clock() - start) * 1000)
            r["matched"] = true; r["via"] = via; r["elapsedMs"] = elapsed
            var line = "\(match["text"] ?? "") · \(via) \(elapsed)ms"
            if let id = r["windowId"] { line += " windowId=\(id)" }
            if let title = r["title"] as? String, !title.isEmpty { line += " «\(title)»" }
            if let id = r["snapshotId"] { line += " snapshotId=\(id)" }
            r["text"] = line
            return r
        }
        if let match = try evaluate(deadline > start ? deadline : .infinity) { return try receipt(match, "immediate") }
        guard deadline > start else { throw ServiceError("WAIT_TIMEOUT", brief) }
        let app = AXUIElementCreateApplication(pid), flags = WaitNotifications()
        AXUIElementSetMessagingTimeout(app, 0.15)
        let loop = CFRunLoopGetCurrent()
        var observer: AXObserver?
        var registered = [(AXUIElement, CFString)]()
        let notifications = [kAXCreatedNotification,kAXUIElementDestroyedNotification,kAXValueChangedNotification,kAXTitleChangedNotification,
                             kAXWindowCreatedNotification,kAXFocusedUIElementChangedNotification,kAXMainWindowChangedNotification]
        let callback: AXObserverCallback = { _, _, _, ctx in
            if let ctx = ctx { Unmanaged<WaitNotifications>.fromOpaque(ctx).takeUnretainedValue().received = true }
        }
        if AXObserverCreate(pid, callback, &observer) == .success, let obs = observer {
            let ctx = Unmanaged.passUnretained(flags).toOpaque()
            var sources = [app]
            if let id = boundID, let w = initialWindows.first(where: { $0.id == id }), let root = matchingWindow(app,w) { sources.append(root) }
            if let el = watched { sources.append(el) }
            for el in sources {
                AXUIElementSetMessagingTimeout(el, 0.15)
                for name in notifications {
                    guard clock() < deadline, CancelSignal.requested == 0 else { break }
                    let status = AXObserverAddNotification(obs, el, name as CFString, ctx)
                    if status == .success { registered.append((el, name as CFString)) }
                    if status == .cannotComplete { break }
                }
            }
            CFRunLoopAddSource(loop, AXObserverGetRunLoopSource(obs), .defaultMode)
        }
        defer {
            if let obs = observer {
                CFRunLoopRemoveSource(loop, AXObserverGetRunLoopSource(obs), .defaultMode)
                for (el, name) in registered {
                    AXUIElementSetMessagingTimeout(el, 0.15)
                    // Releasing the observer also unregisters its remaining notifications.
                    if AXObserverRemoveNotification(obs, el, name) == .cannotComplete { break }
                }
            }
            withExtendedLifetime(flags) {}
        }
        // Start a poll before the deadline and always sample on the last wakeup.
        // Registration or an AX round trip may have already exhausted the nominal wait.
        repeat {
            let remaining = deadline - clock()
            let slice = min(0.2, max(0, remaining - min(0.05, (deadline-start)/4)))
            if slice > 0 {
                flags.received = false
                if CFRunLoopRunInMode(.defaultMode, slice, true) == .finished { Thread.sleep(forTimeInterval: slice) }
            }
            let final = clock() >= deadline
            if let match = try autoreleasepool(invoking: { try evaluate(final ? .infinity : deadline) }) {
                return try receipt(match, flags.received ? "axObserver" : "poll")
            }
            if final { break }
            if slice == 0 { Thread.sleep(forTimeInterval: max(0, deadline-clock())) }
        } while true
        try check()
        throw ServiceError("WAIT_TIMEOUT", brief)
    }
}
