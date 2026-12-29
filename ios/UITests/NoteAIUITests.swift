import UIKit
import XCTest

@MainActor
final class NoteAIUITests: XCTestCase {
    private struct Server: Decodable {
        let origin: String
        let name: String
        let password: String
        let unavailableOrigin: String
        let silentOrigin: String
    }

    // Запуск симулятора и WebKit на Intel может занять больше минуты.
    private enum Wait {
        static let page: TimeInterval = 120
        static let launch: TimeInterval = 60
        static let response: TimeInterval = 60
        static let input: TimeInterval = 15
    }

    private let app = XCUIApplication()
    private let chatQuestion = "Как я могу использовать раздел «Спорт»?"
    private let chatAnswer = "Здесь можно отслеживать тренировки."
    private let recordRequest = "Запиши заметку «Схема подсветки»: Проверить лампы перед открытием."
    private let recordAnswer = "Записал схему подсветки."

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
            self.messageCount(self.chatAnswer) == 0
        }

        paste(chatQuestion, into: chatInput)
        assertReady(web.buttons["Отправить"], message: "Чат не принял набранный текст.")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: Wait.input), "Не открылась экранная клавиатура.")
        XCTAssertEqual(chatInput.value as? String, chatQuestion)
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
        // При отладке на одном сервере в чате могут оставаться предыдущие прогоны.
        let previous = (questions: messageCount(recordRequest), answers: messageCount(recordAnswer))

        launch(["NOTEAI_UI_RECORD": recordRequest])
        let reply = app.staticTexts["recordReply"]
        XCTAssertTrue(reply.waitForExistence(timeout: Wait.launch), "Команда не вернула ответ.")
        XCTAssertEqual(reply.label, recordAnswer, "Ответ команды до загрузки веб-страницы.")
        expectHome()
        openChat()
        expectExchange(question: recordRequest, answer: recordAnswer, previous: previous)

        // Повторное чтение истории проверяет единственную сохранённую запись.
        launch()
        expectHome()
        openChat()
        expectExchange(question: recordRequest, answer: recordAnswer, previous: previous)
    }

    func testUnavailableServerAndAddressChange() throws {
        let unavailableOrigin = try loadServer().unavailableOrigin
        launch(["NOTEAI_UI_RESET": "1"])
        connect(to: unavailableOrigin)
        XCTAssertTrue(
            app.staticTexts["serverError"].waitForExistence(timeout: Wait.response),
            "Проверка недоступного адреса не показала ошибку."
        )

        launch(["NOTEAI_UI_RESET": "1", "NOTEAI_UI_OFFLINE": unavailableOrigin])
        let retry = app.buttons["retryServer"]
        let change = app.buttons["changeServer"]
        assertReady(retry, timeout: Wait.page, message: "Экран ошибки загрузки не появился.")
        assertReady(change, message: "С экрана ошибки загрузки нельзя изменить адрес.")
        capture("offline")
        retry.tap()
        assertReady(change, timeout: Wait.response, message: "После повтора недоступный сервер не вернул экран ошибки.")
        change.tap()
        assertReady(app.textFields["serverAddress"], timeout: Wait.launch, message: "После смены адреса не открылась форма.")
    }

    func testServerAcceptsConnectionWithoutResponding() throws {
        let server = try loadServer()
        launch(["NOTEAI_UI_RESET": "1", "NOTEAI_UI_OFFLINE": server.silentOrigin])
        assertReady(app.buttons["retryServer"], timeout: Wait.response, message: "Сервер молчит, но экран ошибки не появился.")
        app.buttons["changeServer"].tap()
        assertReady(app.textFields["serverAddress"], message: "После таймаута нельзя изменить адрес.")
    }

    func testChangeServerOnLaunchWithExistingProfile() throws {
        let server = try loadServer()
        launch(["NOTEAI_UI_RESET": "1", "NOTEAI_UI_OFFLINE": server.unavailableOrigin])
        assertReady(app.buttons["retryServer"], timeout: Wait.page, message: "Не открылся прежний адрес.")

        // На новом запуске до смены адреса приложение не создаёт WKWebView.
        launch(["NOTEAI_UI_CHANGE_SERVER": "1"])
        let address = app.textFields["serverAddress"]
        assertReady(address, timeout: Wait.launch, message: "Настройка смены адреса не открыла форму при запуске.")
        XCTAssertEqual(address.value as? String, server.unavailableOrigin)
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
        assertReady(app.textFields["serverAddress"], timeout: Wait.launch, message: "Форма адреса не открылась.")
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
        assertReady(address, timeout: Wait.launch, message: "Поле адреса недоступно.")
        paste(origin, into: address, replacing: true)
        let connect = app.buttons["connectServer"]
        assertReady(connect, message: "Кнопка подключения недоступна.")
        connect.tap()
    }

    private func expectLogin() {
        assertReady(web.textFields["Имя"], timeout: Wait.page, message: "Страница входа NoteAI не загрузилась.")
        assertReady(web.secureTextFields["Пароль"], message: "На странице входа отсутствует поле пароля.")
    }

    private func expectHome() {
        XCTAssertTrue(
            web.textViews["Быстрая заметка"].waitForExistence(timeout: Wait.page),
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
        dismissTypingTip()
    }

    private func tapSend() {
        let send = web.buttons["Отправить"]
        assertReady(send, message: "Кнопка отправки сообщения недоступна.")
        send.tap()
    }

    private func messageCount(_ text: String) -> Int {
        // WebKit дописывает к имени ленты роль на языке системы. Заголовок чата может повторять первую фразу.
        web.otherElements.matching(NSPredicate(format: "label BEGINSWITH %@", "Сообщения чата"))
            .staticTexts.matching(NSPredicate(format: "label == %@", text)).count
    }

    private func expectExchange(
        question: String, answer: String, previous: (questions: Int, answers: Int) = (0, 0)
    ) {
        waitUntil("В чате не появился новый ответ.", timeout: Wait.response) {
            self.messageCount(answer) > previous.answers
        }
        XCTAssertEqual(messageCount(question), previous.questions + 1, "Должна добавиться ровно одна фраза.")
        XCTAssertEqual(messageCount(answer), previous.answers + 1, "Должен добавиться ровно один ответ.")
    }

    private func dismissTypingTip() {
        let button = app.otherElements["UIContinuousPathIntroductionView"].buttons.firstMatch
        if button.exists && button.isHittable { button.tap() }
    }

    private func focus(_ field: XCUIElement) -> Bool {
        field.tap()
        let keyboard = app.keyboards.firstMatch
        if !keyboard.waitForExistence(timeout: 5) {
            dismissTypingTip()
            if field.elementType == .textView { app.typeKey(.downArrow, modifierFlags: []) }
            else { field.tap() }
            guard keyboard.waitForExistence(timeout: Wait.input) else {
                XCTFail("После нажатия на поле не появилась клавиатура.")
                return false
            }
        }
        if field.elementType == .textView { dismissTypingTip() }
        return true
    }

    private func paste(_ text: String, into field: XCUIElement, replacing: Bool = false) {
        // XCTest журналирует сочетания клавиш, но не содержимое буфера.
        guard focus(field) else { return }
        let secure = field.elementType == .secureTextField
        if replacing, let value = field.value as? String, !value.isEmpty, value != field.placeholderValue {
            app.typeKey("a", modifierFlags: .command)
        }
        let clipboard = UIPasteboard.general
        clipboard.setItems([["public.utf8-plain-text": text]], options: [
            .localOnly: true,
            .expirationDate: Date().addingTimeInterval(60),
        ])
        defer { clipboard.items = [] }
        app.typeKey("v", modifierFlags: .command)

        let matches = {
            guard let value = field.value as? String else { return false }
            return secure ? !value.isEmpty && value != field.placeholderValue : value == text
        }
        if !waitFor(timeout: Wait.input, condition: matches) {
            guard focus(field) else { return }
            app.typeKey("a", modifierFlags: .command)
            // Секреты не передаём в typeText: XCTest записывает аргумент в лог.
            if secure { app.typeKey("v", modifierFlags: .command) }
            else { field.typeText(text) }
            waitUntil("Поле не приняло текст после повторного ввода.", timeout: Wait.input, condition: matches)
        }
    }

    private func assertReady(_ element: XCUIElement, timeout: TimeInterval = 15, message: String) {
        waitUntil(message, timeout: timeout) { element.exists && element.isHittable && element.isEnabled }
    }

    private func waitUntil(_ message: String, timeout: TimeInterval = 15, condition: @escaping () -> Bool) {
        XCTAssertTrue(waitFor(timeout: timeout, condition: condition), message)
    }

    private func waitFor(timeout: TimeInterval, condition: @escaping () -> Bool) -> Bool {
        let predicate = NSPredicate { _, _ in condition() }
        let ready = XCTNSPredicateExpectation(predicate: predicate, object: nil)
        return XCTWaiter.wait(for: [ready], timeout: timeout) == .completed
    }

    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = "noteai-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
