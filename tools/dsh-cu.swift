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
let ENGINE_CAPS = [
    "window-shot", "serve-v3", "wait-v1", "batch-v1",
    "input-v1", "verify-v1", "drill-v1", "winstate-v1", "captions-v1"
]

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
if !["serve", "status", "version", "features", "key"].contains(cmd) {
    do { try requireUnlockedSession() } catch { fail(String(describing: error)) }
}
switch cmd {

case "version":
    print(ENGINE_PROTOCOL)

case "features":
    // window-shot：observe / find --pid / shot --pid 按窗口号截窗口本身
    print(ENGINE_CAPS.joined(separator: "\n"))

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
            let t = redactedText(str(w, kAXTitleAttribute as String) ?? "")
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
    do { try InputPoster.type(text, pid: pid) } catch { cliInputError(error) }
    print("已输入 \(text.count) 个字符")

case "key":
    guard args.count >= 3, let code = UInt16(args[2]) else { fail("用法: dsh-cu key <pid> <keycode> [cmd|shift|alt|ctrl] [--allow-system-shortcut]") }
    var modifiers = Array(args.dropFirst(3))
    if let window = modifiers.firstIndex(of: "--window") {
        guard window + 1 < modifiers.count else { fail("WINDOW_MISMATCH") }
        modifiers.removeSubrange(window...window+1)
    }
    let allow = modifiers.contains("--allow-system-shortcut")
    modifiers.removeAll { $0 == "--allow-system-shortcut" }
    do {
        let flags = try KeyGuard.flags(modifiers)
        try KeyGuard.check(code, flags, allow: allow)
        try requireUnlockedSession()
        guard let pid = pid_t(args[1]), pid > 0 else { fail("pid 要是正整数") }
        try KeyGuard.checkFinder(code, flags, pid: pid, allow: allow)
        requireAlive(pid)
        requireAX()
        checkKeyboardWindow(pid)
        try InputPoster.key(code, flags: flags, pid: pid)
        if flags.contains(.maskCommand), liveFrontmostPid() != pid {
            print("已按键 \(code)（目标在后台，带 cmd 的快捷键可能无效，建议改用 desktop_menu）")
        } else { print("已按键 \(code)") }
    } catch { cliInputError(error) }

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
    let point = CGPoint(x: x, y: y)
    do { try InputPoster.scroll(pid, point, dy: Int(dy), dx: Int(dx), window: cliWindow(pid, point: point)) }
    catch { cliInputError(error) }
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

private func cliInputError(_ error: Error) -> Never {
    if CancelSignal.requested != 0 { exit(143) }
    if let e = error as? ServiceError { fail("\(e.code)：\(e.message)") }
    fail(String(describing: error))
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
    guard let target = matchingWindow(app, w), let main = axElement(attr(app, "AXMainWindow")),
          CFEqual(target, main) else { fail("WINDOW_MISMATCH: 键盘输入需要目标是应用的当前窗口") }
}

struct VisibleWindow {
    let pid: pid_t, target: WindowTarget, app: String, title: String, layer: Int
    let titleFingerprint: String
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
                             title: redactedText(title), layer: layer,
                             titleFingerprint: titles ? Data(SHA256.hash(data: Data(title.utf8))).base64EncodedString() : "")
    }
}

private func allNormalWindows() -> [(pid: pid_t, target: WindowTarget)] {
    let rows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [JSON] ?? []
    return rows.compactMap { row in
        guard row[kCGWindowLayer as String] as? Int == 0, let pid = row[kCGWindowOwnerPID as String] as? pid_t,
              let w = cgWindow(row), w.rect.width >= 50, w.rect.height >= 50 else { return nil }
        return (pid, w)
    }
}

// LaunchServices may cache isHidden while the JSONL loop is blocked on stdin.
private func isHiddenApplication(_ app: AXUIElement, _ process: NSRunningApplication?) -> Bool {
    (attr(app, "AXHidden") as? Bool) ?? (process?.isHidden == true)
}

private func offscreenReason(_ pid: pid_t, app: AXUIElement, id: CGWindowID?) -> ServiceError? {
    let windows = attr(app, "AXWindows") as? [AXUIElement] ?? []
    for w in windows {
        AXUIElementSetMessagingTimeout(w, 0.15)
        if (id == nil || id == axWindowNumber(w)), attr(w, "AXMinimized") as? Bool == true {
            return ServiceError("WINDOW_OFFSCREEN", "目标窗口已最小化，无法直接操作")
        }
    }
    if isHiddenApplication(app, NSRunningApplication(processIdentifier: pid)) {
        return ServiceError("WINDOW_OFFSCREEN", "目标应用已隐藏，无法直接操作")
    }
    if allNormalWindows().contains(where: { $0.pid == pid && (id == nil || $0.target.id == id) }) {
        return ServiceError("WINDOW_OFFSCREEN", "目标窗口位于其他桌面空间，无法直接操作")
    }
    return nil
}

