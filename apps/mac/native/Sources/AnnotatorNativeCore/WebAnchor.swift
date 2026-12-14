import CoreGraphics
import Foundation

/// Only a replay client with access to the live document can report an exact match.
public enum ReplayQuality: String, Codable, Sendable {
    case exact, approximate, unanchored
}

/// Version 1 of the wire format in docs/surfaces.md. All measured coordinates are CSS pixels.
public struct WebAnchor: Codable, Equatable, Sendable {
    public struct ConnAnchor: Codable, Equatable, Sendable {
        public var v: Int
        public var selector: String
        public var fx, fy: Double
    }

    public struct Region: Codable, Equatable, Sendable {
        public var rx, ry, rw, rh: Double
    }

    public var version: Int
    public var pathname: String
    public var selector: String?
    public var shadowPath, framePath: [String]?
    public var boundingBox: DOMInfo.Rect
    public var x, y, fx, fy: Double
    public var scrollX, scrollY, viewportWidth, viewportHeight: Double
    public var isFixed: Bool
    public var connAnchor: ConnAnchor?
    public var region: Region?
    public var viewportOnly: Bool?
    public var tag, text: String?
    public var modal: Bool?

    /// Never trust a second selector from metadata. Derive it from the verified path.
    var validated: WebAnchor? {
        let box = boundingBox
        let paths = (framePath ?? []) + (shadowPath ?? []) + [selector].compactMap { $0 }
        guard version == 1, pathname.hasPrefix("/"), !pathname.contains("?"), !pathname.contains("#"),
            !pathname.contains("\\"), pathname.rangeOfCharacter(from: .controlCharacters) == nil,
            paths.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
            [x, y, fx, fy, scrollX, scrollY, viewportWidth, viewportHeight,
                box.x, box.y, box.width, box.height].allSatisfy({ $0.isFinite }),
            (0...100).contains(x), (0...1).contains(fx), (0...1).contains(fy),
            viewportWidth > 0, viewportHeight > 0, box.width > 0, box.height > 0
        else { return nil }
        if let region {
            guard region.rx >= 0, region.ry >= 0, region.rw > 0, region.rh > 0,
                region.rx + region.rw <= 1.000001, region.ry + region.rh <= 1.000001 else { return nil }
        }
        var result = self
        result.connAnchor = nil
        if let selector, framePath?.isEmpty != false, region == nil, viewportOnly != true {
            let path = ((shadowPath ?? []) + [selector]).joined(separator: " >>> ")
            result.connAnchor = ConnAnchor(v: 1, selector: path, fx: fx, fy: fy)
        }
        return result
    }
}

extension Target {
    /// Preserve screen evidence separately. A region never inherits the element at its midpoint.
    func captureAnchor(path: String?) -> WebAnchor? {
        let measured = webAnchor?.validated
        guard let pathname = path ?? measured?.pathname, pathname.hasPrefix("/") else { return nil }
        if let measured {
            guard measured.pathname == pathname else { return nil }
            if mode == .element { return measured.region == nil ? measured : nil }
        }
        guard mode != .window, let area = surface?.frame ?? webArea, Geometry.isUsable(area) else { return nil }
        let visible = frame.intersection(area)
        guard !visible.isEmpty else { return nil }
        let region = WebAnchor.Region(
            rx: (visible.minX - area.minX) / area.width, ry: (visible.minY - area.minY) / area.height,
            rw: visible.width / area.width, rh: visible.height / area.height)
        let width = measured?.viewportWidth ?? area.width
        let height = measured?.viewportHeight ?? area.height
        let box = DOMInfo.Rect(x: region.rx * width, y: region.ry * height,
            width: region.rw * width, height: region.rh * height)
        let point = mode == .region ? nil : clickPoint
        let fx = point.map { min(1, max(0, ($0.x - visible.minX) / visible.width)) } ?? 0.5
        let fy = point.map { min(1, max(0, ($0.y - visible.minY) / visible.height)) } ?? 0.5
        let scrollY = measured?.scrollY ?? 0
        return WebAnchor(
            version: 1, pathname: pathname, boundingBox: box,
            x: (region.rx + fx * region.rw) * 100, y: box.y + fy * box.height + scrollY,
            fx: fx, fy: fy, scrollX: measured?.scrollX ?? 0, scrollY: scrollY,
            viewportWidth: width, viewportHeight: height, isFixed: false,
            region: mode == .region ? region : nil,
            viewportOnly: measured == nil ? true : measured?.viewportOnly
        ).validated
    }
}
