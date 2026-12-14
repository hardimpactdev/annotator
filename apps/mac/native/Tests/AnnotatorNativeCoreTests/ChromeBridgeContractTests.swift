import CoreGraphics
import Foundation
import XCTest
@testable import AnnotatorNativeCore

/// Verifies Annotator macOS's `SurfaceRegistry`, `SurfaceClient`, `WebAnchor`, `Annotation`, and
/// 8A1 clipping behavior against the Phase 8H Chrome companion bridge wire contract.
final class ChromeBridgeContractTests: XCTestCase {
    private let chromeApp = AppInfo(name: "Google Chrome", bundleId: "com.google.Chrome", pid: 48210)
    private let chromeWindow = WindowInfo(
        title: "Synthetic Pricing - Google Chrome",
        id: 7001,
        frame: CGRect(x: 100, y: 40, width: 1000, height: 788)
    )
    private let viewportFrame = CGRect(x: 100, y: 128, width: 1000, height: 700)

    func testChromeSurfaceHitProducesWebAnchorAnnotationAndRespectsClipping() throws {
        let hitJSON = #"""
        {
          "tag": "button",
          "selector": "#buy-plan",
          "elementPath": "#layout > button",
          "id": "buy-plan",
          "classes": ["btn", "primary"],
          "text": "Buy Pro Plan",
          "a11yId": "buy-cta",
          "documentUrl": "https://example.test/pricing",
          "webAnchor": {
            "version": 1,
            "pathname": "/pricing",
            "selector": "#buy-plan",
            "boundingBox": { "x": 20, "y": 20, "width": 200, "height": 40 },
            "x": 7,
            "y": 50,
            "fx": 0.25,
            "fy": 0.75,
            "scrollX": 0,
            "scrollY": 0,
            "viewportWidth": 1000,
            "viewportHeight": 700,
            "isFixed": false,
            "tag": "button",
            "connAnchor": { "v": 1, "selector": "#buy-plan", "fx": 0.25, "fy": 0.75 }
          },
          "frame": { "x": 20, "y": 20, "width": 200, "height": 40 },
          "frameCoordinateSpace": "surface",
          "sessionId": "chrome-session-1",
          "generation": 4,
          "documentGeneration": 2,
          "surfaceKind": "browser"
        }
        """#

        let hit = try JSONDecoder().decode(SurfaceHit.self, from: Data(hitJSON.utf8))
        XCTAssertNil(hit.html, "Chrome companion omits raw HTML")

        var descriptor = SurfaceDescriptor(
            id: "chrome-win-1-tab-2",
            label: "Chrome",
            windowId: chromeWindow.id,
            frame: SurfaceFrame(
                x: viewportFrame.minX, y: viewportFrame.minY,
                width: viewportFrame.width, height: viewportFrame.height
            ),
            hitTestUrl: "http://127.0.0.1:49999/hit-test",
            token: "synthetic-bearer"
        )
        descriptor.sessionId = "chrome-session-1"
        descriptor.generation = 4
        descriptor.surfaceKind = "browser"

        let validated = try XCTUnwrap(descriptor.validated)
        let info = try XCTUnwrap(validated.verifiedInfo(for: hit))
        XCTAssertEqual(info.surfaceKind, "browser")
        XCTAssertEqual(info.documentGeneration, 2)

        let converted = try XCTUnwrap(hit.toDOMInfo(surfaceFrame: viewportFrame, windowFrame: chromeWindow.frame))
        XCTAssertEqual(converted.screenFrame, CGRect(x: 120, y: 148, width: 200, height: 40))
        // Safe synthesized HTML tag summary (never raw page HTML).
        XCTAssertEqual(
            converted.dom.html,
            #"<button id="buy-plan" class="btn primary" data-a11y-id="buy-cta"> Buy Pro Plan"#
        )

        let target = Target(
            mode: .element,
            app: chromeApp,
            window: chromeWindow,
            frame: converted.screenFrame,
            webUrl: hit.cleanURL,
            webArea: viewportFrame,
            dom: converted.dom,
            surface: info,
            webAnchor: hit.webAnchor,
            clickPoint: CGPoint(x: 170, y: 178)
        )

        // 8A1 tight clipping keeps capture strictly inside Chrome's web viewport (never bleeding into tab bar).
        let display = CGRect(x: 0, y: 0, width: 1512, height: 982)
        let crop = try XCTUnwrap(target.captureRect(on: display))
        XCTAssertEqual(crop.minY, viewportFrame.minY, "24pt margin must clip to viewport top (below Chrome toolbar)")
        XCTAssertTrue(viewportFrame.contains(crop))

        let record = Annotation(
            comment: "Align CTA label",
            target: target,
            screenSize: CGSize(width: 3024, height: 1964),
            screenshot: nil
        )
        XCTAssertEqual(record.url, "https://example.test/pricing")
        XCTAssertEqual(record.pathname, "/pricing")
        XCTAssertEqual(record.webAnchor?.version, 1)
        XCTAssertEqual(record.webAnchor?.fx, 0.25)
        XCTAssertEqual(record.webAnchor?.fy, 0.75)
        XCTAssertEqual(record.metadata?.connAnchor?.selector, "#buy-plan")
        XCTAssertEqual(record.native.surface?.surfaceKind, "browser")
        XCTAssertEqual(record.native.surface?.documentGeneration, 2)
        XCTAssertEqual(record.boundingBox, Annotation.Box(CGRect(x: 120, y: 148, width: 200, height: 40)))

        // Stale generation (e.g. after navigation or tab switch) must be rejected.
        var staleHit = hit
        staleHit.generation = 5
        XCTAssertNil(validated.verifiedInfo(for: staleHit))
    }

    func testWindowIdBindingPreventsCrossWindowChromeMismatch() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("annotator-chrome-window-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        var entry = SurfaceDescriptor(
            id: "chrome-win-1-tab-1",
            label: "Chrome",
            windowId: 7001,
            frame: SurfaceFrame(x: 100, y: 128, width: 1000, height: 700),
            hitTestUrl: "http://127.0.0.1:49999/hit-test",
            token: "synthetic-bearer"
        )
        entry.sessionId = "s1"
        entry.generation = 1
        entry.surfaceKind = "browser"
        let manifest = SurfaceManifest(pid: chromeApp.pid, surfaces: [entry])
        let data = try JSONEncoder().encode(manifest)
        try data.write(to: dir.appendingPathComponent("\(chromeApp.pid).json"), options: .atomic)

        let registry = SurfaceRegistry(directory: dir)
        let insidePoint = CGPoint(x: 200, y: 200)
        // Exact foreground window matches.
        XCTAssertEqual(
            registry.surface(at: insidePoint, pid: chromeApp.pid, windowId: 7001, windowFrame: chromeWindow.frame)?.id,
            "chrome-win-1-tab-1"
        )
        // Different Chrome window at overlapping screen coordinates does NOT match.
        XCTAssertNil(
            registry.surface(at: insidePoint, pid: chromeApp.pid, windowId: 7002, windowFrame: chromeWindow.frame)
        )
        // Point inside Chrome's toolbar (above viewport y=128) does NOT match -> falls back to native AX.
        XCTAssertNil(
            registry.surface(at: CGPoint(x: 200, y: 80), pid: chromeApp.pid, windowId: 7001, windowFrame: chromeWindow.frame)
        )
    }

    func testBrowserViewportCrossCheckDeclinesLeftSidePanelAndBottomDockedDevTools() throws {
        var browserEntry = SurfaceDescriptor(
            id: "chrome-win-1-tab-1",
            label: "Chrome",
            windowId: 7001,
            frame: SurfaceFrame(x: 100, y: 128, width: 1000, height: 700),
            hitTestUrl: "http://127.0.0.1:49999/hit-test",
            token: "synthetic-bearer"
        )
        browserEntry.sessionId = "s1"
        browserEntry.generation = 1
        browserEntry.surfaceKind = "browser"
        let browser = try XCTUnwrap(browserEntry.validated)

        // Exact or within-tolerance AXWebArea matches.
        XCTAssertTrue(browser.matchesBrowserViewport(CGRect(x: 100, y: 128, width: 1000, height: 700)))
        XCTAssertTrue(browser.matchesBrowserViewport(CGRect(x: 102, y: 129, width: 998, height: 699)))
        XCTAssertTrue(browser.matchesBrowserViewport(nil))

        // Left side panel shifted AXWebArea right by 320 pt -> decline browser surface to AX fallback.
        XCTAssertFalse(browser.matchesBrowserViewport(CGRect(x: 420, y: 128, width: 680, height: 700)))

        // Bottom-docked DevTools shrank AXWebArea height from 700 to 420 -> decline browser surface.
        XCTAssertFalse(browser.matchesBrowserViewport(CGRect(x: 100, y: 128, width: 1000, height: 420)))

        // Non-browser offscreen surfaces (e.g. CEF web-panel) are unaffected.
        var panelEntry = browserEntry
        panelEntry.surfaceKind = "web-panel"
        let panel = try XCTUnwrap(panelEntry.validated)
        XCTAssertTrue(panel.matchesBrowserViewport(CGRect(x: 420, y: 128, width: 680, height: 420)))
    }

    func testRejectedBrowserSurfaceIsDroppedFromAXFallbackWithoutCorruptingCoordinatesOrMetadata() throws {
        // Stale browser surface still advertises 1000x700 while real AXWebArea shrank to 1000x420 (bottom-docked DevTools).
        var staleBrowserEntry = SurfaceDescriptor(
            id: "chrome-win-1-tab-1",
            label: "Chrome",
            windowId: 7001,
            frame: SurfaceFrame(x: 100, y: 128, width: 1000, height: 700),
            hitTestUrl: "http://127.0.0.1:49999/hit-test",
            token: "synthetic-bearer"
        )
        staleBrowserEntry.sessionId = "s1"
        staleBrowserEntry.generation = 1
        staleBrowserEntry.surfaceKind = "browser"
        let staleBrowser = try XCTUnwrap(staleBrowserEntry.validated)

        let realAxWebArea = CGRect(x: 100, y: 128, width: 1000, height: 420)
        let axElementFrame = CGRect(x: 200, y: 233, width: 200, height: 42) // y=105..147 inside 420pt viewport
        let axTarget = Target(
            mode: .element,
            app: chromeApp,
            window: chromeWindow,
            frame: axElementFrame,
            element: AXElementInfo(role: "AXButton", title: "Buy Pro"),
            path: [AXElementInfo(role: "AXWindow", title: "Pricing"), AXElementInfo(role: "AXButton", title: "Buy Pro")],
            webUrl: "https://example.test/pricing",
            webArea: realAxWebArea,
            outerWebArea: realAxWebArea,
            clickPoint: CGPoint(x: 250, y: 254)
        )

        // Both accepted(forBrowserViewport:) and applyingFallbackSurface(_:) drop the rejected browser surface completely.
        XCTAssertNil(staleBrowser.accepted(forBrowserViewport: realAxWebArea))
        let fallbackElement = axTarget.applyingFallbackSurface(staleBrowser)
        XCTAssertNil(fallbackElement.surface, "Rejected browser surface must never attach to AX fallback")

        let elementRecord = Annotation(
            comment: "AX fallback button",
            target: fallbackElement,
            screenSize: CGSize(width: 2880, height: 1800),
            screenshot: nil
        )
        XCTAssertNil(elementRecord.native.surface, "Rejected native.surface must not leak into stored annotation")
        let elementAnchor = try XCTUnwrap(elementRecord.webAnchor)
        XCTAssertEqual(elementAnchor.viewportHeight, 420, accuracy: 0.001)
        XCTAssertEqual(elementAnchor.viewportWidth, 1000, accuracy: 0.001)
        XCTAssertEqual(elementAnchor.boundingBox.y, 105, accuracy: 0.001)
        XCTAssertEqual(elementAnchor.y, 126, accuracy: 0.001)

        // Region drag fallback also normalizes ry/rh against realAxWebArea (420pt), NOT stale 700pt surface.
        let dragRect = CGRect(x: 200, y: 233, width: 200, height: 84) // top=105/420=0.25, height=84/420=0.20
        let regionTarget = fallbackElement.region(dragRect)
        let regionRecord = Annotation(
            comment: "AX fallback region",
            target: regionTarget,
            screenSize: CGSize(width: 2880, height: 1800),
            screenshot: nil
        )
        XCTAssertNil(regionRecord.native.surface)
        let regionAnchor = try XCTUnwrap(regionRecord.webAnchor)
        XCTAssertEqual(regionAnchor.viewportHeight, 420, accuracy: 0.001)
        let region = try XCTUnwrap(regionAnchor.region)
        XCTAssertEqual(region.rx, 0.10, accuracy: 0.0001)
        XCTAssertEqual(region.ry, 0.25, accuracy: 0.0001)
        XCTAssertEqual(region.rw, 0.20, accuracy: 0.0001)
        XCTAssertEqual(region.rh, 0.20, accuracy: 0.0001)

        // Valid non-browser v1 offscreen surface (no surfaceKind / web-panel) still attaches on fallback as before.
        let nonBrowserEntry = SurfaceDescriptor(
            id: "cef-panel-1",
            label: "API Panel",
            windowId: 7001,
            frame: SurfaceFrame(x: 100, y: 128, width: 1000, height: 700),
            hitTestUrl: "http://127.0.0.1:49999/hit-test",
            token: "synthetic-bearer"
        )
        let nonBrowser = try XCTUnwrap(nonBrowserEntry.validated)
        let preserved = axTarget.applyingFallbackSurface(nonBrowser)
        XCTAssertEqual(preserved.surface?.id, "cef-panel-1")
    }

    /// Runs a live round-trip from Swift `SurfaceClient` (using production 150 ms timeout budget)
    /// to the real built Node `apps/chrome/dist/companion/host.mjs` over loopback HTTP + Native Messaging.
    func testLiveCompanionProcessRoundTripWithSwiftSurfaceClient() async throws {
        let required = ProcessInfo.processInfo.environment["ANNOTATOR_REQUIRE_CHROME_COMPANION_TEST"] == "1"
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("../../../../..")
            .standardizedFileURL
        let hostScript = repoRoot.appendingPathComponent("apps/chrome/dist/companion/host.mjs")
        if !FileManager.default.fileExists(atPath: hostScript.path) {
            if required {
                XCTFail("ANNOTATOR_REQUIRE_CHROME_COMPANION_TEST=1 but missing \(hostScript.path)")
                return
            }
            throw XCTSkip("apps/chrome/dist/companion/host.mjs not built in this standalone Mac test job")
        }
        guard let nodeURL = Self.findNodeExecutable() else {
            if required {
                XCTFail("ANNOTATOR_REQUIRE_CHROME_COMPANION_TEST=1 but Node.js not found on PATH")
                return
            }
            throw XCTSkip("Node.js not found on PATH")
        }

        let surfacesDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("annotator-live-chrome-bridge-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: surfacesDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: surfacesDir) }

        let fakeChromePid: Int32 = 49123
        let stdinPipe = Pipe()
        let stdoutPipe = Pipe()
        let proc = Process()
        proc.executableURL = nodeURL
        proc.arguments = [hostScript.path]
        var env = ProcessInfo.processInfo.environment
        env["ANNOTATOR_SURFACES_DIR"] = surfacesDir.path
        env["ANNOTATOR_CHROME_PID"] = String(fakeChromePid)
        env["ANNOTATOR_DISABLE_CGWINDOW_LOOKUP"] = "1"
        proc.environment = env
        proc.standardInput = stdinPipe
        proc.standardOutput = stdoutPipe
        try proc.run()
        defer {
            try? stdinPipe.fileHandleForWriting.close()
            if proc.isRunning { proc.terminate() }
            proc.waitUntilExit()
        }

        // Read initial "ready" native frame from companion stdout.
        let ready = try Self.readNativeFrame(from: stdoutPipe.fileHandleForReading)
        XCTAssertEqual(ready["type"] as? String, "ready")
        XCTAssertNil(ready["token"], "Bearer token must never be sent to extension")

        // Send active surface_update with realistic 88 pt top browser chrome inside 1000x788 window.
        try Self.writeNativeFrame([
            "type": "surface_update",
            "active": true,
            "surface": [
                "surfaceId": "chrome-win-1-tab-9",
                "generation": 1,
                "documentGeneration": 1,
                "chromeWindowId": 1,
                "tabId": 9,
                "origin": "https://example.test",
                "pathname": "/pricing",
                "documentUrl": "https://example.test/pricing",
                "label": "Chrome",
                "windowBounds": ["x": 100, "y": 40, "width": 1000, "height": 788],
                "frame": ["x": 100, "y": 128, "width": 1000, "height": 700],
                "zoom": 1,
            ],
        ], to: stdinPipe.fileHandleForWriting)

        let ack = try Self.readNativeFrame(from: stdoutPipe.fileHandleForReading)
        XCTAssertEqual(ack["type"] as? String, "surface_ack")
        XCTAssertEqual(ack["active"] as? Bool, true)

        // Responder handles 2 live hits (before reflow and after reflow) within the 150 ms production timeout.
        let responder = Task.detached {
            for hitIndex in 0..<2 {
                let req = try Self.readNativeFrame(from: stdoutPipe.fileHandleForReading)
                guard req["type"] as? String == "hit_test_request",
                      let requestId = req["requestId"] as? String else { return }
                let boxX = hitIndex == 0 ? 40.0 : 220.0
                let boxY = hitIndex == 0 ? 50.0 : 290.0
                let boxW = hitIndex == 0 ? 200.0 : 320.0
                let boxH = hitIndex == 0 ? 40.0 : 60.0
                try Self.writeNativeFrame([
                    "type": "hit_test_response",
                    "requestId": requestId,
                    "ok": true,
                    "hit": [
                        "tag": "button",
                        "selector": "#buy-plan",
                        "id": "buy-plan",
                        "text": "Buy Pro",
                        "documentUrl": "https://user:pass@example.test/pricing?token=secret#frag",
                        "webAnchor": [
                            "version": 1,
                            "pathname": "/pricing",
                            "selector": "#buy-plan",
                            "boundingBox": ["x": boxX, "y": boxY, "width": boxW, "height": boxH],
                            "x": (boxX + 0.25 * boxW) / 10.0,
                            "y": boxY + 0.75 * boxH,
                            "fx": 0.25,
                            "fy": 0.75,
                            "scrollX": 0,
                            "scrollY": 0,
                            "viewportWidth": 1000,
                            "viewportHeight": 700,
                            "isFixed": false,
                            "tag": "button",
                        ],
                        "frame": ["x": boxX, "y": boxY, "width": boxW, "height": boxH],
                        "frameCoordinateSpace": "surface",
                        "surfaceKind": "browser",
                    ],
                ], to: stdinPipe.fileHandleForWriting)
            }
        }

        let registry = SurfaceRegistry(directory: surfacesDir)
        // Production timeout budget (0.15 s = 150 ms).
        let client = SurfaceClient(registry: registry, timeout: SurfaceClient.defaultTimeout)
        let app = AppInfo(name: "Google Chrome", bundleId: "com.google.Chrome", pid: fakeChromePid)
        let window = WindowInfo(title: "Pricing", id: 7001, frame: CGRect(x: 100, y: 40, width: 1000, height: 788))

        // Hit 1 (pre-reflow).
        let hitResult1 = await client.hitTest(at: CGPoint(x: 190, y: 208), app: app, window: window)
        let target1 = try XCTUnwrap(hitResult1)
        XCTAssertEqual(target1.webUrl, "https://example.test/pricing")
        XCTAssertEqual(target1.dom?.selector, "#buy-plan")
        XCTAssertEqual(target1.webAnchor?.fx, 0.25)
        XCTAssertEqual(target1.webAnchor?.fy, 0.75)
        XCTAssertEqual(target1.surface?.surfaceKind, "browser")
        XCTAssertEqual(target1.frame, CGRect(x: 140, y: 178, width: 200, height: 40))

        // Hit 2 (post-reflow: moved + resized button, same fractional anchor).
        let hitResult2 = await client.hitTest(at: CGPoint(x: 400, y: 463), app: app, window: window)
        let target2 = try XCTUnwrap(hitResult2)
        try await responder.value
        XCTAssertEqual(target2.dom?.selector, "#buy-plan")
        XCTAssertEqual(target2.webAnchor?.fx, 0.25)
        XCTAssertEqual(target2.webAnchor?.fy, 0.75)
        XCTAssertEqual(target2.frame, CGRect(x: 320, y: 418, width: 320, height: 60))

        // Close stdin -> companion deletes manifest -> subsequent lookup falls back cleanly to nil.
        try stdinPipe.fileHandleForWriting.close()
        proc.waitUntilExit()
        XCTAssertTrue(registry.surfaces(for: fakeChromePid).isEmpty)
    }

    private static func writeNativeFrame(_ object: [String: Any], to handle: FileHandle) throws {
        let body = try JSONSerialization.data(withJSONObject: object)
        var length = UInt32(body.count).littleEndian
        var frame = Data(bytes: &length, count: 4)
        frame.append(body)
        try handle.write(contentsOf: frame)
    }

    private static func readNativeFrame(from handle: FileHandle) throws -> [String: Any] {
        guard let hdr = try handle.read(upToCount: 4), hdr.count == 4 else {
            throw NSError(domain: "ChromeBridgeContractTests", code: 1)
        }
        let length = Int(hdr.withUnsafeBytes { $0.load(as: UInt32.self).littleEndian })
        var payload = Data()
        while payload.count < length {
            guard let chunk = try handle.read(upToCount: length - payload.count), !chunk.isEmpty else {
                throw NSError(domain: "ChromeBridgeContractTests", code: 2)
            }
            payload.append(chunk)
        }
        guard let obj = try JSONSerialization.jsonObject(with: payload) as? [String: Any] else {
            throw NSError(domain: "ChromeBridgeContractTests", code: 3)
        }
        return obj
    }

    private static func findNodeExecutable() -> URL? {
        let candidates = [
            ProcessInfo.processInfo.environment["NODE_BIN"],
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
        ].compactMap { $0 }
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return URL(fileURLWithPath: path)
        }
        let which = Process()
        let out = Pipe()
        which.executableURL = URL(fileURLWithPath: "/usr/bin/which")
        which.arguments = ["node"]
        which.standardOutput = out
        try? which.run()
        which.waitUntilExit()
        guard which.terminationStatus == 0,
              let text = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty
        else { return nil }
        return URL(fileURLWithPath: text)
    }
}
