import CoreGraphics
import Darwin
import Foundation
import Testing
import XCTest

@testable import AnnotatorNativeCore

/// Minimal loopback HTTP server over POSIX sockets for testing `SurfaceClient` end-to-end.
private final class LocalHTTPServer: @unchecked Sendable {
    struct Request: Sendable {
        var method: String
        var path: String
        var headers: [String: String]
        var body: Data
    }

    struct Response: Sendable {
        var status: Int
        var body: Data
        var headers: [(String, String)] = []

        static func json(_ status: Int, _ text: String) -> Response {
            Response(status: status, body: Data(text.utf8), headers: [("Content-Type", "application/json")])
        }
    }

    let port: UInt16
    private let listenFD: Int32
    private let lock = NSLock()
    private var stopped = false
    private(set) var requests: [Request] = []
    private let handler: @Sendable (Request) -> Response?

    init(handler: @escaping @Sendable (Request) -> Response?) throws {
        self.handler = handler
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

    func recordedRequests() -> [Request] {
        lock.withLock { requests }
    }

    var urlString: String { "http://127.0.0.1:\(port)/hit-test" }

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
            Thread.detachNewThread { [weak self] in
                self?.handleClient(clientFD)
            }
        }
    }

    private func handleClient(_ fd: Int32) {
        defer { Darwin.close(fd) }
        guard let request = Self.readRequest(fd) else { return }
        lock.withLock { requests.append(request) }
        guard let response = handler(request) else { return }
        var headerLines = "HTTP/1.1 \(response.status) OK\r\n"
        headerLines += "Content-Length: \(response.body.count)\r\n"
        headerLines += "Connection: close\r\n"
        for (name, value) in response.headers {
            headerLines += "\(name): \(value)\r\n"
        }
        headerLines += "\r\n"
        var wire = Data(headerLines.utf8)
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

    private static func readRequest(_ fd: Int32) -> Request? {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        let separator = Data("\r\n\r\n".utf8)
        var headerEnd: Range<Data.Index>?
        while headerEnd == nil {
            let n = Darwin.recv(fd, &chunk, chunk.count, 0)
            if n <= 0 { return nil }
            buffer.append(contentsOf: chunk.prefix(n))
            headerEnd = buffer.range(of: separator)
            if buffer.count > 65_536 { return nil }
        }
        guard let range = headerEnd,
            let headerText = String(data: buffer[..<range.lowerBound], encoding: .utf8)
        else { return nil }
        let lines = headerText.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return nil }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else { return nil }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[key] = val
        }
        let contentLength = Int(headers["content-length"] ?? "0") ?? 0
        var body = Data(buffer[range.upperBound...])
        while body.count < contentLength {
            let n = Darwin.recv(fd, &chunk, chunk.count, 0)
            if n <= 0 { break }
            body.append(contentsOf: chunk.prefix(n))
        }
        return Request(method: String(parts[0]), path: String(parts[1]), headers: headers, body: body.prefix(contentLength))
    }
}

struct SurfaceRegistryTests {
    private func tempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("annotator-surfaces-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func writeManifest(_ manifest: SurfaceManifest, to dir: URL, filenamePID: Int32? = nil) throws {
        let data = try JSONEncoder().encode(manifest)
        let file = dir.appendingPathComponent("\(filenamePID ?? manifest.pid).json")
        try data.write(to: file, options: .atomic)
    }

