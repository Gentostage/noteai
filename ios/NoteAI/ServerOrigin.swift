import Foundation

struct ServerOrigin: Equatable, Sendable {
    let url: URL

    init?(_ raw: String) {
        let address = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !address.isEmpty, !address.contains("\\"), !address.contains(where: { $0.isWhitespace }) else { return nil }
        let absolute = address.contains("://") ? address : "https://" + address
        guard let components = URLComponents(string: absolute),
              let scheme = components.scheme?.lowercased(), scheme == "https" || scheme == "http",
              components.user == nil, components.password == nil,
              let host = components.url?.host?.lowercased(), !host.isEmpty,
              !host.hasPrefix("."), !host.contains(".."), !host.contains("%"),
              (1...65535).contains(components.port ?? 443) else { return nil }
        if scheme == "http", host != "localhost", host != "127.0.0.1", !host.hasSuffix(".local") { return nil }

        var base = URLComponents()
        base.scheme = scheme
        base.host = host
        if let port = components.port, port != (scheme == "https" ? 443 : 80) {
            base.port = port
        }
        guard let url = base.url else { return nil }
        self.url = url
    }

    func contains(_ other: URL?) -> Bool {
        guard let other, other.scheme != nil else { return false }
        return ServerOrigin(other.absoluteString) == self
    }

    func ownsBlob(_ other: URL) -> Bool {
        guard other.scheme == "blob" else { return false }
        return contains(URL(string: String(other.absoluteString.dropFirst("blob:".count))))
    }

    func matches(scheme: String, host: String, port: Int) -> Bool {
        let defaultPort = scheme == "https" ? 443 : 80
        return scheme == url.scheme && host.lowercased() == url.host
            && (port == 0 ? defaultPort : port) == (url.port ?? defaultPort)
    }
}

// Одна запись в настройках связывает адрес с отдельным профилем WebKit.
// Cookie не различают порты, поэтому сравнения одного домена недостаточно.
struct ServerProfile: Equatable, Sendable {
    let origin: ServerOrigin
    let storeID: UUID

    static func load(from defaults: UserDefaults = .standard) -> Self? {
        guard let values = defaults.dictionary(forKey: "server") as? [String: String],
              let address = values["origin"], let origin = ServerOrigin(address),
              let id = values["storeID"], let storeID = UUID(uuidString: id) else { return nil }
        return ServerProfile(origin: origin, storeID: storeID)
    }

    static func select(_ origin: ServerOrigin, in defaults: UserDefaults = .standard) -> Self {
        if let current = load(from: defaults), current.origin == origin { return current }
        let profile = Self(origin: origin, storeID: UUID())
        defaults.set(["origin": origin.url.absoluteString, "storeID": profile.storeID.uuidString], forKey: "server")
        return profile
    }

    func session(in cookies: [HTTPCookie], now: Date = Date()) -> WebSession? {
        for cookie in cookies {
            guard cookie.name == "noteai_session", cookie.isHTTPOnly, cookie.path == "/",
                  cookie.domain.lowercased() == origin.url.host,
                  !cookie.isSecure || origin.url.scheme == "https",
                  let expiresAt = cookie.expiresDate, expiresAt > now, !cookie.value.isEmpty else { continue }
            return WebSession(token: cookie.value, expiresAt: expiresAt)
        }
        return nil
    }
}
