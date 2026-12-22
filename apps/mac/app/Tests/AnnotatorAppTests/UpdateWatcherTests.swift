import Foundation
import Testing
@testable import AnnotatorApp

private let commitA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
private let commitB = "0123456789abcdef0123456789abcdef01234567"

private func makeTempDir() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("annotator-updater-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
}

private func writeTestBundle(
    at bundleURL: URL,
    commit: String?,
    bundleID: String = "com.nckrtl.annotator",
    shortVersion: String = "0.1.0",
    bundleVersion: String = "0.1.0"
) throws {
    let contentsURL = bundleURL.appendingPathComponent("Contents", isDirectory: true)
    try FileManager.default.createDirectory(at: contentsURL, withIntermediateDirectories: true)
    var plist: [String: Any] = [
        "CFBundleIdentifier": bundleID,
        "CFBundleShortVersionString": shortVersion,
        "CFBundleVersion": bundleVersion,
    ]
    if let commit {
        plist[RunningBundle.commitPlistKey] = commit
    }
    let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
    try data.write(to: contentsURL.appendingPathComponent("Info.plist"), options: .atomic)
}

@Test func validAndInvalidCommitSHAs() {
    #expect(RunningBundle.isValidCommitSHA(commitA))
    #expect(RunningBundle.isValidCommitSHA(commitB))
    for bad in [
        "",
        "abc123",
        String(repeating: "a", count: 39),
        String(repeating: "a", count: 41),
        String(repeating: "A", count: 40),
        "g" + String(repeating: "a", count: 39),
        " " + String(repeating: "a", count: 39),
        String(repeating: "a", count: 39) + "\n",
    ] {
        #expect(!RunningBundle.isValidCommitSHA(bad), "\(bad)")
    }
}

@Test func devBuildWithoutAnnotatorCommitIsCleanNoOp() throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let appURL = dir.appendingPathComponent("Annotator.app", isDirectory: true)
    try writeTestBundle(at: appURL, commit: nil)
    #expect(RunningBundle.detectAtLaunch(bundleURL: appURL) == nil)

    try writeTestBundle(at: appURL, commit: "not-a-sha")
    #expect(RunningBundle.detectAtLaunch(bundleURL: appURL) == nil)
}

@Test func detectsCommitChangeOnDisk() throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let appURL = dir.appendingPathComponent("Annotator.app", isDirectory: true)
    try writeTestBundle(at: appURL, commit: commitA, shortVersion: "0.1.0")

    let running = try #require(RunningBundle.detectAtLaunch(bundleURL: appURL))
    #expect(running.runningCommit == commitA)
    #expect(running.checkForUpdate() == nil)

    // Same commit returns no update.
    try writeTestBundle(at: appURL, commit: commitA, shortVersion: "0.1.0")
    #expect(running.checkForUpdate() == nil)

    // New valid commit on disk triggers update.
    try writeTestBundle(at: appURL, commit: commitB, shortVersion: "0.1.1")
    let update = try #require(running.checkForUpdate())
    #expect(update.newCommit == commitB)
    #expect(update.shortCommit == "0123456")
    #expect(update.newShortVersion == "0.1.1")
    #expect(update.helpText == "Update ready (v0.1.1 · 0123456) — Click to restart")

    // Foreign bundle identifier is ignored.
    try writeTestBundle(at: appURL, commit: commitB, bundleID: "com.example.other", shortVersion: "0.1.1")
    #expect(running.checkForUpdate() == nil)
}

@Test func rejectsSymlinkedBundleContentsAndInfoPlist() throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let realApp = dir.appendingPathComponent("Real.app", isDirectory: true)
    try writeTestBundle(at: realApp, commit: commitB, shortVersion: "0.2.0")

    // 1. Symlinked .app bundle must be rejected.
    let symlinkApp = dir.appendingPathComponent("Link.app", isDirectory: true)
    try FileManager.default.createSymbolicLink(at: symlinkApp, withDestinationURL: realApp)
    #expect(RunningBundle.readBundleInfo(at: symlinkApp) == nil)
    #expect(RunningBundle.detectAtLaunch(bundleURL: symlinkApp) == nil)

    // 2. Symlinked Contents/ directory must be rejected.
    let symlinkContentsApp = dir.appendingPathComponent("LinkContents.app", isDirectory: true)
    try FileManager.default.createDirectory(at: symlinkContentsApp, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(
        at: symlinkContentsApp.appendingPathComponent("Contents"),
        withDestinationURL: realApp.appendingPathComponent("Contents")
    )
    #expect(RunningBundle.readBundleInfo(at: symlinkContentsApp) == nil)

    // 3. Symlinked Info.plist must be rejected both at launch and during update checks.
    let appURL = dir.appendingPathComponent("Annotator.app", isDirectory: true)
    try writeTestBundle(at: appURL, commit: commitA, shortVersion: "0.1.0")
    let running = try #require(RunningBundle.detectAtLaunch(bundleURL: appURL))

    let plistURL = appURL.appendingPathComponent("Contents/Info.plist")
    try FileManager.default.removeItem(at: plistURL)
    try FileManager.default.createSymbolicLink(
        at: plistURL,
        withDestinationURL: realApp.appendingPathComponent("Contents/Info.plist")
    )
    #expect(RunningBundle.readBundleInfo(at: appURL) == nil)
    #expect(running.checkForUpdate() == nil)
}

