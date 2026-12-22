import CoreGraphics
import Darwin
import Foundation
import XCTest
@testable import AnnotatorNativeCore

private final class AtomicCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var storage = 0
    var value: Int { lock.withLock { storage } }
    func increment() { lock.withLock { storage += 1 } }
}

private final class StubLoopbackServer: @unchecked Sendable {
    struct Response: Sendable {
        var status: Int
        var body: Data
        static func json(_ status: Int, _ text: String) -> Response {
            Response(status: status, body: Data(text.utf8))
        }
    }

    let port: UInt16
    private let listenFD: Int32
    private let lock = NSLock()
    private var stopped = false
    private var requestCount = 0
    private let responder: @Sendable () -> Response

    init(responder: @escaping @Sendable () -> Response) throws {
        self.responder = responder
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw POSIXError(.EIO) }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, Darwin.listen(fd, 16) == 0 else {
            Darwin.close(fd)
            throw POSIXError(.EADDRINUSE)
        }
        var boundAddr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let gotName = withUnsafeMutablePointer(to: &boundAddr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(fd, $0, &len)
            }
        }
        guard gotName == 0 else {
            Darwin.close(fd)
            throw POSIXError(.EIO)
        }
        self.listenFD = fd
        self.port = UInt16(bigEndian: boundAddr.sin_port)
        Thread.detachNewThread { [weak self] in self?.acceptLoop() }
    }

    deinit { stop() }

    var urlString: String { "http://127.0.0.1:\(port)/hit-test" }
    var count: Int { lock.withLock { requestCount } }

    func stop() {
        let shouldClose = lock.withLock {
            let was = !stopped
            stopped = true
            return was
        }
        if shouldClose {
            Darwin.shutdown(listenFD, SHUT_RDWR)
            Darwin.close(listenFD)
        }
    }

    private func acceptLoop() {
        while !lock.withLock({ stopped }) {
            var clientAddr = sockaddr_in()
            var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.accept(listenFD, $0, &clientLen)
                }
            }
            if clientFD < 0 { break }
            Thread.detachNewThread { [weak self] in self?.handle(clientFD) }
        }
    }

    private func handle(_ fd: Int32) {
        defer { Darwin.close(fd) }
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        let separator = Data("\r\n\r\n".utf8)
        var headerEnd: Range<Data.Index>?
        while headerEnd == nil {
            let n = Darwin.recv(fd, &chunk, chunk.count, 0)
            if n <= 0 { return }
            buffer.append(contentsOf: chunk.prefix(n))
            headerEnd = buffer.range(of: separator)
            if buffer.count > 65_536 { return }
        }
        if let range = headerEnd,
           let headerText = String(data: buffer[..<range.lowerBound], encoding: .utf8)
        {
            var contentLength = 0
            for line in headerText.components(separatedBy: "\r\n").dropFirst() {
                if let colon = line.firstIndex(of: ":"),
                   line[..<colon].trimmingCharacters(in: .whitespaces).lowercased() == "content-length"
                {
                    contentLength = Int(line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)) ?? 0
                }
            }
            var bodyCount = buffer.count - range.upperBound
            while bodyCount < contentLength {
                let n = Darwin.recv(fd, &chunk, chunk.count, 0)
                if n <= 0 { break }
                bodyCount += n
            }
        }
        let response: Response = lock.withLock {
            requestCount += 1
            return responder()
        }
        let headers = "HTTP/1.1 \(response.status) OK\r\nContent-Type: application/json\r\nContent-Length: \(response.body.count)\r\nConnection: close\r\n\r\n"
        var wire = Data(headers.utf8)
        wire.append(response.body)
        wire.withUnsafeBytes { ptr in
            guard let base = ptr.baseAddress else { return }
            var sent = 0
            while sent < wire.count {
                let n = Darwin.send(fd, base.advanced(by: sent), wire.count - sent, 0)
                if n <= 0 { break }
                sent += n
            }
        }
    }
}

private enum CompanionNativeFrameIO {
    // Blocking pipe reads must leave Swift's workers free to send the next request.
    static func respond(_ body: @escaping @Sendable () throws -> Void) -> Task<Void, Error> {
        Task {
            try await withCheckedThrowingContinuation { continuation in
                Thread.detachNewThread {
                    continuation.resume(with: Result { try body() })
                }
            }
        }
    }

    struct ReadyFrame: Decodable, Sendable {
        var type: String
        var token: String?
    }

    struct CaptureActivateRequestFrame: Decodable, Sendable {
        var type: String
        var requestId: String?
        var captureId: String?
        var targetWindows: [WindowHintPayload]?
    }

    struct WindowHintPayload: Decodable, Sendable {
        var windowId: UInt32?
        var frame: RectPayload
        var focused: Bool?
    }

    struct CaptureDeactivateFrame: Decodable, Sendable {
        var type: String
        var captureId: String?
        var reason: String?
    }

    struct HitTestRequestFrame: Decodable, Sendable {
        var type: String
        var requestId: String?
        var captureId: String?
    }

    struct RectPayload: Codable, Sendable {
        var x: Double
        var y: Double
        var width: Double
        var height: Double
    }

    struct SurfacePayload: Encodable, Sendable {
        var surfaceId: String
        var generation: Int
        var documentGeneration: Int
        var chromeWindowId: Int
        var tabId: Int
        var origin: String
        var pathname: String
        var documentUrl: String
        var label: String
        var windowBounds: RectPayload
        var frame: RectPayload
        var zoom: Double
    }

    struct CaptureActivatedFrame: Encodable, Sendable {
        var type: String
        var requestId: String
        var captureId: String
        var active: Bool
        var matchedWindowId: UInt32?
        var surface: SurfacePayload
    }

    struct CaptureDeclinedFrame: Encodable, Sendable {
        var type: String
        var requestId: String
        var captureId: String
        var active: Bool
        var reason: String
    }

    struct WebAnchorPayload: Encodable, Sendable {
        var version: Int
        var pathname: String
        var selector: String
        var boundingBox: RectPayload
        var x: Double
        var y: Double
        var fx: Double
        var fy: Double
        var scrollX: Double
        var scrollY: Double
        var viewportWidth: Double
        var viewportHeight: Double
        var isFixed: Bool
        var tag: String
    }

    struct HitPayload: Encodable, Sendable {
        var tag: String
        var selector: String
        var id: String
        var text: String
        var documentUrl: String
        var webAnchor: WebAnchorPayload
        var frame: RectPayload
        var frameCoordinateSpace: String
        var surfaceKind: String
    }

    struct HitTestResponseFrame: Encodable, Sendable {
        var type: String
        var requestId: String
        var ok: Bool
        var hit: HitPayload
    }

