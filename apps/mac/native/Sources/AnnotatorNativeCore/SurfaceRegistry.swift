import CoreGraphics
import Darwin
import Foundation

/// A rectangle in JSON (`{ "x", "y", "width", "height" }`), in global top-left screen points.
public struct SurfaceFrame: Codable, Sendable, Equatable {
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var cgRect: CGRect? {
        guard x.isFinite, y.isFinite, width.isFinite, height.isFinite else { return nil }
        let rect = CGRect(x: x, y: y, width: width, height: height)
        return Geometry.isUsable(rect) ? rect : nil
    }
}

/// One active offscreen webview surface advertised by a desktop app in `~/.annotator/surfaces/<pid>.json`.
public struct SurfaceDescriptor: Codable, Sendable, Equatable {
    public var id: String
    public var label: String?
    public var windowId: UInt32?
    public var frame: SurfaceFrame
    public var hitTestUrl: String
    public var token: String
    public var sessionId: String?
    public var generation: Int?
    public var surfaceKind: String?
    public var panelId: String?
    public var environmentId: String?
    public var threadId: String?
    public var isPreviewRoute: Bool?
    public var zIndex: Int?

    public init(
        id: String,
        label: String? = nil,
        windowId: UInt32? = nil,
        frame: SurfaceFrame,
        hitTestUrl: String,
        token: String
    ) {
        self.id = id
        self.label = label
        self.windowId = windowId
        self.frame = frame
        self.hitTestUrl = hitTestUrl
        self.token = token
    }

    /// Validated surface ready for hit testing, or nil when required fields or the loopback URL are invalid.
    public var validated: ValidatedSurface? {
        let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty, !trimmedToken.isEmpty,
            sessionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != true,
            (generation ?? 0) >= 0,
            let rect = frame.cgRect,
            let url = ServiceURL.loopbackHTTP(hitTestUrl)
        else { return nil }
        return ValidatedSurface(
            windowId: windowId,
            hitTestURL: url,
            token: trimmedToken,
            sessionId: sessionId,
            generation: generation,
            zIndex: zIndex ?? 0,
            info: SurfaceInfo(
                id: AXElementInfo.truncate(trimmedId, to: 120), label: label, frame: rect,
                surfaceKind: surfaceKind, panelId: panelId, environmentId: environmentId,
                threadId: threadId, isPreviewRoute: isPreviewRoute)
        )
    }
}

/// A validated entry from a process surface manifest.
public struct ValidatedSurface: Sendable, Equatable {
    public var windowId: UInt32?
    public var hitTestURL: URL
    public var token: String
    public var sessionId: String?
    public var generation: Int?
    public var zIndex: Int
    public var info: SurfaceInfo

    public var id: String { info.id }
    public var label: String? { info.label }
    public var frame: CGRect { info.frame }

    /// Cross-checks a `"browser"` surface's advertised viewport frame against Accessibility's
    /// exact outer `AXWebArea` when mapped. If they disagree (e.g. a side panel or docked DevTools
    /// shifted the viewport), decline the browser surface so Annotator falls back safely to AX.
    public func matchesBrowserViewport(_ axWebArea: CGRect?, tolerance: CGFloat = 6) -> Bool {
        guard info.surfaceKind == "browser", let axWebArea, Geometry.isUsable(axWebArea) else {
            return true
        }
        return abs(frame.minX - axWebArea.minX) <= tolerance
            && abs(frame.minY - axWebArea.minY) <= tolerance
            && abs(frame.width - axWebArea.width) <= tolerance
            && abs(frame.height - axWebArea.height) <= tolerance
    }

    /// Returns `self` when valid for `axWebArea`, or `nil` when a `"browser"` surface disagrees
    /// with Accessibility's exact outer `AXWebArea`. Non-browser surfaces stay unchanged.
    public func accepted(forBrowserViewport axWebArea: CGRect?, tolerance: CGFloat = 6) -> ValidatedSurface? {
        matchesBrowserViewport(axWebArea, tolerance: tolerance) ? self : nil
    }

    /// A v2 publisher must echo every identity field it advertised.
    func verifiedInfo(for hit: SurfaceHit) -> SurfaceInfo? {
        guard sessionId == nil || sessionId == hit.sessionId,
            generation == nil || generation == hit.generation
        else { return nil }
        return SurfaceInfo(
            id: id, label: label, frame: frame,
            surfaceKind: hit.surfaceKind ?? info.surfaceKind,
            panelId: hit.panelId ?? info.panelId,
            environmentId: hit.environmentId ?? info.environmentId,
            threadId: hit.threadId ?? info.threadId,
            isPreviewRoute: hit.isPreviewRoute ?? info.isPreviewRoute,
            documentGeneration: hit.documentGeneration)
    }
}

/// Optional local control endpoint advertised in `~/.annotator/surfaces/<pid>.json`
/// for on-demand capture activation and deactivation (e.g. Annotator Chrome Bridge).
public struct SurfaceControl: Codable, Sendable, Equatable {
    public var sessionId: String
    public var activateUrl: String
    public var deactivateUrl: String
    public var token: String
    public var surfaceKind: String?

    public init(
        sessionId: String,
        activateUrl: String,
        deactivateUrl: String,
        token: String,
        surfaceKind: String? = nil
    ) {
        self.sessionId = sessionId
        self.activateUrl = activateUrl
        self.deactivateUrl = deactivateUrl
        self.token = token
        self.surfaceKind = surfaceKind
    }

    public var validated: ValidatedSurfaceControl? {
        let trimmedSession = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSession.isEmpty,
            !trimmedToken.isEmpty,
            let activate = ServiceURL.loopbackHTTP(activateUrl),
            let deactivate = ServiceURL.loopbackHTTP(deactivateUrl)
        else { return nil }
        return ValidatedSurfaceControl(
            sessionId: trimmedSession,
            activateURL: activate,
            deactivateURL: deactivate,
            token: trimmedToken,
            surfaceKind: surfaceKind
        )
    }
}

/// Validated on-demand capture control endpoint for a process manifest.
public struct ValidatedSurfaceControl: Sendable, Equatable {
    public var sessionId: String
    public var activateURL: URL
    public var deactivateURL: URL
    public var token: String
    public var surfaceKind: String?

