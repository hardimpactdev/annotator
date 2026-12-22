import AnnotatorNativeCore
import AppKit
import ScreenCaptureKit

enum CaptureError: Error, CustomStringConvertible {
    case noDisplay
    case outsideDisplay
    case failed(String)

    var description: String {
        switch self {
        case .noDisplay: "No display contains the annotated area."
        case .outsideDisplay: "The annotated area is outside the display."
        case .failed(let message): message
        }
    }
}

enum Capture {
    struct Result {
        var dataURL: String
        /// The display size in pixels, for `screenSize`.
        var screenSize: CGSize
    }

    /// Exclude the host by default, including panels that appear during capture.
    /// ScreenCaptureKit adds back only the listed windows of excluded apps.
    private static func filter(_ content: SCShareableContent, display: SCDisplay) -> SCContentFilter {
        let hostPID = ProcessInfo.processInfo.environment["ANNOTATOR_HOST_PID"].flatMap(Int32.init)
        func isHost(_ app: SCRunningApplication) -> Bool {
            if let hostPID { return app.processID == hostPID }
            return app.bundleIdentifier == "com.nckrtl.annotator"
        }
        var excluded = content.applications.filter { ourPids.contains($0.processID) }
        var exceptions: [SCWindow] = []
        if let host = content.applications.first(where: isHost)
            ?? content.windows.compactMap(\.owningApplication).first(where: isHost) {
            excluded.append(host)
            exceptions = content.windows.filter {
                WindowRules.includeHostWindow(owner: $0.owningApplication?.processID,
                                              host: host.processID, layer: $0.windowLayer)
            }
        }
        return SCContentFilter(display: display, excludingApplications: excluded, exceptingWindows: exceptions)
    }

    /// Capture only the authorized part of the display that holds the selection's center.
    /// The helper's windows are excluded, so the overlay is not in the image.
    static func capture(_ target: Target) async throws -> Result {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            throw CaptureError.failed("Screen Recording is not available: \(error.localizedDescription)")
        }
        let rect = target.frame
        let center = CGPoint(x: rect.midX, y: rect.midY)
        guard let display = content.displays.first(where: { CGDisplayBounds($0.displayID).contains(center) })
        else { throw CaptureError.noDisplay }
        let bounds = CGDisplayBounds(display.displayID)
        let filter = filter(content, display: display)
        let scale = CGFloat(filter.pointPixelScale)
        guard let source = target.captureRect(on: bounds),
            let pixels = Geometry.pixelRect(of: source, scale: scale, imageSize: Geometry.pixelSize(of: bounds, scale: scale))
        else { throw CaptureError.outsideDisplay }
        let configuration = SCStreamConfiguration()
        configuration.sourceRect = pixels.applying(CGAffineTransform(scaleX: 1 / scale, y: 1 / scale))
        configuration.width = Int(pixels.width)
        configuration.height = Int(pixels.height)
        configuration.showsCursor = false

        let image: CGImage
        do {
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        } catch {
            throw CaptureError.failed("Screen capture failed: \(error.localizedDescription)")
        }
        let mode = CGDisplayCopyDisplayMode(display.displayID)
        let screenSize = CGSize(width: mode?.pixelWidth ?? display.width, height: mode?.pixelHeight ?? display.height)
        return Result(dataURL: try ScreenshotEncoder.dataURL(for: image), screenSize: screenSize)
    }

    /// One display as it looked when annotate mode started.
    struct Still {
        /// Global top-left points.
        var bounds: CGRect
        var image: CGImage
        /// The display size in pixels, for `screenSize`.
        var screenSize: CGSize
    }

    /// Every display, without the helper's overlay.
    static func stills() async throws -> [Still] {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            throw CaptureError.failed("Screen Recording is not available: \(error.localizedDescription)")
        }
        var stills: [Still] = []
        for display in content.displays {
            let filter = filter(content, display: display)
            let bounds = CGDisplayBounds(display.displayID)
            let configuration = SCStreamConfiguration()
            let pixels = Geometry.pixelSize(of: bounds, scale: CGFloat(filter.pointPixelScale))
            configuration.width = Int(pixels.width)
            configuration.height = Int(pixels.height)
            configuration.showsCursor = false
            let image: CGImage
            do {
                image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            } catch {
                throw CaptureError.failed("Screen capture failed: \(error.localizedDescription)")
            }
            let mode = CGDisplayCopyDisplayMode(display.displayID)
            stills.append(Still(
                bounds: bounds, image: image,
                screenSize: CGSize(width: mode?.pixelWidth ?? display.width, height: mode?.pixelHeight ?? display.height)))
        }
        return stills
    }

    /// Use the same bounds for frozen and live captures.
    static func crop(_ target: Target, from stills: [Still]) throws -> Result {
        let rect = target.frame
        let center = CGPoint(x: rect.midX, y: rect.midY)
        guard let still = stills.first(where: { $0.bounds.contains(center) }) else { throw CaptureError.noDisplay }
        let scale = CGFloat(still.image.width) / still.bounds.width
        guard let source = target.captureRect(on: still.bounds),
            let pixels = Geometry.pixelRect(
                of: source, scale: scale, imageSize: CGSize(width: still.image.width, height: still.image.height)),
            let image = still.image.cropping(to: pixels)
        else { throw CaptureError.outsideDisplay }
        return Result(dataURL: try ScreenshotEncoder.dataURL(for: image), screenSize: still.screenSize)
    }
}
