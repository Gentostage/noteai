import Foundation

struct ChatRecorder {
    typealias Fetch = @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)

    private let origin: ServerOrigin
    private let token: String
    private let fetch: Fetch
    private let onUnauthorized: @Sendable () async -> Void
    private let clock = ContinuousClock()

    init(origin: ServerOrigin, token: String, onUnauthorized: @escaping @Sendable () async -> Void) {
        let network = OriginSession(origin: origin)
        self.init(
            origin: origin, token: token, fetch: { try await network.data(for: $0) },
            onUnauthorized: onUnauthorized
        )
    }

    init(
        origin: ServerOrigin, token: String, fetch: @escaping Fetch,
        onUnauthorized: @escaping @Sendable () async -> Void
    ) {
        self.origin = origin
        self.token = token
        self.fetch = fetch
        self.onUnauthorized = onUnauthorized
    }

    func send(_ text: String, deadline: ContinuousClock.Instant) async -> String {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return "Скажите, что записать." }
        guard text.utf16.count <= 16_000 else { return "Сообщение слишком длинное." }

        let session: Session
        do {
            session = try await read(request("auth/session"), deadline: deadline)
        } catch let failure as Rejection {
            return failure.dialog
        } catch {
            return "Не удалось связаться с сервером NoteAI."
        }

        // Повтор отправляет те же байты и остаётся в том же поколении данных.
        let submission = Submission(clientId: UUID().uuidString.lowercased(), text: text)
        guard let body = try? JSONEncoder().encode(submission) else {
            return "Не удалось подготовить сообщение."
        }
        var post = request("messages", session: session)
        post.httpMethod = "POST"
        post.httpBody = body
        post.setValue("application/json", forHTTPHeaderField: "Content-Type")

        for attempt in 0..<2 {
            guard clock.now < deadline, !Task.isCancelled else {
                return attempt == 0 ? "Не успел отправить сообщение." : Dialog.uncertain
            }
            do {
                let receipt: Receipt = try await read(post, deadline: deadline)
                guard receipt.clientId == submission.clientId, receipt.role == "user",
                      receipt.position > 0, receipt.position < Int.max else { return Dialog.uncertain }
                return await waitForReply(receipt, session: session, deadline: deadline)
            } catch let failure as Rejection {
                // После потери отклика новый отказ не объясняет исход первой отправки.
                if attempt > 0 || failure.mayHaveBeenAccepted { return Dialog.uncertain }
                return failure.dialog
            } catch {
                guard attempt == 0, Self.canRetry(error) else { return Dialog.uncertain }
            }
        }
        return Dialog.uncertain
    }

    private func waitForReply(
        _ receipt: Receipt, session: Session, deadline: ContinuousClock.Instant
    ) async -> String {
        // Сервер отбирает строки пользователя до before и возвращает ход целиком.
        let poll = request("messages", session: session, query: [
            URLQueryItem(name: "chatId", value: receipt.chatId.uuidString.lowercased()),
            URLQueryItem(name: "before", value: String(receipt.position + 1)),
            URLQueryItem(name: "limit", value: "1"),
        ])
        while clock.now < deadline, !Task.isCancelled {
            do {
                let page: Page = try await read(poll, deadline: deadline)
                guard page.chat?.id == receipt.chatId, page.chat?.sectionId == nil else {
                    return Dialog.checkChat
                }
                if let reply = page.items.first(where: {
                    $0.role == "assistant" && $0.replyTo == receipt.id && $0.chatId == receipt.chatId
                }) {
                    switch reply.status {
                    case "done":
                        return SpokenReply.plainText(reply.text) ?? "Ответ в чате."
                    case "error":
                        // Текущий API передаёт причину ошибки хода в тексте.
                        if reply.text.hasPrefix("Достигнут месячный предел расхода общего ключа OpenAI.") {
                            return Dialog.modelQuota
                        }
                        return "Не удалось получить ответ. Подробности в чате."
                    default:
                        break
                    }
                }
            } catch let failure as Rejection {
                if failure.status == 401 {
                    return "Сообщение отправлено. Войдите в NoteAI снова."
                }
                if failure.status < 500 && failure.status != 429 { return Dialog.checkChat }
            } catch is DecodingError {
                return Dialog.checkChat
            } catch {
                // Связь может восстановиться до окончания команды. Повторяем только чтение.
            }
            try? await clock.sleep(until: min(deadline, clock.now.advanced(by: .milliseconds(650))))
        }
        return "Отправлено. Ответ будет в чате."
    }

    private func request(
        _ path: String, session: Session? = nil, query: [URLQueryItem] = []
    ) -> URLRequest {
        let endpoint = origin.url.appending(path: "api").appending(path: path)
        let url = query.isEmpty ? endpoint : endpoint.appending(queryItems: query)
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpShouldHandleCookies = false
        if let session {
            request.setValue(session.account.id, forHTTPHeaderField: "X-NoteAI-Account")
            request.setValue(session.generation, forHTTPHeaderField: "X-NoteAI-Generation")
        }
        return request
    }

    private func read<Value: Decodable>(
        _ request: URLRequest, deadline: ContinuousClock.Instant
    ) async throws -> Value {
        try Task.checkCancellation()
        guard clock.now < deadline else { throw DeadlineReached() }
        let fetch = self.fetch
        let clock = self.clock
        let (data, response) = try await withThrowingTaskGroup(of: (Data, HTTPURLResponse).self) { group in
            group.addTask { try await fetch(request) }
            group.addTask {
                try await clock.sleep(until: deadline)
                throw DeadlineReached()
            }
            defer { group.cancelAll() }
            guard let result = try await group.next() else { throw CancellationError() }
            return result
        }
        guard (200..<300).contains(response.statusCode) else {
            if response.statusCode == 401 { await onUnauthorized() }
            let code = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error.code
            throw Rejection(status: response.statusCode, code: code)
        }
        return try JSONDecoder().decode(Value.self, from: data)
    }

    private static func canRetry(_ error: Error) -> Bool {
        switch (error as? URLError)?.code {
        case .networkConnectionLost, .timedOut, .notConnectedToInternet, .cannotConnectToHost,
             .cannotFindHost, .dnsLookupFailed:
            return true
        default:
            return false
        }
    }
}

