import Foundation
import XCTest
@testable import NoteAI

final class ServerOriginTests: XCTestCase {
    func testAddressKeepsOnlyOrigin() throws {
        for (input, expected) in [
            ("  Test.invalid/  ", "https://test.invalid"),
            ("HTTPS://Test.invalid:443/путь?id=3#вход", "https://test.invalid"),
            ("test.invalid:8443/path/", "https://test.invalid:8443"),
            ("http://localhost:80/", "http://localhost"),
            ("http://127.0.0.1:8123/", "http://127.0.0.1:8123"),
            ("http://site.local/", "http://site.local"),
        ] {
            let origin = try XCTUnwrap(ServerOrigin(input))
            XCTAssertEqual(origin.url.absoluteString, expected)
        }
    }

    func testRejectsInsecureOrAmbiguousAddresses() {
        for address in [
            "", "  ", "https://", "not a host", "file:///tmp", "ftp://test.invalid", "https://user@test.invalid",
            "https://test.invalid:65536", "http://test.invalid", "http://localhost.test.invalid",
            "http://site.local.test.invalid", "http://127.0.0.2", "http://localhost\\@test.invalid",
        ] {
            XCTAssertNil(ServerOrigin(address), address)
        }
    }

    func testNavigationIncludesSchemeAndPort() throws {
        let origin = try XCTUnwrap(ServerOrigin("one.invalid:8443"))
        XCTAssertTrue(origin.contains(URL(string: "https://one.invalid:8443/api/messages?limit=1")))
        XCTAssertTrue(origin.matches(scheme: "https", host: "one.invalid", port: 8443))
        XCTAssertFalse(origin.matches(scheme: "https", host: "one.invalid", port: 0))
        XCTAssertFalse(origin.contains(URL(string: "https://one.invalid/api/messages")))
        XCTAssertFalse(origin.contains(URL(string: "https://one.invalid.other.invalid:8443/")))
        XCTAssertFalse(origin.contains(URL(string: "https://one.invalid:8443@two.invalid/")))
        XCTAssertTrue(origin.ownsBlob(try XCTUnwrap(URL(string: "blob:https://one.invalid:8443/123"))))
        XCTAssertFalse(origin.ownsBlob(try XCTUnwrap(URL(string: "blob:https://two.invalid:8443/123"))))
        XCTAssertFalse(origin.ownsBlob(try XCTUnwrap(URL(string: "blob:null/123"))))
    }

    func testRedirectCannotTakeAuthorizationToAnotherServer() throws {
        let origin = try XCTUnwrap(ServerOrigin("https://test.invalid"))
        let network = OriginSession(origin: origin)
        var request = URLRequest(url: origin.url.appending(path: "api/auth/session"))
        request.setValue("Bearer example", forHTTPHeaderField: "Authorization")
        let session = URLSession(configuration: .ephemeral)
        let task = session.dataTask(with: request)
        defer { session.invalidateAndCancel() }
        let target = try XCTUnwrap(URL(string: "https://other.invalid/api/auth/session"))
        let redirect = try XCTUnwrap(HTTPURLResponse(
            url: origin.url, statusCode: 307, httpVersion: nil, headerFields: ["Location": target.absoluteString]
        ))
        let decision = expectation(description: "Переход отменён")
        var next = request
        next.url = target
        network.urlSession(session, task: task, willPerformHTTPRedirection: redirect, newRequest: next) {
            XCTAssertNil($0)
            decision.fulfill()
        }
        wait(for: [decision], timeout: 1)
    }

    func testChangeOfPortOrSchemeSeparatesWebKitStores() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let original = ServerProfile.select(try XCTUnwrap(ServerOrigin("localhost")), in: defaults)
        XCTAssertEqual(ServerProfile.load(from: defaults), original)
        XCTAssertEqual(ServerProfile.select(try XCTUnwrap(ServerOrigin("https://localhost:443/")), in: defaults), original)
        let otherPort = ServerProfile.select(try XCTUnwrap(ServerOrigin("localhost:8443")), in: defaults)
        XCTAssertNotEqual(otherPort.storeID, original.storeID)
        let otherScheme = ServerProfile.select(try XCTUnwrap(ServerOrigin("http://localhost:8443")), in: defaults)
        XCTAssertNotEqual(otherScheme.storeID, otherPort.storeID)
        XCTAssertEqual(ServerProfile.load(from: defaults), otherScheme)
    }

    func testSessionMustBelongToTheServerAndBeCurrent() throws {
        let origin = try XCTUnwrap(ServerOrigin("https://one.invalid"))
        let profile = ServerProfile(origin: origin, storeID: UUID())
        func cookies(_ host: URL, attributes: String) -> [HTTPCookie] {
            HTTPCookie.cookies(withResponseHeaderFields: [
                "Set-Cookie": "noteai_session=example; Path=/; Secure; SameSite=Strict; " + attributes,
            ], for: host)
        }
        let other = try XCTUnwrap(URL(string: "https://other.invalid"))
        let expiry = "Expires=Wed, 01 Jan 2042 00:00:00 GMT"
        let wrong = cookies(other, attributes: "HttpOnly; " + expiry) + cookies(origin.url, attributes: expiry)
        XCTAssertNil(profile.session(in: wrong))
        XCTAssertNil(profile.session(in: cookies(origin.url, attributes: "HttpOnly")))
        let matching = cookies(origin.url, attributes: "HttpOnly; " + expiry)
        let session = try XCTUnwrap(profile.session(in: wrong + matching))
        XCTAssertEqual(session.token, "example")
        XCTAssertEqual(session.expiresAt, matching.first?.expiresDate)
        XCTAssertNil(profile.session(in: matching, now: session.expiresAt))
        XCTAssertNil(profile.session(in: matching, now: .distantFuture))
    }

    func testNoConfiguredServer() async {
        let message = await RecordIntent.record("Тестовая запись", profile: nil)
        XCTAssertEqual(message, "Сначала укажите адрес сервера в NoteAI.")
    }

    func testDownloadNameCannotSelectDirectory() {
        let name = FileDownloads.filename("../путь/../файл\n", pdf: true)
        XCTAssertFalse(name.contains("/"))
        XCTAssertFalse(name.contains("\n"))
        XCTAssertTrue(name.hasSuffix(".pdf"))
        XCTAssertEqual(FileDownloads.filename("..", pdf: false), "Вложение")
        XCTAssertEqual(FileDownloads.filename("Данные.zip", pdf: false), "Данные.zip")
    }
}
