import AppKit
import Darwin
import ImageIO
import Quartz
import UniformTypeIdentifiers
import WebKit

final class WorkspaceWebView: WKWebView {
    var attachmentDrop: (([URL]) -> Bool)?
    private var acceptedFileDragSequence: Int?

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        draggedFiles(sender).isEmpty ? super.draggingEntered(sender) : .copy
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        draggedFiles(sender).isEmpty ? super.draggingUpdated(sender) : .copy
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let files = draggedFiles(sender)
        guard !files.isEmpty else { return super.performDragOperation(sender) }
        let sequence = sender.draggingSequenceNumber
        if acceptedFileDragSequence == sequence { return true }
        guard attachmentDrop?(files) == true else { return false }
        acceptedFileDragSequence = sequence
        return true
    }

    func acceptDroppedPasteboard(_ pasteboard: NSPasteboard) -> Bool {
        attachmentDrop?(WorkspaceFiles.pasteboardFiles(pasteboard)) == true
    }

    private func draggedFiles(_ sender: NSDraggingInfo) -> [URL] {
        WorkspaceFiles.pasteboardFiles(sender.draggingPasteboard)
    }
}

final class WorkspaceWindow: NSWindow {
    var attachmentPaste: (() -> Bool)?
    var findConversation: (() -> Void)?

    override func sendEvent(_ event: NSEvent) {
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if event.type == .keyDown {
            let key = event.charactersIgnoringModifiers?.lowercased()
            if key == "v", modifiers == .command, attachmentPaste?() == true { return }
            if key == "f", modifiers == .command || modifiers == .control, let findConversation {
                if !event.isARepeat { findConversation() }
                return
            }
        }
        super.sendEvent(event)
    }
}

final class WorkspaceFiles {
    let nativeKey: String
    var address: URL?
    private(set) var context: String?
    private weak var window: NSWindow?
    private weak var browser: WKWebView?
    private(set) var previewPanel: NSPanel?
    var selectFiles: ((NSWindow, @escaping ([URL]) -> Void) -> Void)?
    private let limit = 20 * 1024 * 1024

    init(window: NSWindow, browser: WKWebView, nativeKey: String = UUID().uuidString + UUID().uuidString) {
        self.window = window
        self.browser = browser
        self.nativeKey = nativeKey
    }

    static func pasteboardFiles(_ pasteboard: NSPasteboard) -> [URL] {
        let options: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        let values = pasteboard.readObjects(forClasses: [NSURL.self], options: options) as? [URL] ?? []
        return values.filter(\.isFileURL)
    }

    func setContext(_ key: String?) {
        guard let key, !key.isEmpty, key.utf8.count <= 1024,
              (try? JSONSerialization.jsonObject(with: Data(key.utf8))) is [String] else {
            context = nil
            return
        }
        context = key
    }

    func choose(_ key: String, remaining: Int = 8) {
        guard key == context, (1...8).contains(remaining), let window,
              window.attachedSheet == nil, address != nil else { return }
        if let selectFiles {
            selectFiles(window) { self.upload($0, key: key, remaining: remaining) }
            return
        }
        let picker = NSOpenPanel()
        picker.message = "选择要添加到当前草稿的文件。"
        picker.allowsMultipleSelection = true
        picker.canChooseFiles = true
        picker.canChooseDirectories = false
        picker.beginSheetModal(for: window) { result in
            if result == .OK { self.upload(picker.urls, key: key, remaining: remaining) }
        }
    }

    @MainActor func acceptDrop(_ files: [URL]) -> Bool {
        var unique: Set<URL> = []
        let selected = files.filter { $0.isFileURL && unique.insert($0.standardizedFileURL).inserted }
        guard !selected.isEmpty else { return false }
        guard let context, address != nil, window?.attachedSheet == nil else {
            emit("workspace-file-drop-state", detail: ["phase": "unavailable"])
            return true
        }
        let operation = UUID().uuidString
        emit("workspace-file-drop-state", detail: ["phase": "loading", "key": context, "operation": operation])
        upload(selected, key: context, dropOperation: operation)
        return true
    }

    @MainActor func paste(_ board: NSPasteboard = .general) -> Bool {
        guard let context, window?.attachedSheet == nil else { return false }
        let selected = Self.pasteboardFiles(board)
        if !selected.isEmpty { return acceptDrop(selected) }
        guard let bytes = board.data(forType: .png) ?? board.data(forType: .tiff) else { return false }
        if bytes.count > limit {
            Task { @MainActor in deliver(key: context, errors: ["剪贴板图片超过 20 MB。"]) }
            return true
        }
        Task { @MainActor in
            do {
                let image = try await Task.detached { try Self.png(bytes) }.value
                let result = try await stage(image, name: "截图-\(UUID().uuidString.prefix(8)).png", mime: "image/png")
                deliver(key: context, attachments: [result])
            } catch {
                deliver(key: context, errors: [error.localizedDescription])
            }
        }
        return true
    }

    private func upload(_ urls: [URL], key: String, remaining: Int = 8, dropOperation: String? = nil) {
        Task { @MainActor in
            var accepted: [[String: Any]] = []
            var errors = urls.count > remaining ? ["当前草稿只剩 \(remaining) 个附件位置。"] : []
            for file in urls.prefix(remaining) {
                do {
                    let limit = self.limit
                    let input = try await Task.detached { try Self.read(file, limit: limit) }.value
                    accepted.append(try await stage(input.bytes, name: file.lastPathComponent, mime: input.mime))
                } catch {
                    errors.append("\(file.lastPathComponent) · \(error.localizedDescription)")
                }
            }
            deliver(key: key, attachments: accepted, errors: errors, dropOperation: dropOperation)
        }
    }

