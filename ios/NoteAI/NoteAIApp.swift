import SwiftUI
import WebKit

@main
struct NoteAIApp: App {
    var body: some Scene {
        WindowGroup {
            ServerScreen()
                .tint(Color(red: 0.13, green: 0.39, blue: 0.87))
        }
    }
}

private struct ServerScreen: View {
    @Environment(\.scenePhase) private var phase
    @State private var profile: ServerProfile?
    @State private var ready = false
    @State private var changing = false
    @State private var failed = false
    @State private var webTheme: ColorScheme?

    var body: some View {
        Group {
            if !ready {
                ProgressView()
            } else if changing || profile == nil {
                AddressForm(address: profile?.origin.url.absoluteString ?? "", connect: connect)
            } else if let profile {
                if failed {
                    VStack(spacing: 18) {
                        Text("Сервер недоступен").font(.headline)
                        Button("Повторить") { failed = false }
                            .buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("retryServer")
                        Button("Изменить адрес") { changing = true }
                            .accessibilityIdentifier("changeServer")
                    }
                } else {
                    Website(profile: profile, theme: $webTheme) {
                        guard self.profile == profile, !changing else { return }
                        failed = true
                    }
                    .id(profile.storeID)
                    // Размер чата над клавиатурой уже рассчитывает сама страница по visualViewport.
                    .ignoresSafeArea()
                }
            }
        }
        #if DEBUG && targetEnvironment(simulator)
        .overlay {
            if ready, let reply = RecordIntent.testReply {
                Text(verbatim: reply)
                    .foregroundStyle(.clear)
                    .accessibilityIdentifier("recordReply")
                    .allowsHitTesting(false)
            }
        }
        #endif
        .preferredColorScheme(webTheme)
        .task {
            guard !ready else { return }
            FileDownloads.removeInterruptedDownloads()
            #if DEBUG && targetEnvironment(simulator)
            await prepareUITest()
            #endif
            profile = ServerProfile.load()
            checkSettings()
            ready = true
            await Self.removeUnusedStores()
        }
        .onChange(of: phase) { _, phase in
            if phase == .active { checkSettings() }
        }
    }

    private func checkSettings() {
        let defaults = UserDefaults.standard
        guard defaults.bool(forKey: "changeServer") else { return }
        defaults.removeObject(forKey: "changeServer")
        changing = true
    }

    private func connect(_ origin: ServerOrigin) {
        let previous = profile
        let next = ServerProfile.select(origin)
        profile = next
        failed = false
        changing = false
        if let previous, previous != next {
            webTheme = nil
            Task { await Self.removeUnusedStores() }
        }
    }

    @MainActor
    private static func removeUnusedStores() async {
        do {
            try await SessionKeychain.shared.removeUnused(keeping: ServerProfile.load()?.storeID)
        } catch {
            NSLog("NoteAI: очистка старых сессий будет повторена при следующем запуске.")
        }
        // До первого WKWebView у WebKit может ещё не быть главного RunLoop.
        _ = WKWebsiteDataStore.default()
        let identifiers = await WKWebsiteDataStore.allDataStoreIdentifiers
        // Пока ждали WebKit, адрес мог измениться. Сверяемся с сохранённым профилем.
        for id in identifiers where id != ServerProfile.load()?.storeID {
            do {
                try await WKWebsiteDataStore.remove(forIdentifier: id)
            } catch {
                // Прежний WKWebView может ещё удерживать хранилище до закрытия страницы.
                NSLog("NoteAI: очистка старого хранилища будет повторена при следующем запуске.")
            }
        }
    }

    #if DEBUG && targetEnvironment(simulator)
    // XCUITest не управляет Siri. Запускаем ту же команду с сессией предыдущего запуска.
    private func prepareUITest() async {
        let environment = ProcessInfo.processInfo.environment
        if environment["NOTEAI_UI_RESET"] == "1" {
            UserDefaults.standard.removeObject(forKey: "server")
            UserDefaults.standard.removeObject(forKey: "changeServer")
        }
        if environment["NOTEAI_UI_CHANGE_SERVER"] == "1" {
            UserDefaults.standard.set(true, forKey: "changeServer")
        }
        if let address = environment["NOTEAI_UI_OFFLINE"], let offline = ServerOrigin(address),
           offline.url.host == "127.0.0.1" {
            _ = ServerProfile.select(offline)
        }
        if let text = environment["NOTEAI_UI_RECORD"] {
            let intent = RecordIntent()
            intent.text = text
            _ = try? await intent.perform()
        }
    }
    #endif
}

private struct AddressForm: View {
    @State var address: String
    let connect: (ServerOrigin) -> Void
    @State private var checking = false
    @State private var connectionError: String?
    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 14) {
            Text("NoteAI").font(.largeTitle.bold()).padding(.bottom, 8)
            TextField("Адрес сервера", text: $address)
                .accessibilityIdentifier("serverAddress")
                .keyboardType(.URL)
                .textContentType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit(check)
                .padding()
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 14))
                .focused($focused)
                .disabled(checking)
            if let connectionError {
                Text(connectionError)
                    .font(.subheadline)
                    .foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("serverError")
            }
            Button(action: check) {
                Text(checking ? "Проверка…" : "Подключиться")
                    .font(.headline)
                    .frame(maxWidth: .infinity, minHeight: 34)
            }
            .accessibilityIdentifier("connectServer")
            .buttonStyle(.borderedProminent)
            .buttonBorderShape(.roundedRectangle(radius: 14))
            .disabled(checking || address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .frame(maxWidth: 340)
        .padding(.horizontal, 28)
    }

    private func check() {
        guard !checking else { return }
        focused = false
        guard let origin = ServerOrigin(address) else {
            connectionError = "Проверьте адрес. Для подключения через интернет нужен HTTPS."
            return
        }
        checking = true
        connectionError = nil
        Task { @MainActor in
            defer { checking = false }
            do {
                try await OriginSession(origin: origin).checkServer()
                connect(origin)
            } catch OriginSession.ConnectionError.wrongSite {
                connectionError = "По этому адресу нет NoteAI. Проверьте адрес сервера."
            } catch {
                connectionError = "Сервер недоступен. Проверьте адрес и подключение."
            }
        }
    }
}
