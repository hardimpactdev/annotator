import AppKit
import SwiftUI
import Testing
import AnnotatorCore
import DesignKit
@testable import AnnotatorApp

@MainActor struct AnnotationRowBadgeAndDeleteTests {
    private func item(_ id: String, status: String = "todo", question: Bool = false) -> JSON {
        .object(["id": .string(id), "status": .string(status), "question": .bool(question),
                 "comment": .string("Align the title"), "createdAt": .number(1_790_000_000_000),
                 "native": .object(["app": .object(["name": .string("Finder"), "bundleId": .string("com.apple.finder")])])])
    }

    @Test func badgesAndCatalog() throws {
        for (value, label, name, color, spins) in [
            ("todo", "To do", "clock", Color.secondary, false),
            ("in_progress", "In progress", "circle-dashed-dot", .kitDynamic(light: 0x3B82F6, dark: 0x3B82F6), true),
            ("cancelled", "Cancelled", "x-circle", .kitErrorText, false),
            ("done", "Question", "question-mark-circle", .kitWarningIcon, false)
        ] {
            let status = AnnotationStatus(item("a", status: value, question: label == "Question"))
            let badge = try #require(status.badge)
            #expect(status.label == label)
            #expect(badge.name == name)
            #expect(badge.spins == spins)
            for scheme in [ColorScheme.light, .dark] {
                var environment = EnvironmentValues()
                environment.colorScheme = scheme
                #expect(badge.color.resolve(in: environment) == color.resolve(in: environment))
            }
            let glyph = AnnotationBadgeIcon(badge: badge)
            #expect(NSHostingView(rootView: glyph).fittingSize == NSSize(width: 12, height: 12))
            // Both compiled and raw catalogs must draw a glyph, not just reserve space.
            let renderer = ImageRenderer(content: glyph)
            renderer.scale = 2
            let bitmap = NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
            #expect((0..<bitmap.pixelsWide).contains { x in
                (bitmap.colorAt(x: x, y: bitmap.pixelsHigh / 2)?.alphaComponent ?? 0) > 0
            }, "Missing badge image for \(name)")
        }
        for value in ["done", "unknown", ""] {
            let status = AnnotationStatus(item("a", status: value))
            #expect(status.label == "Done")
            #expect(status.badge == nil)
        }
    }

    @Test func questionOverridesEveryStatus() {
        for value in ["todo", "in_progress", "cancelled", "done", "unknown", ""] {
            let status = AnnotationStatus(item("a", status: value, question: true))
            #expect(status.label == "Question")
            #expect(status.badge?.name == "question-mark-circle")
            #expect(status.badge?.spins == false)
        }
    }

    private func library() -> AppModel {
        let model = AppModel()
        model.demo = true
        model.items = [item("a"), item("b"), item("c")]
        model.marked = ["a", "b", "c"]
        model.selected = "c"
        return model
    }

    @Test func cancelSwitchAndResetNeverDelete() {
        let model = library()
        model.demoRequest = { _, _ in Issue.record("Unexpected request"); return .null }
        var deletion = AnnotationDeletion()
        deletion.arm("a")
        deletion.arm("b")
        #expect(deletion.confirm("a", model: model) == nil)
        #expect(deletion.id == "b")
        deletion.reset()
        #expect(deletion.confirm("b", model: model) == nil)
        #expect(deletion.id == nil)
        #expect(model.marked == ["a", "b", "c"])
        #expect(model.selected == "c")
    }

    @Test func libraryRequestArmsOnlyTheDialogAndCancelClearsIt() {
        let model = library()
        model.demoRequest = { _, _ in Issue.record("Unexpected request"); return .null }
        var deletion = AnnotationDeletion()
        let dialog = Binding(get: { deletion.id }, set: { deletion.id = $0 })
        let row = AnnotationRow(item: item("a"), pin: .null, selected: true,
                                action: { Issue.record("Unexpected selection") },
                                requestDelete: { deletion.arm("a") })
        let host = NSHostingView(rootView: row.annotationDeleteDialog(model, id: dialog))
        #expect(host.fittingSize.height == 50)
        row.requestDelete()
        #expect(dialog.wrappedValue == "a")
        dialog.wrappedValue = nil
        #expect(deletion.id == nil)
        #expect(model.marked == ["a", "b", "c"])
        #expect(model.selected == "c")
    }

    @Test func confirmDeletesOnlyTheTargetOnce() async {
        let model = library()
        var deleted: [String] = []
        model.demoRequest = { [unowned model] command, args in
            #expect(command == "delete_annotation")
            #expect(args == ["id": .string("b")])
            let id = args["id"]?.string ?? ""
            deleted.append(id)
            model.event("queue", .array(model.items.filter { $0["id"].string != id }))
            return .null
        }
        var deletion = AnnotationDeletion()
        deletion.arm("a")
        deletion.arm("b")
        let task = deletion.confirm("b", model: model)
        #expect(deletion.id == nil)
        #expect(deletion.confirm("b", model: model) == nil)
        await task?.value
        #expect(deleted == ["b"])
        #expect(model.items == [item("a"), item("c")])
        #expect(model.marked == ["a", "c"])
        #expect(model.selected == "c")
        #expect(model.error == nil)
    }

    @Test func failedDeletePreservesItemsAndSelection() async {
        let model = library()
        let original = model.items
        var openedLibrary = false
        model.showWindow = { openedLibrary = true }
        model.demoRequest = { command, args in
            #expect(command == "delete_annotation")
            #expect(args == ["id": .string("c")])
            throw BridgeError("Server refused deletion")
        }
        var deletion = AnnotationDeletion()
        deletion.arm("c")
        await deletion.confirm("c", model: model)?.value
        #expect(model.error == "Server refused deletion")
        #expect(openedLibrary)
        #expect(model.items == original)
        #expect(model.marked == ["a", "b", "c"])
        #expect(model.selected == "c")
        #expect(deletion.id == nil)
    }

    @Test func confirmedDialogClearsOnlyTheDeletedSelection() async {
        let model = library()
        let original = model.items
        model.demoRequest = { command, args in
            #expect(command == "delete_annotation")
            #expect(args == ["id": .string("c")])
            return .null
        }
        // The native dialog dispatches the command directly. The queue event may arrive later.
        await model.act("delete_annotation", ["id": .string("c")]).value
        #expect(model.selected.isEmpty)
        #expect(model.marked == ["a", "b"])
        #expect(model.items == original)
    }

    @Test func flyoutDeleteLeavesProjectSelectionAlone() async {
        let model = library()
        model.page = "projects"
        model.selectedProjectID = "a"
        model.marked = ["a", "b"]
        var deletion = AnnotationDeletion()
        deletion.arm("a")
        await deletion.confirm("a", model: model)?.value
        #expect(model.selectedProjectID == "a")
        #expect(model.marked == ["a", "b"])
        #expect(model.selected == "c")
    }

    @Test func cutoutRemovesTheTileEvenWithTranslucentForeground() throws {
        func ringAlpha(_ value: String) throws -> CGFloat {
            let icon = AnnotationAppIcon(bundleId: "", status: AnnotationStatus(item("a", status: value)))
                .foregroundStyle(Color.black.opacity(0.5))
            let renderer = ImageRenderer(content: icon)
            renderer.scale = 4
            let bitmap = NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
            // Inside the tile, between the 6 pt glyph radius and the 8 pt cutout radius.
            let pixel = try #require(bitmap.colorAt(x: 73, y: 30))
            return pixel.alphaComponent
        }
        #expect(try ringAlpha("done") > 0)
        #expect(try ringAlpha("in_progress") == 0)
    }

    @Test func rowsFitBothColumnsAndInlineConfirmation() {
        for value in ["todo", "in_progress", "cancelled", "done", "question"] {
            let row = item("a", status: value, question: value == "question")
            for bundle in ["com.apple.finder", ""] {
                let icon = NSHostingView(rootView: AnnotationAppIcon(bundleId: bundle, status: AnnotationStatus(row)))
                #expect(icon.fittingSize == NSSize(width: 26, height: 26))
            }
            let width = 300 - 2 * Kit.columnMargin
            let library = AnnotationRow(item: row, pin: .null, selected: true, action: {}, requestDelete: {})
            #expect(NSHostingView(rootView: library.frame(width: width)).fittingSize == NSSize(width: width, height: 50))

            func flyout(_ confirming: Bool) -> NSSize {
                let menu = MenuAnnotationRow(item: row, confirming: confirming, action: {}, requestDelete: {}, confirm: {}, cancel: {})
                return NSHostingView(rootView: menu.frame(width: 360)).fittingSize
            }
            let idle = flyout(false), armed = flyout(true)
            #expect(idle.width == 360 && idle.height >= 50)
            #expect(armed.width == idle.width && armed.height > idle.height)
        }
    }
}
