import AppIntents
import Foundation
import Security
import XCTest
@testable import NoteAI

final class SessionKeychainTests: XCTestCase {
    func testIntentRequiresAuthentication() {
        guard case .requiresAuthentication = RecordIntent.authenticationPolicy else {
            return XCTFail("Для запуска команды требуется подтверждение личности.")
        }
    }

    func testFreshReaderUsesUpdatedSessionUntilLogout() async throws {
        let service = "test." + UUID().uuidString
        let writer = SessionKeychain(service: service)
        let reader = SessionKeychain(service: service)
        addTeardownBlock { try await writer.removeUnused(keeping: nil) }
        let id = UUID()
        let expires = Date().addingTimeInterval(300)
        try await writer.update(WebSession(token: "first", expiresAt: expires), for: id)
        let initial = try await reader.token(for: id)
        XCTAssertEqual(initial, "first")
        try await writer.update(WebSession(token: "second", expiresAt: expires), for: id)
        let updated = try await reader.token(for: id)
        XCTAssertEqual(updated, "second")

        let lookup: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id.uuidString,
            kSecAttrSynchronizable as String: false,
            kSecReturnAttributes as String: true,
        ]
        var attributes: CFTypeRef?
        XCTAssertEqual(SecItemCopyMatching(lookup as CFDictionary, &attributes), errSecSuccess)
        let item = try XCTUnwrap(attributes as? [String: Any])
        XCTAssertEqual(item[kSecAttrAccessible as String] as? String, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)

        try await writer.update(nil, for: id)
        let afterLogout = try await reader.token(for: id)
        XCTAssertNil(afterLogout)
    }

    func testExpiredSessionIsRemovedAtDeadline() async throws {
        let keys = SessionKeychain(service: "test." + UUID().uuidString)
        addTeardownBlock { try await keys.removeUnused(keeping: nil) }
        let id = UUID()
        let expires = Date(timeIntervalSince1970: 2_000_000_000)
        try await keys.update(WebSession(token: "short", expiresAt: expires), for: id)
        let before = try await keys.token(for: id, now: expires.addingTimeInterval(-1))
        let atDeadline = try await keys.token(for: id, now: expires)
        let afterCleanup = try await keys.token(for: id, now: .distantPast)
        XCTAssertEqual(before, "short")
        XCTAssertNil(atDeadline)
        XCTAssertNil(afterCleanup)
    }

    func testRemovesMatchingTokenOnlyForRequestedStore() async throws {
        let keys = SessionKeychain(service: "test." + UUID().uuidString)
        addTeardownBlock { try await keys.removeUnused(keeping: nil) }
        let storeID = UUID(), otherStoreID = UUID()
        let session = WebSession(token: "revoked", expiresAt: Date().addingTimeInterval(300))
        try await keys.update(session, for: storeID)
        try await keys.update(session, for: otherStoreID)

        try await keys.removeToken(ifMatching: session.token, for: storeID)

        let removed = try await keys.token(for: storeID)
        let other = try await keys.token(for: otherStoreID)
        XCTAssertNil(removed)
        XCTAssertEqual(other, session.token)
    }

    func testKeepsNewTokenWhenOldRequestIsRejected() async throws {
        let keys = SessionKeychain(service: "test." + UUID().uuidString)
        addTeardownBlock { try await keys.removeUnused(keeping: nil) }
        let storeID = UUID()
        let expires = Date().addingTimeInterval(300)
        try await keys.update(WebSession(token: "old", expiresAt: expires), for: storeID)
        let initial = try await keys.token(for: storeID)
        let requestToken = try XCTUnwrap(initial)
        try await keys.update(WebSession(token: "new", expiresAt: expires), for: storeID)

        try await keys.removeToken(ifMatching: requestToken, for: storeID)

        let current = try await keys.token(for: storeID)
        XCTAssertEqual(current, "new")
    }

    func testChangeOfProfileAndFirstLaunchWithoutProfile() async throws {
        let keys = SessionKeychain(service: "test." + UUID().uuidString)
        addTeardownBlock { try await keys.removeUnused(keeping: nil) }
        let old = UUID(), current = UUID()
        let expires = Date().addingTimeInterval(300)
        try await keys.update(WebSession(token: "old", expiresAt: expires), for: old)
        let missing = try await keys.token(for: current)
        XCTAssertNil(missing)
        try await keys.update(WebSession(token: "current", expiresAt: expires), for: current)
        try await keys.removeUnused(keeping: current)
        let previous = try await keys.token(for: old)
        let selected = try await keys.token(for: current)
        XCTAssertNil(previous)
        XCTAssertEqual(selected, "current")
        try await keys.removeUnused(keeping: nil)
        let afterReset = try await keys.token(for: current)
        XCTAssertNil(afterReset)
    }
}
