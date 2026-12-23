import AppKit
import SwiftUI
import DesignKit
import AnnotatorCore

struct AnnotationStatus {
    struct Badge {
        let name: String
        let color: Color
        var spins = false
    }

    let label: String
    let badge: Badge?

    init(_ item: JSON) {
        if item["question"].bool {
            label = "Question"
            badge = Badge(name: "question-mark-circle", color: .kitWarningIcon)
            return
        }
        switch item["status"].string {
        case "in_progress":
            label = "In progress"
            badge = Badge(name: "circle-dashed-dot", color: .kitDynamic(light: 0x3B82F6, dark: 0x3B82F6), spins: true)
        case "todo":
            label = "To do"
            badge = Badge(name: "clock", color: .secondary)
        case "cancelled":
            label = "Cancelled"
            badge = Badge(name: "x-circle", color: .kitErrorText)
        default:
            label = "Done"
            badge = nil
        }
    }
}

struct AnnotationBadgeIcon: View {
    let badge: AnnotationStatus.Badge
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    // Native SwiftPM copies the catalog beside the executable or test bundle without compiling it.
    // AppKit can't resolve those images by name, so read the same SuperHeroicons SVGs directly.
    private static let rawCatalog: URL? = {
        let host = Bundle(for: AppDelegate.self)
        let directory = host.bundleURL.pathExtension == "xctest"
            ? host.bundleURL.deletingLastPathComponent() : host.resourceURL
        guard let url = directory?.appendingPathComponent("DesignKit_DesignKit.bundle"),
              let kit = Bundle(url: url), kit.url(forResource: "Assets", withExtension: "car") == nil else { return nil }
        return kit.url(forResource: "SuperHeroicons", withExtension: "xcassets")
    }()
    private static var images: [String: NSImage] = [:]
    private var rawImage: NSImage? {
        guard let catalog = Self.rawCatalog else { return nil }
        let name = badge.name
        if let image = Self.images[name] { return image }
        let image = NSImage(contentsOf: catalog.appendingPathComponent("hero-\(name).imageset/\(name).svg"))
        Self.images[name] = image
        return image
    }

    var body: some View {
        let spinning = badge.spins && !reduceMotion
        if let rawImage {
            let glyph = Image(nsImage: rawImage).renderingMode(.template).resizable().frame(width: 12, height: 12)
            if spinning {
                glyph.keyframeAnimator(initialValue: 0.0) { content, angle in
                    content.rotationEffect(.degrees(angle))
                } keyframes: { _ in LinearKeyframe(360.0, duration: 1) }
            } else {
                glyph
            }
        } else {
            KitIconImage(named: badge.name, size: 12, scale: 1.0, spinning: spinning)
        }
    }
}

/// The installed app's icon at 26 pt, as in Operator's `AppIconTile`, or a quiet tile when unknown.
struct AnnotationAppIcon: View {
    let bundleId: String
    let status: AnnotationStatus

    /// Keeps misses too, so an app that is not installed is looked up once.
    @MainActor private static var cache: [String: NSImage?] = [:]
    private var image: NSImage? {
        if let image = Self.cache[bundleId] { return image }
        let url = bundleId.isEmpty ? nil : NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId)
        let image = url.map { NSWorkspace.shared.icon(forFile: $0.path) }
        Self.cache[bundleId] = image
        return image
    }
    var body: some View {
        Group {
            if let image {
                // macOS icons carry a margin around their shape; fill the tile with the shape.
                Image(nsImage: image).resizable().interpolation(.high).scaledToFit().scaleEffect(1.18)
            } else {
                ZStack {
                    RoundedRectangle(cornerRadius: 26 * 0.24, style: .continuous).fill(Color.kitTile)
                    KitIconImage(.allItems, size: 13).foregroundStyle(.secondary)
                }
            }
        }
        .frame(width: 26, height: 26)
        // Punch through the icon alone so the row's translucent hover or selection shows through.
        .overlay(alignment: .topTrailing) {
            if status.badge != nil {
                Circle().fill(.white).frame(width: 16, height: 16).offset(x: 5, y: -5).blendMode(.destinationOut)
            }
        }
        .compositingGroup()
        .overlay(alignment: .topTrailing) {
            if let badge = status.badge {
                AnnotationBadgeIcon(badge: badge)
                    .foregroundStyle(badge.color)
                    .frame(width: 16, height: 16).offset(x: 5, y: -5)
            }
        }
        .help(status.label)
        .accessibilityHidden(true)
    }
}
