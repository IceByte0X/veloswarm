import AVFoundation
import Cocoa
import Foundation
import LocalAuthentication
import UniformTypeIdentifiers
import WebKit

// ============================================================================
// VeloSwarm — Native macOS Desktop Application (Swift 6 + AppKit + WKWebView)
// Zero browser tabs, zero exposed web-app server: renders Apple Liquid Glass UI
// in-process over custom `synapse-app://` scheme and supervises local agent-daemon.
// ============================================================================

private let kAppScheme = "synapse-app"
private let kAppOrigin = "synapse-app://app"
private let kAppVersion = "1.1.0"
private let kDefaultDaemonHost = "127.0.0.1"
private let kDefaultDaemonPort = 47831

private let kAppLogLock = NSLock()
private func appendAppDiagLog(_ line: String) {
    kAppLogLock.lock()
    defer { kAppLogLock.unlock() }
    let fm = FileManager.default
    let dir = fm.homeDirectoryForCurrentUser.appendingPathComponent(".synapse-agent", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    let logURL = dir.appendingPathComponent("app-webview.log")
    if let attrs = try? fm.attributesOfItem(atPath: logURL.path),
       let sz = attrs[.size] as? Int, sz > 512 * 1024 {
        try? Data().write(to: logURL)
    }
    let ts = ISO8601DateFormatter().string(from: Date())
    let entry = Data("[\(ts)] \(line)\n".utf8)
    if fm.fileExists(atPath: logURL.path), let fh = try? FileHandle(forWritingTo: logURL) {
        fh.seekToEndOfFile()
        fh.write(entry)
        try? fh.close()
    } else {
        try? entry.write(to: logURL)
    }
}

struct DaemonStateInfo: Decodable, Sendable {
    let pid: Int32?
    let host: String?
    let port: Int?
    let token: String?
    let version: String?
    let protocolVersion: String?
    let startedAt: String?
}

struct DaemonHealthInfo: Decodable, Sendable {
    let ok: Bool?
    let version: String?
    let protocolVersion: String?
    let pid: Int32?
    let uptimeMs: Int?
    let workspaceCount: Int?
}

struct WsTicketInfo: Decodable, Sendable {
    let ticket: String?
    let expiresAt: String?
}

final class ActiveSchemeTasks: @unchecked Sendable {
    private let lock = NSLock()
    private var active = Set<ObjectIdentifier>()

    func insert(_ task: WKURLSchemeTask) {
        lock.lock()
        active.insert(ObjectIdentifier(task))
        lock.unlock()
    }

    func remove(_ task: WKURLSchemeTask) {
        lock.lock()
        active.remove(ObjectIdentifier(task))
        lock.unlock()
    }

    func contains(_ task: WKURLSchemeTask) -> Bool {
        lock.lock()
        let ok = active.contains(ObjectIdentifier(task))
        lock.unlock()
        return ok
    }
}

/// Manages local agent-daemon discovery, health probing, WS ticket minting, and auto-launch.
final class DaemonSupervisor: @unchecked Sendable {
    static let shared = DaemonSupervisor()
    private let launchLock = NSLock()
    private var inFlightLaunch: Task<Bool, Never>?

    private let session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 120
        cfg.timeoutIntervalForResource = 300
        return URLSession(configuration: cfg)
    }()

    var stateDirURL: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".synapse-agent", isDirectory: true)
    }

    var stateFileURL: URL {
        stateDirURL.appendingPathComponent("daemon.json")
    }

    func readStateFile() -> DaemonStateInfo? {
        guard let data = try? Data(contentsOf: stateFileURL) else { return nil }
        return try? JSONDecoder().decode(DaemonStateInfo.self, from: data)
    }

    func resolveDaemonBaseURL(_ info: DaemonStateInfo?) -> String {
        let host = (info?.host?.isEmpty == false ? info!.host! : kDefaultDaemonHost)
        let port = info?.port ?? kDefaultDaemonPort
        return "http://\(host):\(port)"
    }

    func findNodeBinary() -> String? {
        let fm = FileManager.default
        var candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
        ]
        let home = fm.homeDirectoryForCurrentUser.path
        candidates.append("\(home)/.volta/bin/node")
        candidates.append("\(home)/.asdf/shims/node")
        candidates.append("\(home)/.fnm/current/bin/node")

        // Check ~/.nvm/versions/node/*/bin/node (newest first)
        let nvmDir = "\(home)/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvmDir) {
            for v in versions.sorted().reversed() {
                candidates.append("\(nvmDir)/\(v)/bin/node")
            }
        }

        if let envPath = ProcessInfo.processInfo.environment["PATH"] {
            for dir in envPath.split(separator: ":") {
                candidates.append("\(dir)/node")
            }
        }

        for p in candidates {
            if fm.isExecutableFile(atPath: p) {
                return p
            }
        }
        return nil
    }

    func findDaemonScript() -> String? {
        let fm = FileManager.default
        var candidates: [String] = []
        if let resURL = Bundle.main.resourceURL {
            candidates.append(resURL.appendingPathComponent("daemon/daemon.mjs").path)
        }
        let execDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        candidates.append(execDir.appendingPathComponent("../Resources/daemon/daemon.mjs").standardized.path)
        candidates.append(execDir.appendingPathComponent("../../../../agent-daemon/dist/daemon.mjs").standardized.path)
        candidates.append(fm.currentDirectoryPath + "/packages/agent-daemon/dist/daemon.mjs")

        for c in candidates {
            if fm.fileExists(atPath: c) {
                return c
            }
        }
        return nil
    }

    func probeHealth(baseURL: String, token: String?, timeoutSec: TimeInterval = 2.0) async -> DaemonHealthInfo? {
        guard let url = URL(string: "\(baseURL)/v1/health") else { return nil }
        var req = URLRequest(url: url, timeoutInterval: timeoutSec)
        req.httpMethod = "GET"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(kAppOrigin, forHTTPHeaderField: "Origin")
        if let tok = token, !tok.isEmpty {
            req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization")
        }
        do {
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                return nil
            }
            let decoded = try JSONDecoder().decode(DaemonHealthInfo.self, from: data)
            return decoded.ok == true ? decoded : nil
        } catch {
            return nil
        }
    }

    func requestWsTicket(baseURL: String, token: String) async -> String {
        guard !token.isEmpty, let url = URL(string: "\(baseURL)/v1/auth/ws-ticket") else { return "" }
        var req = URLRequest(url: url, timeoutInterval: 3.0)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(kAppOrigin, forHTTPHeaderField: "Origin")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.httpBody = Data("{}".utf8)
        do {
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
                return ""
            }
            let decoded = try JSONDecoder().decode(WsTicketInfo.self, from: data)
            return decoded.ticket ?? ""
        } catch {
            return ""
        }
    }

    @discardableResult
    func launchDaemonDetached() -> Bool {
        guard let nodeBin = findNodeBinary(), let script = findDaemonScript() else {
            return false
        }
        let fm = FileManager.default
        try? fm.createDirectory(at: stateDirURL, withIntermediateDirectories: true)
        let logURL = stateDirURL.appendingPathComponent("daemon.log")
        if !fm.fileExists(atPath: logURL.path) {
            fm.createFile(atPath: logURL.path, contents: nil)
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [script, "--port=\(kDefaultDaemonPort)"]

        var env = ProcessInfo.processInfo.environment
        let extraPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        if let cur = env["PATH"], !cur.isEmpty {
            env["PATH"] = "\(extraPath):\(cur)"
        } else {
            env["PATH"] = extraPath
        }
        proc.environment = env

        if let logHandle = try? FileHandle(forWritingTo: logURL) {
            _ = try? logHandle.seekToEnd()
            proc.standardOutput = logHandle
            proc.standardError = logHandle
        } else {
            proc.standardOutput = FileHandle.nullDevice
            proc.standardError = FileHandle.nullDevice
        }
        proc.standardInput = FileHandle.nullDevice

        do {
            try proc.run()
            return true
        } catch {
            return false
        }
    }

    func restartDaemon() async -> Bool {
        if let info = readStateFile(), let pid = info.pid, pid > 1 {
            kill(pid, SIGTERM)
            try? await Task.sleep(nanoseconds: 450_000_000)
        }
        guard launchDaemonDetached() else { return false }
        for _ in 0..<25 {
            try? await Task.sleep(nanoseconds: 200_000_000)
            if let info = readStateFile() {
                let url = resolveDaemonBaseURL(info)
                if await probeHealth(baseURL: url, token: info.token, timeoutSec: 1.5) != nil {
                    return true
                }
            }
        }
        return false
    }

    private func withLaunchLock<T>(_ body: () -> T) -> T {
        launchLock.lock()
        defer { launchLock.unlock() }
        return body()
    }

    private func ensureDaemonLaunchedSingleFlight() async -> Bool {
        let task: Task<Bool, Never>
        let isOwner: Bool
        (task, isOwner) = withLaunchLock {
            if let existing = inFlightLaunch {
                return (existing, false)
            }
            let created = Task<Bool, Never> { [self] in
                // Re-check once inside the single-flight lock before spawning
                if let existingInfo = readStateFile(), let tok = existingInfo.token, !tok.isEmpty {
                    let url = resolveDaemonBaseURL(existingInfo)
                    if await probeHealth(baseURL: url, token: tok, timeoutSec: 3.5) != nil {
                        let ticket = await requestWsTicket(baseURL: url, token: tok)
                        if !ticket.isEmpty { return true }
                    }
                }
                guard launchDaemonDetached() else { return false }
                for _ in 0..<30 {
                    try? await Task.sleep(nanoseconds: 250_000_000)
                    if let current = readStateFile(), let tok = current.token, !tok.isEmpty {
                        let url = resolveDaemonBaseURL(current)
                        if await probeHealth(baseURL: url, token: tok, timeoutSec: 3.0) != nil {
                            let ticket = await requestWsTicket(baseURL: url, token: tok)
                            if !ticket.isEmpty { return true }
                        }
                    }
                }
                return false
            }
            inFlightLaunch = created
            return (created, true)
        }

        let result = await task.value
        if isOwner {
            withLaunchLock {
                inFlightLaunch = nil
            }
        }
        return result
    }

    func ensureRunningAndBootstrap(autoLaunch: Bool = true) async -> [String: Any] {
        var info = readStateFile()
        var baseURL = resolveDaemonBaseURL(info)
        var token = info?.token ?? ""
        var health = !token.isEmpty ? await probeHealth(baseURL: baseURL, token: token, timeoutSec: 3.5) : nil
        var wsTicket = (health != nil && !token.isEmpty) ? await requestWsTicket(baseURL: baseURL, token: token) : ""

        if (health == nil || wsTicket.isEmpty) && autoLaunch {
            _ = await ensureDaemonLaunchedSingleFlight()
            info = readStateFile()
            baseURL = resolveDaemonBaseURL(info)
            token = info?.token ?? ""
            health = !token.isEmpty ? await probeHealth(baseURL: baseURL, token: token, timeoutSec: 3.5) : nil
            wsTicket = (health != nil && !token.isEmpty) ? await requestWsTicket(baseURL: baseURL, token: token) : ""
        }

        let connected = health != nil && !wsTicket.isEmpty
        let wsHostPort = baseURL.replacingOccurrences(of: "http://", with: "ws://").replacingOccurrences(of: "https://", with: "wss://")

        return [
            "ok": true,
            "nativeApp": true,
            "platform": "macos",
            "appVersion": kAppVersion,
            "daemonConnected": connected,
            "daemonUrl": baseURL,
            "daemonVersion": health?.version ?? info?.version ?? "",
            "workspaceCount": health?.workspaceCount ?? 0,
            "wsUrl": "\(wsHostPort)/v1/events",
            "wsTicket": wsTicket,
            "error": connected ? "" : "VeloSwarm Daemon is not running",
        ]
    }

    func proxyRequest(
        pathAndQuery: String,
        method: String,
        headers: [String: String],
        body: Data?
    ) async -> (Int, String, Data) {
        for attempt in 0..<2 {
            let info = readStateFile()
            let baseURL = resolveDaemonBaseURL(info)
            let token = info?.token ?? ""
            let targetStr = "\(baseURL)\(pathAndQuery)"
            guard let url = URL(string: targetStr) else {
                let err = Data("{\"error\":\"Invalid target URL\",\"code\":\"BAD_URL\"}".utf8)
                return (400, "application/json; charset=utf-8", err)
            }

            var req = URLRequest(url: url, timeoutInterval: 180)
            req.httpMethod = method
            req.httpBody = body
            req.setValue(kAppOrigin, forHTTPHeaderField: "Origin")
            if !token.isEmpty {
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            }
            if let ct = headers["Content-Type"] ?? headers["content-type"] {
                req.setValue(ct, forHTTPHeaderField: "Content-Type")
            } else if body != nil {
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            if let accept = headers["Accept"] ?? headers["accept"], !accept.isEmpty {
                req.setValue(accept, forHTTPHeaderField: "Accept")
            } else {
                req.setValue("application/json", forHTTPHeaderField: "Accept")
            }

            do {
                let (data, resp) = try await session.data(for: req)
                if let http = resp as? HTTPURLResponse {
                    // Auto-retry once on 401 in case daemon.json rotated during startup/restart
                    if http.statusCode == 401 && attempt == 0 {
                        try? await Task.sleep(nanoseconds: 150_000_000)
                        continue
                    }
                    let ct = http.value(forHTTPHeaderField: "Content-Type") ?? "application/json; charset=utf-8"
                    return (http.statusCode, ct, data)
                }
                return (200, "application/json; charset=utf-8", data)
            } catch {
                if attempt == 0 {
                    try? await Task.sleep(nanoseconds: 150_000_000)
                    continue
                }
                let msg = error.localizedDescription.replacingOccurrences(of: "\"", with: "'")
                let err = Data("{\"error\":\"Daemon unreachable: \(msg)\",\"code\":\"DAEMON_OFFLINE\"}".utf8)
                return (502, "application/json; charset=utf-8", err)
            }
        }
        let err = Data("{\"error\":\"Daemon proxy retry exhausted\",\"code\":\"DAEMON_OFFLINE\"}".utf8)
        return (502, "application/json; charset=utf-8", err)
    }
}

/// Serves bundled Liquid Glass web assets and proxies `/api/*` directly in-process over `synapse-app://`.
final class SynapseSchemeHandler: NSObject, WKURLSchemeHandler {
    private let webRootURL: URL
    private let activeTasks = ActiveSchemeTasks()

    init(webRootURL: URL) {
        self.webRootURL = webRootURL
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        activeTasks.insert(urlSchemeTask)
        let req = urlSchemeTask.request
        guard let url = req.url else {
            finishTask(urlSchemeTask, status: 400, mime: "text/plain", data: Data("Bad URL".utf8))
            return
        }

        let path = url.path.isEmpty ? "/" : url.path
        let query = url.query.map { "?\($0)" } ?? ""
        let method = req.httpMethod ?? "GET"

        if path == "/api/bootstrap" {
            Task { [weak self] in
                let payload = await DaemonSupervisor.shared.ensureRunningAndBootstrap(autoLaunch: true)
                let connected = payload["daemonConnected"] as? Bool ?? false
                appendAppDiagLog("API /api/bootstrap connected=\(connected) url=\(payload["daemonUrl"] ?? "") err=\(payload["error"] ?? "")")
                let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
                await MainActor.run {
                    self?.finishTask(urlSchemeTask, status: 200, mime: "application/json; charset=utf-8", data: data)
                }
            }
            return
        }

        if path == "/api/daemon/reconnect" {
            Task { [weak self] in
                let payload = await DaemonSupervisor.shared.ensureRunningAndBootstrap(autoLaunch: true)
                let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
                await MainActor.run {
                    self?.finishTask(urlSchemeTask, status: 200, mime: "application/json; charset=utf-8", data: data)
                }
            }
            return
        }

        if path.hasPrefix("/api/v1/") {
            let daemonPath = String(path.dropFirst("/api".count)) + query
            let hdrs = req.allHTTPHeaderFields ?? [:]
            let body = req.httpBody
            Task { [weak self] in
                let (status, mime, data) = await DaemonSupervisor.shared.proxyRequest(
                    pathAndQuery: daemonPath,
                    method: method,
                    headers: hdrs,
                    body: body
                )
                if status >= 400 {
                    let snippet = String(data: data.prefix(160), encoding: .utf8) ?? ""
                    appendAppDiagLog("API \(method) \(path) -> \(status) \(snippet)")
                }
                await MainActor.run {
                    self?.finishTask(urlSchemeTask, status: status, mime: mime, data: data)
                }
            }
            return
        }

        // Static UI resources bundled inside VeloSwarm.app/Contents/Resources/web/
        let rel = (path == "/" ? "index.html" : String(path.dropFirst()))
        let cleanRel = rel.replacingOccurrences(of: "..", with: "")
        let fileURL = webRootURL.appendingPathComponent(cleanRel).standardized
        guard fileURL.path.hasPrefix(webRootURL.standardized.path),
              let data = try? Data(contentsOf: fileURL) else {
            appendAppDiagLog("SCHEME 404 path=\(path) file=\(fileURL.path)")
            finishTask(urlSchemeTask, status: 404, mime: "text/plain; charset=utf-8", data: Data("Not found".utf8))
            return
        }
        finishTask(urlSchemeTask, status: 200, mime: mimeType(for: fileURL.pathExtension), data: data)
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        activeTasks.remove(urlSchemeTask)
    }

    private func finishTask(_ task: WKURLSchemeTask, status: Int, mime: String, data: Data) {
        guard activeTasks.contains(task) else { return }
        activeTasks.remove(task)
        guard let url = task.request.url else { return }
        let isAppIcon = url.path == "/app-icon.png"
        let cacheHeader = (mime.hasPrefix("image/") && !isAppIcon)
            ? "public, max-age=86400"
            : "no-cache, no-store, must-revalidate"
        let headers: [String: String] = [
            "Content-Type": mime,
            "Content-Length": "\(data.count)",
            "Cache-Control": cacheHeader,
            "Access-Control-Allow-Origin": "*",
        ]
        if let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) {
            task.didReceive(resp)
            task.didReceive(data)
            task.didFinish()
        }
    }

    private func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "svg": return "image/svg+xml"
        case "json": return "application/json; charset=utf-8"
        default: return "application/octet-stream"
        }
    }
}

