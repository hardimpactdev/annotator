import CoreGraphics
import Foundation

/// The accessibility attributes of one element, read once by `AXReader`.
public struct AXElementInfo: Sendable, Equatable {
    public var role: String?
    public var subrole: String?
    public var roleDescription: String?
    public var title: String?
    public var description: String?
    public var identifier: String?
    public var value: String?
    public var help: String?
    /// The HTML `id`, for web content.
    public var domId: String?
    /// The HTML classes, for web content.
    public var domClasses: [String]
    /// Visible text inside an element that has no name of its own, such as a `<div>`.
    public var text: String?

    public init(
        role: String? = nil, subrole: String? = nil, roleDescription: String? = nil,
        title: String? = nil, description: String? = nil, identifier: String? = nil,
        value: String? = nil, help: String? = nil,
        domId: String? = nil, domClasses: [String] = [], text: String? = nil
    ) {
        self.role = role
        self.subrole = subrole
        self.roleDescription = roleDescription
        self.title = title
        self.description = description
        self.identifier = identifier
        let secure = role == "AXSecureTextField" || subrole == "AXSecureTextField"
        self.value = secure ? nil : value.map { AXElementInfo.truncate($0) }
        self.help = help
        self.domId = domId.flatMap {
            let trimmed = $0.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : AXElementInfo.truncate(trimmed, to: 120)
        }
        self.domClasses = Array(
            domClasses
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .prefix(24)
                .map { AXElementInfo.truncate($0, to: 80) }
        )
        self.text = text.map { AXElementInfo.truncate($0, to: 120) }
    }

    public static let maxValueLength = 200

    public static func truncate(_ text: String, to limit: Int = maxValueLength) -> String {
        text.count <= limit ? text : String(text.prefix(limit - 1)) + "…"
    }

    /// The name shown in labels and paths: title, description, value, then inner text.
    public var name: String? {
        [title, description, value, text]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
    }

    /// `AXStaticText "Inbox"`, or just the role when the element has no name.
    /// Web elements include `#id`, or up to two `.class` names when no id is present.
    public var label: String {
        let base = role ?? "AXUnknown"
        let qualifier: String
        if let domId {
            qualifier = "#\(domId)"
        } else if !domClasses.isEmpty {
            qualifier = "." + domClasses.prefix(2).joined(separator: ".")
        } else {
            qualifier = ""
        }
        let head = base + qualifier
        guard let name else { return head }
        let short = AXElementInfo.truncate(name.replacingOccurrences(of: "\n", with: " "), to: 60)
        return "\(head) \"\(short.replacingOccurrences(of: "\"", with: "\\\""))\""
    }
}

public struct AppInfo: Sendable, Equatable {
    public var name: String
    public var bundleId: String?
    public var pid: Int32

    public init(name: String, bundleId: String?, pid: Int32) {
        self.name = name
        self.bundleId = bundleId
        self.pid = pid
    }
}

public struct WindowInfo: Sendable, Equatable {
    public var title: String?
    public var id: UInt32
    /// Global top-left points.
    public var frame: CGRect

    public init(title: String?, id: UInt32, frame: CGRect) {
        self.title = title
        self.id = id
        self.frame = frame
    }
}

/// An offscreen webview surface registered by a desktop app.
public struct SurfaceInfo: Sendable, Equatable {
    public var id: String
    public var label: String?
    /// Global top-left screen points.
    public var frame: CGRect

    public var surfaceKind: String?
    public var panelId: String?
    public var environmentId: String?
    public var threadId: String?
    public var isPreviewRoute: Bool?
    public var documentGeneration: Int?

    public init(
        id: String, label: String? = nil, frame: CGRect,
        surfaceKind: String? = nil, panelId: String? = nil, environmentId: String? = nil,
        threadId: String? = nil, isPreviewRoute: Bool? = nil, documentGeneration: Int? = nil
    ) {
        self.id = id
        self.label = label.flatMap {
            let trimmed = $0.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : AXElementInfo.truncate(trimmed, to: 80)
        }
        self.frame = frame
        self.surfaceKind = surfaceKind.flatMap { ["browser", "web-panel", "workspace"].contains($0) ? $0 : nil }
        self.panelId = Self.identifier(panelId)
        self.environmentId = Self.identifier(environmentId)
        self.threadId = Self.identifier(threadId)
        self.isPreviewRoute = isPreviewRoute
        self.documentGeneration = documentGeneration.flatMap { $0 >= 0 ? $0 : nil }
    }

