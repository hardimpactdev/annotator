import SwiftUI
import AppKit
import Testing
import AnnotatorCore
@testable import AnnotatorApp

@MainActor private func key(_ code: UInt16 = 0, flags: NSEvent.ModifierFlags = []) -> NSEvent {
    NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0,
        windowNumber: 0, context: nil, characters: "a", charactersIgnoringModifiers: "a", isARepeat: false, keyCode: code)!
}
@MainActor private func click() -> NSEvent {
    NSEvent.mouseEvent(with: .leftMouseDown, location: .zero, modifierFlags: [], timestamp: 0,
        windowNumber: 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
}

@MainActor @Test func recorderPassesPlainTypingOnAndStops() {
    let recorder = ShortcutRecorder(); var changes: [Bool] = []; var selected = false
    for flags: NSEvent.ModifierFlags in [[], [.shift]] {
        recorder.start(changed: { changes.append($0) }, selected: { _, _ in selected = true })
        let event = key(flags: flags)
        #expect(recorder.handle(event) === event)
        #expect(!recorder.recording)
    }
    #expect(changes == [true, false, true, false])
    #expect(!selected)
}

@MainActor @Test func recorderEndsOnClickDeactivationAndStop() {
    let recorder = ShortcutRecorder()
    for end in ["click", "deactivate", "stop"] {
        var changes: [Bool] = []
        recorder.start(changed: { changes.append($0) }, selected: { _, _ in Issue.record("Unexpected shortcut") })
        switch end {
        case "click": let event = click(); #expect(recorder.handle(event) === event)
        case "deactivate": NotificationCenter.default.post(name: NSApplication.didResignActiveNotification, object: nil)
        default: recorder.stop()
        }
        #expect(!recorder.recording)
        #expect(changes == [true, false])
        let event = key(flags: [.command])
        #expect(recorder.handle(event) === event)
    }
}

@MainActor @Test func recorderConsumesOnlyEscapeOrAValidShortcut() {
    let recorder = ShortcutRecorder(); var shortcut: (UInt16, Int)?
    recorder.start(changed: { _ in }, selected: { shortcut = ($0, $1) })
    #expect(recorder.handle(key(flags: [.control, .option, .shift])) == nil)
    #expect(shortcut?.0 == 0)
    #expect(shortcut?.1 == 6656)
    #expect(!recorder.recording)
    shortcut = nil
    recorder.start(changed: { _ in }, selected: { shortcut = ($0, $1) })
    #expect(recorder.handle(key(53)) == nil)
    #expect(shortcut == nil)
    #expect(!recorder.recording)
}

@MainActor @Test func clickOnTheRecordButtonStopsWithoutRestarting() {
    let recorder = ShortcutRecorder()
    recorder.toggle(changed: { _ in }, selected: { _, _ in })
    #expect(recorder.recording)
    // The click's mouse down ends recording; the button's action then runs on mouse up.
    _ = recorder.handle(click())
    recorder.toggle(changed: { _ in }, selected: { _, _ in })
    #expect(!recorder.recording)
    recorder.toggle(changed: { _ in }, selected: { _, _ in })
    #expect(recorder.recording)
    recorder.toggle(changed: { _ in }, selected: { _, _ in })
    #expect(!recorder.recording)
}

@MainActor @Test func cancelledHasItsOwnFinishedStatus() {
    let status = { (value: String) in AnnotationStatus(.object(["status": .string(value)])) }
    #expect(status("cancelled").label == "Cancelled")
    #expect(status("cancelled").badge?.name == "x-circle")
    #expect(status("in_progress").label == "In progress")
    #expect(status("todo").label == "To do")
    #expect(status("done").label == "Done")
    #expect(AnnotationStatus(.object(["status": .string("todo"), "question": .bool(true)])).label == "Question")
}

@MainActor @Test func cachedTimestampsMatchAFreshFormatter() {
    for zone in ["UTC", "Asia/Tokyo", "UTC"] {
        var calendar = Calendar(identifier: .gregorian); calendar.timeZone = TimeZone(identifier: zone)!
        let now = Date(timeIntervalSince1970: 1_791_400_000)
        let fresh = DateFormatter(); fresh.calendar = calendar; fresh.timeZone = calendar.timeZone; fresh.setLocalizedDateFormatFromTemplate("jmm")
        let today = now.addingTimeInterval(-60), yesterday = now.addingTimeInterval(-86_400), older = now.addingTimeInterval(-5 * 86_400)
        #expect(MenuAnnotationRow.timestamp(today.timeIntervalSince1970 * 1000, now: now, calendar: calendar) == fresh.string(from: today))
        #expect(MenuAnnotationRow.timestamp(yesterday.timeIntervalSince1970 * 1000, now: now, calendar: calendar) == fresh.string(from: yesterday) + " - Yesterday")
        let day = DateFormatter(); day.locale = Locale(identifier: "en_US_POSIX"); day.timeZone = calendar.timeZone; day.dateFormat = "yyyy-MM-dd"
        #expect(MenuAnnotationRow.timestamp(older.timeIntervalSince1970 * 1000, now: now, calendar: calendar) == fresh.string(from: older) + " - " + day.string(from: older))
        #expect(MenuAnnotationRow.timestamp(0, now: now, calendar: calendar) == "")
    }
}

@MainActor @Test func batchControlsAndScreenshotChoiceAreScopedToTheEditor() async {
    let model = AppModel()
    model.demo = true
    let row: JSON = .object(["projectId": .string("shop")])
    model.state["delivery"] = .object(["projects": .array([row])])
    #expect(model.batches.isEmpty)
    model.state["delivery"]["external"] = .bool(true)
    #expect(model.batches == [row])
    model.page = "project:another"
    #expect(model.batches.isEmpty)
    var calls: [String] = []
    model.demoRequest = { command, args in
        calls.append(command)
        #expect(args["excludeScreenshot"] == .bool(true))
        throw BridgeError("Disk full")
    }
    model.comment = "Keep this draft"
    model.excludeScreenshot = true
    await model.submit()?.value
    #expect(calls == ["submit_comment"])
    #expect(model.commentError == "Disk full")
    #expect(model.comment == "Keep this draft")
    model.event("comment-opened", .null)
    #expect(!model.excludeScreenshot)
}

@MainActor @Test func batchCommandsCarryTheSelectedDestination() async {
    let model = AppModel()
    model.demo = true
    let destination: JSON = .object(["processorId": .string("mock"), "destinationKey": .string("one")])
    model.state["delivery"] = .object(["destination": destination])
    var actions = Set<String>()
    model.demoRequest = { command, arguments in
        #expect(command == "batch_control")
        #expect(arguments["destination"] == destination)
        #expect(arguments["projectId"] == .string("project"))
        actions.insert(arguments["action"]?.string ?? "")
        return .null
    }
    model.batchControl("sendNow", projectID: .string("project"))
    model.batchControl("pause", projectID: .string("project"), paused: true)
    for _ in 0..<20 where actions.count < 2 { await Task.yield() }
    #expect(actions == ["pause", "sendNow"])
}

@MainActor @Test func deliveryControlsFitTheLibraryColumnInBothStates() {
    let model = AppModel()
    model.demo = true
    for paused in [true, false] {
        let batch: JSON = .object(["projectId": .string("project"), "name": .string("Store"),
            "paused": .bool(paused), "pending": .number(2), "ready": .number(2),
            "deadline": .number((Date().timeIntervalSince1970 + 300) * 1000)])
        let view = NSHostingView(rootView: BatchControls(model: model, batch: batch))
        #expect(view.fittingSize.width <= 268)
        #expect(view.fittingSize.height > 44)
    }
}

@MainActor @Test func detailUsesWindowTitleBeforePagePath() {
    var item: JSON = .object(["pathname": .string("/console")])
    func windowRow() -> String? {
        AnnotationDetail.properties(item).first { $0.0 == "Window" }?.1
    }
    #expect(windowRow() == "/console")
    item["native"]["window"]["title"] = .string("   ")
    #expect(windowRow() == "/console")
    item["native"]["window"]["title"] = .string("Workspace")
    #expect(windowRow() == "Workspace")
}

/// The settings Rust returns by default: standalone Local + MCP.
private let defaultSettings: JSON = .object([
    "processor": .object(["processorId": .string("local"), "destinationKey": .string("")]),
    "serverURL": .string("http://127.0.0.1:29703/annotations"),
    "operatorEnabled": .bool(true), "operatorAutoStart": .bool(true),
    "hotkey": .object(["keyCode": .number(0), "modifiers": .number(2304)]),
])

@Test func serverSettingsFollowTheSavedEndpoint() {
    #expect(defaultSettings["serverAutoStart"] == .null)
    let remote = ServerSetting(.null)
    #expect(remote.status == "Remote")
    #expect(remote.mcpURL == nil)
    #expect(!remote.hasLog)
    let url = "http://127.0.0.1:39871/mcp"
    var local: JSON = .object(["mcpURL": .string(url), "running": .bool(false)])
    #expect(ServerSetting(local).status == "Starting…")
    local["error"] = .string("Port 39871 is in use.")
    local["hasLog"] = .bool(true)
    let failed = ServerSetting(local)
    #expect(failed.status == "Retrying")
    #expect(failed.error == "Port 39871 is in use.")
    #expect(failed.hasLog)
    local["running"] = .bool(true)
    local["error"] = .null
    let running = ServerSetting(local)
    #expect(running.status == "Running")
    #expect(running.error == nil)
    #expect(running.mcpURL == url)
}

@Test func chromeSettingsFollowTheSetup() {
    #expect(ChromeSetting(.null).status == "Checking…")
    #expect(!ChromeSetting(.null).canSetUp)
    var value: JSON = .object(["installed": .bool(false), "available": .bool(true), "current": .bool(false), "connected": .bool(false),
        "extensionPath": .string("/tmp/home/chrome-bridge/extension"), "extensionId": .string("lbhplkaeoeipncdppddllemhfhhejjol")])
    let off = ChromeSetting(value)
    #expect(off.status == "Not set up")
    #expect(off.canSetUp && !off.installed)
    #expect(off.detail == nil)
    value["installed"] = .bool(true)
    let outdated = ChromeSetting(value)
    #expect(outdated.status == "Needs update")
    #expect(outdated.canSetUp && outdated.installed)
    value["current"] = .bool(true)
    let ready = ChromeSetting(value)
    #expect(ready.status == "Set up")
    #expect(!ready.canSetUp)
    #expect(ready.detail == "Extension ID lbhplkaeoeipncdppddllemhfhhejjol")
    #expect(ready.folder == "/tmp/home/chrome-bridge/extension")
    value["connected"] = .bool(true)
    #expect(ChromeSetting(value).status == "Connected")
    value["error"] = .string("Could not write the manifest.")
    #expect(ChromeSetting(value).detail == "Could not write the manifest.")
    let unavailable = ChromeSetting(.object(["installed": .bool(false), "available": .bool(false)]))
    #expect(unavailable.status == "Not in this build")
    #expect(!unavailable.canSetUp)
    #expect(unavailable.detail == "This build has no Chrome extension.")
}

/// Settings stays open while the user pauses Chrome, then loads the extension again.
@MainActor @Test func chromeStatusFollowsChromeWhileSettingsStaysOpen() async throws {
    let model = AppModel()
    model.demo = true
    var connected = true
    var reads = 0
    model.demoRequest = { command, args in
        #expect(command == "chrome_extension")
        #expect(args == ["action": .string("status")])
        reads += 1
        return .object(["installed": .bool(true), "available": .bool(true), "current": .bool(true),
                        "connected": .bool(connected), "extensionId": .string("lbhplkaeoeipncdppddllemhfhhejjol")])
    }
    let watch = Task { await model.watchChrome(every: .milliseconds(10)) }
    func waitFor(_ status: String) async {
        for _ in 0..<300 where ChromeSetting(model.chrome).status != status { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(ChromeSetting(model.chrome).status == status)
    }
    await waitFor("Connected")
    connected = false
    await waitFor("Set up")
    connected = true
    await waitFor("Connected")
    watch.cancel()
    await watch.value
    let after = reads
    try await Task.sleep(for: .milliseconds(50))
    #expect(reads == after, "Leaving Settings stops the reads")

    // A failed read keeps the status, says why and does not raise the window.
    model.demoRequest = { _, _ in throw CocoaError(.fileReadNoPermission) }
    await model.refreshChrome()
    #expect(ChromeSetting(model.chrome).status == "Connected")
    #expect(ChromeSetting(model.chrome).detail != nil)
    #expect(model.error == nil)
}

@Test func processorPickerDefaultsToLocalAndShowsNoGateway() throws {
    #expect(ProcessorSetting.id(defaultSettings) == "local")
    #expect(ProcessorSetting.url(defaultSettings) == "")
    // Settings saved before processors existed, or with an unknown processor, show Local.
    #expect(ProcessorSetting.id(.object([:])) == "local")
    #expect(ProcessorSetting.id(.object(["processor": .object(["processorId": .string("other")])])) == "local")
    let saved = try JSON.decode(JSONEncoder().encode(defaultSettings))
    #expect(saved == defaultSettings)
}

@Test func choosingOrbitSavesOnlyTheGatewayURLAndKeepsOtherSettings() throws {
    var settings = defaultSettings
    ProcessorSetting.choose("orbit", in: &settings)
    #expect(settings["processor"] == .object(["processorId": .string("orbit"), "destinationKey": .string("https://gateway.orbit")]))
    ProcessorSetting.setURL("https://orbit.example.test", in: &settings)
    #expect(ProcessorSetting.url(settings) == "https://orbit.example.test")
    // Switching away and back keeps an edited URL until Local is chosen.
    ProcessorSetting.choose("orbit", in: &settings)
    #expect(ProcessorSetting.url(settings) == "https://orbit.example.test")
    for key in ["serverURL", "operatorEnabled", "operatorAutoStart", "hotkey"] {
        #expect(settings[key] == defaultSettings[key], "\(key)")
    }
    // The bridge payload round-trips through `save_settings` unchanged, with no token fields.
    let loaded = try JSON.decode(JSONEncoder().encode(settings))
    #expect(loaded == settings)
    #expect(Set(loaded["processor"].objectKeys) == ["processorId", "destinationKey"])
}

@Test func choosingLocalRestoresTheStandaloneDefaults() {
    var settings = defaultSettings
    ProcessorSetting.choose("orbit", in: &settings)
    ProcessorSetting.setURL("https://orbit.example.test", in: &settings)
    ProcessorSetting.choose("local", in: &settings)
    #expect(settings == defaultSettings)
    // The URL field does nothing while Local is selected.
    ProcessorSetting.setURL("https://orbit.example.test", in: &settings)
    #expect(settings == defaultSettings)
}

private extension JSON {
    var objectKeys: [String] { if case .object(let value) = self { Array(value.keys) } else { [] } }
}

@MainActor @Test func deliveryDetailsShowSummaryAndOnlySafeLinks() throws {
    let receipt = try JSONDecoder().decode(JSON.self, from: Data("""
        {"taskId":"77","summary":"  Which color?  ","threadLink":"conn://thread/env-1/mcp:launch:cae4",
         "prUrl":"https://github.com/o/r/pull/5","instanceUrl":"http://instance.test"}
        """.utf8))
    let links = DeliveryDetails.links(receipt)
    #expect(links.summary == "Which color?")
    #expect(links.commander?.absoluteString == "orbit://thread/env-1/mcp:launch:cae4")
    #expect(links.pullRequest?.absoluteString == "https://github.com/o/r/pull/5")
    let unsafe = try JSONDecoder().decode(JSON.self, from: Data("""
        {"taskId":"77","summary":" ","threadLink":"javascript:alert(1)","prUrl":"http://github.com/o/r/pull/5"}
        """.utf8))
    let none = DeliveryDetails.links(unsafe)
    #expect(none.summary == nil && none.commander == nil && none.pullRequest == nil)
    #expect(DeliveryDetails.links(.null).commander == nil)
}

@MainActor @Test func handoffIgnoresOldRepliesAndNoticesDoNotActivateLibrary() {
    let model = AppModel()
    model.demo = true
    var opened = false
    model.showWindow = { opened = true }
    model.event("comment-opened", .object(["id": .string("one")]))
    model.comment = "First"
    model.excludeScreenshot = true
    model.event("comment-opened", .object(["id": .string("two")]))
    #expect(!model.excludeScreenshot && model.comment.isEmpty)
    model.comment = "Second"
    model.event("dictation", .object(["id": .string("two"), "attempt": .number(1), "phase": .string("recording")]))
    model.event("dictation", .object(["id": .string("one"), "attempt": .number(1), "phase": .string("idle"), "transcript": .string("late")]))
    model.event("background-notice", .string("Earlier dictation failed"))
    #expect(model.comment == "Second" && model.dictation == "recording")
    #expect(!opened && model.error == nil)
}

@MainActor @Test func delayedSubmitErrorCannotReachNextEditor() async {
    let model = AppModel()
    model.demo = true
    model.event("comment-opened", .object(["id": .string("first")]))
    model.comment = "Typed"
    model.excludeScreenshot = true
    model.demoRequest = { command, args in
        #expect(command == "submit_comment")
        #expect(args["id"] == .string("first"))
        #expect(args["text"] == .string("Typed"))
        #expect(args["excludeScreenshot"] == .bool(true))
        model.event("comment-opened", .object(["id": .string("second")]))
        model.comment = "Next"
        throw BridgeError("Late error")
    }
    await model.submit()?.value
    #expect(model.comment == "Next")
    #expect(model.commentError == nil && !model.commentBusy)
    #expect(!model.excludeScreenshot)
    model.event("hide-comment", .null)
    #expect(model.voice.id.isEmpty && model.comment.isEmpty)
}

@MainActor @Test func handoffWritesFinalSnapshotBeforeResettingTheEditor() async throws {
    // Echo notifications over the real bridge as fixture events.
    let script = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: script) }
    try """
    #!/bin/sh
    while IFS= read -r message; do
        printf '{"event":"echo","payload":%s}\\n' "$message"
    done
    """.write(to: script, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: script.path)
    let model = AppModel()
    model.demo = false
    var writes: [JSON] = []
    model.bridge.onEvent = { event, data in
        if event == "echo" { writes.append(data) }
    }
    try model.bridge.start(executable: script)
    defer { model.bridge.stop() }
    model.event("comment-opened", .object(["id": .string("one")]))
    model.comment = "Typed"
    model.event("dictation", .object(["id": .string("one"), "attempt": .number(1),
                                    "phase": .string("idle"), "transcript": .string("spoken")]))
    model.comment += " last edit"
    model.excludeScreenshot = true
    model.event("comment-opened", .object(["id": .string("two")]))
    model.comment = "Next"
    for _ in 0..<200 {
        if writes.last?["args"]["id"].string == "two" { break }
        try await Task.sleep(for: .milliseconds(5))
    }
    let final = writes.filter { $0["args"]["final"].bool }
    #expect(final.count == 1)
    let message = try #require(final.first)
    #expect(message["command"].string == "update_comment")
    #expect(message["args"]["id"].string == "one")
    #expect(message["args"]["text"].string == "Typed spoken last edit")
    #expect(message["args"]["includedAttempt"].int == 1)
    #expect(message["args"]["excludeScreenshot"].bool)
    #expect(writes.last?["args"]["id"].string == "two")
    #expect(writes.last?["args"]["excludeScreenshot"].bool == false)
}