    public init(
        sessionId: String,
        activateURL: URL,
        deactivateURL: URL,
        token: String,
        surfaceKind: String? = nil
    ) {
        self.sessionId = sessionId
        self.activateURL = activateURL
        self.deactivateURL = deactivateURL
        self.token = token
        self.surfaceKind = surfaceKind
    }
}

/// Visible window hint sent during on-demand capture activation so a bridge can bind
/// strictly to the matching frontmost focused on-screen window.
public struct SurfaceWindowHint: Codable, Sendable, Equatable {
    public var windowId: UInt32
    public var frame: SurfaceFrame
    public var focused: Bool?

    public init(windowId: UInt32, frame: SurfaceFrame, focused: Bool? = nil) {
        self.windowId = windowId
        self.frame = frame
        self.focused = focused
    }
}

/// Request body sent to `POST <activateUrl>` when Annotator enters capture mode.
public struct SurfaceCaptureActivateRequest: Codable, Sendable, Equatable {
    public var captureId: String
    public var callerPid: Int32?
    public var windows: [SurfaceWindowHint]

    public init(captureId: String, callerPid: Int32? = nil, windows: [SurfaceWindowHint] = []) {
        self.captureId = captureId
        self.callerPid = callerPid
        self.windows = windows
    }
}

/// Request body sent to `POST <deactivateUrl>` when Annotator leaves capture mode.
public struct SurfaceCaptureDeactivateRequest: Codable, Sendable, Equatable {
    public var captureId: String

    public init(captureId: String) {
        self.captureId = captureId
    }
}

/// Per-process manifest at `~/.annotator/surfaces/<pid>.json`.
public struct SurfaceManifest: Codable, Sendable, Equatable {
    public var pid: Int32
    public var surfaces: [SurfaceDescriptor]
    public var control: SurfaceControl?

    public init(pid: Int32, surfaces: [SurfaceDescriptor], control: SurfaceControl? = nil) {
        self.pid = pid
        self.surfaces = surfaces
        self.control = control
    }
}

/// Request body sent to `POST <hitTestUrl>`. Includes global top-left screen points (`x`, `y`,
/// `screenX`, `screenY`) and surface-local points (`localX`, `localY`).
public struct SurfaceHitRequest: Codable, Sendable, Equatable {
    public var surfaceId: String
    public var x: Double
    public var y: Double
    public var screenX: Double
    public var screenY: Double
    public var localX: Double
    public var localY: Double

    public init(surfaceId: String, point: CGPoint, surfaceFrame: CGRect) {
        self.surfaceId = surfaceId
        self.x = point.x
        self.y = point.y
        self.screenX = point.x
        self.screenY = point.y
        self.localX = point.x - surfaceFrame.minX
        self.localY = point.y - surfaceFrame.minY
    }
}

// A malformed or future optional extension must not discard a valid v1/v2 hit.
private extension KeyedDecodingContainer {
    func decodeIfPresent(_ type: WebAnchor.Type, forKey key: Key) -> WebAnchor? {
        (try? decode(type, forKey: key))?.validated
    }
}

/// DOM element hit returned by a host app's `POST <hitTestUrl>` endpoint.
public struct SurfaceHit: Codable, Sendable, Equatable {
    public var tag: String
    public var selector: String?
    public var path: String?
    public var elementPath: String?
    public var id: String?
    public var classes: [String]?
    public var text: String?
    public var a11yId: String?
    public var html: String?
    public var component: String?
    public var file: String?
    public var line: Int?
    public var url: String?
    public var sessionId: String?
    public var generation: Int?
    public var surfaceKind: String?
    public var panelId: String?
    public var environmentId: String?
    public var threadId: String?
    public var isPreviewRoute: Bool?
    public var documentGeneration: Int?
    public var documentUrl: String?
    public var webAnchor: WebAnchor?
    public var frame: SurfaceFrame
    /// `"screen"` (default, global top-left points) or `"surface"` (relative to the surface origin).
    public var frameCoordinateSpace: String?

    public init(
        tag: String,
        selector: String? = nil,
        path: String? = nil,
        elementPath: String? = nil,
        id: String? = nil,
        classes: [String]? = nil,
        text: String? = nil,
        a11yId: String? = nil,
        html: String? = nil,
        component: String? = nil,
        file: String? = nil,
        line: Int? = nil,
        url: String? = nil,
        webAnchor: WebAnchor? = nil,
        frame: SurfaceFrame,
        frameCoordinateSpace: String? = nil
    ) {
        self.tag = tag
        self.selector = selector
        self.path = path
        self.elementPath = elementPath
        self.id = id
        self.classes = classes
        self.text = text
        self.a11yId = a11yId
        self.html = html
        self.component = component
        self.file = file
        self.line = line
        self.url = url
        self.webAnchor = webAnchor?.validated
        self.frame = frame
        self.frameCoordinateSpace = frameCoordinateSpace
    }

    /// Global top-left screen frame, clipped to the surface and window bounds.
    public func screenFrame(surfaceFrame: CGRect, windowFrame: CGRect) -> CGRect? {
        guard var rect = frame.cgRect else { return nil }
        if frameCoordinateSpace?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "surface" {
            rect = rect.offsetBy(dx: surfaceFrame.minX, dy: surfaceFrame.minY)
        }
        var clip = surfaceFrame
        if Geometry.isUsable(windowFrame) {
            clip = clip.intersection(windowFrame)
        }
        let clipped = rect.intersection(clip)
        return Geometry.isUsable(clipped) ? clipped : nil
    }

    public var cleanURL: String? {
        URLSanitizer.sanitize(documentUrl ?? url)
    }

