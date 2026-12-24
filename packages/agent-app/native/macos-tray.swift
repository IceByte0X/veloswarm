import Cocoa
import Foundation

struct DaemonStateFile: Decodable {
    let pid: Int32?
    let host: String?
    let port: Int?
    let token: String?
    let version: String?
}

struct DaemonHealthPayload: Decodable {
    let ok: Bool?
    let version: String?
    let workspaceCount: Int?
}

@MainActor
final class SynapseTrayDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var statusMenuItem: NSMenuItem!
    private var consoleUrlString: String = "http://127.0.0.1:47832"
    private var daemonScriptOverride: String?
    private var refreshTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        parseArguments()
        setupStatusItem()
        refreshDaemonStatus()

        refreshTimer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.refreshDaemonStatus()
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        refreshTimer?.invalidate()
    }

    private func parseArguments() {
        let args = CommandLine.arguments
        var idx = 1
        while idx < args.count {
            let arg = args[idx]
            if arg == "--console-url", idx + 1 < args.count {
                consoleUrlString = args[idx + 1]
                idx += 2
                continue
            } else if arg.hasPrefix("--console-url=") {
                consoleUrlString = String(arg.dropFirst("--console-url=".count))
            } else if arg == "--daemon-script", idx + 1 < args.count {
                daemonScriptOverride = args[idx + 1]
                idx += 2
                continue
            } else if arg.hasPrefix("--daemon-script=") {
                daemonScriptOverride = String(arg.dropFirst("--daemon-script=".count))
            }
            idx += 1
        }
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            if let img = NSImage(systemSymbolName: "sparkle", accessibilityDescription: "VeloSwarm") {
                img.isTemplate = true
                button.image = img
                button.imagePosition = .imageLeading
            }
            button.title = "VeloSwarm"
            button.toolTip = "VeloSwarm Control Console"
        }

        let menu = NSMenu()
        statusMenuItem = NSMenuItem(title: "VeloSwarm Daemon: Checking...", action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)

        menu.addItem(NSMenuItem.separator())

        let openItem = NSMenuItem(
            title: "Open VeloSwarm Console",
            action: #selector(openConsole),
            keyEquivalent: "o"
        )
        openItem.target = self
        menu.addItem(openItem)

        let refreshItem = NSMenuItem(
            title: "Refresh Status",
            action: #selector(refreshDaemonStatus),
            keyEquivalent: "r"
        )
        refreshItem.target = self
        menu.addItem(refreshItem)

        let restartItem = NSMenuItem(
            title: "Restart VeloSwarm Daemon",
            action: #selector(restartDaemon),
            keyEquivalent: ""
        )
        restartItem.target = self
        menu.addItem(restartItem)

        menu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(
            title: "Quit VeloSwarm",
            action: #selector(quitApp),
            keyEquivalent: "q"
        )
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
    }

    private func readDaemonState() -> DaemonStateFile? {
        let stateUrl = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".synapse-agent")
            .appendingPathComponent("daemon.json")
        guard let data = try? Data(contentsOf: stateUrl) else {
            return nil
        }
        return try? JSONDecoder().decode(DaemonStateFile.self, from: data)
    }

    private func resolveDaemonScript() -> String? {
        if let explicit = daemonScriptOverride, FileManager.default.fileExists(atPath: explicit) {
            return explicit
        }
        let exeUrl = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        let distDir = exeUrl.deletingLastPathComponent()
        let candidates = [
            distDir.appendingPathComponent("../../agent-daemon/dist/daemon.mjs").standardized.path,
            distDir.appendingPathComponent("../../../packages/agent-daemon/dist/daemon.mjs").standardized.path,
        ]
        for path in candidates {
            if FileManager.default.fileExists(atPath: path) {
                return path
            }
        }
        return nil
    }

    @objc private func refreshDaemonStatus() {
        let state = readDaemonState()
        let host = state?.host ?? "127.0.0.1"
        let port = state?.port ?? 47831
        guard let url = URL(string: "http://\(host):\(port)/v1/health") else {
            statusMenuItem.title = "VeloSwarm Daemon: Invalid endpoint"
            return
        }

        var request = URLRequest(url: url)
        request.timeoutInterval = 2.0
        if let token = state?.token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            let httpStatus = (response as? HTTPURLResponse)?.statusCode ?? 0
            var label = "VeloSwarm Daemon: Offline (:\(port))"
            if httpStatus >= 200, httpStatus < 300, let data = data,
               let payload = try? JSONDecoder().decode(DaemonHealthPayload.self, from: data),
               payload.ok == true {
                let ver = payload.version ?? state?.version ?? "1.1.0"
                let wsCount = payload.workspaceCount ?? 0
                label = "VeloSwarm Daemon: Online v\(ver) · :\(port) (\(wsCount) workspaces)"
            }
            Task { @MainActor in
                self?.statusMenuItem.title = label
            }
        }.resume()
    }

    @objc private func openConsole() {
        if let url = URL(string: consoleUrlString) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func restartDaemon() {
        if let state = readDaemonState(), let pid = state.pid, pid > 0 {
            _ = kill(pid, SIGTERM)
        }

        statusMenuItem.title = "VeloSwarm Daemon: Restarting..."

        if let scriptPath = resolveDaemonScript() {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            proc.arguments = ["node", scriptPath]
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
            try? proc.run()
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            Task { @MainActor in
                self?.refreshDaemonStatus()
            }
        }
    }

    @objc private func quitApp() {
        NSApplication.shared.terminate(nil)
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = SynapseTrayDelegate()
    app.delegate = delegate
    app.run()
}
