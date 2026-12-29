import Foundation
import XCTest
@testable import NoteAI

final class ChatRecorderTests: XCTestCase {
    func testContinuesHomeChatAndReadsOnlyMatchingAssistantReply() async throws {
        let transport = ChatTransport([.session, .receipt, .page(text: "**Добавил** [заметку](https://test.invalid/notes).")])
        let result = await record(transport)
        XCTAssertEqual(result, "Добавил заметку.")

        let requests = await transport.requests
        XCTAssertEqual(requests.map { $0.url?.path }, ["/api/auth/session", "/api/messages", "/api/messages"])
        XCTAssertEqual(requests.map { $0.httpMethod }, ["GET", "POST", "GET"])
        guard requests.count == 3 else { return }
        for request in requests {
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer example-token")
            XCTAssertEqual(request.cachePolicy, .reloadIgnoringLocalCacheData)
            XCTAssertFalse(request.httpShouldHandleCookies)
        }
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-NoteAI-Generation"), "test-generation")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-NoteAI-Account"), "test-account")

        let body = try XCTUnwrap(requests[1].httpBody)
        let fields = try JSONDecoder().decode([String: String].self, from: body)
        XCTAssertEqual(fields["text"], "Создай заметку")
        XCTAssertNotNil(fields["clientId"].flatMap(UUID.init(uuidString:)))
        XCTAssertNil(fields["chatId"])
        XCTAssertNil(fields["sectionId"])

        let url = try XCTUnwrap(requests[2].url)
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        XCTAssertEqual(query, [
            URLQueryItem(name: "chatId", value: ChatTransport.chatId),
            URLQueryItem(name: "before", value: "30"),
            URLQueryItem(name: "limit", value: "1"),
        ])
    }

    func testLostPostResponseRetriesSameBodyAndGeneration() async {
        let transport = ChatTransport([.session, .lostConnection, .receipt, .page(text: "Добавил заметку.")])
        let result = await record(transport)
        XCTAssertEqual(result, "Добавил заметку.")

        let posts = await transport.requests.filter { $0.httpMethod == "POST" }
        XCTAssertEqual(posts.count, 2)
        XCTAssertNotNil(posts.first?.httpBody)
        XCTAssertEqual(posts.first?.httpBody, posts.last?.httpBody)
        XCTAssertEqual(posts.last?.value(forHTTPHeaderField: "X-NoteAI-Generation"), "test-generation")
    }

    func testLostPostResponseStaysUncertainWhenRetryIsRejected() async {
        let failures: [ChatTransport.Step] = [.lostConnection, .failure(409, "RESTORED")]
        for next in failures {
            let transport = ChatTransport([.session, .lostConnection, next])
            let result = await record(transport)
            XCTAssertEqual(result, "Не удалось подтвердить отправку. Проверьте чат.")
            let requests = await transport.requests
            XCTAssertEqual(requests.count, 3)
        }
    }

    func testExpiredSessionAndFailedConnectionBeforePosting() async {
        let expired = ChatTransport([.failure(401, "SESSION_EXPIRED")])
        let expiredResult = await record(expired)
        XCTAssertEqual(expiredResult, "Сессия истекла. Войдите в NoteAI снова.")
        let disconnected = ChatTransport([.lostConnection])
        let disconnectedResult = await record(disconnected)
        XCTAssertEqual(disconnectedResult, "Не удалось связаться с сервером NoteAI.")

        let expiredMethods = await expired.requests.map(\.httpMethod)
        let disconnectedMethods = await disconnected.requests.map(\.httpMethod)
        XCTAssertEqual(expiredMethods, ["GET"])
        XCTAssertEqual(disconnectedMethods, ["GET"])
    }

    func testStorageQuotaAndGenerationChangeRejectThePost() async {
        let quota = ChatTransport([.session, .failure(507, "QUOTA")])
        let quotaResult = await record(quota)
        XCTAssertEqual(quotaResult, "Закончилось место для записей в NoteAI.")
        let restored = ChatTransport([.session, .failure(409, "RESTORED")])
        let restoredResult = await record(restored)
        XCTAssertEqual(restoredResult, "Данные NoteAI обновились. Повторите команду.")
    }

    func testModelQuotaAndModelFailureComeFromMatchingTurn() async {
        let quota = ChatTransport([.session, .receipt, .page(
            status: "error", text: "Достигнут месячный предел расхода общего ключа OpenAI.\nУже применено:\nИзменение."
        )])
        let quotaResult = await record(quota)
        XCTAssertEqual(quotaResult, "Достигнут месячный лимит расходов на модель.")
        let failed = ChatTransport([.session, .receipt, .page(status: "error", text: "Не удалось получить ответ от модели.")])
        let failedResult = await record(failed)
        XCTAssertEqual(failedResult, "Не удалось получить ответ. Подробности в чате.")
    }

    func testDeadlineWhileWaitingForReply() async {
        let transport = ChatTransport([.session, .receipt, .page(status: "processing", text: "")])
        let result = await record(transport, budget: .milliseconds(500))
        XCTAssertEqual(result, "Отправлено. Ответ будет в чате.")
    }

    func testReplyCanArriveAfterInterruptedPoll() async {
        let transport = ChatTransport([
            .session, .receipt, .lostConnection, .page(status: "processing", text: "Черновик ответа."),
            .page(text: "Добавил заметку."),
        ])
        let result = await record(transport)
        XCTAssertEqual(result, "Добавил заметку.")
        let methods = await transport.requests.map(\.httpMethod)
        XCTAssertEqual(methods, ["GET", "POST", "GET", "GET", "GET"])
    }

    func testSessionExpiryAfterAcceptanceDoesNotAskForResubmission() async {
        let transport = ChatTransport([.session, .receipt, .failure(401, "SESSION_EXPIRED")])
        let result = await record(transport)
        XCTAssertEqual(result, "Сообщение отправлено. Войдите в NoteAI снова.")
    }

    func testDeadlineDuringUnconfirmedPost() async {
        let transport = ChatTransport([.session, .hanging])
        let started = ContinuousClock().now
        let result = await record(transport, budget: .milliseconds(500))
        XCTAssertEqual(result, "Не удалось подтвердить отправку. Проверьте чат.")
        XCTAssertLessThan(started.duration(to: ContinuousClock().now), .seconds(3))
    }

    func testBlankInputMakesNoRequests() async {
        let transport = ChatTransport([])
        let result = await record(transport, text: " \n ")
        XCTAssertEqual(result, "Скажите, что записать.")
        let requests = await transport.requests
        XCTAssertTrue(requests.isEmpty)
    }

    func testMarkdownLinksFormattingAndLists() {
        let backtick = "\u{0060}"
        XCTAssertEqual(SpokenReply.plainText("""
            ## Итог

            - [x] Сохранил **заметку** [[План]]
            > Проверьте [подробности](https://test.invalid/details) и \(backtick)код\(backtick).
            """), "Итог Сохранил заметку План Проверьте подробности и код.")
    }

    func testSilentMarkdownAndTruncation() {
        XCTAssertNil(SpokenReply.plainText("~~~swift\nlet value = 5\n~~~"))
        let spoken = SpokenReply.plainText(String(repeating: "Заметка ", count: 40))
        XCTAssertLessThanOrEqual(spoken?.count ?? 221, 220)
        XCTAssertEqual(spoken?.last, "…")
    }

    private func record(
        _ transport: ChatTransport, budget: Duration = .seconds(5), text: String = "  Создай заметку \n"
    ) async -> String {
        let origin = ServerOrigin("https://test.invalid")!
        let recorder = ChatRecorder(origin: origin, token: "example-token", fetch: {
            try await transport.data(for: $0)
        })
        return await recorder.send(text, deadline: ContinuousClock().now.advanced(by: budget))
    }
}

