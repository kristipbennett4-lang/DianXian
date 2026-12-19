import AppKit
import Darwin
import Foundation
import UniformTypeIdentifiers

// A text backup is user-triggered, never part of autosave. The panel supplies
// the destination. Web content may supply text, but cannot choose a file path.
enum WorkspaceDraftBackup {
    static func write(_ text: String, to url: URL) throws {
        guard url.isFileURL, !text.isEmpty else { throw CocoaError(.fileWriteInvalidFileName) }
        let temp = url.deletingLastPathComponent().appendingPathComponent(".workspace-\(UUID().uuidString).pending")
        let fd = open(temp.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw CocoaError(.fileWriteNoPermission) }
        defer { try? FileManager.default.removeItem(at: temp) }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try file.write(contentsOf: Data(text.utf8))
        try file.synchronize()
        try file.close()
        guard rename(temp.path, url.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
    }

    @MainActor static func choose(_ text: String, count: Int, from window: NSWindow,
                                 reply: @escaping (Any?, String?) -> Void) {
        guard window.isKeyWindow, NSApp.isActive, window.attachedSheet == nil,
              count > 0, !text.isEmpty else { reply("unavailable", nil); return }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.plainText]
        panel.canCreateDirectories = true
        let date = DateFormatter()
        date.dateFormat = "yyyyMMdd-HHmmss"
        panel.nameFieldStringValue = "项目与聊天-草稿备份-\(date.string(from: Date())).txt"
        panel.message = "将 \(count) 份草稿的文字、来源标题和附件名存为纯文本。不会复制附件原件或清空草稿。请选择可信的位置。"
        panel.prompt = "另存草稿"
        panel.beginSheetModal(for: window) { result in
            guard result == .OK, let url = panel.url else {
                reply("cancelled", nil)
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                let outcome: String
                do { try write(text, to: url); outcome = "saved" }
                catch { outcome = "unavailable" }
                DispatchQueue.main.async { reply(outcome, nil) }
            }
        }
    }
}
