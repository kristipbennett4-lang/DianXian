import AppKit
import WebKit

// Both the traffic-light button and File > Close finish through the same
// termination delegate as Cmd-Q and a normal application update request.
final class WorkspaceExit: NSObject, NSWindowDelegate {
    private var check: UUID?
    private var timer: DispatchWorkItem?
    private var awaitingChoice = false
    var checking: Bool { check != nil || awaitingChoice }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if !checking { NSApp.terminate(sender) }
        return false
    }

    func request(window: NSWindow, browser: WKWebView) -> NSApplication.TerminateReply {
        guard !checking, window.attachedSheet == nil else { return .terminateCancel }
        let id = UUID()
        check = id
        let expiry = DispatchWorkItem { [weak self, weak window] in
            guard let self, let window else { return }
            self.complete(id, "unknown", window)
        }
        timer = expiry
        DispatchQueue.main.asyncAfter(deadline: .now() + 6, execute: expiry)
        // The page knows whether the most recent save (not an older one) was
        // acknowledged. Do not pull a copy of the private drafts into AppKit.
        browser.callAsyncJavaScript("""
            if (typeof window.workspaceCloseStatus !== 'function') return 'empty';
            return await window.workspaceCloseStatus();
            """, arguments: [:], in: nil, in: .page) { [weak self, weak window] result in
            guard let self, let window else { return }
            if case let .success(value) = result, let status = value as? String {
                self.complete(id, status, window)
            } else {
                self.complete(id, "unknown", window)
            }
        }
        return .terminateLater
    }

    private func complete(_ id: UUID, _ status: String, _ window: NSWindow) {
        guard check == id else { return }
        check = nil
        timer?.cancel()
        timer = nil
        if status == "saved" || status == "empty" {
            NSApp.reply(toApplicationShouldTerminate: true)
            return
        }
        // A hidden client can be asked to quit by an updater. Never force the
        // user to the foreground, and never discard an edit on its behalf.
        guard NSApp.isActive, !NSApp.isHidden, window.isVisible, window.attachedSheet == nil else {
            NSApp.reply(toApplicationShouldTerminate: false)
            return
        }
        let alert = Self.warning(status)
        awaitingChoice = true
        alert.beginSheetModal(for: window) { [weak self] response in
            self?.awaitingChoice = false
            NSApp.reply(toApplicationShouldTerminate: response == .alertSecondButtonReturn)
        }
    }

    static func warning(_ status: String) -> NSAlert {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "有更改尚未保存"
        switch status {
        case "project-busy":
            alert.messageText = "还有点线讨论未结束"
            alert.informativeText = "请返回等待回复，或现在退出。退出会中断未完成的讨论，保留本次问题，重开后不会自动重发。"
        case "project":
            alert.informativeText = "点线里的阶段或讨论内容还没有确认。返回编辑后可保存本次修改。"
        case "bookmark":
            alert.informativeText = "收藏名称或备注还没有保存。返回编辑并点「保存」，或放弃本次修改。"
        case "set":
            alert.informativeText = "线路组合的名称还没有保存。返回编辑并保存组合，或放弃本次修改。"
        case "unknown":
            alert.messageText = "暂时无法确认保存结果"
            alert.informativeText = "建议返回窗口先核对草稿。现在退出可能丢失最近的修改。"
        default:
            alert.informativeText = "直接退出会丢失未保存的内容。请返回窗口重试保存，或通过「另存草稿」保留文字和附件名。"
        }
        alert.addButton(withTitle: "返回编辑")
        let discard = alert.addButton(withTitle: status == "project-busy" ? "中断讨论并退出" : "放弃更改并退出")
        discard.hasDestructiveAction = true
        discard.keyEquivalent = ""
        return alert
    }
}
