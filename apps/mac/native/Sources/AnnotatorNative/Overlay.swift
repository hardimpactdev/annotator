import AnnotatorNativeCore
import AppKit

extension NSScreen {
    /// Height of the screen at AppKit (0, 0). All conversions go through `Geometry` with it.
    @MainActor static var mainHeight: CGFloat { screens.first?.frame.height ?? 0 }

    /// The frame in global top-left points.
    @MainActor var topLeftFrame: CGRect { Geometry.topLeft(fromAppKit: frame, mainScreenHeight: NSScreen.mainHeight) }
}

/// The annotate-mode overlay: one transparent panel per screen that takes all mouse events,
/// draws the highlight, and reports a clicked element or a dragged region.
@MainActor
final class OverlayController {
    enum State {
        case hovering(Target?)
        case dragging(start: CGPoint, end: CGPoint)
    }

    private let reader: AXReader
    private let devTools = DevTools()
    private let surfaces = SurfaceClient()
    private var panels: [OverlayPanel] = []
    private(set) var state: State = .hovering(nil)
    /// The screen as it was when annotate mode started. Empty until the capture is done, or when it failed.
    private(set) var stills: [Capture.Still] = []
    /// Open menus and flyouts as they were then. They close once the comment panel takes focus.
    private var frozen = FrozenElements()
    private var frozenSurfaces: [Int32: [ValidatedSurface]] = [:]
    private(set) var selection = ContinuousSelection()
    /// Mapping and freezing; the panels follow.
    private var preparing = false
    var onSelect: ((Target) -> Void)?
    /// Esc while an overlay panel is key. A backup for Annotator's global Esc hotkey.
    var onEscape: (() -> Void)?

    private(set) var generation = 0

    private var hitTestRunning = false
    private var queuedPoint: CGPoint?
    private var lastHitTest = Date.distantPast
    private let hitTestInterval: TimeInterval = 1.0 / 30

    var isVisible: Bool { !panels.isEmpty }

