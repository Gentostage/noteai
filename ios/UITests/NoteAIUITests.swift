import UIKit
import XCTest

@MainActor
final class NoteAIUITests: XCTestCase {
    private struct Server: Decodable {
        let origin: String
        let name: String
        let password: String
    }

    private let app = XCUIApplication()
    private let chatQuestion = "Как я могу использовать раздел «Спорт»?"
    private let chatAnswer = "Здесь можно отслеживать тренировки."
    private let recordRequest = "Запиши заметку «Схема подсветки»: Проверить лампы перед открытием."
    private let recordAnswer = "Записал схему подсветки."
    private let unavailableOrigin = "http://127.0.0.1:1"

    private var web: XCUIElement { app.webViews.firstMatch }
    private var chatInput: XCUIElement { web.textViews["Сообщение"] }

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    func testChatAndSessionSurviveRelaunch() throws {
        try signIn(captureScreens: true)
        openChat()
        // Второй прогон в тёмной теме использует ту же временную базу.
        web.buttons["Новый чат"].tap()
        assertReady(chatInput, message: "Поле нового чата недоступно.")
        waitUntil("Новый чат открылся с чужой историей.") {
            !self.web.staticTexts[self.chatAnswer].exists
        }

        chatInput.tap()
        if !app.keyboards.firstMatch.exists {
            app.typeKey(.downArrow, modifierFlags: [])
        }
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "Не открылась экранная клавиатура.")
        paste(chatQuestion, into: chatInput)
        capture("chat")
        tapSend()
        expectExchange(question: chatQuestion, answer: chatAnswer)