    private static func read(_ url: URL, limit: Int) throws -> (bytes: Data, mime: String) {
        guard url.isFileURL else { throw FileError("请选择本机文件。") }
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentTypeKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true, let size = values.fileSize, size > 0 else {
            throw FileError("文件为空、已移动或属于链接或文件夹。")
        }
        guard size <= limit else { throw FileError("文件超过 20 MB。") }
        let descriptor = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else { throw FileError("无法读取选中的文件。") }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? handle.close() }
        var status = stat()
        guard fstat(descriptor, &status) == 0, status.st_mode & S_IFMT == S_IFREG, status.st_size == size else {
            throw FileError("文件已移动或发生变化。")
        }
        guard let data = try handle.read(upToCount: limit + 1), data.count == size else {
            throw FileError("文件在读取时发生变化或读取失败。")
        }
        return (data, values.contentType?.preferredMIMEType ?? "application/octet-stream")
    }

    private static func png(_ data: Data) throws -> Data {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, width <= 8192, height <= 8192,
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
              png.count <= 20 * 1024 * 1024 else {
            throw FileError("剪贴板图片无法读取，或超过 20 MB。")
        }
        return png
    }

    private func stage(_ data: Data, name: String, mime: String) async throws -> [String: Any] {
        guard let address else { throw FileError("附件连接暂未就绪。") }
        var request = URLRequest(url: address.appendingPathComponent("api/attachments"))
        request.httpMethod = "POST"
        request.setValue(nativeKey, forHTTPHeaderField: "X-Workspace-Native")
        request.setValue(mime, forHTTPHeaderField: "Content-Type")
        request.setValue(name.addingPercentEncoding(withAllowedCharacters: .alphanumerics), forHTTPHeaderField: "X-Workspace-Filename")
        request.httpBody = data
        return try await response(request)
    }

    func action(_ id: String, _ action: String) {
        guard id.utf8.count <= 128, ["preview", "reveal", "open"].contains(action), let address,
              var parts = URLComponents(url: address.appendingPathComponent("api/native-file"), resolvingAgainstBaseURL: false) else { return }
        parts.queryItems = [URLQueryItem(name: "id", value: id)]
        guard let url = parts.url else { return }
        var request = URLRequest(url: url)
        request.setValue(nativeKey, forHTTPHeaderField: "X-Workspace-Native")
        Task { @MainActor in
            do {
                let result = try await response(request)
                guard let path = result["path"] as? String else { throw FileError("文件已移动或不可读取。") }
                let file = URL(fileURLWithPath: path)
                let values = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                guard values.isRegularFile == true, values.isSymbolicLink != true else {
                    throw FileError("只允许查看有效的普通文件。")
                }
                if action == "reveal" {
                    NSWorkspace.shared.activateFileViewerSelecting([file])
                } else if action == "open" && Self.externallyOpenable(file) {
                    let name = result["name"] as? String ?? file.lastPathComponent
                    let copy = try await Task.detached { try WorkspaceExternalFile.handoff(from: file, name: name) }.value
                    if !NSWorkspace.shared.open(copy) { throw FileError("macOS 无法打开此文件。") }
                } else {
                    preview(file, name: result["name"] as? String ?? file.lastPathComponent)
                }
            } catch {
                showError(error.localizedDescription)
            }
        }
    }

    private static func externallyOpenable(_ url: URL) -> Bool {
        ["pdf", "png", "jpg", "jpeg", "gif", "heic", "webp", "tiff", "txt", "md", "rtf",
         "csv", "tsv", "docx", "xlsx", "pptx", "pages", "numbers", "key", "mp3", "wav", "mp4", "mov"]
            .contains(url.pathExtension.lowercased())
    }

    private func preview(_ url: URL, name: String) {
        previewPanel?.orderOut(nil)
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 820, height: 600),
                            styleMask: [.titled, .closable, .resizable, .utilityWindow], backing: .buffered, defer: false)
        panel.title = name
        if let view = QLPreviewView(frame: panel.contentRect(forFrameRect: panel.frame), style: .normal) {
            view.autoresizingMask = [.width, .height]
            view.previewItem = url as NSURL
            panel.contentView = view
        }
        panel.center()
        panel.makeKeyAndOrderFront(nil)
        previewPanel = panel
    }

    private func response(_ request: URLRequest) async throws -> [String: Any] {
        let (bytes, reply) = try await URLSession.shared.data(for: request)
        let object = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any] ?? [:]
        guard (reply as? HTTPURLResponse)?.statusCode == 200 else {
            throw FileError(object["error"] as? String ?? "附件操作没有完成。")
        }
        return object
    }

    @MainActor private func deliver(key: String, attachments: [[String: Any]] = [], errors: [String] = [],
                                    dropOperation: String? = nil) {
        var detail: [String: Any] = ["key": key, "attachments": attachments, "errors": errors]
        if let dropOperation { detail["operation"] = dropOperation }
        emit("workspace-attachments", detail: detail)
    }

    @MainActor private func emit(_ event: String, detail: [String: Any]) {
        let text = String(decoding: WorkspacePreferences.encode(detail), as: UTF8.self)
        browser?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('\(event)',{detail:\(text)}))")
    }

    @MainActor private func showError(_ message: String) {
        guard let window, window.attachedSheet == nil else { return }
        let alert = NSAlert()
        alert.messageText = message
        alert.beginSheetModal(for: window)
    }

    private struct FileError: LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }
}
