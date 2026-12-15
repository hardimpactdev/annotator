import CoreGraphics

/// One window on screen when annotate mode started, front to back.
public struct FrozenWindow: Sendable, Equatable {
    public var id: UInt32
    /// Global top-left points.
    public var frame: CGRect
    /// Owner app and window metadata captured at freeze time, even for unmapped windows.
    public var app: AppInfo?
    public var window: WindowInfo?
    /// The window itself, when its elements were mapped. Nil keeps hover there live.
    public var target: Target?
    public var elements: [Target]
    /// A menu or flyout. It closes once the comment panel takes focus, so only the map can answer for it.
    public var menu: Bool
    /// Whether this window was the focused macOS app's focused window when annotate mode started.
    public var focused: Bool

    public init(
        id: UInt32, frame: CGRect, app: AppInfo? = nil, window: WindowInfo? = nil,
        target: Target? = nil, elements: [Target] = [], menu: Bool = false, focused: Bool = false
    ) {
        self.id = id
        self.frame = frame
        self.app = app
        self.window = window
        self.target = target
        self.elements = elements
        self.menu = menu
        self.focused = focused
    }
}

/// Fixed outcome code describing AX focused-window matching during a freeze pass.
public enum FreezeFocusOutcome: String, Sendable, Equatable {
    case mapped = "mapped"
    case mapAborted = "map_aborted"
    case cgUnavailable = "cg_unavailable"
    case noAXApp = "no_ax_app"
    case noAXWindow = "no_ax_window"
    case noAXFrame = "no_ax_frame"
    case noCGWindow = "no_cg_window"
    case axCGMismatch = "ax_cg_mismatch"
}

/// The screen's windows and the mapped elements of the focused window and of open menus and flyouts,
/// as they were when annotate mode started. Menus close once the comment panel takes focus;
/// the map keeps them selectable on the frozen screen.
public struct FrozenElements: Sendable, Equatable {
    public enum Lookup: Sendable, Equatable {
        case live
        case mapped(Target, menu: Bool)
    }

    /// Front to back.
    public var windows: [FrozenWindow]
    /// `NSWorkspace.shared.frontmostApplication` PID captured before the overlay appeared, if known.
    public var frontmostPid: Int32?
    /// Fixed AX focus matching outcome recorded during freeze (no URLs, titles, or AX payloads).
    public var focusOutcome: FreezeFocusOutcome?

    public init(
        windows: [FrozenWindow] = [],
        frontmostPid: Int32? = nil,
        focusOutcome: FreezeFocusOutcome? = nil
    ) {
        self.windows = windows
        self.frontmostPid = frontmostPid
        self.focusOutcome = focusOutcome
    }

    /// The frontmost frozen window covering `point`, if any.
    public func window(at point: CGPoint) -> FrozenWindow? {
        windows.first(where: { $0.frame.contains(point) })
    }

    /// The frontmost window at `point` decides. In a mapped window, the smallest element at `point`
    /// wins, and the window itself without one. Menus hide unnamed items under the visible ones,
    /// so a named element wins over an unnamed one of the same size.
    public func lookup(_ point: CGPoint) -> Lookup {
        guard let window = windows.first(where: { $0.frame.contains(point) }), let target = window.target
        else { return .live }
        let element = window.elements.filter { $0.frame.contains(point) }.min {
            let (a, b) = (area($0.frame), area($1.frame))
            return a != b ? a < b : ($0.element?.name != nil && $1.element?.name == nil)
        }
        return .mapped(element ?? target, menu: window.menu)
    }

    private func area(_ rect: CGRect) -> CGFloat { rect.width * rect.height }
}

extension Geometry {
    /// `rect` in display-relative points as a pixel rectangle in an image of the whole display.
    /// Round inward on every edge. A partial pixel may include content outside the authorized frame.
    public static func pixelRect(of rect: CGRect, scale: CGFloat, imageSize: CGSize) -> CGRect? {
        let x = (rect.minX * scale).rounded(.up)
        let y = (rect.minY * scale).rounded(.up)
        let width = (rect.maxX * scale).rounded(.down) - x
        let height = (rect.maxY * scale).rounded(.down) - y
        guard width >= 1, height >= 1 else { return nil }
        let pixels = CGRect(x: x, y: y, width: width, height: height)
        let clipped = pixels.intersection(CGRect(origin: .zero, size: imageSize))
        guard !clipped.isNull, clipped.width >= 1, clipped.height >= 1 else { return nil }
        return clipped
    }
}
