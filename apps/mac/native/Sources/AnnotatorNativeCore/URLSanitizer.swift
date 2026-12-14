import Foundation

/// Page URLs leave the helper in both routing and native metadata.
enum URLSanitizer {
    private static let sensitive: Set<String> = [
        "auth", "key", "password", "passwd", "pwd", "bearer", "session", "session_id",
        "sid", "code", "sig", "signature", "apikey", "jwt", "nonce", "state",
    ]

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
            let kept = items.filter { item in
                guard let name = item.name.removingPercentEncoding?
                    .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else { return false }
                return !sensitive.contains(name) && !name.hasSuffix("token") && !name.hasSuffix("secret")
                    && !name.hasSuffix("_key") && !name.hasSuffix("_password")
            }
            parts.percentEncodedQueryItems = kept.isEmpty ? nil : kept
        }
        guard let result = parts.string, result.count <= 1000 else { return nil }
        return result
    }
}
