import AppKit
import Darwin
import Foundation

// A private live-instance marker, scoped to the lifetime of the existing lock.
// It contains a PID and a fixed state only. Never serialize a URL, page text,
// title, count, user ID, command, or preference here. It cannot control the app.
final class WorkspaceStartup {
    enum Stage: String {
        case connecting, page, catalog, ready, empty, limited, offline, serviceError, pageError
        var failed: Bool { self == .serviceError || self == .pageError }
    }
    private let fd: Int32?
    private(set) var stage: Stage = .connecting
    private static let marker = "PC1 "
    private static let length = 40

    init(lock: Int32) {
        var info = stat()
        var header = [UInt8](repeating: 0, count: Self.marker.utf8.count)
        if fstat(lock, &info) == 0, info.st_uid == getuid(), info.st_nlink == 1,
           info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o077 == 0,
           info.st_size == 0 || (info.st_size == Self.length &&
               pread(lock, &header, header.count, 0) == header.count && header == Array(Self.marker.utf8)) {
            fd = lock
        } else {
            fd = nil
        }
        record(.connecting)
    }

    func record(_ value: Stage) {
        stage = value
        guard let fd else { return }
        let text = "\(Self.marker)\(getpid()) \(value.rawValue)"
        let bytes = Array(text.padding(toLength: Self.length - 1, withPad: " ", startingAt: 0).utf8) + [UInt8(10)]
        bytes.withUnsafeBytes { _ = pwrite(fd, $0.baseAddress, $0.count, 0) }
    }

    func finish() { if let fd { _ = ftruncate(fd, 0) } }

    // Only a fully wired local page may publish these four states. Disconnect
    // and recovery are owned by the native host, never by late page events.
    func pageState(_ value: String) {
        guard [.page, .catalog, .limited, .empty, .ready].contains(stage),
              let next = Stage(rawValue: value), [.catalog, .limited, .empty, .ready].contains(next),
              next != stage else { return }
        record(next)
    }
}

// A native action remains operable when the web client itself did not load.
// This view is used only before the page accepts edits.
final class WorkspaceRecoveryView: NSView {
    private let retry: () -> Void
    private let button = NSButton(title: "重试", target: nil, action: nil)

    init(frame: NSRect, service: Bool, retry: @escaping () -> Void) {
        self.retry = retry
        super.init(frame: frame)
        let image = NSImageView()
        image.image = NSApp.applicationIconImage
        image.imageScaling = .scaleProportionallyUpOrDown
        image.setAccessibilityElement(false)
        let heading = NSTextField(labelWithString: service ? "本机服务没有启动" : "工作区界面没有载入")
        heading.font = .systemFont(ofSize: 22, weight: .semibold)
        heading.alignment = .center
        let explanation = service ? "请重试连接本机服务。已保存的草稿会保留。" :
            "请重新载入界面，已保存的草稿会保留。"
        let note = NSTextField(wrappingLabelWithString: explanation + "\n重试不会发送消息。")
        note.font = .systemFont(ofSize: 14)
        note.textColor = .secondaryLabelColor
        note.alignment = .center
        note.maximumNumberOfLines = 3
        button.title = service ? "重试连接" : "重新载入"
        button.bezelStyle = .rounded
        button.controlSize = .large
        button.identifier = NSUserInterfaceItemIdentifier("workspace-retry-start")
        button.keyEquivalent = "\r"
        button.target = self
        button.action = #selector(runRetry)
        let tip = NSTextField(labelWithString: "也可以按 ⌘R 重试")
        tip.textColor = .secondaryLabelColor
        tip.font = .systemFont(ofSize: 12)
        let stack = NSStackView(views: [image, heading, note, button, tip])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 10
        stack.setCustomSpacing(16, after: image)
        stack.setCustomSpacing(18, after: note)
        stack.setCustomSpacing(7, after: button)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor, constant: -8),
            image.widthAnchor.constraint(equalToConstant: 80),
            image.heightAnchor.constraint(equalToConstant: 80),
            note.widthAnchor.constraint(equalToConstant: 396),
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 130),
        ])
    }
    required init?(coder: NSCoder) { nil }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.windowBackgroundColor.setFill()
        dirtyRect.fill()
    }
    @objc private func runRetry() { retry() }
}