@MainActor @Test func watcherPollsAndGuardsRestartAgainstDoubleClick() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let appURL = dir.appendingPathComponent("Annotator.app", isDirectory: true)
    try writeTestBundle(at: appURL, commit: commitA, shortVersion: "0.1.0")
    let running = try #require(RunningBundle.detectAtLaunch(bundleURL: appURL))

    var relaunchedURLs: [URL] = []
    var terminatedCount = 0
    let watcher = UpdateWatcher(
        runningBundle: running,
        pollInterval: .seconds(60),
        relaunchHandler: { url, _ in relaunchedURLs.append(url) },
        terminateHandler: { terminatedCount += 1 }
    )

    #expect(watcher.isWatchingSupported)
    await watcher.checkNow()
    #expect(watcher.availableUpdate == nil)
    #expect(try !watcher.restart())

    try writeTestBundle(at: appURL, commit: commitB, shortVersion: "0.1.2")
    await watcher.checkNow()
    #expect(watcher.availableUpdate?.newCommit == commitB)

    // First restart invokes relaunch + terminate; second click is ignored.
    #expect(try watcher.restart())
    #expect(try !watcher.restart())
    #expect(watcher.restarting)
    #expect(relaunchedURLs == [running.installURL])
    #expect(terminatedCount == 1)
}

@MainActor @Test func watcherIsNoOpWhenLaunchBundleIsNil() async throws {
    var called = false
    let watcher = UpdateWatcher(
        runningBundle: nil,
        relaunchHandler: { _, _ in called = true },
        terminateHandler: { called = true }
    )
    #expect(!watcher.isWatchingSupported)
    watcher.start()
    await watcher.checkNow()
    #expect(watcher.availableUpdate == nil)
    #expect(try !watcher.restart())
    #expect(!called)
}

@MainActor @Test func watcherResumesPollingWhenRelaunchThrows() async throws {
    struct TransientLaunchError: Error {}
    @MainActor final class State {
        var shouldFail = true
        var terminatedCount = 0
    }
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let appURL = dir.appendingPathComponent("Annotator.app", isDirectory: true)
    try writeTestBundle(at: appURL, commit: commitA, shortVersion: "0.1.0")
    let running = try #require(RunningBundle.detectAtLaunch(bundleURL: appURL))

    let state = State()
    let watcher = UpdateWatcher(
        runningBundle: running,
        pollInterval: .milliseconds(20),
        relaunchHandler: { _, _ in
            if state.shouldFail { throw TransientLaunchError() }
        },
        terminateHandler: { state.terminatedCount += 1 }
    )
    defer { watcher.stop() }

    watcher.start()
    try writeTestBundle(at: appURL, commit: commitB, shortVersion: "0.1.2")
    for _ in 0..<50 where watcher.availableUpdate == nil {
        try await Task.sleep(for: .milliseconds(10))
    }
    #expect(watcher.availableUpdate?.newCommit == commitB)

    // Transient failure resets restarting, does not terminate, and resumes polling.
    #expect(throws: TransientLaunchError.self) {
        _ = try watcher.restart()
    }
    #expect(!watcher.restarting)
    #expect(state.terminatedCount == 0)

    // Subsequent on-disk update is still detected by the resumed polling task.
    let commitC = "fedcba9876543210fedcba9876543210fedcba98"
    try writeTestBundle(at: appURL, commit: commitC, shortVersion: "0.1.3")
    for _ in 0..<50 where watcher.availableUpdate?.newCommit != commitC {
        try await Task.sleep(for: .milliseconds(10))
    }
    #expect(watcher.availableUpdate?.newCommit == commitC)

    // Retry succeeds once transient failure clears.
    state.shouldFail = false
    #expect(try watcher.restart())
    #expect(state.terminatedCount == 1)
}
