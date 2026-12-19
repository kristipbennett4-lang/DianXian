import Foundation

typealias Preferences = [String: Any]

enum WorkspacePreferences {
    static let key = "workspace-client-preferences"
    static let integratedID = "local.my-ai.project-chat.workspace-main"
    static let priorDomains = [
        "local.my-ai.project-chat",
        "local.my-ai.project-chat.sidebar",
        "local.my-ai.project-chat.project-list",
        "local.my-ai.project-chat.workspace",
        "local.my-ai.project-chat.workspace-v14",
        "local.my-ai.project-chat.workspace-v15",
        "local.my-ai.project-chat.workspace-v151",
        "local.my-ai.project-chat.workspace-v16",
        "local.my-ai.project-chat.workspace-v161",
        "local.my-ai.project-chat.workspace-v17",
        "local.my-ai.project-chat.workspace-v171",
        "local.my-ai.project-chat.workspace-v172",
        "local.my-ai.project-chat.workspace-v173",
        "local.my-ai.project-chat.workspace-v18",
        "local.my-ai.project-chat.workspace-v181",
        "local.my-ai.project-chat.workspace-v182",
        "local.my-ai.project-chat.workspace-v183",
        "local.my-ai.project-chat.workspace-v184",
        "local.my-ai.project-chat.workspace-v185",
        "local.my-ai.project-chat.workspace-v186",
        "local.my-ai.project-chat.workspace-v187",
        "local.my-ai.project-chat.workspace-v188",
        "local.my-ai.project-chat.workspace-v189",
        "local.my-ai.project-chat.workspace-v190",
    ]

    static func decode(_ text: String?) -> Preferences? {
        guard let text else { return nil }
        return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? Preferences
    }

    static func encode(_ preferences: Preferences) -> Data {
        (try? JSONSerialization.data(withJSONObject: preferences, options: [.sortedKeys])) ?? Data("{}".utf8)
    }

    static func merge(_ sources: [Preferences]) -> Preferences {
        var merged: Preferences = [:]
        for source in sources {
            for (key, value) in source {
                if ["drafts", "draftModels", "draftAttachments", "map", "newAttempts", "sendAttempts"].contains(key),
                   let entries = value as? Preferences {
                    var collected = merged[key] as? Preferences ?? [:]
                    for (id, entry) in entries {
                        if ["newAttempts", "sendAttempts"].contains(key),
                           let saved = collected[id] as? Preferences,
                           let attempt = entry as? Preferences,
                           let priorNonce = saved["nonce"] as? String,
                           let nonce = attempt["nonce"] as? String, priorNonce != nonce {
                            var uncertain = attempt
                            uncertain["status"] = "unknown"
                            uncertain["openURL"] = attempt["openURL"] ?? saved["openURL"]
                            collected[id] = uncertain
                        } else {
                            collected[id] = entry
                        }
                    }
                    merged[key] = collected
                } else {
                    merged[key] = value
                }
            }
        }
        return merged
    }

    static func migrated(_ sources: [(String, Preferences)]) -> Preferences {
        // Do not bring back deleted drafts from earlier per-release stores.
        if let latest = sources.last(where: { priorDomains.suffix(4).contains($0.0) }) { return latest.1 }
        return merge(sources.map { $0.1 })
    }

    static func load(defaults: UserDefaults = .standard, bundleID: String? = Bundle.main.bundleIdentifier) -> Preferences {
        if let current = decode(defaults.string(forKey: key)) { return current }
        if bundleID != integratedID {
            return decode(UserDefaults(suiteName: priorDomains[0])?.string(forKey: key)) ?? [:]
        }
        let sources = priorDomains.compactMap { domain -> (String, Preferences)? in
            guard let stored = decode(UserDefaults(suiteName: domain)?.string(forKey: key)) else { return nil }
            return (domain, stored)
        }
        // The previous integrated version already merged the early domains. Its missing keys can be deliberate deletions.
        let merged = migrated(sources)
        if !sources.isEmpty {
            defaults.set(encode(Dictionary(uniqueKeysWithValues: sources)), forKey: "workspace-preferences-before-migration")
            defaults.set(String(decoding: encode(merged), as: UTF8.self), forKey: key)
        }
        return merged
    }
}

// The historical UserDefaults entry is kept for small workspaces. Never
// truncate a dictionary of drafts, references and send receipts to make it fit.
struct WorkspaceStore {
    let defaults: UserDefaults
    let identity: String
    let directory: URL
    let queue = DispatchQueue(label: "workspace.preferences")
    static let limit = 16 * 1024 * 1024
    static let inlineLimit = 1_900_000
    var file: URL { directory.appendingPathComponent(identity + ".json") }

    init(defaults: UserDefaults = .standard,
         identity: String = Bundle.main.bundleIdentifier ?? WorkspacePreferences.integratedID,
         directory: URL? = nil) {
        self.defaults = defaults
        self.identity = identity
        self.directory = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Codex Workspace/Preferences", isDirectory: true)
    }

    enum Failure: Error { case tooLarge, invalid, unwritable }

    func read() throws -> Preferences {
        let manager = FileManager.default
        if manager.fileExists(atPath: file.path) {
            let data = try Data(contentsOf: file)
            guard data.count <= Self.limit,
                  let value = try JSONSerialization.jsonObject(with: data) as? Preferences else { throw Failure.invalid }
            return value
        }
        // A damaged current store must not resurrect a superseded legacy draft.
        if defaults.object(forKey: WorkspacePreferences.key) != nil {
            guard let value = WorkspacePreferences.decode(defaults.string(forKey: WorkspacePreferences.key))
            else { throw Failure.invalid }
            return value
        }
        return WorkspacePreferences.load(defaults: defaults, bundleID: identity)
    }

    func save(_ text: String) throws {
        let data = Data(text.utf8)
        guard data.count <= Self.limit else { throw Failure.tooLarge }
        guard (try? JSONSerialization.jsonObject(with: data)) is Preferences else { throw Failure.invalid }
        let manager = FileManager.default
        let usingFile = manager.fileExists(atPath: file.path)
        if data.count < Self.inlineLimit {
            defaults.set(text, forKey: WorkspacePreferences.key)
            guard defaults.string(forKey: WorkspacePreferences.key) == text else { throw Failure.unwritable }
            if usingFile {
                // A failed downgrade leaves the last valid full snapshot in place.
                guard defaults.synchronize() else { throw Failure.unwritable }
                try manager.removeItem(at: file)
            }
            return
        }
        try manager.createDirectory(at: directory, withIntermediateDirectories: true,
                                    attributes: [.posixPermissions: 0o700])
        let pending = directory.appendingPathComponent(UUID().uuidString + ".pending")
        defer { try? manager.removeItem(at: pending) }
        guard manager.createFile(atPath: pending.path, contents: data, attributes: [.posixPermissions: 0o600]),
              try Data(contentsOf: pending) == data,
              rename(pending.path, file.path) == 0 else { throw Failure.unwritable }
    }
}