    init(reader: AXReader) {
        self.reader = reader
        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.isVisible || self.preparing else { return }
                self.selection.invalidateCapture()
                self.removePanels(reason: "display-change")
                self.show()
            }
        }
    }

    /// Like the system screenshot tool. Nothing takes focus, so open menus stay open while the helper
    /// maps the focused window and the menus, then freezes the screen, then shows the selector over both.
    /// Menus stay visible and selectable after they close. Unmapped windows keep live hit testing.
    func show() {
        guard panels.isEmpty, !preparing else { return }
        generation += 1
        selection.begin()
        preparing = true
        let session = generation
        Task {
            let started = Date()
            let recorded = await reader.frozenElements()
            guard session == generation else { return }
            let mapped = recorded.windows.filter { $0.target != nil }
            let focusCode = recorded.focusOutcome.map { " (\($0.rawValue))" } ?? ""
            emit(["type": "log", "message": "Mapped \(mapped.count) windows, \(mapped.map(\.elements.count).reduce(0, +)) elements in \(Int(Date().timeIntervalSince(started) * 1000)) ms\(focusCode)"])
            let manifests = await surfaces.beginCapture(for: recorded)
            let surfaceDiag = await surfaces.lastCaptureDiagnostic
            if !surfaceDiag.isEmpty {
                emit(["type": "log", "message": "Surface capture: \(surfaceDiag)"])
            }
            guard session == generation else {
                await surfaces.endCapture()
                return
            }
            let captured: [Capture.Still]
            do {
                captured = try await Capture.stills()
            } catch {
                captured = []
                emit(["type": "log", "message": "The screen did not freeze: \(error)"])
            }
            guard session == generation else {
                await surfaces.endCapture()
                return
            }
            preparing = false
            frozen = recorded
            frozenSurfaces = manifests
            stills = captured
            state = .hovering(nil)
            panels = NSScreen.screens.map { screen in
                let panel = OverlayPanel(screen: screen, controller: self)
                panel.orderFrontRegardless()
                return panel
            }
            NSCursor.crosshair.set()
            mouseMoved()
        }
    }

    func hide(reason: String = "cancel-or-release") {
        selection.exit()
        removePanels(reason: reason)
    }

    private func removePanels(reason: String) {
        generation += 1
        preparing = false
        if isVisible { logOverlayRelease(reason) }
        queuedPoint = nil
        panels.forEach { $0.orderOut(nil) }
        panels = []
        stills = []
        frozen = FrozenElements()
        frozenSurfaces = [:]
        NSCursor.arrow.set()
        let surfaces = self.surfaces
        Task { await surfaces.endCapture() }
    }

    /// The still of the screen that `window` covers.
    func still(for window: NSWindow) -> CGImage? {
        let frame = Geometry.topLeft(fromAppKit: window.frame, mainScreenHeight: NSScreen.mainHeight)
        return stills.first { abs($0.bounds.minX - frame.minX) < 1 && abs($0.bounds.minY - frame.minY) < 1 }?.image
    }

    func finishCapture(id: String?) {
        selection.finishCapture(id: id)
    }

    func resume(id: String) {
        guard selection.resume(id: id), isVisible else { return }
        if case .hovering = state { mouseMoved() }
    }

    // MARK: - Events from the panels

    var cursor: CGPoint { Geometry.topLeft(fromAppKit: NSEvent.mouseLocation, mainScreenHeight: NSScreen.mainHeight) }

    func mouseMoved() {
        guard case .hovering = state else { return }
        NSCursor.crosshair.set()
        scheduleHitTest(cursor)
    }

    func mouseDown(option: Bool) {
        guard case .hovering = state else { return }
        if option {
            state = .dragging(start: cursor, end: cursor)
            redraw()
        }
    }

    func mouseDragged() {
        guard case .dragging(let start, _) = state else { return }
        state = .dragging(start: start, end: cursor)
        redraw()
    }

    func mouseUp() {
        guard selection.active else { return }
        let pick = selection.pick()
        switch state {
        case .dragging(let start, let end):
            let rect = CGRect(
                x: min(start.x, end.x), y: min(start.y, end.y), width: abs(end.x - start.x), height: abs(end.y - start.y))
            guard rect.width >= 4, rect.height >= 4 else {
                state = .hovering(nil)
                mouseMoved()
                return
            }
            state = .hovering(nil)
            Task { await selectRegion(rect, pick: pick) }
        case .hovering:
            let point = cursor
            Task { await selectElement(at: point, pick: pick) }
        }
    }

    // MARK: - Hit testing

    /// At most one hit test runs at a time, and at most 30 start per second.
    /// The newest point wins; older queued points are dropped.
    private func scheduleHitTest(_ point: CGPoint) {
        queuedPoint = point
        guard !hitTestRunning else { return }
        hitTestRunning = true
        Task {
            while queuedPoint != nil {
                let wait = hitTestInterval - Date().timeIntervalSince(lastHitTest)
                if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
                guard let point = queuedPoint else { break }
                queuedPoint = nil
                lastHitTest = Date()
                let session = generation
                let target = await resolve(point, for: .hover)
                guard session == generation else { continue }
                if case .hovering = state {
                    state = .hovering(target)
                    redraw()
                }
            }
            hitTestRunning = false
        }
    }

    private func selectElement(at point: CGPoint, pick: Int) async {
        // Hit-test again at the click point, so a stale hover result is never used.
        let session = generation
        guard var target = await resolve(point, for: .click), session == generation, isVisible else { return }
        guard case .hovering = state else { return }
        target.clickPoint = point
        select(target, pick: pick)
    }

    /// Checks registered offscreen webview surfaces first (for both live hover and click/frozen windows),
    /// then falls back to Accessibility and (on click) Chrome DevTools.
    private func resolve(_ point: CGPoint, for lookup: TargetLookup) async -> Target? {
        let frozenWindow = frozen.window(at: point)
        let frozenLookup = frozen.lookup(point)

        let owner: (AppInfo, WindowInfo)?
        if let app = frozenWindow?.app, let window = frozenWindow?.window {
            owner = (app, window)
        } else {
            owner = await reader.window(at: point)
        }
        guard let (app, window) = owner else { return nil }

        let resolved = await surfaces.resolveTarget(
            at: point,
            lookup: lookup,
            app: app,
            window: window,
            frozenLookup: frozenLookup,
            windowIsMenu: frozenWindow?.menu ?? false,
            snapshot: stills.isEmpty ? nil : frozenSurfaces
        ) { [reader] in
            await reader.target(at: point, text: lookup == .click)
        }
        guard resolved.allowDevToolsInspect else { return resolved.target }
        let appKitPoint = Geometry.appKit(fromTopLeft: CGRect(origin: point, size: .zero), mainScreenHeight: NSScreen.mainHeight).origin
        let scale = NSScreen.screens.first { $0.frame.contains(appKitPoint) }?.backingScaleFactor ?? 2
        return await devTools.inspect(resolved.target, at: point, scale: Double(scale))
    }

    private func selectRegion(_ rect: CGRect, pick: Int) async {
        let session = generation
        let center = CGPoint(x: rect.midX, y: rect.midY)
        let target: Target
        if let underlying = await resolve(center, for: .region) {
            target = underlying.region(rect)
        } else {
            let screen = NSScreen.screens.first { $0.topLeftFrame.contains(center) }?.topLeftFrame ?? rect
            target = Target(
                mode: .region, app: AppInfo(name: "Desktop", bundleId: nil, pid: 0),
                window: WindowInfo(title: nil, id: 0, frame: screen), frame: rect)
        }
        guard session == generation, isVisible else { return }
        select(target, pick: pick)
    }

    private func select(_ target: Target, pick: Int) {
        guard selection.generation == pick else { return }
        selection.selected()
        state = .hovering(target)
        redraw()
        onSelect?(target)
    }

    #if DEBUG
    func showDemo(_ target: Target) { state = .hovering(target) }
    #endif

    private func redraw() {
        panels.forEach { $0.contentView?.needsDisplay = true }
    }
}

