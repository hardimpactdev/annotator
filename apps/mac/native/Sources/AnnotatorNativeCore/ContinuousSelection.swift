/// Only an explicit exit ends selection. A newer click invalidates older hit tests and crops.
public struct ContinuousSelection {
    public private(set) var active = false
    public private(set) var generation = 0
    private var capturing = false
    private var commentID: String?

    /// The previous editor can close while the next screenshot is still in flight.
    public var commenting: Bool { capturing || commentID != nil }

    public init() {}
    public mutating func begin() { active = true }
    public mutating func invalidateCapture() {
        generation += 1
        capturing = false
    }
    public mutating func pick() -> Int {
        invalidateCapture()
        return generation
    }
    public mutating func selected() { capturing = true }

    /// Keep the previous editor if the new record could not be encoded.
    public mutating func finishCapture(id: String?) {
        capturing = false
        if let id { commentID = id }
    }

    /// Only the editor that closed may release its claim on keyboard focus.
    public mutating func resume(id: String) -> Bool {
        guard id == commentID else { return false }
        commentID = nil
        return !capturing
    }

    public mutating func exit() {
        invalidateCapture()
        commentID = nil
        active = false
    }
}
