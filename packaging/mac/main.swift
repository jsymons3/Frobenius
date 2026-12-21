// The Frobenius Mac app. It runs the bundled wallet and node (the same `frob app` as the
// command line), opens the wallet in the default browser, and stops both when it quits.
// It holds no keys and makes no network connections of its own.
import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    private let child = Process()
    private var started = false
    private var quitting = false
    private var walletURL: URL?
    private var output = ""
    private var window: NSWindow!
    private var statusLabel: NSTextField!
    private var openButton: NSButton!

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        buildWindow()
        startWallet()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard started, child.isRunning else { return .terminateNow }
        quitting = true
        statusLabel.stringValue = "Stopping…"
        openButton.isEnabled = false
        child.terminate() // SIGTERM: the wallet locks and the node closes its database.
        let pid = child.processIdentifier
        DispatchQueue.global().asyncAfter(deadline: .now() + 8) { [weak self] in
            if self?.child.isRunning == true { kill(pid, SIGKILL) }
        }
        return .terminateLater
    }

    // MARK: The wallet and node

    private func startWallet() {
        guard let node = Bundle.main.url(forAuxiliaryExecutable: "node"), let resources = Bundle.main.resourceURL else {
            return fail("This copy of Frobenius is incomplete. Download it again.")
        }
        let script = resources.appendingPathComponent("app/bin/frob.mjs")
        var arguments = ["--disable-warning=ExperimentalWarning", script.path, "app", "--no-open", "--stdin-stop"]
        // Packaging checks use a temporary wallet and must coexist with an open app.
        if ProcessInfo.processInfo.environment["FROBENIUS_NO_BROWSER"] == "1",
           ProcessInfo.processInfo.environment["FROBENIUS_APP_DIR"] != nil {
            arguments += ["--port", "0"]
        }
        // A build can carry the network it is meant for, so that the first start joins it.
        if let data = try? Data(contentsOf: resources.appendingPathComponent("network.json")),
           let object = try? JSONSerialization.jsonObject(with: data),
           let network = object as? [String: String],
           let join = network["join"], let chainId = network["chainId"] {
            arguments += ["--join", join, "--chain-id", chainId]
        }
        child.executableURL = node
        child.arguments = arguments
        child.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        // Never written to. It closes when this app ends, however it ends, and `--stdin-stop`
        // makes the wallet and node end with it.
        child.standardInput = Pipe()
        let pipe = Pipe()
        child.standardOutput = pipe
        child.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            let text = String(decoding: data, as: UTF8.self)
            DispatchQueue.main.async { self?.received(text) }
        }
        child.terminationHandler = { [weak self] process in
            let status = process.terminationStatus
            // A moment for the last lines of output to arrive first. Delivered through the run
            // loop in every mode, so it also arrives while Quit is waiting for it.
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) {
                CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue) { self?.walletStopped(status: status) }
                CFRunLoopWakeUp(CFRunLoopGetMain())
            }
        }
        do {
            try child.run()
            started = true
        } catch {
            fail("Frobenius could not start: \(error.localizedDescription)")
        }
    }

    private func received(_ text: String) {
        output = String((output + text).suffix(4000))
        // The link ends its line, so a link cut in half by buffering is never matched.
        guard walletURL == nil,
              let range = output.range(of: "http://127\\.0\\.0\\.1:[0-9]+/\\?k=[0-9a-f]+\n", options: .regularExpression),
              let url = URL(string: output[range].trimmingCharacters(in: .whitespacesAndNewlines)) else { return }
        walletURL = url
        statusLabel.stringValue = "Frobenius is running"
        openButton.isEnabled = true
        openWallet(nil)
    }

    private func walletStopped(status: Int32) {
        if quitting { return NSApp.reply(toApplicationShouldTerminate: true) }
        // `frob app` ends at once when a wallet is already running from a terminal. Its page has
        // been opened, and that terminal keeps it going.
        if status == 0 && output.contains("already running") { return quitSoon() }
        let lines = output.split(separator: "\n").map(String.init).filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "Frobenius stopped"
        alert.informativeText = lines.isEmpty ? "It ended without saying why." : lines.suffix(6).joined(separator: "\n")
        alert.addButton(withTitle: "Quit")
        alert.runModal()
        quitSoon()
    }

    // Quit from the run loop rather than from inside a block on the main queue.
    private func quitSoon() {
        NSApp.perform(#selector(NSApplication.terminate(_:)), with: nil, afterDelay: 0)
    }

    @objc private func openWallet(_ sender: Any?) {
        guard let url = walletURL else { return }
        // The build's own check sets this so that no browser opens on the build machine.
        if ProcessInfo.processInfo.environment["FROBENIUS_NO_BROWSER"] == nil { NSWorkspace.shared.open(url) }
    }

    private func fail(_ message: String) {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "Frobenius can’t start"
        alert.informativeText = message
        alert.addButton(withTitle: "Quit")
        alert.runModal()
        NSApp.terminate(nil)
    }

    // MARK: Window and menu

    private func buildWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 200),
                          styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Frobenius"
        window.isReleasedWhenClosed = false

        statusLabel = NSTextField(labelWithString: "Starting…")
        statusLabel.font = NSFont.systemFont(ofSize: 20, weight: .semibold)
        let detail = NSTextField(wrappingLabelWithString:
            "Your wallet opens in your browser. Keep Frobenius open while you use it: this Mac is your node. Quit Frobenius to stop it.")
        detail.textColor = NSColor.secondaryLabelColor
        detail.preferredMaxLayoutWidth = 392
        openButton = NSButton(title: "Open Wallet", target: self, action: #selector(openWallet(_:)))
        openButton.keyEquivalent = "\r"
        openButton.isEnabled = false
        let quitButton = NSButton(title: "Quit", target: NSApp, action: #selector(NSApplication.terminate(_:)))
        let buttons = NSStackView(views: [openButton, quitButton])
        buttons.orientation = .horizontal
        buttons.spacing = 10

        let stack = NSStackView(views: [statusLabel, detail, buttons])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.edgeInsets = NSEdgeInsets(top: 24, left: 24, bottom: 24, right: 24)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content = NSView()
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            stack.topAnchor.constraint(equalTo: content.topAnchor),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            content.widthAnchor.constraint(equalToConstant: 440),
        ])
        window.contentView = content
        window.center()
        window.makeKeyAndOrderFront(nil)
    }

    private func buildMenu() {
        let mainMenu = NSMenu()

        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About Frobenius", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        let open = appMenu.addItem(withTitle: "Open Wallet", action: #selector(openWallet(_:)), keyEquivalent: "o")
        open.target = self
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Hide Frobenius", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit Frobenius", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let appItem = NSMenuItem()
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let windowItem = NSMenuItem()
        windowItem.submenu = windowMenu
        mainMenu.addItem(windowItem)

        NSApp.mainMenu = mainMenu
        NSApp.windowsMenu = windowMenu
    }
}

let delegate = AppDelegate()
NSApplication.shared.delegate = delegate
// Log out, shut down and `kill` send SIGTERM. Treat it as Quit so the node closes its database.
signal(SIGTERM, SIG_IGN)
let terminationSignal = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
terminationSignal.setEventHandler {
    // Hand over to the run loop. Quitting waits for the wallet to stop, and that wait cannot
    // finish from inside a block on the main queue, which is what this handler is.
    NSApp.perform(#selector(NSApplication.terminate(_:)), with: nil, afterDelay: 0)
}
terminationSignal.resume()
NSApplication.shared.setActivationPolicy(.regular)
NSApplication.shared.run()
