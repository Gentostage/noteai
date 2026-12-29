import Foundation

// Используется вне веб-страницы. У проверки адреса нет сессии, а у Siri есть только Bearer.
final class OriginSession: NSObject, URLSessionTaskDelegate {
    private let origin: ServerOrigin
    private let session: URLSession

    init(origin: ServerOrigin) {
        self.origin = origin
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 6
        config.timeoutIntervalForResource = 10
        session = URLSession(configuration: config)
        super.init()
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard origin.contains(request.url) else { throw URLError(.badURL) }
        let (data, response) = try await session.data(for: request, delegate: self)
        guard let http = response as? HTTPURLResponse, origin.contains(http.url) else {
            throw URLError(.badServerResponse)
        }
        return (data, http)
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        // Не повторяем POST по чужому указанию, даже если его заменили на GET.
        let localRead = task.originalRequest?.httpMethod == "GET" && origin.contains(request.url)
        completionHandler(localRead ? request : nil)
    }

    enum ConnectionError: Error {
        case wrongSite, unavailable
    }

    func checkServer() async throws {
        // Ответа {"ok":true} недостаточно для отличия NoteAI от других сервисов.
        struct Manifest: Decodable { let name: String; let short_name: String }
        struct Health: Decodable { let ok: Bool }
        let decoder = JSONDecoder()
        let (manifestData, manifestResponse) = try await data(for: URLRequest(url: origin.url.appending(path: "manifest.webmanifest")))
        guard manifestResponse.statusCode < 500 else { throw ConnectionError.unavailable }
        guard manifestResponse.statusCode == 200,
              let manifest = try? decoder.decode(Manifest.self, from: manifestData),
              manifest.name == "NoteAI", manifest.short_name == "NoteAI" else { throw ConnectionError.wrongSite }

        let (healthData, response) = try await data(for: URLRequest(url: origin.url.appending(path: "api/health")))
        guard response.statusCode < 500 else { throw ConnectionError.unavailable }
        guard response.statusCode == 200, let health = try? decoder.decode(Health.self, from: healthData)
        else { throw ConnectionError.wrongSite }
        guard health.ok else { throw ConnectionError.unavailable }
    }
}
