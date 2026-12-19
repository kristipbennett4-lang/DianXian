import Darwin
import Foundation

enum WorkspaceInstance {
    // A single application ID spans all releases. The publisher takes the same
    // advisory lock while swapping Contents, so no host reads a mixed package.
    static func acquire(identity: String, in directory: URL = FileManager.default.temporaryDirectory) -> Int32? {
        let file = directory.appendingPathComponent("\(identity).instance-lock")
        let descriptor = open(file.path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, S_IRUSR | S_IWUSR)
        guard descriptor >= 0 else { return nil }
        if flock(descriptor, LOCK_EX | LOCK_NB) != 0 {
            close(descriptor)
            return nil
        }
        return descriptor
    }
}
