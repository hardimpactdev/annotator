import AppKit
import Darwin
import Foundation

/// Lightweight macOS bundle update detector for silent in-place `.app` swaps (Orbit `macos.app_install`).
///
/// Captures the launch-time `.app` bundle path and `AnnotatorCommit` once at startup, before any
/// atomic `rename(2)` swap replaces the bundle on disk. Polls `<installURL>/Contents/Info.plist`
/// off the main thread every 30 seconds and surfaces an update only when BOTH the launch commit
/// and on-disk commit are valid 40-character lowercase hex SHAs and differ.
///
/// Local dev runs (missing or invalid `AnnotatorCommit`) are a clean no-op.
struct BundleVersionInfo: Equatable, Sendable {
    /// Validated 40-character lowercase hexadecimal Git commit SHA.
    let commit: String
    let bundleIdentifier: String?
    let shortVersion: String?
    let bundleVersion: String?
}

struct AvailableUpdate: Equatable, Sendable {
    let installURL: URL
    let newCommit: String
    let newShortVersion: String?
    let newBundleVersion: String?

    var shortCommit: String { String(newCommit.prefix(7)) }

    var helpText: String {
        if let version = newShortVersion, !version.isEmpty {
            return "Update ready (v\(version) · \(shortCommit)) — Click to restart"
        }
        return "Update ready (\(shortCommit)) — Click to restart"
    }
}

struct RunningBundle: Equatable, Sendable {
    static let commitPlistKey = "AnnotatorCommit"

    let installURL: URL
    let runningCommit: String
    let runningBundleIdentifier: String?
    let runningShortVersion: String?

    /// Returns true iff `raw` is an exact 40-character lowercase hexadecimal Git commit SHA.
    static func isValidCommitSHA(_ raw: String) -> Bool {
        let bytes = Array(raw.utf8)
        guard bytes.count == 40 else { return false }
        return bytes.allSatisfy { b in
            (b >= 48 && b <= 57) || (b >= 97 && b <= 102)
        }
    }

    /// Reads `<bundleURL>/Contents/Info.plist`, rejecting symlinked bundle, `Contents/`, or `Info.plist`.
    static func readBundleInfo(at bundleURL: URL) -> BundleVersionInfo? {
        guard isNonSymlinkDirectory(bundleURL) else { return nil }
        let contentsURL = bundleURL.appendingPathComponent("Contents", isDirectory: true)
        guard isNonSymlinkDirectory(contentsURL) else { return nil }
        let plistURL = contentsURL.appendingPathComponent("Info.plist", isDirectory: false)
        guard isNonSymlinkRegularFile(plistURL) else { return nil }

        guard let data = try? Data(contentsOf: plistURL),
              let raw = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil),
              let dict = raw as? [String: Any],
              let commit = dict[commitPlistKey] as? String,
              isValidCommitSHA(commit)
        else {
            return nil
        }

        let bundleIdentifier = (dict["CFBundleIdentifier"] as? String)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }
        let shortVersion = (dict["CFBundleShortVersionString"] as? String)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }
        let bundleVersion = (dict["CFBundleVersion"] as? String)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }

        return BundleVersionInfo(
            commit: commit,
            bundleIdentifier: bundleIdentifier,
            shortVersion: shortVersion,
            bundleVersion: bundleVersion
        )
    }

    /// Captures the canonical `.app` path and launch-time commit SHA once at app startup.
    /// Rejects symlinked `.app` bundles, non-`.app` paths, and dev builds without a valid `AnnotatorCommit`.
    static func detectAtLaunch(bundleURL: URL = Bundle.main.bundleURL) -> RunningBundle? {
        guard bundleURL.pathExtension == "app" else { return nil }
        guard isNonSymlinkDirectory(bundleURL) else { return nil }

        // Resolve parent path symlinks (e.g. /var -> /private/var) without following a symlinked `.app`.
        let parent = bundleURL.deletingLastPathComponent().resolvingSymlinksInPath()
        let canonicalURL = parent.appendingPathComponent(bundleURL.lastPathComponent, isDirectory: true)
        guard let info = readBundleInfo(at: canonicalURL) else { return nil }

        return RunningBundle(
            installURL: canonicalURL,
            runningCommit: info.commit,
            runningBundleIdentifier: info.bundleIdentifier,
            runningShortVersion: info.shortVersion
        )
    }

    /// Re-reads `<installURL>/Contents/Info.plist` on disk and returns an `AvailableUpdate` when
    /// a different valid 40-hex commit is installed for the same bundle identifier.
    func checkForUpdate() -> AvailableUpdate? {
        guard let onDisk = Self.readBundleInfo(at: installURL) else { return nil }
        if let runningID = runningBundleIdentifier, onDisk.bundleIdentifier != runningID {
            return nil
        }
        guard onDisk.commit != runningCommit else { return nil }
        return AvailableUpdate(
            installURL: installURL,
            newCommit: onDisk.commit,
            newShortVersion: onDisk.shortVersion,
            newBundleVersion: onDisk.bundleVersion
        )
    }

    static func isNonSymlinkDirectory(_ url: URL) -> Bool {
        var st = stat()
        guard lstat(url.path, &st) == 0 else { return false }
        return (st.st_mode & S_IFMT) == S_IFDIR
    }

    static func isNonSymlinkRegularFile(_ url: URL) -> Bool {
        var st = stat()
        guard lstat(url.path, &st) == 0 else { return false }
        return (st.st_mode & S_IFMT) == S_IFREG
    }
}

