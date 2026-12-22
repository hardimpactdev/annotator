import AppKit
import Carbon
import AnnotatorCore

/// A registered key code and Carbon modifier mask.
struct HotkeyChord: Equatable, Sendable { var keyCode: Int; var modifiers: Int }

/// The latest focus state that Commander's Mac VM viewer announced.
struct ViewerFocus: Equatable, Sendable {
    var focused: Bool; var pid: pid_t
    static let notification = Notification.Name("com.nckrtl.conn.vm-viewer-focus")
    init(focused: Bool, pid: pid_t) { self.focused = focused; self.pid = pid }
    init?(_ info: [AnyHashable: Any]?) {
        guard let focused = (info?["focused"] as? NSNumber)?.boolValue,
              let pid = (info?["pid"] as? NSNumber)?.int32Value, pid > 0 else { return nil }
        self.init(focused: focused, pid: pid)
    }
}

enum HotkeyRoute: Equatable { case capture, forward(HotkeyChord) }

/// Forward the capture chord to Commander only when its focused viewer is the running, frontmost app.
func hotkeyRoute(focus: ViewerFocus?, chord: HotkeyChord?, frontmost: pid_t?, isRunning: (pid_t) -> Bool) -> HotkeyRoute {
    guard let focus, focus.focused, let chord, frontmost == focus.pid, isRunning(focus.pid) else { return .capture }
    return .forward(chord)
}

/// System calls the hotkey path uses. Tests replace them.
struct HotkeySystem {
    static let forwardNotification = Notification.Name("com.nckrtl.annotator.forward-hotkey")
    var register: (_ chord: HotkeyChord, _ slot: Int) -> (OSStatus, EventHotKeyRef?)
    var unregister: (EventHotKeyRef) -> Void
    var post: (Notification.Name, [String: Int]) -> Void
    var frontmost: () -> pid_t?
    var isRunning: (pid_t) -> Bool
    var observeFocus: (@escaping @MainActor (ViewerFocus?) -> Void) -> Void

    @MainActor static let live = HotkeySystem(
        register: { chord, slot in
            var ref: EventHotKeyRef?
            let status = RegisterEventHotKey(UInt32(chord.keyCode), UInt32(chord.modifiers), EventHotKeyID(signature: 0x414E4E4F, id: UInt32(slot)), GetApplicationEventTarget(), 0, &ref)
            return (status, ref)
        },
        unregister: { UnregisterEventHotKey($0) },
        post: { name, info in DistributedNotificationCenter.default().postNotificationName(name, object: nil, userInfo: info, deliverImmediately: true) },
        frontmost: { NSWorkspace.shared.frontmostApplication?.processIdentifier },
        isRunning: { pid in NSRunningApplication(processIdentifier: pid).map { !$0.isTerminated } ?? false },
        observeFocus: { update in
            _ = DistributedNotificationCenter.default().addObserver(forName: ViewerFocus.notification, object: nil, queue: .main) { note in
                let focus = ViewerFocus(note.userInfo)
                MainActor.assumeIsolated { update(focus) }
            }
        })
}

@MainActor final class Hotkeys {
    private let system: HotkeySystem
    private let capture: (Int) -> Void
    private let cancel: () -> Void
    private let reportError: (String?) -> Void
    private var refs: [Int: EventHotKeyRef] = [:]
    private(set) var chords: [Int: HotkeyChord] = [:]
    private(set) var focus: ViewerFocus?
    private var handler: EventHandlerRef?

    convenience init(model: AppModel) {
        self.init(system: .live,
                  capture: { [unowned model] slot in model.act("hotkey_pressed", ["slot": .number(Double(slot))]) },
                  cancel: { [unowned model] in model.cancelComment() },
                  reportError: { [unowned model] message in model.act("hotkey_error", ["message": message.map { .string($0) } ?? .null]) })
        var type = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, event, context in
            guard let event, let context else { return OSStatus(eventNotHandledErr) }
            var id = EventHotKeyID()
            let status = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &id)
            guard status == noErr else { return status }
            let slot = Int(id.id)
            MainActor.assumeIsolated { Unmanaged<Hotkeys>.fromOpaque(context).takeUnretainedValue().press(slot) }
            return noErr
        }, 1, &type, Unmanaged.passUnretained(self).toOpaque(), &handler)
    }

    init(system: HotkeySystem, capture: @escaping (Int) -> Void, cancel: @escaping () -> Void, reportError: @escaping (String?) -> Void) {
        self.system = system; self.capture = capture; self.cancel = cancel; self.reportError = reportError
        system.observeFocus { [weak self] in self?.focus = $0 }
    }

    func press(_ slot: Int) {
        if slot == 2 { cancel(); return }
        if slot == 1, chords[2] == nil, case .forward(let chord) = hotkeyRoute(focus: focus, chord: chords[1], frontmost: system.frontmost(), isRunning: system.isRunning) {
            system.post(HotkeySystem.forwardNotification, ["keyCode": chord.keyCode, "modifiers": chord.modifiers])
            return
        }
        capture(slot)
    }

    func register(_ value: JSON) {
        let slot = value["slot"].int; unregister(slot)
        let chord = HotkeyChord(keyCode: value["keyCode"].int, modifiers: value["modifiers"].int)
        let (status, ref) = system.register(chord, slot)
        if status == noErr, let ref { refs[slot] = ref; chords[slot] = chord }
        else if let ref { system.unregister(ref) }
        if slot == 1 { reportError(status == noErr && ref != nil ? nil : "The shortcut could not be registered (\(status)). Choose another in Settings.") }
    }

    func unregister(_ slot: Int) {
        chords[slot] = nil
        if let ref = refs.removeValue(forKey: slot) { system.unregister(ref) }
    }
}