    /// Converts this hit into `DOMInfo` matching `@nckrtl/annotator` fields.
    /// Returns nil when `tag` is empty or the frame is not usable.
    public func toDOMInfo(surfaceFrame: CGRect, windowFrame: CGRect) -> (dom: DOMInfo, screenFrame: CGRect)? {
        let cleanTag = tag.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !cleanTag.isEmpty, let screenRect = screenFrame(surfaceFrame: surfaceFrame, windowFrame: windowFrame) else {
            return nil
        }
        let cleanId = id?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let cleanClasses = Array(
            (classes ?? [])
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .prefix(32)
        )
        let cleanText = text?
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .nilIfEmpty
        let cleanA11yId = a11yId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let cleanSelector = selector?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let cleanComponent = component?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let cleanFile = file?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let cleanLine = line.flatMap { $0 > 0 ? $0 : nil }

        let elementName = Self.formatElementName(
            tag: cleanTag, id: cleanId, classes: cleanClasses, text: cleanText, a11yId: cleanA11yId)
        let fallbackSelector = Self.fallbackSelector(tag: cleanTag, id: cleanId, classes: cleanClasses)
        let resolvedSelector = cleanSelector ?? fallbackSelector
        let resolvedPath = elementPath?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? path?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? resolvedSelector

        let componentLocation: String?
        if let cleanFile, let cleanLine {
            componentLocation = "\(cleanFile):\(cleanLine)"
        } else if let cleanFile {
            componentLocation = cleanFile
        } else {
            componentLocation = cleanComponent
        }

        let reactLabel: String?
        if let cleanComponent {
            if cleanComponent.hasPrefix("<") {
                reactLabel = cleanComponent
            } else if !cleanComponent.contains("/") && !cleanComponent.contains(":") {
                reactLabel = "<\(cleanComponent)>"
            } else {
                reactLabel = nil
            }
        } else {
            reactLabel = nil
        }

        var frames: [DOMInfo.Frame] = []
        if cleanComponent != nil || cleanFile != nil {
            let frameName = cleanComponent ?? cleanFile.map { URL(fileURLWithPath: $0).lastPathComponent } ?? cleanTag
            frames.append(DOMInfo.Frame(name: frameName, file: cleanFile, line: cleanLine))
        }

        let renderedHTML: String
        if let html = html?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty {
            renderedHTML = DOMInfo.redact(html)
        } else {
            renderedHTML = Self.synthesizeHTML(
                tag: cleanTag, id: cleanId, classes: cleanClasses, a11yId: cleanA11yId, text: cleanText)
        }

        let localRect = DOMInfo.Rect(
            x: screenRect.minX - surfaceFrame.minX,
            y: screenRect.minY - surfaceFrame.minY,
            width: screenRect.width,
            height: screenRect.height
        )
        let dom = DOMInfo(
            name: elementName,
            path: resolvedPath,
            tag: cleanTag,
            selector: resolvedSelector,
            html: renderedHTML,
            rect: localRect,
            component: componentLocation,
            react: reactLabel,
            components: frames,
            appearance: DOMInfo.Appearance(classes: cleanClasses, computed: [:], utilities: [:]),
            id: cleanId,
            text: cleanText,
            a11yId: cleanA11yId,
            file: cleanFile,
            line: cleanLine
        ).clamped
        return (dom, screenRect)
    }

    private static func formatElementName(
        tag: String, id: String?, classes: [String], text: String?, a11yId: String?
    ) -> String {
        let head: String
        if let id {
            head = "\(tag)#\(id)"
        } else if text == nil, a11yId == nil, !classes.isEmpty {
            head = "\(tag)." + classes.prefix(2).joined(separator: ".")
        } else {
            head = tag
        }
        if let text {
            let short = AXElementInfo.truncate(text, to: 40).replacingOccurrences(of: "\"", with: "\\\"")
            return "\(head) \"\(short)\""
        }
        if let a11yId {
            return "\(head) [\(AXElementInfo.truncate(a11yId, to: 40))]"
        }
        return head
    }

    private static func fallbackSelector(tag: String, id: String?, classes: [String]) -> String {
        if let id { return "\(tag)#\(id)" }
        if !classes.isEmpty { return "\(tag)." + classes.prefix(3).joined(separator: ".") }
        return tag
    }

    private static func synthesizeHTML(
        tag: String, id: String?, classes: [String], a11yId: String?, text: String?
    ) -> String {
        var attrs: [String] = []
        if let id { attrs.append("id=\"\(id)\"") }
        if !classes.isEmpty { attrs.append("class=\"\(classes.prefix(6).joined(separator: " "))\"") }
        if let a11yId { attrs.append("data-a11y-id=\"\(a11yId)\"") }
        let open = attrs.isEmpty ? "<\(tag)>" : "<\(tag) \(attrs.joined(separator: " "))>"
        guard let text else { return open }
        return "\(open) \(AXElementInfo.truncate(text, to: 120))"
    }
}

/// Reads and validates per-PID offscreen webview surface manifests under `~/.annotator/surfaces/<pid>.json`.
public final class SurfaceRegistry: @unchecked Sendable {
    public static let maxManifestBytes = 256 * 1024

    public let directory: URL
    private let lock = NSLock()
    private var cache: [Int32: CachedManifest] = [:]

    private struct CachedManifest {
        var ino: UInt64
        var mtimeSec: Int
        var mtimeNsec: Int
        var size: Int64
        var surfaces: [ValidatedSurface]
        var control: ValidatedSurfaceControl?
    }

    public init(directory: URL = SurfaceRegistry.defaultDirectory) {
        self.directory = directory
    }