@MainActor
final class SynapseWebView: WKWebView {
    var onNativeFileDrop: (([[String: Any]]) -> Void)?

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        registerForDraggedTypes([.fileURL])
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        registerForDraggedTypes([.fileURL])
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if sender.draggingPasteboard.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) {
            return .copy
        }
        return super.draggingEntered(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        guard let urls = sender.draggingPasteboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL], !urls.isEmpty else {
            return super.performDragOperation(sender)
        }

        let fm = FileManager.default
        var dropped: [[String: Any]] = []
        for url in urls.prefix(12) {
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: url.path, isDirectory: &isDir) else { continue }
            let ext = url.pathExtension.lowercased()
            var entry: [String: Any] = [
                "path": url.path,
                "name": url.lastPathComponent,
                "isDirectory": isDir.boolValue,
                "ext": ext,
            ]
            if !isDir.boolValue && ["png", "jpg", "jpeg", "webp", "gif"].contains(ext) {
                if let attrs = try? fm.attributesOfItem(atPath: url.path),
                   let sz = attrs[.size] as? Int, sz <= 12 * 1024 * 1024,
                   let data = try? Data(contentsOf: url) {
                    let mime = ext == "jpg" || ext == "jpeg" ? "image/jpeg" : ext == "webp" ? "image/webp" : ext == "gif" ? "image/gif" : "image/png"
                    entry["mimeType"] = mime
                    entry["dataBase64"] = data.base64EncodedString()
                }
            }
            dropped.append(entry)
        }

        if !dropped.isEmpty {
            onNativeFileDrop?(dropped)
            return true
        }
        return super.performDragOperation(sender)
    }
}

