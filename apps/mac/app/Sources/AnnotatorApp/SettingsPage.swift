import SwiftUI
import AppKit
import DesignKit
import AnnotatorCore

struct ServerSetting {
    let status: String
    let error: String?
    let mcpURL: String?
    let hasLog: Bool

    init(_ server: JSON) {
        error = server["error"].string.nilIfEmpty
        mcpURL = server["mcpURL"].string.nilIfEmpty
        hasLog = server["hasLog"].bool
        if server == .null { status = "Remote" }
        else if error != nil { status = "Retrying" }
        else { status = server["running"].bool ? "Running" : "Starting…" }
    }
}

/// The Chrome extension group: what the setup looks like and what the user can do.
struct ChromeSetting {
    let status: String
    let detail: String?
    let installed: Bool
    /// Set up writes or rewrites the setup. Shown while it is missing or out of date.
    let canSetUp: Bool
    let folder: String

    init(_ value: JSON) {
        installed = value["installed"].bool
        let available = value["available"].bool
        let current = value["current"].bool
        folder = value["extensionPath"].string
        canSetUp = available && !(installed && current)
        if value == .null { status = "Checking…" }
        else if !installed { status = available ? "Not set up" : "Not in this build" }
        else if !available || !current { status = "Needs update" }
        else if value["connected"].bool { status = "Connected" }
        else { status = "Set up" }
        if let error = value["error"].string.nilIfEmpty { detail = error }
        else if value != .null && !available { detail = "This build has no Chrome extension." }
        else if installed { detail = "Extension ID " + value["extensionId"].string }
        else { detail = nil }
    }
}