    public static var defaultDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".annotator/surfaces", isDirectory: true)
    }

    public func manifestURL(for pid: Int32) -> URL {
        directory.appendingPathComponent("\(pid).json", isDirectory: false)
    }

    /// Validated surfaces for `pid`, cached by file inode, mtime and size. Returns `[]` when missing,
    /// malformed, oversized, non-regular, or when the manifest's `pid` does not match.
    public func surfaces(for pid: Int32) -> [ValidatedSurface] {
        load(for: pid).surfaces
    }

    /// Validated on-demand capture control endpoint for `pid`, if advertised.
    public func control(for pid: Int32) -> ValidatedSurfaceControl? {
        load(for: pid).control
    }

    private func load(for pid: Int32) -> (surfaces: [ValidatedSurface], control: ValidatedSurfaceControl?) {
        guard pid > 0 else { return ([], nil) }
        let fileURL = manifestURL(for: pid)
        var st = stat()
        guard stat(fileURL.path, &st) == 0 else {
            lock.withLock { cache[pid] = nil }
            return ([], nil)
        }
        // Only read regular files within the size cap (never block on a FIFO or device).
        let isRegular = (st.st_mode & S_IFMT) == S_IFREG
        guard isRegular, st.st_size > 0, st.st_size <= Self.maxManifestBytes else {
            lock.withLock { cache[pid] = nil }
            return ([], nil)
        }
        let ino = UInt64(st.st_ino)
        let mtimeSec = Int(st.st_mtimespec.tv_sec)
        let mtimeNsec = Int(st.st_mtimespec.tv_nsec)
        let size = Int64(st.st_size)
        if let hit = lock.withLock({ cache[pid] }),
            hit.ino == ino, hit.mtimeSec == mtimeSec, hit.mtimeNsec == mtimeNsec, hit.size == size
        {
            return (hit.surfaces, hit.control)
        }
        let loaded = Self.readAndValidate(fileURL: fileURL, expectedPID: pid)
        lock.withLock {
            cache[pid] = CachedManifest(
                ino: ino, mtimeSec: mtimeSec, mtimeNsec: mtimeNsec, size: size,
                surfaces: loaded.surfaces, control: loaded.control)
        }
        return loaded
    }

    /// The matching surface covering `point` for a window owned by `pid`, if any.
    /// For menu/flyout windows, a surface without a matching `windowId` only matches when it lies inside the menu frame.
    public func surface(
        at point: CGPoint, pid: Int32, windowId: UInt32? = nil, windowFrame: CGRect? = nil, windowIsMenu: Bool = false
    ) -> ValidatedSurface? {
        Self.match(in: surfaces(for: pid), at: point, windowId: windowId, windowFrame: windowFrame, windowIsMenu: windowIsMenu)
    }

    /// Match against the manifest as it was when the screen froze.
    static func match(
        in surfaces: [ValidatedSurface], at point: CGPoint, windowId: UInt32?, windowFrame: CGRect?, windowIsMenu: Bool
    ) -> ValidatedSurface? {
        let candidates = surfaces.enumerated().filter { _, surface in
            guard surface.frame.contains(point) else { return false }
            if let expectedWindow = surface.windowId, let windowId, expectedWindow != windowId {
                return false
            }
            if windowIsMenu, surface.windowId == nil, let windowFrame {
                return windowFrame.insetBy(dx: -2, dy: -2).contains(surface.frame)
            }
            return true
        }
        return candidates.min { lhs, rhs in
            if lhs.element.zIndex != rhs.element.zIndex { return lhs.element.zIndex > rhs.element.zIndex }
            let a = lhs.element.frame.width * lhs.element.frame.height
            let b = rhs.element.frame.width * rhs.element.frame.height
            return a != b ? a < b : lhs.offset > rhs.offset
        }?.element
    }

    /// The file's current modification signature, used to invalidate endpoint failure cooldowns on rewrite.
    func manifestStamp(for pid: Int32) -> (UInt64, Int, Int, Int64)? {
        guard pid > 0 else { return nil }
        var st = stat()
        guard stat(manifestURL(for: pid).path, &st) == 0 else { return nil }
        return (UInt64(st.st_ino), Int(st.st_mtimespec.tv_sec), Int(st.st_mtimespec.tv_nsec), Int64(st.st_size))
    }

    private static func readAndValidate(
        fileURL: URL, expectedPID: Int32
    ) -> (surfaces: [ValidatedSurface], control: ValidatedSurfaceControl?) {
        guard let data = try? Data(contentsOf: fileURL), data.count <= maxManifestBytes,
            let manifest = try? JSONDecoder().decode(SurfaceManifest.self, from: data),
            manifest.pid == expectedPID
        else { return ([], nil) }
        return (manifest.surfaces.compactMap(\.validated), manifest.control?.validated)
    }
}

/// What interaction triggered target resolution in the overlay.
public enum TargetLookup: Sendable, Equatable {
    case hover, click, region
}

/// Output of `SurfaceClient.resolveTarget`: the resolved `Target` and whether live DevTools
/// enrichment is permitted for a click (disabled for surface hits and frozen v2 fallbacks).
public struct ResolvedTarget: Sendable, Equatable {
    public var target: Target
    public var allowDevToolsInspect: Bool

    public init(target: Target, allowDevToolsInspect: Bool) {
        self.target = target
        self.allowDevToolsInspect = allowDevToolsInspect
    }
}

/// How `SurfaceClient.diagnoseActivationHint` selected a single activation window hint.
public enum ActivationHintSource: String, Sendable, Equatable {
    case axFocused = "ax_focused"
    case frontmostCG = "frontmost_cg"
}

/// Fixed diagnostic outcome of `SurfaceClient.diagnoseActivationHint`.
public enum ActivationHintOutcome: Sendable, Equatable {
    case invalidPid
    case noFocusedWindow
    case conflictingAXFocus
    case occludedByPrecedingWindow
    case hint(SurfaceWindowHint, source: ActivationHintSource)
}

/// Fixed allowlisted bridge decline codes (arbitrary response strings collapse to `.other`).
public enum ControlDeclineCode: String, Sendable, Equatable {
    case windowNotFocused = "window_not_focused"
    case windowBoundsMismatch = "window_bounds_mismatch"
    case windowAmbiguous = "window_ambiguous"
    case windowMinimized = "window_minimized"
    case incognitoWindow = "incognito_window"
    case nonNormalWindow = "non_normal_window"
    case noWindow = "no_window"
    case noEligibleTab = "no_eligible_tab"
    case permissionDenied = "permission_denied"
    case unsupportedUrl = "unsupported_url"
    case ambiguousViewport = "ambiguous_viewport"
    case paused = "paused"
    case timeout = "timeout"
    case invalidSurface = "invalid_surface"
    case other = "other"

