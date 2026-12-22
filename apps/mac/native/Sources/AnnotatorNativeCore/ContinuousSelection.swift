/// Only an explicit exit ends selection. A newer click invalidates older hit tests and crops.
public struct ContinuousSelection {
    public private(set) var active = false
    public private(set) var commenting = false
    public private(set) var generation = 0

    public init() {}
    public mutating func begin() { active = true }
    public mutating func pick() -> Int {
        generation += 1
        return generation
    }
    public mutating func selected() { commenting = true }
    public mutating func resume() { commenting = false }
    public mutating func exit() {
        generation += 1
        commenting = false
        active = false
    }
}
