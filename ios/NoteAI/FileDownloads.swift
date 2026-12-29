import QuickLook
import UIKit
import WebKit

@MainActor
final class FileDownloads: NSObject, WKDownloadDelegate, QLPreviewControllerDelegate {
    private final class File: NSObject, QLPreviewControllerDataSource {
        let url: URL
        let preview: Bool

        init(url: URL, preview: Bool) {
            self.url = url
            self.preview = preview
        }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            url as NSURL
        }

        func remove() {
            try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
        }
    }

    private static let root = FileManager.default.temporaryDirectory
        .appendingPathComponent("NoteAI-Downloads", isDirectory: true)
    private let origin: ServerOrigin
    private weak var presenter: UIViewController?
    private var active: [ObjectIdentifier: WKDownload] = [:]
    private var destinations: [ObjectIdentifier: File] = [:]
    private var ready: [File] = []
    private var showing: File?

    init(origin: ServerOrigin, presenter: UIViewController) {
        self.origin = origin
        self.presenter = presenter
    }

    static func removeInterruptedDownloads() {
        try? FileManager.default.removeItem(at: root)
    }

    func receive(_ download: WKDownload) {
        active[ObjectIdentifier(download)] = download
        download.delegate = self
    }

    func stop() {
        presenter = nil
        for download in active.values {
            download.delegate = nil
            download.cancel(nil)
        }
        active.removeAll()
        for file in destinations.values { file.remove() }
        destinations.removeAll()
        for file in ready { file.remove() }
        ready.removeAll()
        showing?.remove()
        showing = nil
    }

    func download(
        _ download: WKDownload, decidedPolicyForHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> WKDownload.RedirectPolicy {
        origin.contains(request.url) ? .allow : .cancel
    }

    func download(
        _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String
    ) async -> URL? {
        let id = ObjectIdentifier(download)
        guard active[id] != nil, let url = response.url, origin.contains(url) || origin.ownsBlob(url),
              (200..<300).contains((response as? HTTPURLResponse)?.statusCode ?? 200) else {
            failed(id)
            return nil
        }

        // Имя даёт страница. Путь до каталога и его уникальное имя выбирает только приложение.
        let directory = Self.root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let pdf = response.mimeType == "application/pdf"
            let name = Self.filename(suggestedFilename, pdf: pdf)
            let destination = directory.appendingPathComponent(name, isDirectory: false)
            let disposition = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
            let preview = pdf && disposition?.lowercased().hasPrefix("attachment") != true
            destinations[id] = File(url: destination, preview: preview)
            return destination
        } catch {
            failed(id)
            return nil
        }
    }

    nonisolated static func filename(_ suggested: String, pdf: Bool) -> String {
        let forbidden = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "/\\:"))
        let safe = suggested.components(separatedBy: forbidden).joined(separator: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        var name = safe.isEmpty ? "Вложение" : safe
        if name.utf8.count > 240 {
            let suffix = (name as NSString).pathExtension
            name = "Вложение" + (suffix.isEmpty || suffix.utf8.count > 24 ? "" : "." + suffix)
        }
        if pdf && !name.lowercased().hasSuffix(".pdf") { name += ".pdf" }
        return name
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        failed(ObjectIdentifier(download))
    }

    private func failed(_ id: ObjectIdentifier) {
        guard active.removeValue(forKey: id) != nil else { return }
        destinations.removeValue(forKey: id)?.remove()
        guard let presenter, presenter.presentedViewController == nil else { return }
        let alert = UIAlertController(title: "Не удалось скачать файл", message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "ОК", style: .default))
        presenter.present(alert, animated: true)
    }

    func downloadDidFinish(_ download: WKDownload) {
        let id = ObjectIdentifier(download)
        active.removeValue(forKey: id)
        guard let file = destinations.removeValue(forKey: id) else { return }
        ready.append(file)
        showNext()
    }

    func showNext() {
        guard let presenter, presenter.viewIfLoaded?.window != nil,
              presenter.presentedViewController == nil, showing == nil, !ready.isEmpty else { return }
        let file = ready.removeFirst()
        showing = file
        if file.preview {
            let preview = QLPreviewController()
            preview.dataSource = file
            preview.delegate = self
            presenter.present(preview, animated: true)
        } else {
            let share = UIActivityViewController(activityItems: [file.url], applicationActivities: nil)
            share.completionWithItemsHandler = { [weak self] _, _, _, _ in
                Task { @MainActor in self?.finishedPresenting() }
            }
            presenter.present(share, animated: true)
        }
    }

    nonisolated func previewControllerDidDismiss(_ controller: QLPreviewController) {
        Task { @MainActor [weak self] in self?.finishedPresenting() }
    }

    private func finishedPresenting() {
        showing?.remove()
        showing = nil
        showNext()
    }
}
