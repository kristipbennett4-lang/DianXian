import AppKit
import Darwin
import Foundation
import UniformTypeIdentifiers
import WebKit

final class WorkspaceClient: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    private let startup: WorkspaceStartup
    private var pageNavigation: WKNavigation?
    private var retryAfterStop = false

    init(instanceLock: Int32) {
        startup = WorkspaceStartup(lock: instanceLock)
        super.init()
    }

    private let store = WorkspaceStore()
    private let exitGuard = WorkspaceExit()
    private var backupInProgress = false
    private var preferencesReadable = false
    private let title = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "项目与聊天"
    private var window: NSWindow!
    private var browser: WKWebView!
    private var backend: Process?
    private var output: Pipe?
    private var backendLifetime: Pipe?
    private var startupData = Data()
    private var localURL: URL?
    private var reconnecting = false
    private var timeout: DispatchWorkItem?
    private var closing = false
    private var files: WorkspaceFiles!

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
        installMenus()

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        preparePreferences(configuration)
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "preferences")
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "backupDrafts")
        configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "restartWorkspace")
        configuration.userContentController.add(self, name: "importCloudCatalog")
        configuration.userContentController.add(self, name: "workspaceStage")
        for name in ["attachmentContext", "chooseAttachments", "attachmentAction"] {
            configuration.userContentController.add(self, name: name)
        }
        let editable = WorkspaceWebView(frame: .zero, configuration: configuration)
        editable.registerForDraggedTypes([.fileURL])
        browser = editable
        browser.navigationDelegate = self

        let host = WorkspaceWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1150, height: 790),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false
        )
        window = host
        host.delegate = exitGuard
        files = WorkspaceFiles(window: host, browser: editable)
        editable.attachmentDrop = { [weak self] urls in self?.files.acceptDrop(urls) == true }
        host.attachmentPaste = { [weak self] in self?.files.paste() == true }
        host.findConversation = { [weak self] in self?.findInConversation() }
        window.title = title
        window.tabbingMode = .disallowed
        window.isRestorable = false
        window.isReleasedWhenClosed = false
        window.titlebarAppearsTransparent = false
        window.minSize = NSSize(width: 650, height: 500)
        window.styleMask.remove(.fullSizeContentView)
        window.contentView = browser
        let frameName = "WorkspaceMainWindow"
        if !window.setFrameUsingName(frameName) { window.center() }
        window.setFrameAutosaveName(frameName)
        window.orderFront(nil)
        showMessage("正在启动项目与聊天…")
        launchBackend()
    }

    private func loadPage(_ url: URL) {
        startup.record(.page)
        pageNavigation = browser.load(URLRequest(url: url))
        if pageNavigation == nil { showRecovery(.pageError) }
    }

    private func showRecovery(_ error: WorkspaceStartup.Stage) {
        guard !closing, error.failed,
              startup.stage == .connecting || startup.stage == .page || startup.stage.failed else { return }
        pageNavigation = nil
        startup.record(error)
        let panel = WorkspaceRecoveryView(frame: browser.bounds, service: error == .serviceError) { [weak self] in
            self?.retryStartup()
        }
        window.contentView = panel
        panel.layoutSubtreeIfNeeded()
    }

    private func retryStartup() {
        guard !closing, !exitGuard.checking, !backupInProgress,
              window.attachedSheet == nil, startup.stage.failed else { return }
        let canReuseService = startup.stage == .pageError && backend?.isRunning == true
        window.contentView = browser
        preparePreferences(browser.configuration)
        if canReuseService, let localURL {
            loadPage(localURL)
            return
        }
        localURL = nil
        files.address = nil
        startup.record(.connecting)
        showMessage("正在重新连接本机服务…")
        if backend?.isRunning == true {
            // After a startup timeout, allow only one replacement, and only
            // after the original parent-bound process has actually exited.
            retryAfterStop = true
            try? backendLifetime?.fileHandleForWriting.close()
        } else {
            launchBackend()
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let navigation, navigation === pageNavigation,
              startup.stage == .page || startup.stage == .catalog else { return }
        if Bundle.main.bundleIdentifier == "local.my-ai.project-chat.project-list" {
            startup.record(.limited)
            return
        }
        // A successful document request is not proof that its ES module graph
        // ran. Read exactly one Boolean, never any rendered content.
        // WKNavigationDelegate may run while the document is still interactive,
        // before a slow module finishes. Do not guess from elapsed time.
        webView.callAsyncJavaScript("""
            if (document.readyState !== 'complete') {
                await new Promise(resolve => window.addEventListener('load', () => resolve(), {once: true}));
            }
            if (window.workspacePageBound !== true) return false;
            await window.workspaceFirstView;
            return true;
            """, arguments: [:], in: nil, in: .page) { [weak self] result in
            guard let self, !self.closing, self.pageNavigation === navigation, self.startup.stage == .page,
                  case let .success(value) = result, let wired = value as? Bool else { return }
            if wired { self.startup.record(.catalog) }
            else { self.showRecovery(.pageError) }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard let navigation, navigation === pageNavigation, startup.stage == .page else { return }
        showRecovery(.pageError)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFail: navigation, withError: error)
    }

    private func preparePreferences(_ configuration: WKWebViewConfiguration) {
        configuration.userContentController.removeAllUserScripts()
        let saved = store.queue.sync { try? store.read() }
        preferencesReadable = saved != nil
        let json = WorkspacePreferences.encode(saved ?? [:])
        let encoded = json.base64EncodedString()
        configuration.userContentController.addUserScript(WKUserScript(
            source: "window.workspacePreferencesReadable=\(preferencesReadable);window.workspacePreferences=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob('\(encoded)'),c=>c.charCodeAt(0))));",
            injectionTime: .atDocumentStart, forMainFrameOnly: true
        ))
    }

    @objc func workspaceCommand(_ sender: NSMenuItem) {
        guard window.attachedSheet == nil, window.isKeyWindow,
              let action = sender.representedObject as? String else { return }
        if startup.stage.failed {
            if action == "refresh" { retryStartup() }
            return
        }
        guard localURL != nil else { return }
        browser.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('workspace-command', {detail:action}))",
                                    arguments: ["action": action], in: nil, in: .page, completionHandler: nil)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard !closing, !startup.stage.failed, let localURL, backend?.isRunning == true else { return }
        // A replacement WebKit process must start from the last saved draft,
        // not the user script that was installed when the window first opened.
        preparePreferences(webView.configuration)
        loadPage(localURL)
    }

    private func showMessage(_ message: String) {
        let escaped = message.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
        browser.loadHTMLString("""
        <!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">
        <style>body{font:16px -apple-system,sans-serif;display:grid;place-items:center;min-height:95vh}</style>
        <main>\(escaped)</main>
        """, baseURL: nil)
    }

    // Keep the loaded page and its native preferences bridge usable if the
    // local server exits. Only an explicit, acknowledged retry replaces it.
    private func connectionEnded(_ reason: String) {
        reconnecting = false
        files.address = nil
        files.setContext(nil)
        guard localURL != nil, startup.stage != .page, !startup.stage.failed else {
            showRecovery(.serviceError)
            return
        }
        startup.record(.offline)
        browser.callAsyncJavaScript("""
            window.workspaceOfflineReason = reason
            window.dispatchEvent(new CustomEvent('workspace-offline', {detail:reason}))
            return !!document.getElementById('connection-warning')
            """, arguments: ["reason": reason], in: nil, in: .page) { [weak self] result in
            guard let self, !self.closing else { return }
            if case let .success(value) = result, value as? Bool == false {
                self.showMessage(reason + " 关闭并重新打开这个窗口可重试。")
            }
        }
    }

    private func launchBackend() {
        startupData.removeAll()
        output?.fileHandleForReading.readabilityHandler = nil
        try? backendLifetime?.fileHandleForWriting.close()
        guard let assets = Bundle.main.resourceURL?.appendingPathComponent("Site"),
              let script = Bundle.main.resourceURL?.appendingPathComponent("Backend/server.py"),
              FileManager.default.fileExists(atPath: script.path) else {
            connectionEnded("安装目录缺少本机会话连接程序。")
            return
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
        var arguments = ["-B", script.path, "--assets", assets.path, "--watch-parent"]
        if NSWorkspace.shared.runningApplications.contains(where: {
            guard let id = $0.bundleIdentifier else { return false }
            return !$0.isTerminated && WorkspacePreferences.priorDomains.contains(id)
        }) {
            arguments.append("--live-loop-schedule")
        }
        process.arguments = arguments
        let pipe = Pipe()
        let lifetime = Pipe()
        process.standardInput = lifetime
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        output = pipe
        backendLifetime = lifetime
        backend = process
        pipe.fileHandleForReading.readabilityHandler = { [weak self, weak process] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            DispatchQueue.main.async {
                guard let self, let process, self.backend === process, process.isRunning else { return }
                self.readAddress(data)
            }
        }
        process.terminationHandler = { [weak self] stopped in
            DispatchQueue.main.async {
                guard let self = self, !self.closing, self.backend === stopped else { return }
                self.timeout?.cancel()
                if self.retryAfterStop {
                    self.retryAfterStop = false
                    self.launchBackend()
                    return
                }
                self.connectionEnded(self.localURL == nil ? "连接已退出。关闭并重新打开窗口可重试。" : "本机连接已中断。")
            }
        }
        let expiry = DispatchWorkItem { [weak self, weak process] in
            guard let self, let process, self.backend === process,
                  self.localURL == nil || self.reconnecting else { return }
            try? self.backendLifetime?.fileHandleForWriting.close()
            self.connectionEnded("本机连接暂未就绪。关闭并重新打开窗口可重试。")
        }
        timeout = expiry
        DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: expiry)
        do {
            try process.run()
            try lifetime.fileHandleForWriting.write(contentsOf: Data((files.nativeKey + "\n").utf8))
        }
        catch {
            expiry.cancel()
            try? lifetime.fileHandleForWriting.close()
            connectionEnded("无法启动本机会话连接。")
        }
    }

    private func readAddress(_ data: Data) {
        guard !retryAfterStop, !startup.stage.failed, localURL == nil || reconnecting, startupData.count + data.count <= 16384 else { return }
        startupData.append(data)
        guard let end = startupData.firstIndex(of: 10),
              let text = String(data: startupData.prefix(upTo: end), encoding: .utf8),
              let url = URL(string: text), url.scheme == "http", url.host == "127.0.0.1",
              url.port != nil, url.path != "/" else { return }
        if reconnecting {
            preparePreferences(browser.configuration)
            guard preferencesReadable else {
                try? backendLifetime?.fileHandleForWriting.close()
                connectionEnded("无法读取保存的草稿，已保留原窗口。")
                return
            }
        }
        reconnecting = false
        localURL = url
        files.address = url
        timeout?.cancel()
        loadPage(url)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if let local = localURL, url.scheme == local.scheme, url.host == local.host,
           url.port == local.port, url.path.hasPrefix(local.path) {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "about" { decisionHandler(.allow); return }
        if action.navigationType == .linkActivated {
            if ["https", "http"].contains(url.scheme ?? ""), let host = url.host, !host.isEmpty,
               url.user == nil, url.password == nil {
                NSWorkspace.shared.open(url)
            } else if url.scheme == "codex", url.host == "threads",
                      UUID(uuidString: String(url.path.dropFirst())) != nil {
                NSWorkspace.shared.open(url)
            } else if url.scheme == "codex", url.host == "automations", url.path.isEmpty {
                NSWorkspace.shared.open(url)
            }
        }
        decisionHandler(.cancel)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if ["attachmentContext", "chooseAttachments", "attachmentAction", "workspaceStage"].contains(message.name) {
            guard message.frameInfo.isMainFrame, let source = message.frameInfo.request.url,
                  let localURL, source.scheme == localURL.scheme, source.host == localURL.host,
                  source.port == localURL.port, source.path.hasPrefix(localURL.path) else { return }
            if message.name == "workspaceStage" {
                if !closing, source.path == localURL.path, let state = message.body as? String { startup.pageState(state) }
                return
            }
            if message.name == "attachmentContext" {
                files.setContext(message.body as? String)
            } else if let data = message.body as? [String: Any] {
                if message.name == "chooseAttachments", let key = data["key"] as? String {
                    files.choose(key, remaining: data["remaining"] as? Int ?? 8)
                } else if let id = data["id"] as? String, let action = data["action"] as? String {
                    files.action(id, action)
                }
            }
            return
        }
        if message.name == "importCloudCatalog", message.frameInfo.isMainFrame,
           let source = message.frameInfo.request.url, let localURL,
           source.host == localURL.host, source.port == localURL.port {
            importCloudCatalog()
            return
        }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame,
              let source = message.frameInfo.request.url, let localURL,
              source.scheme == localURL.scheme, source.host == localURL.host,
              source.port == localURL.port, source.path.hasPrefix(localURL.path) else {
            replyHandler(nil, "unavailable"); return
        }
        if message.name == "backupDrafts" {
            guard !closing, !exitGuard.checking, !backupInProgress,
                  let request = message.body as? [String: Any],
                  let text = request["text"] as? String, let count = request["count"] as? Int else {
                replyHandler("unavailable", nil)
                return
            }
            backupInProgress = true
            WorkspaceDraftBackup.choose(text, count: count, from: window) { [weak self] result, error in
                self?.backupInProgress = false
                replyHandler(result, error)
            }
            return
        }
        guard preferencesReadable else { replyHandler(nil, "unavailable"); return }
        if message.name == "restartWorkspace" {
            guard !closing, !reconnecting, backend?.isRunning != true else {
                replyHandler("unavailable", nil); return
            }
            reconnecting = true
            replyHandler("connecting", nil)
            launchBackend()
            return
        }
        guard message.name == "preferences", let value = message.body as? String else {
            replyHandler(nil, "unavailable"); return
        }
        store.queue.async { [store] in
            let outcome: String
            do { try store.save(value); outcome = "saved" }
            catch WorkspaceStore.Failure.tooLarge { outcome = "too-large" }
            catch { outcome = "unavailable" }
            DispatchQueue.main.async { replyHandler(outcome, nil) }
        }
    }

    @objc func importCloudCatalog() {
        guard !startup.stage.failed, let endpoint = localURL?.appendingPathComponent("api/cloud-import"), window.attachedSheet == nil else { return }
        let panel = NSOpenPanel()
        panel.message = "选取包含项目和聊天标题的云目录 JSON 快照。"
        panel.allowedContentTypes = [.json]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let file = panel.url else { return }
            var request = URLRequest(url: endpoint)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            do {
                let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard (1...4_000_000).contains(size) else {
                    self.showImportResult("请选择不超过 4 MB 的 JSON 云目录快照。")
                    return
                }
                request.httpBody = try Data(contentsOf: file)
            } catch {
                self.showImportResult("无法读取选中的快照。")
                return
            }
            URLSession.shared.dataTask(with: request) { data, response, _ in
                let payload = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                let accepted = (response as? HTTPURLResponse)?.statusCode == 200
                DispatchQueue.main.async {
                    if accepted, let projects = payload?["projects"] as? Int,
                       let threads = payload?["threads"] as? Int {
                        self.browser.evaluateJavaScript("window.dispatchEvent(new Event('cloud-snapshot-imported'))")
                        self.showImportResult("已导入 \(projects) 个云项目和 \(threads) 条聊天目录。")
                    } else {
                        self.showImportResult(payload?["error"] as? String ?? "快照导入未完成，原目录已保留。")
                    }
                }
            }.resume()
        }
    }

    @objc func findInConversation() {
        guard localURL != nil, window.attachedSheet == nil else { return }
        browser.evaluateJavaScript("window.dispatchEvent(new Event('workspace-find'))")
    }

    private func showImportResult(_ message: String) {
        let alert = NSAlert()
        alert.messageText = message
        alert.beginSheetModal(for: window)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        guard let window else { return true }
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        return false
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !closing, localURL != nil, let window, let browser else { return .terminateNow }
        guard !backupInProgress else { return .terminateCancel }
        return exitGuard.request(window: window, browser: browser)
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) {
        closing = true
        startup.finish()
        timeout?.cancel()
        window?.saveFrame(usingName: "WorkspaceMainWindow")
        store.queue.sync { _ = UserDefaults.standard.synchronize() }
        output?.fileHandleForReading.readabilityHandler = nil
        try? backendLifetime?.fileHandleForWriting.close()
    }
}
@main
enum WorkspaceApplication {
    static func main() {
        guard let id = Bundle.main.bundleIdentifier else { return }
        guard let lock = WorkspaceInstance.acquire(identity: id) else {
            NSRunningApplication.runningApplications(withBundleIdentifier: id)
                .first(where: { $0.processIdentifier != getpid() })?.activate()
            return
        }
        defer { close(lock) }
        let app = NSApplication.shared
        let delegate = WorkspaceClient(instanceLock: lock)
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }
}
