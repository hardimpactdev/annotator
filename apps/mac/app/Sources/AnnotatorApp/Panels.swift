import SwiftUI
import AppKit
import DesignKit
import AnnotatorCore

@MainActor final class Panels {
    unowned let model: AppModel
    var menu: NSWindow?
    var commentPanel: NSPanel?
    var permissionWindow: NSWindow?
    init(model: AppModel) { self.model = model }
    func permissions() {
        menu?.orderOut(nil)
        if let permissionWindow { permissionWindow.makeKeyAndOrderFront(nil); NSApp.activate(); return }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 460, height: 390), styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
        window.title = "Annotator permissions"; window.titleVisibility = .hidden; window.titlebarAppearsTransparent = true
        window.standardWindowButton(.miniaturizeButton)?.isHidden = true; window.standardWindowButton(.zoomButton)?.isHidden = true
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: PermissionsView(model: model).kitAppearance().ignoresSafeArea())
        window.center(); window.makeKeyAndOrderFront(nil); NSApp.activate(); permissionWindow = window
    }
    private var commentGeneration = 0
    func hideComment() { commentGeneration += 1; commentPanel?.orderOut(nil) }
    func showComment(_ frame: JSON) {
        let panel = commentPanel ?? makeComment()
        panel.setContentSize(NSSize(width: 420, height: model.externalProcessor ? 280 : 240))
        commentGeneration += 1; let generation = commentGeneration
        func rect(_ value: NSRect) -> JSON { .object(["x": .number(value.minX), "y": .number(value.minY), "width": .number(value.width), "height": .number(value.height)]) }
        let screens = NSScreen.screens.map { JSON.object(["frame": rect($0.frame), "visible": rect($0.visibleFrame)]) }
        let mouse = NSEvent.mouseLocation
        Task {
            do {
                let origin = try await model.call("comment_origin", ["target": frame, "screens": .array(screens), "mouse": .array([.number(mouse.x), .number(mouse.y)]), "size": .array([.number(panel.frame.width), .number(panel.frame.height)])])
                guard generation == commentGeneration else { return }
                guard origin.array.count == 2 else { throw BridgeError("The comment panel could not be placed.") }
                panel.setFrameOrigin(NSPoint(x: origin.array[0].double, y: origin.array[1].double))
                focusComment()
            } catch {
                guard generation == commentGeneration else { return }
                panel.center()
                focusComment()
                model.commentError = error.localizedDescription
            }
        }
    }

    private var noticePanel: NSPanel?
    func notice(_ message: String) {
        noticePanel?.orderOut(nil)
        let panel = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        let view = NSHostingView(rootView: KitGroup { KitNotice(message, tone: .error) }
            .padding(12).frame(width: 380).fixedSize(horizontal: false, vertical: true).kitAppearance())
        panel.contentView = view
        panel.setContentSize(view.fittingSize)
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.screenSaverWindow)) + 3)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        if let frame = NSScreen.main?.visibleFrame {
            panel.setFrameTopLeftPoint(NSPoint(x: frame.midX - 190, y: frame.maxY - 16))
        }
        noticePanel = panel
        panel.orderFrontRegardless()
        Task {
            try? await Task.sleep(for: .seconds(5))
            panel.orderOut(nil)
            if noticePanel === panel { noticePanel = nil }
        }
    }

    func makeComment() -> NSPanel {
        let panel = KeyPanel(contentRect: NSRect(x: 0, y: 0, width: 420, height: 240), styleMask: [.borderless], backing: .buffered, defer: false)
        // `isFloatingPanel` resets the level, so it comes first. The comment sits above the frozen screen.
        panel.isFloatingPanel = true
        panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.screenSaverWindow)) + 2)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle, .canJoinAllApplications]
        panel.hidesOnDeactivate = false; panel.isOpaque = false; panel.backgroundColor = .clear; panel.hasShadow = true
        panel.contentView = NSHostingView(rootView: CommentView(model: model).kitAppearance())
        commentPanel = panel; return panel
    }
    func focusComment() { model.hideLibraryForAnnotation(); NSApp.activate(ignoringOtherApps: true); commentPanel?.makeKeyAndOrderFront(nil); NotificationCenter.default.post(name: .focusComment, object: nil) }
}
final class KeyPanel: NSPanel { override var canBecomeKey: Bool { true }; override var canBecomeMain: Bool { false } }
extension Notification.Name { static let focusComment = Notification.Name("focus-comment") }

