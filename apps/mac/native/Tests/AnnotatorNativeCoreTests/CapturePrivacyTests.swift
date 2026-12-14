import CoreGraphics
import Foundation
import XCTest

@testable import AnnotatorNativeCore

final class CapturePrivacyTests: XCTestCase {
    private let display = CGRect(x: -1200, y: 0, width: 1200, height: 900)
    private let window = WindowInfo(title: "Canvas", id: 8, frame: CGRect(x: -900, y: 80, width: 600, height: 500))
    private let app = AppInfo(name: "Studio", bundleId: "test.studio", pid: 123)

    private func annotation(_ target: Target) -> Annotation {
        Annotation(comment: "Test", target: target, screenSize: .zero, screenshot: nil)
    }

    func testSensitiveNamesAndSuffixesAreCaseInsensitive() {
        let names = [
            "token", "auth", "key", "secret", "password", "passwd", "pwd", "bearer", "session",
            "session_id", "sid", "code", "sig", "signature", "api_key", "apikey", "access_token",
            "refresh_token", "id_token", "bridge_token", "bridgetoken", "conn_token", "conntoken",
            "jwt", "nonce", "state", "custom_token", "custom_secret", "custom_key", "custom_password",
            "customToken", "customSecret",
        ]
        for name in names {
            let url = "https://example.test/?\(name.uppercased())=synthetic&page=2&\(name)=duplicate"
            XCTAssertEqual(URLSanitizer.sanitize(url), "https://example.test/?page=2", name)
        }
        XCTAssertEqual(URLSanitizer.sanitize("https://example.test/?%74oken=synthetic#private"), "https://example.test/")
        XCTAssertEqual(URLSanitizer.sanitize("https://example.test/?monkey=x&tab=a%26b&tab=c+d&flag"),
            "https://example.test/?monkey=x&tab=a%26b&tab=c+d&flag")
    }

    func testAXURLAndRegionDoNotLeakSecrets() throws {
        let area = CGRect(x: -880, y: 100, width: 200, height: 300)
        let raw = "  http://fake:synthetic@127.0.0.1:8080/view?bridgeToken=synthetic&tab=settings#synthetic  "
        let expected = "http://127.0.0.1:8080/view?tab=settings"
        let ax = Target(mode: .element, app: app, window: window, frame: area,
            element: AXElementInfo(role: "AXButton"), path: [AXElementInfo(role: "AXWebArea")],
            webUrl: raw, webArea: area)
        let region = ax.region(area)
        XCTAssertEqual(region.webUrl, expected)
        XCTAssertEqual(region.webArea, area)
        XCTAssertNil(region.element)
        XCTAssertEqual(region.path, [])
        XCTAssertNil(annotation(ax).native.crossesWindowBoundary)
        XCTAssertEqual(annotation(region).native.crossesWindowBoundary, false)
        XCTAssertEqual(annotation(ax.region(area.insetBy(dx: -1, dy: 0))).native.crossesWindowBoundary, true)
        for record in [annotation(ax), annotation(region)] {
            XCTAssertEqual(record.url, expected)
            XCTAssertEqual(record.native.webUrl, expected)
            XCTAssertFalse(String(decoding: try record.encoded(), as: UTF8.self).contains("synthetic"))
        }
    }

    func testInvalidDocumentDoesNotFallBackToAnotherURL() {
        var hit = SurfaceHit(tag: "p", url: "https://test.invalid/?key=synthetic&page=2",
            frame: SurfaceFrame(x: 0, y: 0, width: 5, height: 5))
        XCTAssertEqual(hit.cleanURL, "https://test.invalid/?page=2")
        hit.documentUrl = "not a URL?token=synthetic"
        XCTAssertNil(hit.cleanURL)
        let target = Target(mode: .element, app: app, window: window, frame: window.frame, webUrl: hit.documentUrl)
        XCTAssertNil(annotation(target).native.webUrl)
        XCTAssertEqual(annotation(target).url, "app://test.studio")
    }

    func testElementMarginStaysInsideWindowAndSurfaceOnSecondaryDisplay() {
        var target = Target(mode: .element, app: app, window: window,
            frame: CGRect(x: -898, y: 82, width: 30, height: 20))
        XCTAssertEqual(target.captureRect(on: display), CGRect(x: 300, y: 80, width: 56, height: 46))
        target.surface = SurfaceInfo(id: "panel", frame: CGRect(x: -910, y: 81, width: 50, height: 30))
        XCTAssertEqual(target.captureRect(on: display), CGRect(x: 300, y: 81, width: 40, height: 30))
        target.frame = CGRect(x: -859, y: 85, width: 4, height: 4)
        XCTAssertNil(target.captureRect(on: display), "Padding alone cannot authorize an image")
    }

    func testRegionKeepsDragBoundsButOnlyCapturesInsideWindow() throws {
        let drag = CGRect(x: -325, y: 560, width: 30, height: 32)
        let region = Target(mode: .region, app: app, window: window, frame: drag)
        XCTAssertEqual(region.captureRect(on: display), CGRect(x: 875, y: 560, width: 25, height: 20))
        let record = try Annotation.decode(annotation(region).encoded())
        XCTAssertEqual(record.boundingBox, Annotation.Box(drag))
        XCTAssertEqual(record.native.crossesWindowBoundary, true)
        let inside = region.region(CGRect(x: -700, y: 130, width: 50, height: 50))
        XCTAssertEqual(inside.captureRect(on: display), CGRect(x: 500, y: 130, width: 50, height: 50))
        XCTAssertEqual(annotation(inside).native.crossesWindowBoundary, false)
    }

    func testPartialPixelsRoundInward() {
        let source = CGRect(x: 1.25, y: 3.75, width: 20.5, height: 8.5)
        XCTAssertEqual(Geometry.pixelRect(of: source, scale: 2, imageSize: CGSize(width: 100, height: 100)),
            CGRect(x: 3, y: 8, width: 40, height: 16))
    }
}
