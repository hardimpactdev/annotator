import CoreGraphics

/// Converts between the two coordinate systems on macOS.
///
/// AppKit uses global points with a bottom-left origin at the main screen.
/// Accessibility, CoreGraphics windows and ScreenCaptureKit use global points
/// with a top-left origin at the main screen. Both share the x axis.
/// `mainScreenHeight` is the height of the screen whose AppKit frame starts at (0, 0).
public enum Geometry {
    public static func topLeft(fromAppKit point: CGPoint, mainScreenHeight: CGFloat) -> CGPoint {
        CGPoint(x: point.x, y: mainScreenHeight - point.y)
    }

    public static func topLeft(fromAppKit rect: CGRect, mainScreenHeight: CGFloat) -> CGRect {
        CGRect(x: rect.minX, y: mainScreenHeight - rect.maxY, width: rect.width, height: rect.height)
    }

    /// The conversion is its own inverse.
    public static func appKit(fromTopLeft rect: CGRect, mainScreenHeight: CGFloat) -> CGRect {
        topLeft(fromAppKit: rect, mainScreenHeight: mainScreenHeight)
    }

    public static func menuBarHeight(screenFrame: CGRect, visibleFrame: CGRect) -> CGFloat {
        max(0, screenFrame.maxY - visibleFrame.maxY)
    }

    /// The area below the menu bar in the overlay's bottom-left coordinates.
    public static func stillClipRect(in bounds: CGRect, menuBarHeight: CGFloat) -> CGRect {
        guard bounds.size.width > 0, bounds.size.height > 0 else { return .zero }
        let height = max(0, bounds.height - max(0, menuBarHeight))
        return CGRect(x: bounds.minX, y: bounds.minY, width: bounds.width, height: height)
    }

    /// Keep the menu bar live and the frozen content aligned with its hit targets.
    public static func drawStill(_ image: CGImage, in bounds: CGRect, menuBarHeight: CGFloat, into context: CGContext) {
        let clip = stillClipRect(in: bounds, menuBarHeight: menuBarHeight)
        guard !clip.isEmpty else { return }
        context.saveGState()
        context.clip(to: clip)
        context.draw(image, in: bounds)
        context.restoreGState()
    }

    /// Constrain the selection and its margin to the authorized bounds and display.
    /// Inputs are global top-left points. The result is relative to the display.
    public static func captureRect(
        for rect: CGRect, margin: CGFloat, display: CGRect, within bounds: CGRect
    ) -> CGRect? {
        let allowed = bounds.intersection(display)
        guard !rect.intersection(allowed).isEmpty else { return nil }
        let clipped = rect.insetBy(dx: -margin, dy: -margin).intersection(allowed)
        guard !clipped.isNull, clipped.width >= 1, clipped.height >= 1 else { return nil }
        return clipped.offsetBy(dx: -display.minX, dy: -display.minY)
    }

    /// Size in pixels of a rectangle in points on a display with `scale` pixels per point.
    public static func pixelSize(of rect: CGRect, scale: CGFloat) -> CGSize {
        CGSize(width: (rect.width * scale).rounded(), height: (rect.height * scale).rounded())
    }

    /// Whether a frame is big enough to highlight.
    public static func isUsable(_ rect: CGRect?) -> Bool {
        guard let rect, !rect.isNull, !rect.isInfinite else { return false }
        return rect.width >= 2 && rect.height >= 2
    }
}

extension Target {
    /// The window and any narrower web viewport must all authorize the crop.
    public var captureBounds: CGRect {
        var bounds = window.frame
        if let surface { bounds = bounds.intersection(surface.frame) }
        if let webArea { bounds = bounds.intersection(webArea) }
        return bounds
    }

    /// Display-relative points. Only elements get extra context around the selection.
    public func captureRect(on display: CGRect) -> CGRect? {
        Geometry.captureRect(for: frame, margin: mode == .element ? 24 : 0, display: display, within: captureBounds)
    }
}