private actor ChatTransport {
    enum Step {
        case session
        case receipt
        case page(status: String = "done", text: String)
        case failure(Int, String)
        case lostConnection
        case hanging
    }

    static let chatId = "d1d56d55-0032-40f3-bdd1-2db6ea872f25"
    static let userId = "c406c51e-334b-491b-94c9-307f0d668f23"

    private var steps: [Step]
    private(set) var requests: [URLRequest] = []

    init(_ steps: [Step]) {
        self.steps = steps
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        guard !steps.isEmpty else { throw URLError(.badServerResponse) }
        switch steps.removeFirst() {
        case .session:
            return try response(request, 200, ["account": ["id": "test-account"], "generation": "test-generation"])
        case .receipt:
            let body = try XCTUnwrap(request.httpBody)
            let fields = try JSONDecoder().decode([String: String].self, from: body)
            return try response(request, 202, [
                "id": Self.userId, "clientId": try XCTUnwrap(fields["clientId"]),
                "role": "user", "chatId": Self.chatId, "position": 29,
            ])
        case let .page(status, text):
            return try response(request, 200, [
                "chat": ["id": Self.chatId, "sectionId": NSNull()],
                "items": [
                    ["chatId": Self.chatId, "role": "assistant", "status": "done",
                     "replyTo": "e07e6201-5265-4efa-b710-733c764f6d69", "text": "Чужой ответ."],
                    ["chatId": Self.chatId, "role": "user", "status": "done",
                     "replyTo": Self.userId, "text": "Чужой текст."],
                    ["chatId": "c0efa1e6-5622-48c4-9ec8-153ed79e4fbb", "role": "assistant", "status": "done",
                     "replyTo": Self.userId, "text": "Ответ из другого чата."],
                    ["chatId": Self.chatId, "role": "assistant", "status": status,
                     "replyTo": Self.userId, "text": text],
                ],
            ])
        case let .failure(status, code):
            return try response(request, status, ["error": ["code": code]])
        case .lostConnection:
            throw URLError(.networkConnectionLost)
        case .hanging:
            try await Task.sleep(for: .seconds(30))
            throw URLError(.timedOut)
        }
    }

    private func response(
        _ request: URLRequest, _ status: Int, _ body: [String: Any]
    ) throws -> (Data, HTTPURLResponse) {
        let url = try XCTUnwrap(request.url)
        let response = try XCTUnwrap(HTTPURLResponse(
            url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil
        ))
        return (try JSONSerialization.data(withJSONObject: body), response)
    }
}
