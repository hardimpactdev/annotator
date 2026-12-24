import AppKit
import SwiftUI
import AnnotatorCore

@MainActor @Observable final class AppModel {
    static let shared = AppModel()
    /// Annotate mode leaves Annotator's own windows as they are, so they can be annotated too.
    var state: JSON = .object([:])
    var settings: JSON = .object([:])
    /// The Chrome extension setup, from `chrome_extension`. Null until loaded.
    var chrome: JSON = .null
    var projects: [JSON] = []
    var projectsError = ""
    var projectsSaving = false
    var selectedProjectID = ""
    var selectedProject: JSON? { projects.first { $0["id"].string == selectedProjectID } }
    var items: [JSON] = []
    var page = "all"
    var selected = ""
    /// Rows picked with ⌘- or ⇧-click, for deleting several at once. Cleared by a plain click.
    var marked: Set<String> = []
    var search = ""
    var searching = false
    var error: String? {
        didSet { if error != nil { showWindow?(); window?.makeKeyAndOrderFront(nil); NSApp?.activate() } }
    }
    var comment = "" { didSet { syncDraft() } }
    var excludeScreenshot = false { didSet { syncDraft() } }
    var externalProcessor: Bool { state["delivery"]["external"].bool }
    var batches: [JSON] {
        guard externalProcessor, page != "done" else { return [] }
        return state["delivery"]["projects"].array.filter {
            !page.hasPrefix("project:") || page == "project:" + $0["projectId"].string
        }
    }
    func batchControl(_ action: String, projectID: JSON, paused: Bool = false, timing: JSON = .null) {
        act("batch_control", ["action": .string(action), "projectId": projectID, "paused": .bool(paused),
                              "destination": state["delivery"]["destination"], "timing": timing])
    }
    var target: JSON = .null
    var voice = Dictation()
    var updater = UpdateWatcher()
    var demoDictation: String?
    var dictation: String { demoDictation ?? voice.phase }
    var commentError: String?
    var commentBusy = false
    var isAnnotating: Bool { state["annotating"].bool || state["commentOpen"].bool }
    var missingPermissions: [Permission] { Permission.missing(in: state["permissions"]) }
    var permissionRefreshError: String?
    #if DEBUG
    var demo = ProcessInfo.processInfo.environment["ANNOTATOR_UI_DEMO"] == "1"
    @ObservationIgnored var demoRequest: ((String, [String: JSON]) async throws -> JSON)?
    #else
    let demo = false
    #endif
    @ObservationIgnored let bridge = Bridge()
    @ObservationIgnored var window: NSWindow?
    @ObservationIgnored var showWindow: (() -> Void)?
    @ObservationIgnored var panels: Panels?
    @ObservationIgnored var hotkeys: Hotkeys?
    var selectedItem: JSON? { items.first { $0["id"].string == selected } }
    var pageTitle: String {
        if page == "all" { return "Annotations" }
        if page == "open" { return "Open" }
        if page == "done" { return "Finished" }
        return projects.first { "project:" + $0["id"].string == page }?["name"].string ?? "Annotations"
    }
    var filtered: [JSON] { AnnotationCollection.items(items, page: page, projects: projects, search: search) }
    func start() {
        panels = Panels(model: self); hotkeys = Hotkeys(model: self)
        if demo { Demo.populate(self); return }
        updater.start()
        bridge.onEvent = { [weak self] event, value in self?.event(event, value) }
        do {
            let executable = Bundle.main.resourceURL!.appendingPathComponent("annotator-core")
            var environment = ProcessInfo.processInfo.environment
            environment["ANNOTATOR_HOST_PID"] = String(getpid())
            try bridge.start(executable: executable, environment: environment)
            Task { await load() }
        } catch { self.error = error.localizedDescription }
    }
    func load() async {
        do {
            settings = try await call("get_settings")
            state = try await call("get_state")
            items = try await call("get_queue").array
            await loadProjects()
        } catch { self.error = error.localizedDescription }
    }
    func loadProjects() async {
        do { let value = try await call("get_projects"); projects = value["routes"]["projects"].array; projectsError = value["error"].string }
        catch { projectsError = error.localizedDescription }
    }
    func call(_ command: String, _ args: [String: JSON] = [:]) async throws -> JSON {
        #if DEBUG
        if demo, let demoRequest { return try await demoRequest(command, args) }
        #endif
        if demo { return .null }
        return try await bridge.request(command, .object(args))
    }
    @discardableResult func act(_ command: String, _ args: [String: JSON] = [:]) -> Task<Void, Never> {
        Task {
            do {
                _ = try await call(command, args)
                // The queue refresh owns the items. Retire only the confirmed selection.
                if command == "delete_annotation", case let .string(id) = args["id"] {
                    if page != "projects" { marked.remove(id) }
                    if selected == id { selected = "" }
                }
            } catch { self.error = error.localizedDescription }
        }
    }
    func requestPermission(_ permission: Permission) {
        panels?.menu?.orderOut(nil)
        act("request_permission", ["kind": .string(permission.rawValue)])
    }
    func refreshPermissions() async {
        #if DEBUG
        guard !demo || demoRequest != nil else { return }
        #endif
        do {
            state["permissions"] = try await call("get_permissions")
            permissionRefreshError = nil
        } catch {
            // Background checks must not activate the library over an open comment.
            permissionRefreshError = error.localizedDescription
        }
    }
    /// Activation for the comment field must not also reveal the library.
    /// The comment activates Annotator, which would raise the library over the annotated app.
    /// When the annotation is of Annotator itself, the library stays.
    func hideLibraryForAnnotation() {
        guard target["bundleId"].string != Bundle.main.bundleIdentifier else { return }
        window?.orderOut(nil)
        panels?.menu?.orderOut(nil)
    }
    func navigate(_ page: String, id: String? = nil) {
        self.page = page; search = ""; searching = false
        if let id { selected = id }
        if page.hasPrefix("project:") { selectedProjectID = String(page.dropFirst("project:".count)) }
        panels?.menu?.orderOut(nil); showWindow?(); window?.makeKeyAndOrderFront(nil); NSApp.activate()
    }
    /// The Chrome extension setup: `setup`, `remove` or `reveal`. Errors show in the window.
    func chromeExtension(_ action: String) async {
        guard canCallCore else { return }
        do { chrome = try await call("chrome_extension", ["action": .string(action)]) } catch { self.error = error.localizedDescription }
    }
    /// Reads the Chrome status. A failed read keeps the last status and shows the error in
    /// the group, without raising the window.
    func refreshChrome() async {
        guard canCallCore else { return }
        do { chrome = try await call("chrome_extension", ["action": .string("status")]) }
        catch { chrome["error"] = .string(error.localizedDescription) }
    }
    /// Keeps the Chrome status current while Settings is open, so it follows the user
    /// loading, pausing or closing Chrome. Ends when the task is cancelled.
    func watchChrome(every interval: Duration = .seconds(2)) async {
        while !Task.isCancelled {
            await refreshChrome()
            try? await Task.sleep(for: interval)
        }
    }
    private var canCallCore: Bool {
        #if DEBUG
        return !demo || demoRequest != nil
        #else
        return !demo
        #endif
    }
    func saveSettings() async {
        do { settings = try await call("save_settings", ["settings": settings]) } catch { self.error = error.localizedDescription }
    }
    func restartForUpdate() {
        do { _ = try updater.restart() } catch { self.error = error.localizedDescription }
    }
    func event(_ event: String, _ value: JSON) {
        switch event {
        case "state": state = value
        case "queue": items = value.array
        case "navigate": navigate(value["page"].string, id: value["id"] == .null ? nil : value["id"].string)
        case "onboarding": panels?.permissions()
        case "alert": error = value["title"].string + ": " + value["message"].string
        case "bridge-error":
            clearComment(); hotkeys?.unregister(2); bridge.stop()
            DictationLog.write("overlay-release core-stopped")
            error = value.string
        case "hide-menu": panels?.menu?.orderOut(nil)
        case "comment-opened":
            // The helper may already have started the next recording. Seal
            // the outgoing editor before resetting any of its fields.
            syncDraft(final: true)
            voice = Dictation()
            excludeScreenshot = false
            comment = ""
            commentBusy = false
            target = value
            voice = Dictation(id: value["id"].string)
            commentError = value["captureError"] == .null ? nil : value["captureError"].string
            hideLibraryForAnnotation()
        case "dictation":
            var text = comment
            guard voice.receive(value, text: &text) else { return }
            commentBusy = value["submitting"].bool
            if text != comment { comment = text }
        case "background-notice": panels?.notice(value.string)
        case "show-comment": panels?.showComment(value)
        case "hide-comment": clearComment()
        case "register-hotkey": hotkeys?.register(value)
        case "unregister-hotkey": hotkeys?.unregister(value.int)
        case "quit": NSApp.terminate(nil)
        case "relaunch":
            let url = Bundle.main.bundleURL
            let p = Process(); p.executableURL = URL(fileURLWithPath: "/bin/sh"); p.arguments = ["-c", "sleep 1; /usr/bin/open \"$0\"", url.path]
            do { try p.run(); NSApp.terminate(nil) } catch { self.error = error.localizedDescription }
        default: break
        }
    }
    private var draft: [String: JSON] {
        ["id": .string(voice.id), "text": .string(comment), "excludeScreenshot": .bool(excludeScreenshot),
         "includedAttempt": .number(Double(voice.includedAttempt))]
    }

