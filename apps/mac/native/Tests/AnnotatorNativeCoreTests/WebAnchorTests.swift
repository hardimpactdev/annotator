import Foundation
import XCTest
@testable import AnnotatorNativeCore

final class WebAnchorTests: XCTestCase {
    private struct Fixture: Codable {
        let name: String
        let quality: ReplayQuality
        let webAnchor: WebAnchor
    }

    private let fixtureURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../../../packages/annotator/tests/web-anchors.json")

    private func fixtures() throws -> [Fixture] {
        try JSONDecoder().decode([Fixture].self, from: Data(contentsOf: fixtureURL))
    }

    private let area = CGRect(x: -600, y: 80, width: 500, height: 300)
    private func target(_ anchor: WebAnchor?) -> Target {
        Target(mode: .element, app: AppInfo(name: "Host", bundleId: nil, pid: 3),
            window: WindowInfo(title: "Offers", id: 8, frame: area),
            frame: CGRect(x: -550, y: 140, width: 100, height: 20),
            webUrl: "https://user:pass@example.org/pricing?token=secret&page=2#details",
            webArea: area, surface: SurfaceInfo(id: "1", label: "Preview", frame: area),
            webAnchor: anchor, clickPoint: CGPoint(x: -525, y: 155))
    }

    private func record(_ target: Target) throws -> Annotation {
        let item = Annotation(comment: "Test", target: target,
            screenSize: CGSize(width: 2560, height: 1440), screenshot: "evidence")
        let decoded = try Annotation.decode(item.encoded())
        XCTAssertEqual(item, decoded)
        return decoded
    }

    func testSharedWireFixtures() throws {
        let cases = try fixtures()
        XCTAssertEqual(Set(cases.map(\.quality)), [.exact, .approximate, .unanchored])
        let encoded = try JSONEncoder().encode(cases)
        let original = try JSONSerialization.jsonObject(with: Data(contentsOf: fixtureURL)) as? NSArray
        XCTAssertEqual(try JSONSerialization.jsonObject(with: encoded) as? NSArray, original)
        for fixture in cases {
            let anchor = fixture.webAnchor
            XCTAssertEqual(anchor.validated, anchor, fixture.name)
            var hit = target(anchor)
            hit.webUrl = "https://example.org" + anchor.pathname
            if anchor.region != nil {
                hit = hit.region(CGRect(x: -550, y: 140, width: 100, height: 30))
            }
            let item = try record(hit)
            XCTAssertEqual(item.webAnchor, anchor, fixture.name)
            XCTAssertEqual(item.metadata?.connAnchor, anchor.connAnchor, fixture.name)
            XCTAssertEqual(item.x, anchor.x)
            XCTAssertEqual(item.y, anchor.isFixed ? anchor.y - anchor.scrollY : anchor.y)
        }
    }

    func testSurfaceExtensionAndScreenEvidence() throws {
        let shadow = try XCTUnwrap(try fixtures().first { $0.name == "fixed shadow" }).webAnchor
        let data = try JSONEncoder().encode(shadow)
        let json = String(decoding: data, as: UTF8.self)
        func decode(_ value: String) throws -> SurfaceHit {
            let reply = """
            {"tag":"button","frame":{"x":1,"y":1,"width":20,"height":10},"webAnchor":\(value)}
            """
            return try JSONDecoder().decode(SurfaceHit.self, from: Data(reply.utf8))
        }
        let hit = try decode(json)
        XCTAssertEqual(hit.webAnchor, shadow)
        XCTAssertNil(try decode(#"{"version":2}"#).webAnchor)
        XCTAssertNil(try decode(json.replacingOccurrences(of: "/pricing", with: "/pricing?token=secret")).webAnchor)
        var invalid = shadow
        invalid.fx = 2
        XCTAssertNil(invalid.validated)
        let item = try record(target(hit.webAnchor))
        XCTAssertEqual(item.pathname, "/pricing")
        XCTAssertEqual(item.url, "https://example.org/pricing?page=2")
        XCTAssertEqual(item.metadata?.connAnchor?.selector, "#card >>> #buy")
        XCTAssertEqual(item.boundingBox, Annotation.Box(target(nil).frame))
        XCTAssertEqual(item.native.surface?.frame, Annotation.Box(area))
        XCTAssertEqual(item.native.surface?.label, "Preview")
        XCTAssertEqual(item.native.window.title, "Offers")
        XCTAssertEqual(item.screenSize, "2560px, 1440px")
        XCTAssertEqual(item.screenshot, "evidence")
        XCTAssertEqual(item.webAnchor?.boundingBox.x, 100)
        XCTAssertEqual(item.webAnchor?.y, 450)
        XCTAssertEqual(item.y, 150)
        var bare = target(shadow)
        bare.webUrl = nil
        XCTAssertEqual(try record(bare).pathname, "/pricing")
    }

    func testProbeKeepsCSSGeometrySeparateFromZoomedPoints() throws {
        let anchor = try XCTUnwrap(try fixtures().first?.webAnchor)
        let json = String(decoding: try JSONEncoder().encode(anchor), as: UTF8.self)
        let probe = """
        {"name":"Buy","path":"#buy","tag":"button","selector":"#buy","html":"<button>",
         "rect":{"x":150,"y":180,"width":300,"height":60},"components":[],
         "appearance":{"classes":[],"computed":{},"utilities":{}},
         "documentUrl":"https://example.org/pricing?token=secret#section","webAnchor":\(json)}
        """
        let dom = try XCTUnwrap(try DOMInfo.decode(probe))
        XCTAssertEqual(dom.documentUrl, "https://example.org/pricing")
        XCTAssertEqual(dom.webAnchor, anchor)
        XCTAssertEqual(dom.screenFrame(viewport: area), CGRect(x: -450, y: 260, width: 300, height: 60))
    }

    func testLegacyHitAndClippedDrag() throws {
        let legacy = try record(target(nil))
        XCTAssertEqual(legacy.webAnchor?.viewportOnly, true)
        XCTAssertEqual(try XCTUnwrap(legacy.x), 15, accuracy: 0.0001)
        XCTAssertEqual(legacy.y, 75)
        XCTAssertNil(legacy.metadata)
        let drag = CGRect(x: -650, y: 140, width: 150, height: 30)
        let item = try record(target(try fixtures().first?.webAnchor).region(drag))
        XCTAssertEqual(item.webAnchor?.region, WebAnchor.Region(rx: 0, ry: 0.2, rw: 0.2, rh: 0.1))
        XCTAssertEqual(item.webAnchor?.boundingBox.width, 200)
        XCTAssertEqual(item.boundingBox, Annotation.Box(drag))
        XCTAssertEqual(item.native.crossesWindowBoundary, true)
        XCTAssertNil(item.webAnchor?.selector)
        XCTAssertNil(item.metadata)
        XCTAssertNil(item.native.dom)
    }
}
