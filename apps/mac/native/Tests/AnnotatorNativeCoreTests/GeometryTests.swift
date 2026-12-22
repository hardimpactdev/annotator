import CoreGraphics
import Testing

@testable import AnnotatorNativeCore

// Layout used below. Main screen 1512×982 at AppKit (0, 0).
// AppKit y grows up from the main screen's bottom; top-left y grows down from its top.
struct GeometryTests {
    let mainHeight: CGFloat = 982

    @Test func pointOnMainScreen() {
        let p = Geometry.topLeft(fromAppKit: CGPoint(x: 100, y: 900), mainScreenHeight: mainHeight)
        #expect(p == CGPoint(x: 100, y: 82))
    }

    @Test func rectOnMainScreen() {
        // A 180×22 box whose bottom edge is 600pt above the main screen's bottom.
        let r = Geometry.topLeft(fromAppKit: CGRect(x: 120, y: 600, width: 180, height: 22), mainScreenHeight: mainHeight)
        #expect(r == CGRect(x: 120, y: 360, width: 180, height: 22))
    }

    @Test func screenLeftOfMain() {
        // A 1920×1080 screen to the left, bottoms aligned: AppKit frame (-1920, 0).
        let screen = Geometry.topLeft(fromAppKit: CGRect(x: -1920, y: 0, width: 1920, height: 1080), mainScreenHeight: mainHeight)
        #expect(screen == CGRect(x: -1920, y: -98, width: 1920, height: 1080))
    }

    @Test func screenAboveMain() {
        // A 2560×1440 screen above the main one: AppKit frame (0, 982).
        let screen = Geometry.topLeft(fromAppKit: CGRect(x: 0, y: 982, width: 2560, height: 1440), mainScreenHeight: mainHeight)
        #expect(screen == CGRect(x: 0, y: -1440, width: 2560, height: 1440))
        // Its top-left corner in AppKit is (0, 2422).
        #expect(Geometry.topLeft(fromAppKit: CGPoint(x: 0, y: 2422), mainScreenHeight: mainHeight) == CGPoint(x: 0, y: -1440))
    }

    @Test func roundTrip() {
        let rect = CGRect(x: -500, y: -1200, width: 300, height: 40)
        let appKit = Geometry.appKit(fromTopLeft: rect, mainScreenHeight: mainHeight)
        #expect(Geometry.topLeft(fromAppKit: appKit, mainScreenHeight: mainHeight) == rect)
    }

    @Test func displayChangesKeepHitTestsInPoints() {
        // External XDR, built-in Retina and a 1x VM mode. Menu bars/notches do not
        // change the full display height used for the global coordinate conversion.
        for (height, scale) in [(1692.0, 2.0), (1117.0, 2.0), (768.0, 1.0)] {
            for origin in [CGPoint.zero, CGPoint(x: -1920, y: -200), CGPoint(x: 0, y: height)] {
                let frame = CGRect(x: origin.x + 40, y: origin.y + 100, width: 180, height: 24)
                let point = CGPoint(x: frame.midX, y: frame.midY)
                let mapped = Geometry.topLeft(fromAppKit: frame, mainScreenHeight: height)
                #expect(mapped.contains(Geometry.topLeft(fromAppKit: point, mainScreenHeight: height)))
                #expect(Geometry.appKit(fromTopLeft: mapped, mainScreenHeight: height) == frame)
                let pixels = Geometry.pixelSize(of: mapped, scale: scale)
                let expectedWidth = frame.width * CGFloat(scale)
                #expect(pixels.width == expectedWidth)
            }
        }
    }

    @Test func captureRectAddsMarginAndClips() {
        let display = CGRect(x: 0, y: 0, width: 1512, height: 982)
        let r = Geometry.captureRect(for: CGRect(x: 10, y: 100, width: 50, height: 20), margin: 24, display: display, within: display)
        #expect(r == CGRect(x: 0, y: 76, width: 84, height: 68))
    }

    @Test func captureRectIsRelativeToSecondDisplay() {
        let display = CGRect(x: -1920, y: -98, width: 1920, height: 1080)
        let r = Geometry.captureRect(for: CGRect(x: -1000, y: 0, width: 100, height: 100), margin: 24, display: display, within: display)
        #expect(r == CGRect(x: 896, y: 74, width: 148, height: 148))
    }

    @Test func captureRectOutsideDisplay() {
        let display = CGRect(x: 0, y: 0, width: 100, height: 100)
        #expect(Geometry.captureRect(for: CGRect(x: 500, y: 500, width: 10, height: 10), margin: 24, display: display, within: display) == nil)
    }