    private static func identifier(_ value: String?) -> String? {
        guard let id = value?.trimmingCharacters(in: .whitespacesAndNewlines),
            id.wholeMatch(of: /[a-zA-Z0-9._:-]{1,200}/) != nil else { return nil }
        return id
    }
}

public enum AnnotationMode: String, Sendable, Codable {
    case element, window, region
}

/// What the user pointed at. `frame` is in global top-left points.
public struct Target: Sendable, Equatable {
    public var mode: AnnotationMode
    public var app: AppInfo
    public var window: WindowInfo
    public var frame: CGRect
    /// The element itself; nil for window and region targets.
    public var element: AXElementInfo?
    /// From the window down to the element.
    public var path: [AXElementInfo]
    /// `AXURL` of the enclosing web area, or the URL reported by an offscreen surface.
    public var webUrl: String?
    /// The innermost viewport, used for element hit testing.
    public var webArea: CGRect?
    /// A drag can span sibling frames within the outer page.
    public var outerWebArea: CGRect?
    /// The DOM element, from Chrome DevTools or an offscreen surface hit-test endpoint.
    public var dom: DOMInfo?
    /// The offscreen webview surface that answered the hit test, when any.
    public var surface: SurfaceInfo?
    public var webAnchor: WebAnchor?
    public var clickPoint: CGPoint?

    public init(
        mode: AnnotationMode, app: AppInfo, window: WindowInfo, frame: CGRect,
        element: AXElementInfo? = nil, path: [AXElementInfo] = [], webUrl: String? = nil,
        webArea: CGRect? = nil, outerWebArea: CGRect? = nil, dom: DOMInfo? = nil, surface: SurfaceInfo? = nil,
        webAnchor: WebAnchor? = nil, clickPoint: CGPoint? = nil
    ) {
        self.mode = mode
        self.app = app
        self.window = window
        self.frame = frame
        self.element = element
        self.path = path
        self.webUrl = webUrl
        self.webArea = webArea
        self.outerWebArea = outerWebArea
        self.dom = dom
        self.surface = surface
        self.webAnchor = webAnchor
        self.clickPoint = clickPoint
    }

    /// Keep the drag, its owner and the viewport, without attaching the element under the midpoint.
    public func region(_ rect: CGRect) -> Target {
        Target(mode: .region, app: app, window: window, frame: rect,
            webUrl: URLSanitizer.sanitize(webUrl), webArea: outerWebArea ?? webArea, surface: surface,
            webAnchor: webAnchor)
    }

    /// Attaches a fallback surface after a v1 miss only when it agrees with any AX browser viewport.
    /// Drops rejected browser surfaces completely so AX `webArea` remains authoritative.
    public func applyingFallbackSurface(_ candidate: ValidatedSurface?) -> Target {
        guard let accepted = candidate?.accepted(forBrowserViewport: outerWebArea ?? webArea) else {
            return self
        }
        var copy = self
        copy.surface = accepted.info
        return copy
    }

    public var pathLabels: [String] { path.map(\.label) }

    public var elementLabel: String {
        if mode == .element, let dom { return dom.name }
        return switch mode {
        case .element: element?.label ?? "AXUnknown"
        case .window: "AXWindow" + (window.title.map { " \"\($0)\"" } ?? "")
        case .region: "Region"
        }
    }

    /// The overlay label: app name (plus surface label when present), then element and component.
    public var overlayLabel: String {
        let prefix: String
        if let label = surface?.label, !label.isEmpty, label != app.name {
            prefix = "\(app.name) · \(label)"
        } else {
            prefix = app.name
        }
        return switch mode {
        case .element where dom?.react != nil: "\(prefix) · \(elementLabel) · \(dom?.react ?? "")"
        case .element: "\(prefix) · \(elementLabel)"
        case .window: "\(prefix) · Window (no element found)"
        case .region: "\(prefix) · Region"
        }
    }
}
