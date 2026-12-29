import AppIntents
import Foundation

struct RecordIntent: AppIntent {
    static var title: LocalizedStringResource = "Записать"
    static var openAppWhenRun: Bool = false
    static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }

    #if DEBUG && targetEnvironment(simulator)
    @MainActor private(set) static var testReply: String?
    #endif

    @Parameter(title: "Текст", requestValueDialog: "Что записать?")
    var text: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let reply = await Self.record(text, profile: ServerProfile.load())
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["NOTEAI_UI_RECORD"] != nil {
            await MainActor.run { Self.testReply = reply }
        }
        #endif
        return .result(dialog: "\(reply)")
    }

    static func record(_ text: String, profile: ServerProfile?) async -> String {
        guard let profile else { return "Сначала укажите адрес сервера в NoteAI." }
        let deadline = ContinuousClock().now.advanced(by: .seconds(20))
        let storeID = profile.storeID
        let token: String?
        do {
            token = try await SessionKeychain.shared.token(for: storeID)
        } catch {
            return "Не удалось проверить вход в NoteAI."
        }
        guard let token, profile == ServerProfile.load() else {
            return "Войдите в NoteAI и повторите команду."
        }
        let recorder = ChatRecorder(origin: profile.origin, token: token) {
            do {
                try await SessionKeychain.shared.removeToken(ifMatching: token, for: storeID)
            } catch {
                NSLog("NoteAI: не удалось удалить отозванный токен команды из Keychain.")
            }
        }
        return await recorder.send(text, deadline: deadline)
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
