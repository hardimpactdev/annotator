import CoreGraphics
import Foundation

/// The record this app posts to the annotation server.
/// The top-level fields match the web annotator. `native` holds the macOS details.
public struct Annotation: Codable, Sendable, Equatable {
    public var id: String
    public var timestamp: Int64
    public var comment: String
    public var element: String
    public var elementPath: String
    public var url: String
    public var pathname: String
    public var x, y: Double?
    public var isFixed: Bool?
    public var webAnchor: WebAnchor?
    public var metadata: Metadata?

    public struct Metadata: Codable, Equatable, Sendable {
        public var connAnchor: WebAnchor.ConnAnchor?
    }

    public var boundingBox: Box
    public var screenSize: String
    public var screenshot: String?
    /// The next four match the web annotator. Set only when the DOM element is known (DevTools).
    public var component: String?
    public var react: String?
    public var components: [DOMInfo.Frame]?
    public var appearance: DOMInfo.Appearance?
    public var native: Native

    public struct Box: Codable, Sendable, Equatable {
        public var x: Double
        public var y: Double
        public var width: Double
        public var height: Double

        public init(_ rect: CGRect) {
            x = rect.minX.rounded()
            y = rect.minY.rounded()
            width = rect.width.rounded()
            height = rect.height.rounded()
        }
    }

    public struct Native: Codable, Sendable, Equatable {
        public var app: App
        public var window: Window
        public var ax: AX?
        public var webUrl: String?
        public var mode: AnnotationMode
        public var project: String?
        /// The DOM element, from Chrome DevTools or an offscreen surface hit-test endpoint.
        public var dom: DOM?
        /// The offscreen webview surface that answered the hit test, when present.
        public var surface: Surface?

        public var crossesWindowBoundary: Bool?