    @Test func retinaPixelSize() {
        #expect(Geometry.pixelSize(of: CGRect(x: 0, y: 0, width: 84, height: 68.5), scale: 2) == CGSize(width: 168, height: 137))
        #expect(Geometry.pixelSize(of: CGRect(x: 0, y: 0, width: 84, height: 68), scale: 1) == CGSize(width: 84, height: 68))
    }

    @Test func usableFrames() {
        #expect(Geometry.isUsable(CGRect(x: 0, y: 0, width: 10, height: 10)))
        #expect(!Geometry.isUsable(CGRect(x: 0, y: 0, width: 0, height: 10)))
        #expect(!Geometry.isUsable(nil))
    }
}

struct OverlayStillClipTests {
    @Test(arguments: [CGFloat(0), 24, 38])
    func onlyExcludesTheTopInset(menuBarHeight: CGFloat) {
        let screen = CGRect(x: -1512, y: 200, width: 1512, height: 982)
        // The Dock also reduces the visible height, but stays frozen.
        let visible = CGRect(x: -1512, y: 260, width: 1512, height: 922 - menuBarHeight)
        let height = Geometry.menuBarHeight(screenFrame: screen, visibleFrame: visible)
        #expect(height == menuBarHeight)

        let bounds = CGRect(x: 4, y: 8, width: 1512, height: 982)
        let clip = Geometry.stillClipRect(in: bounds, menuBarHeight: height)
        #expect(clip == CGRect(x: 4, y: 8, width: 1512, height: 982 - menuBarHeight))
    }

    @Test func clampsNegativeInsetsAndRejectsNonPositiveSizes() {
        let bounds = CGRect(x: 0, y: 0, width: 100, height: 80)
        #expect(Geometry.menuBarHeight(screenFrame: bounds, visibleFrame: bounds.offsetBy(dx: 0, dy: 1)) == 0)
        #expect(Geometry.stillClipRect(in: bounds, menuBarHeight: -1) == bounds)
        for size in [CGSize.zero, CGSize(width: -1, height: 80), CGSize(width: 100, height: -1)] {
            #expect(Geometry.stillClipRect(in: CGRect(origin: .zero, size: size), menuBarHeight: 0).isEmpty)
        }
    }

    private let bounds = CGRect(x: 0, y: 0, width: 1, height: 6)

    private func bitmap() throws -> CGContext {
        let context = try #require(CGContext(
            data: nil, width: 1, height: 6, bitsPerComponent: 8, bytesPerRow: 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue))
        context.clear(bounds)
        return context
    }

    private func still() throws -> CGImage {
        let source = try bitmap()
        source.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
        source.fill(CGRect(x: 0, y: 4, width: 1, height: 2))
        source.setFillColor(red: 0, green: 1, blue: 0, alpha: 1)
        source.fill(CGRect(x: 0, y: 2, width: 1, height: 2))
        source.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
        source.fill(CGRect(x: 0, y: 0, width: 1, height: 2))
        return try #require(source.makeImage())
    }

    /// One ARGB pixel per row, from top to bottom.
    private func pixels(_ context: CGContext) throws -> [UInt32] {
        let data = try #require(context.data)
        return (0..<context.height).map { data.load(fromByteOffset: $0 * context.bytesPerRow, as: UInt32.self) }
    }

    @Test func clipsWithoutScalingAndRestoresTheClipForHighlights() throws {
        let context = try bitmap()
        let image = try still()
        let red: UInt32 = 0xFFFF0000
        let green: UInt32 = 0xFF00FF00
        let blue: UInt32 = 0xFF0000FF
        Geometry.drawStill(image, in: bounds, menuBarHeight: 2, into: context)
        #expect(try pixels(context) == [0, 0, green, green, blue, blue])

        context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        context.fill(CGRect(x: 0, y: 5, width: 1, height: 1))
        #expect(try pixels(context) == [0xFFFFFFFF, 0, green, green, blue, blue])

        context.clear(bounds)
        Geometry.drawStill(image, in: bounds, menuBarHeight: 0, into: context)
        #expect(try pixels(context) == [red, red, green, green, blue, blue])
    }

    @Test(arguments: [CGFloat(6), 7])
    func skipsDrawingWhenMenuBarCoversBounds(menuBarHeight: CGFloat) throws {
        #expect(Geometry.stillClipRect(in: bounds, menuBarHeight: menuBarHeight).isEmpty)
        let context = try bitmap()
        Geometry.drawStill(try still(), in: bounds, menuBarHeight: menuBarHeight, into: context)
        #expect(try pixels(context) == [0, 0, 0, 0, 0, 0])
    }
}
