import Foundation

/// Page URLs leave the helper in both routing and native metadata.
enum URLSanitizer {
    private static let limit = 1000
    private static let sensitive: Set<String> = [
        "auth", "authorization", "key", "password", "passwd", "pwd", "bearer", "session", "sessionid",
        "sid", "code", "sig", "jwt", "nonce", "state",
    ]
    private static let sensitiveSuffixes = [
        "token", "secret", "signature", "credential", "credentials", "apikey", "accesskey", "privatekey",
    ]

    private static func isSensitive(_ encodedName: String) -> Bool {
        guard let name = encodedName.removingPercentEncoding?
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else { return true }
        let normalized = name.filter { $0 != "-" && $0 != "_" }
        // Keep benign names like "monkey" while recognizing custom keys with a separator.
        return sensitive.contains(normalized) || sensitiveSuffixes.contains(where: normalized.hasSuffix)
            || name.hasSuffix("_key") || name.hasSuffix("-key")
            || name.hasSuffix("_password") || name.hasSuffix("-password")
    }

    static func sanitize(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines),
            var parts = URLComponents(string: value), let scheme = parts.scheme?.lowercased(),
            parts.host?.isEmpty == false || scheme == "file" || (scheme == "about" && parts.path == "blank")
        else { return nil }

        parts.user = nil
        parts.password = nil
        parts.fragment = nil
        // Inspect decoded names, but keep the exact encoding and order of benign parameters.
        if let items = parts.percentEncodedQueryItems {
            let kept = items.filter { !isSensitive($0.name) }
            parts.percentEncodedQueryItems = kept.isEmpty ? nil : kept
        }
        guard let result = parts.string else { return nil }
        if result.count <= limit { return result }

        // Preserve the routing prefix. Drop the whole query before shortening the path.
        parts.query = nil
        guard let route = parts.string else { return nil }
        if route.count <= limit { return route }
        let path = parts.percentEncodedPath
        let available = limit - (route.count - path.count)
        guard available >= 0 else { return nil }
        var prefix = String(path.prefix(available))
        // Back up past a split percent escape or multi-byte UTF-8 character.
        while prefix.removingPercentEncoding == nil { prefix.removeLast() }
        parts.percentEncodedPath = prefix
        return parts.string
    }
}