        enum CodingKeys: String, CodingKey {
            case app, window, ax, webUrl, mode, project, dom, surface, crossesWindowBoundary
        }

        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(app, forKey: .app)
            try c.encode(window, forKey: .window)
            try c.encode(ax, forKey: .ax)
            try c.encode(webUrl, forKey: .webUrl)
            try c.encode(mode, forKey: .mode)
            try c.encode(project, forKey: .project)
            try c.encode(dom, forKey: .dom)
            try c.encodeIfPresent(surface, forKey: .surface)
            try c.encodeIfPresent(crossesWindowBoundary, forKey: .crossesWindowBoundary)
        }
    }

    public struct Surface: Codable, Sendable, Equatable {
        public var id: String
        public var label: String?
        public var frame: Box

        public var surfaceKind: String?
        public var panelId: String?
        public var environmentId: String?
        public var threadId: String?
        public var isPreviewRoute: Bool?
        public var documentGeneration: Int?

        enum CodingKeys: String, CodingKey {
            case id, label, frame, surfaceKind, panelId, environmentId, threadId, isPreviewRoute, documentGeneration
        }

        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(id, forKey: .id)
            try c.encode(label, forKey: .label)
            try c.encode(frame, forKey: .frame)
            try c.encodeIfPresent(surfaceKind, forKey: .surfaceKind)
            try c.encodeIfPresent(panelId, forKey: .panelId)
            try c.encodeIfPresent(environmentId, forKey: .environmentId)
            try c.encodeIfPresent(threadId, forKey: .threadId)
            try c.encodeIfPresent(isPreviewRoute, forKey: .isPreviewRoute)
            try c.encodeIfPresent(documentGeneration, forKey: .documentGeneration)
        }
    }

    public struct DOM: Codable, Sendable, Equatable {
        public var tag: String
        public var selector: String
        public var html: String
        public var id: String?
        public var classes: [String]?
        public var text: String?
        public var a11yId: String?
        public var file: String?
        public var line: Int?

        enum CodingKeys: String, CodingKey { case tag, selector, html, id, classes, text, a11yId, file, line }

        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(tag, forKey: .tag)
            try c.encode(selector, forKey: .selector)
            try c.encode(html, forKey: .html)
            try c.encodeIfPresent(id, forKey: .id)
            if let classes, !classes.isEmpty { try c.encode(classes, forKey: .classes) }
            try c.encodeIfPresent(text, forKey: .text)
            try c.encodeIfPresent(a11yId, forKey: .a11yId)
            try c.encodeIfPresent(file, forKey: .file)
            try c.encodeIfPresent(line, forKey: .line)
        }
    }

    public struct App: Codable, Sendable, Equatable {
        public var name: String
        public var bundleId: String?
        public var pid: Int32

        enum CodingKeys: String, CodingKey { case name, bundleId, pid }

        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(name, forKey: .name)
            try c.encode(bundleId, forKey: .bundleId)
            try c.encode(pid, forKey: .pid)
        }
    }

    public struct Window: Codable, Sendable, Equatable {
        public var title: String?
        public var id: UInt32
        public var frame: Box

        enum CodingKeys: String, CodingKey { case title, id, frame }

        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(title, forKey: .title)
            try c.encode(id, forKey: .id)
            try c.encode(frame, forKey: .frame)
        }
    }

    public struct AX: Codable, Sendable, Equatable {
        public var role: String?
        public var subrole: String?
        public var roleDescription: String?
        public var title: String?
        public var description: String?
        public var identifier: String?
        public var value: String?
        public var domId: String?
        public var domClasses: [String]
        public var text: String?
        public var path: [String]

        enum CodingKeys: String, CodingKey {
            case role, subrole, roleDescription, title, description, identifier, value, domId, domClasses, text, path
        }

        // Write every key, with null for missing values, so agents see a stable shape.
        public func encode(to encoder: Encoder) throws {
            var c = encoder.container(keyedBy: CodingKeys.self)
            try c.encode(role, forKey: .role)
            try c.encode(subrole, forKey: .subrole)
            try c.encode(roleDescription, forKey: .roleDescription)
            try c.encode(title, forKey: .title)
            try c.encode(description, forKey: .description)
            try c.encode(identifier, forKey: .identifier)
            try c.encode(value, forKey: .value)
            try c.encode(domId, forKey: .domId)
            try c.encode(domClasses, forKey: .domClasses)
            try c.encode(text, forKey: .text)
            try c.encode(path, forKey: .path)
        }
    }

    /// Builds the record for `target`. `screenSize` is the display size in pixels.
    public init(
        id: String = UUID().uuidString.lowercased(),
        timestamp: Date = Date(),
        comment: String,
        target: Target,
        screenSize: CGSize,
        screenshot: String?,
        project: String? = nil
    ) {
        self.id = id
        self.timestamp = Int64((timestamp.timeIntervalSince1970 * 1000).rounded())
        self.comment = comment
        element = target.elementLabel
        let labels = target.pathLabels
        if let dom = target.dom, target.mode == .element {
            elementPath = dom.path.isEmpty ? dom.tag : dom.path
        } else {
            elementPath = labels.isEmpty ? target.elementLabel : labels.joined(separator: " > ")
        }
        let dom = target.mode == .element ? target.dom : nil
        component = dom?.component
        react = dom?.react
        components = dom.map(\.components).flatMap { $0.isEmpty ? nil : $0 }
        if let dom {
            appearance = dom.appearance
        } else if target.mode == .element, let classes = target.element?.domClasses, !classes.isEmpty {
            appearance = DOMInfo.Appearance(classes: classes, computed: [:], utilities: [:])
        } else {
            appearance = nil
        }
        let webUrl = URLSanitizer.sanitize(target.webUrl)
        url = webUrl ?? "app://\(target.app.bundleId ?? target.app.name)"
        var pathnameParts = [target.app.name]
        if let title = target.window.title, !title.isEmpty, title != target.app.name {
            pathnameParts.append(title)
        }
        if let surfaceLabel = target.surface?.label, !surfaceLabel.isEmpty, !pathnameParts.contains(surfaceLabel) {
            pathnameParts.append(surfaceLabel)
        }
        let urlPath = webUrl.flatMap { URLComponents(string: $0)?.percentEncodedPath }.map { $0.isEmpty ? "/" : $0 }
        let anchor = target.captureAnchor(path: urlPath)
        pathname = urlPath ?? anchor?.pathname ?? pathnameParts.joined(separator: " — ")
        webAnchor = anchor
        x = anchor?.x
        // Commander reads the legacy top-level y as viewport-relative for fixed pins.
        y = anchor.map { $0.isFixed ? $0.y - $0.scrollY : $0.y }
        isFixed = anchor?.isFixed
        metadata = anchor?.connAnchor.map { Metadata(connAnchor: $0) }
        boundingBox = Box(target.frame)
        self.screenSize = "\(Int(screenSize.width))px, \(Int(screenSize.height))px"
        self.screenshot = screenshot
        let axElement = target.element
        let hasAX = target.mode == .element && (axElement != nil || !labels.isEmpty)
        native = Native(
            app: App(name: target.app.name, bundleId: target.app.bundleId, pid: target.app.pid),
            window: Window(title: target.window.title, id: target.window.id, frame: Box(target.window.frame)),
            ax: hasAX
                ? AX(
                    role: axElement?.role, subrole: axElement?.subrole,
                    roleDescription: axElement?.roleDescription, title: axElement?.title,
                    description: axElement?.description, identifier: axElement?.identifier,
                    value: axElement?.value, domId: axElement?.domId, domClasses: axElement?.domClasses ?? [],
                    text: axElement?.text, path: labels)
                : nil,
            webUrl: webUrl,
            mode: target.mode,
            project: project,
            dom: dom.map {
                DOM(
                    tag: $0.tag, selector: $0.selector, html: $0.html,
                    id: $0.id, classes: $0.appearance.classes.isEmpty ? nil : $0.appearance.classes,
                    text: $0.text, a11yId: $0.a11yId, file: $0.file, line: $0.line)
            },
            surface: target.surface.map {
                Surface(id: $0.id, label: $0.label, frame: Box($0.frame),
                    surfaceKind: $0.surfaceKind, panelId: $0.panelId, environmentId: $0.environmentId,
                    threadId: $0.threadId, isPreviewRoute: $0.isPreviewRoute, documentGeneration: $0.documentGeneration)
            },
            crossesWindowBoundary: target.mode == .region ? !target.captureBounds.contains(target.frame) : nil
        )
    }

    /// Server ids: `^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$`.
    public static func isValidID(_ id: String) -> Bool {
        guard (1...200).contains(id.count) else { return false }
        let scalars = id.unicodeScalars
        guard let first = scalars.first, Annotation.idHead.contains(first) else { return false }
        return scalars.dropFirst().allSatisfy { Annotation.idTail.contains($0) }
    }

    private static let idHead = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
    private static let idTail = idHead.union(CharacterSet(charactersIn: "_-"))

    public func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        return try encoder.encode(self)
    }

    public static func decode(_ data: Data) throws -> Annotation {
        try JSONDecoder().decode(Annotation.self, from: data)
    }
}
