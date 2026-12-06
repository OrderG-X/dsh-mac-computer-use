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
    var probe = NSButton(title: "Fixture probe", target: nil, action: nil)
    let delayed = NSTextField(labelWithString: "Late caption")
    let toggle = NSButton(checkboxWithTitle: "Fixture toggle", target: nil, action: nil)
    let popup = NSWindow(contentRect: NSRect(x: 550,y: 170,width: 220,height: 100), styleMask: [.titled], backing: .buffered, defer: false)
    let privacy = NSWindow(contentRect:NSRect(x:100,y:120,width:540,height:300),styleMask:[.titled],backing:.buffered,defer:false)
    let modalGroup = NSView(frame:NSRect(x:20,y:15,width:180,height:40))
    func configurePrivacy() {
        privacy.title = "Fixture form"
        func group(_ name: String, _ y: Int) -> NSView {
            let group = NSView(frame:NSRect(x:8,y:y,width:500,height:40))
            group.setAccessibilityElement(true)
            group.setAccessibilityRole(.group)
            group.setAccessibilityLabel(name)
            privacy.contentView!.addSubview(group)
            return group
        }
        for (row, names) in [["第 1 位","Digit 2","Code 3","PIN 4"],
                             ["North","East","South","West"]].enumerated() {
            let parent = group("Row \(row)",220-row*60)
            for (i,name) in names.enumerated() {
                let field = NSTextField(frame:NSRect(x:i*44,y:4,width:38,height:28))
                field.setAccessibilityLabel(name)
                field.stringValue = ["ξ","ζ","λ","ψ"][i]
                if row == 1 {
                    let wrapper = NSView(frame:field.frame)
                    wrapper.setAccessibilityElement(true)
                    wrapper.setAccessibilityRole(.group)
                    field.frame = wrapper.bounds
                    wrapper.addSubview(field)
                    wrapper.setAccessibilityChildren(NSAccessibility.unignoredChildren(from: [field]))
                    parent.addSubview(wrapper)
                } else { parent.addSubview(field) }
            }
        }
        let captions = group("Caption row",85)
        for (i,text) in ["验证码","Pineapple-521"].enumerated() {
            let label = NSTextField(labelWithString:text)
            label.frame = NSRect(x:i*125,y:5,width:120,height:24)
            captions.addSubview(label)
        }
        let controls = group("Actions",32)
        let button = NSButton(title:"Attach dialog",target:self,action:#selector(showModalGroup))
        button.frame = NSRect(x:4,y:3,width:130,height:30)
        controls.addSubview(button)
        modalGroup.setAccessibilityElement(true)
        modalGroup.setAccessibilityRole(.group)
        modalGroup.setAccessibilitySubrole(.dialog)
        let label = NSTextField(labelWithString:"Public caption")
        label.frame = NSRect(x:152,y:3,width:130,height:25)
        controls.addSubview(label)
        for section in privacy.contentView!.subviews {
            section.setAccessibilityChildren(NSAccessibility.unignoredChildren(from: section.subviews))
        }
    }
    @objc func showModalGroup() { privacy.contentView!.addSubview(modalGroup) }
    func applicationDidFinishLaunching(_ note: Notification) {
        configurePrivacy()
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

        probe.setAccessibilityIdentifier("scan-probe")
        probe.frame = NSRect(x: 340, y: 235, width: 180, height: 32)
        window.contentView?.addSubview(probe)

        toggle.frame = NSRect(x: 345, y: 180, width: 165, height: 32)
        window.contentView?.addSubview(toggle)
        let opener = NSButton(title: "Open fixture dialog", target: self, action: #selector(openPopup))
        opener.frame = NSRect(x: 330,y: 10,width: 190,height: 32)
        window.contentView?.addSubview(opener)
        popup.title = "Fixture dialog"
        popup.animationBehavior = .none
        delayed.frame = NSRect(x: 15,y: 205,width: 180,height: 24)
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
        menu.addItem(withTitle:"Open fixture",action:#selector(openPopup),keyEquivalent:"").target = self
        NSApp.mainMenu = bar
        window.orderBack(nil); canvas.orderBack(nil)
        emit("ready \(window.windowNumber) \(canvas.windowNumber)")
        // A closed pipe also cleans up the fixture when the test runner exits.
        FileHandle.standardInput.readabilityHandler = { h in
            let data = h.availableData
            DispatchQueue.main.async {
                if data.isEmpty { NSApp.terminate(nil); return }
                switch String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) {
                case let command where command.hasPrefix("later-"):
                    self.emit("scheduled")
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) {
                        switch command {
                        case "later-show": self.window.contentView?.addSubview(self.delayed)
                        case "later-hide": self.delayed.removeFromSuperview()
                        case "later-toggle":
                            self.toggle.state = .on
                            NSAccessibility.post(element: self.toggle, notification: .valueChanged)
                        case "later-title":
                            self.window.title = "Renamed fixture"
                            NSAccessibility.post(element: self.window, notification: .titleChanged)
                        case "later-popup": self.openPopup()
                        default: break
                        }
                    }
                case "privacy":
                    self.privacy.orderBack(nil)
                    self.emit("form \(self.privacy.windowNumber)")
                case "use-sheet":
                    self.modalGroup.removeFromSuperview()
                    self.modalGroup.setAccessibilitySubrole(nil)
                    self.modalGroup.setAccessibilityRole(.sheet)
                    self.emit("sheet ready")
                case "hide-form":
                    self.modalGroup.removeFromSuperview()
                    self.privacy.orderOut(nil)
                    self.emit("form hidden")
                case "main":
                    self.window.makeMain()
                    self.emit("main")
                case "replace-probe":
                    let twin = NSButton(title: self.probe.title, target: nil, action: nil)
                    twin.setAccessibilityIdentifier("scan-probe")
                    twin.frame = self.probe.frame
                    self.probe.removeFromSuperview()
                    self.window.contentView?.addSubview(twin)
                    self.probe = twin
                    self.emit("replaced")
                case "dismiss":
                    self.popup.orderOut(nil)
                    self.emit("dismissed")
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
    @objc func openPopup() { popup.orderBack(nil) }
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
