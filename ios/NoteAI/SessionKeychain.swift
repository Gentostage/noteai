import Foundation
import Security

struct WebSession: Codable, Equatable, Sendable {
    let token: String
    let expiresAt: Date
}

// Команда может запускаться без веб-страницы. Доступ к Keychain синхронный,
// поэтому чтение, обновление и очистку выполняем последовательно вне MainActor.
actor SessionKeychain {
    static let shared = SessionKeychain(service: "app.noteai.trial.record")

    private let service: String

    init(service: String) {
        self.service = service
    }

    private func query(_ id: UUID? = nil) -> [String: Any] {
        var attributes: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrSynchronizable as String: false,
        ]
        if let id { attributes[kSecAttrAccount as String] = id.uuidString }
        return attributes
    }

    func token(for id: UUID, now: Date = Date()) throws -> String? {
        guard let item = try storedItem(for: id) else { return nil }
        guard let data = item as? Data,
              let session = try? JSONDecoder().decode(WebSession.self, from: data),
              session.expiresAt > now, !session.token.isEmpty else {
            try remove(id)
            return nil
        }
        return session.token
    }

    func removeToken(ifMatching token: String, for id: UUID) throws {
        guard let data = try storedItem(for: id) as? Data,
              let session = try? JSONDecoder().decode(WebSession.self, from: data),
              session.token == token else { return }
        try remove(id)
    }

    private func storedItem(for id: UUID) throws -> CFTypeRef? {
        var request = query(id)
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        try check(status)
        return result
    }

    func update(_ session: WebSession?, for id: UUID) throws {
        guard !Task.isCancelled else { return }
        guard let session else { return try remove(id) }
        let key = query(id)
        let values: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(session),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(key as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            let item = key.merging(values) { _, value in value }
            try check(SecItemAdd(item as CFDictionary, nil))
        } else {
            try check(status)
        }
    }

    // Keychain переживает удаление приложения, а каталоги WebKit могут уже исчезнуть.
    func removeUnused(keeping current: UUID?) throws {
        guard let current else { return try remove(nil) }
        var request = query()
        request[kSecMatchLimit as String] = kSecMatchLimitAll
        request[kSecReturnAttributes as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return }
        try check(status)
        guard let items = result as? [[String: Any]] else { throw Failure(status: errSecDecode) }
        for item in items {
            if let account = item[kSecAttrAccount as String] as? String,
               let id = UUID(uuidString: account), id != current {
                try remove(id)
            }
        }
    }

    private func remove(_ id: UUID?) throws {
        let status = SecItemDelete(query(id) as CFDictionary)
        if status != errSecItemNotFound { try check(status) }
    }

    private struct Failure: Error { let status: OSStatus }

    private func check(_ status: OSStatus) throws {
        guard status == errSecSuccess else { throw Failure(status: status) }
    }
}
