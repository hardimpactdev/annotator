import Testing
import Foundation
@testable import AnnotatorNativeCore

@Suite(.serialized) struct OverlayWatchdogTests {
@MainActor @Test func silentOverlayReleasesWithoutHostResponse() async throws {
    var captured = true
    let watchdog = OverlayWatchdog(interval: .milliseconds(20)) { captured = false }
    defer { watchdog.stop() }
    watchdog.activity()
    let deadline = ContinuousClock.now + .seconds(5)
    while captured && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(10))
    }
    #expect(!captured)
}

@MainActor @Test func overlayActivityRenewsAndClosingDisarms() async throws {
    var releases = 0
    let watchdog = OverlayWatchdog(interval: .milliseconds(20)) { releases += 1 }
    watchdog.activity()
    // Let the first deadline pass without racing the renewed deadline.
    watchdog.interval = .seconds(5)
    watchdog.activity()
    try await Task.sleep(for: .milliseconds(100))
    #expect(releases == 0)
    watchdog.interval = .milliseconds(20)
    watchdog.activity()
    watchdog.stop()
    try await Task.sleep(for: .milliseconds(100))
    #expect(releases == 0)
}

@MainActor @Test func blockedMainActorUsesBackgroundBackstop() {
    // Only this test deliberately blocks the actor; the watchdog must not depend on it.
    let released = DispatchSemaphore(value: 0)
    let watchdog = OverlayWatchdog(interval: .milliseconds(20), forceRelease: { released.signal() }) {}
    watchdog.activity()
    let result = released.wait(timeout: .now() + 5)
    watchdog.stop()
    #expect(result == .success)
}

}

@Test func continuousSelectionSurvivesIdleAfterSelectionAndResume() async throws {
    var selection = ContinuousSelection()
    selection.begin()
    let first = selection.pick()
    selection.selected()
    selection.finishCapture(id: "first")
    try await Task.sleep(for: .seconds(16))
    #expect(selection.active && selection.commenting)
    #expect(selection.pick() != first)
    let resumed = selection.resume(id: "first")
    #expect(resumed)
    try await Task.sleep(for: .seconds(16))
    #expect(selection.active && !selection.commenting)
    let pending = selection.pick()
    selection.exit()
    #expect(!selection.active && selection.generation != pending)
}

@Test func lateResumeDuringNextCaptureCannotReleaseKeyboardFocus() {
    var selection = ContinuousSelection()
    selection.begin()
    _ = selection.pick()
    selection.selected()
    selection.finishCapture(id: "first")

    let second = selection.pick()
    selection.selected()
    // Rust finishes submitting the first draft before it receives the second crop.
    let duringCapture = selection.resume(id: "first")
    #expect(!duringCapture)
    #expect(selection.commenting && selection.generation == second)
    selection.finishCapture(id: "second")
    let stale = selection.resume(id: "first")
    #expect(!stale)
    #expect(selection.commenting && selection.generation == second)

    let matched = selection.resume(id: "second")
    #expect(matched)
    #expect(selection.active && !selection.commenting)
    let duplicate = selection.resume(id: "second")
    #expect(!duplicate)
}

@Test func interruptedCapturePreservesOnlyTheOpenEditor() {
    var selection = ContinuousSelection()
    selection.begin()
    _ = selection.pick()
    selection.selected()
    selection.finishCapture(id: "first")
    let pending = selection.pick()
    selection.selected()
    selection.invalidateCapture() // A display change rebuilds the panels.
    #expect(selection.generation != pending && selection.commenting)
    let resumed = selection.resume(id: "first")
    #expect(resumed)
    #expect(!selection.commenting)
    _ = selection.pick()
    selection.selected()
    selection.finishCapture(id: nil)
    #expect(!selection.commenting)
}
