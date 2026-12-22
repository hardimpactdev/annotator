import Foundation

/// A projection of the core's current caller session. Only append a transcript
/// once, against the editor's latest text, even when typing overlaps Stop.
public struct Dictation {
    public let id: String
    public private(set) var phase = "idle"
    public private(set) var attempt = 0
    public private(set) var includedAttempt = 0
    public private(set) var error: String?

    public init(id: String = "") { self.id = id }

    public mutating func receive(_ event: JSON, text: inout String) -> Bool {
        let next = event["attempt"].int
        guard !id.isEmpty, event["id"].string == id, next >= attempt, next > includedAttempt else { return false }
        attempt = next
        phase = event["phase"].string
        error = event["error"] == .null ? nil : event["error"].string
        if phase == "idle" {
            includedAttempt = next
            let transcript = event["transcript"].string.trimmingCharacters(in: .whitespacesAndNewlines)
            if !transcript.isEmpty {
                text = [text.trimmingCharacters(in: .whitespacesAndNewlines), transcript]
                    .filter { !$0.isEmpty }.joined(separator: " ")
            }
        }
        return true
    }
}