@MainActor @Observable final class UpdateWatcher {
    static let defaultPollInterval: Duration = .seconds(30)

    private(set) var availableUpdate: AvailableUpdate?
    private(set) var restarting = false

    private let runningBundle: RunningBundle?
    private let pollInterval: Duration
    private let relaunchHandler: @MainActor (URL, pid_t) throws -> Void
    private let terminateHandler: @MainActor () -> Void
    @ObservationIgnored private var pollTask: Task<Void, Never>?

    init(
        runningBundle: RunningBundle? = RunningBundle.detectAtLaunch(),
        pollInterval: Duration = UpdateWatcher.defaultPollInterval,
        relaunchHandler: @escaping @MainActor (URL, pid_t) throws -> Void = UpdateWatcher.spawnRelaunchAfterExit,
        terminateHandler: @escaping @MainActor () -> Void = { NSApp.terminate(nil) }
    ) {
        self.runningBundle = runningBundle
        self.pollInterval = pollInterval
        self.relaunchHandler = relaunchHandler
        self.terminateHandler = terminateHandler
    }

    var isWatchingSupported: Bool { runningBundle != nil }

    func start() {
        guard let bundle = runningBundle, pollTask == nil else { return }
        let interval = pollInterval
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                let update = await Task.detached(priority: .utility) {
                    bundle.checkForUpdate()
                }.value
                guard let self, !Task.isCancelled else { return }
                if self.availableUpdate != update {
                    self.availableUpdate = update
                }
                try? await Task.sleep(for: interval)
            }
        }
    }

    func stop() {
        pollTask?.cancel()
        pollTask = nil
    }

    func checkNow() async {
        guard let bundle = runningBundle else {
            availableUpdate = nil
            return
        }
        let update = await Task.detached(priority: .utility) {
            bundle.checkForUpdate()
        }.value
        if availableUpdate != update {
            availableUpdate = update
        }
    }

    /// Spawns a detached relaunch helper and terminates the running process.
    /// Guarded against double-click re-entry and re-validates that the target bundle is not a symlink.
    @discardableResult
    func restart() throws -> Bool {
        guard !restarting, let update = availableUpdate, runningBundle != nil else { return false }
        guard RunningBundle.isNonSymlinkDirectory(update.installURL) else { return false }
        restarting = true
        let wasPolling = pollTask != nil
        stop()
        do {
            try relaunchHandler(update.installURL, getpid())
            terminateHandler()
            return true
        } catch {
            restarting = false
            if wasPolling { start() }
            throw error
        }
    }

    /// Detached `/bin/sh` helper that waits for `currentPID` to exit cleanly (up to 15 s) and then
    /// opens a fresh instance of `bundleURL` via `/usr/bin/open -n`.
    static let relaunchScript = """
    trap '' HUP
    pid="$1"; app="$2"; i=0
    while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 300 ]; do
      sleep 0.05; i=$((i + 1))
    done
    if ! kill -0 "$pid" 2>/dev/null; then
      exec /usr/bin/open -n "$app"
    fi
    """

    static func spawnRelaunchAfterExit(bundleURL: URL, currentPID: pid_t) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", relaunchScript, "_", String(currentPID), bundleURL.path]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
    }
}