private func windowList(_ q: JSON) -> JSON {
    let pid = q["pid"] as? pid_t, titles = q["titles"] as? Bool != false
    let visible = visibleWindows(titles: titles, pid: pid, includePanels: q["includePanels"] as? Bool == true)
    var result: JSON = ["windows": visible.map(\.json)]
    guard jsonBool(q["includeHidden"]) == true else { return result }
    let allWindows = allNormalWindows()
    let owners = Set(NSWorkspace.shared.runningApplications.map(\.processIdentifier)).union(allWindows.map(\.pid))
    let apps = owners.sorted().filter { pid == nil || $0 == pid }.compactMap { NSRunningApplication(processIdentifier: $0) }
        .filter { $0.activationPolicy == .regular }
    let regular = Set(apps.map(\.processIdentifier))
    var accounted = Set(visible.map { $0.target.id }), hidden: [JSON] = []
    for process in apps {
        let app = AXUIElementCreateApplication(process.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.15)
        let appHidden = isHiddenApplication(app, process)
        for w in attr(app, "AXWindows") as? [AXUIElement] ?? [] {
            AXUIElementSetMessagingTimeout(w, 0.15)
            guard let id = axWindowNumber(w), !accounted.contains(id) else { continue }
            let minimized = attr(w, "AXMinimized") as? Bool == true
            guard minimized || appHidden else { continue }
            accounted.insert(id)
            var title = ""
            if titles, let raw = str(w, "AXTitle"), !raw.isEmpty {
                title = AXIdentity(w).secret ? "••••" : redactedText(raw)
            }
            hidden.append(["pid": Int(process.processIdentifier), "windowId": id, "app": cleanText(process.localizedName ?? "?"),
                           "title": title, "state": minimized ? "minimized" : "hidden"])
        }
    }
    result["hiddenWindows"] = hidden
    if AXIsProcessTrusted() {
        result["otherSpaceCount"] = Set(allWindows.filter { regular.contains($0.pid) && !accounted.contains($0.target.id) }.map { $0.target.id }).count
    }
    return result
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
func makeMainWindow(pid: pid_t, at p: CGPoint? = nil, target explicit: AXUIElement? = nil) {
    guard liveFrontmostPid() != pid else { return }
    if let w = explicit {
        _ = AXUIElementSetAttributeValue(w, kAXMainAttribute as CFString, kCFBooleanTrue)
        return
    }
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

private enum KeyGuard {
    static func flags(_ names: [String]) throws -> CGEventFlags {
        let mapping: [String: CGEventFlags] = ["cmd":.maskCommand, "alt":.maskAlternate, "shift":.maskShift, "ctrl":.maskControl]
        var flags: CGEventFlags = []
        for name in names {
            guard let flag = mapping[name] else { throw ServiceError("INVALID_REQUEST", "flags 只支持 cmd、shift、alt、ctrl") }
            flags.insert(flag)
        }
        return flags
    }

    static var blocked: ServiceError { ServiceError("SYSTEM_SHORTCUT_BLOCKED", "默认拦截该系统快捷键，执行前需要显式授权") }

    static func check(_ code: UInt16, _ flags: CGEventFlags, allow: Bool) throws {
        guard !allow, flags.contains(.maskCommand) else { return }
        if code == 12 || (code == 53 && flags.contains(.maskAlternate)) ||
            (code == 4 && (flags == .maskCommand || flags == [.maskCommand,.maskAlternate])) { throw blocked }
    }

    static func checkFinder(_ code: UInt16, _ flags: CGEventFlags, pid: pid_t, allow: Bool) throws {
        if !allow, code == 51, flags.contains([.maskCommand,.maskShift]),
           NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.finder" { throw blocked }
    }
}

private func guardMenuItem(_ el: AXUIElement, app: AXUIElement, pid: pid_t, allow: Bool) throws {
    guard !allow else { return }
    let unavailable = ServiceError("MENU_UNAVAILABLE", "无法核验菜单项，请重新观察")
    var current = el, top: AXUIElement?
    for hop in 0...16 {
        guard let role = str(current, "AXRole") else { throw unavailable }
        if role == "AXMenuBarItem" { top = current }
        if role == "AXMenuBar" || role == "AXWindow" || role == "AXApplication" { break }
        guard hop < 16, let parent = axElement(attr(current, "AXParent")) else { throw unavailable }
        current = parent
    }
    if let top = top {
        guard let bar = axElement(attr(app, "AXMenuBar")), let apple = children(bar).first else { throw unavailable }
        if CFEqual(top, apple) { throw KeyGuard.blocked }
    }
    var raw: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(el, "AXMenuItemCmdChar" as CFString, &raw)
    var code: UInt16?
    if status == .success, let key = raw as? String {
        let codes: [String: UInt16] = ["q": 12, "h": 4, "\u{1b}": 53, "\u{8}": 51, "\u{7f}": 51]
        code = codes[key.lowercased()]
    } else if status != .noValue && status != .attributeUnsupported {
        throw unavailable
    }
    if code == nil {
        var vraw: CFTypeRef?
        let vstatus = AXUIElementCopyAttributeValue(el, "AXMenuItemCmdVirtualKey" as CFString, &vraw)
        if vstatus == .success, let n = vraw as? NSNumber, let vk = UInt16(exactly: n.intValue), [12, 4, 53, 51].contains(vk) {
            code = vk
        } else if vstatus != .noValue && vstatus != .attributeUnsupported && vstatus != .success {
            throw unavailable
        }
    }
    if code == nil {
        var graw: CFTypeRef?
        let gstatus = AXUIElementCopyAttributeValue(el, "AXMenuItemCmdGlyph" as CFString, &graw)
        if gstatus == .success, let n = graw as? NSNumber {
            let glyphs: [Int: UInt16] = [23: 51, 27: 53]
            code = glyphs[n.intValue]
        } else if gstatus != .noValue && gstatus != .attributeUnsupported && gstatus != .success {
            throw unavailable
        }
    }
    guard let code = code else { return }
    guard let mods = attr(el, "AXMenuItemCmdModifiers") as? NSNumber else { throw unavailable }
    let mask = mods.intValue
    guard mask & 8 == 0 else { return }
    var flags: CGEventFlags = .maskCommand
    if mask & 1 != 0 { flags.insert(.maskShift) }
    if mask & 2 != 0 { flags.insert(.maskAlternate) }
    if mask & 4 != 0 { flags.insert(.maskControl) }
    try KeyGuard.check(code, flags, allow: allow)
    try KeyGuard.checkFinder(code, flags, pid: pid, allow: allow)
}

private var lastFrontmostPid: pid_t?
private func liveFrontmostPid() -> pid_t? {
    let system = AXUIElementCreateSystemWide()
    var pid: pid_t = 0
    if let app = axElement(attr(system, kAXFocusedApplicationAttribute as String)),
       AXUIElementGetPid(app, &pid) == .success, pid > 0 { lastFrontmostPid = pid }
    return lastFrontmostPid
}

private enum InputPoster {
    static func checkCancellation() throws {
        if CancelSignal.requested != 0 { throw ServiceError("ENGINE_ABORTED", "输入已取消") }
    }

    static func check(_ pid: pid_t) throws {
        try checkCancellation()
        guard startTime(pid) != nil else { throw ServiceError("PROCESS_EXITED", "目标进程已退出") }
    }

    static func key(_ code: UInt16, flags: CGEventFlags, pid: pid_t) throws {
        try check(pid)
        let src = quietSource()
        guard let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false)
        else { throw ServiceError("ACTION_FAILED", "无法创建键盘事件") }
        for event in [down, up] { event.flags = flags; event.postToPid(pid); usleep(20_000) }
        // An issued command may itself close the application.
        try checkCancellation()
    }

    static func scroll(_ pid: pid_t, _ point: CGPoint, dy: Int, dx: Int, window: WindowTarget?) throws {
        try check(pid)
        // CGEvent 行滚轮的正方向是向上、向左。
        guard let event = CGEvent(scrollWheelEvent2Source: quietSource(), units: .line, wheelCount: 2,
                                  wheel1: -Int32(max(-1000, min(1000, dy))), wheel2: -Int32(max(-1000, min(1000, dx))), wheel3: 0)
        else { throw ServiceError("ACTION_FAILED", "无法创建滚动事件") }
        event.location = point
        let target = window.map { (number: Int64($0.id), origin: $0.rect.origin) } ?? targetWindow(pid: pid, at: point)
        tagWindow(event, window: target, at: point)
        event.postToPid(pid)
        usleep(50_000)
    }

    static func type(_ text: String, pid: pid_t) throws {
        try check(pid)
        if !text.isEmpty, !postText(pid: pid, text) {
            try check(pid)
            throw ServiceError("ACTION_FAILED", "无法投递输入")
        }
        try checkCancellation()
    }
}

private func postText(pid: pid_t, _ text: String) -> Bool {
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
     "caps": ENGINE_CAPS]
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

private func equalElements(_ a: AXUIElement?, _ b: AXUIElement?) -> Bool {
    if let a = a, let b = b { return CFEqual(a, b) }
    return a == nil && b == nil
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

func stripBidi(_ s: String) -> String {
    func isControl(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x061C, 0x200E, 0x200F, 0x202A...0x202E, 0x2066...0x2069: return true
        default: return false
        }
    }
    guard s.unicodeScalars.contains(where: isControl) else { return s }
    return String(s.unicodeScalars.filter { !isControl($0) })
}

func cleanText(_ s: String) -> String {
    stripBidi(String(s.prefix(512))).components(separatedBy: .newlines).joined(separator: " ").replacingOccurrences(of: "\t", with: " ")
}

func sensitive(_ string: String) -> Bool {
    stripBidi(string).range(of: #"pass(word|code|wd|phrase)|\bpwd\b|\bpin\b|(api|access|private)[_\s-]?key|secret|token|one.?time|verification.?code|otp|密码|密碼|口令|密钥|密鑰|验证码|驗證碼|\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"#,
                 options: [.regularExpression, .caseInsensitive]) != nil
}

private func redactedText(_ text: String) -> String {
    sensitive(text) ? "••••" : cleanText(text)
}

private var textInputRoles: Set<String> { ["AXTextField","AXTextArea","AXComboBox","AXSearchField"] }
private func digitLabel(_ s: String) -> Bool {
    stripBidi(s).range(of: #"(第\s*[0-9一二三四五六七八九十]+\s*位|\b(digit|code|pin)[\s_#-]*[0-9]+\b)"#,
            options: [.regularExpression, .caseInsensitive]) != nil
}

enum CaptionMode {
    case none, auto, all
    init(_ value: Any?) throws {
        guard let value = value else { self = .auto; return }
        guard let flag = jsonBool(value) else { throw ServiceError("INVALID_REQUEST", "captions 必须是布尔值") }
        self = flag ? .all : .none
    }
    var flag: Bool? { self == .auto ? nil : self == .all }
}

// Sibling probes, AXTitleUIElement and the main walk must classify the same sample.
// This cache lives only for the current scan, never in an Entry or Snapshot.
final class AXValues {
    private var samples = [AXUIElement: (AXError, CFTypeRef?)]()
    func read(_ el: AXUIElement) -> (AXError, CFTypeRef?) {
        if let sample = samples[el] { return sample }
        guard !ScanClock.expired else { return (.cannotComplete, nil) }
        var raw: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(el, "AXValue" as CFString, &raw)
        let sample = (status, status == .success ? raw : nil)
        samples[el] = sample
        return sample
    }
}

struct AXIdentity {
    let role: String, subrole: String, name: String
    let labelElement: AXUIElement?
    let ownSensitive: Bool, secret: Bool, sensitiveValue: Bool
    let safeValue: String?, checked: Bool?
    let signature: String
    init(_ el: AXUIElement, role knownRole: String? = nil, inherited: Bool = false, values: AXValues = AXValues()) {
        var readFailed = false
        func readOptional(_ target: AXUIElement, _ key: String) -> CFTypeRef? {
            guard !ScanClock.expired else { readFailed = true; return nil }
            var out: CFTypeRef?
            let err: AXError
            if key == "AXValue" { (err, out) = values.read(target) }
            // Optional metadata failures protect this identity without interrupting the walk.
            else { err = AXUIElementCopyAttributeValue(target, key as CFString, &out) }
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
        labelElement = titleElement
        if let label = titleElement { AXUIElementSetMessagingTimeout(label, 0.15) }
        let titled = titleElement.flatMap { readStrOpt($0, "AXTitle") ?? (readStrOpt($0, "AXRole") == "AXStaticText" ? readStrOpt($0, "AXValue") : nil) }
        let labels = [title, titled, description, readStrOpt(el, "AXPlaceholderValue"), readStrOpt(el, "AXHelp")].compactMap { $0 }
        let name = labels.first { !$0.isEmpty } ?? ""
        let raw = readOptional(el, "AXValue")
        let value = raw as? String ?? (raw as? NSNumber)?.stringValue
        let isStatic = role == "AXStaticText"
        if isStatic && raw != nil && value == nil { readFailed = true }
        let isTextField = textInputRoles.contains(role)
        let metadata = (labels + [id]).joined(separator: " ")
        let privateValue = value.map(sensitive) == true
        ownSensitive = subrole == "AXSecureTextField" || sensitive(metadata) ||
            (isStatic && (privateValue || digitLabel(metadata) || value.map(digitLabel) == true)) ||
            (isTextField && (digitLabel(metadata) || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
        secret = inherited || readFailed || ownSensitive
        sensitiveValue = secret || privateValue
        safeValue = sensitiveValue ? nil : value.map(cleanText)
        checked = sensitiveValue ? nil : (raw as? NSNumber)?.boolValue
        // Only an opaque fingerprint of the original identity persists for sensitive fields.
        let key = [role, subrole, id, name].joined(separator: "\u{1f}")
        signature = Data(SHA256.hash(data: Data(key.utf8))).base64EncodedString()
        self.name = secret ? "••••" : redactedText(name)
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
    var candidate: ContainerCandidate?
    init(_ el: AXUIElement, parent: AXBranch?, path: String, inheritedSecret: Bool) {
        self.el = el; self.parent = parent; self.path = path; self.inheritedSecret = inheritedSecret
    }
}

struct Entry {
    var ref = ""
    var parent: AXBranch? = nil
    var countsAsControl = false
    var captionOnly = false
    var standaloneText = false
    var safeValue: String? = nil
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
    func matches(_ query: String) -> Bool {
        query.isEmpty || [name, role, parentPath, safeValue ?? ""].joined(separator: " ").localizedCaseInsensitiveContains(query)
    }
    func eligibleText(_ mode: CaptionMode, searching: Bool) -> Bool {
        let hasValue = safeValue?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let hasName = !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        switch mode {
        case .none: return false
        case .auto: return !secret && standaloneText && (hasValue || (searching && hasName))
        case .all: return hasValue || hasName
        }
    }
    var line: String {
        let point = rect.map { " @\(Int($0.midX)),\(Int($0.midY))" } ?? ""
        let path = parentPath.isEmpty ? "" : " in \(parentPath)"
        let detail = state.isEmpty ? "" : " " + state.joined(separator: " ")
        let readonly = captionOnly ? " readonly=true" : ""
        return "[\(ref)] \(role) «\(name)»\(point)\(detail)\(readonly)\(path)"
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

final class ContainerCandidate {
    let el: AXUIElement, role: String, name: String, signature: String, path: String, inheritedSecret: Bool
    var unread = 0, ref = ""
    init(_ el: AXUIElement, _ id: AXIdentity, path: String) {
        self.el = el; role = id.role; name = id.name; signature = id.signature
        self.path = path; inheritedSecret = id.secret
    }
    static func countUnread(_ count: Int, from parent: AXBranch?) {
        var branch = parent
        while let b = branch {
            b.candidate?.unread += count
            branch = b.parent
        }
    }
}

struct WindowScan {
    var entries: [Entry] = [], masks: [CGRect] = []
    private(set) var sensitiveLabels = [CGRect]()
    var partial: String?
    var containers: [ContainerCandidate] = []
    var sparse: Bool { entries.lazy.filter { $0.countsAsControl }.prefix(3).count < 3 }
    init(root: AXUIElement?, target: WindowTarget, menu: Bool, finder: Bool, branch: AXBranch? = nil,
         captionMode: CaptionMode = .none, until: TimeInterval = .infinity, values: AXValues = AXValues()) {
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
        let rootSecret = (branch?.inheritedSecret ?? false) || hasSensitiveContext(root, values: values)
        // A local scan owns its candidate counts; never mutate candidates from a saved snapshot.
        var stack = [(root, rootSecret ? "" : branch?.path ?? "", rootSecret, nil as AXBranch?)]
        let containerRoles: Set<String> = ["AXScrollArea", "AXTable", "AXOutline", "AXList", "AXBrowser",
                                          "AXWebArea", "AXTabGroup", "AXSplitGroup", "AXLayoutArea"]
        let actions: Set<String> = ["AXPress", "AXConfirm", "AXShowMenu", "AXIncrement", "AXDecrement"]
        let roles = INTERACTIVE.union(["AXRow", "AXCell", "AXOutlineRow", "AXMenuButton", "AXMenuBarItem"])
        var positions: [String: [Int]] = [:]
        var boundLabels = Set<AXUIElement>()
        while let (el, path, inherited, parent) = stack.popLast() {
            guard visited < 2500, ProcessInfo.processInfo.systemUptime < deadline else {
                partial = visited >= 2500 ? "nodes" : "time"; ContainerCandidate.countUnread(1, from: parent); break
            }
            guard seen.insert(el) else { continue }
            visited += 1
            AXUIElementSetMessagingTimeout(el, Float(min(0.15, max(0.001, deadline - ProcessInfo.processInfo.systemUptime))))
            let identity = str(el, "AXRole").flatMap { role in
                role.isEmpty ? nil : AXIdentity(el, role: role, inherited: inherited, values: values)
            }
            if let id = identity {
                let box = frame(el)
                if id.secret {
                    if let r = box, !r.isEmpty { masks.append(r) }
                    else { partial = partial ?? "AX_UNAVAILABLE" }
                }
                if id.ownSensitive, id.role == "AXStaticText", let r = box, !r.isEmpty { sensitiveLabels.append(r) }
                if ScanClock.expired { partial = "time"; ContainerCandidate.countUnread(1, from: parent); break }
                var names: CFArray?
                _ = ScanClock.checked(AXUIElementCopyActionNames(el, &names))
                let supported = Set(names as? [String] ?? [])
                let interactive = !actions.isDisjoint(with: supported) || roles.contains(id.role) ||
                    (id.role == "AXImage" && finder) ||
                    writable(el, "AXValue") || writable(el, "AXFocused")
                // Keep static captions temporarily so inset button twins can inherit their label.
                let caption = id.role == "AXStaticText" && !interactive
                if interactive || caption, menu || box.map({ target.rect.intersects($0) }) != false {
                    if captionMode == .auto, interactive, let label = id.labelElement, !ScanClock.expired {
                        boundLabels.insert(label)
                        // AppKit may bind an ignored NSTextField wrapper while exposing
                        // only its single static cell in the parent's AXChildren.
                        var rawRole: CFTypeRef?
                        if AXUIElementCopyAttributeValue(label, "AXRole" as CFString, &rawRole) == .success,
                           rawRole as? String == "AXUnknown" {
                            var rawCells: CFTypeRef?
                            if AXUIElementCopyAttributeValue(label, kAXChildrenAttribute as CFString, &rawCells) == .success,
                               let cells = rawCells as? [AXUIElement], cells.count == 1 {
                                boundLabels.insert(cells[0])
                            }
                        }
                    }
                    var states: [String] = []
                    for (key, label) in [("AXEnabled","enabled"), ("AXFocused","focused"), ("AXExpanded","expanded"), ("AXSelected","selected")] {
                        if let flag = attr(el, key) as? Bool { states.append("\(label)=\(flag)") }
                    }
                    if id.sensitiveValue { states.append("value=••••") }
                    else if let value = id.safeValue {
                        if let checked = id.checked, ["AXCheckBox","AXRadioButton","AXSwitch"].contains(id.role) {
                            states.append("checked=\(checked)")
                        }
                        states.append("value=\(value)")
                    }
                    let chrome = id.role == "AXWindow" || ["AXCloseButton","AXMinimizeButton","AXZoomButton","AXFullScreenButton"].contains(id.subrole)
                    let structural = ["AXStaticText","AXRow","AXCell","AXOutlineRow"].contains(id.role)
                    let actionable = !actions.isDisjoint(with: supported)
                    let control = id.role == "AXGroup" ? supported.contains("AXPress") : (interactive && (!structural || actionable))
                    let e = Entry(parent: parent, countsAsControl: !chrome && control,
                                  captionOnly: caption, safeValue: id.safeValue, el: el, role: id.role,
                                  name: caption && id.name.isEmpty ? id.safeValue ?? "" : id.name, signature: id.signature, parentPath: path,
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
            if ScanClock.expired { partial = "time"; ContainerCandidate.countUnread(1, from: parent); break }
            var count: CFIndex = 0
            let result = AXUIElementGetAttributeValueCount(el, "AXChildren" as CFString, &count)
            guard result == .success, count > 0 else {
                if [.cannotComplete,.invalidUIElement,.failure].contains(result) { partial = "AX_UNAVAILABLE" }
                continue
            }
            let branch = AXBranch(el, parent: parent, path: path, inheritedSecret: inherited)
            if let id = identity, containerRoles.contains(id.role) || (id.role == "AXGroup" && count >= 8) {
                let candidate = ContainerCandidate(el, id, path: path)
                branch.candidate = candidate
                containers.append(candidate)
            }
            let take = min(count, max(0, 2500 - visited - stack.count))
            if take < count { partial = "nodes"; ContainerCandidate.countUnread(count - take, from: branch) }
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
            let siblings = raw as? [AXUIElement] ?? []
            if siblings.count < take { partial = partial ?? "AX_UNAVAILABLE" }
            let labelled = sensitiveSiblings(siblings, incomplete: siblings.count < count, values: values)
            for i in siblings.indices.reversed() { stack.append((siblings[i], context, childSecret || labelled.contains(i), branch)) }
        }
        for (_, _, _, parent) in stack { ContainerCandidate.countUnread(1, from: parent) }
        if captionMode == .none { entries.removeAll(where: \.captionOnly) }
        guard captionMode == .auto else { return }
        // Compare against the surviving controls after inset/button deduplication.
        func normalized(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        var names = [ObjectIdentifier?: Set<String>]()
        for e in entries where !e.captionOnly && !e.name.isEmpty {
            names[e.parent.map(ObjectIdentifier.init), default: []].insert(normalized(e.name))
        }
        for i in entries.indices where entries[i].captionOnly && !entries[i].secret {
            let e = entries[i]
            guard let el = e.el, !boundLabels.contains(el) else { continue }
            guard !blocksCaption(e.rect) else { continue }
            let siblings = names[e.parent.map(ObjectIdentifier.init)] ?? []
            entries[i].standaloneText = !siblings.contains(normalized(e.name)) && !siblings.contains(normalized(e.safeValue ?? ""))
        }
    }

    func blocksCaption(_ rect: CGRect?) -> Bool {
        guard !masks.isEmpty else { return false }
        guard let r = rect, !r.isEmpty else { return true }
        return nearSensitive(r, labels: sensitiveLabels, masks: masks)
    }

    func blocksDeletion(_ entry: Entry) -> Bool {
        if entry.captionOnly { return blocksCaption(entry.rect) }
        guard let rect = entry.rect else { return false }
        return masks.contains { $0.intersects(rect) }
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

// A scroll view can wrap a single display or a whole document. Only inspect
// candidates next to a label, and retain protection if the probe is inconclusive.
private func isSingleValueScrollArea(_ el: AXUIElement) -> Bool {
    var stack = [(el, 0)], seen = AXSeen(), remaining = 32, found = false
    while let (node, depth) = stack.popLast() {
        guard !ScanClock.expired, depth <= 5 else { return true }
        guard seen.insert(node) else { continue }
        AXUIElementSetMessagingTimeout(node, 0.15)
        let (ok, role) = strictRole(node)
        guard ok, !role.isEmpty else { return true }
        if role == "AXStaticText" || textInputRoles.contains(role) {
            if found { return false }
            found = true
            continue
        }
        if role == "AXScrollBar" { continue }
        var count: CFIndex = 0, raw: CFArray?
        let status = ScanClock.checked(AXUIElementGetAttributeValueCount(node, kAXChildrenAttribute as CFString, &count))
        if status == .noValue || status == .attributeUnsupported { continue }
        guard status == .success, count <= remaining else { return true }
        if count == 0 { continue }
        remaining -= count
        guard ScanClock.checked(AXUIElementCopyAttributeValues(node, kAXChildrenAttribute as CFString, 0, count, &raw)) == .success,
              let items = raw as? [AXUIElement], items.count == count else { return true }
        for child in items { stack.append((child, depth + 1)) }
    }
    return found
}

// AX often exposes labels and one-character code boxes as independent siblings.
private var inputWrappers: Set<String> { ["AXGroup","AXCell","AXUnknown"] }
private func sensitiveSiblings(_ siblings: [AXUIElement], incomplete: Bool, values: AXValues = AXValues()) -> Set<Int> {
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
            if AXIdentity(el, role: role, values: values).secret { labels.insert(i) }
        }
    }
    // A scroll area can contain a whole document, not a single segmented input.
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
                let (status, out) = values.read(field)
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
    let candidates = redactedSiblings(roles, labels: labels, boxes: boxes, incomplete: incomplete || unverified)
    return candidates.filter { roles[$0] != "AXScrollArea" || isSingleValueScrollArea(siblings[$0]) }
}

private func redactedSiblings(_ roles: [String], labels: Set<Int>, boxes: [(Int, CGRect?)], incomplete: Bool) -> Set<Int> {
    var hidden = Set<Int>()
    for i in labels {
        for n in [i-1, i+1] where roles.indices.contains(n) {
            if mayContainInput(roles[n]) { hidden.insert(n) }
        }
    }
    // A truncated or unverified sibling list cannot rule out a label or segmented code.
    if incomplete {
        hidden.formUnion(roles.indices.filter { mayContainInput(roles[$0]) })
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

private func mayContainInput(_ role: String) -> Bool {
    // Both full and focused scans defer scroll-area classification to sensitiveSiblings.
    role == "AXScrollArea" || role == "AXStaticText" || textInputRoles.contains(role) || inputWrappers.contains(role)
}

// Focused/local scans start below the window. Reconstruct the same classification
// as a full scan, including labels adjacent to any enclosing group.
func hasSensitiveContext(_ root: AXUIElement, values: AXValues = AXValues()) -> Bool {
    var cur = root, seen = AXSeen()
    for _ in 0..<64 {
        AXUIElementSetMessagingTimeout(cur, 0.15)
        guard seen.insert(cur), let role = str(cur, "AXRole") else { return true }
        if AXIdentity(cur, role: role, values: values).secret { return true }
        if role == "AXWindow" || role == "AXApplication" { return false }
        guard let parent = axElement(attr(cur, "AXParent")) else { return true }
        AXUIElementSetMessagingTimeout(parent, 0.15)
        if mayContainInput(role) {
            var count: CFIndex = 0, raw: CFArray?
            guard AXUIElementGetAttributeValueCount(parent, "AXChildren" as CFString, &count) == .success,
                  count > 0, count <= 2500,
                  AXUIElementCopyAttributeValues(parent, "AXChildren" as CFString, 0, count, &raw) == .success,
                  let siblings = raw as? [AXUIElement], siblings.count == count,
                  let idx = siblings.firstIndex(where: { CFEqual($0,cur) }) else { return true }
            if sensitiveSiblings(siblings, incomplete: false, values: values).contains(idx) { return true }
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

// AX and Vision can expose a sensitive label and its value as separate boxes.
func nearSensitive(_ r: CGRect, labels: [CGRect], masks: [CGRect]) -> Bool {
    masks.contains { $0.intersects(r) } || labels.contains { label in
        label.intersects(r) ||
        (abs(label.midY-r.midY) <= max(label.height, r.height)*0.6 && r.minX >= label.minX && r.minX-label.maxX < 180) ||
        (r.minY >= label.midY && r.minY-label.maxY < max(label.height, r.height)*1.5 && abs(label.minX-r.minX) < 48)
    }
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
        let hidden = nearSensitive(r, labels: labels, masks: masks)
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
    for e in entries where !e.captionOnly {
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
    let captionMode: CaptionMode, indexable: Int, textsComplete: Bool, controlsComplete: Bool
    let entries: [Entry], reason: String?, source: String, observed: Bool, indexed: Bool
    let localRoot: AXUIElement?, inheritedSecret: Bool
    let containers: [ContainerCandidate]
}

// Charge the separator and newline together with the first text. A rejected
// line never leaves an orphan separator, a partial ref or a half-printed value.
private struct ObservationLines {
    let limit: Int, maxChars: Int
    private(set) var lines = [String]()
    private(set) var count = 0, chars = 0, texts = 0
    init(_ limit: Int, _ maxChars: Int) { self.limit = limit; self.maxChars = maxChars }
    mutating func add(_ line: String, text: Bool) -> Bool {
        let separator = text && texts == 0 ? "── 只读文本 ──\n" : ""
        let cost = (count == 0 ? 0 : 1) + separator.count + line.count
        guard count < limit, chars + cost <= maxChars else { return false }
        lines.append(separator + line)
        count += 1
        chars += cost
        if text { texts += 1 }
        return true
    }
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
        guard let number = jsonInt(request["pid"]), let pid = pid_t(exactly: number), pid > 0 else {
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
            guard let n = jsonInt(value), let id = CGWindowID(exactly: n), id > 0 else { throw ServiceError("INVALID_REQUEST", "windowId 要是正整数") }
            selected = wins.first { $0.id == id }
        } else if request["op"] as? String == "act", request["ref"] == nil, request["index"] == nil,
                  let x = request["x"] as? Double, let y = request["y"] as? Double {
            selected = wins.first { $0.rect.contains(CGPoint(x: x, y: y)) }
        } else if request["op"] as? String == "input", request["kind"] as? String == "scroll",
                  let x = request["x"] as? Double, let y = request["y"] as? Double {
            selected = wins.first { $0.rect.contains(CGPoint(x: x, y: y)) } ?? wins.first
        } else if request["op"] as? String == "input", let main = axElement(attr(app, "AXMainWindow")), let id = axWindowNumber(main) {
            selected = wins.first { $0.id == id } ?? wins.first
        } else { selected = wins.first }
        guard let w = selected, !w.rect.isEmpty else {
            if (request["windowId"] != nil || wins.isEmpty), startTime(pid) == birth,
               let reason = offscreenReason(pid, app: app, id: windowID(request["windowId"])) { throw reason }
            throw invalid
        }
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

private func windowTitles(_ pid: pid_t) -> (display: [CGWindowID: String], fingerprints: [CGWindowID: String]) {
    var display: [CGWindowID: String] = [:], fingerprints: [CGWindowID: String] = [:]
    for w in visibleWindows(pid: pid) {
        display[w.target.id] = w.title
        fingerprints[w.target.id] = w.titleFingerprint
    }
    return (display, fingerprints)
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

private enum InputCommand {
    case type(String), key(UInt16, CGEventFlags), scroll(CGPoint, Int, Int)

    init(_ q: JSON) throws {
        let invalid = ServiceError("INVALID_REQUEST", "请检查 kind、text、keycode、flags 或滚动参数")
        let flags: CGEventFlags
        if let raw = q["flags"] {
            guard let names = raw as? [String] else { throw invalid }
            flags = try KeyGuard.flags(names)
        } else { flags = [] }
        switch q["kind"] as? String {
        case "key":
            guard let code = jsonInt(q["keycode"]).flatMap(UInt16.init(exactly:)) else { throw invalid }
            let allow = jsonBool(q["allowSystemShortcut"]) == true
            try KeyGuard.check(code, flags, allow: allow)
            guard let pid = jsonInt(q["pid"]).flatMap(pid_t.init(exactly:)), pid > 0 else { throw invalid }
            try KeyGuard.checkFinder(code, flags, pid: pid, allow: allow)
            self = .key(code, flags)
        case "type":
            guard let text = q["text"] as? String else { throw invalid }
            self = .type(text)
        case "scroll":
            guard let x = q["x"] as? Double, let y = q["y"] as? Double, x.isFinite, y.isFinite,
                  jsonBool(q["x"]) == nil, jsonBool(q["y"]) == nil,
                  let dy = jsonInt(q["dy"]), q["dx"] == nil || jsonInt(q["dx"]) != nil else { throw invalid }
            self = .scroll(CGPoint(x: x, y: y), dy, jsonInt(q["dx"]) ?? 0)
        default: throw invalid
        }
        guard q["noCursor"] == nil || jsonBool(q["noCursor"]) != nil,
              q["allowSystemShortcut"] == nil || jsonBool(q["allowSystemShortcut"]) != nil else { throw invalid }
    }
}

private final class ChangeWatcher {
    private var observer: AXObserver?
    private var registrations: [(AXUIElement, CFString)] = []
    private var sources = AXSeen()
    private var latestEvent: TimeInterval?
    private var idleEvents = [AXUIElement: Set<String>]()
    private var sampling = false
    var evidence: Bool { latestEvent != nil }
    var available: Bool { observer != nil && !registrations.isEmpty }
    var actionTimedOut = false
    private(set) var menuTarget: ElementProbe?

    func armMenuItem(_ el: AXUIElement) {
        watch(el)
        menuTarget = ElementProbe(el, inherited: false)
        if available { CFRunLoopRunInMode(.defaultMode, 0.020, false) }
        latestEvent = nil
    }

    init(_ pid: pid_t, sources: [AXUIElement]) {
        let callback: AXObserverCallback = { _, element, notification, ctx in
            guard let ctx = ctx else { return }
            let watcher = Unmanaged<ChangeWatcher>.fromOpaque(ctx).takeUnretainedValue()
            let name = notification as String
            if watcher.sampling {
                watcher.idleEvents[element, default: []].insert(name)
            } else if watcher.idleEvents[element]?.contains(name) != true {
                watcher.latestEvent = ProcessInfo.processInfo.systemUptime
            }
        }
        guard AXObserverCreate(pid, callback, &observer) == .success, let obs = observer else { return }
        CFRunLoopAddSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(obs), .defaultMode)
        for el in sources { watch(el) }
    }

    func watch(_ el: AXUIElement) {
        guard let observer = observer, sources.insert(el) else { return }
        AXUIElementSetMessagingTimeout(el, 0.15)
        let names = ["AXCreated", "AXUIElementDestroyed", "AXValueChanged", "AXTitleChanged", "AXWindowCreated",
                     "AXFocusedUIElementChanged", "AXMainWindowChanged", "AXSelectedTextChanged", "AXSelectedChildrenChanged",
                     "AXRowCountChanged", "AXLayoutChanged"]
        for name in names {
            let key = name as CFString
            let status = AXObserverAddNotification(observer, el, key, Unmanaged.passUnretained(self).toOpaque())
            if status == .success { registrations.append((el, key)) }
            if status == .cannotComplete || status == .invalidUIElement { break }
        }
    }

    func prepare() {
        if !registrations.isEmpty {
            idleEvents.removeAll()
            sampling = true
            CFRunLoopRunInMode(.defaultMode, 0.020, false)
            sampling = false
        }
        latestEvent = nil
    }

    func settle(_ ms: Int) {
        guard ms > 0 else { return }
        let budget = registrations.isEmpty ? min(100, ms) : ms
        let clock = { ProcessInfo.processInfo.systemUptime }
        let end = clock() + Double(budget) / 1000
        repeat {
            let deadline = evidence ? min(end, (latestEvent ?? end) + 0.030) : end
            let remaining = deadline - clock()
            if remaining <= 0 || CancelSignal.requested != 0 { break }
            if CFRunLoopRunInMode(.defaultMode, remaining, true) == .finished {
                Thread.sleep(forTimeInterval: max(0, deadline - clock()))
            }
        } while true
    }

    func close(removeNotifications: Bool) {
        guard let obs = observer else { return }
        CFRunLoopRemoveSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(obs), .defaultMode)
        for (el, name) in registrations where removeNotifications {
            AXUIElementSetMessagingTimeout(el, 0.15)
            if AXObserverRemoveNotification(obs, el, name) == .cannotComplete { break }
        }
        registrations.removeAll()
        observer = nil
    }
}

private func hitElement(_ app: AXUIElement, _ point: CGPoint) -> AXUIElement? {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success, let el = hit else { return nil }
    AXUIElementSetMessagingTimeout(el, 0.15)
    return el
}

private struct ScrollProbe {
    let axis: String, sign: Int, source: String, el: AXUIElement, before: Double

    private static func read(_ el: AXUIElement, _ source: String, _ axis: String) -> Double? {
        if source == "scrollbar" {
            guard let v = (attr(el, "AXValue") as? NSNumber)?.doubleValue, (0...1).contains(v) else { return nil }
            return v
        }
        guard let rect = frame(el), !rect.isEmpty else { return nil }
        return axis == "y" ? rect.minY : rect.minX
    }
    var after: Double? { Self.read(el, source, axis) }

    init?(hit: AXUIElement?, root: AXUIElement?, point: CGPoint, dy: Int, dx: Int) {
        guard let searchRoot = hit ?? root else { return nil }
        let axis = (dy != 0 || dx == 0) ? "y" : "x"
        self.axis = axis; sign = (axis == "y" ? dy : dx).signum()
        var node: AXUIElement? = hit, area: AXUIElement?, seen = AXSeen()
        var anchor: AXUIElement?
        for _ in 0..<64 {
            guard let current = node, seen.insert(current) else { break }
            AXUIElementSetMessagingTimeout(current, 0.15)
            let role = str(current, "AXRole") ?? ""
            if role == "AXScrollArea" { area = current; break }
            if ["AXWindow","AXApplication"].contains(role) { break }
            if role == "AXScrollBar" { anchor = nil }
            else if anchor == nil, frame(current)?.isEmpty == false { anchor = current }
            node = axElement(attr(current, "AXParent"))
        }
        if let area = area, let bar = axElement(attr(area, axis == "y" ? "AXVerticalScrollBar" : "AXHorizontalScrollBar")) {
            AXUIElementSetMessagingTimeout(bar, 0.15)
            if let v = Self.read(bar, "scrollbar", axis) { el = bar; source = "scrollbar"; before = v; return }
        }
        if anchor == nil {
            let root = area ?? searchRoot
            var bestDistance = CGFloat.infinity, visited = AXSeen(), count = 0
            var pending = [root]
            while let current = pending.popLast(), count < 48 {
                guard visited.insert(current) else { continue }
                count += 1
                AXUIElementSetMessagingTimeout(current, 0.15)
                let role = str(current, "AXRole") ?? ""
                if role == "AXScrollBar" { continue }
                if !CFEqual(current, root), !["AXScrollArea","AXWindow","AXApplication"].contains(role),
                   let r = frame(current), !r.isEmpty, r.insetBy(dx: -24, dy: -24).contains(point) {
                    let distance = hypot(r.midX - point.x, r.midY - point.y)
                    if distance < bestDistance { bestDistance = distance; anchor = current }
                }
                var raw: CFArray?
                if AXUIElementCopyAttributeValues(current, "AXChildren" as CFString, 0, 48 - count + 1, &raw) == .success {
                    pending += (raw as? [AXUIElement] ?? []).reversed()
                }
            }
        }
        guard let a = anchor, let v = Self.read(a, "anchor", axis) else { return nil }
        el = a; source = "anchor"; before = v
    }
}

private func probeSensitiveContext(_ el: AXUIElement) -> Bool {
    let previous = ScanClock.deadline, interrupted = ScanClock.interrupted
    ScanClock.deadline = min(previous ?? .infinity, ProcessInfo.processInfo.systemUptime + 0.25)
    ScanClock.interrupted = false
    defer { ScanClock.deadline = previous; ScanClock.interrupted = interrupted }
    return hasSensitiveContext(el) || ScanClock.expired || ScanClock.interrupted
}

private func selectedRange(_ el: AXUIElement) -> NSRange? {
    var range = CFRange()
    guard let v = attr(el, "AXSelectedTextRange"), CFGetTypeID(v) == AXValueGetTypeID(),
          AXValueGetValue(v as! AXValue, .cfRange, &range), range.location >= 0, range.length >= 0,
          range.location != NSNotFound, range.location <= Int.max - range.length else { return nil }
    return NSRange(location: range.location, length: range.length)
}

private func secureCharCount(_ el: AXUIElement, subrole: String, selection: NSRange?) -> (count: Int, exact: Bool)? {
    if let n = attr(el, "AXNumberOfCharacters") as? NSNumber, n.intValue >= 0 { return (n.intValue, true) }
    if subrole == "AXSecureTextField", let s = str(el, "AXValue"), !s.isEmpty,
       s.unicodeScalars.allSatisfy({ [0x2022, 0x25CF, 0x2219, 0x002A, 0xF79A].contains($0.value) }) {
        return (s.utf16.count, true)
    }
    return selection.map { (NSMaxRange($0), false) }
}

private struct ElementProbe {
    let el: AXUIElement, role: String, secret: Bool, gone: Bool
    let value: String?, chars: Int?, charsExact: Bool, rect: CGRect?, selection: NSRange?, states: [String: Bool]

    init(_ el: AXUIElement, inherited: Bool) {
        self.el = el
        AXUIElementSetMessagingTimeout(el, 0.15)
        var rawRole: CFTypeRef?
        gone = AXUIElementCopyAttributeValue(el, "AXRole" as CFString, &rawRole) == .invalidUIElement
        role = rawRole as? String ?? ""
        // Context includes secure ancestors, neighbouring labels and segmented OTP fields.
        secret = inherited || role.isEmpty || probeSensitiveContext(el)
        let raw = secret ? nil : attr(el, "AXValue")
        value = raw as? String ?? (raw as? NSNumber)?.stringValue
        selection = selectedRange(el)
        let length = secret ? secureCharCount(el, subrole: str(el, "AXSubrole") ?? "", selection: selection) : nil
        chars = length?.count
        charsExact = length?.exact == true
        rect = frame(el)
        var flags: [String: Bool] = [:]
        for k in ["AXEnabled","AXFocused","AXSelected","AXExpanded","AXChecked"] { flags[k] = attr(el, k) as? Bool }
        if role == "AXMenuItem" { flags["AXChecked"] = str(el, "AXMenuItemMarkChar")?.isEmpty == false }
        states = flags
    }

    func changed(from old: ElementProbe) -> Bool {
        (gone && !old.role.isEmpty) || changedReading(old.value, value) || changedReading(old.chars, chars) ||
            changedReading(old.rect, rect) || states.contains { changedReading(old.states[$0.key], $0.value) }
    }
}

private func changedReading<T: Equatable>(_ a: T?, _ b: T?) -> Bool {
    guard let a = a, let b = b else { return false }
    return a != b
}

private struct Probe {
    var target: ElementProbe?
    let focus: ElementProbe?, focusKnown: Bool, pasteboard: Int
    let titles: [CGWindowID: String], windows: [CGWindowID: String]
    init(pid: pid_t, app: AXUIElement, el: AXUIElement?, secret: Bool) {
        target = el.map { ElementProbe($0, inherited: secret) }
        var rawFocus: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(app, "AXFocusedUIElement" as CFString, &rawFocus)
        let focused = status == .success ? axElement(rawFocus) : nil
        focusKnown = focused != nil || status == .noValue
        if let focused = focused {
            if let t = target, CFEqual(t.el, focused) { focus = t }
            else { focus = ElementProbe(focused, inherited: false) }
        } else { focus = nil }
        pasteboard = NSPasteboard.general.changeCount
        (titles, windows) = windowTitles(pid)
    }
}

private func normalizedInput(_ text: String) -> String {
    var s = text
    for (from, to) in [("“", "\""), ("”", "\""), ("‘", "'"), ("’", "'"), ("—", "-"), ("–", "-")] {
        s = s.replacingOccurrences(of: from, with: to)
    }
    while s.last == "\n" { s.removeLast() }
    return s
}

private func typedValueMatches(old: String, current: String, text: String) -> Bool {
    if text.isEmpty { return current == old }
    guard current != old else { return false }
    let needle = normalizedInput(text)
    return needle.isEmpty ? current.contains(text) : normalizedInput(current).contains(needle)
}

private struct Verification {
    var evidence: [String] = [], reason: String?, hint: String?
    var json: JSON {
        var result: JSON = ["status": reason == nil ? "verified" : "unverified", "evidence": evidence]
        result["reason"] = reason; result["hint"] = hint
        return result
    }
    mutating func valueMatch() { evidence.insert("value_match", at: 0) }
    mutating func mismatch(_ actual: String?, secure: Bool, typed: Bool = false) {
        reason = "text_mismatch"
        if secure { hint = "输入后的字数与预期不符"; return }
        let preview = actual.map { sensitive($0) ? "••••" : String(cleanText($0).prefix(40)) }
        hint = "\(typed ? "输入" : "填值")后实际为「\(preview ?? "")」，可能被输入框回滚或过滤，建议改用 desktop_click + desktop_type"
    }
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
        let front = liveFrontmostPid()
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
        if op == "observe" { _ = try CaptionMode(q["captions"]) }
        let input = op == "input" ? try InputCommand(q) : nil
        if ["act","input","menu"].contains(op) {
            guard q["settleMs"] == nil || jsonInt(q["settleMs"]) != nil,
                  ["diff","full","none"].contains(q["observe"] as? String ?? "diff")
            else { throw ServiceError("INVALID_REQUEST", "请检查 settleMs 和 observe") }
        }
        if let birth = q["expectedBirth"] as? String, let pid = q["expectedPid"] as? pid_t {
            try checkDesktopAccess()
            guard startTime(pid) == birth else { throw ServiceError("PROCESS_EXITED", "批处理目标进程已退出") }
        }
        if op == "winlist" {
            try requireUnlockedSession()
            return windowList(q)
        }
        guard ["observe","act","input","menu","wait","batchStart","batchGuard"].contains(op) else { throw ServiceError("UNKNOWN_OP", "未知操作") }
        try checkDesktopAccess()
        if let input = input { return try postInput(input, q, DesktopTarget(q), session) }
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
            let app = target?.app ?? AXUIElementCreateApplication(pid)
            return try runAction(q, target, pid: pid, birth: birth, app: app, session: session) { watcher in
                try self.menu(q, app, pid: pid, window: target?.root, watcher: watcher)
            }
        }
        if op == "observe" {
            var request = q
            if q["rootRef"] != nil || q["snapshotId"] != nil {
                guard let ref = q["rootRef"] as? String, ref.range(of: #"^r[0-9]+\z"#, options: .regularExpression) != nil,
                      q["since"] == nil, q["scope"] == nil || q["scope"] as? String == "window",
                      q["snapshotId"] == nil || q["snapshotId"] is String else {
                    throw ServiceError("INVALID_REQUEST", "rootRef 需要窗口范围，不能与 since 并用；snapshotId 需要 rootRef")
                }
                if q["windowId"] == nil, let owner = snapshots.last(where: { s in
                    s.session == session && Int(s.pid) == jsonInt(q["pid"]) &&
                        (q["snapshotId"] == nil || s.id == q["snapshotId"] as? String) && s.containers.contains { $0.ref == ref }
                }) { request["windowId"] = Int(owner.target.id) }
            }
            return try observe(q, DesktopTarget(request, stale: q["rootRef"] != nil), session, explicit: true)
        }
        let byReference = q["ref"] != nil || q["index"] != nil
        let snapshot = actionSnapshot(q, session)
        try rejectContainerAction(q["ref"], snapshot)
        var request = q
        if byReference, request["windowId"] == nil, let s = snapshot { request["windowId"] = Int(s.target.id) }
        return try act(q, DesktopTarget(request, stale: byReference), session, snapshot: snapshot)
    }

    private func assign(_ list: [Entry], from old: [Entry]) -> [Entry] {
        let groups = Dictionary(grouping: old, by: \.signature)
        var used = Set<String>()
        return list.map { entry in
            var e = entry
            let candidates = (groups[e.signature] ?? []).filter {
                !used.contains($0.ref) && ($0.el == nil) == (e.el == nil) && $0.captionOnly == e.captionOnly
            }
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

    private func observe(_ q: JSON, _ t: DesktopTarget, _ session: String, explicit: Bool, branch: AXBranch? = nil, receiptBase: Snapshot? = nil) throws -> JSON {
        let mode = q["mode"] as? String ?? "ax", scope = q["scope"] as? String ?? "window"
        let captionMode = try CaptionMode(q["captions"])
        guard ["ax","marks"].contains(mode) else { throw ServiceError("INVALID_REQUEST", "mode 只支持 ax、marks") }
        let limit = min(200, max(1, q["limit"] as? Int ?? 60)), maxChars = min(16000, max(1, q["maxChars"] as? Int ?? 4000))
        let query = q["query"] as? String ?? ""
        let scopeRoot = try t.scopeRoot(scope)
        var local = branch.flatMap { b in scopeRoot.map { hasAncestor(b.el, $0) } == true ? b : nil }
        if let ref = q["rootRef"] as? String {
            let owner = snapshots.last { s in
                s.session == session && s.pid == t.pid && s.target.id == t.window.id &&
                    (q["snapshotId"] == nil || s.id == q["snapshotId"] as? String) && s.containers.contains { $0.ref == ref }
            }
            guard let s = owner, s.birth == t.birth, let full = scopeRoot, let c = s.containers.first(where: { $0.ref == ref }),
                  verifiedMember(c.el, of: full), AXIdentity(c.el, inherited: c.inheritedSecret).signature == c.signature else {
                throw ServiceError("STALE_REF", "容器已变化，请重新观察窗口")
            }
            local = AXBranch(c.el, parent: nil, path: c.path, inheritedSecret: c.inheritedSecret)
        }
        let localRoot = local?.el
        let same: (Snapshot) -> Bool = {
            $0.session == session && $0.pid == t.pid && $0.birth == t.birth && $0.target.id == t.window.id && $0.scope == scope &&
                equalElements($0.localRoot, localRoot)
        }
        var distinct = Set<String>()
        let history = ((receiptBase?.entries ?? []) + snapshots.reversed().filter(same).flatMap(\.entries))
            .filter { distinct.insert($0.ref).inserted }
        let since = q["since"] as? String
        let base = since != nil && receiptBase?.id == since && receiptBase.map(same) == true ? receiptBase :
            snapshots.last { same($0) && $0.query == query && ($0.id == since || (since == "latest" && $0.observed && $0.captionMode == captionMode)) }
        if since != nil && base == nil && since != "latest" { throw ServiceError("STALE_REF", "差异快照已失效或观察范围不同") }
        let finder = NSRunningApplication(processIdentifier: t.pid)?.bundleIdentifier == "com.apple.finder"
        var scan = WindowScan(root: local?.el ?? scopeRoot, target: t.window, menu: scope == "menu", finder: finder, branch: local, captionMode: captionMode)
        let masksComplete = scopeRoot != nil && scan.partial == nil
        let scoped = scope != "window" || local != nil
        let prior = base ?? receiptBase
        // A label outside the subtree can protect either a current caption or a
        // former one about to be printed in a deletion. Share this walk with marks.
        let visibleCaption: (Entry) -> Bool = { $0.captionOnly && !$0.secret }
        let checkWindow = scoped && captionMode == .auto && masksComplete &&
            (scan.entries.contains(where: visibleCaption) || prior?.entries.contains(where: visibleCaption) == true)
        let fullScan = checkWindow || (scoped && mode == "marks")
            ? WindowScan(root: t.root, target: t.window, menu: false, finder: false, captionMode: .none) : nil
        let textsBlocked = captionMode == .auto && (!masksComplete || fullScan?.partial != nil)
        var hint = "", source = "ax"
        if mode == "ax", scope == "window", local == nil, explicit, q["axOnly"] as? Bool != true, scan.sparse {
            if !masksComplete {
                hint = "无障碍扫描未完整完成，已跳过自动 OCR 以保护敏感字段。"
            } else if CGPreflightScreenCaptureAccess() {
                do {
                    let img = try windowPixels(pid: t.pid, target: t.window)
                    let ocr = try readOCR(img, t.window.rect, masks: scan.masks)
                    if !ocr.isEmpty { source = scan.entries.contains { !$0.captionOnly } ? "ax+ocr" : "ocr"; scan.entries += ocr }
                } catch { hint = String(describing: error) }
            } else { hint = "此窗口无障碍元素极少。开启屏幕录制权限并重启 DSH 后可自动 OCR 补盲。" }
        }
        if let base = base, base.source != source { scan.partial = scan.partial ?? "sourceChanged" }
        let controls = scan.entries.filter { !$0.captionOnly && $0.matches(query) }
        let texts = scan.entries.filter {
            $0.captionOnly && !textsBlocked && $0.eligibleText(captionMode, searching: !query.isEmpty) &&
                (!checkWindow || fullScan?.blocksCaption($0.rect) != true) && $0.matches(query)
        }
        let indexed = explicit && since == nil
        var page = ObservationLines(limit, maxChars)
        var entries = [Entry]()
        for e in assign(Array(controls.prefix(limit)), from: history) {
            guard page.add(e.line + (indexed ? " index=\(page.count+1)" : ""), text: false) else { break }
            entries.append(e)
        }
        let controlsListed = entries.count
        if controlsListed < controls.count {
            scan.partial = scan.partial ?? (controlsListed == limit ? "limit" : "maxChars")
        }
        let controlsComplete = scan.partial == nil
        let textCap = captionMode == .auto && query.isEmpty ? max(8, limit/3) : limit
        let textLimit = controlsListed < controls.count ? 0 : min(limit - controlsListed, textCap)
        for e in assign(Array(texts.prefix(textLimit)), from: history) {
            guard page.add(e.line, text: true) else { break }
            entries.append(e)
        }
        let textsComplete = masksComplete && !textsBlocked && page.texts == texts.count
        var changes = ObservationLines(limit, maxChars)
        var suppressed = false, textSuppressed = false, controlDiff = false, omittedChanges = 0
        // Full receipts need the same control-only comparison as diff receipts.
        if let prior = prior, same(prior) {
            let old = Dictionary(uniqueKeysWithValues: prior.entries.map { ($0.ref, $0.line) })
            let refs = Set(entries.map(\.ref))
            var controlChanges = [String](), textChanges = [String]()
            let comparableTexts = prior.captionMode == captionMode && prior.source == source
            textSuppressed = !comparableTexts || !prior.textsComplete || !textsComplete || textsBlocked
            for e in entries where old[e.ref] != e.line {
                if old[e.ref] == nil {
                    if e.captionOnly && (!comparableTexts || !prior.textsComplete) { continue }
                    if !e.captionOnly && !prior.controlsComplete { suppressed = true; continue }
                }
                let line = (old[e.ref] == nil ? "[+] " : "[~] ") + e.line
                if e.captionOnly { textChanges.append(line) } else { controlChanges.append(line) }
            }
            for e in prior.entries where !refs.contains(e.ref) {
                if e.captionOnly && (!comparableTexts || !textsComplete) { continue }
                if !e.captionOnly && !controlsComplete { suppressed = true; continue }
                // A relabelled or newly masked value must never reappear as a deletion,
                // even if the application replaced the AX object at the same position.
                if !e.secret, scan.blocksDeletion(e) || (checkWindow && fullScan?.blocksDeletion(e) == true) { continue }
                if let previous = e.el, scan.entries.contains(where: { entry in
                    (entry.secret || e.captionOnly) && equalElements(entry.el, previous)
                }) { continue }
                if e.captionOnly { textChanges.append("[-] " + e.line) } else { controlChanges.append("[-] " + e.line) }
            }
            controlDiff = !controlChanges.isEmpty
            if base != nil {
                var controlsTruncated = false
                for line in controlChanges {
                    if !changes.add(line, text: false) {
                        controlsTruncated = true
                        scan.partial = scan.partial ?? (changes.count == limit ? "limit" : "maxChars")
                        break
                    }
                }
                if !controlsTruncated {
                    for line in textChanges.prefix(textCap) {
                        guard changes.add(line, text: true) else { break }
                    }
                }
                omittedChanges = textChanges.count - changes.texts
            }
        }
        var containers: [ContainerCandidate] = []
        if scope == "window", ["time","nodes","limit","maxChars"].contains(scan.partial ?? "") {
            for omitted in controls.dropFirst(controlsListed) { ContainerCandidate.countUnread(1, from: omitted.parent) }
            for omitted in texts.dropFirst(page.texts) { ContainerCandidate.countUnread(1, from: omitted.parent) }
            containers = Array(scan.containers.enumerated().filter { $0.element.unread > 0 }
                .sorted { a, b in a.element.unread == b.element.unread ? a.offset > b.offset : a.element.unread > b.element.unread }
                .prefix(6).map(\.element))
            for c in containers { serial += 1; c.ref = "r\(serial)" }
        }
        let snapshot = Snapshot(session: session, pid: t.pid, birth: t.birth, target: t.window, scope: scope, query: query,
                                limit: limit, maxChars: maxChars, captionMode: captionMode, indexable: controlsListed,
                                textsComplete: textsComplete, controlsComplete: controlsComplete,
                                entries: entries, reason: scan.partial, source: source, observed: explicit, indexed: indexed,
                                localRoot: localRoot, inheritedSecret: local?.inheritedSecret ?? false, containers: containers)
        if mode == "marks" {
            guard let out = q["out"] as? String else { throw ServiceError("INVALID_REQUEST", "marks 需要 PNG 输出路径") }
            let markMasks: [CGRect]
            if let fullScan = fullScan {
                guard fullScan.partial == nil else { throw ServiceError("AX_INCOMPLETE", "整窗无障碍扫描未完整完成，已拒绝生成标注图以保护敏感字段") }
                markMasks = fullScan.masks
            } else {
                guard masksComplete else { throw ServiceError("AX_INCOMPLETE", "无障碍扫描未完整完成，已拒绝生成标注图以保护敏感字段") }
                markMasks = scan.masks
            }
            try writeMarks(windowPixels(pid: t.pid, target: t.window), target: t.window, entries: entries, masks: markMasks, out: out)
        }
        snapshots.append(snapshot)
        if snapshots.count > 32 { snapshots.removeFirst() }
        let emptyDiff: String
        if suppressed || base?.reason != nil || scan.partial != nil {
            emptyDiff = "（已比较范围内无变化；结果被截断，新增/消失元素未完整列出）"
        } else if textSuppressed {
            emptyDiff = "（已比较范围内无变化；部分只读文本未纳入比较）"
        } else { emptyDiff = "（无元素变化）" }
        let noChanges = changes.lines.isEmpty && omittedChanges == 0 && emptyDiff.count <= maxChars
        let body = base == nil ? page.lines : (noChanges ? [emptyDiff] : changes.lines)
        var header = "pid=\(t.pid) windowId=\(t.window.id) snapshotId=\(snapshot.id) source=\(source)"
        let title = t.title
        if !title.isEmpty {
            header += " title=«\(redactedText(title))»"
        }
        if local != nil { header += " scope=local" }
        if let ref = q["rootRef"] as? String { header += " rootRef=\(ref)" }
        if !t.others.isEmpty { header += " otherWindowIds=\(t.others)" }
        if let reason = scan.partial { header += " partial=\(reason)" }
        if textsBlocked { header += " texts=blocked" }
        else if captionMode != .none {
            if omittedChanges > 0 && page.texts == texts.count {
                header += " texts=\(changes.texts)/\(changes.texts + omittedChanges)"
            } else { header += " texts=\(page.texts)/\(texts.count)" }
            if page.texts < texts.count || omittedChanges > 0 {
                header += "\n部分只读文本已省略，可用 query、captions:true 或 rootRef 查看"
            }
        }
        if !hint.isEmpty { header += "\n" + hint }
        var result: JSON = ["snapshotId": snapshot.id, "windowId": t.window.id, "otherWindowIds": t.others,
                            "source": source, "partial": scan.partial != nil, "refs": entries.map(\.ref),
                            "controlDiff": controlDiff, "text": header + "\n" + body.joined(separator: "\n")]
        if !containers.isEmpty {
            result["containerRefs"] = containers.map(\.ref)
            let lines = containers.map { "[\($0.ref)] \($0.role) «\($0.name.prefix(60))» unread≈\($0.unread)" + ($0.path.isEmpty ? "" : " in " + $0.path.prefix(60)) }
            result["text"] = (result["text"] as? String ?? "") + "\n可下钻容器（用 rootRef + snapshotId 局部观察）：\n" + lines.joined(separator: "\n")
        }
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
        if base != nil { result["diff"] = body.joined(separator: "\n") }
        return result
    }

    private func postInput(_ input: InputCommand, _ q: JSON, _ t: DesktopTarget, _ session: String) throws -> JSON {
        let mismatch = ServiceError("WINDOW_MISMATCH", "键盘输入需要目标是应用的当前主窗口")
        func checkMain(_ target: DesktopTarget) throws {
            if q["windowId"] != nil {
                guard let main = axElement(attr(target.app, "AXMainWindow")), equalElements(main, target.root) else { throw mismatch }
            }
        }
        let wasFront = liveFrontmostPid() == t.pid
        var hit: AXUIElement?, scroll: (() -> ScrollProbe?)?
        if case let .scroll(point, dy, dx) = input {
            guard t.window.rect.contains(point) else { throw ServiceError("STALE_REF", "滚动坐标已超出目标窗口") }
            hit = hitElement(t.app, point)
            scroll = { ScrollProbe(hit: hit, root: t.root, point: point, dy: dy, dx: dx) }
        } else {
            try checkMain(t)
            // Establish the recipient before the observer is armed. A setup notification
            // must not confirm a subsequent key that the background app ignored.
            makeMainWindow(pid: t.pid, target: t.root)
        }
        return try runAction(q, t, pid: t.pid, birth: t.birth, app: t.app, session: session, el: hit, scrollProbe: scroll, wasFront: wasFront) { _ in
            let current = try DesktopTarget(["pid": Int(t.pid), "windowId": Int(t.window.id)])
            switch input {
            case let .scroll(point, dy, dx):
                guard sameFrame(t.window.rect, current.window.rect), current.window.rect.contains(point) else {
                    throw ServiceError("STALE_REF", "滚动坐标已超出原窗口")
                }
                if jsonBool(q["noCursor"]) != true {
                    overlayPing("move \(Int(point.x)) \(Int(point.y))")
                    overlayPing("scroll \(dy < 0 ? -1 : 1)")
                }
                try InputPoster.scroll(t.pid, point, dy: dy, dx: dx, window: current.window)
            default:
                try checkMain(current)
                if case let .type(text) = input { try InputPoster.type(text, pid: t.pid) }
                if case let .key(code, flags) = input { try InputPoster.key(code, flags: flags, pid: t.pid) }
            }
        }
    }

    private func rejectContainerAction(_ ref: Any?, _ snapshot: Snapshot?) throws {
        if let ref = ref as? String, snapshot?.containers.contains(where: { $0.ref == ref }) == true {
            throw ServiceError("INVALID_REQUEST", "容器 ref 仅用于 desktop_observe(rootRef) 下钻，不能直接操作或等待")
        }
    }

    private func actionSnapshot(_ q: JSON, _ session: String) -> Snapshot? {
        if let id = q["snapshotId"] as? String { return snapshots.last { $0.session == session && $0.id == id } }
        if q["index"] != nil { return snapshots.last { $0.session == session && $0.indexed } }
        guard let ref = q["ref"] as? String else { return nil }
        return snapshots.last { s in
            s.session == session && Int(s.pid) == q["pid"] as? Int &&
                (q["windowId"] == nil || Int(s.target.id) == q["windowId"] as? Int) && (s.entries.contains { $0.ref == ref } || s.containers.contains { $0.ref == ref })
        }
    }

    private func act(_ q: JSON, _ t: DesktopTarget, _ session: String, snapshot: Snapshot?) throws -> JSON {
        let action = q["action"] as? String ?? "press"
        let stale = ServiceError("STALE_REF", "目标已变化，请重新 desktop_observe")
        guard ["diff", "full", "none"].contains(q["observe"] as? String ?? "diff"),
              !(q["index"] != nil && q["ref"] != nil) else { throw ServiceError("INVALID_REQUEST", "检查 observe 和引用参数") }
        let snapshotId = q["snapshotId"] as? String
        if q["ref"] != nil || q["index"] != nil || snapshotId != nil {
            guard let s = snapshot, snapshotId == nil || snapshotId == s.id, s.birth == t.birth, s.pid == t.pid,
                  s.target.id == t.window.id else { throw stale }
            let e: Entry?
            if let raw = q["index"] {
                guard s.indexed, let index = jsonInt(raw), index > 0, index <= s.indexable else { throw stale }
                e = s.entries[index-1]
            }
            else { e = s.entries.first { $0.ref == q["ref"] as? String } }
            guard let e = e else { throw stale }
            guard !e.captionOnly else { throw ServiceError("INVALID_REQUEST", "只读文本只能观察或等待，不能操作") }
            guard q["global"] as? Bool != true else { throw ServiceError("INVALID_REQUEST", "global 仅适用于坐标点击") }
            if let el = e.el {
                AXUIElementSetMessagingTimeout(el, 1.5)
                guard let root = try? t.scopeRoot(s.scope), verifiedMember(el, of: root),
                      AXIdentity(el).signature == e.signature else { throw stale }
                guard attr(el, "AXEnabled") as? Bool != false else { throw ServiceError("DISABLED", "元素已禁用") }
                return try runAction(q, t, pid: t.pid, birth: t.birth, app: t.app, session: session,
                                     el: el, secret: e.secret, previous: s, branch: e.parent) { watcher in
                    guard verifiedMember(el, of: root), AXIdentity(el).signature == e.signature else { throw stale }
                    guard attr(el, "AXEnabled") as? Bool != false else { throw ServiceError("DISABLED", "元素已禁用") }
                    if e.role == "AXMenuItem" || e.role == "AXMenuBarItem" || s.scope == "menu" {
                        try guardMenuItem(el, app: t.app, pid: t.pid, allow: jsonBool(q["allowSystemShortcut"]) == true)
                    }
                    try self.perform(action, el, t, q, root: root, entry: e, watcher: watcher)
                }
            }
            guard action == "press", !e.secret, let old = e.rect, sameFrame(s.target.rect, t.window.rect),
                  let root = t.root else { throw stale }
            let oldCenter = CGPoint(x: old.midX, y: old.midY)
            return try runAction(q, t, pid: t.pid, birth: t.birth, app: t.app, session: session, el: hitElement(t.app, oldCenter), previous: s) { _ in
                let scan = WindowScan(root: root, target: t.window, menu: false, finder: false)
                guard scan.partial == nil, let image = try? windowPixels(pid: t.pid, target: t.window),
                      let rows = try? readOCR(image, t.window.rect, masks: scan.masks) else { throw stale }
                let matches = rows.filter { !$0.secret && $0.signature == e.signature && $0.rect.map { sameFrame($0, old) } == true }
                guard matches.count == 1, let r = matches[0].rect else { throw stale }
                let point = CGPoint(x: r.midX, y: r.midY)
                try self.click(point, t, q)
            }
        }
        guard action == "press", let x = q["x"] as? Double, let y = q["y"] as? Double,
              jsonBool(q["x"]) == nil, jsonBool(q["y"]) == nil else {
            throw ServiceError("INVALID_REQUEST", "选择 ref、index 或 x/y")
        }
        let point = CGPoint(x: x, y: y)
        return try runAction(q, t, pid: t.pid, birth: t.birth, app: t.app, session: session, el: hitElement(t.app, point)) { _ in
            try self.click(point, t, q)
        }
    }

    private func click(_ point: CGPoint, _ t: DesktopTarget, _ q: JSON, enabledRef: Bool = false) throws {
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
        if !enabledRef, let hit = hitElement(t.app, point), t.root.map({ hasAncestor(hit, $0) }) == true,
           attr(hit, "AXEnabled") as? Bool == false, let role = str(hit, "AXRole"),
           !["AXStaticText", "AXWindow", "AXApplication", "AXScrollArea", "AXWebArea", "AXLayoutArea"].contains(role) {
            var names: CFArray?
            _ = AXUIElementCopyActionNames(hit, &names)
            let actions = Set(names as? [String] ?? [])
            if INTERACTIVE.contains(role) || !actions.isDisjoint(with: ["AXPress", "AXConfirm", "AXShowMenu", "AXIncrement", "AXDecrement"]) {
                throw ServiceError("DISABLED", "坐标处控件已禁用")
            }
        }
        if q["noCursor"] as? Bool != true { overlayPing("move \(Int(point.x)) \(Int(point.y))"); overlayPing("click") }
        guard postClick(pid: t.pid, at: point, global: global, window: current) else { throw ServiceError("ACTION_FAILED", "点击投递失败") }
    }

    private func perform(_ action: String, _ el: AXUIElement, _ t: DesktopTarget, _ q: JSON, root: AXUIElement, entry: Entry, watcher: ChangeWatcher) throws {
        AXUIElementSetMessagingTimeout(el, 1.5)
        let verbs = ["press":"AXPress", "showMenu":"AXShowMenu", "increment":"AXIncrement", "decrement":"AXDecrement"]
        guard verbs[action] != nil || action == "focus" || action == "setValue" else { throw ServiceError("INVALID_REQUEST", "未知元素动作") }
        if action == "setValue", !(q["value"] is String) { throw ServiceError("INVALID_REQUEST", "填值需要 value") }
        var cap: CFArray?
        _ = AXUIElementCopyActionNames(el, &cap)
        if entry.role == "AXStaticText" {
            let available = verbs[action].map { (cap as? [String])?.contains($0) == true }
                ?? writable(el, action == "focus" ? "AXFocused" : "AXValue")
            guard available else { throw ServiceError("STALE_REF", "静态文本已不支持该动作，请重新观察") }
        }
        if (cap as? [String])?.contains("AXScrollToVisible") == true { AXUIElementPerformAction(el, "AXScrollToVisible" as CFString) }
        if action == "setValue" { try fill(el, t, q["value"] as! String, secret: entry.secret, watcher: watcher); return }
        let result: AXError
        if action == "focus" { result = AXUIElementSetAttributeValue(el, "AXFocused" as CFString, kCFBooleanTrue) }
        else { result = AXUIElementPerformAction(el, verbs[action]! as CFString) }
        if result == .actionUnsupported, action == "press", entry.role != "AXStaticText", q["axOnly"] as? Bool != true, let r = frame(el) {
            guard verifiedMember(el, of: root), AXIdentity(el).signature == entry.signature else { throw ServiceError("STALE_REF","控件已变化") }
            try click(CGPoint(x: r.midX, y: r.midY), t, q, enabledRef: attr(el, "AXEnabled") as? Bool == true); return
        }
        if result == .cannotComplete { watcher.actionTimedOut = true; return }
        guard result == .success else { throw ServiceError("ACTION_FAILED", "\(action) AXError \(result.rawValue)") }
        if q["noCursor"] as? Bool != true, let r = frame(el) { overlayPing("move \(Int(r.midX)) \(Int(r.midY))"); overlayPing("click") }
    }

    private func fill(_ el: AXUIElement, _ t: DesktopTarget, _ value: String, secret: Bool, watcher: ChangeWatcher) throws {
        let protected = secret || hasSensitiveContext(el)
        AXUIElementSetMessagingTimeout(el, 1.5)
        AXUIElementSetAttributeValue(el, "AXFocused" as CFString, kCFBooleanTrue)
        let write = writable(el, "AXValue") ? AXUIElementSetAttributeValue(el, "AXValue" as CFString, value as CFString) : .attributeUnsupported
        if write == .cannotComplete { watcher.actionTimedOut = true; return }
        let wrote = write == .success
        if protected {
            guard wrote else { throw ServiceError("VALUE_UNCONFIRMED", "无法确认安全填值") }
            let length = secureCharCount(el, subrole: str(el, "AXSubrole") ?? "", selection: selectedRange(el))
            if length?.count != value.utf16.count && length?.count != value.count { usleep(80_000) }
            return
        }
        if wrote { usleep(80_000) }
        // A controlled field can roll back a successful AX write. Never type unless
        // the original field still owns focus and its whole current value is selected.
        func unavailable(_ message: String) throws {
            if !wrote { throw ServiceError("VALUE_UNCONFIRMED", message) }
        }
        guard !hasSensitiveContext(el), let current = str(el, "AXValue") else { return try unavailable("无法确认原值") }
        if wrote && current == value { return }
        guard let win = t.root, hasAncestor(el, win),
              let focused = axElement(attr(t.app, "AXFocusedUIElement")), CFEqual(el, focused) else {
            return try unavailable("无法确认输入焦点")
        }
        AXUIElementSetMessagingTimeout(el, 1.5)
        var range = CFRange(location: 0, length: current.utf16.count)
        if !current.isEmpty {
            guard let selection = AXValueCreate(.cfRange, &range),
                  AXUIElementSetAttributeValue(el, "AXSelectedTextRange" as CFString, selection) == .success,
                  selectedRange(el) == NSRange(location: 0, length: range.length) else {
                return try unavailable("无法安全选中原值")
            }
        }
        guard let stillFocused = axElement(attr(t.app, "AXFocusedUIElement")), CFEqual(el, stillFocused),
              str(el, "AXValue") == current else { return try unavailable("输入目标已变化") }
        guard startTime(t.pid) == t.birth else { throw ServiceError("PROCESS_EXITED", "目标进程已退出") }
        if value.isEmpty {
            if !current.isEmpty { try InputPoster.key(51, flags: [], pid: t.pid) }
        } else { try InputPoster.type(value, pid: t.pid) }
    }

    private func runAction(_ q: JSON, _ t: DesktopTarget?, pid: pid_t, birth: String, app: AXUIElement,
                           session: String, el: AXUIElement? = nil, secret: Bool = false, previous: Snapshot? = nil,
                           branch: AXBranch? = nil, scrollProbe: (() -> ScrollProbe?)? = nil, wasFront initialFront: Bool? = nil,
                           post: (ChangeWatcher) throws -> Void) throws -> JSON {
        let mode = q["observe"] as? String ?? (q["op"] as? String == "input" ? "none" : "diff")
        let ms = max(0, min(1000, jsonInt(q["settleMs"]) ?? 300))
        var read: JSON = ["scope": previous?.scope ?? "window"]
        if let s = previous {
            read["query"] = s.query; read["limit"] = s.limit; read["maxChars"] = s.maxChars
            read["captions"] = s.captionMode.flag
        }
        let local = mode == "diff" ? branch ?? previous?.localRoot.map { AXBranch($0, parent: nil, path: "", inheritedSecret: previous?.inheritedSecret ?? false) } : nil
        var baseline: Snapshot?
        if mode != "none", let t = t {
            let result = try observe(read, t, session, explicit: false, branch: local, receiptBase: previous)
            baseline = snapshots.last { $0.id == result["snapshotId"] as? String }
        }
        AXUIElementSetMessagingTimeout(app, 0.15)
        let scroll = scrollProbe?()
        var before = Probe(pid: pid, app: app, el: el, secret: secret)
        let watcher = ChangeWatcher(pid, sources: [app, t?.root, el, before.focus?.el].compactMap { $0 })
        var removeNotifications = true
        defer { watcher.close(removeNotifications: removeNotifications) }
        watcher.prepare()
        try checkDesktopAccess()
        guard startTime(pid) == birth else { throw ServiceError("PROCESS_EXITED", "目标进程已退出") }
        let wasFront = initialFront ?? (liveFrontmostPid() == pid)
        try post(watcher)
        let clock = { ProcessInfo.processInfo.systemUptime }
        let settleStart = clock()
        let settleDeadline = settleStart + Double(ms) / 1000
        watcher.settle(ms)
        let window = t?.window.id
        var result: JSON = [:], readText: [String] = [], hasDiff = false
        if let window = window { result["windowId"] = window }

        func finish(_ checked: Verification, isFront: Bool) -> JSON {
            var verification = checked
            if watcher.actionTimedOut, verification.reason != nil || verification.evidence.isEmpty {
                verification.reason = "synthetic_input"
                verification.hint = "应用响应超时，动作可能已执行，请先观察确认切勿重复"
            }
            let delivery = isFront ? "foreground" : "background", activated = !wasFront && isFront
            result["verification"] = verification.json; result["delivery"] = delivery; result["activated"] = activated
            result["settledMs"] = max(0, Int(((clock() - settleStart) * 1000).rounded()))
            let verdict = verification.reason.map { "⚠ unverified(\($0))" } ?? "✓ verified(\(verification.evidence.joined(separator: ",")))"
            var lines = ["已执行 \(verdict) · \(delivery)" + (activated ? " (activated)" : "")]
            if let hint = verification.hint { lines.append("提示：" + hint) }
            if q["op"] as? String != "input" { lines += readText }
            result["text"] = lines.joined(separator: "\n")
            return result
        }

        func interruptedReadback() throws -> JSON? {
            let nowBirth = startTime(pid)
            guard nowBirth == nil || nowBirth == birth else {
                removeNotifications = false
                throw ServiceError("PROCESS_EXITED", "目标进程已变化")
            }
            do { try checkDesktopAccess() } catch {
                removeNotifications = false
                result["readError"] = (error as? ServiceError)?.code ?? "READ_FAILED"
                readText.append("回读不可用：\(error)")
            }
            if nowBirth == nil {
                removeNotifications = false
                let changes = before.windows.keys.sorted().map { "[-] windowId=\($0)" }
                result["windowChanges"] = changes
                readText += changes
                let textAction = q["kind"] as? String == "type" || q["action"] as? String == "setValue"
                return finish(Verification(evidence: ["window"], reason: textAction ? "synthetic_input" : nil), isFront: false)
            }
            if !removeNotifications {
                return finish(Verification(reason: "synthetic_input"), isFront: wasFront)
            }
            return nil
        }

        if let receipt = try interruptedReadback() { return receipt }
        let isFront = liveFrontmostPid() == pid
        if let item = watcher.menuTarget { before.target = item }
        let after = Probe(pid: pid, app: app, el: before.target?.el, secret: secret || before.target?.secret == true)
        var typedTarget: ElementProbe?
        if q["kind"] as? String == "type", let old = before.focus, textInputRoles.contains(old.role) {
            typedTarget = equalElements(old.el, after.focus?.el) ? after.focus : ElementProbe(old.el, inherited: old.secret)
            let text = q["text"] as? String ?? ""
            while !old.secret, typedTarget?.secret == false, let prior = old.value, let actual = typedTarget?.value,
                  !typedValueMatches(old: prior, current: actual, text: text),
                  clock() < settleDeadline, CancelSignal.requested == 0 {
                CFRunLoopRunInMode(.defaultMode, min(0.015, max(0, settleDeadline - clock())), false)
                if let receipt = try interruptedReadback() { return receipt }
                typedTarget = ElementProbe(old.el, inherited: old.secret)
            }
        }
        let scrollAfter = scroll?.after
        if mode != "none" {
            do {
                var request: JSON = ["pid": Int(pid)]
                if let id = window { request["windowId"] = Int(id) }
                let refreshed = try DesktopTarget(request)
                guard refreshed.birth == birth else { throw ServiceError("STALE_REF", "进程已退出") }
                if mode == "diff" { read["since"] = baseline?.id }
                result = try observe(read, refreshed, session, explicit: false, branch: local, receiptBase: baseline)
                hasDiff = result.removeValue(forKey: "controlDiff") as? Bool == true
                if let text = result["text"] as? String { readText.append(text) }
            } catch {
                result["readError"] = (error as? ServiceError)?.code ?? "READ_FAILED"
                readText.append("回读不可用：\(error)")
            }
            let old = before.windows, new = after.windows
            var changes = new.keys.sorted().compactMap { id -> String? in
                guard old[id] != new[id] else { return nil }
                return (old[id] == nil ? "[+] " : "[~] ") + "windowId=\(id) \(after.titles[id] ?? "")"
            }
            changes += old.keys.filter { new[$0] == nil }.sorted().map { "[-] windowId=\($0)" }
            result["windowChanges"] = changes
            readText.append(changes.isEmpty ? "窗口没变化" : changes.joined(separator: "\n"))
        }
        let partial = result["partial"] as? Bool == true || baseline?.reason != nil
        if let receipt = try interruptedReadback() { return receipt }
        let (verification, scrollReceipt) = verify(q, before, after, typedTarget: typedTarget, event: watcher.evidence,
                                                  observing: watcher.available, hasDiff: hasDiff, partial: partial,
                                                  root: t?.root, isFront: isFront, scroll: scroll, scrollAfter: scrollAfter)
        result["scroll"] = scrollReceipt
        return finish(verification, isFront: isFront)
    }

    private func verify(_ q: JSON, _ before: Probe, _ after: Probe, typedTarget: ElementProbe?, event: Bool, observing: Bool, hasDiff: Bool, partial: Bool,
                        root: AXUIElement?, isFront: Bool, scroll: ScrollProbe?, scrollAfter: Double?) -> (Verification, JSON?) {
        var scrollReceipt: JSON?
        let op = q["op"] as? String
        let kind = op == "input" ? q["kind"] as? String ?? "" : (op == "menu" ? "menu" : q["action"] as? String ?? "press")
        var verification = Verification()
        if hasDiff { verification.evidence.append("ax_diff") }
        if event { verification.evidence.append("ax_event") }
        let sameFocus = before.focus != nil && equalElements(before.focus?.el, after.focus?.el)
        let focusChanged = before.focusKnown && after.focusKnown && !equalElements(before.focus?.el, after.focus?.el)
        let elementChanged = before.target.flatMap { old in after.target.map { $0.changed(from: old) } } == true
        let focusValueChanged = sameFocus && (changedReading(before.focus?.value, after.focus?.value) ||
            changedReading(before.focus?.chars, after.focus?.chars))
        let selectionChanged = sameFocus && changedReading(before.focus?.selection, after.focus?.selection)
        if elementChanged || (kind == "key" && (focusValueChanged || selectionChanged)) { verification.evidence.append("element_state") }
        if focusChanged { verification.evidence.append("focus") }
        if before.windows != after.windows { verification.evidence.append("window") }
        if before.pasteboard != after.pasteboard { verification.evidence.append("pasteboard") }

        switch kind {
        case "setValue":
            let expected = q["value"] as? String ?? ""
            if before.target?.secret == true || after.target?.secret == true {
                if let chars = after.target?.chars {
                    if chars == expected.utf16.count || chars == expected.count { verification.valueMatch() }
                    else if after.target?.charsExact == true || chars > max(expected.utf16.count, expected.count) {
                        verification.mismatch(nil, secure: true)
                    } else { verification.reason = "synthetic_input" }
                } else { verification.reason = "synthetic_input" }
            } else if let actual = after.target?.value {
                if actual == expected { verification.valueMatch() }
                else { verification.mismatch(actual, secure: false) }
            } else { verification.reason = "synthetic_input" }
        case "type":
            let text = q["text"] as? String ?? ""
            if let old = before.focus, textInputRoles.contains(old.role) {
                // Read the original recipient even when typing moved focus to a different field.
                let current = typedTarget
                if old.secret || current?.secret == true {
                    if let a = old.chars, let b = current?.chars {
                        let retained = a - (old.selection?.length ?? 0)
                        let bothExact = old.charsExact && current?.charsExact == true
                        let exactMatch = b - text.utf16.count == retained || b - text.count == retained ||
                            b - text.unicodeScalars.count == retained || (text.isEmpty && a == b)
                        // Subtract the inserted length to compare without overflowing AX counts.
                        if exactMatch || (!bothExact && !text.isEmpty && b > a) { verification.valueMatch() }
                        else if bothExact && (b != a || event) {
                            verification.mismatch(nil, secure: true)
                        } else { verification.reason = event ? "synthetic_input" : "suspected_noop" }
                    } else { verification.reason = "synthetic_input" }
                } else if let a = old.value, let b = current?.value {
                    if typedValueMatches(old: a, current: b, text: text) { verification.valueMatch() }
                    else if b != a || event { verification.mismatch(b, secure: false, typed: true) }
                    else { verification.reason = "suspected_noop" }
                } else if !event && !focusChanged && before.windows == after.windows && before.pasteboard == after.pasteboard {
                    verification.reason = "synthetic_input"
                }
            } else if !event && !focusChanged && before.windows == after.windows && before.pasteboard == after.pasteboard {
                verification.reason = "synthetic_input"
            }
        case "key":
            if !focusChanged && !focusValueChanged && !selectionChanged && before.windows == after.windows &&
                before.pasteboard == after.pasteboard && !event {
                verification.reason = "suspected_noop"
                if !isFront, (q["flags"] as? [String])?.contains("cmd") == true {
                    verification.hint = "后台应用通常不响应带 cmd 的系统快捷键，建议改用 desktop_menu"
                }
            }
        case "scroll":
            if let p = scroll, let end = scrollAfter {
                let isBar = p.source == "scrollbar"
                let delta = (end - p.before) * (isBar ? 1 : -1)
                let edge = isBar ? (end <= 0.005 ? "start" : (end >= 0.995 ? "end" : nil)) : nil
                var reading: JSON = ["axis": p.axis, "before": p.before, "after": end, "source": p.source]
                let outward = isBar && ((p.sign < 0 && p.before <= 0.01) || (p.sign > 0 && p.before >= 0.99))
                let bounce = outward && abs(delta) <= 0.01 && (delta * Double(p.sign) <= 0 || abs(delta) < 0.001)
                reading["atEdge"] = bounce ? (p.sign < 0 ? "start" : "end") : edge
                scrollReceipt = reading
                if bounce { verification.reason = "scroll_no_movement" }
                else if abs(delta) >= (isBar ? 0.001 : 1.0), p.sign != 0 {
                    if delta * Double(p.sign) > 0 { verification.evidence.insert("scroll_position", at: 0) }
                    else { verification.reason = "scroll_direction_mismatch"; verification.hint = "滚动方向与预期相反" }
                } else {
                    verification.reason = (p.sign > 0 && edge == "end") || (p.sign < 0 && edge == "start") ? "scroll_no_movement" : "suspected_noop"
                }
            } else if !event { verification.reason = "synthetic_input" }
        default:
            if verification.evidence.isEmpty {
                if !observing { verification.reason = "synthetic_input" }
                else if partial { verification.reason = "read_partial" }
                else {
                    verification.reason = "suspected_noop"
                    var hint = ["请确认目标控件和当前窗口"]
                    if let r = [after.target?.rect, before.target?.rect].compactMap({ $0 }).first(where: { !$0.isEmpty }) {
                        hint.append("控件中心 @(\(Int(r.midX)), \(Int(r.midY)))")
                    }
                    if let root = root, (attr(root, "AXSheets") as? [AXUIElement])?.isEmpty == false {
                        hint.append("窗口当前有表单/对话框（AXSheet）遮挡")
                    }
                    verification.hint = hint.joined(separator: "，")
                }
            }
        }
        return (verification, scrollReceipt)
    }

    private func menu(_ q: JSON, _ app: AXUIElement, pid: pid_t, window: AXUIElement?, watcher: ChangeWatcher) throws {
        let parts = (q["path"] as? [String]) ?? (q["path"] as? String)?.components(separatedBy: ">") ?? []
        func normalized(_ s: String) -> String { s.replacingOccurrences(of: "…", with: "...").components(separatedBy: .whitespacesAndNewlines).joined().lowercased() }
        guard let first = parts.first.map(normalized), parts.count >= 2, parts.count <= 12, parts.allSatisfy({ !normalized($0).isEmpty })
        else { throw ServiceError("MENU_UNAVAILABLE","需要完整菜单路径") }
        let guarded = jsonBool(q["allowSystemShortcut"]) != true
        let blocked = ServiceError("SYSTEM_SHORTCUT_BLOCKED", "默认拦截 Apple 菜单，如需执行请显式传入 allowSystemShortcut=true")
        AXUIElementSetMessagingTimeout(app, 1.5)
        if guarded && ["apple","\u{f8ff}"].contains(first) { throw blocked }
        guard var current = axElement(attr(app, "AXMenuBar")) else { throw ServiceError("MENU_UNAVAILABLE", "无法读取应用菜单栏") }
        if guarded, let apple = children(current).first, normalized(str(apple, "AXTitle") ?? "") == first { throw blocked }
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
            guard found.count == 1, attr(found[0], "AXEnabled") as? Bool != false else { throw ServiceError("MENU_UNAVAILABLE","菜单项不存在、重名或不可用") }
            current = found[0]
        }
        watcher.armMenuItem(current)
        try guardMenuItem(current, app: app, pid: pid, allow: !guarded)
        AXUIElementSetMessagingTimeout(current, 3.0)
        let result = AXUIElementPerformAction(current, "AXPress" as CFString)
        if result == .cannotComplete { watcher.actionTimedOut = true; opened.removeAll(); return }
        guard result == .success else { throw ServiceError("ACTION_FAILED","菜单项未执行") }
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
            guard value.range(of: #"\Ar[0-9]+\z"#, options: .regularExpression) != nil,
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
        try rejectContainerAction(q["ref"], snapshot)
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
        var incompleteReason: String?, hadCompleteScan = false
        func timeout() -> ServiceError {
            ServiceError(incompleteReason != nil && !hadCompleteScan ? "AX_INCOMPLETE" : "WAIT_TIMEOUT", brief)
        }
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
                let scan = WindowScan(root: target.root, target: target.window, menu: false, finder: false, captionMode: .all,
                                      until: scanDeadline)
                let hit = scan.entries.first { e in
                    guard !e.secret else { return false }
                    if scan.partial != nil && (textInputRoles.contains(e.role) || e.role == "AXStaticText") { return false }
                    let fields = [e.name, e.role, e.safeValue ?? ""]
                    guard fields.contains(where: { $0.localizedCaseInsensitiveContains(needle) }), let el = e.el else { return false }
                    return !hasSensitiveContext(el)
                }
                brief += "，已扫描 \(scan.entries.count) 个 AX 条目"
                guard (hit != nil) != gone, !gone || scan.partial == nil else { return nil }
                matched = w; note = gone ? "文字已消失" : "已找到 \(hit!.role) «\(hit!.name)»"
            case .state(let ref, let state):
                if state["value"] != nil, snapshot?.entries.contains(where: { $0.ref == ref && !$0.captionOnly && $0.secret }) == true {
                    throw ServiceError("SENSITIVE_VALUE", "敏感元素不支持等待 value")
                }
                guard let s = snapshot, s.birth == birth, s.pid == pid, let w = scoped.first, s.target.id == w.target.id,
                      let e = s.entries.first(where: { $0.ref == ref }), let el = e.el,
                      let target = try? DesktopTarget(["pid": n, "windowId": Int(w.target.id)]),
                      let root = try? target.scopeRoot(s.scope), verifiedMember(el, of: root) else {
                    guard gone else { throw ServiceError("STALE_REF","目标已变化，请重新观察") }
                    matched = scoped.first
                    note = "引用已消失"
                    break
                }
                watched = el
                let values = AXValues(), identity = AXIdentity(el, values: values)
                if state["value"] != nil {
                    let denied = ServiceError("SENSITIVE_VALUE", "敏感元素不支持等待 value")
                    if e.captionOnly {
                        // Labels can move or become sensitive after observe, including for gone=true.
                        let scan = WindowScan(root: target.root, target: target.window, menu: false, finder: false,
                                              captionMode: .all, until: scanDeadline, values: values)
                        if let reason = scan.partial {
                            incompleteReason = reason
                            brief += "，无法确认只读文本安全性（\(reason)）"
                            return nil
                        }
                        hadCompleteScan = true
                        guard let current = scan.entries.first(where: { equalElements($0.el, el) }) else {
                            guard gone else { return nil }
                            matched = w; note = "引用已消失"
                            break
                        }
                        if current.secret || (s.captionMode == .auto && scan.blocksCaption(current.rect)) { throw denied }
                    }
                    guard !identity.sensitiveValue, !hasSensitiveContext(el, values: values) else { throw denied }
                }
                guard identity.signature == e.signature else {
                    guard gone else { throw ServiceError("STALE_REF","目标已变化，请重新观察") }
                    matched = scoped.first
                    note = "引用已消失"
                    break
                }
                let keys = ["checked":"AXValue","enabled":"AXEnabled","focused":"AXFocused","expanded":"AXExpanded",
                            "selected":"AXSelected","value":"AXValue"]
                var equal = true
                for (key, expected) in state {
                    let attribute = keys[key]!
                    guard let actual = attribute == "AXValue" ? values.read(el).1 : attr(el, attribute) else { return nil }
                    if key == "checked", !["AXCheckBox","AXRadioButton","AXSwitch"].contains(e.role) { return nil }
                    if key != "value", let flag = actual as? NSNumber { equal = equal && flag.boolValue == jsonBool(expected) }
                    else if let a = actual as? String, let b = expected as? String { equal = equal && stripBidi(a) == stripBidi(b) }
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
        guard deadline > start else { throw timeout() }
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
        throw timeout()
    }
}