struct CommentView: View {
    @Bindable var model: AppModel
    @FocusState private var focused: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Annotate").font(.kitTitle)
                    Text(model.target["label"].string).font(.kitDetail).foregroundStyle(.secondary).lineLimit(1).help(model.target["label"].string)
                }
                Spacer()
                KitToolbarGroup { KitToolbarButton(icon: .close, help: "Cancel comment") { model.cancelComment() }.keyboardShortcut(.cancelAction) }
            }
            if model.target["mode"].string == "window" { Text("Window selection · no accessible element found").font(.kitDetail).foregroundStyle(.secondary) }
            CommentEditor(text: $model.comment, submit: { model.submit() }, cancel: { model.cancelComment() })
                .id(model.voice.id)
                .padding(8).background(Color.kitSurface, in: RoundedRectangle(cornerRadius: Kit.Radius.row))
                .overlay(RoundedRectangle(cornerRadius: Kit.Radius.row).strokeBorder(Color.kitSeparator, lineWidth: 0.5))
                .accessibilityLabel("Comment")
            if model.externalProcessor {
                HStack {
                    Text("Exclude screenshot").font(.kitLabel)
                    Spacer()
                    KitSwitch("Exclude screenshot", isOn: $model.excludeScreenshot).disabled(model.commentBusy)
                }
            }
            if let error = model.voice.error ?? model.commentError { KitGroup { KitNotice(error, tone: .error) } }
            HStack(spacing: 10) {
                if model.target["dictation"] != .null {
                    Group {
                        if model.dictation == "recording" {
                            // Recording: a red button with a white stop square, like the system recorders.
                            Button {
                                focused = true
                                model.finishDictation()
                            } label: {
                                Image(systemName: "stop.fill").font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                                    .frame(width: Kit.toolbarGroupHeight, height: Kit.toolbarGroupHeight)
                                    .background(Color.red, in: Circle()).contentShape(Circle())
                            }.buttonStyle(.plain).help("Stop dictation")
                        } else {
                            KitToolbarGroup {
                                KitToolbarButton(icon: .microphone, help: "Dictate comment") { focused = true; model.startDictation() }
                            }
                        }
                    }.disabled(model.commentBusy || ["starting", "transcribing"].contains(model.dictation))
                    if !["idle", "recording"].contains(model.dictation) { Text(model.dictation.capitalized + "…").font(.kitDetail).foregroundStyle(.secondary) }
                    if model.dictation == "transcribing" {
                        KitStatusIcon(.working, size: 12).accessibilityHidden(true)
                    }
                }
                Spacer()
                Button("Submit") { model.submit() }.buttonStyle(.kitPrimary).keyboardShortcut(.return, modifiers: .command)
                    .disabled(model.commentBusy || (model.comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && model.dictation == "idle"))
            }
        }.padding(20).frame(maxWidth: .infinity, maxHeight: .infinity).background(Color.kitContent)
            .clipShape(RoundedRectangle(cornerRadius: Kit.windowRadius))
            .overlay(RoundedRectangle(cornerRadius: Kit.windowRadius).strokeBorder(Color.kitSeparator, lineWidth: 0.5))
            .onAppear { focused = true }.onReceive(NotificationCenter.default.publisher(for: .focusComment)) { _ in focused = true }
    }
}
struct PermissionsView: View {
    @Bindable var model: AppModel
    var body: some View {
        VStack(spacing: 20) {
            VStack(spacing: 8) { KitBrandMark(.annotator, size: 34).foregroundStyle(.primary); Text("Annotate anything on screen").font(.kitHeading); Text("Allow two permissions to select and capture UI.").font(.kitDetail).foregroundStyle(.secondary) }
            KitGroup {
                permission(.accessibility, "Read the element under your cursor.")
                permission(.screenRecording, "Capture the area you annotate.")
            }
            Text("After granting Screen Recording, quit and reopen Annotator if macOS asks.").font(.kitDetail).foregroundStyle(.secondary).multilineTextAlignment(.center)
            if let error = model.permissionRefreshError { KitGroup { KitNotice(error, tone: .error) } }
            HStack {
                Button("Check again") { Task { await model.refreshPermissions() } }.buttonStyle(.kitSecondary)
                Button(model.state["permissions"]["accessibility"].bool && model.state["permissions"]["screenRecording"].bool ? "Done" : "Relaunch") {
                    if model.state["permissions"]["accessibility"].bool && model.state["permissions"]["screenRecording"].bool { model.panels?.permissionWindow?.close() } else { model.act("relaunch") }
                }.buttonStyle(.kitPrimary)
            }
        }.padding(.horizontal, 24).padding(.top, 32).padding(.bottom, 20).frame(maxWidth: .infinity, maxHeight: .infinity).kitFrosted()
            .task {
                guard !model.demo else { return }
                while !Task.isCancelled {
                    await model.refreshPermissions()
                    try? await Task.sleep(for: .seconds(2))
                }
            }
    }
    private func permission(_ permission: Permission, _ detail: String) -> some View {
        KitRow(permission.title, detail: detail) {
            if model.state["permissions"][permission.rawValue].bool { KitIconImage(.done, size: 18).accessibilityLabel("Allowed") }
            else { Button("Allow") { model.requestPermission(permission) }.buttonStyle(.kit) }
        }
    }
}
/// The menu-bar flyout, laid out like Operator's panel (`MenuBarPanelView`): a header bar with the
/// title and one ⋯ menu, then notices and the recent annotations as plain hover rows.
struct MenuPanel: View {
    @Bindable var model: AppModel
    @State private var contentHeight: CGFloat = 480
    @State private var scrolled = false
    @State private var query = ""
    private static let maxHeight: CGFloat = 620
    private var pending: Int { model.state["pending"]["count"].int }
    private var failed: Int { model.state["failedCount"].int }
    /// Pending and refused comments have their own notices; any other unhealthy state shows here.
    private var healthNotice: Bool {
        let tone = model.state["health"]["tone"].string
        return tone == "error" || (tone == "warning" && pending == 0 && failed == 0)
    }
    var body: some View {
        let items = AnnotationCollection.items(model.items, page: "all", projects: [], search: query).sorted { $0["number"].int > $1["number"].int }
        KitScrollView {
            VStack(alignment: .leading, spacing: 2) {
                if let update = model.updater.availableUpdate {
                    KitGroup {
                        KitNotice("Update ready", icon: .download, tone: .info) {
                            Button(model.updater.restarting ? "Restarting…" : "Restart") {
                                model.restartForUpdate()
                            }
                            .buttonStyle(.kit)
                            .disabled(model.updater.restarting)
                        }
                    }
                    .help(update.helpText)
                    .padding(.bottom, Kit.Space.m)
                }
                if let error = model.permissionRefreshError {
                    KitGroup { KitNotice(error, tone: .error) }.padding(.bottom, Kit.Space.m)
                }
                if !model.missingPermissions.isEmpty {
                    KitGroup("Permissions", footer: model.missingPermissions.contains(.screenRecording)
                             ? "After allowing Screen Recording, quit and reopen Annotator if macOS asks." : nil) {
                        ForEach(model.missingPermissions, id: \.rawValue) { permission in
                            KitRow(permission.title) {
                                Button("Allow…") { model.requestPermission(permission) }
                                    .buttonStyle(.kit)
                                    .accessibilityLabel("Allow \(permission.title)")
                                    .accessibilityIdentifier("allow-\(permission.rawValue)")
                            }
                        }
                    }.padding(.bottom, Kit.Space.m)
                }
                if healthNotice { KitGroup { KitNotice(model.state["health"]["title"].string, tone: model.state["health"]["tone"].string == "error" ? .error : .warning) }.padding(.bottom, Kit.Space.m) }
                if pending > 0 {
                    KitGroup { KitNotice("\(pending) comments are waiting to send.", tone: .warning) { Button("Retry") { model.act("retry_now") }.buttonStyle(.kit) } }.padding(.bottom, Kit.Space.m)
                }
                if failed > 0 { Button("Show \(failed) refused comments") { model.act("show_failed") }.buttonStyle(.kit).padding(.bottom, Kit.Space.m) }
                if model.state["delivery"]["vmMode"].bool {
                    KitGroup {
                        KitRow("Accepted by Orbit") { KitValue(String(model.state["delivery"]["vmAccepted"].int)) }
                    }.padding(.bottom, Kit.Space.m)
                }
                if model.items.isEmpty { MenuEmpty(hotkey: model.state["hotkey"]["display"].string) }
                else if items.isEmpty { Text("No annotations match “\(query)”.").font(.kitLabel).foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.vertical, 40) }
                // As in Operator's flyout: every annotation, newest first, full width, split by hairlines.
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(items, id: \.["id"].string) { item in
                        MenuAnnotationRow(item: item) { model.navigate("all", id: item["id"].string) }
                        if item["id"] != items.last?["id"] { Rectangle().fill(Color.kitSeparator).frame(height: 0.5) }
                    }
                }.padding(.horizontal, -Kit.columnMargin)
            }
            .padding(.horizontal, Kit.columnMargin).padding(.bottom, 28)
            // A lazy stack re-estimates its height while it scrolls. Stop at the panel's limit, so
            // that does not resize the menu bar window on every scroll step.
            .onGeometryChange(for: CGFloat.self) { min($0.size.height, Self.maxHeight) } action: { contentHeight = $0 }
        }
        .scrollIndicators(.never)
        // The list starts below the header and scrolls behind its frosted surface.
        .contentMargins(.top, Kit.containerBarHeight, for: .scrollContent)
        .kitBottomFade()
        // The frosted surface shows once content scrolls under the header; its bottom line always shows.
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top > 1 } action: { _, value in
            withAnimation(Kit.Motion.fast) { scrolled = value }
        }
        .overlay(alignment: .top) {
            header.background { KitHeaderSurface().opacity(scrolled ? 1 : 0) }
                .overlay(alignment: .bottom) { Rectangle().fill(Color.kitSeparator).frame(height: 0.5) }
        }
        // A ScrollView has no intrinsic height. A maximum alone collapses MenuBarExtra
        // to a strip; give its host a measured height and scroll only when needed.
        .frame(width: 360, height: min(Kit.containerBarHeight + contentHeight, min(Self.maxHeight, (NSScreen.main?.visibleFrame.height ?? 700) - 24)))
        .background(Color.kitContent).background(WindowReader { model.panels?.menu = $0 })
        .onAppear { model.act("menu_opened") }
        // MenuBarExtra can retain its SwiftUI view between openings.
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { notification in
            guard let window = notification.object as? NSWindow, window === model.panels?.menu else { return }
            model.act("menu_opened")
        }
    }
    /// A search field across the header, and one ⋯ menu that holds the app’s actions.
    private var header: some View {
        HStack(spacing: Kit.Space.m) {
            KitHeaderSearchField(text: $query, prompt: "Search annotations", showsSeparator: false) {}
            KitToolbarGroup {
                KitToolbarMenu(help: "More") {
                    Button("Open Annotator") { model.navigate("all") }
                    if model.updater.availableUpdate != nil {
                        Button("Restart to update") { model.restartForUpdate() }.disabled(model.updater.restarting)
                    }
                    Button("Settings…") { model.navigate("settings") }.keyboardShortcut(",", modifiers: .command)
                    Divider()
                    Button("Open server") { model.act("open_server") }
                    Button("Permissions…") { model.panels?.permissions() }
                    Button("Copy agent prompt") { model.act("copy_prompt", ["scope": .string("all")]) }
                    Divider()
                    Button("Quit Annotator") { NSApp.terminate(nil) }.keyboardShortcut("q", modifiers: .command)
                }
            }.frame(width: MenuAnnotationRow.controlWidth).accessibilityLabel("More actions")
        }
        .padding(.horizontal, Kit.columnMargin)
        .frame(height: Kit.containerBarHeight)
    }
}