@MainActor
final class SynapseAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    private var mainWindow: NSWindow!
    private var webView: SynapseWebView!
    private var statusItem: NSStatusItem!
    private var daemonStatusMenuItem: NSMenuItem!
    private var trayTimer: Timer?
    private var allowTerminate = false
    private var lastTitlebarClickAt: TimeInterval = 0
    private var lastTitlebarClickLoc: NSPoint = .zero
    private var lastZoomToggleAt: TimeInterval = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        if let iconURL = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
           let iconImg = NSImage(contentsOf: iconURL) {
            NSApp.applicationIconImage = iconImg
        }

        setupApplicationMenu()
        setupStatusBarTray()
        setupMainWindow()

        Task {
            _ = await DaemonSupervisor.shared.ensureRunningAndBootstrap(autoLaunch: true)
            await refreshTrayStatus()
        }

        trayTimer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                await self?.refreshTrayStatus()
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        allowTerminate = true
        NativeVoiceRecorder.shared.cancelRecording()
        return .terminateNow
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if allowTerminate {
            return true
        }
        // Keep running in macOS menu bar tray (24x7 IM gateways & workflows stay alive!)
        sender.orderOut(nil)
        return false
    }

    private func resolveWebRootURL() -> URL {
        if let resURL = Bundle.main.resourceURL {
            let bundled = resURL.appendingPathComponent("web", isDirectory: true)
            if FileManager.default.fileExists(atPath: bundled.appendingPathComponent("index.html").path) {
                return bundled
            }
        }
        let fallback = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
            .appendingPathComponent("packages/agent-app/dist/web", isDirectory: true)
        return fallback
    }

    private func setupMainWindow() {
        let frame = NSRect(x: 0, y: 0, width: 1360, height: 860)
        let window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "VeloSwarm"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = false
        window.minSize = NSSize(width: 960, height: 640)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.delegate = self
        if !window.setFrameUsingName("VeloSwarmMainWindow") {
            window.center()
        }
        window.setFrameAutosaveName("VeloSwarmMainWindow")

        // Authentic macOS Vibrancy container behind transparent WKWebView
        let vibrancy = NSVisualEffectView(frame: frame)
        vibrancy.autoresizingMask = [.width, .height]
        vibrancy.blendingMode = .behindWindow
        vibrancy.material = .underWindowBackground
        vibrancy.state = .active

        let cfg = WKWebViewConfiguration()
        cfg.setURLSchemeHandler(SynapseSchemeHandler(webRootURL: resolveWebRootURL()), forURLScheme: kAppScheme)
        cfg.userContentController.add(self, name: "synapseNative")
        let diagScriptSrc = """
        (function(){
          function send(kind, msg){
            try{
              window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.synapseNative &&
                window.webkit.messageHandlers.synapseNative.postMessage({ action: 'logWebView', payload: { kind: kind, message: String(msg || '') } });
            }catch(_){}
          }
          window.addEventListener('error', function(e){
            if (e && e.target && e.target !== window) {
              var t = e.target;
              send('resource-error', (t.tagName || 'EL') + ' src=' + (t.src || t.href || ''));
            } else {
              send('window-error', (e && e.message ? e.message : 'unknown') + ' @ ' + (e && e.filename ? e.filename + ':' + e.lineno : ''));
            }
          }, true);
          window.addEventListener('unhandledrejection', function(e){
            var r = e && e.reason;
            send('unhandledrejection', r && r.stack ? r.stack : String(r));
          });
          setTimeout(function(){
            var root = document.getElementById('app-root');
            if (!root || root.childElementCount === 0) {
              send('boot-empty', 'readyState=' + document.readyState + ' rootChildren=' + (root ? root.childElementCount : -1));
            }
          }, 3000);
        })();
        """
        cfg.userContentController.addUserScript(WKUserScript(source: diagScriptSrc, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")

        let wv = SynapseWebView(frame: vibrancy.bounds, configuration: cfg)
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = self
        wv.setValue(false, forKey: "drawsBackground")
        wv.onNativeFileDrop = { [weak self] items in
            self?.dispatchNativeDrop(items)
        }

        vibrancy.addSubview(wv)
        window.contentView = vibrancy

        self.webView = wv
        self.mainWindow = window

        let bundleBuild = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String) ?? kAppVersion
        let cacheVersionKey = "VeloSwarmWebCacheBuild"
        let prevBuild = UserDefaults.standard.string(forKey: cacheVersionKey)
        if prevBuild != bundleBuild {
            UserDefaults.standard.set(bundleBuild, forKey: cacheVersionKey)
            let cacheTypes: Set<String> = [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache]
            WKWebsiteDataStore.default().removeData(ofTypes: cacheTypes, modifiedSince: .distantPast) { [weak wv] in
                if let startURL = URL(string: "\(kAppOrigin)/") {
                    wv?.load(URLRequest(url: startURL))
                }
            }
        } else if let startURL = URL(string: "\(kAppOrigin)/") {
            wv.load(URLRequest(url: startURL))
        }

        showMainWindow()
    }

    private func showMainWindow() {
        mainWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func setupApplicationMenu() {
        let mainMenu = NSMenu()

        // 1. VeloSwarm app menu
        let appItem = NSMenuItem()
        mainMenu.addItem(appItem)
        let appMenu = NSMenu(title: "VeloSwarm")
        appMenu.addItem(withTitle: "关于 VeloSwarm", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        let prefsItem = NSMenuItem(title: "设置...", action: #selector(menuOpenSettings), keyEquivalent: ",")
        prefsItem.target = self
        appMenu.addItem(prefsItem)
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "隐藏 VeloSwarm", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(NSMenuItem.separator())
        let quitItem = NSMenuItem(title: "退出 VeloSwarm", action: #selector(menuQuitApp), keyEquivalent: "q")
        quitItem.target = self
        appMenu.addItem(quitItem)
        appItem.submenu = appMenu

        // 2. File menu
        let fileItem = NSMenuItem()
        mainMenu.addItem(fileItem)
        let fileMenu = NSMenu(title: "文件")
        let newChatItem = NSMenuItem(title: "新建对话", action: #selector(menuNewChat), keyEquivalent: "n")
        newChatItem.target = self
        fileMenu.addItem(newChatItem)
        let newProjItem = NSMenuItem(title: "新建本地项目 / 仓库...", action: #selector(menuNewProject), keyEquivalent: "N")
        newProjItem.target = self
        fileMenu.addItem(newProjItem)
        let cmdPaletteItem = NSMenuItem(title: "快速命令面板...", action: #selector(menuCommandPalette), keyEquivalent: "k")
        cmdPaletteItem.target = self
        fileMenu.addItem(cmdPaletteItem)
        let slashMenuItem = NSMenuItem(title: "斜杠命令与技能...", action: #selector(menuOpenSlashCommands), keyEquivalent: "/")
        slashMenuItem.target = self
        fileMenu.addItem(slashMenuItem)
        let voiceItem = NSMenuItem(title: "语音听写（开始/停止）", action: #selector(menuToggleVoice), keyEquivalent: "V")
        voiceItem.target = self
        fileMenu.addItem(voiceItem)
        let switchWsItem = NSMenuItem(title: "切换本地工作区...", action: #selector(menuSwitchWorkspace), keyEquivalent: "W")
        switchWsItem.target = self
        fileMenu.addItem(switchWsItem)
        let mountItem = NSMenuItem(title: "打开/挂载本地文件夹...", action: #selector(menuMountWorkspace), keyEquivalent: "o")
        mountItem.target = self
        fileMenu.addItem(mountItem)
        fileMenu.addItem(NSMenuItem.separator())
        fileMenu.addItem(withTitle: "关闭窗口（最小化到托盘）", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileItem.submenu = fileMenu

        // 3. Edit menu (essential for Cmd+C/V/X/A/Z and screenshot paste inside WKWebView!)
        let editItem = NSMenuItem()
        mainMenu.addItem(editItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        // 4. View menu
        let viewItem = NSMenuItem()
        mainMenu.addItem(viewItem)
        let viewMenu = NSMenu(title: "显示")
        let sidebarItem = NSMenuItem(title: "切换侧边栏", action: #selector(menuToggleSidebar), keyEquivalent: "\\")
        sidebarItem.target = self
        viewMenu.addItem(sidebarItem)
        let themeItem = NSMenuItem(title: "切换亮/暗外观", action: #selector(menuToggleAppearance), keyEquivalent: "L")
        themeItem.target = self
        viewMenu.addItem(themeItem)
        let reloadItem = NSMenuItem(title: "刷新界面", action: #selector(menuReloadUI), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)
        viewItem.submenu = viewMenu

        // 5. Window menu
        let winItem = NSMenuItem()
        mainMenu.addItem(winItem)
        let winMenu = NSMenu(title: "窗口")
        winMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        winItem.submenu = winMenu

        NSApp.mainMenu = mainMenu
    }

    private func makeMenuBarSynapseIcon() -> NSImage {
        // 18x18 template silhouette matching Logo #4 (Swiss Swarm Matrix):
        // 3 parallel tilted swarm capsules + corner scout dots
        let size = NSSize(width: 18, height: 18)
        let img = NSImage(size: size, flipped: false) { _ in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            ctx.setAllowsAntialiasing(true)
            ctx.setStrokeColor(NSColor.labelColor.cgColor)
            ctx.setFillColor(NSColor.labelColor.cgColor)
            ctx.setLineCap(.round)
            ctx.setLineWidth(2.35)

            // Three parallel +60 deg swarm capsules
            let bars: [(CGPoint, CGPoint)] = [
                (CGPoint(x: 4.6, y: 6.8), CGPoint(x: 7.4, y: 11.6)),
                (CGPoint(x: 7.7, y: 5.5), CGPoint(x: 10.6, y: 10.5)),
                (CGPoint(x: 10.8, y: 4.3), CGPoint(x: 13.6, y: 9.1)),
            ]
            for (a, b) in bars {
                ctx.move(to: a)
                ctx.addLine(to: b)
            }
            ctx.strokePath()

            // Corner swarm micro-nodes (lead dot slightly larger)
            let dots: [(CGFloat, CGFloat, CGFloat)] = [
                (13.2, 12.7, 1.45),
                (10.0, 14.3, 1.05),
                (5.2, 14.0, 0.95),
                (14.8, 10.0, 1.00),
                (4.6, 3.8, 0.95),
                (8.0, 2.7, 0.95),
            ]
            for (x, y, r) in dots {
                ctx.fillEllipse(in: CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2))
            }
            return true
        }
        img.isTemplate = true
        return img
    }

    private func setupStatusBarTray() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = statusItem.button {
            btn.image = makeMenuBarSynapseIcon()
            btn.imagePosition = .imageLeading
            btn.title = "VeloSwarm"
            btn.toolTip = "VeloSwarm — 迅如蜂群"
        }

        let menu = NSMenu()
        daemonStatusMenuItem = NSMenuItem(title: "VeloSwarm Daemon: 检测中...", action: nil, keyEquivalent: "")
        daemonStatusMenuItem.isEnabled = false
        menu.addItem(daemonStatusMenuItem)
        menu.addItem(NSMenuItem.separator())

        let showItem = NSMenuItem(title: "打开 VeloSwarm 主窗口", action: #selector(trayShowWindow), keyEquivalent: "")
        showItem.target = self
        menu.addItem(showItem)

        let newItem = NSMenuItem(title: "新建对话", action: #selector(menuNewChat), keyEquivalent: "")
        newItem.target = self
        menu.addItem(newItem)

        let restartItem = NSMenuItem(title: "重启 VeloSwarm Daemon", action: #selector(trayRestartDaemon), keyEquivalent: "")
        restartItem.target = self
        menu.addItem(restartItem)

        menu.addItem(NSMenuItem.separator())
        let quitItem = NSMenuItem(title: "退出 VeloSwarm", action: #selector(menuQuitApp), keyEquivalent: "")
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
    }

    private func refreshTrayStatus() async {
        let info = DaemonSupervisor.shared.readStateFile()
        let baseURL = DaemonSupervisor.shared.resolveDaemonBaseURL(info)
        if let health = await DaemonSupervisor.shared.probeHealth(baseURL: baseURL, token: info?.token, timeoutSec: 1.5) {
            let count = health.workspaceCount ?? 0
            daemonStatusMenuItem.title = "VeloSwarm Daemon: 在线 (v\(health.version ?? kAppVersion) · \(count) 个工作区)"
        } else {
            daemonStatusMenuItem.title = "VeloSwarm Daemon: 离线"
        }
    }

    private func dispatchMenuAction(_ action: String) {
        let js = "window.dispatchEvent(new CustomEvent('synapse:menu', { detail: { action: '\(action)' } }));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    @objc private func trayShowWindow() { showMainWindow() }
    @objc private func menuOpenSettings() { showMainWindow(); dispatchMenuAction("open-settings") }
    @objc private func menuNewChat() { showMainWindow(); dispatchMenuAction("new-chat") }
    @objc private func menuNewProject() { showMainWindow(); dispatchMenuAction("new-project") }
    @objc private func menuCommandPalette() { showMainWindow(); dispatchMenuAction("open-command-palette") }
    @objc private func menuOpenSlashCommands() { showMainWindow(); dispatchMenuAction("open-slash") }
    @objc private func menuToggleVoice() { showMainWindow(); dispatchMenuAction("toggle-voice") }
    @objc private func menuSwitchWorkspace() { showMainWindow(); dispatchMenuAction("open-workspace-switcher") }
    @objc private func menuMountWorkspace() { showMainWindow(); dispatchMenuAction("mount-workspace") }
    @objc private func menuToggleSidebar() { dispatchMenuAction("toggle-sidebar") }
    @objc private func menuToggleAppearance() { dispatchMenuAction("toggle-appearance") }
    @objc private func menuReloadUI() { webView?.reload() }
    @objc private func trayRestartDaemon() {
        Task {
            daemonStatusMenuItem.title = "VeloSwarm Daemon: 正在重启..."
            _ = await DaemonSupervisor.shared.restartDaemon()
            await refreshTrayStatus()
            dispatchMenuAction("daemon-reconnected")
        }
    }
    @objc private func menuQuitApp() {
        allowTerminate = true
        NSApp.terminate(nil)
    }

    // ========================================================================
    // Native Swift <-> JS Bridge (window.webkit.messageHandlers.synapseNative)
    // ========================================================================

    private func performTitlebarDoubleClickAction() {
        let now = ProcessInfo.processInfo.systemUptime
        if now - lastZoomToggleAt < 0.25 {
            return
        }
        lastZoomToggleAt = now
        let pref = UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") ?? "Maximize"
        switch pref {
        case "Minimize":
            mainWindow.miniaturize(nil)
        case "None":
            break
        default:
            mainWindow.zoom(nil)
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }
        let callId = body["id"] as? String ?? ""
        let payload = body["payload"] as? [String: Any] ?? [:]

        switch action {
        case "logWebView":
            let kind = payload["kind"] as? String ?? "info"
            let msg = payload["message"] as? String ?? ""
            appendAppDiagLog("WEBVIEW[\(kind)] \(msg)")
            return

        case "startWindowDrag":
            let now = ProcessInfo.processInfo.systemUptime
            let loc = NSEvent.mouseLocation
            let clickInterval = max(0.35, NSEvent.doubleClickInterval)
            let curEvt = NSApp.currentEvent
            let safeClickCount: Int
            if let evt = curEvt {
                switch evt.type {
                case .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp:
                    safeClickCount = evt.clickCount
                default:
                    safeClickCount = 1
                }
            } else {
                safeClickCount = 1
            }
            let isDoubleClick =
                safeClickCount >= 2 ||
                (now - lastTitlebarClickAt <= clickInterval &&
                    hypot(loc.x - lastTitlebarClickLoc.x, loc.y - lastTitlebarClickLoc.y) <= 8.0)

            if isDoubleClick {
                lastTitlebarClickAt = 0
                performTitlebarDoubleClickAction()
            } else {
                let dragEvent: NSEvent?
                if let evt = curEvt, (evt.type == .leftMouseDown || evt.type == .leftMouseDragged) {
                    dragEvent = evt
                } else if (NSEvent.pressedMouseButtons & 1) != 0 {
                    let winPt = mainWindow.convertPoint(fromScreen: loc)
                    dragEvent = NSEvent.mouseEvent(
                        with: .leftMouseDown,
                        location: winPt,
                        modifierFlags: NSEvent.modifierFlags,
                        timestamp: now,
                        windowNumber: mainWindow.windowNumber,
                        context: nil,
                        eventNumber: 0,
                        clickCount: 1,
                        pressure: 1.0
                    )
                } else {
                    dragEvent = nil
                }

                if let evt = dragEvent {
                    let frameBefore = mainWindow.frame
                    mainWindow.performDrag(with: evt)
                    let frameAfter = mainWindow.frame
                    if NSEqualRects(frameBefore, frameAfter) {
                        lastTitlebarClickAt = ProcessInfo.processInfo.systemUptime
                        lastTitlebarClickLoc = NSEvent.mouseLocation
                    } else {
                        lastTitlebarClickAt = 0
                    }
                } else {
                    lastTitlebarClickAt = now
                    lastTitlebarClickLoc = loc
                }
            }
            resolveBridge(callId, result: ["ok": true])

        case "toggleWindowZoom":
            lastTitlebarClickAt = 0
            performTitlebarDoubleClickAction()
            resolveBridge(callId, result: ["ok": true])

        case "setAppearance":
            let mode = payload["mode"] as? String ?? "system"
            if mode == "light" {
                mainWindow.appearance = NSAppearance(named: .aqua)
            } else if mode == "dark" {
                mainWindow.appearance = NSAppearance(named: .darkAqua)
            } else {
                mainWindow.appearance = nil
            }
            resolveBridge(callId, result: ["ok": true])

        case "pickFolder":
            NSApp.activate(ignoringOtherApps: true)
            let panel = NSOpenPanel()
            panel.canChooseFiles = false
            panel.canChooseDirectories = true
            panel.allowsMultipleSelection = false
            panel.canCreateDirectories = true
            panel.prompt = "切换并挂载"
            panel.message = "选择任意本地项目目录、代码仓库或 Obsidian 知识库作为工作区"
            panel.beginSheetModal(for: mainWindow) { [weak self] resp in
                if resp == .OK, let path = panel.url?.path {
                    self?.resolveBridge(callId, result: ["path": path])
                } else {
                    self?.resolveBridge(callId, result: ["path": NSNull()])
                }
            }

        case "pickFile":
            let panel = NSOpenPanel()
            panel.canChooseFiles = true
            panel.canChooseDirectories = false
            panel.allowsMultipleSelection = false
            panel.prompt = "导入文件"
            if let exts = payload["extensions"] as? [String], !exts.isEmpty {
                panel.allowedContentTypes = exts.compactMap { UTType(filenameExtension: $0) }
            }
            panel.beginSheetModal(for: mainWindow) { [weak self] resp in
                guard resp == .OK, let fileURL = panel.url else {
                    self?.resolveBridge(callId, result: ["path": NSNull()])
                    return
                }
                let text = (try? String(contentsOf: fileURL, encoding: .utf8)) ?? ""
                self?.resolveBridge(callId, result: [
                    "path": fileURL.path,
                    "name": fileURL.lastPathComponent,
                    "content": text,
                ])
            }

        case "authenticateBiometrics":
            let reason = (payload["reason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let localizedReason = (reason?.isEmpty == false)
                ? reason!
                : "验证你的 Mac 指纹或系统密码以继续敏感操作"
            let context = LAContext()
            var authError: NSError?
            if context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) {
                let biometryName: String
                switch context.biometryType {
                case .touchID: biometryName = "touchid"
                case .faceID: biometryName = "faceid"
                case .opticID: biometryName = "opticid"
                default: biometryName = "passcode"
                }
                NSApp.activate(ignoringOtherApps: true)
                context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: localizedReason) { [weak self] success, evalError in
                    DispatchQueue.main.async {
                        if success {
                            self?.resolveBridge(callId, result: [
                                "ok": true,
                                "method": biometryName,
                            ])
                        } else {
                            let errMsg = evalError?.localizedDescription ?? "身份验证已取消"
                            self?.resolveBridge(callId, result: [
                                "ok": false,
                                "cancelled": true,
                                "error": errMsg,
                            ])
                        }
                    }
                }
            } else {
                resolveBridge(callId, result: [
                    "ok": false,
                    "unavailable": true,
                    "error": authError?.localizedDescription ?? "当前 Mac 未启用 Touch ID 或系统密码验证",
                ])
            }

        case "saveFile":
            NSApp.activate(ignoringOtherApps: true)
            let defaultName = (payload["defaultName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let content = payload["content"] as? String ?? ""
            let panel = NSSavePanel()
            panel.canCreateDirectories = true
            panel.allowsOtherFileTypes = true
            panel.nameFieldStringValue = (defaultName?.isEmpty == false) ? defaultName! : "velovault-export.json"
            panel.prompt = "导出保存"
            if let exts = payload["extensions"] as? [String], !exts.isEmpty {
                let standardTypes = exts.compactMap { ext -> UTType? in
                    let t = UTType(filenameExtension: ext)
                    // Avoid dynamic UTType (e.g. .enc) which causes NSSavePanel to append duplicate ".enc.enc"
                    if let t = t, !t.isDynamic { return t }
                    return nil
                }
                if !standardTypes.isEmpty {
                    panel.allowedContentTypes = standardTypes
                }
            }
            panel.beginSheetModal(for: mainWindow) { [weak self] resp in
                guard resp == .OK, let fileURL = panel.url else {
                    self?.resolveBridge(callId, result: ["ok": false, "cancelled": true])
                    return
                }
                do {
                    try content.write(to: fileURL, atomically: true, encoding: .utf8)
                    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
                    self?.resolveBridge(callId, result: [
                        "ok": true,
                        "path": fileURL.path,
                        "name": fileURL.lastPathComponent,
                    ])
                } catch {
                    self?.resolveBridge(callId, result: [
                        "ok": false,
                        "error": error.localizedDescription,
                    ])
                }
            }

        case "revealInFinder":
            if let target = payload["path"] as? String, !target.isEmpty {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: target)])
            }
            resolveBridge(callId, result: ["ok": true])

        case "openExternal":
            if let urlStr = payload["url"] as? String, let url = URL(string: urlStr) {
                NSWorkspace.shared.open(url)
            }
            resolveBridge(callId, result: ["ok": true])

        case "copyText":
            if let text = payload["text"] as? String {
                let pb = NSPasteboard.general
                pb.clearContents()
                pb.setString(text, forType: .string)
            }
            resolveBridge(callId, result: ["ok": true])

        case "saveClipboardImage":
            let basePath = payload["workspaceBasePath"] as? String ?? ""
            let dataBase64 = payload["dataBase64"] as? String ?? ""
            let mimeType = payload["mimeType"] as? String ?? "image/png"
            let rawName = payload["name"] as? String ?? "screenshot.png"
            let ext = mimeType.contains("jpeg") ? "jpg" : mimeType.contains("webp") ? "webp" : "png"
            if let bytes = Data(base64Encoded: dataBase64) {
                let attachDir: URL
                let relPrefix: String
                if !basePath.isEmpty {
                    attachDir = URL(fileURLWithPath: basePath).appendingPathComponent("_synapse_bridge/attachments", isDirectory: true)
                    relPrefix = "_synapse_bridge/attachments"
                } else {
                    attachDir = DaemonSupervisor.shared.stateDirURL.appendingPathComponent("attachments", isDirectory: true)
                    relPrefix = "attachments"
                }
                try? FileManager.default.createDirectory(at: attachDir, withIntermediateDirectories: true)
                let id = "img_\(Int(Date().timeIntervalSince1970))_\(Int.random(in: 1000...9999))"
                let fileName = "\(id).\(ext)"
                let destURL = attachDir.appendingPathComponent(fileName)
                try? bytes.write(to: destURL)
                resolveBridge(callId, result: [
                    "id": id,
                    "name": rawName,
                    "mimeType": mimeType,
                    "absPath": destURL.path,
                    "relPath": "\(relPrefix)/\(fileName)",
                    "sizeBytes": bytes.count,
                ])
            } else {
                resolveBridge(callId, result: ["error": "Invalid base64 image"])
            }

        case "restartDaemon":
            Task { [weak self] in
                let ok = await DaemonSupervisor.shared.restartDaemon()
                await self?.refreshTrayStatus()
                self?.resolveBridge(callId, result: ["ok": ok])
            }

        case "notify":
            let title = (payload["title"] as? String ?? "VeloSwarm").replacingOccurrences(of: "\"", with: "'")
            let text = (payload["message"] as? String ?? "").replacingOccurrences(of: "\"", with: "'")
            if !mainWindow.isKeyWindow || !mainWindow.isVisible {
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
                proc.arguments = ["-e", "display notification \"\(text)\" with title \"\(title)\""]
                try? proc.run()
            }
            resolveBridge(callId, result: ["ok": true])

        case "setDockBadge":
            let count = payload["count"] as? Int ?? 0
            NSApp.dockTile.badgeLabel = count > 0 ? "\(count)" : nil
            resolveBridge(callId, result: ["ok": true])

        case "getLaunchAtLogin":
            let plistURL = launchAgentPlistURL()
            resolveBridge(callId, result: ["enabled": FileManager.default.fileExists(atPath: plistURL.path), "path": plistURL.path])

        case "setLaunchAtLogin":
            let enabled = payload["enabled"] as? Bool ?? false
            let ok = configureLaunchAgent(enabled: enabled)
            resolveBridge(callId, result: ["ok": ok, "enabled": FileManager.default.fileExists(atPath: launchAgentPlistURL().path)])

        case "listSkills":
            let wsBase = payload["workspaceBasePath"] as? String ?? ""
            let result = AppSkillsStore.shared.listSkillsResponse(workspaceBasePath: wsBase)
            resolveBridge(callId, result: result)

        case "saveSkill":
            let name = payload["name"] as? String ?? ""
            let slug = payload["slug"] as? String ?? ""
            let desc = payload["description"] as? String ?? ""
            let argHint = payload["argumentHint"] as? String ?? ""
            let prompt = payload["prompt"] as? String ?? ""
            let origPath = payload["originalPath"] as? String ?? ""
            let wsBase = payload["workspaceBasePath"] as? String ?? ""
            let result = AppSkillsStore.shared.saveSkill(
                name: name,
                slug: slug,
                description: desc,
                argumentHint: argHint,
                prompt: prompt,
                originalPath: origPath,
                workspaceBasePath: wsBase
            )
            resolveBridge(callId, result: result)

        case "deleteSkill":
            let targetPath = payload["path"] as? String ?? ""
            let skillId = payload["id"] as? String ?? ""
            let wsBase = payload["workspaceBasePath"] as? String ?? ""
            let result = AppSkillsStore.shared.deleteSkill(path: targetPath, id: skillId, workspaceBasePath: wsBase)
            resolveBridge(callId, result: result)

        case "toggleSkill":
            let skillId = payload["id"] as? String ?? ""
            let enabled = payload["enabled"] as? Bool ?? true
            let ok = AppSkillsStore.shared.setSkillEnabled(id: skillId, enabled: enabled)
            resolveBridge(callId, result: ["ok": ok, "id": skillId, "enabled": enabled])

        case "importSkillFile":
            let wsBase = payload["workspaceBasePath"] as? String ?? ""
            let panel = NSOpenPanel()
            panel.canChooseFiles = true
            panel.canChooseDirectories = true
            panel.allowsMultipleSelection = false
            panel.prompt = "导入技能到 VeloSwarm"
            panel.message = "选择 Markdown 技能文件 (.md) 或包含 SKILL.md 的技能文件夹"
            panel.beginSheetModal(for: mainWindow) { [weak self] resp in
                guard resp == .OK, let chosenURL = panel.url else {
                    self?.resolveBridge(callId, result: ["ok": false, "cancelled": true])
                    return
                }
                let result = AppSkillsStore.shared.importSkill(from: chosenURL, workspaceBasePath: wsBase)
                self?.resolveBridge(callId, result: result)
            }

        case "openSkillsFolder":
            let dir = AppSkillsStore.shared.ensureUserSkillsDir()
            NSWorkspace.shared.open(dir)
            resolveBridge(callId, result: ["ok": true, "path": dir.path])

        case "createProjectFolder":
            let parentDir = (payload["parentDir"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawName = (payload["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let template = (payload["template"] as? String ?? "code-repo").trimmingCharacters(in: .whitespacesAndNewlines)
            let initGit = payload["initGit"] as? Bool ?? (template == "code-repo")
            let desc = (payload["description"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let res = createLocalProjectDirectory(
                parentDir: parentDir,
                rawName: rawName,
                template: template,
                initGit: initGit,
                description: desc
            )
            resolveBridge(callId, result: res)

        case "startVoiceRecording":
            Task { @MainActor [weak self] in
                guard let self else { return }
                let res = await NativeVoiceRecorder.shared.startRecording { [weak self] level, elapsedMs in
                    let js = String(
                        format: "window.dispatchEvent(new CustomEvent('synapse:voice-level', { detail: { level: %.3f, elapsedMs: %d } }));",
                        level,
                        elapsedMs
                    )
                    self?.webView?.evaluateJavaScript(js, completionHandler: nil)
                }
                self.resolveBridge(callId, result: res)
            }

        case "stopVoiceRecording":
            let res = NativeVoiceRecorder.shared.stopRecording()
            resolveBridge(callId, result: res)

        case "snapshotVoiceRecording":
            let res = NativeVoiceRecorder.shared.snapshotRecordingAudio()
            resolveBridge(callId, result: res)

        case "cancelVoiceRecording":
            NativeVoiceRecorder.shared.cancelRecording()
            resolveBridge(callId, result: ["ok": true])

        case "transcribeWavLocal":
            let b64 = payload["audioBase64"] as? String ?? ""
            let lang = payload["language"] as? String ?? "zh"
            Task { @MainActor [weak self] in
                let res = await NativeVoiceRecorder.shared.transcribeLocalWhisper(audioBase64: b64, language: lang)
                self?.resolveBridge(callId, result: res)
            }

        case "openMicPrivacySettings":
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") {
                NSWorkspace.shared.open(url)
            }
            resolveBridge(callId, result: ["ok": true])

        default:
            resolveBridge(callId, result: ["error": "Unknown native action: \(action)"])
        }
    }

    private func launchAgentPlistURL() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/com.synapse.agent-daemon.plist")
    }

    private func createLocalProjectDirectory(
        parentDir: String,
        rawName: String,
        template: String,
        initGit: Bool,
        description: String
    ) -> [String: Any] {
        let fm = FileManager.default
        let cleanName = rawName
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: "\\", with: "-")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty, cleanName != ".", cleanName != "..", !cleanName.contains("..") else {
            return ["ok": false, "error": "请输入有效的项目或仓库名称"]
        }
        let baseURL: URL
        if parentDir.isEmpty {
            baseURL = fm.homeDirectoryForCurrentUser.appendingPathComponent("Documents", isDirectory: true)
        } else {
            baseURL = URL(fileURLWithPath: parentDir, isDirectory: true).standardizedFileURL
        }
        var isBaseDir: ObjCBool = false
        guard fm.fileExists(atPath: baseURL.path, isDirectory: &isBaseDir), isBaseDir.boolValue else {
            return ["ok": false, "error": "父目录不存在：\(baseURL.path)"]
        }

        let targetURL = baseURL.appendingPathComponent(cleanName, isDirectory: true).standardizedFileURL
        guard targetURL.path.hasPrefix(baseURL.path + "/") else {
            return ["ok": false, "error": "非法路径"]
        }
        if fm.fileExists(atPath: targetURL.path) {
            let existing = (try? fm.contentsOfDirectory(atPath: targetURL.path)) ?? []
            if !existing.isEmpty {
                return ["ok": false, "error": "目标目录已存在且非空：\(targetURL.path)"]
            }
        }

        do {
            try fm.createDirectory(at: targetURL, withIntermediateDirectories: true)
            let subtitle = description.isEmpty ? "由 VeloSwarm 创建的本地工作区。" : description
            if template == "code-repo" {
                let readme = "# \(cleanName)\n\n\(subtitle)\n\n## 快速开始\n\n- 使用 VeloSwarm 的 `/plan`、`/swarm`、`/goal` 编排开发任务\n- 使用 `/code-review` 审阅核心改动\n"
                try readme.write(to: targetURL.appendingPathComponent("README.md"), atomically: true, encoding: .utf8)
                let gitignore = ".DS_Store\nnode_modules/\ndist/\n.env\n.env.local\n_synapse_bridge/\n"
                try gitignore.write(to: targetURL.appendingPathComponent(".gitignore"), atomically: true, encoding: .utf8)
                let agentsMd = "# \(cleanName) — Agent Instructions\n\n\(subtitle)\n\n## Conventions\n- Keep changes minimal, tested, and cleanly structured.\n"
                try agentsMd.write(to: targetURL.appendingPathComponent("AGENTS.md"), atomically: true, encoding: .utf8)
            } else if template == "knowledge-vault" {
                let readme = "# \(cleanName)\n\n\(subtitle)\n\n- [[00-收件箱]]\n- [[01-项目规划]]\n- [[02-规范与长期记忆]]\n"
                try readme.write(to: targetURL.appendingPathComponent("README.md"), atomically: true, encoding: .utf8)
                let inbox = "# 00-收件箱\n\n随时记录灵感、待办与外部剪藏。\n\n- [ ] 整理首批核心主题\n"
                try inbox.write(to: targetURL.appendingPathComponent("00-收件箱.md"), atomically: true, encoding: .utf8)
                let plan = "# 01-项目规划\n\n## 目标\n\(subtitle)\n\n## 里程碑\n- [ ] Phase 1：搭建核心框架\n"
                try plan.write(to: targetURL.appendingPathComponent("01-项目规划.md"), atomically: true, encoding: .utf8)
                let mem = "---\nsynapse_pin: true\n---\n\n# 02-规范与长期记忆\n\n记录本工作区的核心原则、术语约定与长期上下文。\n"
                try mem.write(to: targetURL.appendingPathComponent("02-规范与长期记忆.md"), atomically: true, encoding: .utf8)
            }
        } catch {
            return ["ok": false, "error": "创建项目目录失败：\(error.localizedDescription)"]
        }

        var gitInitialized = false
        if initGit {
            let gitBin = "/usr/bin/git"
            if fm.isExecutableFile(atPath: gitBin) {
                let p = Process()
                p.executableURL = URL(fileURLWithPath: gitBin)
                p.currentDirectoryURL = targetURL
                p.arguments = ["init", "-b", "main"]
                p.standardOutput = FileHandle.nullDevice
                p.standardError = FileHandle.nullDevice
                try? p.run()
                p.waitUntilExit()
                if p.terminationStatus == 0 {
                    gitInitialized = true
                } else {
                    let p2 = Process()
                    p2.executableURL = URL(fileURLWithPath: gitBin)
                    p2.currentDirectoryURL = targetURL
                    p2.arguments = ["init"]
                    p2.standardOutput = FileHandle.nullDevice
                    p2.standardError = FileHandle.nullDevice
                    try? p2.run()
                    p2.waitUntilExit()
                    gitInitialized = (p2.terminationStatus == 0)
                }
            }
        }

        let kind = (template == "code-repo" || gitInitialized) ? "vscode" : "folder"
        return [
            "ok": true,
            "path": targetURL.path,
            "name": cleanName,
            "kind": kind,
            "gitInitialized": gitInitialized,
        ]
    }

    private func configureLaunchAgent(enabled: Bool) -> Bool {
        let fm = FileManager.default
        let plistURL = launchAgentPlistURL()
        if !enabled {
            if fm.fileExists(atPath: plistURL.path) {
                let unload = Process()
                unload.executableURL = URL(fileURLWithPath: "/bin/launchctl")
                unload.arguments = ["unload", plistURL.path]
                try? unload.run()
                unload.waitUntilExit()
                try? fm.removeItem(at: plistURL)
            }
            return true
        }
        guard let nodeBin = DaemonSupervisor.shared.findNodeBinary(),
              let script = DaemonSupervisor.shared.findDaemonScript() else {
            return false
        }
        let logDir = DaemonSupervisor.shared.stateDirURL.path
        try? fm.createDirectory(at: plistURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? fm.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        let xml = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
          <key>Label</key>
          <string>com.synapse.agent-daemon</string>
          <key>ProgramArguments</key>
          <array>
            <string>\(nodeBin)</string>
            <string>\(script)</string>
            <string>--port=\(kDefaultDaemonPort)</string>
          </array>
          <key>RunAtLoad</key>
          <true/>
          <key>KeepAlive</key>
          <true/>
          <key>StandardOutPath</key>
          <string>\(logDir)/daemon.log</string>
          <key>StandardErrorPath</key>
          <string>\(logDir)/daemon.log</string>
        </dict>
        </plist>
        """
        do {
            try xml.write(to: plistURL, atomically: true, encoding: .utf8)
            let load = Process()
            load.executableURL = URL(fileURLWithPath: "/bin/launchctl")
            load.arguments = ["load", "-w", plistURL.path]
            try? load.run()
            load.waitUntilExit()
            return true
        } catch {
            return false
        }
    }

    private func dispatchNativeDrop(_ items: [[String: Any]]) {
        guard let data = try? JSONSerialization.data(withJSONObject: items),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "window.dispatchEvent(new CustomEvent('synapse:native-drop', { detail: \(json) }));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func resolveBridge(_ callId: String, result: [String: Any]) {
        guard !callId.isEmpty else { return }
        guard let data = try? JSONSerialization.data(withJSONObject: result),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "window.__synapseNativeResolve && window.__synapseNativeResolve(\(jsonStringLiteral(callId)), \(json));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func jsonStringLiteral(_ str: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [str]),
              let arr = String(data: data, encoding: .utf8),
              arr.count >= 2 else {
            return "\"\""
        }
        return String(arr.dropFirst().dropLast())
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        appendAppDiagLog("NAV didFinish url=\(webView.url?.absoluteString ?? "nil")")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        appendAppDiagLog("NAV didFail error=\(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        appendAppDiagLog("NAV didFailProvisional error=\(error.localizedDescription)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        appendAppDiagLog("WEBVIEW process terminated")
    }

    // Intercept external links and open them in default browser instead of navigating away inside WKWebView
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        if let url = navigationAction.request.url,
           url.scheme == "http" || url.scheme == "https" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
}

// ============================================================================
// 5. Native In-App Skills Engine (100% inside VeloSwarm.app — ZERO 127.0.0.1)
// ============================================================================

@MainActor
final class AppSkillsStore {
    static let shared = AppSkillsStore()

    private let fm = FileManager.default

    var appSupportDir: URL {
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support", isDirectory: true)
        let target = base.appendingPathComponent("VeloSwarm", isDirectory: true)
        let legacy = base.appendingPathComponent("Synapse Agent", isDirectory: true)
        if !fm.fileExists(atPath: target.path), fm.fileExists(atPath: legacy.path) {
            try? fm.copyItem(at: legacy, to: target)
        }
        return target
    }

    var userSkillsDir: URL {
        appSupportDir.appendingPathComponent("skills", isDirectory: true)
    }

    var stateFileURL: URL {
        appSupportDir.appendingPathComponent("skills-state.json")
    }

    var bundleSkillsDir: URL? {
        if let resURL = Bundle.main.resourceURL {
            let dir = resURL.appendingPathComponent("skills", isDirectory: true)
            if fm.fileExists(atPath: dir.path) {
                return dir
            }
        }
        let devDir = URL(fileURLWithPath: fm.currentDirectoryPath)
            .appendingPathComponent("packages/agent-app/skills", isDirectory: true)
        return fm.fileExists(atPath: devDir.path) ? devDir : nil
    }

    @discardableResult
    func ensureUserSkillsDir() -> URL {
        try? fm.createDirectory(at: userSkillsDir, withIntermediateDirectories: true)
        return userSkillsDir
    }

    private func loadDisabledIds() -> Set<String> {
        guard let data = try? Data(contentsOf: stateFileURL),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = obj["disabledIds"] as? [String] else {
            return []
        }
        return Set(list)
    }

    private func saveDisabledIds(_ ids: Set<String>) -> Bool {
        try? fm.createDirectory(at: appSupportDir, withIntermediateDirectories: true)
        let payload: [String: Any] = ["version": 1, "disabledIds": Array(ids).sorted()]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted]) else {
            return false
        }
        do {
            try data.write(to: stateFileURL, options: .atomic)
            return true
        } catch {
            return false
        }
    }

    func setSkillEnabled(id: String, enabled: Bool) -> Bool {
        guard !id.isEmpty else { return false }
        var disabled = loadDisabledIds()
        if enabled {
            disabled.remove(id)
        } else {
            disabled.insert(id)
        }
        return saveDisabledIds(disabled)
    }

    private func normalizeSlug(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        while s.hasPrefix("/") { s.removeFirst() }
        var out = ""
        var prevDash = false
        for scalar in s.unicodeScalars {
            let okAscii = (scalar.value >= 97 && scalar.value <= 122)
                || (scalar.value >= 48 && scalar.value <= 57)
                || scalar.value == 95 || scalar.value == 45
            let okCjk = (scalar.value >= 0x4E00 && scalar.value <= 0x9FA5)
            if okAscii || okCjk {
                out.unicodeScalars.append(scalar)
                prevDash = (scalar.value == 45)
            } else if !prevDash && !out.isEmpty {
                out.append("-")
                prevDash = true
            }
        }
        while out.hasPrefix("-") { out.removeFirst() }
        while out.hasSuffix("-") { out.removeLast() }
        return out.isEmpty ? "custom-skill" : out
    }

    private func parseFrontmatter(_ raw: String) -> (meta: [String: String], body: String) {
        let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n")
        guard normalized.hasPrefix("---\n") else {
            return ([:], normalized.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        let rest = String(normalized.dropFirst(4))
        guard let endRange = rest.range(of: "\n---\n") ?? rest.range(of: "\n---") else {
            return ([:], normalized.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        let fmBlock = String(rest[..<endRange.lowerBound])
        let bodyPart = String(rest[endRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        var meta: [String: String] = [:]
        for line in fmBlock.components(separatedBy: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty || trimmed.hasPrefix("#") { continue }
            guard let colonIdx = trimmed.firstIndex(of: ":") else { continue }
            let key = String(trimmed[..<colonIdx]).trimmingCharacters(in: .whitespaces).lowercased()
            var val = String(trimmed[trimmed.index(after: colonIdx)...]).trimmingCharacters(in: .whitespaces)
            if (val.hasPrefix("\"") && val.hasSuffix("\"") && val.count >= 2)
                || (val.hasPrefix("'") && val.hasSuffix("'") && val.count >= 2) {
                val = String(val.dropFirst().dropLast())
            }
            if !key.isEmpty && !val.isEmpty {
                meta[key] = val
            }
        }
        return (meta, bodyPart)
    }

    func listSkillsResponse(workspaceBasePath: String) -> [String: Any] {
        let uDir = ensureUserSkillsDir()
        let bDir = bundleSkillsDir
        let skills = discoverAllSkills(workspaceBasePath: workspaceBasePath)
        return [
            "ok": true,
            "skillsDir": uDir.path,
            "bundleSkillsDir": bDir?.path ?? "",
            "skills": skills,
        ]
    }

    func discoverAllSkills(workspaceBasePath: String) -> [[String: Any]] {
        let disabledIds = loadDisabledIds()
        var results: [[String: Any]] = []
        var seenCmd = Set<String>()

        func appendFromMarkdown(
            raw: String,
            fallbackName: String,
            source: String,
            filePath: String,
            editable: Bool,
            deletable: Bool,
            cmdPrefix: String = ""
        ) {
            if results.count >= 160 { return }
            let parsed = parseFrontmatter(raw)
            let body = parsed.body
            if body.isEmpty { return }
            let meta = parsed.meta
            let name = meta["name"] ?? fallbackName
            let firstContentLine = body
                .components(separatedBy: "\n")
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .first { !$0.isEmpty && !$0.hasPrefix("#") } ?? ""
            let rawDesc = meta["description"] ?? meta["description_zh"] ?? (firstContentLine.isEmpty ? "Skill (\(fallbackName))" : String(firstContentLine.prefix(96)))
            let desc = String(rawDesc.prefix(160))
            let argHint = meta["argument-hint"] ?? meta["argumenthint"] ?? meta["args"] ?? ""
            let slug = normalizeSlug(meta["cmd"] ?? meta["slug"] ?? meta["name"] ?? fallbackName)
            let cmd = "/\(cmdPrefix.isEmpty ? "" : "\(cmdPrefix):")\(slug)"
            let cmdLower = cmd.lowercased()
            if seenCmd.contains(cmdLower) { return }
            seenCmd.insert(cmdLower)
            let id = "\(source):\(slug)"
            let promptTrimmed = body.count > 8000 ? String(body.prefix(8000)) : body
            var item: [String: Any] = [
                "id": id,
                "cmd": cmd,
                "name": name,
                "description": desc,
                "source": source,
                "path": filePath,
                "prompt": promptTrimmed,
                "enabled": !disabledIds.contains(id),
                "editable": editable,
                "deletable": deletable,
            ]
            if !argHint.isEmpty {
                item["argumentHint"] = argHint
            }
            results.append(item)
        }

        func scanDir(
            _ dir: URL,
            source: String,
            nestedSkill: Bool,
            editable: Bool,
            deletable: Bool,
            maxItems: Int = 60
        ) {
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue else { return }
            guard let entries = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.isDirectoryKey],
                options: [.skipsHiddenFiles]
            ) else { return }
            let sorted = entries.sorted { $0.lastPathComponent.localizedCaseInsensitiveCompare($1.lastPathComponent) == .orderedAscending }
            for entry in sorted.prefix(maxItems) {
                let vals = try? entry.resourceValues(forKeys: [.isDirectoryKey])
                let entryIsDir = vals?.isDirectory ?? false
                if nestedSkill && entryIsDir {
                    let skillFile = entry.appendingPathComponent("SKILL.md")
                    if let raw = try? String(contentsOf: skillFile, encoding: .utf8) {
                        appendFromMarkdown(
                            raw: raw,
                            fallbackName: entry.lastPathComponent,
                            source: source,
                            filePath: skillFile.path,
                            editable: editable,
                            deletable: deletable
                        )
                    }
                } else if !entryIsDir && entry.pathExtension.lowercased() == "md" {
                    if let raw = try? String(contentsOf: entry, encoding: .utf8) {
                        let base = entry.deletingPathExtension().lastPathComponent
                        appendFromMarkdown(
                            raw: raw,
                            fallbackName: base,
                            source: source,
                            filePath: entry.path,
                            editable: editable,
                            deletable: deletable
                        )
                    }
                }
            }
        }

        // 1. App User Custom Skills (highest priority: ~/Library/Application Support/VeloSwarm/skills/)
        let uDir = ensureUserSkillsDir()
        scanDir(uDir, source: "app-custom", nestedSkill: true, editable: true, deletable: true, maxItems: 80)
        scanDir(uDir, source: "app-custom", nestedSkill: false, editable: true, deletable: true, maxItems: 80)

        // 2. App Bundled Built-in Skills (shipped inside VeloSwarm.app/Contents/Resources/skills/)
        if let bDir = bundleSkillsDir {
            scanDir(bDir, source: "app-builtin", nestedSkill: true, editable: false, deletable: false, maxItems: 40)
            scanDir(bDir, source: "app-builtin", nestedSkill: false, editable: false, deletable: false, maxItems: 40)
        }

        // 3. Active Workspace Skills (direct native disk scan, zero 127.0.0.1!)
        if !workspaceBasePath.isEmpty {
            let wsURL = URL(fileURLWithPath: workspaceBasePath, isDirectory: true)
            scanDir(wsURL.appendingPathComponent(".claude/commands", isDirectory: true), source: "claude-cmd", nestedSkill: false, editable: true, deletable: false, maxItems: 50)
            scanDir(wsURL.appendingPathComponent(".claude/skills", isDirectory: true), source: "claude-cmd", nestedSkill: true, editable: true, deletable: false, maxItems: 50)
            scanDir(wsURL.appendingPathComponent(".agents/skills", isDirectory: true), source: "workspace-skill", nestedSkill: true, editable: true, deletable: false, maxItems: 50)
            scanDir(wsURL.appendingPathComponent(".gemini/skills", isDirectory: true), source: "agy-skill", nestedSkill: true, editable: true, deletable: false, maxItems: 50)

            // Also discover SKILL.md inside workspace up to depth 3 (skipping heavy/hidden dirs)
            let skipDirs: Set<String> = [".git", "node_modules", ".obsidian", "_synapse_bridge", "_antigravity_bridge", "dist"]
            func scanWorkspaceSkillMd(_ current: URL, depth: Int) {
                if depth > 3 || results.count >= 160 { return }
                guard let children = try? fm.contentsOfDirectory(
                    at: current,
                    includingPropertiesForKeys: [.isDirectoryKey],
                    options: [.skipsHiddenFiles]
                ) else { return }
                for child in children {
                    let name = child.lastPathComponent
                    let isDir = (try? child.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                    if isDir {
                        if !skipDirs.contains(name) {
                            scanWorkspaceSkillMd(child, depth: depth + 1)
                        }
                    } else if name.lowercased() == "skill.md" {
                        if let raw = try? String(contentsOf: child, encoding: .utf8) {
                            let parentName = current.lastPathComponent
                            let fallback = (depth == 0) ? "workspace-skill" : parentName
                            appendFromMarkdown(
                                raw: raw,
                                fallbackName: fallback,
                                source: "workspace-skill",
                                filePath: child.path,
                                editable: true,
                                deletable: false
                            )
                        }
                    }
                }
            }
            scanWorkspaceSkillMd(wsURL, depth: 0)
        }

        // 4. Local Machine Claude Code & Antigravity Skills (read directly by macOS App!)
        let home = fm.homeDirectoryForCurrentUser
        scanDir(home.appendingPathComponent(".claude/commands", isDirectory: true), source: "claude-cmd", nestedSkill: false, editable: false, deletable: false, maxItems: 50)
        scanDir(home.appendingPathComponent(".claude/skills", isDirectory: true), source: "claude-cmd", nestedSkill: true, editable: false, deletable: false, maxItems: 50)
        scanDir(home.appendingPathComponent(".gemini/config/skills", isDirectory: true), source: "agy-skill", nestedSkill: true, editable: false, deletable: false, maxItems: 50)

        let pluginsDir = home.appendingPathComponent(".gemini/config/plugins", isDirectory: true)
        if let pEntries = try? fm.contentsOfDirectory(at: pluginsDir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) {
            for pEnt in pEntries.prefix(30) {
                let isDir = (try? pEnt.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                if isDir {
                    scanDir(pEnt.appendingPathComponent("skills", isDirectory: true), source: "agy-skill", nestedSkill: true, editable: false, deletable: false, maxItems: 10)
                }
            }
        }

        return results
    }

    func saveSkill(
        name: String,
        slug rawSlug: String,
        description: String,
        argumentHint: String,
        prompt: String,
        originalPath: String,
        workspaceBasePath: String
    ) -> [String: Any] {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty else {
            return ["ok": false, "error": "技能名称不能为空"]
        }
        let slug = normalizeSlug(rawSlug.isEmpty ? cleanName : rawSlug)
        let cleanDesc = description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "VeloSwarm 自定义斜杠技能 /\(slug)"
            : description.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanHint = argumentHint.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "请围绕以下任务输入执行「\(cleanName)」，输出结构化、可直接落地的 Markdown 结果：\n\n$ARGUMENTS"
            : prompt.trimmingCharacters(in: .whitespacesAndNewlines)

        var fmLines = [
            "---",
            "name: \(cleanName)",
            "cmd: \(slug)",
            "description: \(cleanDesc)",
        ]
        if !cleanHint.isEmpty {
            fmLines.append("argument-hint: \(cleanHint)")
        }
        fmLines.append("---")
        fmLines.append("")
        fmLines.append(cleanPrompt)
        fmLines.append("")
        let markdown = fmLines.joined(separator: "\n")

        let uDir = ensureUserSkillsDir().standardizedFileURL
        let destURL: URL
        if !originalPath.isEmpty {
            let origURL = URL(fileURLWithPath: originalPath).standardizedFileURL
            let inAppSkills = origURL.path.hasPrefix(uDir.path + "/")
            let inWorkspace = !workspaceBasePath.isEmpty
                && origURL.path.hasPrefix(URL(fileURLWithPath: workspaceBasePath).standardizedFileURL.path + "/")
            if inAppSkills || inWorkspace {
                destURL = origURL
            } else {
                let skillFolder = uDir.appendingPathComponent(slug, isDirectory: true)
                try? fm.createDirectory(at: skillFolder, withIntermediateDirectories: true)
                destURL = skillFolder.appendingPathComponent("SKILL.md")
            }
        } else {
            let skillFolder = uDir.appendingPathComponent(slug, isDirectory: true)
            try? fm.createDirectory(at: skillFolder, withIntermediateDirectories: true)
            destURL = skillFolder.appendingPathComponent("SKILL.md")
        }

        do {
            try fm.createDirectory(at: destURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try markdown.write(to: destURL, atomically: true, encoding: .utf8)
        } catch {
            return ["ok": false, "error": "写入技能文件失败: \(error.localizedDescription)"]
        }

        let skills = discoverAllSkills(workspaceBasePath: workspaceBasePath)
        let savedItem = skills.first { ($0["path"] as? String) == destURL.path }
            ?? skills.first { ($0["cmd"] as? String) == "/\(slug)" }
            ?? [
                "id": "app-custom:\(slug)",
                "cmd": "/\(slug)",
                "name": cleanName,
                "description": cleanDesc,
                "source": "app-custom",
                "path": destURL.path,
                "prompt": cleanPrompt,
                "enabled": true,
                "editable": true,
                "deletable": true,
            ]
        return [
            "ok": true,
            "cmd": "/\(slug)",
            "path": destURL.path,
            "skill": savedItem,
            "skills": skills,
        ]
    }

    func deleteSkill(path targetPath: String, id: String, workspaceBasePath: String) -> [String: Any] {
        let uDir = ensureUserSkillsDir().standardizedFileURL
        let targetURL = URL(fileURLWithPath: targetPath).standardizedFileURL
        guard targetURL.path.hasPrefix(uDir.path + "/") else {
            return ["ok": false, "error": "仅允许删除 VeloSwarm 自定义技能目录内的技能"]
        }
        do {
            let parent = targetURL.deletingLastPathComponent()
            if targetURL.lastPathComponent.lowercased() == "skill.md" && parent.standardizedFileURL.path != uDir.path {
                try fm.removeItem(at: parent)
            } else {
                try fm.removeItem(at: targetURL)
            }
            if !id.isEmpty {
                var disabled = loadDisabledIds()
                disabled.remove(id)
                _ = saveDisabledIds(disabled)
            }
        } catch {
            return ["ok": false, "error": "删除技能失败: \(error.localizedDescription)"]
        }
        return [
            "ok": true,
            "skills": discoverAllSkills(workspaceBasePath: workspaceBasePath),
        ]
    }

    func importSkill(from sourceURL: URL, workspaceBasePath: String) -> [String: Any] {
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: sourceURL.path, isDirectory: &isDir) else {
            return ["ok": false, "error": "选中的文件或目录不存在"]
        }
        let mdFileURL: URL
        let fallbackName: String
        if isDir.boolValue {
            let candidate = sourceURL.appendingPathComponent("SKILL.md")
            guard fm.fileExists(atPath: candidate.path) else {
                return ["ok": false, "error": "所选文件夹中未找到 SKILL.md"]
            }
            mdFileURL = candidate
            fallbackName = sourceURL.lastPathComponent
        } else {
            mdFileURL = sourceURL
            fallbackName = sourceURL.deletingPathExtension().lastPathComponent
        }
        guard let raw = try? String(contentsOf: mdFileURL, encoding: .utf8), !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return ["ok": false, "error": "无法读取技能文件内容"]
        }
        let parsed = parseFrontmatter(raw)
        let name = parsed.meta["name"] ?? fallbackName
        let slug = normalizeSlug(parsed.meta["cmd"] ?? parsed.meta["slug"] ?? name)
        let uDir = ensureUserSkillsDir()
        let destFolder = uDir.appendingPathComponent(slug, isDirectory: true)
        let destFile = destFolder.appendingPathComponent("SKILL.md")
        do {
            try fm.createDirectory(at: destFolder, withIntermediateDirectories: true)
            if isDir.boolValue {
                // Copy references/scripts alongside SKILL.md if present
                let entries = (try? fm.contentsOfDirectory(at: sourceURL, includingPropertiesForKeys: nil)) ?? []
                for entry in entries {
                    let dst = destFolder.appendingPathComponent(entry.lastPathComponent)
                    if fm.fileExists(atPath: dst.path) {
                        try? fm.removeItem(at: dst)
                    }
                    try fm.copyItem(at: entry, to: dst)
                }
            } else {
                try raw.write(to: destFile, atomically: true, encoding: .utf8)
            }
        } catch {
            return ["ok": false, "error": "导入技能失败: \(error.localizedDescription)"]
        }
        let skills = discoverAllSkills(workspaceBasePath: workspaceBasePath)
        let imported = skills.first { ($0["path"] as? String) == destFile.path }
            ?? skills.first { ($0["cmd"] as? String) == "/\(slug)" }
        return [
            "ok": true,
            "cmd": "/\(slug)",
            "path": destFile.path,
            "skill": imported ?? NSNull(),
            "skills": skills,
        ]
    }
}

struct LocalWhisperResult: Sendable {
    let ok: Bool
    let text: String
    let provider: String
    let error: String
}

/// Native macOS 16kHz 16-bit mono Linear PCM WAV recorder powered by AVFoundation.
/// Bypasses WKWebView custom-scheme getUserMedia limitations and delivers native-quality
/// Whisper-compatible WAV audio with real-time audio level metering.
@MainActor
final class NativeVoiceRecorder {
    static let shared = NativeVoiceRecorder()

    private var recorder: AVAudioRecorder?
    private var tempFileURL: URL?
    private var meterTimer: Timer?
    private var startedAt: Date?
    private var levelCallback: ((Double, Int) -> Void)?

    private init() {}

    func startRecording(onLevel: @escaping (Double, Int) -> Void) async -> [String: Any] {
        cancelRecording()

        let auth = AVCaptureDevice.authorizationStatus(for: .audio)
        switch auth {
        case .denied, .restricted:
            return [
                "ok": false,
                "permissionDenied": true,
                "error": "麦克风权限受限，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 VeloSwarm。",
            ]
        case .notDetermined:
            let granted = await AVCaptureDevice.requestAccess(for: .audio)
            if !granted {
                return [
                    "ok": false,
                    "permissionDenied": true,
                    "error": "未授予麦克风权限，无法开始语音录音。",
                ]
            }
        case .authorized:
            break
        @unknown default:
            break
        }

        let tmpDir = FileManager.default.temporaryDirectory
        let fileURL = tmpDir.appendingPathComponent("synapse-voice-\(UUID().uuidString).wav")
        let pcmSettings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: 16000.0,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsFloatKey: false,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]

        do {
            let rec = try AVAudioRecorder(url: fileURL, settings: pcmSettings)
            rec.isMeteringEnabled = true
            guard rec.prepareToRecord(), rec.record() else {
                try? FileManager.default.removeItem(at: fileURL)
                return ["ok": false, "error": "无法启动 macOS 音频采集设备，请检查默认麦克风输入。"]
            }
            recorder = rec
            tempFileURL = fileURL
            startedAt = Date()
            levelCallback = onLevel
            meterTimer = Timer.scheduledTimer(withTimeInterval: 0.07, repeats: true) { [weak self] _ in
                Task { @MainActor in
                    self?.sampleAudioLevel()
                }
            }
            return ["ok": true]
        } catch {
            try? FileManager.default.removeItem(at: fileURL)
            return ["ok": false, "error": "录音初始化失败: \(error.localizedDescription)"]
        }
    }

    private func sampleAudioLevel() {
        guard let rec = recorder, rec.isRecording else { return }
        rec.updateMeters()
        let avgDb = Double(rec.averagePower(forChannel: 0))
        let peakDb = Double(rec.peakPower(forChannel: 0))
        // Blend average & peak power into a responsive 0.0...1.0 visual level
        let blendedDb = avgDb * 0.65 + peakDb * 0.35
        let clamped = max(-55.0, min(-2.0, blendedDb))
        let normalized = (clamped + 55.0) / 53.0
        let elapsedMs = Int((Date().timeIntervalSince(startedAt ?? Date())) * 1000.0)
        levelCallback?(normalized, max(0, elapsedMs))
    }

    func stopRecording() -> [String: Any] {
        meterTimer?.invalidate()
        meterTimer = nil
        levelCallback = nil

        let elapsedMs = Int((Date().timeIntervalSince(startedAt ?? Date())) * 1000.0)
        startedAt = nil

        guard let rec = recorder, let fileURL = tempFileURL else {
            return ["ok": false, "error": "当前没有进行中的录音。"]
        }
        rec.stop()
        recorder = nil
        tempFileURL = nil

        defer {
            try? FileManager.default.removeItem(at: fileURL)
        }

        guard let wavData = try? Data(contentsOf: fileURL), wavData.count > 44 else {
            return ["ok": false, "error": "录音音频为空，请重试。"]
        }
        return [
            "ok": true,
            "audioBase64": wavData.base64EncodedString(),
            "durationMs": max(0, elapsedMs),
            "byteLength": wavData.count,
        ]
    }

    func cancelRecording() {
        meterTimer?.invalidate()
        meterTimer = nil
        levelCallback = nil
        startedAt = nil
        if let rec = recorder {
            if rec.isRecording { rec.stop() }
            recorder = nil
        }
        if let fileURL = tempFileURL {
            try? FileManager.default.removeItem(at: fileURL)
            tempFileURL = nil
        }
    }

    /// Captures a clean, standalone 16kHz 16-bit mono PCM WAV snapshot of the audio recorded so far
    /// without interrupting the active AVAudioRecorder session (enables live streaming write-in).
    func snapshotRecordingAudio() -> [String: Any] {
        guard let rec = recorder, rec.isRecording, let fileURL = tempFileURL else {
            return ["ok": false, "empty": true]
        }
        guard let raw = try? Data(contentsOf: fileURL), raw.count > 64 else {
            return ["ok": true, "empty": true, "byteLength": 0]
        }

        // Scan RIFF chunks (skipping macOS CoreAudio FLLR padding) to locate PCM payload after "data"
        var pcmOffset = 44
        if raw.count >= 12,
           raw[0] == 0x52, raw[1] == 0x49, raw[2] == 0x46, raw[3] == 0x46, // "RIFF"
           raw[8] == 0x57, raw[9] == 0x41, raw[10] == 0x56, raw[11] == 0x45 // "WAVE"
        {
            var cursor = 12
            let scanLimit = min(raw.count - 8, 16384)
            while cursor <= scanLimit {
                let b0 = raw[cursor]
                let b1 = raw[cursor + 1]
                let b2 = raw[cursor + 2]
                let b3 = raw[cursor + 3]
                let chunkSize = Int(UInt32(raw[cursor + 4])
                    | (UInt32(raw[cursor + 5]) << 8)
                    | (UInt32(raw[cursor + 6]) << 16)
                    | (UInt32(raw[cursor + 7]) << 24))
                if b0 == 0x64 && b1 == 0x61 && b2 == 0x74 && b3 == 0x61 { // "data"
                    pcmOffset = cursor + 8
                    break
                }
                if chunkSize < 0 || cursor + 8 + chunkSize > raw.count {
                    break
                }
                cursor += 8 + chunkSize + (chunkSize % 2)
            }
        }

        let pcmLen = raw.count - pcmOffset
        // Require at least ~0.25s of 16kHz 16-bit mono PCM (8000 bytes)
        guard pcmLen >= 8000 else {
            return ["ok": true, "empty": true, "byteLength": pcmLen]
        }
        // Align to 2-byte PCM16 sample boundary
        let alignedLen = pcmLen - (pcmLen % 2)
        let pcmSlice = raw.subdata(in: pcmOffset..<(pcmOffset + alignedLen))

        // Build pristine 44-byte PCM WAV header so whisper-cli / Whisper API parses cleanly
        var wav = Data(capacity: 44 + alignedLen)
        let sampleRate: UInt32 = 16000
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate: UInt32 = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign: UInt16 = channels * (bitsPerSample / 8)
        let riffSize: UInt32 = UInt32(36 + alignedLen)
        let dataSize: UInt32 = UInt32(alignedLen)

        func appendLE32(_ v: UInt32) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { wav.append(contentsOf: $0) }
        }
        func appendLE16(_ v: UInt16) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { wav.append(contentsOf: $0) }
        }

        wav.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // RIFF
        appendLE32(riffSize)
        wav.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // WAVE
        wav.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // fmt 
        appendLE32(16)
        appendLE16(1) // Linear PCM
        appendLE16(channels)
        appendLE32(sampleRate)
        appendLE32(byteRate)
        appendLE16(blockAlign)
        appendLE16(bitsPerSample)
        wav.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // data
        appendLE32(dataSize)
        wav.append(pcmSlice)

        return [
            "ok": true,
            "empty": false,
            "audioBase64": wav.base64EncodedString(),
            "byteLength": wav.count,
        ]
    }

    func transcribeLocalWhisper(audioBase64: String, language: String) async -> [String: Any] {
        guard let wavData = Data(base64Encoded: audioBase64), wavData.count > 44 else {
            return ["ok": false, "error": "无效的 WAV 音频数据"]
        }
        let result = await Task.detached(priority: .userInitiated) {
            Self.runLocalWhisperCli(wavData: wavData, language: language)
        }.value
        if result.ok {
            return ["ok": true, "text": result.text, "provider": result.provider]
        }
        return ["ok": false, "error": result.error]
    }

    private nonisolated static func runLocalWhisperCli(wavData: Data, language: String) -> LocalWhisperResult {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        let cliCandidates = [
            "/opt/homebrew/bin/whisper-cli",
            "/usr/local/bin/whisper-cli",
            "/opt/homebrew/bin/whisper-cpp",
            "/usr/local/bin/whisper-cpp",
        ]
        guard let cliBin = cliCandidates.first(where: { fm.isExecutableFile(atPath: $0) }) else {
            return LocalWhisperResult(ok: false, text: "", provider: "", error: "未检测到本地 whisper-cli，请在设置中配置 Whisper API 或安装 whisper-cpp。")
        }

        let modelDirs = [
            "\(home)/.synapse-bridge/models",
            "\(home)/.cache/whisper",
            "\(home)/.local/share/whisper-cpp",
            "/opt/homebrew/share/whisper-cpp",
            "/usr/local/share/whisper-cpp",
        ]
        let preferredModels = [
            "ggml-small.bin",
            "ggml-small-q5_1.bin",
            "ggml-base.bin",
            "ggml-base-q5_1.bin",
            "ggml-medium.bin",
            "ggml-large-v3-turbo.bin",
            "ggml-tiny.bin",
        ]
        var modelPath: String?
        outer: for dir in modelDirs {
            for name in preferredModels {
                let candidate = "\(dir)/\(name)"
                if fm.fileExists(atPath: candidate) {
                    modelPath = candidate
                    break outer
                }
            }
            if let files = try? fm.contentsOfDirectory(atPath: dir),
               let anyBin = files.first(where: { $0.lowercased().hasPrefix("ggml-") && $0.lowercased().hasSuffix(".bin") }) {
                modelPath = "\(dir)/\(anyBin)"
                break
            }
        }
        guard let resolvedModel = modelPath else {
            return LocalWhisperResult(ok: false, text: "", provider: "", error: "已找到 whisper-cli，但未找到 ggml-*.bin 语音模型文件。")
        }

        let tmpDir = fm.temporaryDirectory.appendingPathComponent("synapse-stt-\(UUID().uuidString)", isDirectory: true)
        let wavURL = tmpDir.appendingPathComponent("voice.wav")
        defer { try? fm.removeItem(at: tmpDir) }
        do {
            try fm.createDirectory(at: tmpDir, withIntermediateDirectories: true)
            try wavData.write(to: wavURL)
        } catch {
            return LocalWhisperResult(ok: false, text: "", provider: "", error: "写入临时音频失败: \(error.localizedDescription)")
        }

        let effectiveLang = (language == "en" || language == "zh") ? language : "zh"
        var args = ["-f", wavURL.path, "-m", resolvedModel, "-nt", "-np", "-nth", "0.65", "-et", "2.4", "-l", effectiveLang]
        if effectiveLang == "zh" {
            args.append(contentsOf: ["--prompt", "以下是简体中文普通话，包含 Obsidian、AI、MCP、GitHub 等常见术语。"])
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: cliBin)
        proc.arguments = args
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        do {
            try proc.run()
            proc.waitUntilExit()
        } catch {
            return LocalWhisperResult(ok: false, text: "", provider: "", error: "启动本地 whisper-cli 失败: \(error.localizedDescription)")
        }

        let outStr = String(data: outPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        let errStr = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        if proc.terminationStatus != 0 {
            let msg = (errStr.isEmpty ? outStr : errStr).trimmingCharacters(in: .whitespacesAndNewlines)
            return LocalWhisperResult(ok: false, text: "", provider: "", error: msg.isEmpty ? "whisper-cli 退出码 \(proc.terminationStatus)" : String(msg.prefix(240)))
        }

        var cleaned = outStr
            .replacingOccurrences(of: #"\[(?:BLANK_AUDIO|音乐|掌声|静音|沉默)\]"#, with: "", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: #"[(（](?:music|applause|laughter|silence|foreign language|音乐|掌声|静音)[)）]"#, with: "", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: #"^以下是简体中文普通话(?:，包含[^。]+)?[。.:：]?\s*"#, with: "", options: [.regularExpression])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned == "谢谢观看" || cleaned == "谢谢大家" || cleaned == "感谢观看" || cleaned == "感谢收看" {
            cleaned = ""
        }
        return LocalWhisperResult(ok: true, text: cleaned, provider: "whisper-cli (app)", error: "")
    }
}

@MainActor
func startSynapseApp() {
    let app = NSApplication.shared
    let delegate = SynapseAppDelegate()
    app.delegate = delegate
    withExtendedLifetime(delegate) {
        app.run()
    }
}

MainActor.assumeIsolated {
    startSynapseApp()
}
