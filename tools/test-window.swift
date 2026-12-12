// Isolated native fixture for the opt-in interactive tests. It never activates the app.
import AppKit

func emit(_ line: String) {
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

func readCommands(_ handle: @escaping (String) -> Void) {
    var pending = ""
    FileHandle.standardInput.readabilityHandler = { file in
        let data = file.availableData
        if data.isEmpty { file.readabilityHandler = nil }
        DispatchQueue.main.async {
            if data.isEmpty { NSApp.terminate(nil); return }
            pending += String(decoding: data, as: UTF8.self)
            while let end = pending.firstIndex(of: "\n") {
                let command = String(pending[..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
                pending.removeSubrange(...end)
                handle(command)
            }
        }
    }
}

func addGroup(_ name: String, frame: NSRect, to parent: NSView) -> NSView {
    let group = NSView(frame: frame)
    group.setAccessibilityElement(true)
    group.setAccessibilityRole(.group)
    group.setAccessibilityLabel(name)
    parent.addSubview(group)
    return group
}

final class LockedFixtureField: NSTextField {
    override func setAccessibilityValue(_ accessibilityValue: Any?) {
        super.setAccessibilityValue(accessibilityValue)
        super.setAccessibilityValue("Locked")
    }
}

final class ScrollDocument: NSView {
    override var isFlipped: Bool { true }
}

final class ReverseFixtureScrollView: NSScrollView {
    override func scrollWheel(with event: NSEvent) {
        let clip = contentView
        let distance = event.scrollingDeltaY * (event.hasPreciseScrollingDeltas ? 1 : verticalLineScroll)
        let origin = NSPoint(x: clip.bounds.minX, y: clip.bounds.minY + distance)
        clip.scroll(to: clip.constrainBoundsRect(NSRect(origin: origin, size: clip.bounds.size)).origin)
        reflectScrolledClipView(clip)
    }
}

final class VerificationFixture: NSObject, NSTextFieldDelegate {
    let window = NSWindow(contentRect: NSRect(x: 40, y: 90, width: 560, height: 380),
                          styleMask: [.titled], backing: .buffered, defer: false)
    private let tally = NSTextField(labelWithString: "Counter tally 0")
    private let secure = NSSecureTextField()
    private var count = 0
    var secureLength: Int { (secure.currentEditor()?.string ?? secure.stringValue).utf16.count }

    override init() {
        super.init()
        window.title = "Fixture verification"
        window.animationBehavior = .none
        let content = window.contentView!
        let controls = addGroup("Group A", frame: NSRect(x: 16, y: 315, width: 335, height: 42), to: content)
        let counter = NSButton(title: "Counter", target: self, action: #selector(increment))
        let disabled = NSButton(title: "Disabled button", target: nil, action: nil)
        disabled.isEnabled = false
        counter.frame = NSRect(x: 0, y: 4, width: 110, height: 32)
        disabled.frame = NSRect(x: 125, y: 4, width: 160, height: 32)
        controls.addSubview(counter)
        controls.addSubview(disabled)
        counter.setAccessibilityParent(controls)
        disabled.setAccessibilityParent(controls)
        controls.setAccessibilityChildren(NSAccessibility.unignoredChildren(from: controls.subviews))
        let results = addGroup("Group B", frame: NSRect(x: 365, y: 315, width: 175, height: 42), to: content)
        tally.frame = NSRect(x: 0, y: 8, width: 160, height: 24)
        tally.setAccessibilityLabel("Counter tally")
        results.addSubview(tally)
        tally.setAccessibilityParent(results)
        results.setAccessibilityChildren(NSAccessibility.unignoredChildren(from: results.subviews))

        let locked = LockedFixtureField(), digits = NSTextField()
        locked.stringValue = "Locked"
        digits.delegate = self
        secure.stringValue = "NativeSecureInitial"
        for (index, (field, title)) in [(locked as NSTextField, "Locked field"),
                                      (digits, "Digits only"), (secure, "Protected value")].enumerated() {
            let x = 16 + index * 180
            let caption = NSTextField(labelWithString: title)
            caption.frame = NSRect(x: x, y: 279, width: 155, height: 20)
            content.addSubview(caption)
            field.setAccessibilityLabel(title)
            field.frame = NSRect(x: x, y: 249, width: 155, height: 28)
            content.addSubview(field)
        }

        for (index, scroll) in [NSScrollView(), ReverseFixtureScrollView()].enumerated() {
            let x = 16 + index * 267
            let title = index == 0 ? "Normal scroll" : "Reverse scroll"
            let label = NSTextField(labelWithString: title)
            label.frame = NSRect(x: x, y: 212, width: 220, height: 23)
            content.addSubview(label)
            scroll.frame = NSRect(x: x, y: 20, width: 245, height: 185)
            scroll.setAccessibilityLabel(title)
            scroll.hasVerticalScroller = true
            scroll.scrollerStyle = .legacy
            scroll.autohidesScrollers = false
            scroll.verticalLineScroll = 12
            let document = ScrollDocument(frame: NSRect(x: 0, y: 0, width: 215, height: 1560))
            for row in 0..<50 {
                let line = NSTextField(labelWithString: "Scroll row \(row)")
                line.frame = NSRect(x: 10, y: 12 + row * 30, width: 140, height: 20)
                document.addSubview(line)
            }
            scroll.documentView = document
            content.addSubview(scroll)
            scroll.contentView.scroll(to: NSPoint(x: 0, y: index == 0 ? 0 : 680))
            scroll.reflectScrolledClipView(scroll.contentView)
        }
    }

    @objc private func increment() {
        count += 1
        tally.stringValue = "Counter tally \(count)"
        NSAccessibility.post(element: tally, notification: .valueChanged)
    }

    func controlTextDidChange(_ notification: Notification) {
        guard let field = notification.object as? NSTextField, let editor = field.currentEditor() else { return }
        let filtered = editor.string.filter { $0.isASCII && $0.isNumber }
        guard filtered != editor.string else { return }
        editor.string = filtered
        editor.selectedRange = NSRange(location: filtered.utf16.count, length: 0)
    }
}

// A changing AX reading without notifications isolates ax_diff from ax_event.
final class CountdownLabel: NSTextField {
    private let start = ProcessInfo.processInfo.systemUptime
    override func accessibilityValue() -> String? {
        let elapsed = Int((ProcessInfo.processInfo.systemUptime - start) * 100)
        return "Countdown \(max(0, 60000 - elapsed))"
    }
}

final class CalculatorFixture: NSObject {
    let window = NSWindow(contentRect: NSRect(x: 40, y: 90, width: 540, height: 500),
                          styleMask: [.titled], backing: .buffered, defer: false)
    let display = NSTextField(labelWithString: "\u{200E}4,736")

    override init() {
        super.init()
        window.title = "Fixture calculator"
        window.animationBehavior = .none
        let content = window.contentView!
        for (i, field) in [NSTextField(labelWithString: "\u{200E}128\u{200E}×\u{200E}37"), display].enumerated() {
            let scroll = NSScrollView(frame: NSRect(x: 18, y: 440 - i*48, width: 250, height: 40))
            let document = NSView(frame: scroll.bounds)
            field.frame = NSRect(x: 5, y: 4, width: 224, height: 32)
            field.font = .systemFont(ofSize: 20)
            field.setAccessibilityLabel(i == 0 ? "Expression" : "Result")
            document.addSubview(field)
            scroll.documentView = document
            content.addSubview(scroll)
        }
        let toolbar = addGroup("Toolbar", frame: NSRect(x: 280, y: 390, width: 255, height: 100), to: content)
        let reset = NSButton(title: "Reset", target: nil, action: nil)
        let units = NSTextField()
        units.stringValue = "Angle"
        units.setAccessibilityLabel("Units")
        let bound = NSTextField(labelWithString: "Bound legend")
        let duplicate = NSTextField(labelWithString: "  RESET  ")
        for (i, view) in [reset, duplicate, units, bound].enumerated() {
            view.frame = NSRect(x: (i%2)*122, y: 53 - (i/2)*44, width: 115, height: 32)
            toolbar.addSubview(view)
            view.setAccessibilityParent(toolbar)
        }
        units.setAccessibilityTitleUIElement(bound)
        toolbar.setAccessibilityChildren(NSAccessibility.unignoredChildren(from: toolbar.subviews))
        for i in 0..<24 {
            let key = NSButton(title: "Key \(i)", target: nil, action: nil)
            if i == 0 { key.target = self; key.action = #selector(zero) }
            key.frame = NSRect(x: 14 + (i%6)*86, y: 240 - (i/6)*55, width: 80, height: 36)
            content.addSubview(key)
        }
        let noop = NSButton(title: "No change", target: self, action: #selector(noChange))
        noop.isBordered = false
        noop.frame = NSRect(x: 14, y: 315, width: 124, height: 36)
        content.addSubview(noop)
        let timer = CountdownLabel(labelWithString: "Countdown")
        timer.frame = NSRect(x: 155, y: 315, width: 180, height: 36)
        timer.setAccessibilityLabel("Countdown")
        content.addSubview(timer)
    }

    @objc private func noChange() { emit("noop delivered") }

    @objc private func zero() {
        display.stringValue = "\u{200E}0"
        NSAccessibility.post(element: display, notification: .valueChanged)
    }

    func flood() {
        let group = addGroup("Readings", frame: NSRect(x: 10, y: 8, width: 510, height: 45), to: window.contentView!)
        group.setAccessibilityRole(.list)
        for i in 1...300 {
            let item = NSTextField(labelWithString: "Sample \(i)")
            item.frame = NSRect(x: i % 10 * 50, y: i % 3 * 14, width: 48, height: 13)
            group.addSubview(item)
            item.setAccessibilityParent(group)
        }
        group.setAccessibilityChildren(NSAccessibility.unignoredChildren(from: group.subviews))
    }
}

final class LargeFixture {
    let window = NSWindow(contentRect: NSRect(x: 40, y: 90, width: 400, height: 300),
                          styleMask: [.titled], backing: .buffered, defer: false)
    let marker = NSButton(checkboxWithTitle: "Whole window marker", target: nil, action: nil)

    init() {
        window.title = "Fixture large"
        window.animationBehavior = .none
        let content = window.contentView!
        marker.frame = NSRect(x: 15, y: 267, width: 200, height: 25)
        content.addSubview(marker)
        let group = addGroup("Large inventory", frame: NSRect(x: 15, y: 20, width: 350, height: 235), to: content)
        // Virtual children keep the fixture inexpensive while exposing a real 3000-row AX hierarchy.
        let rows = (1...3000).map { row in
            let element = NSAccessibilityElement()
            element.setAccessibilityRole(.row)
            element.setAccessibilityLabel("Inventory row \(row)")
            element.setAccessibilityParent(group)
            element.setAccessibilityFrameInParentSpace(NSRect(x: 0, y: 235 - row * 22, width: 160, height: 20))
            return element
        }
        group.setAccessibilityChildren(rows)
    }
}

final class WindowStateFixture: NSObject, NSApplicationDelegate {
    private let window = NSWindow(contentRect: NSRect(x: 45, y: 95, width: 320, height: 180),
                                  styleMask: [.titled, .miniaturizable], backing: .buffered, defer: false)

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "Fixture minimizable"
        window.animationBehavior = .none
        emit("window-state ready")
        readCommands { command in
            switch command {
            case "open-mini":
                self.window.orderBack(nil)
                self.window.makeMain()
                emit("mini \(self.window.windowNumber)")
            case "minimize":
                self.window.miniaturize(nil)
                emit("minimizing")
            default: break
            }
        }
    }
}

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
    var verification: VerificationFixture?
    var calculator: CalculatorFixture?
    var large: LargeFixture?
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
        let pin = NSTextField(labelWithString: "PIN")
        pin.frame = NSRect(x: 320, y: 5, width: 38, height: 24)
        captions.addSubview(pin)
        let wrapper = NSScrollView(frame: NSRect(x: 370, y: 4, width: 125, height: 28))
        let wrapped = NSTextField(labelWithString: "Papaya-819")
        wrapped.frame = wrapper.bounds
        wrapper.documentView = wrapped
        captions.addSubview(wrapper)
        let controls = group("Actions",32)
        let button = NSButton(title:"Attach dialog",target:self,action:#selector(showModalGroup))
        button.frame = NSRect(x:4,y:3,width:130,height:30)
        controls.addSubview(button)
        modalGroup.setAccessibilityElement(true)
        modalGroup.setAccessibilityRole(.group)
        modalGroup.setAccessibilitySubrole(.dialog)
        let dismiss = NSButton(title: "Dismiss embedded dialog", target: self, action: #selector(dismissModalGroup))
        dismiss.frame = NSRect(x: 4, y: 4, width: 168, height: 30)
        modalGroup.addSubview(dismiss)
        modalGroup.setAccessibilityChildren(NSAccessibility.unignoredChildren(from: modalGroup.subviews))
        let label = NSTextField(labelWithString:"Public caption")
        label.frame = NSRect(x:152,y:3,width:130,height:25)
        controls.addSubview(label)
        for section in privacy.contentView!.subviews {
            section.setAccessibilityChildren(NSAccessibility.unignoredChildren(from: section.subviews))
        }
    }
    @objc func showModalGroup() {
        privacy.contentView!.addSubview(modalGroup)
        NSAccessibility.post(element: privacy, notification: .layoutChanged)
    }
    @objc func dismissModalGroup() { modalGroup.removeFromSuperview() }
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
        readCommands { command in
            switch command {
            case let command where command.hasPrefix("later-"):
                emit("scheduled")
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
                emit("form \(self.privacy.windowNumber)")
            case "use-sheet":
                self.modalGroup.removeFromSuperview()
                self.modalGroup.setAccessibilitySubrole(nil)
                self.modalGroup.setAccessibilityRole(.sheet)
                emit("sheet ready")
            case "hide-form":
                self.modalGroup.removeFromSuperview()
                self.privacy.orderOut(nil)
                emit("form hidden")
            case "main":
                self.window.makeMain()
                emit("main")
            case "replace-probe":
                let twin = NSButton(title: self.probe.title, target: nil, action: nil)
                twin.setAccessibilityIdentifier("scan-probe")
                twin.frame = self.probe.frame
                self.probe.removeFromSuperview()
                self.window.contentView?.addSubview(twin)
                self.probe = twin
                emit("replaced")
            case "dismiss":
                self.popup.orderOut(nil)
                emit("dismissed")
            case "rename":
                (self.canvas.contentView as? Canvas)?.title = "Maple Fixture"
                self.canvas.contentView?.display()
                self.canvas.displayIfNeeded()
                emit("renamed")
            case "verification":
                let fixture = VerificationFixture()
                self.verification = fixture
                fixture.window.orderBack(nil)
                fixture.window.makeMain()
                emit("verification \(fixture.window.windowNumber)")
            case "hide-verification":
                self.verification?.window.orderOut(nil)
                self.verification = nil
                emit("verification hidden")
            case "protected-length":
                if let fixture = self.verification { emit("protected length \(fixture.secureLength)") }
            case "calculator":
                let fixture = CalculatorFixture()
                self.calculator = fixture
                fixture.window.orderBack(nil)
                emit("calculator \(fixture.window.windowNumber)")
            case "calculator-flood":
                self.calculator?.flood()
                emit("readings ready")
            case "calculator-private":
                self.calculator?.display.setAccessibilityLabel("Password")
                emit("private ready")
            case "hide-calculator":
                self.calculator?.window.orderOut(nil)
                self.calculator = nil
                emit("calculator hidden")
            case "large":
                let fixture = LargeFixture()
                self.large = fixture
                fixture.window.orderBack(nil)
                emit("large \(fixture.window.windowNumber)")
            case "large-marker":
                self.large?.marker.state = .on
                emit("large marker on")
            case "hide-large":
                self.large?.window.orderOut(nil)
                self.large = nil
                emit("large hidden")
            case "hide":
                self.canvas.orderOut(nil)
                self.window.orderOut(nil)
                emit("hidden")
            default: break
            }
        }
    }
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
let windowStateOnly = CommandLine.arguments.contains("--window-state")
let harness: NSApplicationDelegate = windowStateOnly ? WindowStateFixture() : Harness()
// The window-list contract only reports minimized windows of regular apps.
app.setActivationPolicy(windowStateOnly ? .regular : .accessory)
app.delegate = harness
app.run()