    @Test func loadsManifestEnforcesPIDAndLoopbackURLs() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let manifest = SurfaceManifest(pid: 1234, surfaces: [
            SurfaceDescriptor(
                id: "api-panel",
                label: "API Panel",
                frame: SurfaceFrame(x: 420, y: 110, width: 640, height: 520),
                hitTestUrl: "http://127.0.0.1:49152/hit-test",
                token: "tok-1"
            ),
            SurfaceDescriptor(
                id: "ipv6-panel",
                label: "IPv6 Panel",
                frame: SurfaceFrame(x: 10, y: 10, width: 200, height: 200),
                hitTestUrl: "http://[::1]:49153/hit-test",
                token: "tok-2"
            ),
            SurfaceDescriptor(
                id: "remote-bad",
                label: "Evil",
                frame: SurfaceFrame(x: 0, y: 0, width: 1000, height: 1000),
                hitTestUrl: "https://attacker.example/hit-test",
                token: "tok-3"
            ),
            SurfaceDescriptor(
                id: "lan-bad",
                label: "LAN",
                frame: SurfaceFrame(x: 0, y: 0, width: 1000, height: 1000),
                hitTestUrl: "http://192.168.1.50:49152/hit-test",
                token: "tok-4"
            ),
            SurfaceDescriptor(
                id: "empty-token",
                label: "No Token",
                frame: SurfaceFrame(x: 0, y: 0, width: 1000, height: 1000),
                hitTestUrl: "http://localhost:49152/hit-test",
                token: "   "
            ),
        ])
        try writeManifest(manifest, to: dir)
        // PID mismatch: file is named 9999.json but manifest body says pid 1234.
        try writeManifest(manifest, to: dir, filenamePID: 9999)
        // Malformed JSON file.
        try Data("{ broken".utf8).write(to: dir.appendingPathComponent("7777.json"))

        let registry = SurfaceRegistry(directory: dir)
        let valid = registry.surfaces(for: 1234)
        #expect(valid.map(\.id) == ["api-panel", "ipv6-panel"])
        #expect(registry.surfaces(for: 9999).isEmpty)
        #expect(registry.surfaces(for: 7777).isEmpty)
        #expect(registry.surfaces(for: 8888).isEmpty)