        launch()
        expectHome()
        XCTAssertFalse(web.buttons["Войти"].exists, "После перезапуска приложение попросило войти снова.")
        openChat()
        expectExchange(question: chatQuestion, answer: chatAnswer)
    }

    func testRecordUsesExistingWebSession() throws {
        try signIn()
        openChat()
        XCTAssertFalse(web.staticTexts[recordRequest].exists, "Фраза команды уже была в чате до её запуска.")

        launch(["NOTEAI_UI_RECORD": recordRequest])
        expectHome()
        openChat()
        expectExchange(question: recordRequest, answer: recordAnswer)

        // Повторное чтение истории проверяет единственную сохранённую запись.
        launch()
        expectHome()
        openChat()
        expectExchange(question: recordRequest, answer: recordAnswer)
    }

    func testUnavailableServerAndAddressChange() {
        launch(["NOTEAI_UI_RESET": "1"])
        connect(to: unavailableOrigin)
        XCTAssertTrue(
            app.staticTexts["serverError"].waitForExistence(timeout: 15),
            "Проверка недоступного адреса не показала ошибку."
        )

        launch(["NOTEAI_UI_RESET": "1", "NOTEAI_UI_OFFLINE": "1"])
        let retry = app.buttons["retryServer"]
        let change = app.buttons["changeServer"]
        assertReady(retry, timeout: 60, message: "Экран ошибки загрузки не появился.")
        assertReady(change, message: "С экрана ошибки загрузки нельзя изменить адрес.")
        capture("offline")
        retry.tap()
        assertReady(change, message: "После повтора недоступный сервер не вернул экран ошибки.")
        change.tap()
        assertReady(app.textFields["serverAddress"], timeout: 30, message: "После смены адреса не открылась форма.")
    }

    func testChangeServerOnLaunchWithExistingProfile() throws {
        let server = try loadServer()
        launch(["NOTEAI_UI_RESET": "1", "NOTEAI_UI_OFFLINE": "1"])
        assertReady(app.buttons["retryServer"], timeout: 60, message: "Не открылся прежний адрес.")

        // На новом запуске до смены адреса приложение не создаёт WKWebView.
        launch(["NOTEAI_UI_CHANGE_SERVER": "1"])
        let address = app.textFields["serverAddress"]
        assertReady(address, timeout: 30, message: "Настройка смены адреса не открыла форму при запуске.")
        XCTAssertEqual(address.value as? String, unavailableOrigin)
        connect(to: server.origin)
        expectLogin()
        XCTAssertEqual(app.state, .runningForeground)
    }

    private func loadServer() throws -> Server {
        guard let url = Bundle(for: NoteAIUITests.self).url(forResource: "Server", withExtension: "json") else {
            XCTFail("В тестовом bundle отсутствует Server.json. Запустите ios/scripts/test.sh.")
            throw CocoaError(.fileNoSuchFile)
        }
        do {
            return try JSONDecoder().decode(Server.self, from: Data(contentsOf: url))
        } catch {
            XCTFail("Не удалось прочитать параметры временного сервера.")
            throw CocoaError(.fileReadCorruptFile)
        }
    }

    private func signIn(captureScreens: Bool = false) throws {
        let server = try loadServer()
        launch(["NOTEAI_UI_RESET": "1"])
        assertReady(app.textFields["serverAddress"], timeout: 30, message: "Форма адреса не открылась.")
        if captureScreens { capture("setup") }
        connect(to: server.origin)

        expectLogin()
        let signIn = web.buttons["Войти"]
        if let appearance = ProcessInfo.processInfo.environment["NOTEAI_UI_APPEARANCE"] {
            let toggle = appearance == "dark" ? "Светлая тема" : "Тёмная тема"
            assertReady(web.buttons[toggle], message: "Тема страницы входа отличается от темы симулятора.")
        }
        if captureScreens { capture("login") }
        paste(server.name, into: web.textFields["Имя"])
        paste(server.password, into: web.secureTextFields["Пароль"])
        assertReady(signIn, message: "Кнопка входа недоступна.")
        signIn.tap()
        expectHome()
        if captureScreens { capture("home") }
    }

    private func launch(_ environment: [String: String] = [:]) {
        if app.state != .notRunning { app.terminate() }
        XCUIDevice.shared.orientation = .portrait
        app.launchEnvironment = environment
        app.launch()
    }

    private func connect(to origin: String) {
        let address = app.textFields["serverAddress"]
        assertReady(address, timeout: 30, message: "Поле адреса недоступно.")
        paste(origin, into: address, replacing: true)
        let connect = app.buttons["connectServer"]
        assertReady(connect, message: "Кнопка подключения недоступна.")
        connect.tap()
    }

    private func expectLogin() {
        assertReady(web.textFields["Имя"], timeout: 60, message: "Страница входа NoteAI не загрузилась.")
        assertReady(web.secureTextFields["Пароль"], message: "На странице входа отсутствует поле пароля.")
    }

    private func expectHome() {
        XCTAssertTrue(
            web.textViews["Быстрая заметка"].waitForExistence(timeout: 60),
            "Не загрузилась Главная."
        )
    }

    private func openChat() {
        let history = web.buttons["Прошлые чаты"]
        if !history.exists {
            assertReady(chatInput, message: "Поле сообщения на Главной недоступно.")
            chatInput.tap()
        }
        assertReady(history, message: "Чат Главной не открылся.")
    }

    private func tapSend() {
        let send = web.buttons["Отправить"]
        assertReady(send, message: "Кнопка отправки сообщения недоступна.")
        send.tap()
    }

    private func expectExchange(question: String, answer: String) {
        XCTAssertTrue(web.staticTexts[answer].waitForExistence(timeout: 20), "В чате не появился ответ.")
        XCTAssertEqual(
            web.staticTexts.matching(NSPredicate(format: "label == %@", question)).count, 1,
            "В истории должна быть ровно одна отправленная фраза."
        )
    }

    private func paste(_ text: String, into field: XCUIElement, replacing: Bool = false) {
        // XCTest журналирует сочетания клавиш, но не содержимое буфера.
        field.tap()
        if replacing { app.typeKey("a", modifierFlags: .command) }
        let clipboard = UIPasteboard.general
        clipboard.setItems([["public.utf8-plain-text": text]], options: [
            .localOnly: true,
            .expirationDate: Date().addingTimeInterval(30),
        ])
        defer { clipboard.items = [] }
        app.typeKey("v", modifierFlags: .command)

        waitUntil("Поле не приняло вставленный текст.", timeout: 5) {
            guard let value = field.value as? String else { return false }
            if replacing { return value == text }
            return !value.isEmpty && value != field.placeholderValue
        }
    }

    private func assertReady(_ element: XCUIElement, timeout: TimeInterval = 15, message: String) {
        waitUntil(message, timeout: timeout) { element.exists && element.isHittable && element.isEnabled }
    }

    private func waitUntil(_ message: String, timeout: TimeInterval = 15, condition: @escaping () -> Bool) {
        let predicate = NSPredicate { _, _ in condition() }
        let ready = XCTNSPredicateExpectation(predicate: predicate, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: timeout), .completed, message)
    }

    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = "noteai-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