    static func readExact(_ count: Int, from fd: Int32) throws -> Data {
        var data = Data()
        data.reserveCapacity(count)
        var chunk = [UInt8](repeating: 0, count: min(count, 4096))
        while data.count < count {
            let remaining = count - data.count
            let n = Darwin.read(fd, &chunk, min(remaining, chunk.count))
            if n < 0 {
                if errno == EINTR { continue }
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            if n == 0 {
                throw NSError(domain: "CompanionNativeFrameIO", code: 1)
            }
            data.append(contentsOf: chunk.prefix(n))
        }
        return data
    }

    static func readRawFrame(from fd: Int32) throws -> Data {
        let header = try readExact(4, from: fd)
        let length = Int(header.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self).littleEndian })
        guard length > 0, length <= 1024 * 1024 else {
            throw NSError(domain: "CompanionNativeFrameIO", code: 2)
        }
        return try readExact(length, from: fd)
    }

    static func readFrame<T: Decodable>(_ type: T.Type, from fd: Int32) throws -> T {
        let payload = try readRawFrame(from: fd)
        return try JSONDecoder().decode(type, from: payload)
    }

    static func writeFrame<T: Encodable>(_ value: T, to fd: Int32) throws {
        let body = try JSONEncoder().encode(value)
        var length = UInt32(body.count).littleEndian
        var frame = Data(bytes: &length, count: 4)
        frame.append(body)
        try frame.withUnsafeBytes { ptr in
            guard let base = ptr.baseAddress else { return }
            var written = 0
            while written < frame.count {
                let n = Darwin.write(fd, base.advanced(by: written), frame.count - written)
                if n < 0 {
                    if errno == EINTR { continue }
                    throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                }
                if n == 0 {
                    throw NSError(domain: "CompanionNativeFrameIO", code: 3)
                }
                written += n
            }
        }
    }

    /// Synchronously handles on-demand `capture_activate`, two live `hit_test_request` frames
    /// (pre-reflow and post-reflow), and final `capture_deactivate` using only Sendable POSIX descriptors.
    static func serveOnDemandCaptureAndTwoReflowHits(readFD: Int32, writeFD: Int32) throws {
        let activate = try readFrame(CaptureActivateRequestFrame.self, from: readFD)
        guard activate.type == "capture_activate",
              let activateReqId = activate.requestId,
              let captureId = activate.captureId,
              activate.targetWindows?.count == 1,
              activate.targetWindows?.first?.focused == true
        else {
            throw NSError(domain: "CompanionNativeFrameIO", code: 10)
        }
        let matchedWindowId = activate.targetWindows?.first?.windowId
        let activatedReply = CaptureActivatedFrame(
            type: "capture_activated",
            requestId: activateReqId,
            captureId: captureId,
            active: true,
            matchedWindowId: matchedWindowId,
            surface: SurfacePayload(
                surfaceId: "chrome-win-1-tab-9",
                generation: 1,
                documentGeneration: 1,
                chromeWindowId: 1,
                tabId: 9,
                origin: "https://example.test",
                pathname: "/pricing",
                documentUrl: "https://example.test/pricing",
                label: "Chrome",
                windowBounds: RectPayload(x: 100, y: 40, width: 1000, height: 788),
                frame: RectPayload(x: 100, y: 128, width: 1000, height: 700),
                zoom: 1
            )
        )
        try writeFrame(activatedReply, to: writeFD)

        for hitIndex in 0..<2 {
            let req = try readFrame(HitTestRequestFrame.self, from: readFD)
            guard req.type == "hit_test_request",
                  let requestId = req.requestId,
                  req.captureId == captureId
            else {
                throw NSError(domain: "CompanionNativeFrameIO", code: 4)
            }
            let boxX = hitIndex == 0 ? 40.0 : 220.0
            let boxY = hitIndex == 0 ? 50.0 : 290.0
            let boxW = hitIndex == 0 ? 200.0 : 320.0
            let boxH = hitIndex == 0 ? 40.0 : 60.0
            let box = RectPayload(x: boxX, y: boxY, width: boxW, height: boxH)
            let response = HitTestResponseFrame(
                type: "hit_test_response",
                requestId: requestId,
                ok: true,
                hit: HitPayload(
                    tag: "button",
                    selector: "#buy-plan",
                    id: "buy-plan",
                    text: "Buy Pro",
                    documentUrl: "https://user:pass@example.test/pricing?token=secret#frag",
                    webAnchor: WebAnchorPayload(
                        version: 1,
                        pathname: "/pricing",
                        selector: "#buy-plan",
                        boundingBox: box,
                        x: (boxX + 0.25 * boxW) / 10.0,
                        y: boxY + 0.75 * boxH,
                        fx: 0.25,
                        fy: 0.75,
                        scrollX: 0,
                        scrollY: 0,
                        viewportWidth: 1000,
                        viewportHeight: 700,
                        isFixed: false,
                        tag: "button"
                    ),
                    frame: box,
                    frameCoordinateSpace: "surface",
                    surfaceKind: "browser"
                )
            )
            try writeFrame(response, to: writeFD)
        }

        let deactivate = try readFrame(CaptureDeactivateFrame.self, from: readFD)
        guard deactivate.type == "capture_deactivate", deactivate.captureId == captureId else {
            throw NSError(domain: "CompanionNativeFrameIO", code: 11)
        }
    }

    /// Handles the narrow frontmost-CG fallback sequence against the real companion:
    /// 1) Activation with omitted `focused` (`nil`) for window 7001 -> accepts, serves 2 hits (hover+click), deactivates.
    /// 2) Activation with omitted `focused` (`nil`) -> declines (`window-not-focused`, e.g. Incognito/unfocused).
    static func serveFrontmostFallbackSequence(readFD: Int32, writeFD: Int32) throws {
        // 1. Accept frontmost CG hint with focused == nil (AX did not confirm focus; Chrome does).
        let activate1 = try readFrame(CaptureActivateRequestFrame.self, from: readFD)
        guard activate1.type == "capture_activate",
              let reqId1 = activate1.requestId,
              let captureId1 = activate1.captureId,
              activate1.targetWindows?.count == 1,
              activate1.targetWindows?.first?.windowId == 7001,
              activate1.targetWindows?.first?.focused == nil
        else {
            throw NSError(domain: "CompanionNativeFrameIO", code: 20)
        }
        try writeFrame(
            CaptureActivatedFrame(
                type: "capture_activated",
                requestId: reqId1,
                captureId: captureId1,
                active: true,
                matchedWindowId: 7001,
                surface: SurfacePayload(
                    surfaceId: "chrome-win-1-tab-12",
                    generation: 1,
                    documentGeneration: 1,
                    chromeWindowId: 1,
                    tabId: 12,
                    origin: "https://github.test",
                    pathname: "/nckrtl/annotator/pull/13",
                    documentUrl: "https://github.test/nckrtl/annotator/pull/13",
                    label: "Chrome",
                    windowBounds: RectPayload(x: 100, y: 40, width: 1000, height: 788),
                    frame: RectPayload(x: 100, y: 128, width: 1000, height: 700),
                    zoom: 1
                )
            ),
            to: writeFD
        )

        for _ in 0..<2 {
            let req = try readFrame(HitTestRequestFrame.self, from: readFD)
            guard req.type == "hit_test_request", let requestId = req.requestId, req.captureId == captureId1 else {
                throw NSError(domain: "CompanionNativeFrameIO", code: 21)
            }
            let box = RectPayload(x: 60, y: 80, width: 180, height: 36)
            try writeFrame(
                HitTestResponseFrame(
                    type: "hit_test_response",
                    requestId: requestId,
                    ok: true,
                    hit: HitPayload(
                        tag: "button",
                        selector: "#approve-review-btn",
                        id: "approve-review-btn",
                        text: "Approve review",
                        documentUrl: "https://github.test/nckrtl/annotator/pull/13?tab=files#diff",
                        webAnchor: WebAnchorPayload(
                            version: 1,
                            pathname: "/nckrtl/annotator/pull/13",
                            selector: "#approve-review-btn",
                            boundingBox: box,
                            x: 15.0,
                            y: 98.0,
                            fx: 0.5,
                            fy: 0.5,
                            scrollX: 0,
                            scrollY: 0,
                            viewportWidth: 1000,
                            viewportHeight: 700,
                            isFixed: false,
                            tag: "button"
                        ),
                        frame: box,
                        frameCoordinateSpace: "surface",
                        surfaceKind: "browser"
                    )
                ),
                to: writeFD
            )
        }

        let deactivate1 = try readFrame(CaptureDeactivateFrame.self, from: readFD)
        guard deactivate1.type == "capture_deactivate", deactivate1.captureId == captureId1 else {
            throw NSError(domain: "CompanionNativeFrameIO", code: 22)
        }

        // 2. Decline when Chrome itself reports window-not-focused (e.g. Incognito in front or unfocused).
        let activate2 = try readFrame(CaptureActivateRequestFrame.self, from: readFD)
        guard activate2.type == "capture_activate",
              let reqId2 = activate2.requestId,
              let captureId2 = activate2.captureId,
              activate2.targetWindows?.count == 1,
              activate2.targetWindows?.first?.focused == nil
        else {
            throw NSError(domain: "CompanionNativeFrameIO", code: 23)
        }
        try writeFrame(
            CaptureDeclinedFrame(
                type: "capture_activated",
                requestId: reqId2,
                captureId: captureId2,
                active: false,
                reason: "window-not-focused"
            ),
            to: writeFD
        )
    }
}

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

    private func writeSurfaceManifest(
        _ entries: [SurfaceDescriptor],
        pid: Int32,
        to dir: URL
    ) throws {
        let data = try JSONEncoder().encode(SurfaceManifest(pid: pid, surfaces: entries))
        try data.write(to: dir.appendingPathComponent("\(pid).json"), options: .atomic)
    }

    private func makeBrowserDescriptor(
        endpoint: String,
        frame: CGRect,
        sessionId: String = "s1",
        generation: Int = 1
    ) -> SurfaceDescriptor {
        var entry = SurfaceDescriptor(
            id: "chrome-win-1-tab-1",
            label: "Chrome",
            windowId: chromeWindow.id,
            frame: SurfaceFrame(x: frame.minX, y: frame.minY, width: frame.width, height: frame.height),
            hitTestUrl: endpoint,
            token: "synthetic-bearer"
        )
        entry.sessionId = sessionId
        entry.generation = generation
        entry.surfaceKind = "browser"
        return entry
    }

    func testResolveTargetDropsStaleBrowserSurfaceWhenMappedAXViewportDisagrees() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("annotator-resolve-mapped-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let server = try StubLoopbackServer {
            .json(200, #"{"tag":"div","frame":{"x":10,"y":10,"width":50,"height":50},"sessionId":"s1","generation":1,"surfaceKind":"browser"}"#)
        }
        defer { server.stop() }

        let entry = makeBrowserDescriptor(endpoint: server.urlString, frame: viewportFrame)
        try writeSurfaceManifest([entry], pid: chromeApp.pid, to: dir)
        let registry = SurfaceRegistry(directory: dir)
        let client = SurfaceClient(registry: registry, timeout: 0.5)
        let snapshot = await client.snapshot(for: [
            FrozenWindow(id: chromeWindow.id, frame: chromeWindow.frame, app: chromeApp, window: chromeWindow)
        ])

        let realAxWebArea = CGRect(x: 100, y: 128, width: 1000, height: 420)
        let axElementFrame = CGRect(x: 200, y: 233, width: 200, height: 42)
        let mappedAX = Target(
            mode: .element,
            app: chromeApp,
            window: chromeWindow,
            frame: axElementFrame,
            element: AXElementInfo(role: "AXButton", title: "Buy Pro"),
            path: [AXElementInfo(role: "AXWindow", title: "Pricing"), AXElementInfo(role: "AXButton", title: "Buy Pro")],
            webUrl: "https://example.test/pricing",
            webArea: realAxWebArea,
            outerWebArea: realAxWebArea
        )
        let point = CGPoint(x: 250, y: 254)

        let hover = await client.resolveTarget(
            at: point, lookup: .hover, app: chromeApp, window: chromeWindow,
            frozenLookup: .mapped(mappedAX, menu: false), snapshot: snapshot
        ) { mappedAX }
        XCTAssertEqual(server.count, 0, "Stale browser surface must be declined before hit-testing")
        XCTAssertNil(hover.target.surface)
        XCTAssertEqual(hover.target.webArea, realAxWebArea)
        XCTAssertEqual(hover.target.element?.title, "Buy Pro")
        XCTAssertFalse(hover.allowDevToolsInspect)

        let click = await client.resolveTarget(
            at: point, lookup: .click, app: chromeApp, window: chromeWindow,
            frozenLookup: .mapped(mappedAX, menu: false), snapshot: snapshot
        ) { mappedAX }
        XCTAssertEqual(server.count, 0)
        XCTAssertNil(click.target.surface)
        XCTAssertTrue(click.allowDevToolsInspect)
        var clickedTarget = click.target
        clickedTarget.clickPoint = point
        let clickRecord = Annotation(
            comment: "Mapped click fallback",
            target: clickedTarget,
            screenSize: CGSize(width: 2880, height: 1800),
            screenshot: nil
        )
        XCTAssertNil(clickRecord.native.surface)
        XCTAssertEqual(clickRecord.webAnchor?.viewportHeight ?? 0, 420, accuracy: 0.001)

        let dragRect = CGRect(x: 200, y: 233, width: 200, height: 84)
        let regionResolved = await client.resolveTarget(
            at: CGPoint(x: dragRect.midX, y: dragRect.midY), lookup: .region, app: chromeApp, window: chromeWindow,
            frozenLookup: .mapped(mappedAX, menu: false), snapshot: snapshot
        ) { mappedAX }
        XCTAssertEqual(server.count, 0)
        XCTAssertNil(regionResolved.target.surface)
        let regionRecord = Annotation(
            comment: "Mapped drag fallback",
            target: regionResolved.target.region(dragRect),
            screenSize: CGSize(width: 2880, height: 1800),
            screenshot: nil
        )
        XCTAssertNil(regionRecord.native.surface)
        let region = try XCTUnwrap(regionRecord.webAnchor?.region)
        XCTAssertEqual(regionRecord.webAnchor?.viewportHeight ?? 0, 420, accuracy: 0.001)
        XCTAssertEqual(region.ry, 0.25, accuracy: 0.0001)
        XCTAssertEqual(region.rh, 0.20, accuracy: 0.0001)
    }

    func testResolveTargetUnmappedRejectedBrowserHitFallsBackToLiveAXAcrossRepeatedLookups() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("annotator-resolve-unmapped-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let server = try StubLoopbackServer {
            .json(409, #"{"error":"ambiguous_viewport"}"#)
        }
        defer { server.stop() }

        let entry = makeBrowserDescriptor(endpoint: server.urlString, frame: viewportFrame)
        try writeSurfaceManifest([entry], pid: chromeApp.pid, to: dir)
        let registry = SurfaceRegistry(directory: dir)
        let client = SurfaceClient(registry: registry, timeout: 0.5, cooldown: 60)
        // Frozen session captured the stale 1000x700 browser surface, while initial AX map was absent (.live).
        let snapshot = await client.snapshot(for: [
            FrozenWindow(id: chromeWindow.id, frame: chromeWindow.frame, app: chromeApp, window: chromeWindow)
        ])

        let realAxWebArea = CGRect(x: 100, y: 128, width: 1000, height: 420)
        let axElementFrame = CGRect(x: 200, y: 233, width: 200, height: 42)
        let liveAX = Target(
            mode: .element,
            app: chromeApp,
            window: chromeWindow,
            frame: axElementFrame,
            element: AXElementInfo(role: "AXButton", title: "Buy Pro"),
            path: [AXElementInfo(role: "AXWindow", title: "Pricing"), AXElementInfo(role: "AXButton", title: "Buy Pro")],
            webUrl: "https://example.test/pricing",
            webArea: realAxWebArea,
            outerWebArea: realAxWebArea
        )
        let point = CGPoint(x: 250, y: 254)

        // 1) First hover hits 409 ambiguous_viewport -> drops stale browser surface and falls back to live AX.
        let hover1 = await client.resolveTarget(
            at: point, lookup: .hover, app: chromeApp, window: chromeWindow,
            frozenLookup: .live, snapshot: snapshot
        ) { liveAX }
        XCTAssertEqual(server.count, 1)
        XCTAssertNil(hover1.target.surface)
        XCTAssertEqual(hover1.target.mode, .element)
        XCTAssertEqual(hover1.target.element?.title, "Buy Pro")
        XCTAssertEqual(hover1.target.frame, axElementFrame)

        // 2) Repeated hover during cooldown -> skips HTTP and still returns live AX without stale surface.
        let hover2 = await client.resolveTarget(
            at: point, lookup: .hover, app: chromeApp, window: chromeWindow,
            frozenLookup: .live, snapshot: snapshot
        ) { liveAX }
        XCTAssertEqual(server.count, 1, "Hover cooldown should avoid redundant HTTP traffic")
        XCTAssertNil(hover2.target.surface)
        XCTAssertEqual(hover2.target.element?.title, "Buy Pro")

        // 3) Click after 409 keeps real AX element (not cropped window) and real 420pt webArea.
        let click = await client.resolveTarget(
            at: point, lookup: .click, app: chromeApp, window: chromeWindow,
            frozenLookup: .live, snapshot: snapshot
        ) { liveAX }
        XCTAssertEqual(server.count, 2)
        XCTAssertNil(click.target.surface)
        XCTAssertEqual(click.target.mode, .element)
        XCTAssertEqual(click.target.element?.title, "Buy Pro")
        XCTAssertEqual(click.target.frame, axElementFrame)
        XCTAssertTrue(click.allowDevToolsInspect)
        var clickedTarget = click.target
        clickedTarget.clickPoint = point
        let clickRecord = Annotation(
            comment: "Unmapped click fallback",
            target: clickedTarget,
            screenSize: CGSize(width: 2880, height: 1800),
            screenshot: nil
        )
        XCTAssertNil(clickRecord.native.surface)
        XCTAssertEqual(clickRecord.webAnchor?.viewportHeight ?? 0, 420, accuracy: 0.001)
        XCTAssertEqual(clickRecord.native.ax?.title, "Buy Pro")

        // 4) Drag (region) after manifest cleared by companion -> snapshot still holds stale surface,
        //    registry no longer contains it -> 0 extra HTTP requests, normalizes against 420pt AX webArea.
        try FileManager.default.removeItem(at: registry.manifestURL(for: chromeApp.pid))
        let dragRect = CGRect(x: 200, y: 233, width: 200, height: 84)
        let regionResolved = await client.resolveTarget(
            at: CGPoint(x: dragRect.midX, y: dragRect.midY), lookup: .region, app: chromeApp, window: chromeWindow,
            frozenLookup: .live, snapshot: snapshot
        ) { liveAX }
        XCTAssertEqual(server.count, 2, "Cleared manifest must short-circuit before HTTP")
        XCTAssertNil(regionResolved.target.surface)
        let regionRecord = Annotation(
            comment: "Unmapped drag fallback after manifest clear",
            target: regionResolved.target.region(dragRect),
            screenSize: CGSize(width: 2880, height: 1800),
            screenshot: nil
        )
        XCTAssertNil(regionRecord.native.surface)
        let region = try XCTUnwrap(regionRecord.webAnchor?.region)
        XCTAssertEqual(regionRecord.webAnchor?.viewportHeight ?? 0, 420, accuracy: 0.001)
        XCTAssertEqual(region.ry, 0.25, accuracy: 0.0001)
        XCTAssertEqual(region.rh, 0.20, accuracy: 0.0001)

        // 5) Mismatched live window (another window popped in front) falls back to uncropped chromeWindow, no surface.
        let otherWindowTarget = Target(
            mode: .element,
            app: chromeApp,
            window: WindowInfo(title: "Other", id: 9999, frame: chromeWindow.frame),
            frame: axElementFrame,
            element: AXElementInfo(role: "AXButton", title: "Wrong Window")
        )
        let mismatched = await client.resolveTarget(
            at: point, lookup: .click, app: chromeApp, window: chromeWindow,
            frozenLookup: .live, snapshot: snapshot
        ) { otherWindowTarget }
        XCTAssertNil(mismatched.target.surface)
        XCTAssertEqual(mismatched.target.mode, .window)
        XCTAssertEqual(mismatched.target.frame, chromeWindow.frame, "Window fallback must not be cropped to rejected surface")
    }

    func testResolveTargetUnmappedRejectedBrowserHitWithNoWebAreaDropsSurfaceCompletely() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("annotator-resolve-noarea-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let server = try StubLoopbackServer {
            .json(409, #"{"error":"ambiguous_viewport"}"#)
        }
        defer { server.stop() }

        let entry = makeBrowserDescriptor(endpoint: server.urlString, frame: viewportFrame)
        try writeSurfaceManifest([entry], pid: chromeApp.pid, to: dir)
        let registry = SurfaceRegistry(directory: dir)
        let client = SurfaceClient(registry: registry, timeout: 0.5, cooldown: 0)
        let snapshot = await client.snapshot(for: [
            FrozenWindow(id: chromeWindow.id, frame: chromeWindow.frame, app: chromeApp, window: chromeWindow)
        ])

        // Live AX target has NO webArea / outerWebArea at all.
        let elementFrame = CGRect(x: 160, y: 180, width: 180, height: 36)
        let liveNoArea = Target(
            mode: .element,
            app: chromeApp,
            window: chromeWindow,
            frame: elementFrame,
            element: AXElementInfo(role: "AXButton", title: "Native Control"),
            webUrl: "https://example.test/pricing",
            webArea: nil,
            outerWebArea: nil
        )
        let point = CGPoint(x: 200, y: 198)

        let click = await client.resolveTarget(
            at: point, lookup: .click, app: chromeApp, window: chromeWindow,
            frozenLookup: .live, snapshot: snapshot
        ) { liveNoArea }
        XCTAssertNil(click.target.surface, "Failed browser hit must never attach even when live webArea is nil")
        XCTAssertEqual(click.target.frame, elementFrame)
        let clickRecord = Annotation(
            comment: "No webArea click",
            target: click.target,
            screenSize: CGSize(width: 2880, height: 1800),
            screenshot: nil
        )
        XCTAssertNil(clickRecord.native.surface)
        XCTAssertNil(clickRecord.webAnchor)

        let dragRect = CGRect(x: 160, y: 180, width: 200, height: 80)
        let dragResolved = await client.resolveTarget(
            at: CGPoint(x: dragRect.midX, y: dragRect.midY), lookup: .region, app: chromeApp, window: chromeWindow,
            frozenLookup: .live, snapshot: snapshot
        ) { liveNoArea }
        XCTAssertNil(dragResolved.target.surface)
        let dragRecord = Annotation(
            comment: "No webArea drag",
            target: dragResolved.target.region(dragRect),
            screenSize: CGSize(width: 2880, height: 1800),
            screenshot: nil
        )
        XCTAssertNil(dragRecord.native.surface)
        XCTAssertNil(dragRecord.webAnchor)

        // When live AX also returns nil -> uncropped window target with nil surface.
        let windowFallback = await client.resolveTarget(
            at: point, lookup: .click, app: chromeApp, window: chromeWindow,
            frozenLookup: .live, snapshot: snapshot
        ) { nil }
        XCTAssertNil(windowFallback.target.surface)
        XCTAssertEqual(windowFallback.target.mode, .window)
        XCTAssertEqual(windowFallback.target.frame, chromeWindow.frame)
    }

    func testResolveTargetMappedFrozenBrowserV2FailureAvoidsCrossDocumentRetargeting() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("annotator-resolve-frozen-doc-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let server = try StubLoopbackServer {
            .json(409, #"{"error":"stale_surface"}"#)
        }
        defer { server.stop() }

        let entry = makeBrowserDescriptor(endpoint: server.urlString, frame: viewportFrame)
        try writeSurfaceManifest([entry], pid: chromeApp.pid, to: dir)
        let registry = SurfaceRegistry(directory: dir)
        let client = SurfaceClient(registry: registry, timeout: 0.5, cooldown: 0)
        let snapshot = await client.snapshot(for: [
            FrozenWindow(id: chromeWindow.id, frame: chromeWindow.frame, app: chromeApp, window: chromeWindow)
        ])

        let frozenOldPage = Target(
            mode: .element,
            app: chromeApp,
            window: chromeWindow,
            frame: CGRect(x: 150, y: 200, width: 180, height: 40),
            element: AXElementInfo(role: "AXButton", title: "Old Page CTA"),
            webUrl: "https://example.test/old",
            webArea: viewportFrame,
            outerWebArea: viewportFrame
        )
        let liveCalls = AtomicCounter()
        let liveNewPage = Target(
            mode: .element,
            app: chromeApp,
            window: chromeWindow,
            frame: CGRect(x: 150, y: 200, width: 180, height: 40),
            element: AXElementInfo(role: "AXButton", title: "New Page Secret"),
            webUrl: "https://example.test/new",
            webArea: viewportFrame,
            outerWebArea: viewportFrame
        )

        let click = await client.resolveTarget(
            at: CGPoint(x: 200, y: 220), lookup: .click, app: chromeApp, window: chromeWindow,
            frozenLookup: .mapped(frozenOldPage, menu: false), snapshot: snapshot
        ) {
            liveCalls.increment()
            return liveNewPage
        }
        XCTAssertEqual(liveCalls.value, 0, "Mapped frozen window must not retarget a live navigated document")
        XCTAssertFalse(click.allowDevToolsInspect)
        XCTAssertNil(click.target.surface, "Failed browser hit must not attach surface metadata")
        XCTAssertEqual(click.target.webUrl, "https://example.test/old")
        XCTAssertEqual(click.target.element?.title, "Old Page CTA")
    }

    func testResolveTargetPreservesValidBrowserHitAndNonBrowserV2IdentityProtection() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("annotator-resolve-valid-and-panel-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        // 1) Valid browser hit succeeds for unmapped lookup.
        let browserServer = try StubLoopbackServer {
            .json(200, #"""
            {
              "tag": "button",
              "selector": "#buy-plan",
              "text": "Buy Pro",
              "documentUrl": "https://example.test/pricing",
              "frame": { "x": 20, "y": 20, "width": 200, "height": 40 },
              "frameCoordinateSpace": "surface",
              "sessionId": "s1",
              "generation": 1,
              "documentGeneration": 2,
              "surfaceKind": "browser"
            }
            """#)
        }
        defer { browserServer.stop() }

        let browserEntry = makeBrowserDescriptor(endpoint: browserServer.urlString, frame: viewportFrame)
        try writeSurfaceManifest([browserEntry], pid: chromeApp.pid, to: dir)
        let registry = SurfaceRegistry(directory: dir)
        let client = SurfaceClient(registry: registry, timeout: 0.5, cooldown: 0)

        let validHit = await client.resolveTarget(
            at: CGPoint(x: 170, y: 168), lookup: .click, app: chromeApp, window: chromeWindow,
            frozenLookup: .live, snapshot: nil
        ) { nil }
        XCTAssertFalse(validHit.allowDevToolsInspect)
        XCTAssertEqual(validHit.target.dom?.selector, "#buy-plan")
        XCTAssertEqual(validHit.target.surface?.surfaceKind, "browser")
        XCTAssertEqual(validHit.target.webArea, viewportFrame)

        // 2) Existing non-browser v2 surface ("web-panel") identity protection stays intact on failure:
        //    never calls live AX and keeps frozen surface metadata + intersection clip.
        let panelServer = try StubLoopbackServer {
            .json(200, #"{"tag":"div","frame":{"x":10,"y":10,"width":40,"height":40},"sessionId":"other","generation":99}"#)
        }
        defer { panelServer.stop() }

        let panelApp = AppInfo(name: "Studio", bundleId: "com.example.studio", pid: 48211)
        let panelFrame = CGRect(x: 140, y: 160, width: 600, height: 500)
        var panelEntry = SurfaceDescriptor(
            id: "cef-panel-1",
            label: "API Panel",
            windowId: chromeWindow.id,
            frame: SurfaceFrame(x: panelFrame.minX, y: panelFrame.minY, width: panelFrame.width, height: panelFrame.height),
            hitTestUrl: panelServer.urlString,
            token: "synthetic-bearer"
        )
        panelEntry.sessionId = "panel-sess-1"
        panelEntry.generation = 3
        panelEntry.surfaceKind = "web-panel"
        try writeSurfaceManifest([panelEntry], pid: panelApp.pid, to: dir)

        let livePanelCalls = AtomicCounter()
        let panelWindow = chromeWindow
        let panelFallback = await client.resolveTarget(
            at: CGPoint(x: 220, y: 240), lookup: .click, app: panelApp, window: panelWindow,
            frozenLookup: .live, snapshot: nil
        ) {
            livePanelCalls.increment()
            return Target(mode: .element, app: panelApp, window: panelWindow, frame: panelFrame)
        }
        XCTAssertEqual(livePanelCalls.value, 0, "Failed non-browser v2 surface must block live AX retargeting")
        XCTAssertFalse(panelFallback.allowDevToolsInspect)
        XCTAssertEqual(panelFallback.target.surface?.id, "cef-panel-1")
        XCTAssertEqual(panelFallback.target.surface?.surfaceKind, "web-panel")
        XCTAssertEqual(panelFallback.target.frame, panelWindow.frame.intersection(panelFrame))
    }

    func testActivationHintSkipsTransientAuxiliaryBubblesWithoutFallingThroughToHiddenWindows() {
        let mainFrame = CGRect(x: 100, y: 40, width: 1000, height: 788)
        let mainWin = FrozenWindow(
            id: 7001, frame: mainFrame, app: chromeApp,
            window: WindowInfo(title: "Pricing", id: 7001, frame: mainFrame), focused: true
        )
        let hiddenSameBounds = FrozenWindow(
            id: 7002, frame: mainFrame, app: chromeApp,
            window: WindowInfo(title: "Hidden", id: 7002, frame: mainFrame), focused: false
        )
        // Small transient Chrome link-hover status bubble & tab hover card attached to mainWin.
        let statusBubble = FrozenWindow(
            id: 7090, frame: CGRect(x: 100, y: 806, width: 280, height: 22), app: chromeApp,
            window: WindowInfo(title: nil, id: 7090, frame: CGRect(x: 100, y: 806, width: 280, height: 22)),
            focused: false
        )
        let tabHoverCard = FrozenWindow(
            id: 7091, frame: CGRect(x: 180, y: 76, width: 240, height: 110), app: chromeApp,
            window: WindowInfo(title: nil, id: 7091, frame: CGRect(x: 180, y: 76, width: 240, height: 110)),
            focused: false
        )

        // 1. Small unfocused auxiliary bubbles before focused main window -> selects focused mainWin.
        let withBubbles = SurfaceClient.activationHint(
            for: chromeApp.pid, in: [statusBubble, tabHoverCard, mainWin, hiddenSameBounds]
        )
        XCTAssertEqual(withBubbles?.windowId, 7001)
        XCTAssertEqual(withBubbles?.focused, true)

        // 2. Unfocused identical-bounds window preceding a focused window -> declines (no fallthrough).
        let occludedSameBounds = SurfaceClient.activationHint(
            for: chromeApp.pid, in: [hiddenSameBounds, mainWin]
        )
        XCTAssertNil(occludedSameBounds)

        // 3. Large unfocused window (>=50% area) preceding focused window -> declines.
        let largeOccluding = FrozenWindow(
            id: 7092, frame: CGRect(x: 120, y: 60, width: 850, height: 650), app: chromeApp,
            window: WindowInfo(title: "Other", id: 7092, frame: CGRect(x: 120, y: 60, width: 850, height: 650)),
            focused: false
        )
        XCTAssertNil(SurfaceClient.activationHint(for: chromeApp.pid, in: [largeOccluding, mainWin]))

        // 4. Separate unrelated small window far from focused window -> declines.
        let distantSmall = FrozenWindow(
            id: 7093, frame: CGRect(x: 1600, y: 600, width: 240, height: 140), app: chromeApp,
            window: WindowInfo(title: "PiP", id: 7093, frame: CGRect(x: 1600, y: 600, width: 240, height: 140)),
            focused: false
        )
        XCTAssertNil(SurfaceClient.activationHint(for: chromeApp.pid, in: [distantSmall, mainWin]))

        // 5. Unfocused Chrome (no focused window at all) -> declines.
        XCTAssertNil(SurfaceClient.activationHint(for: chromeApp.pid, in: [statusBubble, hiddenSameBounds]))

        // 6. Focused popup or Incognito in front (index 0 focused) -> returns index 0 (not hidden mainWin);
        //    Chrome extension then rejects non-normal / unfocused normal window.
        let focusedFrontPopup = FrozenWindow(
            id: 8001, frame: CGRect(x: 200, y: 120, width: 500, height: 400), app: chromeApp,
            window: WindowInfo(title: "Popup", id: 8001, frame: CGRect(x: 200, y: 120, width: 500, height: 400)),
            focused: true
        )
        let mainUnfocused = FrozenWindow(
            id: 7001, frame: mainFrame, app: chromeApp,
            window: WindowInfo(title: "Pricing", id: 7001, frame: mainFrame), focused: false
        )
        let popupHint = SurfaceClient.activationHint(for: chromeApp.pid, in: [focusedFrontPopup, mainUnfocused])
        XCTAssertEqual(popupHint?.windowId, 8001)

        // 7. Narrow browser-only frontmost-CG fallback when AX focus/frame is absent:
        //    selects single frontmost normal window with focused == nil, skips small overlapping
        //    transient bubbles (300x22), and never falls through to lower hidden windows.
        XCTAssertEqual(SurfaceClient.diagnoseActivationHint(for: 0, in: [mainWin]), .invalidPid)
        XCTAssertEqual(
            SurfaceClient.diagnoseActivationHint(
                for: chromeApp.pid, in: [statusBubble, hiddenSameBounds],
                frontmostPid: nil, surfaceKind: "browser"
            ),
            .noFocusedWindow
        )
        XCTAssertEqual(
            SurfaceClient.diagnoseActivationHint(
                for: chromeApp.pid, in: [largeOccluding, mainWin],
                frontmostPid: chromeApp.pid, surfaceKind: "browser"
            ),
            .occludedByPrecedingWindow
        )

        // Missing AX focus + frontmost Chrome + leading 300x22 status bubble -> skips bubble to 7001, not lower 7002.
        let hiddenLower = FrozenWindow(
            id: 7002, frame: mainFrame, app: chromeApp,
            window: WindowInfo(title: "Lower", id: 7002, frame: mainFrame), focused: false
        )
        if case .hint(let fallbackHint, let source) = SurfaceClient.diagnoseActivationHint(
            for: chromeApp.pid, in: [statusBubble, mainUnfocused, hiddenLower],
            frontmostPid: chromeApp.pid, surfaceKind: "browser"
        ) {
            XCTAssertEqual(source, .frontmostCG)
            XCTAssertEqual(fallbackHint.windowId, 7001)
            XCTAssertNil(fallbackHint.focused, "Frontmost CG fallback must not claim AX focus")
        } else {
            XCTFail("Expected .hint(.frontmostCG) when frontmost Chrome lacks AX focus")
        }

        // Front popup (350x200) or smaller normal window (500x400) ahead of main -> never skips to lower main.
        let frontUnfocusedPopup = FrozenWindow(
            id: 8002, frame: CGRect(x: 200, y: 120, width: 350, height: 200), app: chromeApp,
            window: WindowInfo(title: "Popup", id: 8002, frame: CGRect(x: 200, y: 120, width: 350, height: 200)),
            focused: false
        )
        if case .hint(let popupCandidate, let source) = SurfaceClient.diagnoseActivationHint(
            for: chromeApp.pid, in: [frontUnfocusedPopup, mainUnfocused],
            frontmostPid: chromeApp.pid, surfaceKind: "browser"
        ) {
            XCTAssertEqual(source, .frontmostCG)
            XCTAssertEqual(popupCandidate.windowId, 8002, "Must select frontmost window and never skip past popup to lower window")
            XCTAssertNil(popupCandidate.focused)
        } else {
            XCTFail("Expected single frontmost candidate 8002")
        }

        // Distant small non-overlapping window ahead of main -> never skips to lower main.
        let distantSmallUnfocused = FrozenWindow(
            id: 7094, frame: CGRect(x: 1600, y: 600, width: 240, height: 100), app: chromeApp,
            window: WindowInfo(title: "PiP", id: 7094, frame: CGRect(x: 1600, y: 600, width: 240, height: 100)),
            focused: false
        )
        if case .hint(let distantCandidate, _) = SurfaceClient.diagnoseActivationHint(
            for: chromeApp.pid, in: [distantSmallUnfocused, mainUnfocused],
            frontmostPid: chromeApp.pid, surfaceKind: "browser"
        ) {
            XCTAssertEqual(distantCandidate.windowId, 7094, "Non-overlapping small window must not be skipped")
        } else {
            XCTFail("Expected single frontmost candidate 7094")
        }

        // Conflicting AX focus on another app -> must decline even if frontmostPid matches Chrome.
        let otherApp = AppInfo(name: "Terminal", bundleId: "com.apple.Terminal", pid: 99991)
        let otherFocused = FrozenWindow(
            id: 9001, frame: CGRect(x: 20, y: 40, width: 800, height: 600), app: otherApp,
            window: WindowInfo(title: "Terminal", id: 9001, frame: CGRect(x: 20, y: 40, width: 800, height: 600)),
            focused: true
        )
        XCTAssertEqual(
            SurfaceClient.diagnoseActivationHint(
                for: chromeApp.pid, in: [otherFocused, mainUnfocused],
                frontmostPid: chromeApp.pid, surfaceKind: "browser"
            ),
            .conflictingAXFocus
        )

        // Non-browser surfaceKind must NOT use frontmost-CG fallback.
        XCTAssertEqual(
            SurfaceClient.diagnoseActivationHint(
                for: chromeApp.pid, in: [mainUnfocused],
                frontmostPid: chromeApp.pid, surfaceKind: "web-panel"
            ),
            .noFocusedWindow
        )
        XCTAssertEqual(
            SurfaceClient.diagnoseActivationHint(
                for: chromeApp.pid, in: [mainUnfocused],
                frontmostPid: chromeApp.pid, surfaceKind: nil
            ),
            .noFocusedWindow
        )

        // Fixed allowlisted decline codes collapse arbitrary/URL/secret strings to .other.
        XCTAssertEqual(ControlDeclineCode(bridgeReason: "window-not-focused"), .windowNotFocused)
        XCTAssertEqual(ControlDeclineCode(bridgeReason: "incognito-window"), .incognitoWindow)
        XCTAssertEqual(ControlDeclineCode(bridgeReason: "permission_denied"), .permissionDenied)
        XCTAssertEqual(ControlDeclineCode(bridgeReason: "https://github.com/secret/repo"), .other)
        XCTAssertEqual(ControlDeclineCode(bridgeReason: "arbitrary\nreason"), .other)
        XCTAssertEqual(ControlDeclineCode(bridgeReason: nil), .other)
    }

    func testSurfaceControlRejectsNonLoopbackAndEmptyFields() {
        let valid = SurfaceControl(
            sessionId: "sess-1",
            activateUrl: "http://127.0.0.1:49100/capture/activate",
            deactivateUrl: "http://127.0.0.1:49100/capture/deactivate",
            token: "bearer-1",
            surfaceKind: "browser"
        )
        XCTAssertNotNil(valid.validated)

        let badRemote = SurfaceControl(
            sessionId: "sess-1",
            activateUrl: "https://evil.example/capture/activate",
            deactivateUrl: "http://127.0.0.1:49100/capture/deactivate",
            token: "bearer-1"
        )
        XCTAssertNil(badRemote.validated)

        let badQuery = SurfaceControl(
            sessionId: "sess-1",
            activateUrl: "http://127.0.0.1:49100/capture/activate?x=1",
            deactivateUrl: "http://127.0.0.1:49100/capture/deactivate",
            token: "bearer-1"
        )
        XCTAssertNil(badQuery.validated)

        let badToken = SurfaceControl(
            sessionId: "sess-1",
            activateUrl: "http://127.0.0.1:49100/capture/activate",
            deactivateUrl: "http://127.0.0.1:49100/capture/deactivate",
            token: "   "
        )
        XCTAssertNil(badToken.validated)
    }

    /// Runs a live on-demand capture round-trip from Swift `SurfaceClient` (`beginCapture` -> 2 live hits ->
    /// `endCapture`, using production timeouts) to the real built Node `apps/chrome/dist/companion/host.mjs`.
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

        let readFD = stdoutPipe.fileHandleForReading.fileDescriptor
        let writeFD = stdinPipe.fileHandleForWriting.fileDescriptor

        // Read initial "ready" native frame from companion stdout.
        let readyRaw = try CompanionNativeFrameIO.readRawFrame(from: readFD)
        let ready = try JSONDecoder().decode(CompanionNativeFrameIO.ReadyFrame.self, from: readyRaw)
        XCTAssertEqual(ready.type, "ready")
        XCTAssertNil(ready.token, "Bearer token must never be sent to extension")
        XCTAssertFalse(
            String(decoding: readyRaw, as: UTF8.self).contains("\"token\""),
            "Bearer token field must never appear in ready frame"
        )

        let registry = SurfaceRegistry(directory: surfacesDir)
        // While idle, companion advertises control endpoint ONLY and ZERO active surfaces!
        XCTAssertTrue(registry.surfaces(for: fakeChromePid).isEmpty, "Idle companion must publish zero surfaces")
        XCTAssertNotNil(registry.control(for: fakeChromePid), "Idle companion must publish local control endpoint")

        // Responder handles on-demand activation, 2 live hits (pre/post reflow), and deactivation.
        let responder = CompanionNativeFrameIO.respond {
            try CompanionNativeFrameIO.serveOnDemandCaptureAndTwoReflowHits(readFD: readFD, writeFD: writeFD)
        }

        // Production timeout budget (0.15 s hit-test, 0.4 s activation).
        let client = SurfaceClient(registry: registry, timeout: SurfaceClient.defaultTimeout)
        let app = AppInfo(name: "Google Chrome", bundleId: "com.google.Chrome", pid: fakeChromePid)
        let window = WindowInfo(title: "Pricing", id: 7001, frame: CGRect(x: 100, y: 40, width: 1000, height: 788))
        let unfocusedWindow = FrozenWindow(id: window.id, frame: window.frame, app: app, window: window, focused: false)

        // Unfocused frontmost Chrome window without frontmostPid must decline to AX without activating Chrome.
        let unfocusedMap = await client.beginCapture(for: [unfocusedWindow])
        XCTAssertTrue(unfocusedMap[fakeChromePid]?.isEmpty ?? true, "Unfocused Chrome window must not activate")
        XCTAssertTrue(registry.surfaces(for: fakeChromePid).isEmpty)
        let unfocusedDiag = await client.lastCaptureDiagnostic
        XCTAssertEqual(unfocusedDiag, "skip_no_focus")

        // Focused frontmost Chrome window activates cleanly even when a small unfocused transient
        // auxiliary child (e.g. Chrome link-hover status bubble) precedes it in CGWindowList order,
        // forwarding ONLY the single focused window hint (7001) and never the lower hidden window (7002).
        let statusBubble = FrozenWindow(
            id: 7099, frame: CGRect(x: 100, y: 806, width: 260, height: 22), app: app,
            window: WindowInfo(title: nil, id: 7099, frame: CGRect(x: 100, y: 806, width: 260, height: 22)),
            focused: false
        )
        let frozenWindow = FrozenWindow(id: window.id, frame: window.frame, app: app, window: window, focused: true)
        let lowerWindow = FrozenWindow(id: 7002, frame: window.frame, app: app, window: WindowInfo(title: "Hidden", id: 7002, frame: window.frame), focused: false)
        let activatedMap = await client.beginCapture(for: [statusBubble, frozenWindow, lowerWindow])
        let activatedSurfaces = try XCTUnwrap(activatedMap[fakeChromePid])
        XCTAssertEqual(activatedSurfaces.count, 1)
        let activated = try XCTUnwrap(activatedSurfaces.first)
        XCTAssertEqual(activated.windowId, 7001, "Window hint ID must bind without JXA")
        let activatedDiag = await client.lastCaptureDiagnostic
        XCTAssertEqual(activatedDiag, "ax_focused:ok")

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
        XCTAssertEqual(target2.dom?.selector, "#buy-plan")
        XCTAssertEqual(target2.webAnchor?.fx, 0.25)
        XCTAssertEqual(target2.webAnchor?.fy, 0.75)
        XCTAssertEqual(target2.frame, CGRect(x: 320, y: 418, width: 320, height: 60))

        // Native capture dismissal path (Esc / cancel / selection -> endCapture).
        await client.endCapture()
        try await responder.value
        XCTAssertTrue(registry.surfaces(for: fakeChromePid).isEmpty, "endCapture must revert manifest to idle")
        XCTAssertNotNil(registry.control(for: fakeChromePid), "Control endpoint must stay ready for next ⌥⌘A")
        let afterEnd = await client.hitTest(at: CGPoint(x: 190, y: 208), app: app, window: window)
        XCTAssertNil(afterEnd, "Post-dismissal hit-test must return nil")

        // Close stdin -> companion deletes manifest completely.
        try stdinPipe.fileHandleForWriting.close()
        proc.waitUntilExit()
        XCTAssertTrue(registry.surfaces(for: fakeChromePid).isEmpty)
        XCTAssertNil(registry.control(for: fakeChromePid))
    }

    /// Regression test for the live defect: when AX returns no usable focused window/frame
    /// (or AX-to-CG frame match fails) while Chrome is frontmost, `beginCapture(for: FrozenElements)`
    /// reaches the real Node companion with the single frontmost usable CG window (`focused == nil`),
    /// skips small overlapping transient bubbles, resolves an individual element via `resolveTarget`
    /// (not the whole page), and preserves all focus/privacy guards.
    func testFrontmostChromeWithoutAXFocusActivatesCompanionAndResolvesIndividualElement() async throws {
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
            .appendingPathComponent("annotator-frontmost-fallback-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: surfacesDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: surfacesDir) }

        let fakeChromePid: Int32 = 49124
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

        let readFD = stdoutPipe.fileHandleForReading.fileDescriptor
        let writeFD = stdinPipe.fileHandleForWriting.fileDescriptor
        _ = try CompanionNativeFrameIO.readRawFrame(from: readFD)

        let registry = SurfaceRegistry(directory: surfacesDir)
        let client = SurfaceClient(registry: registry, timeout: SurfaceClient.defaultTimeout)
        let app = AppInfo(name: "Google Chrome", bundleId: "com.google.Chrome", pid: fakeChromePid)
        let mainWinInfo = WindowInfo(title: "PR #13", id: 7001, frame: CGRect(x: 100, y: 40, width: 1000, height: 788))
        let statusBubble = FrozenWindow(
            id: 7099, frame: CGRect(x: 100, y: 806, width: 300, height: 22), app: app,
            window: WindowInfo(title: nil, id: 7099, frame: CGRect(x: 100, y: 806, width: 300, height: 22)),
            focused: false
        )
        let unmappedChromeMain = FrozenWindow(
            id: mainWinInfo.id, frame: mainWinInfo.frame, app: app, window: mainWinInfo,
            target: nil, elements: [], menu: false, focused: false
        )
        let hiddenLower = FrozenWindow(
            id: 7002, frame: mainWinInfo.frame, app: app,
            window: WindowInfo(title: "Hidden", id: 7002, frame: mainWinInfo.frame),
            target: nil, elements: [], menu: false, focused: false
        )

        // Guard 1: Conflicting AX focus on another app -> must NOT activate Chrome even if frontmostPid == Chrome.
        let otherApp = AppInfo(name: "Finder", bundleId: "com.apple.finder", pid: 49900)
        let otherFocused = FrozenWindow(
            id: 9100, frame: CGRect(x: 20, y: 40, width: 700, height: 500), app: otherApp,
            window: WindowInfo(title: "Finder", id: 9100, frame: CGRect(x: 20, y: 40, width: 700, height: 500)),
            focused: true
        )
        let conflictFrozen = FrozenElements(
            windows: [otherFocused, unmappedChromeMain], frontmostPid: fakeChromePid, focusOutcome: .mapped
        )
        let conflictMap = await client.beginCapture(for: conflictFrozen)
        XCTAssertTrue(conflictMap[fakeChromePid]?.isEmpty ?? true)
        let conflictDiag = await client.lastCaptureDiagnostic
        XCTAssertEqual(conflictDiag, "skip_ax_conflict")

        // Guard 2: Another app is frontmost -> must NOT activate Chrome.
        let notFrontmostFrozen = FrozenElements(
            windows: [unmappedChromeMain], frontmostPid: otherApp.pid, focusOutcome: .noAXWindow
        )
        let notFrontmostMap = await client.beginCapture(for: notFrontmostFrozen)
        XCTAssertTrue(notFrontmostMap[fakeChromePid]?.isEmpty ?? true)
        let notFrontmostDiag = await client.lastCaptureDiagnostic
        XCTAssertEqual(notFrontmostDiag, "skip_no_focus")

        let responder = CompanionNativeFrameIO.respond {
            try CompanionNativeFrameIO.serveFrontmostFallbackSequence(readFD: readFD, writeFD: writeFD)
        }

        // Case 1: Frontmost Chrome with missing AX focus/frame (Mapped 0 windows) + leading 300x22 status bubble.
        let missingAXFrozen = FrozenElements(
            windows: [statusBubble, unmappedChromeMain, hiddenLower],
            frontmostPid: fakeChromePid,
            focusOutcome: .noAXWindow
        )
        let manifests = await client.beginCapture(for: missingAXFrozen)
        XCTAssertFalse(unmappedChromeMain.focused, "Fallback must never mark an unconfirmed window AX-focused")
        let fallbackDiag = await client.lastCaptureDiagnostic
        XCTAssertEqual(fallbackDiag, "frontmost_cg:ok")
        let chromeSurfaces = try XCTUnwrap(manifests[fakeChromePid])
        XCTAssertEqual(chromeSurfaces.count, 1)
        let surface = try XCTUnwrap(chromeSurfaces.first)
        XCTAssertEqual(surface.windowId, 7001)

        // Exact production Overlay.resolve route with frozenLookup == .live resolves individual button (180x36),
        // NOT the whole-page AXWebArea (1000x700)!
        let buttonPoint = CGPoint(x: 250, y: 226)
        let wholePageAXFallback = Target(
            mode: .element, app: app, window: mainWinInfo,
            frame: CGRect(x: 100, y: 128, width: 1000, height: 700),
            element: AXElementInfo(role: "AXWebArea"),
            webUrl: "https://github.test/nckrtl/annotator/pull/13",
            webArea: CGRect(x: 100, y: 128, width: 1000, height: 700),
            outerWebArea: CGRect(x: 100, y: 128, width: 1000, height: 700)
        )
        for lookup in [TargetLookup.hover, TargetLookup.click] {
            let resolved = await client.resolveTarget(
                at: buttonPoint, lookup: lookup, app: app, window: mainWinInfo,
                frozenLookup: .live, windowIsMenu: false, snapshot: manifests
            ) { wholePageAXFallback }
            XCTAssertFalse(resolved.allowDevToolsInspect)
            XCTAssertEqual(resolved.target.mode, .element)
            XCTAssertEqual(resolved.target.frame, CGRect(x: 160, y: 208, width: 180, height: 36))
            XCTAssertLessThan(resolved.target.frame.width, wholePageAXFallback.frame.width)
            XCTAssertLessThan(resolved.target.frame.height, wholePageAXFallback.frame.height)
            XCTAssertEqual(resolved.target.dom?.selector, "#approve-review-btn")
            XCTAssertEqual(resolved.target.webAnchor?.selector, "#approve-review-btn")
            XCTAssertEqual(resolved.target.webUrl, "https://github.test/nckrtl/annotator/pull/13")
            XCTAssertEqual(resolved.target.surface?.surfaceKind, "browser")
        }

        await client.endCapture()
        XCTAssertTrue(registry.surfaces(for: fakeChromePid).isEmpty)

        // Case 2: AX/CG frame mismatch where Chrome itself declines (e.g. Incognito/unfocused) ->
        // manifest stays idle and resolveTarget falls back cleanly to AX.
        let mismatchDeclinedFrozen = FrozenElements(
            windows: [unmappedChromeMain], frontmostPid: fakeChromePid, focusOutcome: .axCGMismatch
        )
        let declinedManifests = await client.beginCapture(for: mismatchDeclinedFrozen)
        XCTAssertTrue(declinedManifests[fakeChromePid]?.isEmpty ?? true)
        let declinedDiag = await client.lastCaptureDiagnostic
        XCTAssertEqual(declinedDiag, "frontmost_cg:declined_window_not_focused")
        let axFallbackResult = await client.resolveTarget(
            at: buttonPoint, lookup: .hover, app: app, window: mainWinInfo,
            frozenLookup: .live, windowIsMenu: false, snapshot: declinedManifests
        ) { wholePageAXFallback }
        XCTAssertNil(axFallbackResult.target.surface)
        XCTAssertEqual(axFallbackResult.target.frame, wholePageAXFallback.frame)

        try await responder.value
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
