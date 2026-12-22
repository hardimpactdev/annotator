import AppKit
import Carbon
import Testing
import AnnotatorCore
@testable import AnnotatorApp

@MainActor private final class FakeSystem {
    var front: pid_t? = 42
    var running: Set<pid_t> = [42]
    var status: OSStatus = noErr
    var posts: [(Notification.Name, [String: Int])] = []
    var unregistered = 0
    var focusUpdate: (@MainActor (ViewerFocus?) -> Void)?
    var system: HotkeySystem {
        HotkeySystem(
            register: { [unowned self] _, _ in (status, status == noErr ? OpaquePointer(bitPattern: 0x1) : nil) },
            unregister: { [unowned self] _ in unregistered += 1 },
            post: { [unowned self] name, info in posts.append((name, info)) },
            frontmost: { [unowned self] in front },
            isRunning: { [unowned self] in running.contains($0) },
            observeFocus: { [unowned self] in focusUpdate = $0 })
    }
}

@MainActor private func harness() -> (FakeSystem, Hotkeys, () -> [Int], () -> Int) {
    let fake = FakeSystem(); var captures: [Int] = []; var cancels = 0
    let keys = Hotkeys(system: fake.system, capture: { captures.append($0) }, cancel: { cancels += 1 }, reportError: { _ in })
    return (fake, keys, { captures }, { cancels })
}

private func chord(_ key: Int, _ mods: Int) -> JSON {
    .object(["slot": .number(1), "keyCode": .number(Double(key)), "modifiers": .number(Double(mods))])
}

@Test func routeNeedsFocusedRunningFrontmostViewer() {
    let c = HotkeyChord(keyCode: 0, modifiers: optionKey | cmdKey)
    let focused = ViewerFocus(focused: true, pid: 42)
    #expect(hotkeyRoute(focus: focused, chord: c, frontmost: 42, isRunning: { _ in true }) == .forward(c))
    #expect(hotkeyRoute(focus: nil, chord: c, frontmost: 42, isRunning: { _ in true }) == .capture)
    #expect(hotkeyRoute(focus: ViewerFocus(focused: false, pid: 42), chord: c, frontmost: 42, isRunning: { _ in true }) == .capture)
    #expect(hotkeyRoute(focus: focused, chord: c, frontmost: 7, isRunning: { _ in true }) == .capture)
    #expect(hotkeyRoute(focus: focused, chord: c, frontmost: 42, isRunning: { _ in false }) == .capture)
    #expect(hotkeyRoute(focus: focused, chord: nil, frontmost: 42, isRunning: { _ in true }) == .capture)
}

@Test func focusParsesNotificationInfo() {
    #expect(ViewerFocus(["focused": true, "pid": 42]) == ViewerFocus(focused: true, pid: 42))
    #expect(ViewerFocus(["focused": false, "pid": 42]) == ViewerFocus(focused: false, pid: 42))
    #expect(ViewerFocus(["focused": true]) == nil)
    #expect(ViewerFocus(nil) == nil)
}

@MainActor @Test func forwardingPostsCurrentChordWithoutCapture() {
    let (fake, keys, captures, _) = harness()
    keys.register(chord(0, optionKey | cmdKey))
    fake.focusUpdate?(ViewerFocus(focused: true, pid: 42))
    keys.press(1)
    #expect(captures().isEmpty)
    #expect(fake.posts.count == 1)
    #expect(fake.posts.first?.0 == Notification.Name("com.nckrtl.annotator.forward-hotkey"))
    #expect(fake.posts.first?.1 == ["keyCode": 0, "modifiers": optionKey | cmdKey])
}

@MainActor @Test func staleOrUnfocusedStateCapturesAsBefore() {
    let (fake, keys, captures, _) = harness()
    keys.register(chord(0, optionKey | cmdKey))
    keys.press(1)                                              // no focus state yet
    fake.focusUpdate?(ViewerFocus(focused: false, pid: 42)); keys.press(1)
    fake.focusUpdate?(ViewerFocus(focused: true, pid: 42)); fake.front = 7; keys.press(1)   // not frontmost
    #expect(captures() == [1, 1, 1])
    #expect(fake.posts.isEmpty)
}

@MainActor @Test func changedShortcutForwardsNewChord() {
    let (fake, keys, _, _) = harness()
    keys.register(chord(0, optionKey | cmdKey))
    keys.register(chord(11, controlKey | shiftKey))
    fake.focusUpdate?(ViewerFocus(focused: true, pid: 42))
    keys.press(1)
    #expect(fake.posts.map(\.1) == [["keyCode": 11, "modifiers": controlKey | shiftKey]])
}

@MainActor @Test func failedRegistrationForwardsNothing() {
    let (fake, keys, captures, _) = harness()
    keys.register(chord(0, optionKey | cmdKey))
    fake.status = OSStatus(eventHotKeyExistsErr)
    keys.register(chord(11, controlKey))
    #expect(keys.chords[1] == nil)
    fake.focusUpdate?(ViewerFocus(focused: true, pid: 42))
    keys.press(1)
    #expect(fake.posts.isEmpty)
    #expect(captures() == [1])
    keys.unregister(1)
    #expect(keys.chords[1] == nil)
}

@MainActor @Test func slotTwoStillCancels() {
    let (fake, keys, captures, cancels) = harness()
    keys.register(chord(0, optionKey | cmdKey))
    keys.register(.object(["slot": .number(2), "keyCode": .number(53), "modifiers": .number(0)]))
    fake.focusUpdate?(ViewerFocus(focused: true, pid: 42))
    keys.press(2)
    #expect(cancels() == 1)
    #expect(captures().isEmpty)
    #expect(fake.posts.isEmpty)
}

@MainActor @Test func capturesLocallyAfterCommanderQuits() {
    let (fake, keys, captures, _) = harness()
    keys.register(chord(0, optionKey | cmdKey))
    fake.focusUpdate?(ViewerFocus(focused: true, pid: 42))
    fake.running = []
    keys.press(1)
    #expect(captures() == [1])
    #expect(fake.posts.isEmpty)
}

@MainActor @Test func activeSelectionAlwaysReceivesTheToggle() {
    let (fake, keys, captures, _) = harness()
    keys.register(chord(0, optionKey | cmdKey))
    keys.register(.object(["slot": .number(2), "keyCode": .number(53), "modifiers": .number(0)]))
    fake.focusUpdate?(ViewerFocus(focused: true, pid: 42))
    keys.press(1)
    #expect(captures() == [1])
    #expect(fake.posts.isEmpty)
}