final class OverlayPanel: NSPanel {
    private unowned let controller: OverlayController

    init(screen: NSScreen, controller: OverlayController) {
        self.controller = controller
        super.init(
            contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        // Above open menus (101), like the system screenshot tool, and below the comment panel.
        level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.screenSaverWindow)) + 1)
        isOpaque = false
        // A faint tint shows that annotate mode is on, and makes every pixel take clicks.
        backgroundColor = NSColor.black.withAlphaComponent(0.03)
        hasShadow = false
        ignoresMouseEvents = false
        acceptsMouseMovedEvents = true
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
        // Panels zoom in by default. The frozen screen must appear in place, with no motion.
        animationBehavior = .none
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        setFrame(screen.frame, display: false)
        contentView = OverlayView(controller: controller)
    }

    override var canBecomeKey: Bool { !controller.selection.commenting }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown, event.keyCode == 53 {
            controller.hide(reason: "escape")
            controller.onEscape?()
            return
        }
        super.sendEvent(event)
    }
}

final class OverlayView: NSView {
    private unowned let controller: OverlayController

    init(controller: OverlayController) {
        self.controller = controller
        super.init(frame: .zero)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(
            NSTrackingArea(rect: .zero, options: [.mouseMoved, .activeAlways, .inVisibleRect], owner: self))
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseMoved(with event: NSEvent) { controller.mouseMoved() }
    override func mouseDown(with event: NSEvent) { controller.mouseDown(option: event.modifierFlags.contains(.option)) }
    override func mouseDragged(with event: NSEvent) { controller.mouseDragged() }
    override func mouseUp(with event: NSEvent) { controller.mouseUp() }

    override func draw(_ dirtyRect: NSRect) {
        guard let window else { return }
        if let still = controller.still(for: window), let context = NSGraphicsContext.current?.cgContext {
            let menuBarHeight = window.screen.map {
                Geometry.menuBarHeight(screenFrame: $0.frame, visibleFrame: $0.visibleFrame)
            } ?? 0
            Geometry.drawStill(still, in: bounds, menuBarHeight: menuBarHeight, into: context)
        }
        switch controller.state {
        case .hovering(let target?):
            drawTarget(target, in: window)
        case .dragging(let start, let end):
            let rect = CGRect(
                x: min(start.x, end.x), y: min(start.y, end.y), width: abs(end.x - start.x), height: abs(end.y - start.y))
            drawBox(rect, in: window, color: .labelColor, dashed: true, label: "Region")
        default:
            break
        }
    }

    private func drawTarget(_ target: Target, in window: NSWindow) {
        switch target.mode {
        case .element: drawBox(target.frame, in: window, color: .labelColor, dashed: false, label: target.overlayLabel)
        case .window: drawBox(target.frame, in: window, color: .labelColor, dashed: true, label: target.overlayLabel)
        case .region: drawBox(target.frame, in: window, color: .labelColor, dashed: true, label: target.overlayLabel)
        }
    }

    /// `rect` is in global top-left points.
    private func drawBox(_ rect: CGRect, in window: NSWindow, color: NSColor, dashed: Bool, label: String) {
        let global = Geometry.appKit(fromTopLeft: rect, mainScreenHeight: NSScreen.mainHeight)
        let local = global.offsetBy(dx: -window.frame.minX, dy: -window.frame.minY)
        guard local.intersects(bounds) else { return }

        color.withAlphaComponent(0.12).setFill()
        local.fill()
        let path = NSBezierPath(rect: local.insetBy(dx: 1, dy: 1))
        path.lineWidth = 2
        if dashed { path.setLineDash([6, 4], count: 2, phase: 0) }
        // A contrasting halo keeps the neutral outline visible over arbitrary screen content.
        path.lineWidth = 4
        NSColor.textBackgroundColor.withAlphaComponent(0.9).setStroke()
        path.stroke()
        path.lineWidth = 2
        color.setStroke()
        path.stroke()

        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: NSColor.textBackgroundColor,
        ]
        let text = NSAttributedString(string: label, attributes: attributes)
        let size = text.size()
        var origin = CGPoint(x: local.minX, y: local.maxY + 4)
        if origin.y + size.height + 4 > bounds.maxY { origin.y = local.minY - size.height - 8 }
        if origin.y < bounds.minY { origin.y = local.maxY - size.height - 8 }
        origin.x = min(max(origin.x, bounds.minX + 4), bounds.maxX - size.width - 12)
        let background = CGRect(x: origin.x, y: origin.y, width: size.width + 10, height: size.height + 4)
        color.setFill()
        NSBezierPath(roundedRect: background, xRadius: 4, yRadius: 4).fill()
        text.draw(at: CGPoint(x: origin.x + 5, y: origin.y + 2))
    }
}