/// One recent annotation, styled like Operator's transcript row: the source app's icon, the
/// comment, a detail line, and the status icon at the end. The whole row opens the annotation.
struct MenuAnnotationRow: View {
    let item: JSON
    let action: () -> Void
    @State private var hovering = false
    private var status: AnnotationStatus { AnnotationStatus(item) }
    private var details: String {
        let app = item["native"]["app"]["name"].string.isEmpty ? item["pathname"].string : item["native"]["app"]["name"].string
        return [app, item["native"]["project"].string].filter { !$0.isEmpty }.joined(separator: " · ")
    }
    /// The header's ⋯ column, so the icon and status line up with the header controls (Operator's `controlWidth`).
    static let controlWidth = Kit.toolbarGroupHeight + 2
    /// Operator's flyout time: "9:02 PM", "9:02 PM - Yesterday" or "9:02 PM - 2026-10-12".
    static func timestamp(_ milliseconds: Double, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard milliseconds > 0 else { return "" }
        let date = Date(timeIntervalSince1970: milliseconds / 1000)
        // `body` calls this for every row, so the formatters are made once and reset only when the calendar changes.
        if formatted != calendar {
            formatted = calendar
            clock.calendar = calendar; clock.timeZone = calendar.timeZone; clock.setLocalizedDateFormatFromTemplate("jmm")
            day.timeZone = calendar.timeZone
        }
        let time = clock.string(from: date)
        let diff = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        if diff == 0 { return time }
        if diff == 1 { return "\(time) - Yesterday" }
        return "\(time) - \(day.string(from: date))"
    }
    private static var formatted: Calendar?
    private static let clock = DateFormatter()
    private static let day: DateFormatter = {
        let day = DateFormatter(); day.locale = Locale(identifier: "en_US_POSIX"); day.calendar = Calendar(identifier: .gregorian); day.dateFormat = "yyyy-MM-dd"
        return day
    }()
    var body: some View {
        Button(action: action) {
            // The first line's cap height starts at the icon's top edge, as in Operator.
            HStack(alignment: .capTop, spacing: Kit.Space.m) {
                MenuAppIcon(bundleId: item["native"]["app"]["bundleId"].string)
                    .frame(width: Self.controlWidth).alignmentGuide(.capTop) { $0[.top] + 1.5 }
                VStack(alignment: .leading, spacing: 4) {
                    Text(item["comment"].string).font(.kitBody).foregroundStyle(.primary).lineLimit(5).truncationMode(.tail)
                        .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                    HStack(spacing: 6) {
                        if !details.isEmpty { Text(details).lineLimit(1).truncationMode(.tail).layoutPriority(-1); Text(verbatim: "·").foregroundStyle(.tertiary) }
                        Text(verbatim: Self.timestamp(item["createdAt"].double)).monospacedDigit().fixedSize()
                    }.font(.kitDetail).foregroundStyle(.secondary)
                }.alignmentGuide(.capTop) { $0[.firstTextBaseline] - NSFont.systemFont(ofSize: 14).capHeight }
                Group {
                    if status.label == "In progress" { KitStatusIcon(.working, size: 16, label: status.label) }
                    else { KitIconImage(status.icon, size: 16).foregroundStyle(.secondary) }
                }.frame(width: Self.controlWidth).alignmentGuide(.capTop) { $0[.top] }.help(status.label)
            }
            .padding(.horizontal, Kit.columnMargin).padding(.vertical, Kit.rowInset)
            .background(hovering ? Color.kitHover : .clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .accessibilityLabel("\(item["comment"].string), \(status.label)")
    }
}

extension VerticalAlignment {
    private enum CapTopAlignment: AlignmentID { static func defaultValue(in context: ViewDimensions) -> CGFloat { context[.top] } }
    /// The top of the capital letters of a row's first line, as in Operator's rows.
    static let capTop = VerticalAlignment(CapTopAlignment.self)
}

/// The installed app's icon at 26 pt, as in Operator's `AppIconTile`, or a quiet tile when unknown.
private struct MenuAppIcon: View {
    let bundleId: String
    /// Keeps misses too, so an app that is not installed is looked up once.
    @MainActor private static var cache: [String: NSImage?] = [:]
    private var image: NSImage? {
        if let image = Self.cache[bundleId] { return image }
        let url = bundleId.isEmpty ? nil : NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId)
        let image = url.map { NSWorkspace.shared.icon(forFile: $0.path) }
        Self.cache[bundleId] = image
        return image
    }
    var body: some View {
        Group {
            if let image {
                // macOS icons carry a margin around their shape; fill the tile with the shape.
                Image(nsImage: image).resizable().interpolation(.high).scaledToFit().scaleEffect(1.18)
            } else {
                ZStack {
                    RoundedRectangle(cornerRadius: 26 * 0.24, style: .continuous).fill(Color.kitTile)
                    KitIconImage(.allItems, size: 13).foregroundStyle(.secondary)
                }
            }
        }.frame(width: 26, height: 26).accessibilityHidden(true)
    }
}

/// No annotations yet: how to start, with the shortcut as a key cap (Operator's `TranscriptsEmpty`).
private struct MenuEmpty: View {
    let hotkey: String
    var body: some View {
        VStack(spacing: Kit.Space.xs) {
            KitIconImage(.allItems, size: 22).foregroundStyle(.tertiary).padding(.bottom, Kit.Space.m)
            Text("No annotations yet").font(.kitLabel).foregroundStyle(.secondary)
            if !hotkey.isEmpty {
                HStack(spacing: Kit.Space.xs) { Text("Press"); KitKeyCap(hotkey); Text("to annotate the screen.") }
            }
        }
        .font(.kitDetail).foregroundStyle(.tertiary).multilineTextAlignment(.center)
        .frame(maxWidth: .infinity).padding(.vertical, 40)
    }
}