    public init(bridgeReason raw: String?) {
        switch raw {
        case "window-not-focused": self = .windowNotFocused
        case "window-bounds-mismatch": self = .windowBoundsMismatch
        case "window-ambiguous": self = .windowAmbiguous
        case "window-minimized": self = .windowMinimized
        case "incognito-window": self = .incognitoWindow
        case "non-normal-window": self = .nonNormalWindow
        case "no-window": self = .noWindow
        case "no-eligible-tab": self = .noEligibleTab
        case "permission_denied": self = .permissionDenied
        case "unsupported-url": self = .unsupportedUrl
        case "ambiguous_viewport": self = .ambiguousViewport
        case "paused": self = .paused
        case "timeout": self = .timeout
        case "invalid_surface": self = .invalidSurface
        default: self = .other
        }
    }
}

/// Fixed diagnostic outcome of a single loopback `/capture/activate` request.
public enum ControlActivateOutcome: Sendable, Equatable {
    case active
    case declined(ControlDeclineCode)
    case httpError
    case timeout
    case transportError
    case invalidResponse
    case invalidRequest

    var logCode: String {
        switch self {
        case .active: return "ok"
        case .declined(let code): return "declined_\(code.rawValue)"
        case .httpError: return "http_error"
        case .timeout: return "timeout"
        case .transportError: return "transport_error"
        case .invalidResponse: return "invalid_response"
        case .invalidRequest: return "invalid_request"
        }
    }
}

