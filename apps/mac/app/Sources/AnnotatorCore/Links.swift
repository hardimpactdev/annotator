import Foundation

/// Commander thread links and pull request URLs from an Orbit receipt. String rules only,
/// so IDs such as `mcp:launch:…` are never read as a host and port.
public enum DeliveryLinks {
    /// The canonical prefix first, then the legacy one Conn still writes.
    static let prefixes = ["orbit://thread/", "conn://thread/"]
    static let maxPart = 256

    /// 1 to 256 characters, with no `/`, whitespace or control characters. `:` is allowed.
    /// `?` and `#` would change what the link opens.
    static func validPart(_ part: Substring.UnicodeScalarView) -> Bool {
        (1...maxPart).contains(part.count) && !part.contains { scalar in
            "/?#".unicodeScalars.contains(scalar) || scalar.properties.isWhitespace
                || scalar.properties.generalCategory == .control
        }
    }

    /// The environment and thread of an `orbit://thread/<env>/<thread>` or
    /// `conn://thread/<env>/<thread>` link. Any other scheme or shape is nil.
    public static func threadParts(_ link: String) -> (environment: String, thread: String)? {
        guard let prefix = prefixes.first(where: { link.unicodeScalars.starts(with: $0.unicodeScalars) }) else { return nil }
        let rest = Substring(link).unicodeScalars.dropFirst(prefix.unicodeScalars.count)
        guard let slash = rest.firstIndex(of: "/") else { return nil }
        let environment = rest[rest.startIndex..<slash], thread = rest[rest.index(after: slash)...]
        guard validPart(Substring.UnicodeScalarView(environment)), validPart(Substring.UnicodeScalarView(thread)) else { return nil }
        return (String(String.UnicodeScalarView(environment)), String(String.UnicodeScalarView(thread)))
    }

    /// The canonical `orbit://thread/<env>/<thread>` form of a valid thread link.
    public static func threadLink(_ link: String) -> String? {
        threadParts(link).map { "orbit://thread/\($0.environment)/\($0.thread)" }
    }

    public static func threadURL(_ link: String) -> URL? {
        threadLink(link).flatMap { URL(string: $0) }
    }

    /// An `https://` URL on a named host without credentials.
    public static func httpsURL(_ link: String) -> URL? {
        guard let parts = URLComponents(string: link), parts.scheme == "https",
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              !host.contains(":"), !host.allSatisfy({ $0.isNumber || $0 == "." }) else { return nil }
        return parts.url
    }
}