private extension ChatRecorder {
    struct Session: Decodable {
        struct Account: Decodable { let id: String }
        let account: Account
        let generation: String
    }

    struct Submission: Encodable {
        let clientId: String
        let text: String
        // sectionId и chatId опущены: сервер продолжает последний чат Главной.
    }

    struct Receipt: Decodable {
        let id: UUID
        let clientId: String
        let chatId: UUID
        let role: String
        let position: Int
    }

    struct Page: Decodable {
        struct Chat: Decodable {
            let id: UUID
            let sectionId: UUID?
        }

        struct Item: Decodable {
            let chatId: UUID
            let replyTo: UUID?
            let role: String
            let status: String
            let text: String
        }

        let chat: Chat?
        let items: [Item]
    }

    struct DeadlineReached: Error {}

    struct ErrorBody: Decodable {
        struct APIError: Decodable { let code: String }
        let error: APIError
    }

    struct Rejection: Error {
        let status: Int
        let code: String?

        var mayHaveBeenAccepted: Bool {
            (300..<400).contains(status) || (
                status >= 500 && status != 507 && code != "QUOTA" && code != "BUSY" && code != "MIGRATION"
            )
        }

        var dialog: String {
            switch code {
            case "QUOTA": return "Закончилось место для записей в NoteAI."
            case "MODEL_SPEND_LIMIT": return Dialog.modelQuota
            case "RESTORED": return "Данные NoteAI обновились. Повторите команду."
            case "ACCOUNT_CHANGED": return "Аккаунт NoteAI сменился. Откройте приложение."
            case "BUSY": return "Сервер NoteAI занят. Повторите позже."
            default:
                switch status {
                case 401: return "Сессия истекла. Войдите в NoteAI снова."
                case 403: return "Отправка недоступна для этого аккаунта NoteAI."
                case 429: return "Слишком много запросов. Повторите позже."
                case 507: return "Закончилось место для записей в NoteAI."
                case 500...599: return "Сервер NoteAI временно недоступен."
                default: return "Сервер NoteAI отклонил запрос."
                }
            }
        }
    }

    enum Dialog {
        static let uncertain = "Не удалось подтвердить отправку. Проверьте чат."
        static let checkChat = "Сообщение отправлено. Проверьте чат."
        static let modelQuota = "Достигнут месячный лимит расходов на модель."
    }
}