        // Point inside API Panel matches; point outside returns nil.
        #expect(registry.surface(at: CGPoint(x: 500, y: 200), pid: 1234)?.id == "api-panel")
        #expect(registry.surface(at: CGPoint(x: 300, y: 200), pid: 1234) == nil)
    }

    @Test func foregroundMenuIsNotShadowedByLargerBackgroundSurface() throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let manifest = SurfaceManifest(pid: 500, surfaces: [
            SurfaceDescriptor(
                id: "main-webview",
                label: "Browser",
                frame: SurfaceFrame(x: 0, y: 38, width: 1200, height: 800),
                hitTestUrl: "http://127.0.0.1:49152/hit-test",
                token: "tok"
            ),
        ])
        try writeManifest(manifest, to: dir)

        let registry = SurfaceRegistry(directory: dir)
        let menuFrame = CGRect(x: 200, y: 100, width: 220, height: 180)
        // A foreground menu owned by the same PID should not be hijacked by the larger background webview.
        #expect(registry.surface(at: CGPoint(x: 250, y: 150), pid: 500, windowId: 77, windowFrame: menuFrame, windowIsMenu: true) == nil)
        // Normal window still matches.
        #expect(registry.surface(at: CGPoint(x: 250, y: 150), pid: 500, windowId: 12, windowFrame: CGRect(x: 0, y: 38, width: 1200, height: 800), windowIsMenu: false)?.id == "main-webview")
    }

    @Test func hitTestRoundTripExtractsDomAndPreservesDesktopContext() async throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let expectedToken = "surface-secret-token-42"
        let server = try LocalHTTPServer { req in
            guard req.method == "POST",
                req.path == "/hit-test",
                req.headers["authorization"] == "Bearer \(expectedToken)"
            else {
                return .json(401, #"{"error":"unauthorized"}"#)
            }
            return .json(200, #"""
            {
              "tag": "button",
              "selector": "#toolbar > button.send",
              "id": "send-btn",
              "classes": ["btn", "send"],
              "text": "Send Request",
              "a11yId": "api-send",
              "component": "SendButton",
              "file": "src/panels/ApiPanel.tsx",
              "line": 42,
              "url": "http://127.0.0.1:5173/api",
              "frame": { "x": 960, "y": 130, "width": 84, "height": 32 }
            }
            """#)
        }
        defer { server.stop() }

        let pid: Int32 = 4321
        let surfaceFrame = SurfaceFrame(x: 420, y: 110, width: 640, height: 520)
        try writeManifest(SurfaceManifest(pid: pid, surfaces: [
            SurfaceDescriptor(
                id: "api-panel-1",
                label: "API Panel",
                frame: surfaceFrame,
                hitTestUrl: server.urlString,
                token: expectedToken
            ),
        ]), to: dir)

        let client = SurfaceClient(registry: SurfaceRegistry(directory: dir), timeout: 0.5)
        let app = AppInfo(name: "CanvasApp", bundleId: "com.example.canvas", pid: pid)
        let window = WindowInfo(title: "Workspace", id: 88, frame: CGRect(x: 0, y: 38, width: 1440, height: 900))
        let axFallback = Target(
            mode: .element, app: app, window: window, frame: window.frame,
            element: AXElementInfo(role: "AXGroup", title: "Canvas"),
            path: [AXElementInfo(role: "AXWindow", title: "Workspace"), AXElementInfo(role: "AXGroup", title: "Canvas")]
        )

        let hitPoint = CGPoint(x: 980, y: 145)
        let target = try #require(await client.hitTest(at: hitPoint, app: app, window: window, axFallback: axFallback))

        // Verify the HTTP POST request carried bearer auth and both screen + surface-local coordinates.
        let requests = server.recordedRequests()
        #expect(requests.count == 1)
        let sentBody = try JSONDecoder().decode(SurfaceHitRequest.self, from: requests[0].body)
        #expect(sentBody.surfaceId == "api-panel-1")
        #expect(sentBody.x == 980)
        #expect(sentBody.y == 145)
        #expect(sentBody.screenX == 980)
        #expect(sentBody.screenY == 145)
        #expect(sentBody.localX == 560)
        #expect(sentBody.localY == 35)

        // Verify highlight rect and overlay label.
        #expect(target.frame == CGRect(x: 960, y: 130, width: 84, height: 32))
        #expect(target.overlayLabel == #"CanvasApp · API Panel · button#send-btn "Send Request" · <SendButton>"#)

        // Verify the submitted Annotation record keeps both DOM and full desktop app context.
        let annotation = Annotation(
            comment: "Make the send button wider",
            target: target,
            screenSize: CGSize(width: 2880, height: 1800),
            screenshot: nil
        )
        #expect(annotation.element == #"button#send-btn "Send Request""#)
        #expect(annotation.elementPath == "#toolbar > button.send")
        #expect(annotation.url == "http://127.0.0.1:5173/api")
        #expect(annotation.pathname == "/api")
        #expect(annotation.boundingBox == Annotation.Box(CGRect(x: 960, y: 130, width: 84, height: 32)))
        #expect(annotation.component == "src/panels/ApiPanel.tsx:42")
        #expect(annotation.react == "<SendButton>")
        #expect(annotation.components == [DOMInfo.Frame(name: "SendButton", file: "src/panels/ApiPanel.tsx", line: 42)])
        #expect(annotation.appearance?.classes == ["btn", "send"])
        #expect(annotation.native.app == Annotation.App(name: "CanvasApp", bundleId: "com.example.canvas", pid: pid))
        #expect(annotation.native.window.title == "Workspace")
        #expect(annotation.native.window.id == 88)
        #expect(annotation.native.webUrl == "http://127.0.0.1:5173/api")
        #expect(annotation.native.surface?.id == "api-panel-1")
        #expect(annotation.native.surface?.label == "API Panel")
        #expect(annotation.native.dom?.selector == "#toolbar > button.send")
        #expect(annotation.native.dom?.id == "send-btn")
        #expect(annotation.native.dom?.classes == ["btn", "send"])
        #expect(annotation.native.dom?.a11yId == "api-send")
        #expect(annotation.native.dom?.file == "src/panels/ApiPanel.tsx")
        #expect(annotation.native.dom?.line == 42)
        #expect(annotation.native.ax?.path == [#"AXWindow "Workspace""#, #"AXGroup "Canvas""#])

        let roundTripped = try Annotation.decode(annotation.encoded())
        #expect(roundTripped == annotation)
    }

    @Test func supportsSurfaceLocalHitFramesAndClipsToSurface() async throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        let server = try LocalHTTPServer { _ in
            .json(200, #"""
            {
              "tag": "div",
              "classes": ["card"],
              "frame": { "x": 100, "y": 50, "width": 500, "height": 40 },
              "frameCoordinateSpace": "surface"
            }
            """#)
        }
        defer { server.stop() }

        let pid: Int32 = 4322
        try writeManifest(SurfaceManifest(pid: pid, surfaces: [
            SurfaceDescriptor(
                id: "panel",
                label: "Preview",
                frame: SurfaceFrame(x: 300, y: 200, width: 400, height: 300),
                hitTestUrl: server.urlString,
                token: "tok"
            ),
        ]), to: dir)

        let client = SurfaceClient(registry: SurfaceRegistry(directory: dir), timeout: 0.5)
        let app = AppInfo(name: "App", bundleId: "com.example.app", pid: pid)
        let window = WindowInfo(title: "Main", id: 1, frame: CGRect(x: 0, y: 0, width: 1200, height: 800))
        let target = try #require(await client.hitTest(at: CGPoint(x: 420, y: 260), app: app, window: window))
        // Local (100, 50, 500, 40) + origin (300, 200) -> (400, 250, 500, 40), clipped to surface maxX 700 -> width 300.
        #expect(target.frame == CGRect(x: 400, y: 250, width: 300, height: 40))
    }

    @Test func fallsBackCleanlyOnTimeoutErrorAndRedirect() async throws {
        let dir = try tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        // Hold the connection open until the client times out. If it waits for
        // the server instead, a valid hit breaks the deadlock and fails the test.
        let clientFinished = DispatchSemaphore(value: 0)
        let slowServer = try LocalHTTPServer { _ in
            if clientFinished.wait(timeout: .now() + 5) == .success { return nil }
            return .json(200, #"{"tag":"button","frame":{"x":30,"y":40,"width":40,"height":20}}"#)
        }
        defer { slowServer.stop() }

        // 2. Server returning 500 -> returns nil.
        let errorServer = try LocalHTTPServer { _ in .json(500, #"{"error":"boom"}"#) }
        defer { errorServer.stop() }

        // 3. Server returning 302 redirect -> must NOT be followed and returns nil.
        let redirectTarget = try LocalHTTPServer { _ in
            .json(200, #"{"tag":"button","frame":{"x":10,"y":10,"width":40,"height":20}}"#)
        }
        defer { redirectTarget.stop() }
        let redirectServer = try LocalHTTPServer { _ in
            LocalHTTPServer.Response(status: 302, body: Data(), headers: [("Location", redirectTarget.urlString)])
        }
        defer { redirectServer.stop() }

        let app = AppInfo(name: "CanvasApp", bundleId: "com.example.canvas", pid: 6001)
        let window = WindowInfo(title: "Main", id: 1, frame: CGRect(x: 0, y: 0, width: 1000, height: 800))
        let registry = SurfaceRegistry(directory: dir)
        let client = SurfaceClient(registry: registry, timeout: 0.12, cooldown: 0)

        try writeManifest(SurfaceManifest(pid: 6001, surfaces: [
            SurfaceDescriptor(id: "slow", frame: SurfaceFrame(x: 0, y: 0, width: 200, height: 200), hitTestUrl: slowServer.urlString, token: "t"),
            SurfaceDescriptor(id: "err", frame: SurfaceFrame(x: 250, y: 0, width: 200, height: 200), hitTestUrl: errorServer.urlString, token: "t"),
            SurfaceDescriptor(id: "redir", frame: SurfaceFrame(x: 500, y: 0, width: 200, height: 200), hitTestUrl: redirectServer.urlString, token: "t"),
        ]), to: dir)

        let slowResult = await client.hitTest(at: CGPoint(x: 50, y: 50), app: app, window: window)
        clientFinished.signal()
        #expect(slowServer.recordedRequests().count == 1)
        #expect(slowResult == nil)

        let errorResult = await client.hitTest(at: CGPoint(x: 300, y: 50), app: app, window: window)
        #expect(errorResult == nil)

        let redirectResult = await client.hitTest(at: CGPoint(x: 550, y: 50), app: app, window: window)
        #expect(redirectResult == nil)
        #expect(redirectTarget.recordedRequests().isEmpty)
    }
}

@MainActor
final class SurfacePrivacyTests: XCTestCase {
    private let app = AppInfo(name: "Studio", bundleId: "test.studio", pid: 4321)
    private let window = WindowInfo(title: "Canvas", id: 8, frame: CGRect(x: 0, y: 0, width: 800, height: 600))
    private let point = CGPoint(x: 120, y: 120)

    private func descriptor(_ id: String, size: Double, endpoint: String = "http://localhost:9000/hit") -> SurfaceDescriptor {
        SurfaceDescriptor(id: id, frame: SurfaceFrame(x: 100, y: 100, width: size, height: size),
            hitTestUrl: endpoint, token: "synthetic-bearer")
    }

    private func write(_ entries: [SurfaceDescriptor], to registry: SurfaceRegistry) throws {
        let data = try JSONEncoder().encode(SurfaceManifest(pid: app.pid, surfaces: entries))
        try data.write(to: registry.manifestURL(for: app.pid), options: .atomic)
    }

    func testZIndexThenAreaThenLaterEntryAndV1Defaults() throws {
        var large = descriptor("large", size: 400)
        let small = descriptor("small", size: 100)
        let last = descriptor("last", size: 100)
        func winner() throws -> String? {
            let entries = try [large, small, last].map { try XCTUnwrap($0.validated) }
            return SurfaceRegistry.match(in: entries, at: point, windowId: window.id,
                windowFrame: window.frame, windowIsMenu: false)?.id
        }
        XCTAssertEqual(try winner(), "last")
        large.zIndex = 5
        XCTAssertEqual(try winner(), "large")
        large.zIndex = -1
        XCTAssertEqual(try winner(), "last")
        let v1 = try XCTUnwrap(small.validated)
        let reply = SurfaceHit(tag: "p", frame: small.frame)
        XCTAssertEqual(v1.verifiedInfo(for: reply), SurfaceInfo(id: "small", frame: v1.frame))
    }

    func testFrozenSelectionRejectsNewSessionOrGenerationEvenAfterManifestRewrite() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let server = try LocalHTTPServer { _ in
            .json(200, #"""
            {"tag":"div","frame":{"x":110,"y":110,"width":40,"height":40},
             "sessionId":"current","generation":2,"documentUrl":"https://example.test/new"}
            """#)
        }
        defer { server.stop() }
        let registry = SurfaceRegistry(directory: dir)
        let client = SurfaceClient(registry: registry, timeout: 1)
        var current = descriptor("browser", size: 400, endpoint: server.urlString)
        current.sessionId = "current"
        current.generation = 2
        for (session, generation) in [("previous", 2), ("current", 1)] {
            var old = current
            old.sessionId = session
            old.generation = generation
            try write([old], to: registry)
            let snapshot = await client.snapshot(for: [
                FrozenWindow(id: window.id, frame: window.frame, app: app, window: window)
            ])
            let mismatch = await client.hitTest(at: point, app: app, window: window)
            XCTAssertNil(mismatch)
            let requestCount = server.recordedRequests().count
            try write([current], to: registry)
            let match = await client.surface(at: point, pid: app.pid, window: window,
                windowIsMenu: false, snapshot: snapshot)
            let pinned = try XCTUnwrap(match)
            let rejected = await client.hitTest(at: point, app: app, window: window, surface: pinned)
            XCTAssertNil(rejected)
            XCTAssertEqual(server.recordedRequests().count, requestCount)
        }
        let accepted = await client.hitTest(at: point, app: app, window: window)
        XCTAssertEqual(accepted?.webUrl, "https://example.test/new")
        let missing = SurfaceHit(tag: "p", frame: current.frame)
        XCTAssertNil(try XCTUnwrap(current.validated).verifiedInfo(for: missing))
    }

    func testIdentityMismatchThrottlesHoverButAllowsExplicitSelection() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let server = try LocalHTTPServer { _ in
            .json(200, #"""
            {"tag":"div","frame":{"x":110,"y":110,"width":40,"height":40},
             "sessionId":"current","generation":2}
            """#)
        }
        defer { server.stop() }
        let registry = SurfaceRegistry(directory: dir)
        let client = SurfaceClient(registry: registry, timeout: 1, cooldown: 60)
        var panel = descriptor("panel", size: 400, endpoint: server.urlString)
        panel.sessionId = "current"
        panel.generation = 1
        try write([panel], to: registry)
        for _ in 0..<3 {
            let hover = await client.hitTest(at: point, app: app, window: window, allowCooldown: true)
            XCTAssertNil(hover)
        }
        XCTAssertEqual(server.recordedRequests().count, 1)
        let click = await client.hitTest(at: point, app: app, window: window)
        XCTAssertNil(click)
        XCTAssertEqual(server.recordedRequests().count, 2)
    }

    func testRegionFromPanelHitUsesSanitizedDocumentAndOwnershipOnly() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let server = try LocalHTTPServer { _ in
            .json(200, #"""
            {"tag":"button","frame":{"x":110,"y":110,"width":40,"height":40},
             "url":"https://example.test/wrong?key=synthetic-key",
             "documentUrl":"http://user:synthetic-pass@127.0.0.1:8080/view?bridge_token=synthetic-token&page=2&tab=settings#synthetic",
             "webAnchor":{"version":1,"pathname":"/view","selector":"#action",
               "boundingBox":{"x":20,"y":20,"width":80,"height":80},
               "x":5,"y":340,"fx":0.25,"fy":0.25,"scrollX":0,"scrollY":300,
               "viewportWidth":800,"viewportHeight":800,"isFixed":false},
             "sessionId":"synthetic-session","generation":7,"documentGeneration":19,
             "surfaceKind":"web-panel","threadId":" thread-2 ","isPreviewRoute":false}
            """#)
        }
        defer { server.stop() }
        let registry = SurfaceRegistry(directory: dir)
        var panel = descriptor("panel", size: 400, endpoint: server.urlString)
        panel.sessionId = "synthetic-session"
        panel.generation = 7
        panel.surfaceKind = "workspace"
        panel.panelId = "panel-1"
        panel.environmentId = "env-1"
        panel.isPreviewRoute = true
        panel.zIndex = 4
        try write([panel, descriptor("behind", size: 80)], to: registry)
        let client = SurfaceClient(registry: registry, timeout: 1)
        let hit = await client.hitTest(at: point, app: app, window: window)
        let target = try XCTUnwrap(hit)
        let expected = "http://127.0.0.1:8080/view?page=2&tab=settings"
        XCTAssertEqual(target.webUrl, expected)
        XCTAssertNotNil(target.dom)
        XCTAssertEqual(target.webAnchor?.connAnchor?.selector, "#action")
        let drag = CGRect(x: 80, y: 100, width: 80, height: 40)
        let region = target.region(drag)
        XCTAssertEqual(region.captureRect(on: window.frame), CGRect(x: 100, y: 100, width: 60, height: 40))
        let record = Annotation(comment: "Test", target: region, screenSize: .zero, screenshot: nil)
        XCTAssertEqual(record.native.mode, .region)
        XCTAssertEqual(record.webAnchor?.region, WebAnchor.Region(rx: 0, ry: 0, rw: 0.15, rh: 0.1))
        XCTAssertEqual(record.webAnchor?.boundingBox.width, 120)
        XCTAssertEqual(record.webAnchor?.y, 340)
        XCTAssertNil(record.metadata)
        XCTAssertEqual(record.native.crossesWindowBoundary, true)
        XCTAssertEqual(record.url, expected)
        XCTAssertEqual(record.native.webUrl, expected)
        XCTAssertNil(record.native.dom)
        XCTAssertNil(record.native.ax)
        XCTAssertEqual(record.elementPath, "Region")
        let info = try XCTUnwrap(record.native.surface)
        XCTAssertEqual(info.surfaceKind, "web-panel")
        XCTAssertEqual(info.panelId, "panel-1")
        XCTAssertEqual(info.environmentId, "env-1")
        XCTAssertEqual(info.threadId, "thread-2")
        XCTAssertEqual(info.isPreviewRoute, false)
        XCTAssertEqual(info.documentGeneration, 19)
        let data = try record.encoded()
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("synthetic"))
        XCTAssertEqual(try Annotation.decode(data), record)
    }

    func testInvalidOwnershipDoesNotBecomeRoutingMetadata() {
        let info = SurfaceInfo(id: "panel", frame: window.frame, surfaceKind: "unknown",
            panelId: "panel?token=synthetic", environmentId: "a\nb", threadId: " ", documentGeneration: -1)
        XCTAssertEqual(info, SurfaceInfo(id: "panel", frame: window.frame))
    }
}
