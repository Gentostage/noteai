import AppIntents
import Foundation
import WebKit

struct RecordIntent: AppIntent {
    static var title: LocalizedStringResource = "Записать"
    static var openAppWhenRun: Bool = false

    @Parameter(title: "Текст", requestValueDialog: "Что записать?")
    var text: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let reply = await Self.record(text, profile: ServerProfile.load())
        return .result(dialog: "\(reply)")
    }

    @MainActor
    static func record(_ text: String, profile: ServerProfile?) async -> String {
        guard let profile else { return "Сначала укажите адрес сервера в NoteAI." }
        let deadline = ContinuousClock().now.advanced(by: .seconds(20))
        let store = WKWebsiteDataStore(forIdentifier: profile.storeID)
        // WebKit может запускаться в фоне. На чтение сессии действует тот же общий предел.
        let (stream, continuation) = AsyncStream<[HTTPCookie]>.makeStream()
        store.httpCookieStore.getAllCookies { cookies in
            continuation.yield(cookies)
            continuation.finish()
        }
        let timer = Task {
            try await ContinuousClock().sleep(until: deadline)
            continuation.finish()
        }
        defer { timer.cancel() }
        var batches = stream.makeAsyncIterator()
        guard let cookies = await batches.next() else { return "Не удалось проверить вход в NoteAI." }
        guard let token = profile.sessionToken(in: cookies), profile == ServerProfile.load() else {
            return "Войдите в NoteAI и повторите команду."
        }
        return await ChatRecorder(origin: profile.origin, token: token).send(text, deadline: deadline)
    }
}

struct NoteAIShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: RecordIntent(),
            phrases: [
                "Запиши в \(.applicationName)",
                "Добавь запись в \(.applicationName)",
                "Записать в \(.applicationName)"
            ],
            shortTitle: "Записать",
            systemImageName: "square.and.pencil"
        )
    }
}
