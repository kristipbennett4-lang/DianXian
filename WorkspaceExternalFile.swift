import CryptoKit
import Darwin
import Foundation

/// Creates a private, durable handoff for another application. Finder and Quick Look still use the original.
enum WorkspaceExternalFile {
    static func handoff(from source: URL, name: String) throws -> URL {
        guard source.isFileURL, !name.isEmpty, name != ".", name != "..",
              !name.contains("/"), !name.contains("\u{0000}"),
              (name as NSString).pathExtension.lowercased() == source.pathExtension.lowercased() else {
            throw Failure("文件名或类型无法确认。")
        }
        let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                               appropriateFor: nil, create: false)
            .appendingPathComponent("Codex Workspace", isDirectory: true)
            .appendingPathComponent("Opened Files", isDirectory: true)
        try privateDirectory(base)
        let inputDescriptor = Darwin.open(source.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard inputDescriptor >= 0 else { throw Failure("当前窗口无法读取原件。文件可能已移动或尚未授权。") }
        let input = FileHandle(fileDescriptor: inputDescriptor, closeOnDealloc: true)
        defer { try? input.close() }
        var original = stat()
        guard fstat(inputDescriptor, &original) == 0, original.st_mode & S_IFMT == S_IFREG else {
            throw Failure("只能打开可读取的普通文件。")
        }

        let temporary = base.appendingPathComponent(".\(UUID().uuidString).part")
        let outputDescriptor = Darwin.open(temporary.path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600)
        guard outputDescriptor >= 0 else { throw Failure("无法准备供外部应用读取的副本。") }
        let output = FileHandle(fileDescriptor: outputDescriptor, closeOnDealloc: true)
        defer {
            try? output.close()
            try? FileManager.default.removeItem(at: temporary)
        }
        var digest = SHA256()
        var total: Int64 = 0
        while let bytes = try input.read(upToCount: 1024 * 1024), !bytes.isEmpty {
            try output.write(contentsOf: bytes)
            digest.update(data: bytes)
            total += Int64(bytes.count)
        }
        var checked = stat()
        guard fstat(inputDescriptor, &checked) == 0, total == original.st_size, total == checked.st_size,
              original.st_mtimespec.tv_sec == checked.st_mtimespec.tv_sec,
              original.st_mtimespec.tv_nsec == checked.st_mtimespec.tv_nsec else {
            throw Failure("原文件在读取途中发生变化，请重新打开。")
        }
        try output.synchronize()
        let key = digest.finalize().map { String(format: "%02x", $0) }.joined()
        let folder = base.appendingPathComponent(key, isDirectory: true)
        try privateDirectory(folder)
        let copy = folder.appendingPathComponent(name)
        if Darwin.link(temporary.path, copy.path) != 0 {
            guard errno == EEXIST else { throw Failure("无法保存供外部应用读取的副本。") }
        }
        var saved = stat()
        guard lstat(copy.path, &saved) == 0, saved.st_mode & S_IFMT == S_IFREG,
              saved.st_uid == getuid(), saved.st_mode & 0o077 == 0, saved.st_size == total else {
            throw Failure("外部应用副本不可核对，请在 Finder 中查看原件。")
        }
        return copy
    }

    private static func privateDirectory(_ url: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        var info = stat()
        guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
              info.st_uid == getuid(), info.st_mode & 0o077 == 0 else {
            throw Failure("外部打开目录的权限不适合存放此文件。")
        }
    }

    private struct Failure: LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }
}