struct SettingsPage: View {
    @Bindable var model: AppModel
    @State private var saved = false
    @State private var recorder = ShortcutRecorder()
    @State private var section = "general"
    private var vmMode: Bool { model.state["delivery"]["vmMode"].bool }
    private var processorHelp: String {
        if vmMode { return "Orbit sends each capture to the active task in this VM." }
        if ProcessorSetting.id(model.settings) == ProcessorSetting.local {
            return "Local keeps comments in the annotation server above. Agents claim them over MCP."
        }
        return "Orbit sends Commander captures to their thread and batches other captures by project. Orbit Gateway knows this Mac by its WireGuard identity, so no token is stored."
    }
    private var server: ServerSetting { ServerSetting(model.state["localServer"]) }
    private var chrome: ChromeSetting { ChromeSetting(model.chrome) }
    var body: some View {
        ScrollView {
            VStack(spacing: 22) {
                if section == "general" {
                    KitGroup("Annotation server", footer: "The built-in server runs while Annotator is open. If the server is unavailable, Annotator saves comments and retries.") {
                        KitRow("Server URL") { KitTextField("http://127.0.0.1:29703/annotations", text: text("serverURL")).frame(width: 290) }
                        KitRow("Server status", detail: server.error) { KitValue(server.status) }
                        if let url = server.mcpURL {
                            KitRow("MCP URL", detail: url) {
                                Button("Copy") {
                                    NSPasteboard.general.clearContents()
                                    NSPasteboard.general.setString(url, forType: .string)
                                }.buttonStyle(.kit)
                            }
                        }
                    }
                    KitGroup("Processor", footer: processorHelp) {
                        if vmMode {
                            KitRow("Send annotations to") { KitValue("Orbit") }
                        } else {
                            KitRow("Send annotations to") { KitPicker(selection: processor, options: [(ProcessorSetting.local, "Local"), (ProcessorSetting.orbit, "Orbit")]).frame(width: 160) }
                            if ProcessorSetting.id(model.settings) == ProcessorSetting.orbit {
                                KitRow("Orbit Gateway URL") { KitTextField(ProcessorSetting.gateway, text: gateway).frame(width: 290) }
                            }
                        }
                    }
                    KitGroup("Server tools") {
                        KitRow("Server URL") { Button("Open in browser") { model.act("open_server") }.buttonStyle(.kit) }
                        KitRow("Server log") {
                            Button("Open") { model.act("show_server_log") }.buttonStyle(.kit).disabled(!server.hasLog)
                        }
                    }
                    KitGroup("Capture", footer: "Press the shortcut to select an element. Hold Option and drag to select a region. Escape cancels.") {
                        KitRow("Global shortcut", detail: model.state["hotkeyError"].string.nilIfEmpty) {
                            Button(recorder.recording ? "Press a shortcut…" : model.state["hotkey"]["display"].string) { startRecording() }.buttonStyle(.kit)
                        }
                        KitRow("Permissions", detail: "Accessibility and Screen Recording") { Button("Review…") { model.panels?.permissions() }.buttonStyle(.kit) }
                    }
                    KitGroup("Chrome extension", footer: "Optional. With it, Annotator selects exact page elements in Chrome. After setup, open chrome://extensions, turn on Developer mode, click Load unpacked and choose the extension folder. You do this once. Without it, Annotator uses Accessibility.") {
                        KitRow("Status", detail: chrome.detail) { KitValue(chrome.status) }
                        KitRow("Native helper") {
                            HStack(spacing: 8) {
                                if chrome.canSetUp {
                                    Button(chrome.installed ? "Update" : "Set up") { Task { await model.chromeExtension("setup") } }.buttonStyle(.kit)
                                }
                                if chrome.installed {
                                    Button("Remove") { Task { await model.chromeExtension("remove") } }.buttonStyle(.kit)
                                }
                            }
                        }
                        KitRow("Extension folder", detail: chrome.installed ? chrome.folder : nil) {
                            Button("Show in Finder") { Task { await model.chromeExtension("reveal") } }.buttonStyle(.kit).disabled(!chrome.installed)
                        }
                    }
                    KitGroup("Delivery") {
                        KitRow("Waiting to send") { KitValue("\(model.state["pending"]["count"].int)") }
                        KitRow("Retry saved comments") { Button("Retry now") { model.act("retry_now") }.buttonStyle(.kit) }
                        KitRow("Refused comments") { Button("Show \(model.state["failedCount"].int) files") { model.act("show_failed") }.buttonStyle(.kit) }
                    }
                } else {
                    KitGroup("Operator", footer: "Select another target to save the previous comment while you record the next one.") {
                        KitRow("Use Operator dictation") { KitSwitch("Use Operator", isOn: toggle("operatorEnabled")) }
                        KitRow("Start dictation with each comment") { KitSwitch("Start dictation automatically", isOn: toggle("operatorAutoStart")) }
                    }
                }
            }.frame(maxWidth: Kit.readableWidth).padding(Kit.columnMargin).padding(.bottom, 28).frame(maxWidth: .infinity)
        }.kitBottomFade().kitTopBar {
            PageBar(title: "Settings") {
                KitToolbarGroup {
                    KitToolbarPicker(selection: $section, options: [("general", "General"), ("dictation", "Dictation")])
                    KitToolbarButton(saved ? "Saved" : "Save") { Task { await model.saveSettings(); saved = model.error == nil; try? await Task.sleep(for: .seconds(1.6)); saved = false } }
                }
            }
        }
        .task { await model.watchChrome() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            Task { await model.refreshChrome() }
        }
        .onDisappear { recorder.stop() }
        .onChange(of: section) { recorder.stop() }
        .onReceive(NotificationCenter.default.publisher(for: .demoSettingsSection)) { section = $0.object as? String ?? "general" }
    }
    private func text(_ key: String) -> Binding<String> { Binding(get: { model.settings[key].string }, set: { model.settings[key] = .string($0) }) }
    private func toggle(_ key: String) -> Binding<Bool> { Binding(get: { model.settings[key].bool }, set: { model.settings[key] = .bool($0) }) }
    private var processor: Binding<String> { Binding(get: { ProcessorSetting.id(model.settings) }, set: { ProcessorSetting.choose($0, in: &model.settings) }) }
    private var gateway: Binding<String> { Binding(get: { ProcessorSetting.url(model.settings) }, set: { ProcessorSetting.setURL($0, in: &model.settings) }) }
    private func startRecording() {
        recorder.toggle(changed: { recording in
            model.act("hotkey_recording", ["recording": .bool(recording)])
        }, selected: { keyCode, modifiers in
            model.settings["hotkey"] = .object(["keyCode": .number(Double(keyCode)), "modifiers": .number(Double(modifiers))])
            Task { await model.saveSettings() }
        })
    }
}
/// The processor choice in `settings.processor`. Local + MCP is the default. Orbit keeps only
/// its Gateway URL as the destination key, never a credential. Saving goes through `save_settings`.
enum ProcessorSetting {
    static let local = "local"
    static let orbit = "orbit"
    static let gateway = "https://gateway.orbit"

    static func id(_ settings: JSON) -> String { settings["processor"]["processorId"].string == orbit ? orbit : local }

    static func url(_ settings: JSON) -> String {
        id(settings) == orbit ? settings["processor"]["destinationKey"].string : ""
    }

    static func choose(_ processor: String, in settings: inout JSON) {
        var selection = settings["processor"]
        if processor == orbit {
            selection["processorId"] = .string(orbit)
            if selection["destinationKey"].string.trimmingCharacters(in: .whitespaces).isEmpty { selection["destinationKey"] = .string(gateway) }
        } else {
            selection = .object(["processorId": .string(local), "destinationKey": .string("")])
        }
        settings["processor"] = selection
    }

    static func setURL(_ url: String, in settings: inout JSON) {
        guard id(settings) == orbit else { return }
        settings["processor"]["destinationKey"] = .string(url)
    }
}
extension String { var nilIfEmpty: String? { isEmpty ? nil : self } }
extension Notification.Name { static let demoSettingsSection = Notification.Name("demo-settings-section") }