/// Calls per-PID offscreen surface hit-test endpoints over loopback HTTP with a short timeout.
/// Any error, timeout, redirect, or invalid response returns `nil` so callers fall back cleanly to AX.
public actor SurfaceClient {
    public static let defaultTimeout: TimeInterval = 0.15
    public static let defaultActivationTimeout: TimeInterval = 0.4
    public static let maxResponseBytes = 64 * 1024

    public let registry: SurfaceRegistry
    public let timeout: TimeInterval
    public let activationTimeout: TimeInterval
    private let cooldown: TimeInterval
    private let session: URLSession

    private struct FailureRecord {
        var failedAt: Date
        var stamp: (UInt64, Int, Int, Int64)?
    }

    private struct ActiveCaptureLease: Sendable {
        var pid: Int32
        var captureId: String
        var control: ValidatedSurfaceControl
    }

    private struct ActivationResponse: Decodable, Sendable {
        var active: Bool
        var reason: String?
    }

    private enum ControlFetchResult: Sendable {
        case response(Data, Int)
        case transportError
        case timeout
    }

    private var recentFailures: [String: FailureRecord] = [:]
    private var activeCaptures: [ActiveCaptureLease] = []
    /// Bounded, privacy-safe diagnostic summary of the most recent `beginCapture(for:)` call.
    public private(set) var lastCaptureDiagnostic: String = ""

    public init(
        registry: SurfaceRegistry = SurfaceRegistry(),
        timeout: TimeInterval = SurfaceClient.defaultTimeout,
        cooldown: TimeInterval = 1.0,
        activationTimeout: TimeInterval = SurfaceClient.defaultActivationTimeout
    ) {
        self.registry = registry
        self.timeout = timeout
        self.cooldown = cooldown
        self.activationTimeout = activationTimeout
        let configuration = URLSessionConfiguration.ephemeral
        let maxTimeout = max(timeout, activationTimeout)
        configuration.timeoutIntervalForRequest = maxTimeout
        configuration.timeoutIntervalForResource = maxTimeout
        configuration.waitsForConnectivity = false
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.connectionProxyDictionary = [:]
        self.session = URLSession(configuration: configuration, delegate: RefuseRedirects(), delegateQueue: nil)
    }

    public func snapshot(for windows: [FrozenWindow]) -> [Int32: [ValidatedSurface]] {
        let pids = Set(windows.compactMap { $0.app?.pid })
        return Dictionary(uniqueKeysWithValues: pids.map { ($0, registry.surfaces(for: $0)) })
    }

    /// Selects the single activation window hint for `pid` from front-to-back `windows`
    /// and reports a fixed diagnostic outcome.
    ///
    /// - When AX positively confirmed a focused window (`focused == true`) on another process,
    ///   always declines (`.conflictingAXFocus`) and never bypasses that focus evidence.
    /// - When AX positively confirmed a focused window on `pid`, selects it only if every
    ///   preceding window of `pid` is a small overlapping transient auxiliary child.
    /// - Narrowly for `"browser"` bridges when no window in `windows` has AX focus (e.g. AX
    ///   focused app/window/frame unavailable or AX-to-CG frame match failed) and `frontmostPid == pid`
    ///   (captured via `NSWorkspace.shared.frontmostApplication` before the overlay), selects the
    ///   single frontmost usable CG normal window of `pid` (skipping only small overlapping
    ///   transient bubbles such as Chrome's link-hover status bubble) with `focused: nil` so
    ///   Chrome itself must positively confirm active focus, normal type, non-incognito state,
    ///   and matching bounds. Never falls through to hidden/lower windows or alters non-browser logic.
    public static func diagnoseActivationHint(
        for pid: Int32,
        in windows: [FrozenWindow],
        frontmostPid: Int32? = nil,
        surfaceKind: String? = nil
    ) -> ActivationHintOutcome {
        guard pid > 0 else { return .invalidPid }

        if let axFocused = windows.first(where: { !$0.menu && $0.focused && Geometry.isUsable($0.frame) }),
            axFocused.app?.pid != pid
        {
            return .conflictingAXFocus
        }

        let owned = windows.filter { $0.app?.pid == pid && !$0.menu && Geometry.isUsable($0.frame) }
        if let focusedIndex = owned.firstIndex(where: \.focused) {
            let focusedWindow = owned[focusedIndex]
            for preceding in owned[..<focusedIndex] {
                guard isTransientAuxiliaryWindow(preceding.frame, of: focusedWindow.frame) else {
                    return .occludedByPrecedingWindow
                }
            }
            return .hint(
                SurfaceWindowHint(
                    windowId: focusedWindow.id,
                    frame: SurfaceFrame(
                        x: focusedWindow.frame.minX,
                        y: focusedWindow.frame.minY,
                        width: focusedWindow.frame.width,
                        height: focusedWindow.frame.height
                    ),
                    focused: true
                ),
                source: .axFocused
            )
        }

        guard surfaceKind == "browser", frontmostPid == pid, !owned.isEmpty else {
            return .noFocusedWindow
        }

        let candidateIndex: Int
        if let firstNonBubble = owned.firstIndex(where: { !isSmallTransientBubbleDimensions($0.frame) }),
            firstNonBubble > 0,
            owned[..<firstNonBubble].allSatisfy({ isSmallTransientBubble($0.frame, of: owned[firstNonBubble].frame) })
        {
            candidateIndex = firstNonBubble
        } else {
            candidateIndex = 0
        }

        let candidate = owned[candidateIndex]
        return .hint(
            SurfaceWindowHint(
                windowId: candidate.id,
                frame: SurfaceFrame(
                    x: candidate.frame.minX,
                    y: candidate.frame.minY,
                    width: candidate.frame.width,
                    height: candidate.frame.height
                ),
                focused: nil
            ),
            source: .frontmostCG
        )
    }

    /// Selects the single activation window hint for `pid` from front-to-back `windows`.
    public static func activationHint(
        for pid: Int32,
        in windows: [FrozenWindow],
        frontmostPid: Int32? = nil,
        surfaceKind: String? = nil
    ) -> SurfaceWindowHint? {
        if case .hint(let hint, _) = diagnoseActivationHint(
            for: pid, in: windows, frontmostPid: frontmostPid, surfaceKind: surfaceKind)
        {
            return hint
        }
        return nil
    }

    private static func isSmallTransientBubbleDimensions(_ rect: CGRect) -> Bool {
        rect.width <= 450 && rect.height <= 120
    }

    private static func isSmallTransientBubble(_ candidate: CGRect, of target: CGRect) -> Bool {
        isSmallTransientBubbleDimensions(candidate) && isTransientAuxiliaryWindow(candidate, of: target)
    }

    private static func isTransientAuxiliaryWindow(_ candidate: CGRect, of focused: CGRect) -> Bool {
        guard candidate.width < focused.width, candidate.height < focused.height else {
            return false
        }
        let candidateArea = candidate.width * candidate.height
        let focusedArea = focused.width * focused.height
        guard focusedArea > 0, candidateArea < focusedArea * 0.5 else {
            return false
        }
        return candidate.intersects(focused.insetBy(dx: -40, dy: -40))
    }

    /// Activates any on-demand surface bridges visible in `frozen`, using `frozen.frontmostPid`
    /// for narrow browser fallback when AX focus/frame matching did not identify a focused window.
    public func beginCapture(for frozen: FrozenElements) async -> [Int32: [ValidatedSurface]] {
        await beginCapture(for: frozen.windows, frontmostPid: frozen.frontmostPid)
    }

    /// Activates any on-demand surface bridges visible in `windows` (such as Annotator Chrome Bridge),
    /// waits briefly for each bridge to publish its current surface, and returns the frozen manifest map.
    public func beginCapture(
        for windows: [FrozenWindow],
        frontmostPid: Int32? = nil
    ) async -> [Int32: [ValidatedSurface]] {
        if !activeCaptures.isEmpty {
            await endCapture()
        }

        var seenPids = Set<Int32>()
        var orderedPids: [Int32] = []
        for window in windows {
            guard let pid = window.app?.pid, pid > 0, seenPids.insert(pid).inserted else { continue }
            orderedPids.append(pid)
        }

        var diagnosticCodes: [String] = []
        var controllable: [(pid: Int32, control: ValidatedSurfaceControl, hints: [SurfaceWindowHint], source: ActivationHintSource)] = []
        for pid in orderedPids {
            guard let control = registry.control(for: pid) else { continue }
            switch Self.diagnoseActivationHint(
                for: pid, in: windows, frontmostPid: frontmostPid, surfaceKind: control.surfaceKind)
            {
            case .hint(let hint, let source):
                controllable.append((pid, control, [hint], source))
            case .noFocusedWindow:
                diagnosticCodes.append("skip_no_focus")
            case .conflictingAXFocus:
                diagnosticCodes.append("skip_ax_conflict")
            case .occludedByPrecedingWindow:
                diagnosticCodes.append("skip_occluded")
            case .invalidPid:
                diagnosticCodes.append("skip_invalid_pid")
            }
        }

        var attemptResults: [(lease: ActiveCaptureLease, outcome: ControlActivateOutcome, source: ActivationHintSource)] = []
        if !controllable.isEmpty {
            let callerPid = getpid()
            let activateTimeout = self.activationTimeout
            let session = self.session

            attemptResults = await withTaskGroup(
                of: (ActiveCaptureLease, ControlActivateOutcome, ActivationHintSource).self,
                returning: [(lease: ActiveCaptureLease, outcome: ControlActivateOutcome, source: ActivationHintSource)].self
            ) { group in
                for item in controllable {
                    let captureId = UUID().uuidString.lowercased()
                    let lease = ActiveCaptureLease(pid: item.pid, captureId: captureId, control: item.control)
                    let payload = SurfaceCaptureActivateRequest(
                        captureId: captureId, callerPid: callerPid, windows: item.hints)
                    let source = item.source
                    group.addTask {
                        let outcome = await Self.sendControlActivate(
                            control: item.control,
                            payload: payload,
                            timeout: activateTimeout,
                            session: session
                        )
                        return (lease, outcome, source)
                    }
                }
                var results: [(lease: ActiveCaptureLease, outcome: ControlActivateOutcome, source: ActivationHintSource)] = []
                for await tuple in group {
                    results.append((lease: tuple.0, outcome: tuple.1, source: tuple.2))
                }
                return results
            }

            for attempt in attemptResults {
                if attempt.outcome == .active {
                    activeCaptures.append(attempt.lease)
                } else if registry.control(for: attempt.lease.pid) == attempt.lease.control {
                    // Best-effort cleanup if the bridge answered slowly after our timeout.
                    let session = self.session
                    let deactivateTimeout = min(self.activationTimeout, 0.25)
                    let lease = attempt.lease
                    Task {
                        await Self.sendControlDeactivate(
                            control: lease.control,
                            captureId: lease.captureId,
                            timeout: deactivateTimeout,
                            session: session
                        )
                    }
                }
            }
        }

        let snapshots = snapshot(for: windows)
        for attempt in attemptResults {
            diagnosticCodes.append("\(attempt.source.rawValue):\(attempt.outcome.logCode)")
        }

        if diagnosticCodes.isEmpty {
            lastCaptureDiagnostic = ""
        } else if diagnosticCodes.count <= 4 {
            lastCaptureDiagnostic = diagnosticCodes.joined(separator: ",")
        } else {
            lastCaptureDiagnostic = diagnosticCodes.prefix(4).joined(separator: ",") + ",+\(diagnosticCodes.count - 4)"
        }

        return snapshots
    }

    /// Deactivates all on-demand surface bridges started by `beginCapture(for:)`.
    public func endCapture() async {
        let leases = activeCaptures
        activeCaptures = []
        guard !leases.isEmpty else { return }

        let deactivateTimeout = min(self.activationTimeout, 0.3)
        let session = self.session
        await withTaskGroup(of: Void.self) { group in
            for lease in leases {
                // Re-verify the manifest still owns this exact control session before sending its bearer.
                guard registry.control(for: lease.pid) == lease.control else { continue }
                group.addTask {
                    await Self.sendControlDeactivate(
                        control: lease.control,
                        captureId: lease.captureId,
                        timeout: deactivateTimeout,
                        session: session
                    )
                }
            }
        }
    }

    public func surface(
        at point: CGPoint, pid: Int32, window: WindowInfo, windowIsMenu: Bool,
        snapshot: [Int32: [ValidatedSurface]]?
    ) -> ValidatedSurface? {
        let candidates = snapshot.map { $0[pid] ?? [] } ?? registry.surfaces(for: pid)
        return SurfaceRegistry.match(in: candidates, at: point, windowId: window.id,
            windowFrame: window.frame, windowIsMenu: windowIsMenu)
    }

    /// Queries the matching offscreen webview surface for `(app.pid, window, point)` and returns
    /// an enriched `Target` preserving parent app, window, surface, and optional AX context.
    /// Returns `nil` when no surface covers `point` or the endpoint fails/times out.
    public func hitTest(
        at point: CGPoint,
        app: AppInfo,
        window: WindowInfo,
        windowIsMenu: Bool = false,
        axFallback: Target? = nil,
        allowCooldown: Bool = false
    ) async -> Target? {
        guard let surface = surface(
            at: point, pid: app.pid, window: window, windowIsMenu: windowIsMenu, snapshot: nil
        ) else { return nil }

        return await hitTest(at: point, app: app, window: window, surface: surface,
            axFallback: axFallback, allowCooldown: allowCooldown)
    }

    public func hitTest(
        at point: CGPoint, app: AppInfo, window: WindowInfo, surface: ValidatedSurface,
        axFallback: Target? = nil, allowCooldown: Bool = false
    ) async -> Target? {
        // A frozen endpoint may have been retired or its port reused. Do not send its bearer again.
        guard registry.surfaces(for: app.pid).contains(surface) else { return nil }
        let key = "\(app.pid):\(surface.id)"
        let stamp = registry.manifestStamp(for: app.pid)
        if allowCooldown, cooldown > 0, let failure = recentFailures[key],
            sameStamp(failure.stamp, stamp),
            Date().timeIntervalSince(failure.failedAt) < cooldown
        {
            return nil
        }

        guard let hit = await requestHit(surface: surface, point: point),
            let info = surface.verifiedInfo(for: hit)
        else {
            recentFailures[key] = FailureRecord(failedAt: Date(), stamp: stamp)
            return nil
        }
        recentFailures[key] = nil

        guard let (dom, frame) = hit.toDOMInfo(surfaceFrame: surface.frame, windowFrame: window.frame) else {
            return nil
        }
        var resolvedWindow = window
        if (resolvedWindow.title?.isEmpty ?? true), let axTitle = axFallback?.window.title, !axTitle.isEmpty {
            resolvedWindow.title = axTitle
        }
        return Target(
            mode: .element,
            app: app,
            window: resolvedWindow,
            frame: frame,
            element: axFallback?.element,
            path: axFallback?.path ?? [],
            webUrl: hit.cleanURL,
            webArea: surface.frame,
            dom: dom,
            surface: info,
            webAnchor: hit.webAnchor,
            clickPoint: point
        )
    }

    /// Resolves a target at `point` for `(app, window)`, checking any matching offscreen surface
    /// first and falling back to Accessibility when the surface is absent, declined, or misses.
    public func resolveTarget(
        at point: CGPoint,
        lookup: TargetLookup,
        app: AppInfo,
        window: WindowInfo,
        frozenLookup: FrozenElements.Lookup,
        windowIsMenu: Bool = false,
        snapshot: [Int32: [ValidatedSurface]]? = nil,
        liveTarget: @Sendable () async -> Target?
    ) async -> ResolvedTarget {
        let mappedTarget: Target? = if case .mapped(let target, _) = frozenLookup { target } else { nil }
        let candidateSurface = surface(
            at: point, pid: app.pid, window: window, windowIsMenu: windowIsMenu, snapshot: snapshot)
        let browserViewport = mappedTarget?.outerWebArea ?? mappedTarget?.webArea
        let acceptedSurface = candidateSurface?.accepted(forBrowserViewport: browserViewport)

        if let acceptedSurface {
            if let hit = await hitTest(
                at: point, app: app, window: window, surface: acceptedSurface,
                axFallback: mappedTarget, allowCooldown: lookup == .hover)
            {
                return ResolvedTarget(target: hit, allowDevToolsInspect: false)
            }
            if acceptedSurface.sessionId != nil || acceptedSurface.generation != nil {
                if acceptedSurface.info.surfaceKind == "browser" {
                    // A failed Chrome/browser hit must never supply frame or metadata to fallback.
                    // Keep any frozen AX target so we never retarget a different live document;
                    // when unmapped, fall through to ordinary matching AX capture.
                    if let mappedTarget {
                        return ResolvedTarget(target: mappedTarget, allowDevToolsInspect: false)
                    }
                } else {
                    // Non-browser v2 offscreen surfaces (e.g. web-panel, workspace):
                    // never replace a failed identity check with live data from a different document.
                    var fallback = mappedTarget ?? Target(mode: .window, app: app, window: window, frame: window.frame)
                    fallback.surface = acceptedSurface.info
                    fallback.frame = fallback.frame.intersection(acceptedSurface.frame)
                    return ResolvedTarget(target: fallback, allowDevToolsInspect: false)
                }
            }
        }

        // Menus can close after freezing. A mapped web area also suffices for a region.
        var target: Target
        if case .mapped(let mapped, let menu) = frozenLookup,
            menu || lookup == .hover || (lookup == .region && mapped.webUrl != nil)
        {
            target = mapped
        } else if let live = await liveTarget(),
            live.app.pid == app.pid, live.window.id == window.id
        {
            target = live
            target.window.frame = window.frame
        } else {
            target = mappedTarget ?? Target(mode: .window, app: app, window: window, frame: window.frame)
        }
        // Only non-browser v1 misses attach fallback surface metadata; rejected or failed browser
        // surfaces are dropped completely so AX webArea remains authoritative.
        let fallbackSurface = acceptedSurface?.info.surfaceKind == "browser" ? nil : acceptedSurface
        target = target.applyingFallbackSurface(fallbackSurface)
        return ResolvedTarget(target: target, allowDevToolsInspect: lookup == .click)
    }

    private func requestHit(surface: ValidatedSurface, point: CGPoint) async -> SurfaceHit? {
        // Re-verify loopback before sending a bearer token.
        guard let url = ServiceURL.loopbackHTTP(surface.hitTestURL.absoluteString) else { return nil }
        let payload = SurfaceHitRequest(surfaceId: surface.id, point: point, surfaceFrame: surface.frame)
        guard let body = try? JSONEncoder().encode(payload) else { return nil }

        var mutableRequest = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        mutableRequest.httpMethod = "POST"
        mutableRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        mutableRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        mutableRequest.setValue("Bearer \(surface.token)", forHTTPHeaderField: "Authorization")
        mutableRequest.httpBody = body
        let request = mutableRequest

        let deadlineNanos = UInt64(max(0.01, timeout) * 1_000_000_000)
        let session = self.session

        let data: Data? = await withTaskGroup(of: Data?.self) { group in
            group.addTask {
                do {
                    let (data, response) = try await session.data(for: request)
                    guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                        !data.isEmpty, data.count <= Self.maxResponseBytes
                    else { return nil }
                    return data
                } catch {
                    return nil
                }
            }
            group.addTask {
                try? await Task.sleep(nanoseconds: deadlineNanos)
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }

        guard let data else { return nil }
        if data.count == 4, String(data: data, encoding: .utf8) == "null" { return nil }
        return try? JSONDecoder().decode(SurfaceHit.self, from: data)
    }

    private static func sendControlActivate(
        control: ValidatedSurfaceControl,
        payload: SurfaceCaptureActivateRequest,
        timeout: TimeInterval,
        session: URLSession
    ) async -> ControlActivateOutcome {
        guard let url = ServiceURL.loopbackHTTP(control.activateURL.absoluteString),
            let body = try? JSONEncoder().encode(payload)
        else { return .invalidRequest }

        var mutableRequest = URLRequest(
            url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        mutableRequest.httpMethod = "POST"
        mutableRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        mutableRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        mutableRequest.setValue("Bearer \(control.token)", forHTTPHeaderField: "Authorization")
        mutableRequest.httpBody = body
        let request = mutableRequest

        let deadlineNanos = UInt64(max(0.01, timeout) * 1_000_000_000)
        let fetchResult: ControlFetchResult = await withTaskGroup(of: ControlFetchResult.self) { group in
            group.addTask {
                do {
                    let (data, response) = try await session.data(for: request)
                    let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
                    return .response(data, statusCode)
                } catch {
                    return .transportError
                }
            }
            group.addTask {
                try? await Task.sleep(nanoseconds: deadlineNanos)
                return .timeout
            }
            let first = await group.next() ?? .timeout
            group.cancelAll()
            return first
        }

        switch fetchResult {
        case .timeout:
            return .timeout
        case .transportError:
            return .transportError
        case .response(let data, let statusCode):
            guard statusCode == 200 else {
                return .httpError
            }
            guard !data.isEmpty, data.count <= Self.maxResponseBytes,
                let decoded = try? JSONDecoder().decode(ActivationResponse.self, from: data)
            else {
                return .invalidResponse
            }
            if decoded.active {
                return .active
            }
            return .declined(ControlDeclineCode(bridgeReason: decoded.reason))
        }
    }

    private static func sendControlDeactivate(
        control: ValidatedSurfaceControl,
        captureId: String,
        timeout: TimeInterval,
        session: URLSession
    ) async {
        guard let url = ServiceURL.loopbackHTTP(control.deactivateURL.absoluteString),
            let body = try? JSONEncoder().encode(SurfaceCaptureDeactivateRequest(captureId: captureId))
        else { return }

        var mutableRequest = URLRequest(
            url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        mutableRequest.httpMethod = "POST"
        mutableRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        mutableRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        mutableRequest.setValue("Bearer \(control.token)", forHTTPHeaderField: "Authorization")
        mutableRequest.httpBody = body
        let request = mutableRequest

        let deadlineNanos = UInt64(max(0.01, timeout) * 1_000_000_000)
        await withTaskGroup(of: Void.self) { group in
            group.addTask {
                _ = try? await session.data(for: request)
            }
            group.addTask {
                try? await Task.sleep(nanoseconds: deadlineNanos)
            }
            _ = await group.next()
            group.cancelAll()
        }
    }

    private func sameStamp(_ a: (UInt64, Int, Int, Int64)?, _ b: (UInt64, Int, Int, Int64)?) -> Bool {
        switch (a, b) {
        case (nil, nil): return true
        case let (lhs?, rhs?): return lhs.0 == rhs.0 && lhs.1 == rhs.1 && lhs.2 == rhs.2 && lhs.3 == rhs.3
        default: return false
        }
    }
}

/// Never follows redirects, so a local bearer token cannot leave loopback.
private final class RefuseRedirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