    private func syncDraft(final: Bool = false) {
        guard !voice.id.isEmpty, !demo else { return }
        var snapshot = draft
        snapshot["final"] = .bool(final)
        do { try bridge.notify("update_comment", .object(snapshot)) }
        catch {
            if final { panels?.notice("Could not save the previous comment.") }
            else { commentError = error.localizedDescription }
        }
    }

    private func clearComment() {
        voice = Dictation()
        panels?.hideComment()
        commentBusy = false
        commentError = nil
        comment = ""
        excludeScreenshot = false
        target = .null
    }

    func cancelComment() {
        // Keep the snapshot until hide-comment in case a handoff is already in the pipe.
        panels?.hideComment()
        if demo { clearComment() }
        act("cancel_comment")
    }

    func startDictation() { sendVoiceCommand("start_dictation") }
    func finishDictation() { sendVoiceCommand("stop_dictation") }

    private func sendVoiceCommand(_ command: String) {
        guard !voice.id.isEmpty, !demo else { return }
        let args: JSON = .object(["id": .string(voice.id), "attempt": .number(Double(voice.attempt))])
        do { try bridge.notify(command, args) }
        catch { commentError = error.localizedDescription }
    }

    /// Capture the draft identity before yielding to the next selection.
    @discardableResult func submit() -> Task<Void, Never>? {
        guard !commentBusy else { return nil }
        commentBusy = true
        let id = voice.id
        return Task {
            guard id == voice.id else { return }
            do { _ = try await call("submit_comment", draft) }
            catch {
                guard id == voice.id else { return }
                commentBusy = false
                commentError = error.localizedDescription
            }
        }
    }
}
