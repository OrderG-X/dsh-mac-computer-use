// Isolated native fixture for the opt-in interactive tests. It never activates the app.
import AppKit

final class Harness: NSObject, NSApplicationDelegate {
    let window = NSWindow(contentRect: NSRect(x: 40, y: 90, width: 560, height: 300),
                          styleMask: [.titled], backing: .buffered, defer: false)
    let canvas = NSWindow(contentRect: NSRect(x: 620, y: 100, width: 310, height: 135),
                          styleMask: [.borderless], backing: .buffered, defer: false)
    let button = NSButton(title: "Fixture trigger", target: nil, action: nil)
    let input = NSTextField(), secret = NSSecureTextField(), apiToken = NSTextField()
    var replacement: NSButton?
    func applicationDidFinishLaunching(_ note: Notification) {
        window.animationBehavior = .none
        canvas.animationBehavior = .none
        window.title = "DSH AX fixture"
        input.placeholderString = "Fixture field"
        input.setAccessibilityLabel("Fixture field")
        secret.setAccessibilityLabel("Password")
        secret.stringValue = "must-never-appear"
        for (i, view) in [button, input, secret].enumerated() {
            view.frame = NSRect(x: 20, y: 150-i*48, width: 180, height: 32)
            window.contentView?.addSubview(view)
        }
        apiToken.setAccessibilityIdentifier("apiToken")
        apiToken.stringValue = "plaintext-token-fixture"
        apiToken.frame = NSRect(x: 210, y: 60, width: 160, height: 32)
        window.contentView?.addSubview(apiToken)
        for _ in 0..<2 {
            let twin = NSButton(title: "Coincident", target: nil, action: nil)
            twin.frame = NSRect(x: 205, y: 145, width: 145, height: 32)
            window.contentView?.addSubview(twin)
        }
        let nearby = NSTextField(labelWithString: "PIN")
        nearby.frame = NSRect(x: 10, y: 250, width: 100, height: 25)
        window.contentView?.addSubview(nearby)
        let unnamed = NSTextField(frame: NSRect(x: 115, y: 250, width: 200, height: 25))
        unnamed.stringValue = "Blueberry479"
        window.contentView?.addSubview(unnamed)

        let inset = NSButton(title: "", target: self, action: #selector(insetPress))
        inset.isBordered = false
        inset.frame = NSRect(x: 430, y: 120, width: 60, height: 36)
        window.contentView?.addSubview(inset)
        let caption = NSTextField(labelWithString: "Inset")
        caption.frame = inset.frame.insetBy(dx: 10, dy: 9)
        window.contentView?.addSubview(caption)

        let probe = NSButton(title: "Fixture probe", target: nil, action: nil)
        probe.setAccessibilityIdentifier("scan-probe")
        probe.frame = NSRect(x: 340, y: 235, width: 180, height: 32)
        window.contentView?.addSubview(probe)

        button.target = self; button.action = #selector(change)
        canvas.title = "DSH OCR fixture"
        canvas.contentView = Canvas()
        for i in 0..<4 {
            let group = NSView(frame: NSRect(x: 4+i*15, y: 2, width: 12, height: 10))
            group.setAccessibilityElement(true)
            group.setAccessibilityRole(.group)
            group.setAccessibilityLabel("Passive group " + String(i))
            canvas.contentView?.addSubview(group)
        }
        let bar = NSMenu(), top = NSMenuItem(title: "Fixture", action: nil, keyEquivalent: "")
        bar.addItem(top)
        let menu = NSMenu(title: "Fixture")
        let item = menu.addItem(withTitle: "Mark…", action: #selector(menuAction), keyEquivalent: "")
        item.target = self; top.submenu = menu
        NSApp.mainMenu = bar
        window.orderBack(nil); canvas.orderBack(nil)
        emit("ready \(window.windowNumber) \(canvas.windowNumber)")
        // A closed pipe also cleans up the fixture when the test runner exits.
        FileHandle.standardInput.readabilityHandler = { h in
            let data = h.availableData
            DispatchQueue.main.async {
                if data.isEmpty { NSApp.terminate(nil); return }
                switch String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) {
                case "rename":
                    (self.canvas.contentView as? Canvas)?.title = "Maple Fixture"
                    self.canvas.contentView?.display()
                    self.canvas.displayIfNeeded()
                    self.emit("renamed")
                case "hide":
                    self.canvas.orderOut(nil)
                    self.window.orderOut(nil)
                    self.emit("hidden")
                default: break
                }
            }
        }
    }
    func emit(_ s: String) { FileHandle.standardOutput.write(Data((s + "\n").utf8)) }
    @objc func menuAction() { window.orderBack(nil); emit("menu") }
    @objc func insetPress() { emit("inset-press") }
    @objc func change() {
        emit("press")
        let next = NSButton(title: "Replacement", target: nil, action: nil)
        next.frame = button.frame
        button.removeFromSuperview()
        window.contentView?.addSubview(next)
        replacement = next
    }
}

final class Canvas: NSView {
    var title = "Orchid Fixture"
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { FileHandle.standardOutput.write(Data("ocr-click\n".utf8)) }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill(); bounds.fill()
        ("API_KEY: Skyberry182" as NSString).draw(at: NSPoint(x: 18, y: 10), withAttributes: [
            .font: NSFont.systemFont(ofSize: 16), .foregroundColor: NSColor.black])
        (title as NSString).draw(at: NSPoint(x: 18, y: 78), withAttributes: [
            .font: NSFont.systemFont(ofSize: 24), .foregroundColor: NSColor.black])
    }
}
let app = NSApplication.shared
let harness = Harness()
app.setActivationPolicy(.accessory)
app.delegate = harness
app.run()
