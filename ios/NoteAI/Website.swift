import SwiftUI
import UIKit
import WebKit

struct Website: UIViewControllerRepresentable {
    let profile: ServerProfile
    @Binding var theme: ColorScheme?
    let onFailure: () -> Void

    func makeUIViewController(context: Context) -> WebController {
        WebController(profile: profile, theme: $theme, onFailure: onFailure)
    }

    func updateUIViewController(_ controller: WebController, context: Context) {}

    static func dismantleUIViewController(_ controller: WebController, coordinator: ()) {
        controller.stop()
    }
}

final class WebController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private let origin: ServerOrigin
    private let web: WKWebView
    private let onFailure: () -> Void
    private lazy var downloads = FileDownloads(origin: origin, presenter: self)

    init(profile: ServerProfile, theme: Binding<ColorScheme?>, onFailure: @escaping () -> Void) {
        self.origin = profile.origin
        self.onFailure = onFailure
        let config = WKWebViewConfiguration()
        config.websiteDataStore = WKWebsiteDataStore(forIdentifier: profile.storeID)
        config.allowsInlineMediaPlayback = true
        config.ignoresViewportScaleLimits = false
        let content = config.userContentController
        content.add(PageAppearance(theme: theme), contentWorld: .defaultClient, name: "appearance")
        content.addUserScript(WKUserScript(
            source: PageAppearance.script, injectionTime: .atDocumentEnd,
            forMainFrameOnly: true, in: .defaultClient
        ))
        web = WKWebView(frame: .zero, configuration: config)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func loadView() {
        let background = UIColor { traits in
            traits.userInterfaceStyle == .dark ? UIColor(white: 25.0 / 255, alpha: 1) : .white
        }
        web.isOpaque = false
        web.backgroundColor = background
        web.underPageBackgroundColor = background
        web.scrollView.backgroundColor = background
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.scrollView.pinchGestureRecognizer?.isEnabled = false
        web.allowsBackForwardNavigationGestures = true
        web.navigationDelegate = self
        web.uiDelegate = self
        view = web
        loadServer()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        downloads.showNext()
    }

    func stop() {
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.stopLoading()
        downloads.stop()
    }

    private func loadServer() {
        web.load(URLRequest(url: origin.url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loadServer()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handle(error as NSError)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handle(error as NSError)
    }

    private func handle(_ error: NSError) {
        // Отмена перехода и передача навигации WKDownload не означают потерю связи.
        if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain" && error.code == 102 { return }
        if error.domain == WKError.errorDomain && error.code == WKError.Code.webContentProcessTerminated.rawValue {
            loadServer()
            return
        }
        onFailure()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if origin.ownsBlob(url) { return .download }
        guard origin.contains(url) else {
            if action.navigationType == .linkActivated,
               let scheme = url.scheme?.lowercased(), ["https", "http", "mailto", "tel"].contains(scheme) {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
            return .cancel
        }
        if action.shouldPerformDownload || url.path.hasPrefix("/api/export/") { return .download }
        if action.targetFrame == nil {
            // Адрес вложения содержит ID без расширения. PDF открывается через target="_blank".
            if url.path.hasPrefix("/api/files/") || url.pathExtension.lowercased() == "pdf" { return .download }
            webView.load(action.request)
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigation: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        let response = navigation.response
        guard let url = response.url else { return .cancel }
        if origin.ownsBlob(url) { return .download }
        guard origin.contains(url) else { return .cancel }
        if let http = response as? HTTPURLResponse {
            if navigation.isForMainFrame && http.statusCode >= 500 {
                onFailure()
                return .cancel
            }
            let disposition = http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased()
            if disposition?.hasPrefix("attachment") == true { return .download }
        }
        if response.mimeType == "application/pdf" || !navigation.canShowMIMEType { return .download }
        return .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        downloads.receive(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        downloads.receive(download)
    }

    private func belongsToPage(_ security: WKSecurityOrigin) -> Bool {
        origin.matches(scheme: security.protocol, host: security.host, port: security.port)
    }

    func webView(
        _ webView: WKWebView, requestMediaCapturePermissionFor requester: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        guard frame.isMainFrame, belongsToPage(requester), belongsToPage(frame.securityOrigin),
              origin.contains(webView.url) else { return .deny }
        return type == .microphone ? .grant : .prompt
    }

    func webView(
        _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async {
        _ = await show(message, frame: frame, confirm: false)
    }

    func webView(
        _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async -> Bool {
        await show(message, frame: frame, confirm: true)
    }

    private func show(_ message: String, frame: WKFrameInfo, confirm: Bool) async -> Bool {
        guard belongsToPage(frame.securityOrigin), viewIfLoaded?.window != nil,
              presentedViewController == nil else { return false }
        return await withCheckedContinuation { result in
            let alert = UIAlertController(title: origin.url.host, message: message, preferredStyle: .alert)
            if confirm {
                alert.addAction(UIAlertAction(title: "Отмена", style: .cancel) { _ in result.resume(returning: false) })
            }
            alert.addAction(UIAlertAction(title: "ОК", style: .default) { _ in result.resume(returning: true) })
            present(alert, animated: true)
        }
    }
}

// Если тему выбрали на странице вручную, меняем и цвет значков строки состояния.
// При системной теме оставляем выбор iOS, чтобы не зафиксировать текущий режим.
@MainActor
private final class PageAppearance: NSObject, WKScriptMessageHandler {
    let theme: Binding<ColorScheme?>

    init(theme: Binding<ColorScheme?>) { self.theme = theme }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let setting = message.body as? String else { return }
        switch setting {
        case "dark": theme.wrappedValue = .dark
        case "light": theme.wrappedValue = .light
        default: theme.wrappedValue = nil
        }
    }

    static let script = """
        const viewport = document.querySelector('meta[name=viewport]');
        if (viewport) viewport.content += ', minimum-scale=1, maximum-scale=1, user-scalable=no';
        const syncTheme = () => window.webkit.messageHandlers.appearance.postMessage(
            localStorage.getItem('nuxt-color-mode') || 'system'
        );
        new MutationObserver(syncTheme).observe(document.documentElement, { attributeFilter: ['class'] });
        syncTheme();
        """
}
